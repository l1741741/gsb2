// Voxel input parsing.
//
// Accepted line forms (blank lines and `#` comments ignored):
//   x, y, z, material            one solid record
//   CHUNK x, y, z                opens a chunk whose origin adds to local coords
//   ENDCHUNK                     closes the current chunk
//
// Fields may be separated by commas, whitespace, or a mix of both. Coordinates
// are integers and may be negative. Axis lengths do not have to match. Chunks
// may appear in any order and may overlap. Empty space is implicit: only solid
// records are read.

const INTEGER = /^[+-]?\d+$/;

export class VoxelParseError extends Error {
  constructor(message, line) {
    super(line === undefined ? message : `${message} (line ${line})`);
    this.name = 'VoxelParseError';
    this.line = line;
  }
}

function splitFields(text) {
  return text.split(/[,\s]+/).filter((field) => field.length > 0);
}

function parseInteger(text, what, line) {
  if (!INTEGER.test(text)) {
    throw new VoxelParseError(`${what} must be an integer, got "${text}"`, line);
  }
  const value = Number(text);
  if (!Number.isSafeInteger(value)) {
    throw new VoxelParseError(`${what} is outside the safe integer range`, line);
  }
  return value;
}

/**
 * Parse a voxel source string.
 *
 * Returns solid records in input order, the chunk grouping that produced them,
 * and line diagnostics. Duplicate / conflict detection happens when the grid is
 * built, so that chunk order cannot influence the verdict.
 */
export function parseVoxels(source) {
  if (typeof source !== 'string') {
    throw new TypeError('voxel source must be a string');
  }
  const voxels = [];
  const chunks = [];
  const diagnostics = { lines: 0 };
  let chunk = null;
  let lineCount = 0;

  const lines = source.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const lineNo = index + 1;
    const raw = lines[index];
    const hash = raw.indexOf('#');
    const text = (hash >= 0 ? raw.slice(0, hash) : raw).trim();
    if (text.length === 0) continue;
    lineCount += 1;

    const fields = splitFields(text);
    const head = fields[0].toUpperCase();

    if (head === 'CHUNK') {
      if (fields.length !== 4) {
        throw new VoxelParseError('CHUNK needs exactly x, y, z (form: "CHUNK x, y, z")', lineNo);
      }
      chunk = {
        origin: [
          parseInteger(fields[1], 'chunk x', lineNo),
          parseInteger(fields[2], 'chunk y', lineNo),
          parseInteger(fields[3], 'chunk z', lineNo),
        ],
        startLine: lineNo,
        endLine: null,
        voxels: [],
      };
      chunks.push(chunk);
      continue;
    }
    if (head === 'ENDCHUNK') {
      if (fields.length !== 1) throw new VoxelParseError('ENDCHUNK takes no arguments', lineNo);
      if (chunk === null) throw new VoxelParseError('ENDCHUNK without an open CHUNK', lineNo);
      chunk.endLine = lineNo;
      chunk = null;
      continue;
    }

    if (fields.length !== 4) {
      throw new VoxelParseError(
        `expected "x, y, z, material" but found ${fields.length} field(s): "${text}"`,
        lineNo,
      );
    }

    const origin = chunk ? chunk.origin : [0, 0, 0];
    const record = {
      x: parseInteger(fields[0], 'x', lineNo) + origin[0],
      y: parseInteger(fields[1], 'y', lineNo) + origin[1],
      z: parseInteger(fields[2], 'z', lineNo) + origin[2],
      material: fields[3],
      line: lineNo,
      chunk: chunk ? chunks.length - 1 : -1,
    };
    if (record.material.length === 0) {
      throw new VoxelParseError('material id is empty', lineNo);
    }
    voxels.push(record);
    if (chunk) chunk.voxels.push(record);
  }

  if (chunk !== null) chunk.endLine = lines.length;

  diagnostics.lines = lineCount;
  return { voxels, chunks, diagnostics };
}
