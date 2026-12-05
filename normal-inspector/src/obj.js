// Wavefront OBJ parser for small local meshes. Supports v / vt / vn / f with
// positive or negative (relative) 1-based indices and polygon fan
// triangulation. Out-of-range indices are preserved (not clamped) so the
// validator can report them against the original face number.

function resolveIndex(token, count) {
  const raw = Number.parseInt(token, 10);
  if (!Number.isFinite(raw) || raw === 0) return -1;
  return raw > 0 ? raw - 1 : count + raw;
}

function parseRef(token, counts) {
  const [p, t, n] = token.split('/');
  return {
    p: p === undefined || p === '' ? -1 : resolveIndex(p, counts.positions),
    t: t === undefined || t === '' ? -1 : resolveIndex(t, counts.uvs),
    n: n === undefined || n === '' ? -1 : resolveIndex(n, counts.normals),
  };
}

export function parseOBJ(text) {
  const positions = [];
  const uvs = [];
  const normals = [];
  const faces = [];
  let sourceFace = 0;

  const lines = String(text).split(/\r?\n/);
  lines.forEach((raw, lineIndex) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    const parts = line.split(/\s+/);
    const keyword = parts[0];
    if (keyword === 'v') {
      positions.push([Number(parts[1]), Number(parts[2]), Number(parts[3])]);
    } else if (keyword === 'vt') {
      uvs.push([Number(parts[1]), Number(parts[2])]);
    } else if (keyword === 'vn') {
      normals.push([Number(parts[1]), Number(parts[2]), Number(parts[3])]);
    } else if (keyword === 'f') {
      sourceFace += 1;
      const counts = {
        positions: positions.length,
        uvs: uvs.length,
        normals: normals.length,
      };
      const refs = parts.slice(1).map((token) => parseRef(token, counts));
      for (let k = 1; k + 1 < refs.length; k += 1) {
        faces.push({
          sourceFace,
          line: lineIndex + 1,
          corners: [refs[0], refs[k], refs[k + 1]],
        });
      }
    }
  });

  return { positions, uvs, normals, faces };
}
