// 粒子系（物理コア）
//
// 構造体配列(SoA)＋型付き配列で保持し、毎フレーム全粒子について
//   ・高度に応じた空気密度 / 粘性
//   ・相対風速から Reynolds 数 → 抗力係数 Cd → 抗力
//   ・重力 / 浮力（煙）
//   ・星の燃焼による半径・質量の減少と温度変化
// を積分する。抗力は速度に対して陰的に解くので大きな dt でも発散しない。

import { Atmosphere, SHAPE } from './atmosphere.js';
import { COMPOSITIONS, compositionColor } from './color.js';
import { clamp, rand, randn, rng, perturb, TAU, lerp } from './math.js';

export const T_SHELL = 0;
export const T_STAR = 1;
export const T_EMBER = 2;
export const T_SMOKE = 3;
export const T_FLASH = 4;

export const FX_TRAIL = 1;
export const FX_CRACKLE = 2;
export const FX_STROBE = 4;
export const FX_SPLIT = 8;
export const FX_SMOKE = 16;
export const FX_ANNOUNCED = 32; // 音を鳴らし済み（爆ぜの二重発音を防ぐ）

const FLOAT_FIELDS = [
  'px', 'py', 'pz', 'vx', 'vy', 'vz',
  'mass', 'radius', 'r0', 'temp', 'age', 'life',
  'burnRate', 'lum', 'seed', 'timer', 'trailAcc', 'cd', 'meta',
];

export const INSTANCE_STRIDE = 12; // pos3 + vel3 + size + rgb3 + intensity + soft

export class ParticleSystem {
  constructor(capacity = 140000) {
    this.capacity = capacity;
    this.n = 0;
    for (const f of FLOAT_FIELDS) this[f] = new Float32Array(capacity);
    this.type = new Uint8Array(capacity);
    this.fx = new Uint8Array(capacity);
    this.comp = new Array(capacity).fill(null);
    this.payload = new Array(capacity).fill(null);

    this.instances = new Float32Array(capacity * INSTANCE_STRIDE);
    this.events = [];           // 燃焼イベント（音や次段の玉に使う）
    this.quality = 1.0;         // 尾を引く粒の密度スケール
    // 爆ぜる星は数百個あるので、音源分布からこの割合だけ抽出して発音する
    this.crackleSampling = 0.09;
    this.timeScale = 1.0;
    this.smokeEnabled = true;

    this._wind = [0, 0, 0];
    this._dir = [0, 0, 0];
    this._tmp = [0, 0, 0];
    this._col = [0, 0, 0];
    this.stats = { stars: 0, embers: 0, smoke: 0, shells: 0 };
  }

  clear() { this.n = 0; this.events.length = 0; }

  _alloc() {
    if (this.n >= this.capacity) return -1;
    return this.n++;
  }

  /** swap-remove。呼び出し側はインデックスを進めずに再処理すること。 */
  _kill(i) {
    const last = --this.n;
    if (i !== last) {
      for (const f of FLOAT_FIELDS) this[f][i] = this[f][last];
      this.type[i] = this.type[last];
      this.fx[i] = this.fx[last];
      this.comp[i] = this.comp[last];
      this.payload[i] = this.payload[last];
    }
    this.comp[last] = null;
    this.payload[last] = null;
  }

  // -------------------------------------------------------------------------
  // 生成
  // -------------------------------------------------------------------------

  /** 打ち上げ玉（尺玉本体）。fuse[s] 後に導火線が燃え尽きて開発（かいはつ）する。 */
  spawnShell(pos, vel, shell, fuse) {
    const i = this._alloc();
    if (i < 0) return -1;
    this.px[i] = pos[0]; this.py[i] = pos[1]; this.pz[i] = pos[2];
    this.vx[i] = vel[0]; this.vy[i] = vel[1]; this.vz[i] = vel[2];
    this.type[i] = T_SHELL;
    this.fx[i] = FX_TRAIL | FX_SMOKE;
    this.comp[i] = COMPOSITIONS.charcoal;
    this.payload[i] = shell;
    this.mass[i] = shell.mass;
    this.radius[i] = shell.caliber * 0.5;
    this.r0[i] = this.radius[i];
    this.temp[i] = 2100;
    this.age[i] = 0;
    this.life[i] = 30;
    this.burnRate[i] = 0;
    this.lum[i] = 1.4;
    this.seed[i] = rng() * 1000;
    this.timer[i] = fuse;
    this.trailAcc[i] = 0;
    this.cd[i] = SHAPE.shell; // 回転する球殻
    this.meta[i] = 0;
    return i;
  }

