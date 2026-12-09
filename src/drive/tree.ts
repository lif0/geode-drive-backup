import { KEYCHECK_NAME } from '../core/container';
import type { RemoteFile, DriveFileId, Result } from '../types';
import { driveFileId, isValidVaultPath, vaultPath } from '../types';
import { utf8Encode, utf8Decode } from '../core/bytes';
import type { DriveClient } from './client';

const FORMAT = JSON.stringify({ format: 'geode-tree', version: 3 });
export const ROOT_PATH = 'backups/obsidian valut';
export const DIRECTORY = 'application/vnd.google-apps.folder';
export function value<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
}
export function parentOf(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash < 0 ? '' : path.slice(0, slash);
}
export function leafOf(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

export class BackupTree {
  readonly folders = new Map<string, DriveFileId>();
  readonly files = new Map<string, RemoteFile>();
  readonly parents = new Map<DriveFileId, DriveFileId>();
  readonly legacy = new Map<string, RemoteFile>();
  root: DriveFileId | null = null;
  keycheck: DriveFileId | null = null;
  initialized = false;
  private oldRoot: DriveFileId | null = null;
  private oldKey: DriveFileId | null = null;

  constructor(private readonly drive: DriveClient) {}

  async load(legacyId: string | null, legacyName: string, migrated: boolean): Promise<void> {
    const backups = value(await this.drive.findFolder('backups', driveFileId('root')));
    if (backups !== null) this.root = value(await this.drive.findFolder('obsidian valut', backups));
    if (this.root !== null) {
      const children = value(await this.drive.listChildren(this.root));
      const unique = (name: string) => {
        const matches = children.filter((f) => f.name === name);
        if (matches.length > 1) throw new Error(`Duplicate backup entry: ${name}`);
        return matches[0];
      };
      const marker = unique('format.json');
      if (marker) {
        if (
          Number(marker.size) > 128 ||
          utf8Decode(value(await this.drive.download(driveFileId(marker.id)))) !== FORMAT
        )
          throw new Error('Unsupported or damaged backup format marker.');
        this.initialized = true;
      }
      const key = unique(KEYCHECK_NAME);
      if (key) this.keycheck = driveFileId(key.id);
      const data = unique('data');
      if (data) {
        if (data.mimeType !== DIRECTORY) throw new Error('data must be a folder.');
        await this.walk('', driveFileId(data.id));
      } else if (migrated || this.initialized) throw new Error('Backup data folder is missing.');
    } else if (migrated) throw new Error('Backup folder is missing or inaccessible.');
    if (migrated && !this.initialized) throw new Error('Restore the missing backup format marker.');
    if (this.initialized) return;
    this.oldRoot = legacyId
      ? driveFileId(legacyId)
      : value(await this.drive.findFolder(legacyName));
    if (this.oldRoot === null || this.oldRoot === this.root) return;
    if (!value(await this.drive.folderIsUsable(this.oldRoot)))
      throw new Error('Legacy backup folder is inaccessible.');
    const old = value(await this.drive.listFolder(this.oldRoot));
    if (old.duplicates.length || old.ignored.length)
      throw new Error('Resolve ambiguous or unknown legacy entries before migration.');
    this.oldKey = old.keycheckId;
    if (this.oldKey && this.keycheck && this.oldKey !== this.keycheck)
      throw new Error('Two different backup keys were found.');
    this.keycheck ??= this.oldKey;
    for (const f of old.files) {
      if (!old.objectsFolderId || this.files.has(f.path) || this.folders.has(f.path))
        throw new Error(`Migration collision at ${f.path}`);
      this.legacy.set(f.path, f);
      this.files.set(f.path, f);
      this.parents.set(f.id, old.objectsFolderId);
    }
  }

  private async walk(prefix: string, id: DriveFileId): Promise<void> {
    this.folders.set(prefix, id);
    for (const f of value(await this.drive.listChildren(id))) {
      if (!isValidVaultPath(f.name) || f.name.includes('/'))
        throw new Error(`Invalid Drive name: ${f.name}`);
      const path = vaultPath(prefix ? prefix + '/' + f.name : f.name);
      if (this.folders.has(path) || this.files.has(path))
        throw new Error(`Duplicate Drive path: ${path}`);
      const child = driveFileId(f.id);
      this.parents.set(child, id);
      if (f.mimeType === DIRECTORY) await this.walk(path, child);
      else {
        if (f.mimeType?.startsWith('application/vnd.google-apps.'))
          throw new Error(`Unsupported Drive document: ${path}`);
        this.files.set(path, {
          path,
          id: child,
          name: f.name,
          md5: f.md5Checksum ?? '',
          size: Number(f.size ?? 0),
          modifiedTime: f.modifiedTime ?? '',
          encryptedFlag: f.appProperties?.['enc'] === '1',
        });
      }
    }
  }

  async prepare(migrated: (path: string) => void = () => undefined): Promise<DriveFileId> {
    if (this.root === null) {
      const backups = value(await this.drive.ensureFolder('backups', driveFileId('root')));
      this.root = value(await this.drive.ensureFolder('obsidian valut', backups));
    }
    if (!this.folders.has(''))
      this.folders.set('', value(await this.drive.ensureFolder('data', this.root)));
    if (this.oldKey && this.oldRoot)
      value(await this.drive.relocate(this.oldKey, this.oldRoot, this.root, KEYCHECK_NAME));
    for (const f of this.legacy.values()) {
      await this.move(f.id, f.path);
      migrated(f.path);
    }
    if (!this.initialized) {
      value(
        await this.drive.upload(this.root, 'format.json', utf8Encode(FORMAT), { v: '3', enc: '0' }),
      );
      this.initialized = true;
    }
    return this.root;
  }

  async subtree(id: DriveFileId, prefix: string) {
    const subtree = new BackupTree(this.drive);
    await subtree.walk(prefix, id);
    return subtree;
  }

  async archiveListing(): Promise<BackupTree> {
    const archive = new BackupTree(this.drive);
    if (this.root) {
      const deleted = value(await this.drive.findFolder('deleted', this.root));
      if (deleted) await archive.walk('', deleted);
    }
    return archive;
  }

  async directory(path: string): Promise<DriveFileId> {
    const known = this.folders.get(path);
    if (known) return known;
    if (!path || this.files.has(path)) throw new Error(`Cannot create folder at ${path}`);
    const parent = await this.directory(parentOf(path));
    const id = value(await this.drive.createFolder(leafOf(path), parent));
    this.folders.set(path, id);
    this.parents.set(id, parent);
    return id;
  }

  async move(id: DriveFileId, path: string): Promise<void> {
    const parent = this.parents.get(id);
    if (!parent) throw new Error(`Missing parent for ${path}`);
    const dest = await this.directory(parentOf(path));
    value(await this.drive.relocate(id, parent, dest, leafOf(path)));
    this.parents.set(id, dest);
  }

  async archive(id: DriveFileId, path: string, run: string): Promise<void> {
    const parent = this.parents.get(id);
    if (!this.root || !parent) throw new Error('Backup root or file parent missing.');
    let dest = this.root;
    for (const segment of ['deleted', ...run.split('/'), ...path.split('/').slice(0, -1)])
      dest = value(await this.drive.ensureFolder(segment, dest));
    value(await this.drive.relocate(id, parent, dest, leafOf(path)));
  }
}
