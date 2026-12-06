/**
 * Track input format and validation.
 *
 * Edited by hand or produced by the demo generator. All coordinates are in the
 * same local unit (metres are used by the built-in track) and are rendered
 * verbatim after a rigid transform, so what the picture shows is what the data
 * says.
 */

export interface Vec2 {
  readonly x: number;
  readonly y: number;
}

/** A gate is a line segment the car must pass through in order. */
export interface GateData {
  readonly id: string;
  readonly from: Vec2;
  readonly to: Vec2;
}

export interface TrackData {
  readonly name: string;
  /** Display unit for distances, e.g. "m". Optional. */
  readonly unit?: string;
  /** Closed centre line in racing order; first and last point coincide. */
  readonly centreLine: readonly Vec2[];
  /** Start/finish line; the timing origin is progress zero. */
  readonly startFinish: { readonly from: Vec2; readonly to: Vec2 };
  /** Sector gates, ordered along the lap. Each gate must be crossed in order. */
  readonly sectors: readonly GateData[];
}

export interface LapInput {
  readonly id: string;
  readonly label: string;
  readonly samples: readonly TrackSample[];
}

export interface TrackSample {
  /** Milliseconds since the session clock origin; strictly increasing within a lap. */
  readonly t: number;
  readonly x: number;
  readonly y: number;
}

export interface SessionData {
  readonly track: TrackData;
  readonly laps: readonly LapInput[];
}

export class TrackDataError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TrackDataError';
  }
}

function isFinitePoint(value: unknown): value is Vec2 {
  if (!value || typeof value !== 'object') return false;
  const point = value as Partial<Vec2>;
  return Number.isFinite(point.x) && Number.isFinite(point.y);
}

function describePoint(value: unknown): string {
  if (!value || typeof value !== 'object') return 'missing';
  const point = value as Partial<Vec2>;
  return `(${String(point.x)}, ${String(point.y)})`;
}

function requirePoint(value: unknown, path: string): Vec2 {
  if (!isFinitePoint(value)) {
    throw new TrackDataError(`${path} must be a finite {x, y} point, got ${describePoint(value)}`);
  }
  return { x: value.x, y: value.y };
}

function requireSegment(value: unknown, path: string): { from: Vec2; to: Vec2 } {
  if (!value || typeof value !== 'object') throw new TrackDataError(`${path} must be a {from, to} segment`);
  const segment = value as { from?: unknown; to?: unknown };
  const from = requirePoint(segment.from, `${path}.from`);
  const to = requirePoint(segment.to, `${path}.to`);
  if (from.x === to.x && from.y === to.y) {
    throw new TrackDataError(`${path} has coincident endpoints; a gate needs a direction`);
  }
  return { from, to };
}

/**
 * Parse and validate raw session JSON. Throws a single TrackDataError with the
 * first problem found so hand-edited files stay easy to fix.
 */
export function parseSession(input: unknown): SessionData {
  if (!input || typeof input !== 'object') throw new TrackDataError('session must be a JSON object');
  const raw = input as {
    track?: unknown;
    laps?: unknown;
  };
  const rawTrack = raw.track as {
    name?: unknown;
    unit?: unknown;
    centreLine?: unknown;
    startFinish?: unknown;
    sectors?: unknown;
  } | undefined;
  if (!rawTrack || typeof rawTrack !== 'object') throw new TrackDataError('track is required');

  const name = typeof rawTrack.name === 'string' && rawTrack.name.trim() ? rawTrack.name.trim() : 'Untitled track';
  const unit = typeof rawTrack.unit === 'string' && rawTrack.unit.trim() ? rawTrack.unit.trim() : undefined;

  if (!Array.isArray(rawTrack.centreLine) || rawTrack.centreLine.length < 3) {
    throw new TrackDataError('track.centreLine needs at least three points');
  }
  const centreLine = rawTrack.centreLine.map((point, index) => requirePoint(point, `track.centreLine[${index}]`));

  const startFinish = requireSegment(rawTrack.startFinish, 'track.startFinish');

  if (!Array.isArray(rawTrack.sectors)) throw new TrackDataError('track.sectors must be an array');
  const sectors: GateData[] = rawTrack.sectors.map((gate, index) => {
    if (!gate || typeof gate !== 'object') throw new TrackDataError(`track.sectors[${index}] must be an object`);
    const entry = gate as { id?: unknown; from?: unknown; to?: unknown };
    const id = typeof entry.id === 'string' && entry.id.trim() ? entry.id.trim() : `S${index + 1}`;
    const segment = requireSegment(entry, `track.sectors[${index}]`);
    return { id, ...segment };
  });
  const seen = new Set<string>();
  for (const sector of sectors) {
    if (seen.has(sector.id)) throw new TrackDataError(`duplicate sector id "${sector.id}"`);
    seen.add(sector.id);
  }

  if (!Array.isArray(raw.laps)) throw new TrackDataError('laps must be an array');
  const laps: LapInput[] = raw.laps.map((lap, index) => {
    if (!lap || typeof lap !== 'object') throw new TrackDataError(`laps[${index}] must be an object`);
    const entry = lap as { id?: unknown; label?: unknown; samples?: unknown };
    const id = typeof entry.id === 'string' && entry.id.trim() ? entry.id.trim() : `lap-${index + 1}`;
    const label = typeof entry.label === 'string' && entry.label.trim() ? entry.label.trim() : id;
    if (!Array.isArray(entry.samples) || entry.samples.length < 2) {
      throw new TrackDataError(`laps[${index}].samples needs at least two samples`);
    }
    const samples: TrackSample[] = entry.samples.map((sample, sampleIndex) => {
      if (!sample || typeof sample !== 'object') {
        throw new TrackDataError(`laps[${index}].samples[${sampleIndex}] must be an object`);
      }
      const entry2 = sample as { t?: unknown; x?: unknown; y?: unknown };
      if (!Number.isFinite(entry2.t)) throw new TrackDataError(`laps[${index}].samples[${sampleIndex}].t must be a finite millisecond number`);
      if (!Number.isFinite(entry2.x) || !Number.isFinite(entry2.y)) {
        throw new TrackDataError(`laps[${index}].samples[${sampleIndex}] must have finite x and y`);
      }
      return { t: entry2.t as number, x: entry2.x as number, y: entry2.y as number };
    });
    for (let sampleIndex = 1; sampleIndex < samples.length; sampleIndex += 1) {
      if (samples[sampleIndex]!.t <= samples[sampleIndex - 1]!.t) {
        throw new TrackDataError(`laps[${index}].samples timestamps must strictly increase (at sample ${sampleIndex})`);
      }
    }
    return { id, label, samples };
  });
  const lapIds = new Set<string>();
  for (const lap of laps) {
    if (lapIds.has(lap.id)) throw new TrackDataError(`duplicate lap id "${lap.id}"`);
    lapIds.add(lap.id);
  }

  const track: TrackData = unit === undefined
    ? { name, centreLine, startFinish, sectors }
    : { name, unit, centreLine, startFinish, sectors };
  return { track, laps };
}
