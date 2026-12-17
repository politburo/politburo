import { REQUEST_BODY_MAX_BYTES } from "@politburo/core";

/**
 * Reads a request's body once, so a held receive can be served it at every
 * ask, and reads no more of it than the core would: once it holds more than
 * the core's `REQUEST_BODY_MAX_BYTES`, it stops, cancels the rest and keeps
 * the first `REQUEST_BODY_MAX_BYTES + 1` bytes, which the core refuses as
 * `request_body_too_large` as it would the whole body. So a body of any size
 * costs the object at most the bound and a byte, plus the chunk it was
 * reading. A request with no body gives `null`.
 */
export async function readBody(request: Request): Promise<Uint8Array | null> {
  if (request.body === null) return null;
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (let read = await reader.read(); !read.done; read = await reader.read()) {
    chunks.push(read.value);
    length += read.value.byteLength;
    if (length > REQUEST_BODY_MAX_BYTES) {
      await reader.cancel();
      break;
    }
  }
  const bytes = new Uint8Array(Math.min(length, REQUEST_BODY_MAX_BYTES + 1));
  let offset = 0;
  for (const chunk of chunks) {
    const part = chunk.subarray(0, bytes.byteLength - offset);
    bytes.set(part, offset);
    offset += part.byteLength;
  }
  return bytes;
}
