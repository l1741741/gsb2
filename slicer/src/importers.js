// Local point-cloud importers. Supported text formats:
//   - CSV with a header row containing x,y,z and r/g/b (or red/green/blue)
//   - ASCII PLY (little-endian/binary PLY is rejected with a clear error)
// Colors accept 0..255 and 0..1 (values <= 1 are scaled to 8-bit channels).

function parseScalar(token, row, columnName) {
  const value = Number(token);
  if (!Number.isFinite(value)) {
    throw new TypeError(`row ${row}: column "${columnName}" is not a number (got "${token}")`);
  }
  return value;
}

function splitCsvLine(line) {
  // Minimal RFC-4180-ish splitter: quoted fields with doubled quotes.
  const fields = [];
  let current = '';
  let quoted = false;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (quoted) {
      if (char === '"') {
        if (line[index + 1] === '"') {
          current += '"';
          index += 1;
        } else {
          quoted = false;
        }
      } else {
        current += char;
      }
    } else if (char === '"') {
      quoted = true;
    } else if (char === ',') {
      fields.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  fields.push(current);
  return fields;
}

const COLOR_ALIASES = Object.freeze({
  r: 'r', red: 'r',
  g: 'g', green: 'g',
  b: 'b', blue: 'b',
});

export function parseCsv(text) {
  if (typeof text !== 'string') throw new TypeError('CSV input must be text');
  const lines = text.split(/\r\n|\n|\r/).filter((line) => line.trim().length > 0);
  if (lines.length < 2) throw new TypeError('CSV needs a header row and at least one data row');

  const header = splitCsvLine(lines[0]).map((name) => name.trim().toLowerCase());
  const position = { x: header.indexOf('x'), y: header.indexOf('y'), z: header.indexOf('z') };
  if (position.x < 0 || position.y < 0 || position.z < 0) {
    throw new TypeError('CSV header must contain x, y and z columns');
  }
  const color = {
    r: header.findIndex((name) => COLOR_ALIASES[name] === 'r'),
    g: header.findIndex((name) => COLOR_ALIASES[name] === 'g'),
    b: header.findIndex((name) => COLOR_ALIASES[name] === 'b'),
  };
  const hasColor = color.r >= 0 && color.g >= 0 && color.b >= 0;

  const points = [];
  for (let rowIndex = 1; rowIndex < lines.length; rowIndex += 1) {
    const fields = splitCsvLine(lines[rowIndex]);
    if (fields.length !== header.length) {
      throw new TypeError(`row ${rowIndex}: expected ${header.length} fields, got ${fields.length}`);
    }
    const point = {
      x: parseScalar(fields[position.x], rowIndex, 'x'),
      y: parseScalar(fields[position.y], rowIndex, 'y'),
      z: parseScalar(fields[position.z], rowIndex, 'z'),
    };
    if (hasColor) {
      point.r = scaleChannel(parseScalar(fields[color.r], rowIndex, 'r'));
      point.g = scaleChannel(parseScalar(fields[color.g], rowIndex, 'g'));
      point.b = scaleChannel(parseScalar(fields[color.b], rowIndex, 'b'));
    } else {
      point.r = 128;
      point.g = 128;
      point.b = 128;
    }
    points.push(point);
  }
  return points;
}

function scaleChannel(value) {
  const scaled = value <= 1 ? value * 255 : value;
  if (scaled < 0 || scaled > 255) {
    throw new RangeError(`color channel ${value} is outside 0..255 (or 0..1)`);
  }
  return Math.round(scaled);
}

export function parsePly(text) {
  if (typeof text !== 'string') throw new TypeError('PLY input must be text');
  const lines = text.split(/\r\n|\n|\r/);
  let cursor = 0;

  if (lines[cursor]?.trim() !== 'ply') {
    throw new TypeError('not a PLY file: missing "ply" magic line');
  }
  cursor += 1;

  let format = null;
  let vertexCount = 0;
  const properties = [];
  let headerDone = false;

  while (cursor < lines.length) {
    const line = lines[cursor].trim();
    cursor += 1;
    if (line === 'end_header') {
      headerDone = true;
      break;
    }
    if (line.startsWith('format ')) {
      format = line.split(/\s+/)[1];
    } else if (line.startsWith('element vertex ')) {
      vertexCount = Number(line.split(/\s+/)[2]);
      if (!Number.isInteger(vertexCount) || vertexCount < 0) {
        throw new TypeError('PLY vertex count must be a non-negative integer');
      }
    } else if (line.startsWith('property ')) {
      const tokens = line.split(/\s+/);
      properties.push(tokens[tokens.length - 1].toLowerCase());
    }
  }
  if (!headerDone) throw new TypeError('PLY header is missing "end_header"');
  if (format && format !== 'ascii') {
    throw new TypeError(`only ASCII PLY is supported (this file is "${format}"); convert it to ASCII first`);
  }

  const indexOf = (name) => properties.indexOf(name);
  const ix = indexOf('x');
  const iy = indexOf('y');
  const iz = indexOf('z');
  if (ix < 0 || iy < 0 || iz < 0) throw new TypeError('PLY vertex properties must include x, y and z');
  const ir = indexOf('red');
  const ig = indexOf('green');
  const ib = indexOf('blue');
  const hasColor = ir >= 0 && ig >= 0 && ib >= 0;

  const dataLines = lines.slice(cursor).filter((line) => line.trim().length > 0);
  if (dataLines.length < vertexCount) {
    throw new TypeError(`PLY declares ${vertexCount} vertices but only ${dataLines.length} data rows exist`);
  }

  const points = [];
  for (let row = 0; row < vertexCount; row += 1) {
    const tokens = dataLines[row].trim().split(/\s+/);
    if (tokens.length < properties.length) {
      throw new TypeError(`PLY vertex ${row}: expected ${properties.length} properties, got ${tokens.length}`);
    }
    const point = {
      x: parseScalar(tokens[ix], row, 'x'),
      y: parseScalar(tokens[iy], row, 'y'),
      z: parseScalar(tokens[iz], row, 'z'),
    };
    if (hasColor) {
      point.r = scaleChannel(parseScalar(tokens[ir], row, 'red'));
      point.g = scaleChannel(parseScalar(tokens[ig], row, 'green'));
      point.b = scaleChannel(parseScalar(tokens[ib], row, 'blue'));
    } else {
      point.r = 128;
      point.g = 128;
      point.b = 128;
    }
    points.push(point);
  }
  return points;
}

export function parsePointText(text, fileName = '') {
  const looksLikePly = text.trimStart().startsWith('ply') || fileName.toLowerCase().endsWith('.ply');
  return looksLikePly ? parsePly(text) : parseCsv(text);
}