  /**
   * 星（光る玉）。radius は実寸 [m]。5号玉の星でおおよそ 10〜14mm。
   */
  spawnStar(pos, vel, comp, radius, fxFlags = 0, opts = {}) {
    const i = this._alloc();
    if (i < 0) return -1;
    this.px[i] = pos[0]; this.py[i] = pos[1]; this.pz[i] = pos[2];
    this.vx[i] = vel[0]; this.vy[i] = vel[1]; this.vz[i] = vel[2];
    this.type[i] = T_STAR;
    this.fx[i] = fxFlags;
    this.comp[i] = comp;
    this.payload[i] = opts.payload || null;
    this.radius[i] = radius;
    this.r0[i] = radius;
    this.mass[i] = comp.density * (4 / 3) * Math.PI * radius * radius * radius;
    this.temp[i] = comp.temp;
    this.age[i] = 0;
    this.life[i] = opts.life || 30;
    this.burnRate[i] = (opts.burnRate ?? comp.burn) * (0.9 + 0.2 * rng());
    this.lum[i] = comp.lum * (opts.lum ?? 1);
    this.seed[i] = rng() * 1000;
    this.timer[i] = opts.timer ?? 0;
    this.trailAcc[i] = 0;
    this.cd[i] = SHAPE.star;
    this.meta[i] = opts.meta ?? 0;
    return i;
  }

  /** 尾を引く火の粉。燃料を持たず冷えていくだけ。 */
  spawnEmber(x, y, z, vx, vy, vz, temp, radius, life, comp) {
    const i = this._alloc();
    if (i < 0) return -1;
    this.px[i] = x; this.py[i] = y; this.pz[i] = z;
    this.vx[i] = vx; this.vy[i] = vy; this.vz[i] = vz;
    this.type[i] = T_EMBER;
    this.fx[i] = 0;
    this.comp[i] = comp || COMPOSITIONS.ember;
    this.payload[i] = null;
    this.radius[i] = radius;
    this.r0[i] = radius;
    this.mass[i] = 900 * (4 / 3) * Math.PI * radius * radius * radius;
    this.temp[i] = temp;
    this.age[i] = 0;
    this.life[i] = life;
    this.burnRate[i] = 0;
    this.lum[i] = 0.55;
    this.seed[i] = rng() * 1000;
    this.timer[i] = 0;
    this.trailAcc[i] = 0;
    this.cd[i] = SHAPE.ember; // 不定形なので球より抵抗が大きい
    this.meta[i] = 0;
    return i;
  }

  spawnSmoke(x, y, z, vx, vy, vz, radius, life) {
    if (!this.smokeEnabled) return -1;
    const i = this._alloc();
    if (i < 0) return -1;
    this.px[i] = x; this.py[i] = y; this.pz[i] = z;
    this.vx[i] = vx; this.vy[i] = vy; this.vz[i] = vz;
    this.type[i] = T_SMOKE;
    this.fx[i] = 0;
    this.comp[i] = null;
    this.payload[i] = null;
    this.radius[i] = radius;
    this.r0[i] = radius;
    this.mass[i] = 0.35 * (4 / 3) * Math.PI * radius * radius * radius;
    this.temp[i] = 700;
    this.age[i] = 0;
    this.life[i] = life;
    this.burnRate[i] = 0;
    this.lum[i] = 1;
    this.seed[i] = rng() * 1000;
    this.timer[i] = 0;
    this.trailAcc[i] = 0;
    this.cd[i] = SHAPE.smoke;
    this.meta[i] = 0;
    return i;
  }

