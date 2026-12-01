/**
 * Interval planning for redaction.
 *
 * Markers arrive in milliseconds. They are converted to sample spans with
 * *outward* rounding (floor the start, ceil the end) so the mask can only grow,
 * never shrink, relative to the marked wall-clock interval. Markers are then
 * classified (invalid / clipped / boundary / overlapping) and merged into a set
 * of non-overlapping patches whose replacement mode is resolved deterministically.
 *
 * Marker time semantics: [startMs, endMs) — the end millisecond itself is not
 * part of the marked interval. After conversion the patch covers
 * [startSample, endSample) frames.
 */

export const REPLACEMENTS = Object.freeze(['silence', 'tone']);

const MS_PER_SECOND = 1000;

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function sampleToMs(sample, sampleRate) {
  return (sample / sampleRate) * MS_PER_SECOND;
}

// One frame is this many milliseconds. Consistent with the rest of the file,
// conversion is expressed as ms * (rate / 1000) to keep the units explicit.
function msToSample(ms, sampleRate) {
  return ms * (sampleRate / MS_PER_SECOND);
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function normalizeMarker(raw, index, { sampleRate, sampleCount, defaultReplacement }) {
  const marker = {
    index,
    id: raw && isNonEmptyString(raw.id) ? raw.id : `marker-${index + 1}`,
    input: {
      startMs: raw?.startMs ?? null,
      endMs: raw?.endMs ?? null,
      replacement: raw?.replacement ?? defaultReplacement,
    },
    status: 'invalid',
    invalidReason: null,
    startMs: null,
    endMs: null,
    startSample: null,
    endSample: null,
    clippedStart: false,
    clippedEnd: false,
    boundaryStart: false,
    boundaryEnd: false,
    replacement: raw?.replacement ?? defaultReplacement,
    patchIndexes: [],
    notes: [],
  };

  if (!marker.input.replacement || !REPLACEMENTS.includes(marker.input.replacement)) {
    // A typo in the replacement mode must not silently leave audio unmasked.
    throw new TypeError(
      `marker ${marker.id}: unknown replacement "${marker.input.replacement}" (expected ${REPLACEMENTS.join(' or ')})`,
    );
  }

  const startMs = raw?.startMs;
  const endMs = raw?.endMs;

  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
    marker.invalidReason = {
      code: 'non-finite-time',
      detail: 'startMs and endMs must both be finite numbers',
    };
    return marker;
  }
  if (startMs === endMs) {
    marker.invalidReason = {
      code: 'empty-interval',
      detail: 'startMs equals endMs, so no sample is marked',
    };
    return marker;
  }
  if (startMs > endMs) {
    marker.invalidReason = {
      code: 'reversed-interval',
      detail: 'startMs is after endMs',
    };
    return marker;
  }
  if (endMs <= 0) {
    marker.invalidReason = {
      code: 'outside-file',
      detail: 'marker ends at or before the start of the file',
    };
    marker.startMs = startMs;
    marker.endMs = endMs;
    return marker;
  }
  if (msToSample(startMs, sampleRate) >= sampleCount) {
    marker.invalidReason = {
      code: 'outside-file',
      detail: 'marker starts at or after the end of the file',
    };
    marker.startMs = startMs;
    marker.endMs = endMs;
    return marker;
  }

  const rawStart = Math.floor(msToSample(startMs, sampleRate));
  const rawEnd = Math.ceil(msToSample(endMs, sampleRate));
  const startSample = clamp(rawStart, 0, sampleCount);
  const endSample = clamp(rawEnd, 0, sampleCount);

  if (endSample <= startSample) {
    marker.invalidReason = {
      code: 'empty-after-conversion',
      detail: 'interval collapses to zero samples after conversion',
    };
    marker.startMs = startMs;
    marker.endMs = endMs;
    return marker;
  }

  marker.status = 'applied';
  marker.startMs = sampleToMs(startSample, sampleRate);
  marker.endMs = sampleToMs(endSample, sampleRate);
  marker.startSample = startSample;
  marker.endSample = endSample;
  marker.clippedStart = rawStart < 0;
  marker.clippedEnd = rawEnd > sampleCount;
  marker.boundaryStart = startSample === 0;
  marker.boundaryEnd = endSample === sampleCount;

  if (marker.clippedStart) {
    marker.notes.push('start was outside the file and was clamped to sample 0');
  }
  if (marker.clippedEnd) {
    marker.notes.push('end was outside the file and was clamped to the final sample');
  }
  return marker;
}

