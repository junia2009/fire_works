// 発光色のモデル。
//
// 花火の星の光は大きく2成分:
//   1. 連続スペクトル（黒体放射） … 炭やアルミ・マグネシウムなど金属燃料の白熱
//   2. 線スペクトル（炎色反応）   … SrCl(赤) BaCl(緑) CuCl(青) Na(黄) などの分子・原子発光
// ここでは 1 をプランクの法則から CIE 等色関数で積分して sRGB に落とし、
// 2 は実測クロマティシティに近い線形 RGB として持ち、配合比で混ぜる。

import { clamp, lerp } from './math.js';

const H = 6.62607015e-34;
const C = 2.99792458e8;
const KB = 1.380649e-23;

/** CIE 1931 等色関数の多ローブ・ガウス近似 (Wyman, Sloan & Shirley 2013) */
function gauss(x, mu, s1, s2) {
  const t = (x - mu) / (x < mu ? s1 : s2);
  return Math.exp(-0.5 * t * t);
}
const xBar = (w) => 1.056 * gauss(w, 599.8, 37.9, 31.0) + 0.362 * gauss(w, 442.0, 16.0, 26.7) - 0.065 * gauss(w, 501.1, 20.4, 26.2);
const yBar = (w) => 0.821 * gauss(w, 568.8, 46.9, 40.5) + 0.286 * gauss(w, 530.9, 16.3, 31.1);
const zBar = (w) => 1.217 * gauss(w, 437.0, 11.8, 36.0) + 0.681 * gauss(w, 459.0, 26.0, 13.8);

/** プランクの放射則（波長 nm, 温度 K） */
function planck(wnm, T) {
  const l = wnm * 1e-9;
  return (2 * H * C * C) / Math.pow(l, 5) / (Math.exp((H * C) / (l * KB * T)) - 1);
}

function xyzToLinearSrgb(X, Y, Z, out) {
  let r = 3.2406 * X - 1.5372 * Y - 0.4986 * Z;
  let g = -0.9689 * X + 1.8758 * Y + 0.0415 * Z;
  let b = 0.0557 * X - 0.2040 * Y + 1.0570 * Z;
  // 色域外（負値）は白を足して彩度を落とすことで内側に戻す
  const m = Math.min(r, g, b);
  if (m < 0) { r -= m; g -= m; b -= m; }
  const mx = Math.max(r, g, b, 1e-6);
  out[0] = r / mx; out[1] = g / mx; out[2] = b / mx;
  return out;
}

/** 黒体放射の色（正規化済み線形 sRGB）を温度から計算 */
export function blackbodyRGB(T, out = [0, 0, 0]) {
  T = clamp(T, 800, 12000);
  let X = 0, Y = 0, Z = 0;
  for (let w = 380; w <= 780; w += 5) {
    const p = planck(w, T);
    X += p * xBar(w); Y += p * yBar(w); Z += p * zBar(w);
  }
  return xyzToLinearSrgb(X, Y, Z, out);
}

// 800K〜6000K を 50K 刻みで先に焼いておく（毎フレーム積分すると重い）
const LUT_MIN = 800, LUT_MAX = 6000, LUT_STEP = 50;
const LUT_N = Math.floor((LUT_MAX - LUT_MIN) / LUT_STEP) + 1;
const BB_LUT = new Float32Array(LUT_N * 3);
for (let i = 0; i < LUT_N; i++) {
  const c = blackbodyRGB(LUT_MIN + i * LUT_STEP);
  BB_LUT[i * 3] = c[0]; BB_LUT[i * 3 + 1] = c[1]; BB_LUT[i * 3 + 2] = c[2];
}

export function blackbodyLUT(T, out) {
  const f = clamp((T - LUT_MIN) / LUT_STEP, 0, LUT_N - 1.001);
  const i = f | 0, t = f - i;
  const a = i * 3, b = (i + 1) * 3;
  out[0] = lerp(BB_LUT[a], BB_LUT[b], t);
  out[1] = lerp(BB_LUT[a + 1], BB_LUT[b + 1], t);
  out[2] = lerp(BB_LUT[a + 2], BB_LUT[b + 2], t);
  return out;
}

