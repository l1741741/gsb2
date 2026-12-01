// SHA-256 of the decoded pixel bytes, used to prove the source file was not
// rewritten. Node's crypto is built in, so no dependency is added.

import { createHash } from 'node:crypto';

export function hashPixels(image) {
  const hash = createHash('sha256');
  hash.update(Buffer.from(image.data.buffer, image.data.byteOffset, image.data.byteLength));
  return hash.digest('hex');
}

export function hashBytes(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}
