import { isIgnored, type IgnoreRules } from './ignore';
import { shouldEncrypt } from './selector';
import type { DriveFileId, LocalFile, LocalIndex, RemoteFile, VaultPath } from '../types';
import { vaultPath } from '../types';

export type TreeKind =
  'add' | 'modify' | 'move' | 'delete' | 'conflict' | 'mkdir' | 'move-folder' | 'archive-folder';
export interface TreeChange {
  kind: TreeKind;
  path: VaultPath;
  from?: VaultPath;
  id?: DriveFileId;
  members?: RemoteFile[];
  directories?: string[];
  transfer?: boolean;
}
export interface Rename {
  from: string;
  to: string;
}
export function renamed(path: string, moves: readonly Rename[]): string {
  for (const move of moves)
    if (path === move.from || path.startsWith(move.from + '/'))
      path = move.to + path.slice(move.from.length);
  return path;
}
export interface TreeOptions {
  ignore: IgnoreRules;
  encryptedPrefixes: readonly string[];
  encryptionEnabled: boolean;
  mirrorDeletions: boolean;
}
export function treePlan(
  local: readonly LocalFile[],
  index: LocalIndex,
  remote: readonly RemoteFile[],
  moves: readonly Rename[],
  options: TreeOptions,
): TreeChange[] {
  const changes: TreeChange[] = [];
  const files = new Map(local.map((f) => [f.path, f]));
  const cloud = new Map(remote.map((f) => [f.path, f]));
  const byId = new Map(remote.map((f) => [f.id, f]));
  const used = new Set<string>();
  const byTarget = new Map<string, VaultPath[]>();
  const byHash = new Map<string, VaultPath[]>();
  const counts = new Map<string, number>();
  for (const f of local)
    if (!index[f.path] && !cloud.has(f.path)) counts.set(f.sha256, (counts.get(f.sha256) ?? 0) + 1);
  function add(map: Map<string, VaultPath[]>, key: string, path: VaultPath) {
    const group = map.get(key) ?? [];
    group.push(path);
    map.set(key, group);
  }
  for (const [raw, entry] of Object.entries(index)) {
    const path = vaultPath(raw),
      r = byId.get(entry.driveFileId);
    if (files.has(path) || isIgnored(options.ignore, path) || !r?.md5 || r.md5 !== entry.remoteMd5)
      continue;
    const target = renamed(path, moves);
    if (target !== path && (r.path === path || r.path === target)) add(byTarget, target, path);
    if (r.path === path && target === path) add(byHash, entry.sha256, path);
    // A previous move can have reached Drive immediately before the local checkpoint.
    if (r.path !== path) add(byTarget, r.path, path);
  }
  for (const f of local) {
    const direct = index[f.path],
      r = cloud.get(f.path);
    const enc = options.encryptionEnabled && shouldEncrypt(f.path, options.encryptedPrefixes);
    if (direct) {
      const same = byId.get(direct.driveFileId);
      if (!r && !same) changes.push({ kind: 'add', path: f.path, transfer: true });
      else if (r?.id !== direct.driveFileId || !r.md5 || r.md5 !== direct.remoteMd5)
        changes.push({ kind: 'conflict', path: f.path });
      else if (f.sha256 !== direct.sha256 || enc !== r.encryptedFlag)
        changes.push({ kind: 'modify', path: f.path, id: r.id, transfer: true });
      continue;
    }
    const explicit = [...new Set(byTarget.get(f.path) ?? [])];
    const pool = explicit.length
      ? explicit
      : counts.get(f.sha256) === 1
        ? (byHash.get(f.sha256) ?? [])
        : [];
    const from = pool.length === 1 ? pool[0] : undefined;
    const entry = from ? index[from] : undefined;
    const original = entry ? byId.get(entry.driveFileId) : undefined;
    if (from && entry && original && !used.has(from) && (!r || r.id === original.id)) {
      used.add(from);
      changes.push({
        kind: 'move',
        path: f.path,
        from,
        id: original.id,
        transfer: f.sha256 !== entry.sha256 || enc !== original.encryptedFlag,
      });
    } else if (r) changes.push({ kind: 'conflict', path: f.path });
    else changes.push({ kind: 'add', path: f.path, transfer: true });
  }
  for (const [raw, entry] of Object.entries(index)) {
    const path = vaultPath(raw);
    if (
      files.has(path) ||
      used.has(path) ||
      isIgnored(options.ignore, path) ||
      !options.mirrorDeletions
    )
      continue;
    const r = cloud.get(path);
    if (r)
      changes.push({
        kind:
          r.id === entry.driveFileId && !!r.md5 && r.md5 === entry.remoteMd5
            ? 'delete'
            : 'conflict',
        id: r.id,
        path,
      });
  }
  return changes;
}
