// 音の合成。
//
// 「それらしい効果音」ではなく、爆風の波形と伝播そのものを組み立てている。
//
//   音源  : 衝撃波（Friedlander 波）・胴鳴り・星の点火のうなり・乱流散乱の 4 層。
//           正圧相 T がスペクトルのピーク f = 1/(2πT) を決める。
//   伝播  : 遅延（風の移流込み）・1/r の球面拡散・ISO 9613-1 の周波数別大気吸収
//           （FIR に焼いて畳み込む）・水面/地面での反射・風上側の影の領域。
//   定位  : HRTF パンナー。直接音と反射音を別々の方向から鳴らす。
//   反響  : 地形までの往復時間から作った反射列。ゴロゴロという尾はここから出る。
//
// スケジューリングは先読み方式。発音イベントはいったんキューに積み、毎フレーム
// 「今の受音点位置」で到達時刻を解き直してから、直前になったところで
// サンプル精度で WebAudio に載せる。こうすると音が飛んでいる最中に観客が
// 動いても遅延と定位が破綻しない。

import { clamp, smoothstep } from './math.js';

/**
 * 反響を決める地形。
 *  firstEcho : 最寄りの反射面までの往復時間 [s]
 *  diffuse   : 反射が重なり合って連続音になるまでの時間 [s]
 *  length    : 尾の長さ [s]
 */
export const ENVIRONMENTS = {
  water: { label: '水面・海上', firstEcho: 0.10, diffuse: 0.30, length: 1.5, damp: 1100, level: 0.20, reflectance: 0.95, groundDamp: 12000, extraPath: 260 },
  open: { label: '開けた河川敷', firstEcho: 0.16, diffuse: 0.38, length: 2.6, damp: 650, level: 0.32, reflectance: 0.55, groundDamp: 2600, extraPath: 520 },
  valley: { label: '山あい', firstEcho: 0.24, diffuse: 0.55, length: 5.5, damp: 420, level: 0.55, reflectance: 0.60, groundDamp: 2200, extraPath: 900 },
  city: { label: '市街地', firstEcho: 0.06, diffuse: 0.22, length: 2.2, damp: 800, level: 0.42, reflectance: 0.70, groundDamp: 3800, extraPath: 320 },
};

const LOOKAHEAD = 0.12;   // これだけ手前になったら実際にスケジュールする [s]
const FIR_BANDS = 128;    // 大気吸収 FIR の周波数サンプル数
const BUCKET_RATIO = 1.12; // 吸収 FIR を共有する距離ビンの比

export class AudioEngine {
  constructor() {
    this.ctx = null;
    this.enabled = false;
    this.volume = 0.7;
    this.refDistance = 300;   // この距離を音量の基準にする
    this.minDistance = 25;    // これ以上は近づけない（保安距離）
    this.atmo = null;
    this.environment = 'open';
    this.whistlesEnabled = true;
    this.maxWhistles = 2;      // 同時に鳴らす昇り笛の上限

    this._queue = [];
    this._whistles = new Map();
    this._buckets = new Map();
    this._shockCache = new Map();
    this._listener = { pos: [0, 1.7, 300], fwd: [0, 0, -1], up: [0, 1, 0] };
    this._prop = {};
  }

  attach(atmo) { this.atmo = atmo; this._refreshReverbAbsorb(); }

  async enable() {
    if (!this.ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return false;
      this.ctx = new AC();
      this._build();
    }
    if (this.ctx.state === 'suspended') await this.ctx.resume();
    this.enabled = true;
    return true;
  }

  disable() {
    this.enabled = false;
    this._queue.length = 0;
    for (const key of [...this._whistles.keys()]) this.whistleStop(key);
  }

  setVolume(v) {
    this.volume = v;
    if (this.master) this.master.gain.setTargetAtTime(v, this.ctx.currentTime, 0.02);
  }

  setEnvironment(key) {
    this.environment = ENVIRONMENTS[key] ? key : 'open';
    if (this.ctx) {
      this.reverb.buffer = this._buildReverbIR();
      this._refreshReverbAbsorb();
    }
  }

  /** 反射の余分な行路ぶんの大気吸収 FIR を作り直す */
  _refreshReverbAbsorb() {
    if (!this.ctx || !this.atmo || !this.reverbAbsorb) return;
    this.reverbAbsorb.buffer = this._absorptionIR(this.env.extraPath);
  }

  get env() { return ENVIRONMENTS[this.environment] || ENVIRONMENTS.open; }

  /** 気温・湿度が変わると大気吸収も変わるので、焼いた FIR を捨てる */
  invalidateAtmosphere() {
    for (const b of this._buckets.values()) {
      try { b.conv.disconnect(); } catch (e) { /* already gone */ }
    }
    this._buckets.clear();
    this._shockCache.clear();
    this._refreshReverbAbsorb();
  }

  // -------------------------------------------------------------------------
  // グラフの構築
  // -------------------------------------------------------------------------

