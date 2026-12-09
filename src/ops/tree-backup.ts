import { FRAME } from '../core/frames';
import { createMD5, createSHA256 } from 'hash-wasm';
import { utf8Encode } from '../core/bytes';
import { collisionPath, foldPath } from '../core/diff';
import { isIgnored, parseIgnore } from '../core/ignore';
import { shouldEncrypt } from '../core/selector';
import { treePlan, renamed, type TreeChange } from '../core/tree-plan';
import { BackupTree, leafOf, parentOf, value } from '../drive/tree';
import {
  driveFileId,
  vaultPath,
  ok,
  err,
  cancelledError,
  type DriveFileId,
  type LocalFile,
  type LocalIndex,
  type OperationSummary,
  type Result,
  type VaultPath,
  type RemoteFile,
} from '../types';
import { cacheableMtime, loadIgnoreRules, unlockIfNeeded, type PushDeps } from './push';
import { discard, restoreFile, uploadSource } from './transfer';
import type { BackupEstimate, ChangedFile } from './estimate';
import type { VaultFiles } from './vault-files';
import type { DeviceStore } from './device-state';

export interface TreeDeps extends PushDeps {
  vault: VaultFiles;
  device: DeviceStore;
  confirm: (title: string, lines: string[]) => Promise<boolean>;
}
function summary(operation: 'pull' | 'push') {
  return {
    operation,
    details: [] as LogLine[],
    cancelled: false,
    uploaded: 0,
    updated: 0,
    downloaded: 0,
    moved: 0,
    renamed: 0,
    deleted: 0,
    skipped: 0,
    excluded: 0,
    conflicts: [] as VaultPath[],
    failures: [] as { path: VaultPath; message: string }[],
    warnings: [] as string[],
  };
}
function stopped(d: TreeDeps) {
  if (d.cancellation.isCancelled()) throw new Error('Cancelled.');
}
export async function loadTree(d: TreeDeps) {
  const tree = new BackupTree(d.drive);
  await tree.load(d.settings.folderId, d.settings.folderName, d.device.state.root !== null);
  if (d.device.state.root && tree.root !== d.device.state.root)
    throw new Error('This device index belongs to a different Drive backup.');
  return tree;
}
function ensureUnique(path: string, seen: Set<string>) {
  const folded = foldPath(path);
  if (seen.has(folded)) throw new Error(`Overlapping file or folder names: ${path}`);
  seen.add(folded);
}
async function inspect(d: TreeDeps) {
  const moves = [...d.device.state.moves];
  const tree = await loadTree(d);
  const ignore = await loadIgnoreRules(d);
  const all = await d.vault.listFiles();
  const local: LocalFile[] = [];
  const names = new Set<string>();
  for (const p of [...tree.folders.keys(), ...tree.files.keys()]) if (p) ensureUnique(p, names);
  names.clear();
  for (const p of [...d.vault.folders, ...all.map((f) => f.path)]) ensureUnique(p, names);
  const stats = new Map(all.map((f) => [f.path, f]));
  d.progress.begin('Checking vault', all.length, 0);
  for (const stat of all) {
    stopped(d);
    if (isIgnored(ignore, stat.path)) continue;
    const old = d.index.get(stat.path);
    const hash =
      old?.size === stat.size && old.mtime === stat.mtime
        ? old.sha256
        : await d.vault.hash(stat.path, stat.size, d.cancellation);
    local.push({ ...stat, sha256: hash });
    d.progress.advance(stat.path);
  }
  const dirs = [...d.vault.folders].filter((p) => !isIgnored(ignore, p + '/'));
  const folderMoves: (TreeChange & { from: VaultPath })[] = [];
  const projected = new Map(tree.folders);
  const projectedFiles = new Map(tree.files);
  const projectedIndex = Object.assign(Object.create(null) as LocalIndex, d.index.snapshot());
  const dirSet = new Set(dirs);
  const oldFolders = Object.entries(d.device.state.folders).sort(([a], [b]) => a.length - b.length);
  for (const [old, id] of oldFolders) {
    const from = renamed(
      old,
      folderMoves.map((m) => ({ from: m.from, to: m.path })),
    );
    const dest = renamed(old, moves);
    if (from === dest || !dirSet.has(dest) || dirSet.has(from) || isIgnored(ignore, from + '/'))
      continue;
    if (projected.get(from) !== id && projected.get(dest) !== id) continue;
    if ((projected.has(dest) && projected.get(dest) !== id) || projectedFiles.has(dest)) continue;
    const change: TreeChange & { from: VaultPath } = {
      kind: 'move-folder',
      path: vaultPath(dest),
      from: vaultPath(from),
      id: driveFileId(id),
    };
    folderMoves.push(change);
    for (const [p, dirId] of [...projected])
      if (p === from || p.startsWith(from + '/')) {
        projected.delete(p);
        projected.set(dest + p.slice(from.length), dirId);
      }
    for (const [p, f] of [...projectedFiles])
      if (p.startsWith(from + '/')) {
        projectedFiles.delete(p);
        const path = vaultPath(dest + p.slice(from.length));
        projectedFiles.set(path, { ...f, path });
      }
    for (const [p, entry] of Object.entries(projectedIndex))
      if (p.startsWith(from + '/')) {
        Reflect.deleteProperty(projectedIndex, p);
        projectedIndex[vaultPath(dest + p.slice(from.length))] = entry;
      }
  }
  // Recover a Drive commit whose response or local checkpoint was lost.
  for (const f of local) {
    const pending = d.device.state.writes[f.path];
    const remote = projectedFiles.get(f.path);
    if (pending && remote?.id === pending.id && remote.md5 === pending.md5) {
      const entry = {
        driveFileId: remote.id,
        remoteMd5: remote.md5,
        sha256: pending.sha256,
        mtime: -1,
        size: pending.size,
      };
      projectedIndex[f.path] = entry;
      d.index.set(f.path, entry);
      Reflect.deleteProperty(d.device.state.pending, f.path);
      Reflect.deleteProperty(d.device.state.writes, f.path);
      await d.index.save();
      await discard(d, 'push-' + remote.id);
    }
  }
  for (const f of local)
    if (projected.has(f.path))
      throw new Error(`A Drive directory occupies the local file path ${f.path}`);
  for (const p of dirs)
    if (projectedFiles.has(p))
      throw new Error(`A Drive file occupies the local directory path ${p}`);
  const changes = treePlan(local, projectedIndex, [...projectedFiles.values()], moves, {
    ...d.settings,
    ignore,
  });
  const folders: TreeChange[] = dirs
    .filter((p) => !projected.has(p))
    .map((p) => ({ kind: 'mkdir', path: vaultPath(p) }));
  const deletion = new Set(changes.filter((a) => a.kind === 'delete').map((a) => a.path));
  const moving = new Set(changes.filter((a) => a.kind === 'move').map((a) => a.from));
  const archived: TreeChange[] = [];
  const grouped = new Set<VaultPath>();
  for (const [p, id] of [...projected].sort(([a], [b]) => a.length - b.length)) {
    if (
      !p ||
      dirSet.has(p) ||
      isIgnored(ignore, p + '/') ||
      !d.settings.mirrorDeletions ||
      d.device.state.folders[p] !== id
    )
      continue;
    if (archived.some((a) => p.startsWith(a.path + '/'))) continue;
    const prefix = p + '/';
    const members = [...projectedFiles.values()].filter(
      (f) => f.path.startsWith(prefix) && !moving.has(f.path),
    );
    if (members.some((f) => !deletion.has(f.path))) continue;
    const directories = [...projected].filter(([name]) => name.startsWith(prefix));
    if (
      directories.some(
        ([name, folderId]) =>
          d.device.state.folders[name] !== folderId || isIgnored(ignore, name + '/'),
      )
    )
      continue;
    archived.push({
      kind: 'archive-folder',
      path: vaultPath(p),
      id,
      members,
      directories: directories.map(([name]) => name),
    });
    for (const f of members) grouped.add(f.path);
  }
  return {
    tree,
    stats,
    local,
    dirs,
    moveCount: moves.length,
    excluded: all.length - local.length,
    changes: [
      ...folderMoves,
      ...folders,
      ...changes.filter((a) => a.kind !== 'delete' || !grouped.has(a.path)),
      ...archived,
    ],
  };
}
export async function estimateTree(d: TreeDeps): Promise<Result<BackupEstimate>> {
  const s = await inspect(d);
  const changes: ChangedFile[] = s.changes.map((a) => ({
    path: a.path,
    kind:
      a.kind === 'mkdir'
        ? 'add'
        : a.kind === 'move-folder'
          ? 'move'
          : a.kind === 'archive-folder'
            ? 'delete'
            : a.kind,
    bytes: a.transfer ? (s.stats.get(a.path)?.size ?? 0) : 0,
    ...(a.from ? { from: a.from } : {}),
  }));
  const count = (kind: string) => changes.filter((a) => a.kind === kind).length;
  const quota = await d.drive.storageQuota();
  return ok({
    changes,
    push: {
      uploads: count('add'),
      updates: count('modify'),
      deletions: count('delete'),
      moves: count('move'),
      bytes: changes.reduce((n, a) => n + a.bytes, 0),
      unchanged: Math.max(0, s.local.length - changes.length),
      conflicts: count('conflict'),
      excluded: s.excluded,
    },
    remote: {
      files: s.tree.files.size,
      bytes: [...s.tree.files.values()].reduce((n, f) => n + f.size, 0),
    },
    quota: quota.ok ? quota.value : null,
  });
}
function label(a: TreeChange, run: string) {
  if (a.kind === 'archive-folder')
    return `Deleted local folder: data/${a.path} → deleted/${run}/${a.path}`;
  if (a.kind === 'delete') return `Deleted locally: data/${a.path} → deleted/${run}/${a.path}`;
  if (a.from)
    return `Move: data/${a.from} → data/${a.path}${a.transfer ? ' (update contents)' : ''}`;
  return `${a.kind}  data/${a.path}`;
}
function timestamp() {
  return new Date().toISOString().replace(/:/g, '-');
}
interface LogLine {
  action: string;
  result: string;
}
async function logRun(
  d: TreeDeps,
  tree: BackupTree,
  run: string,
  operation: string,
  rows: LogLine[],
) {
  const queue = d.device.state.journals;
  if (rows.length) queue[run] = { operation, rows };
  await d.device.save();
  if (!tree.root || !Object.keys(queue).length) return;
  const parent = value(await d.drive.ensureFolder('history', tree.root));
  const existing = value(await d.drive.listChildren(parent));
  for (const [stamp, log] of Object.entries(queue)) {
    const name = stamp + '-' + log.operation + '.json';
    const bytes = utf8Encode(
      JSON.stringify(
        { version: 1, operation: log.operation, run: stamp, changes: log.rows },
        null,
        2,
      ),
    );
    const previous = existing.find((f) => f.name === name);
    if (previous) value(await d.drive.updateContent(driveFileId(previous.id), bytes));
    else value(await d.drive.upload(parent, name, bytes, { v: '3', enc: '0' }));
    Reflect.deleteProperty(queue, stamp);
    await d.device.save();
  }
}
async function transfer(
  d: TreeDeps,
  f: LocalFile,
  id: DriveFileId,
  create: boolean,
  parent: DriveFileId,
) {
  const encrypted =
    d.settings.encryptionEnabled && shouldEncrypt(f.path, d.settings.encryptedPrefixes);
  const sessionKey = 'push-' + id;

  const source = await uploadSource(d, f, encrypted, sessionKey);
  const md5 = await createMD5();
  const plain = encrypted ? null : await createSHA256();
  for (let offset = 0; offset < source.length; offset += FRAME) {
    stopped(d);
    const block = await source.read(offset, Math.min(offset + FRAME, source.length));
    md5.update(block);
    plain?.update(block);
  }
  if (plain && plain.digest() !== f.sha256)
    throw new Error('Local contents changed since preview.');
  const fingerprint = md5.digest();
  d.device.state.writes[f.path] = { id, sha256: f.sha256, size: f.size, md5: fingerprint };
  await d.device.save();
  const session = d.device.state.sessions[sessionKey];
  d.progress.beginFile(f.path, source.length);
  const saved = value(
    await d.drive.putSource(
      id,
      create,
      parent,
      leafOf(f.path),
      { v: '3', enc: encrypted ? '1' : '0' },
      source,
      (n) => {
        d.progress.fileProgress(n);
      },
      {
        session: session?.fingerprint === fingerprint ? session : undefined,
        save: async (url) => {
          d.device.state.sessions[sessionKey] = { url, fileId: id, fingerprint };
          await d.device.save();
        },
      },
    ),
  );
  if (saved.md5Checksum !== fingerprint)
    throw new Error('Upload checksum mismatch. The source changed or the transfer was damaged.');
  return saved;
}
export async function pushTree(d: TreeDeps): Promise<Result<OperationSummary>> {
  const s = await inspect(d),
    { tree } = s;
  const run = timestamp(),
    rows: LogLine[] = [];
  const initialMoves = s.moveCount;
  const currentIds = new Set([...tree.files.values()].map((f) => String(f.id)));
  const missing = Object.entries(d.device.state.catalog)
    .filter(([id]) => !currentIds.has(id))
    .map(([, p]) => p);

  const preview = [...tree.legacy.keys()].map((p) => 'Migrate existing object → data/' + p);
  for (const p of missing) preview.push('Missing from Drive: data/' + p);
  for (const c of s.changes) {
    preview.push(label(c, run));
    for (const f of c.members ?? []) preview.push(label({ kind: 'delete', path: f.path }, run));
  }
  const tracked = d.index.snapshot();
  for (const f of tree.files.values()) {
    const parent = parentOf(f.path);
    if (parent && !s.dirs.includes(parent) && !tracked[f.path] && d.device.state.folders[parent])
      preview.push('Keep on Drive (cloud only): data/' + f.path);
  }
  if (preview.length && !(await d.confirm('Push to Google Drive', preview)))
    return err(cancelledError('Push cancelled.'));
  stopped(d);
  if (preview.length) d.device.state.journals[run] = { operation: 'push', rows };
  const root = await tree.prepare((path) => {
    rows.push({ action: 'Migrate → data/' + path, result: 'ok' });
    stopped(d);
  });
  d.device.state.root = root;
  await d.device.save();
  const needKey = s.changes.some(
    (c) =>
      c.transfer &&
      d.settings.encryptionEnabled &&
      shouldEncrypt(c.path, d.settings.encryptedPrefixes),
  );
  if (needKey && !tree.keycheck && [...tree.files.values()].some((f) => f.encryptedFlag))
    throw new Error('Missing encryption keycheck.');
  value(await unlockIfNeeded(d, root, tree.keycheck, needKey));
  const result = summary('push');
  result.details = rows;
  for (const p of missing) {
    result.warnings.push('Missing from Drive: ' + p);
    rows.push({ action: 'Missing from Drive: data/' + p, result: 'observed' });
  }
  d.device.state.catalog = {};
  for (const f of tree.files.values()) d.device.state.catalog[f.id] = f.path;
  const files = new Map(s.local.map((f) => [f.path, f]));
  const byId = new Map([...tree.files.values()].map((f) => [f.id, f]));
  const changedPaths = new Set(s.changes.map((c) => c.path));
  const total = s.changes.reduce(
    (n, a) => n + (a.transfer ? (files.get(a.path)?.size ?? 0) : 0),
    0,
  );
  d.progress.begin('Pushing', s.changes.length, total);
  for (const a of s.changes) {
    if (d.cancellation.isCancelled()) {
      result.cancelled = true;
      break;
    }
    const intent = { action: label(a, run), result: 'Interrupted before confirmation' };
    rows.push(intent);
    await d.device.save();
    try {
      const path = a.path,
        id = a.id;
      if (a.kind === 'move-folder' || a.kind === 'mkdir') {
        if ((await d.vault.adapter.stat(path))?.type !== 'folder')
          throw new Error('Local directory changed since preview.');
      }
      if (a.kind === 'conflict') {
        result.conflicts.push(path);
        intent.result = 'conflict';
        continue;
      }
      if (a.kind === 'mkdir') {
        await tree.directory(path);
      } else if (a.kind === 'move-folder' && id && a.from) {
        if (tree.folders.get(path) !== id) await tree.move(id, path);
        const old = a.from;
        for (const [p, dir] of [...tree.folders])
          if (p === old || p.startsWith(old + '/')) {
            tree.folders.delete(p);
            tree.folders.set(path + p.slice(old.length), dir);
          }
        for (const [p, entry] of Object.entries(d.index.snapshot()))
          if (p.startsWith(old + '/')) {
            d.index.remove(vaultPath(p));
            d.index.set(vaultPath(path + p.slice(old.length)), entry);
          }
        result.moved++;
      } else if ((a.kind === 'delete' || a.kind === 'archive-folder') && id) {
        if (await d.vault.exists(path))
          throw new Error('Local path reappeared. Check the plan again.');
        if (a.kind === 'archive-folder') {
          const members = a.members ?? [];
          const live = await tree.subtree(id, path);
          const expectedDirs = a.directories ?? [];
          if (
            live.files.size !== members.length ||
            live.folders.size !== expectedDirs.length + 1 ||
            expectedDirs.some((p) => live.folders.get(p) !== tree.folders.get(p)) ||
            members.some(
              (f) => live.files.get(f.path)?.id !== f.id || live.files.get(f.path)?.md5 !== f.md5,
            )
          )
            throw new Error('Drive folder changed since preview.');
          await tree.archive(id, path, run);
          for (const p of live.folders.keys()) {
            tree.folders.delete(p);
            Reflect.deleteProperty(d.device.state.folders, p);
          }
          for (const f of members) {
            Reflect.deleteProperty(d.device.state.catalog, f.id);
            d.index.remove(f.path);
            rows.push({ action: label({ kind: 'delete', path: f.path }, run), result: 'ok' });
          }
          result.deleted += members.length;
          intent.result = 'ok';
          await d.index.save();
          continue;
        }
        const current = value(await d.drive.metadata(id));
        if (current.md5Checksum !== byId.get(id)?.md5)
          throw new Error('Drive file changed since preview.');
        await tree.archive(id, path, run);
        Reflect.deleteProperty(d.device.state.catalog, id);
        d.index.remove(path);
        result.deleted++;
      } else {
        const f = files.get(path);
        if (!f) throw new Error('File is missing from plan.');
        const stat = await d.vault.adapter.stat(path);
        if (stat?.mtime !== f.mtime || stat.size !== f.size)
          throw new Error('Local file changed since preview.');
        const existing = id ? byId.get(id) : undefined;
        if (id && existing && value(await d.drive.metadata(id)).md5Checksum !== existing.md5)
          throw new Error('Drive file changed since preview.');
        if (a.kind === 'move' && id && a.from) {
          if (foldPath(a.from) !== foldPath(path) && (await d.vault.exists(a.from)))
            throw new Error('Previous local path is occupied again.');
          if (existing?.path !== path) await tree.move(id, path);
          const old = d.index.get(a.from);
          if (old) {
            d.index.remove(a.from);
            d.index.set(path, { ...old, mtime: -1 });
            await d.index.save();
          }
          result.moved++;
        }
        if (a.transfer) {
          const pending = d.device.state.pending[path];
          const target =
            id ?? (pending ? driveFileId(pending) : value(await d.drive.allocateFileId()));
          if (!id) {
            d.device.state.pending[path] = target;
            await d.device.save();
          }
          const saved = await transfer(d, f, target, !id, await tree.directory(parentOf(path)));
          d.device.state.catalog[target] = path;
          const after = await d.vault.adapter.stat(path);
          if (after?.size !== stat.size || after.mtime !== stat.mtime)
            throw new Error('Local file changed during upload. Check the plan again.');
          d.index.set(path, {
            ...f,
            driveFileId: target,
            remoteMd5: saved.md5Checksum ?? '',
            mtime: cacheableMtime(f.mtime, Date.now()),
          });
          if (a.kind === 'add') result.uploaded++;
          else result.updated++;
          Reflect.deleteProperty(d.device.state.pending, path);
          Reflect.deleteProperty(d.device.state.writes, path);
          await d.index.save();
          await discard(d, 'push-' + target);
        } else if (id && existing)
          d.index.set(path, {
            ...f,
            driveFileId: id,
            remoteMd5: existing.md5,
            mtime: cacheableMtime(f.mtime, Date.now()),
          });
      }
      await d.index.save();
      intent.result = 'ok';
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      result.failures.push({ path: a.path, message });
      intent.result = message;
      break;
    } finally {
      d.progress.advance(a.path);
    }
  }
  result.excluded = s.excluded;
  result.skipped = s.local.filter((f) => !changedPaths.has(f.path)).length;
  if (!result.cancelled && !result.failures.length && !result.conflicts.length)
    d.device.state.moves.splice(0, initialMoves);
  for (const [p, id] of tree.folders) if (s.dirs.includes(p)) d.device.state.folders[p] = id;
  await d.device.save();
  await logRun(d, tree, run, 'push', rows);
  return ok(result);
}

