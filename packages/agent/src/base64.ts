/** Bytes per String.fromCharCode call, well under the engine's limit on arguments. */
const ENCODE_CHUNK_BYTES = 0x8000;

/** Base64 of `bytes`, for data: URLs and the canvas events' ArrayBuffer payloads. */
export function encodeBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let at = 0; at < bytes.length; at += ENCODE_CHUNK_BYTES)
    binary += String.fromCharCode(...bytes.subarray(at, at + ENCODE_CHUNK_BYTES));
  return btoa(binary);
}
