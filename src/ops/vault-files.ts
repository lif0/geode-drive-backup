/// <reference types="node" />
// eslint-disable-next-line no-restricted-imports -- Type-only declaration for the desktop adapter.
import type * as NodeFiles from 'node:fs/promises';
// eslint-disable-next-line no-restricted-imports -- Type-only declaration for desktop legacy recovery.
import type * as NodeCrypto from 'node:crypto';
import { FileSystemAdapter, type DataAdapter } from 'obsidian';
import { createSHA256 } from 'hash-wasm';
import { hashBytes, toArrayBuffer } from '../core/bytes';
import type { Bytes, CancellationToken, VaultFileStat, VaultIo, VaultPath } from '../types';
import { sha256Hex, vaultPath } from '../types';
import { parentOf } from '../drive/tree';

// Obsidian desktop loads plugins as CommonJS. Resolve native modules only
// after checking the adapter so mobile never evaluates a Node dependency.
function nativeFiles(): typeof NodeFiles {
  // eslint-disable-next-line no-restricted-globals, @typescript-eslint/no-require-imports -- Desktop-only bounded filesystem access.
  return require('node:fs/promises') as typeof NodeFiles;
}

export const BLOCK = 8 * 1024 * 1024;

export class VaultFiles implements VaultIo {
  folders = new Set<string>();
  constructor(
    readonly adapter: DataAdapter,
    private readonly temporary: () => ReadonlySet<string>,
    private readonly scanned: (files: VaultFileStat[]) => void = () => undefined,
  ) {}
  async listFiles(): Promise<VaultFileStat[]> {
    const files: VaultFileStat[] = [];
    const pending = [''];
    const temporary = this.temporary();
    this.folders.clear();
    const seen = new Set<string>();
    const desktop = this.adapter instanceof FileSystemAdapter ? this.adapter : null;

    const fs = desktop ? nativeFiles() : null;
    while (pending.length) {
      const dir = pending.pop();
      if (dir === undefined) break;
      const entries: { path: string; directory: boolean }[] = [];
      if (desktop && fs) {
        for (const entry of await fs.readdir(desktop.getFullPath(dir), { withFileTypes: true })) {
          if (entry.isDirectory() || entry.isFile())
            entries.push({
              path: dir ? dir + '/' + entry.name : entry.name,
              directory: entry.isDirectory(),
            });
        }
      } else {
        const list = await this.adapter.list(dir);
        entries.push(
          ...list.files.map((path) => ({ path, directory: false })),
          ...list.folders.map((path) => ({ path, directory: true })),
        );
      }
      for (const entry of entries) {
        const path = vaultPath(entry.path);
        if (parentOf(path) !== dir || seen.has(path))
          throw new Error(`Ambiguous vault path: ${path}`);
        seen.add(path);
        if (temporary.has(path)) continue;
        if (entry.directory) {
          this.folders.add(path);
          pending.push(path);
          continue;
        }
        const stat = await this.adapter.stat(path);
        if (stat?.type !== 'file') throw new Error(`File changed during scan: ${path}`);
        files.push({ path, size: stat.size, mtime: stat.mtime });
      }
    }
    this.scanned(files);
    return files;
  }
  async readBinary(path: VaultPath) {
    return new Uint8Array(await this.adapter.readBinary(path));
  }
  writeBinary(path: VaultPath, data: Bytes) {
    return this.adapter.writeBinary(path, toArrayBuffer(data));
  }
  exists(path: VaultPath) {
    return this.adapter.exists(path);
  }
  async ensureParentFolder(path: VaultPath) {
    let current = '';
    for (const segment of path.split('/').slice(0, -1)) {
      current = current ? current + '/' + segment : segment;
      if (!(await this.adapter.exists(current))) await this.adapter.mkdir(current);
      if (this.adapter instanceof FileSystemAdapter) {
        const fs = nativeFiles();
        if (!(await fs.lstat(this.adapter.getFullPath(current))).isDirectory())
          throw new Error(`Unsafe destination directory: ${current}`);
      }
    }
  }

