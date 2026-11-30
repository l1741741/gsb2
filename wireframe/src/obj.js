// Minimal Wavefront OBJ reader for triangle / polygon meshes.
// Supports: v, f (v, v/vt, v//vn, v/vt/vn), negative relative indices,
// and n-gon faces (fan-triangulated later by the mesh builder).

export function parseOBJ(text) {
  if (typeof text !== 'string' || text.trim() === '') {
    throw new TypeError('OBJ input is empty');
  }
  const positions = [];
  const polygons = [];
  let lineNo = 0;

  for (const rawLine of text.split(/\r?\n/)) {
    lineNo++;
    const line = rawLine.replace(/#.*$/, '').trim();
    if (line === '') continue;
    const tokens = line.split(/\s+/);
    const keyword = tokens[0];

    if (keyword === 'v') {
      const coords = tokens.slice(1, 4).map(Number);
      if (coords.length < 3 || coords.some((v) => !Number.isFinite(v))) {
        throw new TypeError(`OBJ line ${lineNo}: vertex needs three numeric components`);
      }
      positions.push(...coords);
    } else if (keyword === 'f') {
      const poly = [];
      for (const token of tokens.slice(1)) {
        const vertexToken = token.split('/')[0];
        const idx = Number(vertexToken);
        if (!Number.isInteger(idx) || idx === 0) {
          throw new TypeError(`OBJ line ${lineNo}: invalid face index "${token}"`);
        }
        // OBJ indices are 1-based; negative indices count back from the end.
        poly.push(idx > 0 ? idx - 1 : positions.length / 3 + idx);
      }
      if (poly.length < 3) throw new TypeError(`OBJ line ${lineNo}: face needs at least three vertices`);
      polygons.push(poly);
    }
    // vt, vn, g, o, s, mtllib, usemtl and unknown keywords are intentionally ignored.
  }

  if (positions.length === 0) throw new Error('OBJ contains no vertices');
  if (polygons.length === 0) throw new Error('OBJ contains no faces');

  const vertexCount = positions.length / 3;
  for (const poly of polygons) {
    for (const idx of poly) {
      if (idx < 0 || idx >= vertexCount) {
        throw new RangeError(`OBJ face references vertex ${idx}, outside 0..${vertexCount - 1}`);
      }
    }
  }
  return { positions, polygons };
}
