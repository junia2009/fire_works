// 大気モデル：国際標準大気(ISA)の対流圏近似 + 風速シア + 乱流。
// 花火が打ち上がる高度は最大でも 600m 程度なので対流圏下部だけを扱う。

import { noise3, clamp, DEG } from './math.js';

const G0 = 9.80665;        // 標準重力 [m/s^2]
const R_SPECIFIC = 287.058; // 乾燥空気の気体定数 [J/(kg·K)]
const LAPSE = 0.0065;      // 気温減率 [K/m]
const P0 = 101325;         // 海面気圧 [Pa]

/**
 * 形状補正係数：球の Cd に掛けて実際の抗力係数とする。
 * 玉と星はほぼ球だが表面が粗い。火の粉は不定形で、煙は塊としてさらに大きい。
 */
export const SHAPE = { shell: 1.05, star: 1.0, ember: 1.8, smoke: 2.2 };

export class Atmosphere {
  constructor() {
    this.gravity = G0;
    this.groundTempC = 24;   // 地上気温 [°C]
    this.pressure = P0;      // 海面気圧 [Pa]
    this.humidity = 0.6;     // 相対湿度 0..1（音の高域減衰と霞に使う）
    this.windSpeed = 3.0;    // 高度10mでの基準風速 [m/s]
    this.windDirDeg = 60;    // 風の吹いていく方向 [deg]（0 = +X）
    this.turbulence = 0.45;  // 乱流強度 0..1
    this.dragEnabled = true;
    this.time = 0;
  }

  get groundTempK() { return this.groundTempC + 273.15; }

  /** 高度 y[m] の気温 [K] */
  temperatureAt(y) {
    return this.groundTempK - LAPSE * Math.max(0, y);
  }

  /** 高度 y[m] の空気密度 [kg/m^3]（気圧の高度変化を含む barometric formula） */
  densityAt(y) {
    const T0 = this.groundTempK;
    const T = this.temperatureAt(y);
    const exponent = G0 / (R_SPECIFIC * LAPSE); // ≈ 5.2559
    const p = this.pressure * Math.pow(T / T0, exponent);
    return p / (R_SPECIFIC * T);
  }

  /** 空気の粘性係数 [Pa·s]（Sutherland の式）— Reynolds 数に必要 */
  viscosityAt(y) {
    const T = this.temperatureAt(y);
    return 1.458e-6 * Math.pow(T, 1.5) / (T + 110.4);
  }

  /** 音速 [m/s]。花火は音の遅れが体感的にいちばん効くので気温依存で計算する。 */
  soundSpeedAt(y = 0) {
    return 20.0468 * Math.sqrt(this.temperatureAt(y));
  }

  /**
   * 風速ベクトル。
   *  - 地表付近は摩擦で遅い（べき法則 v ∝ h^0.14, 開けた土地の指数）
   *  - 乱流は3次元の値ノイズを移流させて表現（渦が風に流される）
   */
  windAt(x, y, z, out) {
    const s = this.windSpeed;
    if (s === 0 && this.turbulence === 0) { out[0] = out[1] = out[2] = 0; return out; }
    const h = Math.max(1, y);
    const shear = Math.pow(h / 10, 0.14);
    const a = this.windDirDeg * DEG;
    const bx = Math.cos(a) * s * shear;
    const bz = Math.sin(a) * s * shear;

    // 乱流：スケールの違う2オクターブ。渦自体も平均風で流されていく。
    const t = this.time;
    const amp = this.turbulence * (0.8 + 0.25 * s);
    const k1 = 0.011, k2 = 0.037;
    const ox = -bx * t * 0.5, oz = -bz * t * 0.5;
    const n1x = noise3((x + ox) * k1, y * k1, (z + oz) * k1 + 11.3);
    const n1y = noise3((x + ox) * k1 + 5.1, y * k1, (z + oz) * k1);
    const n1z = noise3((x + ox) * k1, y * k1 + 7.7, (z + oz) * k1);
    const n2x = noise3((x + ox) * k2 + 31.0, y * k2, (z + oz) * k2);
    const n2y = noise3((x + ox) * k2, y * k2 + 19.0, (z + oz) * k2);
    const n2z = noise3((x + ox) * k2, y * k2, (z + oz) * k2 + 23.0);

    out[0] = bx + amp * (n1x + 0.5 * n2x);
    out[1] = amp * 0.55 * (n1y + 0.5 * n2y);
    out[2] = bz + amp * (n1z + 0.5 * n2z);
    return out;
  }

  /**
   * 球の抗力係数。Reynolds 数依存（Clift-Gauvin の相関式）。
   * 星（直径 6〜25mm, 数十 m/s）の Re は 10^3〜10^5 で、この領域では
   * Cd ≒ 0.4〜0.5 とほぼ一定になる — その振る舞いが式から自然に出る。
   *
   * 高 Re での「抗力危機」（Cd が 0.1 台まで落ちる現象）は表面が滑らかな
   * 球でのみ起きる。花火玉も星も表面が粗く回転しているため境界層は最初から
   * 乱流で、Cd はこの式の漸近値 0.42 付近に留まる。
   */
  static dragCoefficient(Re) {
    if (Re < 1e-4) return 1e4;
    return 24 / Re * (1 + 0.15 * Math.pow(Re, 0.687)) + 0.42 / (1 + 42500 * Math.pow(Re, -1.16));
  }

  /** 大気による減光（散乱・吸湿による霞）。遠いものほど暗く霞む。 */
  extinction(distance) {
    const beta = 1.1e-4 * (0.6 + this.humidity * 0.9);
    return Math.exp(-beta * distance);
  }

  /** 空気による音の高域吸収の目安（カットオフ周波数 [Hz]） */
  airAbsorptionCutoff(distance) {
    const d = Math.max(1, distance);
    return clamp(22000 * Math.exp(-d / (420 + 700 * (1 - this.humidity))), 220, 20000);
  }
}