  /** 開発の瞬間の閃光（一瞬だけ非常に明るい球） */
  spawnFlash(x, y, z, size, power, life = 0.13) {
    const i = this._alloc();
    if (i < 0) return -1;
    this.px[i] = x; this.py[i] = y; this.pz[i] = z;
    this.vx[i] = 0; this.vy[i] = 0; this.vz[i] = 0;
    this.type[i] = T_FLASH;
    this.fx[i] = 0;
    this.comp[i] = COMPOSITIONS.magnesium;
    this.payload[i] = null;
    this.radius[i] = size;
    this.r0[i] = size;
    this.mass[i] = 1e9; // 風で動かない
    this.temp[i] = 4200;
    this.age[i] = 0;
    this.life[i] = life;
    this.burnRate[i] = 0;
    this.lum[i] = power;
    this.seed[i] = rng() * 1000;
    this.timer[i] = 0;
    this.trailAcc[i] = 0;
    this.cd[i] = 0;
    this.meta[i] = 0;
    return i;
  }

  // -------------------------------------------------------------------------
  // 積分
  // -------------------------------------------------------------------------

  update(dt, atmo) {
    if (dt <= 0) return;
    // 抗力の時定数が短い微粒子があるため、必要に応じて分割する
    const sub = clamp(Math.ceil(dt / (1 / 140)), 1, 5);
    const h = dt / sub;
    for (let s = 0; s < sub; s++) this._step(h, atmo);
    this._collectStats();
  }

  _step(dt, atmo) {
    const wind = this._wind;
    const g = atmo.gravity;
    const useDrag = atmo.dragEnabled;
    // このステップの開始時点に存在した粒子だけを回す（尾から生まれた粒子は次ステップから）
    let end = this.n;

    for (let i = 0; i < end; i++) {
      const type = this.type[i];
      let x = this.px[i], y = this.py[i], z = this.pz[i];
      let vx = this.vx[i], vy = this.vy[i], vz = this.vz[i];

      this.age[i] += dt;

      if (type !== T_FLASH) {
        const rho = atmo.densityAt(y);

        // --- 抗力（相対風速に対して作用する） ---
        if (useDrag) {
          atmo.windAt(x, y, z, wind);
          let rx = vx - wind[0], ry = vy - wind[1], rz = vz - wind[2];
          const speed = Math.hypot(rx, ry, rz);
          if (speed > 1e-4) {
            const r = this.radius[i];
            const mu = atmo.viscosityAt(y);
            const Re = (rho * speed * 2 * r) / mu;
            const Cd = Atmosphere.dragCoefficient(Re) * this.cd[i]; // cd[] は形状補正
            const A = Math.PI * r * r;
            const k = (0.5 * rho * Cd * A) / this.mass[i]; // dv/dt = -k|v|v
            // 陰的（1D 厳密解と同形）に解くので dt が大きくても速度は反転しない
            const damp = 1 / (1 + k * speed * dt);
            rx *= damp; ry *= damp; rz *= damp;
          }
          vx = rx + wind[0]; vy = ry + wind[1]; vz = rz + wind[2];
        }

        // --- 重力と浮力 ---
        if (type === T_SMOKE) {
          // 高温ガスの浮力：温度差による密度差。冷えるにつれ効かなくなる。
          const tAir = atmo.temperatureAt(y);
          const rhoS = rho * (tAir / Math.max(tAir, this.temp[i]));
          vy += g * ((rho - rhoS) / Math.max(rhoS, 1e-3)) * dt * 0.35;
        } else {
          vy -= g * dt;
        }

        x += vx * dt; y += vy * dt; z += vz * dt;
      }

      this.px[i] = x; this.py[i] = y; this.pz[i] = z;
      this.vx[i] = vx; this.vy[i] = vy; this.vz[i] = vz;

      // --- 種別ごとの状態遷移 ---
      let dead = false;
      switch (type) {
        case T_SHELL: dead = this._updateShell(i, dt, atmo); break;
        case T_STAR:  dead = this._updateStar(i, dt, atmo); break;
        case T_EMBER: dead = this._updateEmber(i, dt, atmo); break;
        case T_SMOKE: dead = this._updateSmoke(i, dt); break;
        case T_FLASH: dead = this.age[i] >= this.life[i]; break;
      }

      if (!dead && type !== T_SMOKE && type !== T_FLASH && y <= 0 && vy < 0) dead = true;
      if (!dead && this.age[i] > this.life[i]) dead = true;

      if (dead) { this._kill(i); i--; end--; }
    }
  }

