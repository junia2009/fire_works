// 音の合成。
//
// 花火の音で決定的に効くのは「遅れて届く」こと。開発点までの距離を音速で割った
// 時間だけ遅らせて鳴らし、さらに距離に応じて
//   ・振幅を 1/r で減衰（球面波の拡散）
//   ・高域を空気吸収で削る（遠い花火のドンという低い音になる理由）
//   ・遅延の長い分だけ残響（地形・建物からの反射）を伸ばす
// を適用する。

export class AudioEngine {
  constructor() {
    this.ctx = null;
    this.enabled = false;
    this.volume = 0.7;
    this.refDistance = 260; // この距離を基準に音量を正規化
  }

  /** ユーザー操作の中から呼ぶこと（自動再生制限のため） */
  async enable() {
    if (!this.ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return false;
      this.ctx = new AC();

      this.master = this.ctx.createGain();
      this.master.gain.value = this.volume;

      this.comp = this.ctx.createDynamicsCompressor();
      this.comp.threshold.value = -18;
      this.comp.knee.value = 24;
      this.comp.ratio.value = 6;
      this.comp.attack.value = 0.004;
      this.comp.release.value = 0.28;

      this.master.connect(this.comp);
      this.comp.connect(this.ctx.destination);

      // 残響（簡易 IR：指数減衰ノイズ）
      this.reverb = this.ctx.createConvolver();
      this.reverb.buffer = this._makeIR(2.6, 2.4);
      this.reverbGain = this.ctx.createGain();
      this.reverbGain.gain.value = 0.5;
      this.reverbGain.connect(this.reverb);
      this.reverb.connect(this.master);

      this.noise = this._makeNoise(3);
    }
    if (this.ctx.state === 'suspended') await this.ctx.resume();
    this.enabled = true;
    return true;
  }

  disable() {
    this.enabled = false;
  }

  setVolume(v) {
    this.volume = v;
    if (this.master) this.master.gain.value = v;
  }

  _makeNoise(seconds) {
    const n = Math.floor(this.ctx.sampleRate * seconds);
    const buf = this.ctx.createBuffer(1, n, this.ctx.sampleRate);
    const d = buf.getChannelData(0);
    let b0 = 0, b1 = 0, b2 = 0;
    for (let i = 0; i < n; i++) {
      const white = Math.random() * 2 - 1;
      // ややピンク寄りにして自然な質感に
      b0 = 0.99765 * b0 + white * 0.0990460;
      b1 = 0.96300 * b1 + white * 0.2965164;
      b2 = 0.57000 * b2 + white * 1.0526913;
      d[i] = (b0 + b1 + b2 + white * 0.1848) * 0.22;
    }
    return buf;
  }

