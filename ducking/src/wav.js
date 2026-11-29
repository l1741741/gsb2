// Node-side wrappers around the pure WAV format codec.

import { readFileSync, writeFileSync } from 'node:fs';
import { encodeWav, parseWav, WavError } from './wav-format.js';

export { encodeWav, parseWav, WavError };

export function readWav(path) {
  return parseWav(readFileSync(path), path);
}

export function writeWav(path, wav) {
  writeFileSync(path, encodeWav(wav));
}