export async function pullTree(d: TreeDeps, only?: VaultPath): Promise<Result<OperationSummary>> {
  const tree = await loadTree(d);
  if (!tree.root && !tree.legacy.size) throw new Error('Backup has not been created.');
  const result = summary('pull'),
    rows: LogLine[] = [];
  result.details = rows;
  const stats = new Map((await d.vault.listFiles()).map((f) => [f.path, f]));
  const taken = new Set([...stats.keys(), ...d.vault.folders].map(foldPath));
  const remoteNames = new Set<string>();
  for (const path of [...tree.folders.keys(), ...tree.files.keys()])
    if (path) ensureUnique(path, remoteNames);
  const filters = parseIgnore(d.settings.pullExcluded.join('\n'));
  for (const f of tree.files.values()) d.device.state.catalog[f.id] = f.path;
  const selected: RemoteFile[] = [];
  for (const f of tree.files.values()) {
    if (only ? f.path === only : !isIgnored(filters, f.path)) {
      selected.push(f);
      continue;
    }
    if (!only && !stats.has(f.path)) d.index.remove(f.path);
    result.excluded++;
  }
  if (only && !selected.length) throw new Error('The selected file is no longer in Drive.');
  for (const f of selected) if (!stats.has(f.path)) d.index.remove(f.path);
  await d.index.save();
  if (selected.some((f) => f.encryptedFlag)) {
    if (!tree.keycheck)
      throw new Error('Restore the missing __keycheck before downloading encrypted files.');
    value(await unlockIfNeeded(d, tree.root ?? tree.keycheck, tree.keycheck, true));
  }
  if (!only)
    for (const [p, id] of tree.folders) {
      if (!p || isIgnored(filters, p + '/')) continue;
      await d.vault.ensureParentFolder(vaultPath(p + '/placeholder'));
      d.device.state.folders[p] = id;
    }
  d.progress.begin(
    'Pulling',
    selected.length,
    selected.reduce((n, f) => n + f.size, 0),
  );
  for (const f of selected) {
    if (d.cancellation.isCancelled()) {
      result.cancelled = true;
      break;
    }
    try {
      const stat = stats.get(f.path);
      if (stat) {
        const index = d.index.get(f.path);
        let identical =
          !!index &&
          index.driveFileId === f.id &&
          index.remoteMd5 === f.md5 &&
          index.sha256 === (await d.vault.hash(f.path, stat.size, d.cancellation));
        if (!identical && !f.encryptedFlag && stat.size === f.size) {
          const hash = await createMD5();
          for (let offset = 0; offset < stat.size; offset += FRAME) {
            stopped(d);
            hash.update(
              await d.vault.range(f.path, offset, Math.min(stat.size, offset + FRAME), stat.size),
            );
          }
          identical = hash.digest() === f.md5;
        }
        if (identical) {
          d.index.set(f.path, {
            ...stat,
            mtime: cacheableMtime(stat.mtime, Date.now()),
            sha256: await d.vault.hash(f.path, stat.size, d.cancellation),
            remoteMd5: f.md5,
            driveFileId: f.id,
          });
          result.skipped++;
          continue;
        }
      }
      const destination = taken.has(foldPath(f.path))
        ? collisionPath(f.path, new Set([...taken, ...remoteNames]))
        : f.path;
      d.progress.beginFile(destination, f.size);
      const sha256 = await restoreFile(d, f, destination, (n) => {
        d.progress.fileProgress(n);
      });
      taken.add(foldPath(destination));
      if (destination === f.path) {
        const written = await d.vault.adapter.stat(f.path);
        if (!written) throw new Error('Restored file is missing.');
        d.index.set(f.path, {
          sha256,
          driveFileId: f.id,
          remoteMd5: f.md5,
          size: written.size,
          mtime: cacheableMtime(written.mtime, Date.now()),
        });
        result.downloaded++;
      } else result.renamed++;
      rows.push({ action: `Download data/${f.path} → ${destination}`, result: 'ok' });
      await d.index.save();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      result.failures.push({ path: f.path, message });
      rows.push({ action: 'Download ' + f.path, result: message });
      break;
    } finally {
      d.progress.advance(f.path);
    }
  }
  if (tree.root && tree.initialized) d.device.state.root = tree.root;
  await d.index.save();
  await logRun(d, tree, timestamp(), 'pull', rows);
  return ok(result);
}