/**
 * 星（火薬玉）の配合。
 *   emission : 炎色反応の線スペクトル由来の色（線形 RGB）
 *   temp     : 燃焼温度 [K]
 *   metal    : 黒体連続光の比率（金属燃料が多いほど白熱寄り = 1に近い）
 *   burn     : 燃焼速度＝半径の後退速度 [m/s]（1〜3 mm/s が実際の値）
 *   density  : 星の見かけ密度 [kg/m^3]
 *   lum      : 発光効率の相対値（Mg/Al 入りは桁違いに明るい）
 */
export const COMPOSITIONS = {
  strontium:  { label: '紅 (Sr)',        emission: [1.00, 0.075, 0.045], temp: 1950, metal: 0.10, burn: 0.0022, density: 1750, lum: 1.00 },
  calcium:    { label: '橙 (Ca)',        emission: [1.00, 0.320, 0.070], temp: 2050, metal: 0.16, burn: 0.0023, density: 1750, lum: 1.05 },
  sodium:     { label: '黄金 (Na)',      emission: [1.00, 0.700, 0.120], temp: 2100, metal: 0.14, burn: 0.0024, density: 1720, lum: 1.25 },
  barium:     { label: '緑 (Ba)',        emission: [0.230, 1.00, 0.180], temp: 2000, metal: 0.10, burn: 0.0022, density: 1800, lum: 0.95 },
  copper:     { label: '青 (Cu)',        emission: [0.110, 0.330, 1.00], temp: 1900, metal: 0.06, burn: 0.0020, density: 1820, lum: 0.70 },
  purple:     { label: '紫 (Sr+Cu)',     emission: [0.640, 0.150, 1.00], temp: 1950, metal: 0.08, burn: 0.0021, density: 1800, lum: 0.78 },
  aqua:       { label: '空 (Ba+Cu)',     emission: [0.130, 0.780, 1.00], temp: 1980, metal: 0.08, burn: 0.0021, density: 1800, lum: 0.82 },
  magnesium:  { label: '銀閃光 (Mg/Al)', emission: [1.00, 0.980, 0.950], temp: 3300, metal: 0.92, burn: 0.0032, density: 2000, lum: 2.60 },
  titanium:   { label: '銀爆 (Ti)',      emission: [1.00, 0.960, 0.900], temp: 3100, metal: 0.95, burn: 0.0030, density: 2200, lum: 2.20 },
  charcoal:   { label: '錦 (木炭)',      emission: [1.00, 0.460, 0.110], temp: 1750, metal: 0.85, burn: 0.0012, density: 1500, lum: 0.90 },
  glitter:    { label: '閃光点滅 (Sb)',  emission: [1.00, 0.880, 0.620], temp: 2600, metal: 0.70, burn: 0.0018, density: 1850, lum: 1.60 },
  ember:      { label: '残火',           emission: [1.00, 0.400, 0.090], temp: 1500, metal: 1.00, burn: 0.0, density: 900, lum: 0.5 },
};

export const COLOR_KEYS = ['strontium', 'calcium', 'sodium', 'barium', 'copper', 'purple', 'aqua', 'magnesium', 'charcoal', 'glitter'];

const _bb = [0, 0, 0];

/**
 * 配合と現在温度から実際の発光色（線形 RGB）を求める。
 * 温度が下がると線スペクトルは急速に弱まり、赤い連続光だけが残る
 * ＝ 消え際に赤くなるという実際の挙動が出る。
 */
export function compositionColor(comp, temp, out) {
  blackbodyLUT(temp, _bb);
  // 温度低下で炎色反応の寄与が落ちる（励起分子の数が減るため）
  const excite = clamp((temp - 900) / (comp.temp - 900), 0, 1);
  const w = clamp(comp.metal + (1 - excite) * (1 - comp.metal), 0, 1);
  const e = comp.emission;
  out[0] = lerp(e[0], _bb[0], w);
  out[1] = lerp(e[1], _bb[1], w);
  out[2] = lerp(e[2], _bb[2], w);
  return out;
}