  _updateShell(i, dt, atmo) {
    this.timer[i] -= dt;
    // 昇り星（打ち上げ中の尾）
    this.trailAcc[i] += dt * 260 * this.quality;
    const speed = Math.hypot(this.vx[i], this.vy[i], this.vz[i]);
    while (this.trailAcc[i] >= 1) {
      this.trailAcc[i] -= 1;
      const jx = randn() * 0.5, jy = randn() * 0.5, jz = randn() * 0.5;
      const back = -0.12 - 0.1 * rng();
      this.spawnEmber(
        this.px[i], this.py[i], this.pz[i],
        this.vx[i] * back + jx, this.vy[i] * back * 0.6 + jy, this.vz[i] * back + jz,
        rand(1900, 2500), rand(0.0004, 0.0011), rand(0.35, 0.9), COMPOSITIONS.charcoal
      );
    }
    if (this.smokeEnabled && rng() < dt * 12 * this.quality) {
      this.spawnSmoke(this.px[i], this.py[i], this.pz[i],
        this.vx[i] * -0.05 + randn(), randn() * 0.5, this.vz[i] * -0.05 + randn(),
        rand(0.8, 1.6), rand(6, 11));
    }
    if (this.timer[i] <= 0 || (this.py[i] > 6 && this.vy[i] < 0 && speed < 6)) {
      this.events.push({
        kind: 'burst', shell: this.payload[i],
        x: this.px[i], y: this.py[i], z: this.pz[i],
        vx: this.vx[i], vy: this.vy[i], vz: this.vz[i],
      });
      return true;
    }
    return false;
  }

