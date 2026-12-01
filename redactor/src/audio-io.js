/**
 * File-level audio I/O.
 *
 * Inputs are uncompressed integer PCM WAV. Everything is read fully into
 * memory: meeting recordings are typically minutes, not hours, and an offline
 * redaction tool values exactness over streaming.
 */

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { decodeWav, encodeWav } from './wav.js';

export function readAudioFile(path) {
  const absolute = resolve(path);
  const bytes = readFileSync(absolute);
  const audio = decodeWav(bytes);
  if (audio.missingData) throw new Error(`${path}: WAV file has no "data" chunk`);
  if (audio.sampleCount === 0) throw new Error(`${path}: WAV file contains no audio frames`);
  return { ...audio, path: absolute, byteLength: bytes.byteLength };
}

export function writeAudioFile(path, channels, sampleRate, bitsPerSample) {
  const absolute = resolve(path);
  mkdirSync(dirname(absolute), { recursive: true });
  const bytes = encodeWav(channels, sampleRate, bitsPerSample);
  writeFileSync(absolute, bytes);
  return { path: absolute, byteLength: bytes.byteLength, bytes };
}

export { decodeWav, encodeWav };