export async function releaseLocal(d: TreeDeps, file: RemoteFile) {
  const tree = await loadTree(d),
    remote = tree.files.get(file.path),
    entry = d.index.get(file.path);
  const stat = await d.vault.adapter.stat(file.path);
  if (
    !entry ||
    !remote?.md5 ||
    entry.driveFileId !== remote.id ||
    remote.md5 !== entry.remoteMd5 ||
    stat?.type !== 'file' ||
    (await d.vault.hash(file.path, stat.size, d.cancellation)) !== entry.sha256
  )
    throw new Error('Push local changes before freeing space.');
  if (
    !(await d.confirm('Free space on this device', [
      `Remove local ${file.path}. Keep data/${file.path} on Drive.`,
    ]))
  )
    return;
  const after = await d.vault.adapter.stat(file.path);
  if (
    after?.mtime !== stat.mtime ||
    after.size !== stat.size ||
    value(await d.drive.metadata(remote.id)).md5Checksum !== entry.remoteMd5
  )
    throw new Error('File changed. Refresh the catalog.');
  // Persist cloud-only intent before touching disk. An interrupted eviction may
  // leave a local copy but can never turn it into a cloud deletion.
  d.index.remove(file.path);
  await d.index.save();
  await d.vault.adapter.remove(file.path);
}