  _updateStar(i, dt, atmo) {
    const comp = this.comp[i];
    // 燃焼＝表面が一定速度で後退する（線燃焼速度モデル）
    if (this.burnRate[i] > 0) {
      const r = this.radius[i] - this.burnRate[i] * dt;
      if (r <= 2e-4) {
        // 燃え尽き：残り火と煙を吐いて消える
        if (rng() < 0.35) {
          this.spawnEmber(this.px[i], this.py[i], this.pz[i],
            this.vx[i] * 0.8 + randn(), this.vy[i] * 0.8 + randn(), this.vz[i] * 0.8 + randn(),
            1500, 0.0006, rand(0.2, 0.5), COMPOSITIONS.ember);
        }
        if (this.smokeEnabled && rng() < 0.10 * this.quality) {
          this.spawnSmoke(this.px[i], this.py[i], this.pz[i],
            this.vx[i] * 0.1 + randn() * 0.4, randn() * 0.3, this.vz[i] * 0.1 + randn() * 0.4,
            rand(0.6, 1.3), rand(5, 9));
        }
        return true;
      }
      this.radius[i] = r;
      this.mass[i] = comp.density * (4 / 3) * Math.PI * r * r * r;
    }

    const fxb = this.fx[i];

    // 尾（菊・柳）
    if (fxb & FX_TRAIL) {
      const rate = this.meta[i] > 0 ? this.meta[i] : 55;
      this.trailAcc[i] += dt * rate * this.quality;
      while (this.trailAcc[i] >= 1) {
        this.trailAcc[i] -= 1;
        const sp = 0.7;
        this.spawnEmber(
          this.px[i], this.py[i], this.pz[i],
          this.vx[i] * 0.25 + randn() * sp, this.vy[i] * 0.25 + randn() * sp, this.vz[i] * 0.25 + randn() * sp,
          this.temp[i] * rand(0.72, 0.92), rand(0.0004, 0.0012), rand(0.5, 1.4),
          comp === COMPOSITIONS.charcoal ? COMPOSITIONS.charcoal : COMPOSITIONS.ember
        );
      }
    }

    // 分火（芯入り・八方咲きの子花＝クロセット）
    if (fxb & FX_SPLIT) {
      this.timer[i] -= dt;
      if (this.timer[i] <= 0) {
        this.events.push({
          kind: 'split', spec: this.payload[i], comp,
          radius: this.radius[i],
          x: this.px[i], y: this.py[i], z: this.pz[i],
          vx: this.vx[i], vy: this.vy[i], vz: this.vz[i],
        });
        return true;
      }
    }

    // 時間差で始まる爆ぜ（チタン・アンチモンの音入り）
    if (fxb & FX_CRACKLE) {
      const frac = this.radius[i] / this.r0[i];
      if (frac < 0.62) {
        // 星ごとに燃え抜ける時刻も位置も違う。その一部を音源として抽出すると、
        // 到達時刻のばらつきと定位の広がりが幾何からそのまま出る。
        if (!(this.fx[i] & FX_ANNOUNCED)) {
          this.fx[i] |= FX_ANNOUNCED;
          if (rng() < this.crackleSampling) {
            this.events.push({
              kind: 'crackle',
              x: this.px[i], y: this.py[i], z: this.pz[i],
              vx: this.vx[i], vy: this.vy[i], vz: this.vz[i],
            });
          }
        }
        this.trailAcc[i] += dt * 170 * this.quality;
        while (this.trailAcc[i] >= 1) {
          this.trailAcc[i] -= 1;
          const sp = rand(3, 11);
          const d = this._dir;
          d[0] = randn(); d[1] = randn(); d[2] = randn();
          const l = Math.hypot(d[0], d[1], d[2]) || 1;
          this.spawnEmber(this.px[i], this.py[i], this.pz[i],
            this.vx[i] + (d[0] / l) * sp, this.vy[i] + (d[1] / l) * sp, this.vz[i] + (d[2] / l) * sp,
            rand(2900, 3600), rand(0.00025, 0.0007), rand(0.05, 0.16), COMPOSITIONS.titanium);
        }
      }
    }

    // 燃焼中は温度ほぼ一定、末期に落ちる（燃料が薄くなり酸化剤比が崩れる）
    const frac = this.radius[i] / this.r0[i];
    const fade = frac < 0.18 ? frac / 0.18 : 1;
    this.temp[i] = lerp(900, comp.temp, 0.35 + 0.65 * fade);
    return false;
  }

  _updateEmber(i, dt, atmo) {
    // 対流冷却：小さいほど比表面積が大きく急速に冷える
    const tAir = atmo.temperatureAt(this.py[i]);
    const speed = Math.hypot(this.vx[i], this.vy[i], this.vz[i]);
    const tau = clamp(220 * this.radius[i] * (1 + 0.5 / (1 + speed * 0.1)), 0.05, 2.5);
    this.temp[i] = tAir + (this.temp[i] - tAir) * Math.exp(-dt / tau);
    return this.temp[i] < 950;
  }

  _updateSmoke(i, dt) {
    // 乱流拡散で膨らみつつ、周囲と混ざって冷える
    this.radius[i] += dt * (0.9 + this.r0[i] * 0.4);
    this.temp[i] = 290 + (this.temp[i] - 290) * Math.exp(-dt / 1.6);
    return this.age[i] >= this.life[i];
  }

  _collectStats() {
    let st = 0, em = 0, sm = 0, sh = 0;
    for (let i = 0; i < this.n; i++) {
      switch (this.type[i]) {
        case T_STAR: st++; break;
        case T_EMBER: em++; break;
        case T_SMOKE: sm++; break;
        case T_SHELL: sh++; break;
      }
    }
    this.stats.stars = st; this.stats.embers = em; this.stats.smoke = sm; this.stats.shells = sh;
  }

  // -------------------------------------------------------------------------
  // 描画用インスタンスバッファの構築
  // -------------------------------------------------------------------------

