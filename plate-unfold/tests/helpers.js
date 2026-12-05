// Helpers shared by the plate-unfold tests.

export function rectangleObj(width, height, { vertices = 4, duplicate = false, z = 0 } = {}) {
  const lines = ['v 0 0 0', `v ${width} 0 0`, `v ${width} ${height} 0`, `v 0 ${height} 0`];
  if (duplicate) {
    // Re-number the same geometry to prove welding is positional.
    lines.push(`v ${width} 0 ${z}`, `v ${width} ${height} ${z}`);
    lines.push(`f 1 5 6`, `f 1 6 4`);
  } else {
    lines.push('f 1 2 3', 'f 1 3 4');
  }
  return lines.join('\n');
}

export function polygonArea(points) {
  let sum = 0;
  for (let i = 0; i < points.length; i += 1) {
    const [x0, y0] = points[i];
    const [x1, y1] = points[(i + 1) % points.length];
    sum += x0 * y1 - x1 * y0;
  }
  return Math.abs(sum / 2);
}

export function recordingContext(width = 640, height = 480) {
  const commands = [];
  const state = { fillStyle: '', strokeStyle: '', lineWidth: 1, font: '', textAlign: 'left', globalAlpha: 1 };
  const record = (name, ...args) => commands.push([name, ...args, { ...state }]);
  const api = {
    canvas: { width, height },
    commands,
    get fillStyle() { return state.fillStyle; },
    set fillStyle(value) { state.fillStyle = value; },
    get strokeStyle() { return state.strokeStyle; },
    set strokeStyle(value) { state.strokeStyle = value; },
    get lineWidth() { return state.lineWidth; },
    set lineWidth(value) { state.lineWidth = value; },
    get font() { return state.font; },
    set font(value) { state.font = value; },
    get textAlign() { return state.textAlign; },
    set textAlign(value) { state.textAlign = value; },
    save() { record('save'); },
    restore() { record('restore'); },
    clearRect(...a) { record('clearRect', ...a); },
    fillRect(...a) { record('fillRect', ...a); },
    beginPath() { record('beginPath'); },
    moveTo(...a) { record('moveTo', ...a); },
    lineTo(...a) { record('lineTo', ...a); },
    closePath() { record('closePath'); },
    stroke() { record('stroke'); },
    fill() { record('fill'); },
    fillText(...a) { record('fillText', ...a); },
    translate(...a) { record('translate', ...a); },
    rotate(...a) { record('rotate', ...a); },
    arc(...a) { record('arc', ...a); },
  };
  return api;
}
