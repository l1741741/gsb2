import { LABEL_BITS } from './labels.js';
import { outputOrder, validateMapping } from './mapping.js';
import { parseWavHeader } from './wav.js';
import { encodeWavFromData } from './wavwriter.js';

/**
 * Produce a re-ordered copy of a WAV, byte-exact in sample format and frame
 * count.  Output channels are written in canonical speaker-mask order for the
 * verified targets, and the header declares that layout explicitly, so the
 * exported copy can never be mistaken for "six channels in some order".
 *
 * Validation performed before any bytes are written:
 *   - mapping must cover every input channel exactly once (missing/duplicate
 *     channels are errors, not defaults),
 *   - target labels must be known and unique,
 *   - indexes outside the file's channel range are errors,
 *   - the source must hold whole frames and must not be truncated.
 */
export function exportReorderCopy(buffer, header, mapping) {
  const channelCount = header.format.channels;
  const validated = validateMapping(mapping, { channelCount });
  const order = outputOrder(validated);

  const bytesPerSample = header.format.bitsPerSample / 8;
  const inputBlockAlign = header.format.blockAlign;
  const outputBlockAlign = channelCount * bytesPerSample;
  if (header.data.length % inputBlockAlign !== 0) {
    throw new Error(`source data length ${header.data.length} is not a whole number of ${inputBlockAlign}-byte frames`);
  }
  if (header.data.truncated) {
    throw new Error('source data chunk is truncated; refusing to export a short copy');
  }

  const frames = header.frames;
  const outLength = frames * outputBlockAlign;
  if (!Number.isSafeInteger(outLength)) throw new Error('file is too large to export in memory');
  const out = Buffer.alloc(outLength);

  const inStart = header.data.offset;
  if (order.sourcePerOutput.every((source, index) => source === index)) {
    // Identity mapping: copy the entire data payload verbatim.
    buffer.copy(out, 0, inStart, inStart + header.data.length);
  } else {
    reorderStrided(buffer, out, {
      frames,
      channels: channelCount,
      bytesPerSample,
      inputStart: inStart,
      inputBlockAlign,
      sourcePerOutput: order.sourcePerOutput,
      outputBlockAlign,
    });
  }

  const outputMask = order.labels.reduce((mask, label) => mask | LABEL_BITS[label], 0);
  const comment = buildComment({ header, mapping: validated, outputLabels: order.labels, frames });
  const outBuffer = encodeWavFromData({
    format: {
      sampleRate: header.format.sampleRate,
      bitsPerSample: header.format.bitsPerSample,
      validBits: header.format.validBits,
      channels: channelCount,
      blockAlign: outputBlockAlign,
    },
    encoding: header.format.encodingName,
    channelMask: outputMask,
    layout: order.labels,
    data: out,
    comment,
    frames,
  });

  // Re-read our own output: cheap proof that the header we wrote is legal
  // and that the frame count and sample format survived.
  const written = parseWavHeader(outBuffer);
  if (written.frames !== frames) throw new Error(`internal: exported ${written.frames} frames, expected ${frames}`);
  if (written.format.channels !== channelCount) throw new Error('internal: exported channel count mismatch');
  if (written.format.bitsPerSample !== header.format.bitsPerSample) throw new Error('internal: bit depth changed');
  if (written.format.sampleRate !== header.format.sampleRate) throw new Error('internal: sample rate changed');
  if (written.format.encoding !== header.format.encoding) throw new Error('internal: encoding changed');
  if ((written.format.layout ?? []).join(',') !== order.labels.join(',')) {
    throw new Error('internal: exported layout does not match the verified mapping');
  }

  return {
    buffer: outBuffer,
    header: written,
    frames,
    sampleRate: header.format.sampleRate,
    bitsPerSample: header.format.bitsPerSample,
    encoding: header.format.encodingName,
    outputLabels: order.labels,
    sourcePerOutput: order.sourcePerOutput,
    mapping: validated,
    sourceFrames: header.frames,
    sourceBytes: buffer.length,
    outputBytes: outBuffer.length,
    comment,
  };
}

