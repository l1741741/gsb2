// Generated sample meshes (OBJ text). The mirrored strip reproduces the
// reported bug setup: left and right halves share the same UV region, the
// right half mirrors it, and the seam vertex at x = 0 is shared by both
// sides. One extra triangle has real 3D area but UVs collapsed onto a line.

function fmt(x) {
  return Number(x.toFixed(6)).toString();
}

export function mirroredStripOBJ({ segments = 8 } = {}) {
  const cols = segments * 2 + 1;
  const lines = [
    '# gsb2 sample: left-right mirrored UV strip',
    '# left half u: 0 -> 1, right half mirrors u: 1 -> 0 (shared UV region)',
    'o mirrored_strip',
  ];

  for (let row = 0; row < 2; row += 1) {
    for (let c = 0; c < cols; c += 1) {
      const x = -2 + (4 * c) / (cols - 1);
      lines.push(`v ${fmt(x)} ${row} 0`);
    }
  }
  for (let row = 0; row < 2; row += 1) {
    for (let c = 0; c < cols; c += 1) {
      const x = -2 + (4 * c) / (cols - 1);
      const u = 1 - Math.abs(x) / 2;
      lines.push(`vt ${fmt(u)} ${row}`);
    }
  }
  lines.push('vn 0 0 1');

  const idx = (row, c) => row * cols + c + 1; // 1-based
  for (let c = 0; c < cols - 1; c += 1) {
    const a = idx(0, c);
    const b = idx(0, c + 1);
    const d = idx(1, c);
    const e = idx(1, c + 1);
    lines.push(`f ${a}/${a}/1 ${b}/${b}/1 ${e}/${e}/1`);
    lines.push(`f ${a}/${a}/1 ${e}/${e}/1 ${d}/${d}/1`);
  }

  // Defect required by the sample spec: normal 3D area, UV collapsed to a line.
  const base = cols * 2;
  lines.push('# defect: real area, UV collapsed onto a diagonal line');
  lines.push('v 0 1.25 0');
  lines.push('v 0.7 1.25 0');
  lines.push('v 0.35 1.9 0');
  lines.push('vt 0.2 0.2');
  lines.push('vt 0.35 0.35');
  lines.push('vt 0.5 0.5');
  lines.push(`f ${base + 1}/${base + 1}/1 ${base + 2}/${base + 2}/1 ${base + 3}/${base + 3}/1`);

  return `${lines.join('\n')}\n`;
}

// Mirrored strip plus the other two defect classes the tool must locate:
// a zero-length vertex normal and an out-of-range vertex index.
export function defectsOBJ() {
  const lines = mirroredStripOBJ().trimEnd().split('\n');
  const vertexCount = lines.filter((l) => l.startsWith('v ')).length;
  lines.push('# defect: zero-length vertex normal');
  lines.push('vn 0 0 0');
  lines.push('v -0.7 1.25 0');
  lines.push('v -0.35 1.9 0');
  lines.push('v -1.0 1.6 0');
  lines.push(`f ${vertexCount + 1}/1/2 ${vertexCount + 2}/18/2 ${vertexCount + 3}/2/2`);
  lines.push('# defect: vertex index out of range');
  lines.push('f 1/1/1 2/2/1 9999/3/1');
  return `${lines.join('\n')}\n`;
}
