/**
 * 常见纸张预设（mm）。printable 为普通桌面打印机的典型可打印区
 * （四边各留约 5mm 不可打印边距），可在 CLI/界面中覆盖。
 */
export const PAPER_PRESETS = {
  A4: { paper: { width: 210, height: 297 }, printable: { width: 200, height: 287 } },
  A3: { paper: { width: 297, height: 420 }, printable: { width: 287, height: 410 } },
  LETTER: { paper: { width: 215.9, height: 279.4 }, printable: { width: 205.9, height: 269.4 } },
  LEGAL: { paper: { width: 215.9, height: 355.6 }, printable: { width: 205.9, height: 345.6 } },
};

export function resolvePaper(presetName, override) {
  const preset = PAPER_PRESETS[presetName];
  if (!preset) throw new RangeError(`未知纸张预设 ${presetName}，可选: ${Object.keys(PAPER_PRESETS).join(', ')}`);
  return {
    paper: { ...preset.paper, ...(override?.paper ?? {}) },
    printable: { ...preset.printable, ...(override?.printable ?? {}) },
  };
}
