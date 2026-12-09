import type { Sha256Hex } from '../types';
import type { StoredIndexEntry } from '../settings';
import type { RunRecord } from '../core/history';

export interface PartialFile {
  path: string;
  fingerprint: string;
  destination: string;
  direction: 'upload' | 'download';
}
export interface UploadSession {
  url: string;
  fileId: string;
  fingerprint: string;
}
export interface Journal {
  operation: string;
  rows: { action: string; result: string }[];
}
export interface DeviceState {
  journals: Record<string, Journal>;
  catalog: Record<string, string>;

  index: Record<string, StoredIndexEntry>;
  history: RunRecord[];
  root: string | null;
  folders: Record<string, string>;
  pending: Record<string, string>;
  writes: Record<string, { id: string; sha256: Sha256Hex; size: number; md5: string }>;
  moves: { from: string; to: string }[];
  partial: Record<string, PartialFile>;
  sessions: Record<string, UploadSession>;
}
function pathMap<T>(entries: Record<string, T> = {}): Record<string, T> {
  return Object.assign(Object.create(null) as Record<string, T>, entries);
}
export function emptyState(): DeviceState {
  return {
    journals: pathMap(),
    catalog: pathMap(),
    index: pathMap(),
    history: [],
    root: null,
    folders: pathMap(),
    pending: pathMap(),
    writes: pathMap(),
    moves: [],
    partial: {},
    sessions: {},
  };
}

// The database name is a vault-scoped, device-local identifier. Restoring plugin
// settings can never restore stale deletion intent or an active upload session.
export class DeviceStore {
  constructor(
    private readonly db: IDBDatabase,
    readonly state: DeviceState,
  ) {}
  static async open(id: string): Promise<DeviceStore> {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open('geode-backup-' + id, 1);
      req.onupgradeneeded = () => req.result.createObjectStore('state');
      req.onerror = () => {
        reject(req.error ?? new Error('Cannot read device state'));
      };
      req.onsuccess = () => {
        resolve(req.result);
      };
    });
    const data = await new Promise<DeviceState | undefined>((resolve, reject) => {
      const req = db.transaction('state').objectStore('state').get('current') as IDBRequest<
        DeviceState | undefined
      >;
      req.onsuccess = () => {
        resolve(req.result);
      };
      req.onerror = () => {
        reject(req.error ?? new Error('Cannot read device state'));
      };
    });
    const state = data ?? emptyState();
    state.index = pathMap(state.index);
    state.folders = pathMap(state.folders);
    state.pending = pathMap(state.pending);
    state.writes = pathMap(state.writes);
    return new DeviceStore(db, state);
  }
  save(): Promise<void> {
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction('state', 'readwrite');
      tx.objectStore('state').put(this.state, 'current');
      tx.oncomplete = () => {
        resolve();
      };
      tx.onabort = () => {
        reject(tx.error ?? new Error('Cannot persist device state'));
      };
    });
  }
}
