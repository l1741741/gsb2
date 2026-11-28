export function formatDbfs(value) {
  if (value === null || value === undefined) return '--';
  if (!Number.isFinite(value)) return value === -Infinity ? '-inf' : '--';
  return value.toFixed(2);
}

export function fmtDuration(seconds) {
  if (!Number.isFinite(seconds)) return '--';
  if (seconds < 1) return `${(seconds * 1000).toFixed(0)} ms`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds - minutes * 60;
  if (minutes === 0) return `${seconds.toFixed(2)} s`;
  return `${minutes}m ${rest.toFixed(2)}s`;
}

/**
 * Render a fixed-width text table.  Widths are computed from the header and
 * all values so columns stay aligned regardless of content.
 */
export function table(rows, columns) {
  const widths = columns.map((column) => {
    const headerWidth = displayWidth(column);
    const cellWidth = rows.reduce((max, row) => Math.max(max, displayWidth(String(row[column] ?? ''))), 0);
    return Math.max(headerWidth, cellWidth);
  });
  const renderRow = (values, isHeader = false) => values
    .map((value, index) => {
      const text = String(value ?? '');
      const padded = value !== undefined && value !== null && isNumeric(value)
        ? text.padStart(widths[index])
        : text.padEnd(widths[index]);
      return padded;
    })
    .join('  ');
  const separator = widths.map((width) => '─'.repeat(width)).join('──');
  const lines = [renderRow(columns, true), separator];
  for (const row of rows) lines.push(renderRow(columns.map((column) => row[column])));
  return lines.join('\n');
}

function isNumeric(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

// CJK glyphs are double width in a monospace terminal; pad by visual width
// rather than code-point count so header columns line up.
function displayWidth(text) {
  let width = 0;
  for (const char of text) width += isWide(char) ? 2 : 1;
  return width;
}

function isWide(char) {
  const code = char.codePointAt(0);
  return (
    (code >= 0x1100 && code <= 0x115f)
    || (code >= 0x2e80 && code <= 0xa4cf && code !== 0x303f)
    || (code >= 0xac00 && code <= 0xd7a3)
    || (code >= 0xf900 && code <= 0xfaff)
    || (code >= 0xfe10 && code <= 0xfe19)
    || (code >= 0xfe30 && code <= 0xfe6f)
    || (code >= 0xff00 && code <= 0xff60)
    || (code >= 0xffe0 && code <= 0xffe6)
    || (code >= 0x1f300 && code <= 0x1f64f)
    || (code >= 0x1f900 && code <= 0x1f9ff)
    || (code >= 0x20000 && code <= 0x3fffd)
  );
}
