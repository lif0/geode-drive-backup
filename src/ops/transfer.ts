import { createMD5, createSHA256 } from 'hash-wasm';
import { type ByteSource, type DriveClient } from '../drive/client';
import { value } from '../drive/tree';
import { decrypt, encrypt } from '../core/container';
import {
  makeHeader,
  frameSize,
  sealFrame,
  openFrame,
  FRAME,
  FRAME_HEADER,
  FRAME_OVERHEAD,
} from '../core/frames';
import type { KeyCache } from '../core/kdf';
import type { CancellationToken, LocalFile, RemoteFile, VaultPath } from '../types';
import { sha256Hex, vaultPath } from '../types';
import { hashBytes, toArrayBuffer } from '../core/bytes';
import type { DeviceStore } from './device-state';
import type { VaultFiles } from './vault-files';

export interface TransferDeps {
  vault: VaultFiles;
  drive: DriveClient;
  keys: KeyCache;
  device: DeviceStore;
  cancellation: CancellationToken;
}
function check(deps: TransferDeps) {
  if (deps.cancellation.isCancelled()) throw new Error('Transfer cancelled.');
}
export function localSource(vault: VaultFiles, path: VaultPath, size: number): ByteSource {
  return { length: size, read: (start, end) => vault.range(path, start, end, size) };
}
async function temporary(
  deps: TransferDeps,
  id: string,
  direction: 'upload' | 'download',
  fingerprint: string,
  destination: string,
) {
  const previous = deps.device.state.partial[id];
  if (
    previous?.direction === direction &&
    previous.fingerprint === fingerprint &&
    previous.destination === destination &&
    (await deps.vault.adapter.exists(previous.path))
  )
    return vaultPath(previous.path);
  if (previous) await discard(deps, id);
  const path = vaultPath('.geode-' + crypto.randomUUID() + '.part');
  if (await deps.vault.exists(path)) throw new Error('Temporary file collision.');
  deps.device.state.partial[id] = { path, direction, fingerprint, destination };
  await deps.device.save();
  await deps.vault.writeBinary(path, new Uint8Array());
  return path;
}
export async function discard(deps: TransferDeps, id: string) {
  const partial = deps.device.state.partial[id];
  if (partial && (await deps.vault.adapter.exists(partial.path)))
    await deps.vault.adapter.remove(partial.path);
  Reflect.deleteProperty(deps.device.state.partial, id);
  Reflect.deleteProperty(deps.device.state.sessions, id);
  await deps.device.save();
}
export async function uploadSource(
  deps: TransferDeps,
  file: LocalFile,
  sealed: boolean,
  id: string,
): Promise<ByteSource> {
  const source = localSource(deps.vault, file.path, file.size);
  if (!sealed) return source;
  const key = deps.keys.getKey(),
    salt = deps.keys.getSalt();
  if (!key || !salt) throw new Error('Backup key is locked.');
  if (file.size <= 4 * 1024 * 1024) {
    const plain = await source.read(0, source.length);
    if ((await hashBytes(crypto, plain)) !== file.sha256)
      throw new Error('Local contents changed since preview.');
    const bytes = value(await encrypt(crypto, key, salt, plain));
    return { length: bytes.length, read: (a, b) => Promise.resolve(bytes.slice(a, b)) };
  }
  const temp = await temporary(deps, id, 'upload', file.sha256, file.path);
  const total = FRAME_HEADER + file.size + Math.ceil(file.size / FRAME) * FRAME_OVERHEAD;
  if ((await deps.vault.adapter.stat(temp))?.size !== total) {
    Reflect.deleteProperty(deps.device.state.sessions, id);
    await deps.device.save();
    const digest = await createSHA256();
    const header = makeHeader(salt, file.size);
    await deps.vault.writeBinary(temp, header);
    for (let offset = 0; offset < file.size; offset += FRAME) {
      check(deps);
      const bytes = await source.read(offset, Math.min(offset + FRAME, file.size));
      digest.update(bytes);
      const frame = await sealFrame(key, header, offset / FRAME, bytes);
      await deps.vault.adapter.appendBinary(temp, toArrayBuffer(frame));
    }
    if (digest.digest() !== file.sha256) {
      await discard(deps, id);
      throw new Error('Local contents changed during encryption.');
    }
  }
  return localSource(deps.vault, temp, total);
}

export async function restoreFile(
  deps: TransferDeps,
  file: RemoteFile,
  destination: VaultPath,
  progress: (done: number) => void,
) {
  const id = 'pull-' + file.id;
  const raw = await temporary(
    deps,
    id,
    'download',
    file.md5 + '-' + file.modifiedTime,
    destination,
  );
  let offset = (await deps.vault.adapter.stat(raw))?.size ?? 0;
  if (offset > file.size) {
    await discard(deps, id);
    throw new Error('Incomplete file has an invalid length. Retry download.');
  }
  while (offset < file.size) {
    check(deps);
    const end = Math.min(offset + FRAME, file.size);
    const bytes = value(await deps.drive.range(file.id, offset, end, file.size));
    await deps.vault.adapter.appendBinary(raw, toArrayBuffer(bytes));
    offset = end;
    progress(offset);
  }
  const md5 = await createMD5();
  const sha = await createSHA256();
  const source = localSource(deps.vault, raw, file.size);
  for (let pos = 0; pos < file.size; pos += FRAME) {
    check(deps);
    const bytes = await source.read(pos, Math.min(pos + FRAME, file.size));
    md5.update(bytes);
    if (!file.encryptedFlag) sha.update(bytes);
  }
  if (!file.md5 || md5.digest() !== file.md5) {
    await discard(deps, id);
    throw new Error('Drive checksum verification failed. Retry download.');
  }
  let ready = raw;
  const clearId = id + '-clear';
  if (file.encryptedFlag) {
    const key = deps.keys.getKey();
    if (!key) throw new Error('Backup key is locked.');
    ready = await temporary(deps, clearId, 'download', file.md5, destination);
    const header = await source.read(0, Math.min(file.size, FRAME_HEADER));
    await deps.vault.writeBinary(ready, new Uint8Array());
    if (header[4] === 2) {
      const size = frameSize(header, file.size);
      let pos = FRAME_HEADER;
      for (let i = 0; i < Math.ceil(size / FRAME); i++) {
        check(deps);
        const end = Math.min(pos + FRAME + FRAME_OVERHEAD, file.size);
        const clear = await openFrame(key, header, i, await source.read(pos, end));
        await deps.vault.adapter.appendBinary(ready, toArrayBuffer(clear));
        sha.update(clear);
        pos = end;
      }
    } else if (file.size > FRAME) {
      await deps.vault.decryptLegacy(
        raw,
        file.size,
        key,
        async (bytes) => {
          sha.update(bytes);
          await deps.vault.adapter.appendBinary(ready, toArrayBuffer(bytes));
        },
        deps.cancellation,
      );
    } else {
      const clear = value(await decrypt(crypto, key, await deps.vault.readBinary(raw)));
      await deps.vault.writeBinary(ready, clear);
      sha.update(clear);
    }
  }
  check(deps);
  await deps.vault.ensureParentFolder(destination);
  if (await deps.vault.exists(destination))
    throw new Error(`Destination is now occupied: ${destination}`);
  await deps.vault.install(ready, destination);
  await discard(deps, clearId);
  await discard(deps, id);
  return sha256Hex(sha.digest());
}