  _build() {
    const ctx = this.ctx;

    this.master = ctx.createGain();
    this.master.gain.value = this.volume;

    // コンプレッサではなくソフトクリップ。連発で互いにダッキングさせないため。
    this.limiter = ctx.createWaveShaper();
    this.limiter.curve = softClipCurve();
    this.limiter.oversample = '4x';

    this.master.connect(this.limiter);
    this.limiter.connect(ctx.destination);

    this.reverb = ctx.createConvolver();
    this.reverb.normalize = false;
    this.reverb.buffer = this._buildReverbIR();

    // 反射音は地形まで往復するぶん行路が長い。その余分な距離ぶんの
    // 大気吸収を通す（ここを省くと、遠回りしてきた音の方が直接音より
    // 高域が残ってしまい、鳴りが「ざわめき」のように聞こえる）。
    this.reverbAbsorb = ctx.createConvolver();
    this.reverbAbsorb.normalize = false;

    this.reverbBus = ctx.createGain();
    this.reverbBus.gain.value = 1;
    this.reverbBus.connect(this.reverbAbsorb);
    this.reverbAbsorb.connect(this.reverb);
    this.reverb.connect(this.master);
    this._refreshReverbAbsorb();

    this.noise = this._buildNoise(3);
    this.cracklePool = [];
    for (let i = 0; i < 10; i++) this.cracklePool.push(this._buildCrackleTrain());
  }

  /**
   * 爆ぜの粒。星ひとつが爆ぜるとき、金属が細かく飛び散って
   * 数ミリ秒の破裂が何度も連続する。1 発を 1 粒の音にすると
   * 「ポッ…ポッ」と離れて聞こえて拍手のようになってしまうので、
   * 1 イベントぶんを微小破裂の連続として持たせる。
   */
  _buildCrackleTrain() {
    const sr = this.ctx.sampleRate;
    const len = Math.ceil(0.20 * sr);
    const buf = this.ctx.createBuffer(1, len, sr);
    const d = buf.getChannelData(0);
    const n = 5 + Math.floor(Math.random() * 8);
    for (let k = 0; k < n; k++) {
      const at = Math.floor(Math.random() * (len - 400));
      const amp = 0.3 + Math.random() * 0.7;
      const tau = (0.00025 + Math.random() * 0.0007) * sr; // 0.25〜0.95 ms
      const span = Math.min(len - at, Math.ceil(tau * 7));
      for (let i = 0; i < span; i++) {
        d[at + i] += amp * (Math.random() * 2 - 1) * Math.exp(-i / tau);
      }
    }
    let peak = 1e-6;
    for (let i = 0; i < len; i++) peak = Math.max(peak, Math.abs(d[i]));
    for (let i = 0; i < len; i++) d[i] /= peak;
    return buf;
  }

  _buildNoise(seconds) {
    const n = Math.floor(this.ctx.sampleRate * seconds);
    const buf = this.ctx.createBuffer(1, n, this.ctx.sampleRate);
    const d = buf.getChannelData(0);
    let b0 = 0, b1 = 0, b2 = 0;
    for (let i = 0; i < n; i++) {
      const white = Math.random() * 2 - 1;
      b0 = 0.99765 * b0 + white * 0.0990460;
      b1 = 0.96300 * b1 + white * 0.2965164;
      b2 = 0.57000 * b2 + white * 1.0526913;
      d[i] = (b0 + b1 + b2 + white * 0.1848) * 0.22;
    }
    return buf;
  }

  /**
   * 反響のインパルス応答。
   *
   * 最寄りの反射面までの往復時間のあとに反射が届きはじめ、反射の密度は
   * 時間の 2 乗で増えて（Schroeder）すぐに重なり合い、連続した唸りになる。
   * ここを疎なままにすると、一発ずつの反射が独立して聞こえてしまい、
   * ゴロゴロではなく「まばらな拍手」のように聞こえるので、
   * diffuse 秒で飽和するところまで密度を上げている。
   */
  _buildReverbIR() {
    const e = this.env;
    const sr = this.ctx.sampleRate;
    const n = Math.max(1, Math.floor(sr * (e.firstEcho + e.length)));
    const buf = this.ctx.createBuffer(2, n, sr);
    const start = Math.floor(sr * e.firstEcho);
    const damp = Math.exp(-2 * Math.PI * e.damp / sr); // 一次ローパスの係数

    for (let ch = 0; ch < 2; ch++) {
      const d = buf.getChannelData(ch);
      let lp = 0;
      for (let i = start; i < n; i++) {
        const t = (i - start) / sr;
        const decay = Math.exp(-3.5 * t / e.length);
        // 反射密度 ∝ t²。diffuse 秒で飽和して連続的な唸りになる。
        const u = t / e.diffuse;
        const density = clamp(u * u, 0.004, 1);
        const hit = Math.random() < density ? (Math.random() * 2 - 1) / Math.sqrt(density) : 0;
        lp = lp * damp + hit * (1 - damp);
        d[i] = lp * decay;
      }
      // 畳み込みのパワーゲインは Σh² で決まるので、そこを揃える。
      // （RMS で正規化すると長い IR ほど桁違いに大きくなってしまう）
      let energy = 0;
      for (let i = 0; i < n; i++) energy += d[i] * d[i];
      const k = Math.sqrt(0.5 / Math.max(energy, 1e-12));
      for (let i = 0; i < n; i++) d[i] *= k;
    }
    return buf;
  }

