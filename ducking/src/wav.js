// Node-side wrappers around the pure WAV codec. The codec itself stays
// browser-safe so demo/main.js can import it directly.

import { readFileSync, writeFileSync } from 'node:fs';
import { encodeWav, parseWav, WavError } from './wav-format.js';

export { encodeWav, parseWav, WavError };

export function readWav(path) {
  return parseWav(readFileSync(path), path);
}

/**
 * Encode and write. Returns the encoder's `clipped` count and `peak` so the CLI
 * can report exactly how many samples hit the representable ceiling.
 */
export function writeWav(path, wav) {
  const bytes = encodeWav(wav);
  writeFileSync(path, bytes);
  return { bytes: bytes.length, clipped: bytes.clipped, peak: bytes.peak };
}