  async decryptLegacy(
    raw: VaultPath,
    size: number,
    key: CryptoKey,
    append: (bytes: Bytes) => Promise<void>,
    cancel: CancellationToken,
  ) {
    if (!(this.adapter instanceof FileSystemAdapter))
      throw new Error(
        'Large version 1 containers require desktop recovery. Newly uploaded large files use version 2.',
      );
    // eslint-disable-next-line no-restricted-globals, @typescript-eslint/no-require-imports -- Desktop recovery of legacy single-tag AES-GCM containers.
    const native = require('node:crypto') as typeof NodeCrypto;
    const header = await this.range(raw, 0, 33, size);
    const decipher = native.createDecipheriv(
      'aes-256-gcm',
      native.KeyObject.from(key),
      header.subarray(21, 33),
    );
    decipher.setAuthTag(await this.range(raw, size - 16, size, size));
    for (let offset = 33; offset < size - 16; offset += BLOCK) {
      if (cancel.isCancelled()) throw new Error('Cancelled.');
      await append(
        new Uint8Array(
          decipher.update(await this.range(raw, offset, Math.min(size - 16, offset + BLOCK), size)),
        ),
      );
    }
    await append(new Uint8Array(decipher.final()));
  }

  async install(temp: VaultPath, destination: VaultPath) {
    if (this.adapter instanceof FileSystemAdapter) {
      const fs = nativeFiles();
      await fs.link(this.adapter.getFullPath(temp), this.adapter.getFullPath(destination));
      await this.adapter.remove(temp);
    } else await this.adapter.rename(temp, destination);
  }
  async range(path: VaultPath, start: number, end: number, size: number): Promise<Bytes> {
    if (size <= BLOCK) return (await this.readBinary(path)).slice(start, end);
    if (this.adapter instanceof FileSystemAdapter) {
      const fs = nativeFiles();
      const handle = await fs.open(this.adapter.getFullPath(path), 'r');
      try {
        const bytes = new Uint8Array(end - start);
        let done = 0;
        while (done < bytes.length) {
          const read = await handle.read(bytes, done, bytes.length - done, start + done);
          if (!read.bytesRead) throw new Error(`File shortened while reading: ${path}`);
          done += read.bytesRead;
        }
        return bytes;
      } finally {
        await handle.close();
      }
    }
    // Mobile adapters expose vault files via the platform's local resource server.
    return new Promise((resolve, reject) => {
      const req = new XMLHttpRequest();
      req.open('GET', this.adapter.getResourcePath(path));
      req.responseType = 'arraybuffer';
      req.setRequestHeader('Range', `bytes=${String(start)}-${String(end - 1)}`);
      req.onreadystatechange = () => {
        if (req.readyState === 2 && req.status !== 206) {
          req.abort();
          reject(new Error('Vault adapter does not support ranged reads.'));
        }
      };
      req.onerror = () => {
        reject(new Error(`Could not read ${path}`));
      };
      req.onload = () => {
        if (
          !(req.response instanceof ArrayBuffer) ||
          req.response.byteLength !== end - start ||
          req.getResponseHeader('Content-Range') !==
            `bytes ${String(start)}-${String(end - 1)}/${String(size)}`
        )
          reject(new Error(`Invalid vault range: ${path}`));
        else resolve(new Uint8Array(req.response));
      };
      req.send();
    });
  }

  async hash(path: VaultPath, size: number, cancel: CancellationToken) {
    if (size <= BLOCK) return hashBytes(crypto, await this.readBinary(path));
    const hash = await createSHA256();
    for (let start = 0; start < size; start += BLOCK) {
      if (cancel.isCancelled()) throw new Error('Cancelled while hashing.');
      hash.update(await this.range(path, start, Math.min(start + BLOCK, size), size));
    }
    return sha256Hex(hash.digest());
  }
}