function pairConflict(a, b, sampleRate) {
  const overlapStart = Math.max(a.startSample, b.startSample);
  const overlapEnd = Math.min(a.endSample, b.endSample);
  if (overlapStart > overlapEnd) return null;

  const msOverlap = Math.max(a.input.startMs, b.input.startMs) < Math.min(a.input.endMs, b.input.endMs);
  const sameSpan = a.startSample === b.startSample && a.endSample === b.endSample;
  const aContainsB = a.startSample <= b.startSample && a.endSample >= b.endSample;
  const bContainsA = b.startSample <= a.startSample && b.endSample >= a.endSample;

  let type;
  let resolution;
  if (overlapStart === overlapEnd) {
    type = 'adjacent';
    resolution = 'joined into one continuous patch so no unreplaced seam remains between them';
  } else if (sameSpan) {
    type = 'duplicate';
    resolution = 'merged; the shared span is replaced once';
  } else if (aContainsB || bContainsA) {
    type = 'containment';
    resolution = 'merged; the contained marker cannot shorten the outer mask, but its boundaries can split the replacement mode';
  } else {
    type = 'overlap';
    resolution = 'merged into a union; overlapping samples are replaced once';
  }

  const conflict = {
    type,
    markers: [a.id, b.id],
    sampleRange: [overlapStart, overlapEnd],
    timeRangeMs: [sampleToMs(overlapStart, sampleRate), sampleToMs(overlapEnd, sampleRate)],
    inputIntervalsOverlap: msOverlap,
    replacements: [a.replacement, b.replacement],
    resolution,
  };

  if (!msOverlap && overlapStart < overlapEnd) {
    conflict.notes = [
      'the input millisecond intervals do not overlap; outward sample rounding made the converted spans intersect',
    ];
  }
  if (overlapStart < overlapEnd && a.replacement !== b.replacement) {
    conflict.notes = [
      ...(conflict.notes ?? []),
      `replacement conflict: "${b.id}" (later marker) wins on shared samples, so the union is split at marker boundaries`,
    ];
  }
  return conflict;
}

function buildUnionSegments(union) {
  const boundaries = new Set();
  for (const marker of union.markers) {
    boundaries.add(marker.startSample);
    boundaries.add(marker.endSample);
  }
  const points = [...boundaries].sort((x, y) => x - y);
  const atoms = [];
  for (let i = 0; i < points.length - 1; i += 1) {
    const start = points[i];
    const end = points[i + 1];
    if (end <= start) continue;
    // The marker with the highest input index wins where replacements disagree.
    let owner = null;
    for (const marker of union.markers) {
      if (marker.startSample <= start && marker.endSample >= end) {
        if (owner === null || marker.index > owner.index) owner = marker;
      }
    }
    if (owner === null) throw new Error(`no marker covers segment [${start}, ${end})`);
    atoms.push({ startSample: start, endSample: end, replacement: owner.replacement, ownerId: owner.id });
  }

  const segments = [];
  for (const atom of atoms) {
    const previous = segments.at(-1);
    if (previous && previous.replacement === atom.replacement && previous.endSample === atom.startSample) {
      previous.endSample = atom.endSample;
      previous.ownerIds.add(atom.ownerId);
    } else {
      segments.push({
        startSample: atom.startSample,
        endSample: atom.endSample,
        replacement: atom.replacement,
        ownerIds: new Set([atom.ownerId]),
      });
    }
  }
  return segments.map((segment) => ({ ...segment, ownerIds: [...segment.ownerIds] }));
}

/**
 * @param {Array<{id?: string, startMs: number, endMs: number, replacement?: 'silence'|'tone'}>} rawMarkers
 * @param {{sampleRate: number, sampleCount: number, defaultReplacement?: 'silence'|'tone'}} options
 */