export async function restoreArchived(
  d: TreeDeps,
  id: DriveFileId,
): Promise<Result<OperationSummary>> {
  const tree = await loadTree(d);
  const archive = await tree.archiveListing();
  const file = [...archive.files.values()].find((f) => f.id === id);
  if (!file) throw new Error('Archive entry is missing.');
  const path = vaultPath(file.path.slice(file.path.indexOf('/') + 1));
  const stats = await d.vault.listFiles();
  const taken = new Set(
    [
      ...stats.map((f) => f.path),
      ...d.vault.folders,
      ...tree.folders.keys(),
      ...tree.files.keys(),
    ].map(foldPath),
  );
  const destination = taken.has(foldPath(path)) ? collisionPath(path, taken) : path;
  if (
    !(await d.confirm('Restore archived file', [
      `deleted/${file.path} → data/${destination} and local ${destination}`,
    ]))
  )
    return err(cancelledError('Restore cancelled.'));
  if (file.encryptedFlag) {
    if (!tree.root || !tree.keycheck) throw new Error('Missing backup keycheck.');
    value(await unlockIfNeeded(d, tree.root, tree.keycheck, true));
  }
  d.progress.begin('Restoring archive', 1, file.size);
  d.progress.beginFile(destination, file.size);
  const sha256 = await restoreFile(d, file, destination, (n) => {
    d.progress.fileProgress(n);
  });
  const parent = archive.parents.get(id);
  if (!parent) throw new Error('Archive parent is missing.');
  value(
    await d.drive.relocate(
      id,
      parent,
      await tree.directory(parentOf(destination)),
      leafOf(destination),
    ),
  );
  const stat = await d.vault.adapter.stat(destination);
  if (!stat) throw new Error('Restored local file is missing.');
  d.index.set(destination, {
    sha256,
    remoteMd5: file.md5,
    driveFileId: id,
    size: stat.size,
    mtime: cacheableMtime(stat.mtime, Date.now()),
  });
  await d.index.save();
  const result = summary('pull');
  result.downloaded = 1;
  result.details.push({
    action: `Restore deleted/${file.path} → data/${destination}`,
    result: 'ok',
  });
  d.progress.advance(destination);
  await logRun(d, tree, timestamp(), 'restore', result.details);
  return ok(result);
}
