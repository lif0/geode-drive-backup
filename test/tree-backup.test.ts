import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  mkdtemp,
  mkdir,
  readFile,
  writeFile,
  rm,
  appendFile,
  stat,
  rename,
  readdir,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import type { DataAdapter } from 'obsidian';
import { defaultSettings } from '../src/settings';
import { emptyState, type DeviceStore } from '../src/ops/device-state';
import { VaultFiles } from '../src/ops/vault-files';
import {
  pullTree,
  pushTree,
  releaseLocal,
  restoreArchived,
  type TreeDeps,
} from '../src/ops/tree-backup';
import type { DriveClient, ByteSource, GeodeAppProperties } from '../src/drive/client';
import type { DriveFileDto } from '../src/drive/dto';
import { BackupTree, DIRECTORY } from '../src/drive/tree';
import { KeyCache } from '../src/core/kdf';
import { IndexStore } from '../src/ops/index-store';
import { driveFileId, ok, vaultPath, type Bytes } from '../src/types';
import { FileSystemAdapter } from 'obsidian';

class FakeDrive {
  serial = 0;
  entries = new Map<string, DriveFileDto & { parent: string; bytes?: Bytes }>();
  allocateFileId() {
    return Promise.resolve(ok(driveFileId('id-' + String(++this.serial))));
  }
  findFolder(name: string, parent: string) {
    return Promise.resolve(
      ok(
        [...this.entries.values()].find((e) => e.parent === parent && e.name === name)?.id ?? null,
      ),
    );
  }
  async createFolder(name: string, parent: string) {
    const id = (await this.allocateFileId()).value;
    this.entries.set(id, { id, name, parent, mimeType: DIRECTORY });
    return ok(id);
  }
  async ensureFolder(name: string, parent: string) {
    const found = (await this.findFolder(name, parent)).value;
    return found ? ok(found) : this.createFolder(name, parent);
  }
  listChildren(parent: string) {
    return Promise.resolve(ok([...this.entries.values()].filter((e) => e.parent === parent)));
  }
  metadata(id: string) {
    return Promise.resolve(ok(this.entries.get(id)));
  }
  async putKeycheck(parent: string, _old: string | null, bytes: Bytes) {
    const saved = await this.upload(parent, '__keycheck', bytes, { v: '3', enc: '0' });
    return ok(saved.value.id);
  }
  download(id: string) {
    return Promise.resolve(ok(this.entries.get(id)?.bytes));
  }
  range(id: string, start: number, end: number) {
    return Promise.resolve(ok(this.entries.get(id)?.bytes?.slice(start, end)));
  }
  async putSource(
    id: string,
    _create: boolean,
    parent: string,
    name: string,
    properties: GeodeAppProperties,
    source: ByteSource,
  ) {
    const bytes = await source.read(0, source.length);
    const dto = {
      id,
      name,
      parent,
      bytes,
      size: String(bytes.length),
      appProperties: { ...properties },
      md5Checksum: createHash('md5').update(bytes).digest('hex'),
    };
    this.entries.set(id, dto);
    return ok(dto);
  }
  async upload(parent: string, name: string, bytes: Bytes, props: GeodeAppProperties) {
    const id = (await this.allocateFileId()).value;
    return this.putSource(id, true, parent, name, props, {
      length: bytes.length,
      read: (a, b) => Promise.resolve(bytes.slice(a, b)),
    });
  }
  relocate(id: string, from: string, parent: string, name: string) {
    const f = this.entries.get(id);
    if (f?.parent !== from) throw new Error('Missing source');
    const changed = { ...f, parent, name };
    this.entries.set(id, changed);
    return Promise.resolve(ok(changed));
  }
}
const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
async function device(drive: FakeDrive) {
  const root = await mkdtemp(join(tmpdir(), 'geode-test-'));
  roots.push(root);
  const local = (p: string) => join(root, p);
  const adapter = Object.assign(Object.create(FileSystemAdapter.prototype) as DataAdapter, {
    getFullPath: local,
    exists: (p: string) =>
      stat(local(p)).then(
        () => true,
        () => false,
      ),
    stat: (p: string) =>
      stat(local(p)).then(
        (s) => ({ mtime: s.mtimeMs, size: s.size, type: s.isFile() ? 'file' : 'folder' }),
        () => null,
      ),
    readBinary: async (p: string) => Uint8Array.from(await readFile(local(p))).buffer,
    writeBinary: (p: string, b: ArrayBuffer) => writeFile(local(p), new Uint8Array(b)),
    appendBinary: (p: string, b: ArrayBuffer) => appendFile(local(p), new Uint8Array(b)),
    mkdir: (p: string) => mkdir(local(p)),
    remove: (p: string) => rm(local(p)),
  });
  const state = emptyState();
  const deps: TreeDeps = {
    vault: new VaultFiles(adapter, () => new Set(Object.values(state.partial).map((p) => p.path))),
    drive: drive as unknown as DriveClient,
    device: { state, save: () => Promise.resolve() } as unknown as DeviceStore,
    crypto,
    keys: new KeyCache(),
    settings: defaultSettings(),
    index: new IndexStore({}, (stored) => {
      state.index = stored;
      return Promise.resolve();
    }),
    cancellation: { isCancelled: () => false },
    progress: {
      begin: vi.fn(),
      advance: vi.fn(),
      beginFile: vi.fn(),
      fileProgress: vi.fn(),
      done: vi.fn(),
      fail: vi.fn(),
      note: vi.fn(),
    },
    confirm: vi.fn(() => Promise.resolve(true)),
    requestPassphrase: () => Promise.resolve('test'),
    rememberFolderId: vi.fn(),
    rememberDictionary: vi.fn(),
  };
  return { root, local, deps };
}
describe('tree backup through push and pull', () => {
  it('restores selectively and preserves object identity across edit, move, eviction and deletion', async () => {
    const drive = new FakeDrive();
    const a = await device(drive);
    await mkdir(a.local('.obsidian'));
    await mkdir(a.local('empty'));
    await writeFile(a.local('.obsidian/settings.json'), 'settings');
    await writeFile(a.local('note.md'), 'hello');
    await writeFile(a.local('archive_12gb.zip'), 'zip');
    const first = await pushTree(a.deps);
    expect(first.ok && first.value.failures).toEqual([]);
    const zip = [...drive.entries.values()].find((e) => e.name === 'archive_12gb.zip');
    if (!zip) throw new Error('missing ZIP');
    const b = await device(drive);
    b.deps.settings.pullExcluded = ['*.zip'];
    const pulled = await pullTree(b.deps);
    expect(pulled.ok && pulled.value.excluded).toBe(1);
    expect(await readdir(b.root)).toEqual(
      expect.arrayContaining(['note.md', '.obsidian', 'empty']),
    );
    expect(await b.deps.vault.exists(vaultPath(zip.name))).toBe(false);
    await writeFile(b.local('note.md'), 'edited');
    const pushed = await pushTree(b.deps);
    expect(
      pushed.ok && [pushed.value.updated, pushed.value.deleted, pushed.value.failures],
    ).toEqual([1, 0, []]);
    const one = await pullTree(b.deps, vaultPath(zip.name));
    expect(one.ok && one.value.downloaded).toBe(1);
    const f = {
      id: driveFileId(zip.id),
      name: zip.name,
      path: vaultPath(zip.name),
      md5: zip.md5Checksum ?? '',
      size: 3,
      modifiedTime: '',
      encryptedFlag: false,
    };
    await releaseLocal(b.deps, f);
    await pushTree(b.deps);
    expect(drive.entries.get(zip.id)?.parent).toBe(zip.parent);
    const old = b.deps.index.get(vaultPath('note.md'));
    await rename(b.local('note.md'), b.local('moved.md'));
    await writeFile(b.local('moved.md'), 'moved and edited');
    b.deps.device.state.moves.push({ from: 'note.md', to: 'moved.md' });
    const move = await pushTree(b.deps);
    expect(move.ok && move.value.moved).toBe(1);
    expect(b.deps.index.get(vaultPath('moved.md'))?.driveFileId).toBe(old?.driveFileId);
    await rm(b.local('moved.md'));
    const deleted = await pushTree(b.deps);
    expect(deleted.ok && deleted.value.deleted).toBe(1);
    expect(drive.entries.get(old?.driveFileId ?? '')?.parent).not.toBe(zip.parent);
    if (!old) throw new Error('Missing indexed file');
    const restored = await restoreArchived(b.deps, old.driveFileId);
    expect(restored.ok && restored.value.downloaded).toBe(1);
    expect(await readFile(b.local('moved.md'), 'utf8')).toBe('moved and edited');
  });
  it('resumes an encrypted multi-frame download after interruption and authenticates the result', async () => {
    const drive = new FakeDrive(),
      a = await device(drive);
    const bytes = Buffer.alloc(10 * 1024 * 1024, 73);
    await writeFile(a.local('video.mp4'), bytes);
    a.deps.settings.encryptionEnabled = true;
    a.deps.settings.encryptedPrefixes = ['video.mp4'];
    const push = await pushTree(a.deps);
    expect(push.ok && push.value.failures).toEqual([]);
    const b = await device(drive);
    const range = drive.range.bind(drive);
    const offsets: number[] = [];
    let interrupt = true;
    vi.spyOn(drive, 'range').mockImplementation((id, start, end) => {
      offsets.push(start);
      if (interrupt && start > 0) throw new Error('offline');
      return range(id, start, end);
    });
    const first = await pullTree(b.deps);
    expect(first.ok && first.value.failures[0]?.message).toContain('offline');
    expect(await b.deps.vault.exists(vaultPath('video.mp4'))).toBe(false);
    interrupt = false;
    offsets.length = 0;
    const second = await pullTree(b.deps);
    expect(second.ok && second.value.failures).toEqual([]);
    expect(offsets[0]).toBe(8 * 1024 * 1024);
    expect(Buffer.compare(await readFile(b.local('video.mp4')), bytes)).toBe(0);
    const stored = [...drive.entries.values()].find((e) => e.name === 'video.mp4');
    if (!stored?.bytes) throw new Error('Missing encrypted Drive bytes.');
    const cliInput = await device(drive);
    await mkdir(cliInput.local('data'));
    await writeFile(cliInput.local('data/video.mp4'), stored.bytes);
    const tool = fileURLToPath(new URL('../tools/decrypt.mjs', import.meta.url));
    execFileSync(
      process.execPath,
      [tool, '--dir', cliInput.root, '--out', cliInput.local('restored')],
      { env: { ...process.env, GEODE_PASSPHRASE: 'test' }, stdio: 'pipe' },
    );
    expect(Buffer.compare(await readFile(cliInput.local('restored/video.mp4')), bytes)).toBe(0);
    expect(await readdir(b.root)).toEqual(['video.mp4']);
  });
  it('resumes a legacy migration after one object moved, preserving both original IDs', async () => {
    const drive = new FakeDrive();
    const old = (await drive.createFolder('Old', 'root')).value;
    const objects = (await drive.createFolder('objects', old)).value;
    const paths = ['Notes/one.md', 'Notes/two.md'];
    const ids: string[] = [];
    for (const path of paths) {
      const f = await drive.upload(
        objects,
        Buffer.from(path).toString('base64url'),
        new Uint8Array([9]),
        { v: '2', enc: '0' },
      );
      ids.push(f.value.id);
    }
    const api = Object.assign(drive, {
      folderIsUsable: () => Promise.resolve(ok(true)),
      listFolder: () =>
        Promise.resolve(
          ok({
            objectsFolderId: objects,
            duplicates: [],
            ignored: [],
            keycheckId: null,
            files: [...drive.entries.values()]
              .filter((e) => e.parent === objects)
              .map((e) => ({
                path: Buffer.from(e.name, 'base64url').toString(),
                id: e.id,
                size: 1,
                md5: e.md5Checksum,
                encryptedFlag: false,
              })),
          }),
        ),
    }) as unknown as DriveClient;
    const tree = new BackupTree(api);
    await tree.load(old, 'Old', false);
    await expect(
      tree.prepare(() => {
        throw new Error('interrupted');
      }),
    ).rejects.toThrow('interrupted');
    const retry = new BackupTree(api);
    await retry.load(old, 'Old', false);
    expect(retry.legacy.size).toBe(1);
    await retry.prepare();
    const ready = new BackupTree(api);
    await ready.load(old, 'Old', true);
    expect(paths.map((p) => ready.files.get(p)?.id)).toEqual(ids);
  });
});