export function planRedaction(rawMarkers, options) {
  if (!Array.isArray(rawMarkers)) throw new TypeError('markers must be an array');
  const { sampleRate, sampleCount, defaultReplacement = 'silence' } = options;
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) throw new TypeError('sampleRate must be positive');
  if (!Number.isInteger(sampleCount) || sampleCount <= 0) throw new TypeError('sampleCount must be a positive integer');
  if (!REPLACEMENTS.includes(defaultReplacement)) {
    throw new TypeError(`defaultReplacement must be one of ${REPLACEMENTS.join(', ')}`);
  }

  const markers = rawMarkers.map((raw, index) =>
    normalizeMarker(raw, index, { sampleRate, sampleCount, defaultReplacement }),
  );

  const usable = markers.filter((marker) => marker.status === 'applied');
  const ordered = [...usable].sort(
    (a, b) => a.startSample - b.startSample || a.endSample - b.endSample || a.index - b.index,
  );

  const unions = [];
  for (const marker of ordered) {
    const current = unions.at(-1);
    if (current && marker.startSample <= current.endSample) {
      current.endSample = Math.max(current.endSample, marker.endSample);
      current.markers.push(marker);
    } else {
      unions.push({ startSample: marker.startSample, endSample: marker.endSample, markers: [marker] });
    }
  }

  const conflicts = [];
  const patches = [];
  for (const union of unions) {
    for (let i = 0; i < union.markers.length; i += 1) {
      for (let j = i + 1; j < union.markers.length; j += 1) {
        const conflict = pairConflict(union.markers[i], union.markers[j], sampleRate);
        if (conflict) conflicts.push(conflict);
      }
    }

    const segments = buildUnionSegments(union);
    for (const segment of segments) {
      const patchIndex = patches.length;
      patches.push({
        index: patchIndex,
        startSample: segment.startSample,
        endSample: segment.endSample,
        startMs: sampleToMs(segment.startSample, sampleRate),
        endMs: sampleToMs(segment.endSample, sampleRate),
        frameCount: segment.endSample - segment.startSample,
        replacement: segment.replacement,
        sourceMarkerIds: segment.ownerIds,
      });
      for (const marker of union.markers) {
        if (marker.startSample < segment.endSample && marker.endSample > segment.startSample) {
          marker.patchIndexes.push(patchIndex);
        }
      }
    }
  }

  for (const marker of usable) {
    if (marker.patchIndexes.length === 0) {
      throw new Error(`internal error: marker ${marker.id} produced no patch`);
    }
    marker.merged = marker.patchIndexes.length > 1 || marker.patchIndexes.some(
      (patchIndex) => patches[patchIndex].sourceMarkerIds.length > 1,
    );
    // A marker can be covered by a later marker over its whole span. Then the
    // marker's own replacement mode never reaches the audio. Say so explicitly
    // rather than letting the reader infer it from the patch table.
    const ownFrames = marker.patchIndexes
      .filter((patchIndex) => patches[patchIndex].replacement === marker.replacement)
      .reduce((total, patchIndex) => {
        const patch = patches[patchIndex];
        return total + Math.min(patch.endSample, marker.endSample) - Math.max(patch.startSample, marker.startSample);
      }, 0);
    marker.replacementFrames = ownFrames;
    marker.replacementOverridden = ownFrames === 0;
    if (marker.replacementOverridden) {
      marker.notes.push(
        `replacement mode "${marker.replacement}" was fully overridden by later markers; the samples are still redacted`,
      );
    }
  }

  // Markers that merely touch sample 0 / the final sample are "boundary"; only
  // markers whose input actually extended past the file are "clipped". Keeping
  // the counts separate is part of the report requirement.
  const invalidMarkers = markers.filter((marker) => marker.status === 'invalid');
  const boundaryMarkers = usable.filter((marker) => marker.boundaryStart || marker.boundaryEnd);
  const clippedMarkers = usable.filter((marker) => marker.clippedStart || marker.clippedEnd);
  const conflictedMarkers = markers.filter((marker) => marker.merged === true);
  const pairedConflictTypes = new Set(conflicts.map((conflict) => conflict.type));
  const redactedFrames = patches.reduce((total, patch) => total + patch.frameCount, 0);
  const categoryCounts = { silencePatches: 0, tonePatches: 0 };
  for (const patch of patches) {
    if (patch.replacement === 'silence') categoryCounts.silencePatches += 1;
    else if (patch.replacement === 'tone') categoryCounts.tonePatches += 1;
  }

  return {
    markers,
    patches,
    conflicts,
    summary: {
      totalMarkers: markers.length,
      appliedMarkers: usable.length,
      invalidMarkers: invalidMarkers.length,
      boundaryMarkers: boundaryMarkers.length,
      clippedMarkers: clippedMarkers.length,
      mergedMarkers: conflictedMarkers.length,
      overlappingMarkers: new Set(
        conflicts.filter((conflict) => conflict.type !== 'adjacent').flatMap((conflict) => conflict.markers),
      ).size,
      conflicts: conflicts.length,
      conflictTypes: [...pairedConflictTypes].sort(),
      patchCount: patches.length,
      redactedFrames,
      redactedMs: sampleToMs(redactedFrames, sampleRate),
      coverageRatio: redactedFrames / sampleCount,
      ...categoryCounts,
    },
    rounding: 'start floor, end ceil (mask only grows); interval is [startMs, endMs)',
  };
}