  _makeIR(seconds, decay) {
    const rate = this.ctx.sampleRate;
    const n = Math.floor(rate * seconds);
    const buf = this.ctx.createBuffer(2, n, rate);
    for (let ch = 0; ch < 2; ch++) {
      const d = buf.getChannelData(ch);
      for (let i = 0; i < n; i++) {
        d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / n, decay) * 0.5;
      }
    }
    return buf;
  }

  _noiseSource(when, duration, playbackRate = 1) {
    const s = this.ctx.createBufferSource();
    s.buffer = this.noise;
    s.playbackRate.value = playbackRate;
    s.loop = true;
    const off = Math.random() * (this.noise.duration - 0.1);
    s.start(when, off, duration + 0.05);
    s.stop(when + duration + 0.05);
    return s;
  }

  /**
   * 開発（破裂）音。
   * @param {number} distance 観測点からの距離 [m]
   * @param {number} soundSpeed 音速 [m/s]
   * @param {number} charge 割薬の相対量
   * @param {number} cutoff 空気吸収で決まるカットオフ周波数 [Hz]
   * @param {number} boom パターン由来の音量倍率
   * @param {boolean} sharp 雷（号砲）のような鋭い音か
   */
  burst(distance, soundSpeed, charge, cutoff, boom = 1, sharp = false) {
    if (!this.enabled || !this.ctx) return;
    const ctx = this.ctx;
    const delay = distance / soundSpeed;
    const t = ctx.currentTime + delay;
    const atten = Math.min(1.6, this.refDistance / Math.max(30, distance));
    const amp = Math.min(1.0, 0.32 * charge * boom * atten);
    if (amp < 0.002) return;

    const bus = ctx.createGain();
    bus.gain.value = 1;
    bus.connect(this.master);
    bus.connect(this.reverbGain);

    // 1) 衝撃波の胴鳴り（低音）
    const osc = ctx.createOscillator();
    const og = ctx.createGain();
    osc.type = 'sine';
    const f0 = sharp ? 130 : 74 / Math.pow(charge, 0.28);
    osc.frequency.setValueAtTime(f0, t);
    osc.frequency.exponentialRampToValueAtTime(Math.max(18, f0 * 0.32), t + (sharp ? 0.22 : 0.55));
    og.gain.setValueAtTime(0, t);
    og.gain.linearRampToValueAtTime(amp * 1.1, t + 0.006);
    og.gain.exponentialRampToValueAtTime(0.0008, t + (sharp ? 0.3 : 0.85));
    osc.connect(og); og.connect(bus);
    osc.start(t); osc.stop(t + 1.1);

    // 2) 破裂そのもの（ノイズ）。距離が遠いほど高域が削れる。
    const dur = sharp ? 0.28 : 0.5;
    const ns = this._noiseSource(t, dur, 1);
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(Math.min(cutoff, 9000), t);
    lp.frequency.exponentialRampToValueAtTime(Math.max(90, cutoff * 0.25), t + dur);
    lp.Q.value = 0.6;
    const hp = ctx.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = 40;
    const ng = ctx.createGain();
    ng.gain.setValueAtTime(0, t);
    ng.gain.linearRampToValueAtTime(amp * (sharp ? 1.5 : 0.95), t + 0.004);
    ng.gain.exponentialRampToValueAtTime(0.0008, t + dur);
    ns.connect(hp); hp.connect(lp); lp.connect(ng); ng.connect(bus);

    // 3) 山や建物に反射して返ってくるゴロゴロ（遠いほど長い）
    const rumbleDur = Math.min(2.6, 0.5 + distance / 260);
    const rs = this._noiseSource(t + 0.05, rumbleDur, 0.55);
    const rf = ctx.createBiquadFilter();
    rf.type = 'lowpass';
    rf.frequency.value = Math.max(120, Math.min(cutoff * 0.5, 900));
    const rg = ctx.createGain();
    rg.gain.setValueAtTime(0, t + 0.05);
    rg.gain.linearRampToValueAtTime(amp * 0.35, t + 0.14);
    rg.gain.exponentialRampToValueAtTime(0.0005, t + 0.05 + rumbleDur);
    rs.connect(rf); rf.connect(rg); rg.connect(bus);
  }

  /** 打ち上げ（筒から出る音） */
  launch(distance, soundSpeed, charge) {
    if (!this.enabled || !this.ctx) return;
    const ctx = this.ctx;
    const t = ctx.currentTime + distance / soundSpeed;
    const atten = Math.min(1.5, this.refDistance / Math.max(30, distance));
    const amp = Math.min(0.6, 0.16 * Math.pow(charge, 0.6) * atten);

    const ns = this._noiseSource(t, 0.3, 0.8);
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(1400, t);
    lp.frequency.exponentialRampToValueAtTime(150, t + 0.28);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(amp, t + 0.008);
    g.gain.exponentialRampToValueAtTime(0.0006, t + 0.3);
    ns.connect(lp); lp.connect(g); g.connect(this.master);
    g.connect(this.reverbGain);

    const osc = ctx.createOscillator();
    const og = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(110, t);
    osc.frequency.exponentialRampToValueAtTime(45, t + 0.25);
    og.gain.setValueAtTime(0, t);
    og.gain.linearRampToValueAtTime(amp * 0.9, t + 0.006);
    og.gain.exponentialRampToValueAtTime(0.0006, t + 0.3);
    osc.connect(og); og.connect(this.master);
    osc.start(t); osc.stop(t + 0.35);
  }

  /** 千輪・爆ぜのパチパチ */
  crackle(distance, soundSpeed, intensity, duration = 1.6) {
    if (!this.enabled || !this.ctx) return;
    const ctx = this.ctx;
    const t0 = ctx.currentTime + distance / soundSpeed + 0.25;
    const atten = Math.min(1.4, this.refDistance / Math.max(30, distance));
    const amp = Math.min(0.5, 0.1 * intensity * atten);
    if (amp < 0.004) return;

    const bus = ctx.createGain();
    bus.gain.value = 1;
    bus.connect(this.master);
    bus.connect(this.reverbGain);

    const ns = this._noiseSource(t0, duration, 1.6);
    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = 3200;
    bp.Q.value = 1.1;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t0);
    // 振幅をランダムに揺らして粒立ちを出す
    const steps = Math.floor(duration / 0.035);
    for (let i = 0; i < steps; i++) {
      const tt = t0 + i * 0.035;
      const env = Math.pow(1 - i / steps, 1.6);
      g.gain.setValueAtTime(Math.max(0.0001, amp * env * Math.pow(Math.random(), 1.5)), tt);
    }
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + duration);
    ns.connect(bp); bp.connect(g); g.connect(bus);
  }

  /** 笛（昇り笛） */
  whistle(distance, soundSpeed, duration) {
    if (!this.enabled || !this.ctx) return;
    const ctx = this.ctx;
    const t = ctx.currentTime + distance / soundSpeed;
    const atten = Math.min(1.2, this.refDistance / Math.max(30, distance));
    const amp = 0.05 * atten;
    const osc = ctx.createOscillator();
    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(900, t);
    osc.frequency.exponentialRampToValueAtTime(1900, t + duration);
    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = 1500;
    bp.Q.value = 8;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(amp, t + 0.08);
    g.gain.setValueAtTime(amp, t + duration * 0.85);
    g.gain.exponentialRampToValueAtTime(0.0004, t + duration);
    osc.connect(bp); bp.connect(g); g.connect(this.master);
    osc.start(t); osc.stop(t + duration + 0.05);
  }
}