  // -------------------------------------------------------------------------
  // 大気吸収：距離ビンごとに FIR を焼いて共有する
  // -------------------------------------------------------------------------

  /**
   * ISO 9613-1 の吸収曲線を零位相 FIR に落として畳み込む。
   * α ∝ f² なので周波数軸ではガウス状に落ちる。biquad のローパスでは
   * 到底再現できないので、周波数サンプリング法で直接 FIR を設計している。
   */
  _absorptionIR(distance) {
    const sr = this.ctx.sampleRate;
    const K = FIR_BANDS;
    const N = 2 * K + 1;
    const c = K;
    const H = new Float64Array(K + 1);
    for (let k = 0; k <= K; k++) {
      const f = Math.max(20, (k / K) * (sr / 2));
      H[k] = this.atmo.absorptionGain(f, distance);
    }
    const buf = this.ctx.createBuffer(1, N, sr);
    const h = buf.getChannelData(0);
    for (let n = 0; n < N; n++) {
      const m = n - c;
      let s = H[0] + H[K] * Math.cos(Math.PI * m);
      for (let k = 1; k < K; k++) s += 2 * H[k] * Math.cos((Math.PI * k * m) / K);
      const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * n) / (N - 1)); // Hann 窓
      h[n] = (s / (2 * K)) * w;
    }
    return buf;
  }

  /** 距離ビンの入口ノードを返す（なければ作る） */
  _bucket(distance) {
    const idx = Math.round(Math.log(Math.max(20, distance) / 20) / Math.log(BUCKET_RATIO));
    let b = this._buckets.get(idx);
    if (!b) {
      const dist = 20 * Math.pow(BUCKET_RATIO, idx);
      const conv = this.ctx.createConvolver();
      conv.normalize = false;
      conv.buffer = this._absorptionIR(dist);
      conv.connect(this.master);
      b = { conv, dist, latency: FIR_BANDS / this.ctx.sampleRate };
      this._buckets.set(idx, b);
    }
    return b;
  }

  // -------------------------------------------------------------------------
  // 爆風波形
  // -------------------------------------------------------------------------

  /**
   * 破裂音の音源波形。
   *
   * 実測の花火騒音は、数百 m の地点で 1/3 オクターブのピークが 80〜200 Hz に来て、
   * 500 Hz〜1 kHz まで裾を引く。そこへ着地させるために 4 層で組む。
   *
   *  1. 衝撃波   Friedlander 波 p(t) = P(1−t/T)e^{−t/T}
   *              スペクトルは |F(ω)| = ω/(1/T² + ω²) で、ピークは f = 1/(2πT)。
   *              つまり **T が音の高さそのものを決める**。割薬は黒色火薬 100 g 程度なので
   *              正圧相は 1 ms 前後（TNT 級のスケーリングを当てると 10 ms 台になり、
   *              ピークが 16 Hz まで落ちて可聴域から消えてしまう）。
   *  2. 胴鳴り   破裂で押し出された高温ガス球が周囲の空気を押し返して振動する。
   *              「ドーン」と聞こえる主成分はここで、共振器で作る。
   *  3. 燃焼のうなり 数百個の星がいっせいに点火して燃え広がる広帯域の音。
   *              高域を含むので、遠距離では大気吸収でほとんど消える。
   *  4. 乱流散乱 大気の渦を通って多重経路で届くため、波面が滲んで角が取れる。
   *              遠い花火の輪郭が甘くなる主因。距離とともに広がりを増やす。
   */
  _burstBuffer(charge, distance, sharp) {
    const sr = this.ctx.sampleRate;
    const key = `${Math.round(charge * 12)}_${Math.round(Math.log(Math.max(distance, 20)) * 8)}_${sharp ? 1 : 0}`;
    const cached = this._shockCache.get(key);
    if (cached) return cached;

    const dist = Math.max(distance, 40);
    const w13 = Math.cbrt(Math.max(charge, 0.02));
    // 正圧相。薬量^(1/3) に比例し、伝播とともに非線形効果で伸びる（∝ r^{1/4}）。
    const T = (sharp ? 0.00042 : 0.00090) * w13 * Math.pow(dist / 100, 0.25);
    const fPeak = 1 / (2 * Math.PI * T);
    // 立ち上がり時間。伝播とともに鈍る。ソニックブームの実測（成層圏から
    // 15 km 伝わって 1〜10 ms）を基準に外挿すると、数百 m では 0.1〜0.4 ms。
    // ここを長く取りすぎると中域まで削れて「こもった太鼓」になる。
    const rise = clamp(7.0e-7 * Math.pow(Math.max(dist, 10), 0.87), 2e-5, 0.02) * (sharp ? 0.5 : 1);

    // 乱流による多重経路。渦を通るたびに波面の一部が散らされるので、
    // 距離が伸びるほど主経路から散乱成分へエネルギーが移り、輪郭が甘くなる。
    const scatterFrac = clamp(dist / 2200, 0, 0.62);
    const taps = Math.round(clamp(2 + dist / 130, 1, 16));
    const spread = clamp(0.0006 * Math.pow(dist / 100, 1.15), 0, 0.05);

    // 胴鳴りの減衰。高温ガス球の脈動は 1 周期ほどで減衰しきる（鐘のように
    // 鳴り続けはしない）ので、周期に対する比で決める。ここを長くすると
    // 純音の「ボッ」になってしまい、破裂音に聞こえない。
    const bodyCycles = sharp ? 0.5 : 0.8;
    const bodyTau = bodyCycles / fPeak;
    const roarDur = sharp ? 0.10 : (0.14 + 0.12 * w13);
    const tail = Math.max(bodyTau * 8, roarDur) + spread + rise + T * 12;
    const len = Math.max(128, Math.ceil(tail * sr));

    const buf = this.ctx.createBuffer(1, len, sr);
    const d = buf.getChannelData(0);

    // --- 1) 衝撃波（乱流で散った複数経路の重ね合わせ） ---
    const shock = new Float32Array(len);
    // 散乱成分は指数的に減衰する尾として分布させる
    const gains = [1 - scatterFrac];
    const offs = [0];
    let scatterSum = 0;
    const rawScatter = [];
    for (let k = 1; k < taps; k++) {
      const u = k / taps;
      const g = Math.exp(-2.2 * u) * (0.4 + 0.6 * Math.random());
      rawScatter.push(g);
      scatterSum += g;
      offs.push(spread * u * (0.6 + 0.8 * Math.random()));
    }
    for (const g of rawScatter) gains.push(scatterFrac * g / (scatterSum || 1));

    let ampSum = 0;
    for (let k = 0; k < gains.length; k++) {
      const off = offs[k];
      const gain = gains[k];
      ampSum += gain;
      const i0 = Math.floor(off * sr);
      const span = Math.min(len - i0, Math.ceil((rise + T * 12) * sr));
      for (let i = 0; i < span; i++) {
        const t = i / sr;
        const lead = t < rise ? smoothstep(0, rise, t) : 1;
        const tt = Math.max(0, t - rise);
        shock[i0 + i] += gain * lead * (1 - tt / T) * Math.exp(-tt / T);
      }
    }
    for (let i = 0; i < len; i++) shock[i] /= ampSum;

    // --- 2) 胴鳴り（高温ガス球の脈動）。衝撃波で共振器を叩く ---
    const body = new Float32Array(len);
    const modes = [
      { f: fPeak * 0.9, tau: bodyTau, g: 1.0 },
      { f: fPeak * 2.4, tau: bodyTau * 0.5, g: 0.35 },
    ];
    for (const m of modes) {
      const w = 2 * Math.PI * Math.min(m.f, sr * 0.45) / sr;
      const r = Math.exp(-1 / (m.tau * sr));
      const a1 = 2 * r * Math.cos(w);
      const a2 = -r * r;
      let y1 = 0, y2 = 0;
      for (let i = 0; i < len; i++) {
        const y = shock[i] + a1 * y1 + a2 * y2;
        y2 = y1; y1 = y;
        body[i] += y * m.g * (1 - r);
      }
    }

    // --- 3) 星の点火のうなり（広帯域）。少し遅れて立ち上がる ---
    const roar = new Float32Array(len);
    {
      const delay = Math.floor((rise + T * 2) * sr);
      const atk = 0.010 * sr;
      // 2 極のバンドパス。玉が大きいほど燃える量が多く、うなりは低くなる。
      const roarF = (sharp ? 1400 : 700) * Math.sqrt(1.26 / w13);
      const wc = 2 * Math.PI * Math.min(roarF, sr * 0.45) / sr;
      const rr = Math.exp(-Math.PI * (sharp ? 1600 : 900) / sr);
      const a1 = 2 * rr * Math.cos(wc), a2 = -rr * rr;
      let y1 = 0, y2 = 0, hp = 0, prev = 0;
      for (let i = delay; i < len; i++) {
        const t = (i - delay) / sr;
        if (t > roarDur) break;
        const env = Math.min(1, (i - delay) / atk) * Math.pow(1 - t / roarDur, 1.8);
        const x = (Math.random() * 2 - 1) * env;
        const y = x + a1 * y1 + a2 * y2;
        y2 = y1; y1 = y;
        // 直流を抜く
        hp = 0.995 * (hp + y - prev); prev = y;
        roar[i] += hp * (1 - rr);
      }
    }

    // --- 混合 ---
    // 広帯域の骨格は衝撃波が担う（|F(ω)| は f_peak を境に ±6 dB/oct の
    // なだらかな山になり、これが破裂音のスペクトルそのもの）。
    // 胴鳴りは低域に厚みを足すだけの脇役に留める。
    const bodyMix = sharp ? 0.05 : 0.10;
    // うなりは点火する星の数に比例する。小玉でこれを効かせすぎると
    // 「パン」ではなく「シュッ」という擦れた音になってしまう。
    const roarMix = (sharp ? 0.22 : 0.15) * w13;
    let peak = 1e-6;
    for (let i = 0; i < len; i++) {
      d[i] = shock[i] + body[i] * bodyMix + roar[i] * roarMix;
      const a = Math.abs(d[i]);
      if (a > peak) peak = a;
    }
    for (let i = 0; i < len; i++) d[i] /= peak;

    if (this._shockCache.size > 120) this._shockCache.clear();
    this._shockCache.set(key, buf);
    return buf;
  }

  _noiseSource(when, duration, rate = 1) {
    const s = this.ctx.createBufferSource();
    s.buffer = this.noise;
    s.playbackRate.value = rate;
    s.loop = true;
    s.start(when, Math.random() * (this.noise.duration - 0.5), duration + 0.05);
    s.stop(when + duration + 0.05);
    return s;
  }

  // -------------------------------------------------------------------------
  // 受音点とスケジューラ
  // -------------------------------------------------------------------------

  updateListener(pos, fwd, up) {
    const L = this._listener;
    L.pos[0] = pos[0]; L.pos[1] = pos[1]; L.pos[2] = pos[2];
    L.fwd[0] = fwd[0]; L.fwd[1] = fwd[1]; L.fwd[2] = fwd[2];
    L.up[0] = up[0]; L.up[1] = up[1]; L.up[2] = up[2];
    if (!this.ctx) return;
    const l = this.ctx.listener;
    const t = this.ctx.currentTime;
    if (l.positionX) {
      l.positionX.setValueAtTime(pos[0], t);
      l.positionY.setValueAtTime(pos[1], t);
      l.positionZ.setValueAtTime(pos[2], t);
      l.forwardX.setValueAtTime(fwd[0], t);
      l.forwardY.setValueAtTime(fwd[1], t);
      l.forwardZ.setValueAtTime(fwd[2], t);
      l.upX.setValueAtTime(up[0], t);
      l.upY.setValueAtTime(up[1], t);
      l.upZ.setValueAtTime(up[2], t);
    } else if (l.setPosition) {
      l.setPosition(pos[0], pos[1], pos[2]);
      l.setOrientation(fwd[0], fwd[1], fwd[2], up[0], up[1], up[2]);
    }
  }

  /** 発音イベントをキューに積む。実際の時刻は毎フレーム解き直される。 */
  _enqueue(pos, vel, render) {
    if (!this.enabled || !this.ctx) return;
    this._queue.push({
      emit: this.ctx.currentTime,
      pos: [pos[0], pos[1], pos[2]],
      vel: vel ? [vel[0], vel[1], vel[2]] : null,
      render,
    });
  }

  /** 毎フレーム呼ぶ */
  frame() {
    if (!this.enabled || !this.ctx || !this.atmo) return;
    const now = this.ctx.currentTime;
    const L = this._listener.pos;

    for (let i = this._queue.length - 1; i >= 0; i--) {
      const ev = this._queue[i];
      const p = this.atmo.soundPropagation(ev.pos, L, this._prop);
      const arrival = ev.emit + p.delay;
      if (arrival <= now + LOOKAHEAD) {
        this._queue.splice(i, 1);
        if (arrival > now - 0.5) ev.render(Math.max(arrival, now + 0.004), p, ev);
      } else if (now - ev.emit > 30) {
        this._queue.splice(i, 1); // 届かないほど遠い
      }
    }

    for (const w of this._whistles.values()) this._updateWhistle(w, now);
  }

  // -------------------------------------------------------------------------
  // 伝播の共通処理
  // -------------------------------------------------------------------------

  /**
   * 音源から受音点までの経路を組む。返り値の `input` に音を流し込む。
   *  - 1/r の球面拡散（頭打ちなし）
   *  - 風上側の影の領域による減衰
   *  - 大気吸収 FIR（距離ビン共有）
   *  - 水面/地面の反射（直接音とわずかに遅れ、鏡像の方向から届く）
   */
  _path(when, prop, srcPos, gain) {
    const ctx = this.ctx;
    const env = this.env;
    const dist = Math.max(this.minDistance, prop.distance);

    const spread = this.refDistance / dist;
    const shadow = Math.pow(10, prop.shadowDb / 20);

    const input = ctx.createGain();
    input.gain.value = gain * spread * shadow;

    const bucket = this._bucket(dist);
    // ビン中心と実距離の差ぶんの広帯域レベルは 1 kHz で補正する
    const trim = this.atmo.absorptionGain(1000, dist) / this.atmo.absorptionGain(1000, bucket.dist);
    const trimGain = ctx.createGain();
    trimGain.gain.value = clamp(trim, 0.05, 20);

    const direct = ctx.createPanner();
    configurePanner(direct, srcPos);

    input.connect(trimGain);
    trimGain.connect(direct);
    direct.connect(bucket.conv);

    // --- 水面/地面での反射 ---
    const hs = Math.max(srcPos[1], 0.5);
    const hl = Math.max(this._listener.pos[1], 0.5);
    const dx = srcPos[0] - this._listener.pos[0];
    const dz = srcPos[2] - this._listener.pos[2];
    const horiz = Math.hypot(dx, dz);
    const rDirect = Math.hypot(horiz, hs - hl);
    const rRefl = Math.hypot(horiz, hs + hl);
    const extra = (rRefl - rDirect) / prop.speed;
    if (extra > 1e-5 && extra < 0.4 && env.reflectance > 0.01) {
      const dl = ctx.createDelay(0.5);
      dl.delayTime.value = extra;
      const rg = ctx.createGain();
      rg.gain.value = env.reflectance * (rDirect / rRefl);
      const rlp = ctx.createBiquadFilter();
      rlp.type = 'lowpass';
      rlp.frequency.value = env.groundDamp; // 地面は高域を吸う。水面はほぼ鏡。
      const rp = ctx.createPanner();
      configurePanner(rp, [srcPos[0], -srcPos[1], srcPos[2]]); // 鏡像の方向から届く
      trimGain.connect(dl); dl.connect(rg); rg.connect(rlp); rlp.connect(rp);
      rp.connect(bucket.conv);
    }

    return { input, latency: bucket.latency };
  }

  _reverbSend(input, charge, dist) {
    const g = this.ctx.createGain();
    g.gain.value = this.env.level * Math.cbrt(Math.max(charge, 0.02))
      * Math.sqrt(this.refDistance / Math.max(dist, this.minDistance)) * 0.5;
    input.connect(g);
    g.connect(this.reverbBus);
  }

  // -------------------------------------------------------------------------
  // 発音
  // -------------------------------------------------------------------------

  /**
   * 開発（破裂）音。
   * @param {object} o {pos, vel, charge, boom, sharp}
   */
  burst(o) {
    this._enqueue(o.pos, o.vel, (when, prop) => {
      const ctx = this.ctx;
      const dist = Math.max(this.minDistance, prop.distance);
      const charge = o.charge * (o.boom ?? 1);
      // 爆風の音圧は Sachs スケーリングで薬量^(1/3) に比例
      const amp = 1.60 * Math.cbrt(Math.max(charge, 0.02));

      const { input, latency } = this._path(when, prop, o.pos, amp);
      const t = Math.max(ctx.currentTime + 0.002, when - latency);

      // 1) 衝撃波そのもの
      const shock = ctx.createBufferSource();
      shock.buffer = this._burstBuffer(charge, dist, !!o.sharp);
      // 玉自体が動いているぶんのドップラー
      shock.playbackRate.value = clamp(dopplerRate(o.pos, o.vel, this._listener.pos, prop.speed), 0.5, 2);
      const sg = ctx.createGain();
      sg.gain.value = 1;
      shock.connect(sg); sg.connect(input);
      shock.start(t);

      this._reverbSend(input, charge, dist);
    });
  }

  /** 打ち上げ（迫撃筒の発射音）。筒の共鳴を持つ。 */
  launch(o) {
    this._enqueue(o.pos, null, (when, prop) => {
      const ctx = this.ctx;
      const dist = Math.max(this.minDistance, prop.distance);
      const amp = 0.75 * Math.cbrt(Math.max(o.charge, 0.02));
      const { input, latency } = this._path(when, prop, o.pos, amp);
      const t = Math.max(ctx.currentTime + 0.002, when - latency);

      const shock = ctx.createBufferSource();
      shock.buffer = this._burstBuffer(o.charge * 0.6, Math.max(dist, 60), false);
      shock.connect(input);
      shock.start(t);

      // 筒の気柱共鳴 f = c / 4L（片側が閉じた管）。L は口径のおよそ 4 倍。
      const L = Math.max(0.4, (o.caliber || 0.15) * 4);
      const f = clamp(prop.speed / (4 * L), 25, 400);
      const ns = this._noiseSource(t, 0.34, 0.7);
      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.value = f;
      bp.Q.value = 2.2; // 鋭すぎると純音の「ボッ」になる
      const g = ctx.createGain();
      g.gain.setValueAtTime(0, t);
      g.gain.linearRampToValueAtTime(0.22, t + 0.006);
      g.gain.exponentialRampToValueAtTime(0.0005, t + 0.34);
      ns.connect(bp); bp.connect(g); g.connect(input);

      this._reverbSend(input, o.charge * 0.5, dist);
    });
  }

  /**
   * 星ひとつぶんの爆ぜ（千輪・チタンの爆発音）。
   * 星の実際の位置と燃え抜けた時刻から呼ばれるので、到達時刻のばらつきと
   * 定位の広がりは幾何から自然に出る。
   */
  crackle(o) {
    this._enqueue(o.pos, o.vel, (when, prop) => {
      const ctx = this.ctx;
      const dist = Math.max(this.minDistance, prop.distance);
      const { input, latency } = this._path(when, prop, o.pos, 0.42 * Math.cbrt(Math.max(o.charge, 0.02)));
      const t = Math.max(ctx.currentTime + 0.002, when - latency);
      const src = ctx.createBufferSource();
      src.buffer = this.cracklePool[(Math.random() * this.cracklePool.length) | 0];
      src.playbackRate.value = 0.8 + Math.random() * 0.5;
      src.connect(input);
      src.start(t);
    });
  }

  /** 分火（八方咲き）の小さな破裂 */
  split(o) {
    this._enqueue(o.pos, o.vel, (when, prop) => {
      const ctx = this.ctx;
      const dist = Math.max(this.minDistance, prop.distance);
      const charge = Math.max(o.charge, 0.02) * 0.06;
      const { input, latency } = this._path(when, prop, o.pos, 1.2 * Math.cbrt(charge));
      const t = Math.max(ctx.currentTime + 0.002, when - latency);
      const shock = ctx.createBufferSource();
      shock.buffer = this._burstBuffer(charge, dist, true);
      shock.connect(input);
      shock.start(t);
      this._reverbSend(input, charge, dist);
    });
  }

  // -------------------------------------------------------------------------
  // 昇り笛（連続音・ドップラー）
  // -------------------------------------------------------------------------

  /**
   * 上昇中の玉に付いた笛。玉は 130 m/s 近くで遠ざかるので、
   * 観測される周波数は f·c/(c+v_r) まで下がる（尺玉で 0.73 倍）。
   * 「今聞こえている音」は過去に放たれたものなので、位置と速度は
   * 遅延時刻（retarded time）まで遡って評価する。
   */
  whistleStart(key, pos, baseFreq = 1150) {
    if (!this.enabled || !this.ctx || !this.whistlesEnabled) return false;
    // 同時に何本も鳴ると、ドップラーで少しずつずれた音同士がうなって
    // サイレンのように聞こえてしまう。本数を絞る。
    if (this._whistles.size >= this.maxWhistles) return false;

    // 近い周波数の笛が同時に鳴るとうなり（10 Hz 差なら 10 Hz の唸り）が出て
    // サイレンのように聞こえる。既に鳴っている笛から十分離す。
    for (let tries = 0; tries < 12; tries++) {
      let tooClose = false;
      for (const w of this._whistles.values()) {
        if (Math.abs(w.baseFreq - baseFreq) < baseFreq * 0.12) { tooClose = true; break; }
      }
      if (!tooClose) break;
      baseFreq = 700 + Math.random() * 700;
    }

    const ctx = this.ctx;

    // 音色：三角波（倍音が 1/n² で落ちる）を軽くローパスし、息のノイズを少し足す。
    // のこぎり波＋共振バンドパスはブザーになるので使わない。
    const osc = ctx.createOscillator();
    osc.type = 'triangle';

    const vib = ctx.createOscillator();
    vib.type = 'sine';
    vib.frequency.value = 5.0 + Math.random() * 1.6;
    const vibGain = ctx.createGain();
    vibGain.gain.value = 6;
    vib.connect(vibGain);
    vibGain.connect(osc.frequency);

    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = baseFreq * 2.2;
    lp.Q.value = 0.7;

    const breath = this._noiseSource(ctx.currentTime, 3600, 1);
    const bnd = ctx.createBiquadFilter();
    bnd.type = 'bandpass';
    bnd.frequency.value = baseFreq;
    bnd.Q.value = 3;
    const breathGain = ctx.createGain();
    breathGain.gain.value = 0.16;

    const gain = ctx.createGain();
    gain.gain.value = 0;

    const panner = ctx.createPanner();
    configurePanner(panner, pos);

    osc.connect(lp); lp.connect(gain);
    breath.connect(bnd); bnd.connect(breathGain); breathGain.connect(gain);
    gain.connect(panner);
    panner.connect(this.master);
    const send = ctx.createGain();
    send.gain.value = this.env.level * 0.12;
    gain.connect(send); send.connect(this.reverbBus);

    osc.start();
    vib.start();

    this._whistles.set(key, {
      osc, vib, lp, bnd, breath, gain, panner, send, baseFreq,
      history: [{ t: ctx.currentTime, x: pos[0], y: pos[1], z: pos[2], vx: 0, vy: 0, vz: 0 }],
      born: ctx.currentTime,
      dead: false,
    });
    return true;
  }

  whistleTrack(key, pos, vel) {
    const w = this._whistles.get(key);
    if (!w || w.dead) return;
    const t = this.ctx.currentTime;
    const h = w.history;
    if (t - h[h.length - 1].t > 0.008) {
      h.push({
        t, x: pos[0], y: pos[1], z: pos[2],
        vx: vel ? vel[0] : 0, vy: vel ? vel[1] : 0, vz: vel ? vel[2] : 0,
      });
      // 700 m 先まで見込んで 3 秒ぶん保持すれば足りる
      while (h.length > 2 && t - h[0].t > 3.5) h.shift();
    }
  }

  whistleStop(key) {
    const w = this._whistles.get(key);
    if (!w) return;
    w.dead = true;
    w.deadAt = this.ctx.currentTime;
  }

  _sampleHistory(h, t) {
    if (!h.length) return null;
    if (t < h[0].t) return null;
    if (t >= h[h.length - 1].t) return h[h.length - 1];
    let lo = 0, hi = h.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (h[mid].t <= t) lo = mid; else hi = mid;
    }
    const a = h[lo], b = h[hi];
    const u = (t - a.t) / Math.max(1e-6, b.t - a.t);
    return {
      t,
      x: a.x + (b.x - a.x) * u, y: a.y + (b.y - a.y) * u, z: a.z + (b.z - a.z) * u,
      vx: a.vx + (b.vx - a.vx) * u, vy: a.vy + (b.vy - a.vy) * u, vz: a.vz + (b.vz - a.vz) * u,
    };
  }

  _updateWhistle(w, now) {
    const ctx = this.ctx;
    const L = this._listener.pos;
    const c = this.atmo.soundSpeedAt(0);

    // 遅延時刻を解く： t_r + |p(t_r) − L| / c = now
    let tr = now;
    let p = null;
    for (let it = 0; it < 4; it++) {
      p = this._sampleHistory(w.history, tr);
      if (!p) break;
      tr = now - Math.hypot(p.x - L[0], p.y - L[1], p.z - L[2]) / c;
    }
    p = p && tr >= w.history[0].t ? this._sampleHistory(w.history, tr) : null;

    // まだ音が届いていない／もう鳴り終わった
    if (!p || (w.dead && tr > w.deadAt)) {
      w.gain.gain.setTargetAtTime(0, now, 0.02);
      if (w.dead && (!p || tr > w.deadAt + 0.3)) this._destroyWhistle(w);
      return;
    }

    const dx = p.x - L[0], dy = p.y - L[1], dz = p.z - L[2];
    const r = Math.max(this.minDistance, Math.hypot(dx, dy, dz));

    // 遅延時刻における視線方向の速度。速度そのものを記録してあるので、
    // 位置の差分を取る必要がない（差分だと階段状になって音程が揺れる）。
    const vr = (p.vx * dx + p.vy * dy + p.vz * dz) / r;

    // 星の燃焼が進むと笛の音程は少し上がる。ドップラーはそれを押し下げる。
    const rising = w.baseFreq * (1 + 0.16 * clamp((tr - w.born) / 5, 0, 1));
    const f = clamp(rising * (c / (c + vr)), 200, 4000);
    w.osc.frequency.setTargetAtTime(f, now, 0.06);
    w.lp.frequency.setTargetAtTime(f * 2.2, now, 0.06);
    w.bnd.frequency.setTargetAtTime(f, now, 0.06);
    w.panner.positionX
      ? (w.panner.positionX.setTargetAtTime(p.x, now, 0.03),
         w.panner.positionY.setTargetAtTime(p.y, now, 0.03),
         w.panner.positionZ.setTargetAtTime(p.z, now, 0.03))
      : w.panner.setPosition(p.x, p.y, p.z);

    // 狭帯域なので、大気吸収はその周波数での減衰量をゲインに掛ければ厳密
    const absorb = this.atmo.absorptionGain(f, r, Math.max(0, p.y * 0.5));
    const prop = this.atmo.soundPropagation([p.x, p.y, p.z], L, this._prop);
    const shadow = Math.pow(10, prop.shadowDb / 20);
    // 昇り笛は本物でも「静かな瞬間にかすかに聞こえる」程度。破裂音より
    // ずっと下に置く（ここを上げすぎるとサイレンのように聞こえる）。
    const g = 0.045 * (this.refDistance / r) * absorb * shadow;
    w.gain.gain.setTargetAtTime(clamp(g, 0, 0.12), now, 0.05);
  }

  _destroyWhistle(w) {
    try { w.osc.stop(); w.vib.stop(); w.breath.stop(); } catch (e) { /* already stopped */ }
    try { w.gain.disconnect(); w.panner.disconnect(); w.send.disconnect(); } catch (e) { /* gone */ }
    for (const [k, v] of this._whistles) if (v === w) this._whistles.delete(k);
  }
}

// ---------------------------------------------------------------------------

function configurePanner(p, pos) {
  p.panningModel = 'HRTF';
  p.distanceModel = 'inverse';
  p.refDistance = 1;
  p.rolloffFactor = 0; // 距離減衰は自前で厳密に掛けるので、向きだけ使う
  if (p.positionX) {
    p.positionX.value = pos[0];
    p.positionY.value = pos[1];
    p.positionZ.value = pos[2];
  } else {
    p.setPosition(pos[0], pos[1], pos[2]);
  }
}

/** 音源が受音点から遠ざかる速度によるドップラー比 */
function dopplerRate(pos, vel, listener, c) {
  if (!vel) return 1;
  const dx = pos[0] - listener[0], dy = pos[1] - listener[1], dz = pos[2] - listener[2];
  const r = Math.hypot(dx, dy, dz) || 1;
  const vr = (vel[0] * dx + vel[1] * dy + vel[2] * dz) / r;
  return c / (c + vr);
}

function softClipCurve() {
  const n = 2048;
  const curve = new Float32Array(n);
  const k = 1.7;
  const norm = Math.tanh(k);
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * 2 - 1;
    curve[i] = Math.tanh(k * x) / norm;
  }
  return curve;
}