  /**
   * 位置・速度・サイズ・色・強度を詰める。
   * 距離による大気減光もここで掛ける（遠い花火ほど霞んで暗い）。
   */
  buildInstances(camPos, atmo, dt) {
    const out = this.instances;
    const col = this._col;
    let o = 0, count = 0;
    const cx = camPos[0], cy = camPos[1], cz = camPos[2];

    for (let i = 0; i < this.n; i++) {
      const type = this.type[i];
      const x = this.px[i], y = this.py[i], z = this.pz[i];
      const dist = Math.hypot(x - cx, y - cy, z - cz);
      const ext = atmo.extinction(dist);

      let size, intensity, soft = 0;
      const T = this.temp[i];

      if (type === T_SMOKE) {
        const t = this.age[i] / this.life[i];
        // 立ち上がりで濃くなり、その後拡散で薄れる
        const a = Math.sin(Math.min(1, t * 3.2) * Math.PI * 0.5) * (1 - t) * (1 - t);
        intensity = a * 0.05 * ext;
        if (intensity < 0.0015) continue;
        size = this.radius[i];
        col[0] = 0.42; col[1] = 0.40; col[2] = 0.44;
        soft = 1;
      } else if (type === T_FLASH) {
        const t = this.age[i] / this.life[i];
        const a = Math.pow(1 - t, 2.5);
        intensity = this.lum[i] * a * ext;
        size = this.radius[i] * (0.55 + 1.7 * t);
        compositionColor(this.comp[i], lerp(2600, 5200, a), col);
        soft = 0.6;
      } else if (type === T_STAR) {
        const comp = this.comp[i];
        const frac = this.radius[i] / this.r0[i];
        // 放射光度 ∝ 発光面積 × T^4（ステファン=ボルツマン）。
        // 発光しているのは星そのものではなく星を包む炎（燃焼ガス）なので、
        // 星が痩せても炎の広がりはそこまで縮まない。その分を下駄で表す。
        const flame = 0.36 + 0.64 * frac;
        const tr = T / comp.temp;
        let I = this.lum[i] * flame * flame * tr * tr * tr * tr;
        // 点滅星（ストロボ）
        if (this.fx[i] & FX_STROBE) {
          const ph = (this.age[i] * 7.5 + this.seed[i]) % 1;
          I *= ph < 0.34 ? 1.35 : 0.03;
        }
        // 燃焼のゆらぎ
        I *= 0.88 + 0.12 * Math.sin(this.age[i] * 47 + this.seed[i] * 13);
        // 開いた直後の点火閃光
        if (this.age[i] < 0.18) I *= 1 + 5.5 * (1 - this.age[i] / 0.18);
        intensity = I * 3.4 * ext;
        size = 0.30 + 1.15 * Math.sqrt(Math.max(I, 0));
        compositionColor(comp, T, col);
      } else if (type === T_EMBER) {
        const tr = T / 2000;
        const t4 = tr * tr * tr * tr;
        let I = this.lum[i] * t4;
        const fadeOut = 1 - Math.pow(clamp(this.age[i] / this.life[i], 0, 1), 3);
        I *= fadeOut;
        intensity = I * 1.5 * ext;
        if (intensity < 0.002) continue;
        size = 0.10 + 0.30 * Math.sqrt(Math.max(I, 0));
        compositionColor(this.comp[i], T, col);
      } else { // T_SHELL
        intensity = this.lum[i] * ext * 1.2;
        size = 0.55;
        compositionColor(this.comp[i], T, col);
      }

      if (intensity <= 0.0008) continue;

      out[o] = x; out[o + 1] = y; out[o + 2] = z;
      out[o + 3] = this.vx[i]; out[o + 4] = this.vy[i]; out[o + 5] = this.vz[i];
      out[o + 6] = size;
      out[o + 7] = col[0]; out[o + 8] = col[1]; out[o + 9] = col[2];
      out[o + 10] = intensity;
      out[o + 11] = soft;
      o += INSTANCE_STRIDE;
      count++;
    }
    return count;
  }
}
