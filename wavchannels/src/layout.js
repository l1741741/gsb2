import { normaliseLabel } from './labels.js';

/**
 * Resolve whether the programme has a known layout.
 *
 * Returns `{ status: 'declared' | 'provided' | 'unknown', layout, ... }`.
 * The tool never falls back to channel order: 'unknown' means export must
 * be refused until the operator supplies a mapping.
 */
export function resolveLayout({ declaredLayout = null, mappingText = null, channelCount }) {
  if (!Number.isInteger(channelCount) || channelCount <= 0) throw new TypeError('channelCount must be a positive integer');
  if (mappingText !== null && mappingText !== undefined && mappingText !== '') {
    return {
      status: 'provided',
      layout: null,
      mappingText,
      declaredLayout: declaredLayout ? declaredLayout.slice() : null,
      channelCount,
    };
  }
  if (declaredLayout) {
    if (declaredLayout.length !== channelCount) {
      throw new Error(`declared layout names ${declaredLayout.length} channels but the file has ${channelCount}`);
    }
    return {
      status: 'declared',
      layout: declaredLayout.map((label) => normaliseLabel(label)),
      mappingText: null,
      declaredLayout: declaredLayout.slice(),
      channelCount,
    };
  }
  return {
    status: 'unknown',
    layout: null,
    mappingText: null,
    declaredLayout: null,
    channelCount,
    reason: '文件没有声明声道布局（WAVE_FORMAT_PCM/IEEE float 无 channel mask，或 mask = 0），工具不会按默认顺序猜测。',
  };
}
