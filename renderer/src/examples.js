// Example bottle profiles. All dimensions are millimetres.
//
// The label is one full wrap, so its printed width has to match the
// circumference somewhere in the intended band:
//   nominalRadius = width / (2*pi)
//   260 mm wide label  ->  r = 41.4 mm
//   180 mm wide label  ->  r = 28.6 mm
//
// Cases (see README):
//   straight — equal diameter cylinder, radius 40 mm for the whole body.
//   tapered  — gently tapered shoulder/waist; the label band spans the taper.
//   waisted  — strong pinch: from 48 mm down to 26 mm over 30 mm of height.
//   undersized — a 41.4 mm body that cannot take the 260 mm label at all
//                (and an intentionally "too tall" placement variant).

export const BASE_BODY = [
  [0, 41.4],
  [10, 41.4],
  [118, 41.4],
  [128, 31.5],
  [140, 25],
  [212, 25],
  [220, 33],
  [238, 33],
];

export const TAPER_BODY = [
  [0, 41.5],
  [8, 41.5],
  [118, 41.5],
  [140, 37],
  [142, 36.5],
  [196, 36.5],
  [214, 33],
  [238, 33],
];

export const WAIST_BODY = [
  [0, 46],
  [10, 46],
  [126, 46],
  [142, 41],
  [160, 34],
  [172, 34],
  [194, 41],
  [214, 46],
  [222, 39],
  [238, 39],
];

export const UNDERSIZED_BODY = [
  [0, 18],
  [238, 18],
];

export const EXAMPLES = [
  {
    id: 'straight',
    title: '等直径（正常）',
    expectedStatus: 'normal',
    bodyHeight: 238,
    samples: BASE_BODY,
    label: { name: '260mm 全包标', width: 260, height: 96, seamAllowanceMm: 3 },
    bottom: 18,
    startAngle: 0,
  },
  {
    id: 'waisted',
    title: '收腰（需确认）',
    expectedStatus: 'needs-confirmation',
    bodyHeight: 238,
    samples: WAIST_BODY,
    label: { name: '260mm 全包标', width: 260, height: 96, seamAllowanceMm: 3 },
    bottom: 74,
    startAngle: Math.PI / 3,
  },
  {
    id: 'undersized',
    title: '无法容纳（不合法）',
    expectedStatus: 'illegal',
    bodyHeight: 238,
    samples: UNDERSIZED_BODY,
    label: { name: '260mm 全包标（瓶身过小）', width: 260, height: 96, seamAllowanceMm: 3 },
    bottom: 70,
    startAngle: 0,
  },
];
