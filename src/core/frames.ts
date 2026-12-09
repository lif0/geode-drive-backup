import { concatBytes, bytesEqual } from './bytes';
import { MAGIC } from './container';
import type { Bytes } from '../types';

export const FRAME = 8 * 1024 * 1024;
export const FRAME_HEADER = 45;
export const FRAME_OVERHEAD = 28;

// OBEV v2: salt, random file ID, uint64 plaintext length, then independent
// AES-GCM frames. AAD binds each frame to this header and its ordinal.
export function makeHeader(salt: Bytes, size: number): Bytes {
  const header = concatBytes(
    MAGIC,
    new Uint8Array([2]),
    salt,
    crypto.getRandomValues(new Uint8Array(16)),
    new Uint8Array(8),
  );
  const view = new DataView(header.buffer);
  view.setUint32(37, Math.floor(size / 0x100000000));
  view.setUint32(41, size % 0x100000000);
  return header;
}
export function frameSize(header: Bytes, total: number): number {
  if (header.length !== FRAME_HEADER || !bytesEqual(header.slice(0, 4), MAGIC) || header[4] !== 2)
    throw new Error('Invalid encrypted stream header.');
  const view = new DataView(header.buffer, header.byteOffset, header.length);
  const size = view.getUint32(37) * 0x100000000 + view.getUint32(41);
  if (
    !Number.isSafeInteger(size) ||
    size <= 0 ||
    FRAME_HEADER + size + Math.ceil(size / FRAME) * FRAME_OVERHEAD !== total
  )
    throw new Error('Invalid encrypted stream length.');
  return size;
}
function aad(header: Bytes, index: number): Bytes {
  const suffix = new Uint8Array(4);
  new DataView(suffix.buffer).setUint32(0, index);
  return concatBytes(header, suffix);
}
export async function sealFrame(
  key: CryptoKey,
  header: Bytes,
  index: number,
  bytes: Bytes,
): Promise<Bytes> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  return concatBytes(
    iv,
    new Uint8Array(
      await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: aad(header, index) },
        key,
        bytes,
      ),
    ),
  );
}
export async function openFrame(
  key: CryptoKey,
  header: Bytes,
  index: number,
  bytes: Bytes,
): Promise<Bytes> {
  return new Uint8Array(
    await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: bytes.slice(0, 12), additionalData: aad(header, index) },
      key,
      bytes.subarray(12),
    ),
  );
}
