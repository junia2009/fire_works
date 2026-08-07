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

  /** 高度 y[m] の気圧 [Pa]（barometric formula） */
  pressureAt(y) {
    const exponent = G0 / (R_SPECIFIC * LAPSE); // ≈ 5.2559
    return this.pressure * Math.pow(this.temperatureAt(y) / this.groundTempK, exponent);
  }

  /** 高度 y[m] の空気密度 [kg/m^3] */
  densityAt(y) {
    return this.pressureAt(y) / (R_SPECIFIC * this.temperatureAt(y));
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

  /**
   * 大気による音の吸収係数 [dB/m]。ISO 9613-1 に従う。
   *
   * 酸素と窒素の分子の振動緩和による吸収が主で、緩和周波数 frO / frN が
   * 水蒸気のモル濃度に強く依存する。そのため
   *   **乾いた空気ほど高域をよく吸収する**（20 ℃ / 4 kHz で 10%RH ≈ 110 dB/km,
   *   50%RH ≈ 27 dB/km と 4 倍近い差がある）。
   * 直感と逆だが、遠くの花火が湿った夏の夜によく聞こえるのはこのため。
   */
  absorptionCoefficient(freq, altitude = 0) {
    const T = this.temperatureAt(altitude);
    const T0 = 293.15;   // 基準温度 20 ℃
    const T01 = 273.16;  // 水の三重点
    const pr = 101325;
    const pa = this.pressureAt(altitude);

    // 飽和水蒸気圧比 → 水蒸気のモル濃度 h [%]
    const psatRatio = Math.pow(10, -6.8346 * Math.pow(T01 / T, 1.261) + 4.6151);
    const h = clamp(this.humidity, 0, 1) * 100 * psatRatio * (pr / pa);

    // 酸素・窒素の振動緩和周波数
    const frO = (pa / pr) * (24 + 4.04e4 * h * (0.02 + h) / (0.391 + h));
    const frN = (pa / pr) * Math.pow(T / T0, -0.5)
      * (9 + 280 * h * Math.exp(-4.170 * (Math.pow(T / T0, -1 / 3) - 1)));

    const f2 = freq * freq;
    const classical = 1.84e-11 * (pr / pa) * Math.sqrt(T / T0);
    const relaxation = Math.pow(T / T0, -2.5) * (
      0.01275 * Math.exp(-2239.1 / T) / (frO + f2 / frO)
      + 0.1068 * Math.exp(-3352.0 / T) / (frN + f2 / frN)
    );
    return 8.686 * f2 * (classical + relaxation);
  }

  /** 距離 distance[m] を伝わったあとの振幅比（0..1） */
  absorptionGain(freq, distance, altitude = 0) {
    return Math.pow(10, -this.absorptionCoefficient(freq, altitude) * distance / 20);
  }

  /**
   * 風による音の伝播への影響。
   *  advection : 実効音速 c + u·r̂（風下は速く、風上は遅く届く）
   *  shadow    : 風上側で音が上方へ屈折してできる影の領域による減衰 [dB]
   * 影の領域の厳密な扱いには屈折線追跡が要るため、減衰量は実測に合わせた
   * 経験式（風上成分と距離に比例、最大 20 dB）で近似している。
   */
  soundPropagation(from, to, out = {}) {
    const dx = to[0] - from[0], dy = to[1] - from[1], dz = to[2] - from[2];
    const dist = Math.hypot(dx, dy, dz) || 1e-6;
    const w = this._windTmp || (this._windTmp = [0, 0, 0]);
    this.windAt((from[0] + to[0]) * 0.5, Math.max(0, (from[1] + to[1]) * 0.5), (from[2] + to[2]) * 0.5, w);
    // 音源→受音点の向きに沿った風速成分
    const along = (w[0] * dx + w[1] * dy + w[2] * dz) / dist;
    const c = this.soundSpeedAt(Math.max(0, (from[1] + to[1]) * 0.5));
    out.distance = dist;
    out.speed = Math.max(80, c + along);
    out.delay = dist / out.speed;
    out.upwind = Math.max(0, -along);
    // 影の領域は音線が上に曲がりきって初めてできるので、弱い風では効かない
    out.shadowDb = -Math.min(20, 1.2 * Math.max(0, out.upwind - 1) * Math.sqrt(dist / 300));
    return out;
  }
}