function reorderStrided(input, output, layout) {
  const {
    frames, channels, bytesPerSample, inputStart, inputBlockAlign, sourcePerOutput, outputBlockAlign,
  } = layout;
  let inOffset = inputStart;
  let outOffset = 0;
  if (bytesPerSample === 2) {
    for (let frame = 0; frame < frames; frame += 1) {
      for (let channel = 0; channel < channels; channel += 1) {
        output.writeUInt16LE(
          input.readUInt16LE(inOffset + sourcePerOutput[channel] * 2),
          outOffset + channel * 2,
        );
      }
      inOffset += inputBlockAlign;
      outOffset += outputBlockAlign;
    }
    return;
  }
  if (bytesPerSample === 4) {
    for (let frame = 0; frame < frames; frame += 1) {
      for (let channel = 0; channel < channels; channel += 1) {
        output.writeUInt32LE(
          input.readUInt32LE(inOffset + sourcePerOutput[channel] * 4),
          outOffset + channel * 4,
        );
      }
      inOffset += inputBlockAlign;
      outOffset += outputBlockAlign;
    }
    return;
  }
  // 1-byte (8-bit PCM) and 3-byte (24-bit) samples: byte-wise copy preserves
  // the exact stored value without any numeric conversion.
  for (let frame = 0; frame < frames; frame += 1) {
    for (let channel = 0; channel < channels; channel += 1) {
      const src = inOffset + sourcePerOutput[channel] * bytesPerSample;
      const dst = outOffset + channel * bytesPerSample;
      for (let byte = 0; byte < bytesPerSample; byte += 1) output[dst + byte] = input[src + byte];
    }
    inOffset += inputBlockAlign;
    outOffset += outputBlockAlign;
  }
}

function buildComment({ header, mapping, outputLabels, frames }) {
  const pairs = [...mapping]
    .sort((a, b) => a.channel - b.channel)
    .map((entry) => `${entry.channel}:${entry.target}`)
    .join(' ');
  return [
    'wavchannels verified reorder copy',
    `mapping ${pairs}`,
    `output-layout ${outputLabels.join(',')}`,
    `source-format ${header.format.encodingName} ${header.format.bitsPerSample}-bit ${header.format.sampleRate}Hz ${header.format.channels}ch`,
    `frames ${frames}`,
  ].join('; ');
}

/**
 * Compare an exported copy against the source and mapping without trusting
 * the exported header's layout: each output channel's raw bytes must equal
 * the bytes of the source channel the mapping assigned to it.  Used by the
 * CLI as a post-write self-check and by the tests.
 */
export function verifyExportBytes(sourceBuffer, sourceHeader, exportedBuffer, exportedHeader, mapping) {
  const problems = [];
  const sourceFormat = sourceHeader.format;
  const targetFormat = exportedHeader.format;
  if (targetFormat.channels !== sourceFormat.channels) problems.push('channel count changed');
  if (exportedHeader.frames !== sourceHeader.frames) problems.push(`frame count changed: ${sourceHeader.frames} -> ${exportedHeader.frames}`);
  if (targetFormat.sampleRate !== sourceFormat.sampleRate) problems.push('sample rate changed');
  if (targetFormat.bitsPerSample !== sourceFormat.bitsPerSample) problems.push('bit depth changed');
  if (targetFormat.encoding !== sourceFormat.encoding) problems.push('encoding changed');

  const order = outputOrder(validateMapping(mapping, { channelCount: sourceFormat.channels }));
  const bytesPerSample = sourceFormat.bitsPerSample / 8;
  const frames = Math.min(sourceHeader.frames, exportedHeader.frames);
  for (let channel = 0; channel < order.labels.length; channel += 1) {
    const sourceChannel = order.sourcePerOutput[channel];
    for (let frame = 0; frame < frames; frame += 1) {
      const sourceOffset = sourceHeader.data.offset + frame * sourceFormat.blockAlign + sourceChannel * bytesPerSample;
      const targetOffset = exportedHeader.data.offset + frame * targetFormat.blockAlign + channel * bytesPerSample;
      for (let byte = 0; byte < bytesPerSample; byte += 1) {
        if (sourceBuffer[sourceOffset + byte] !== exportedBuffer[targetOffset + byte]) {
          problems.push(`output channel ${channel} (${order.labels[channel]}) differs from source channel ${sourceChannel} at frame ${frame}`);
          return problems;
        }
      }
    }
  }
  return problems;
}
