import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseClipText } from '../src/format.ts';
import { buildClipModel, type ClipModel } from '../src/clip.ts';
import {
  buildSessionFromModels,
  DEFAULT_SCENARIO_PARAMS,
  SAMPLE_CLIPS,
} from '../src/scenario.ts';
import { MotionSession } from '../src/session.ts';

export const samplesDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'samples');

export function loadSampleModels(): Map<string, ClipModel> {
  const models = new Map<string, ClipModel>();
  for (const entry of SAMPLE_CLIPS) {
    const text = readFileSync(join(samplesDir, entry.file), 'utf8');
    const clip = parseClipText(text, entry.file);
    models.set(clip.name, buildClipModel(clip));
  }
  return models;
}

export function defaultSession(): MotionSession {
  return buildSessionFromModels(loadSampleModels(), DEFAULT_SCENARIO_PARAMS);
}

export const DEG = Math.PI / 180;
