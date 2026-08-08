// 玉（シェル）の諸元と、開発（かいはつ＝開花）パターン。
//
// 号数・打ち上げ高度・開花直径は日本の花火の実データにおおよそ合わせてある。
// 星の初速は「与えられた開花半径に空気抵抗込みで到達するのに必要な速度」を
// 逆算して決めるので、風や空気密度を変えると開花直径が実際に変わる。

import {
  rand, randInt, rng, randn, pick, jitter, TAU, clamp, lerp,
  fibonacciSphere, orthoBasis, perturb,
} from './math.js';
import { COMPOSITIONS, COLOR_KEYS } from './color.js';
import { Atmosphere, SHAPE } from './atmosphere.js';
import { FX_TRAIL, FX_CRACKLE, FX_STROBE, FX_SPLIT } from './particles.js';

/**
 * 号数ごとの諸元。
 *  caliber   : 玉の直径 [m]
 *  mass      : 玉の質量 [kg]
 *  altitude  : 標準的な開発高度 [m]
 *  burstR    : 開花半径 [m]（開花直径の半分）
 *  stars     : 星の数の目安
 *  starR     : 星の半径 [m]
 *  charge    : 割薬の量の相対値（音の大きさに使う）
 */
export const SHELLS = {
  '3go':  { label: '3号玉',       caliber: 0.085, mass: 0.30, altitude: 130, burstR: 30,  stars: 48,  starR: 0.0035, charge: 0.30 },
  '4go':  { label: '4号玉',       caliber: 0.115, mass: 0.70, altitude: 160, burstR: 45,  stars: 70,  starR: 0.0042, charge: 0.50 },
  '5go':  { label: '5号玉',       caliber: 0.145, mass: 1.25, altitude: 190, burstR: 60,  stars: 96,  starR: 0.0050, charge: 0.75 },
  '7go':  { label: '7号玉',       caliber: 0.205, mass: 3.10, altitude: 250, burstR: 90,  stars: 150, starR: 0.0068, charge: 1.20 },
  '10go': { label: '10号玉 (尺)', caliber: 0.285, mass: 8.50, altitude: 330, burstR: 160, stars: 260, starR: 0.0090, charge: 2.00 },
  '20go': { label: '20号玉 (二尺)', caliber: 0.520, mass: 42.0, altitude: 500, burstR: 240, stars: 460, starR: 0.0125, charge: 3.60 },
  '30go': { label: '30号玉 (三尺)', caliber: 0.780, mass: 190.0, altitude: 600, burstR: 300, stars: 700, starR: 0.0150, charge: 5.50 },
};

export const SHELL_KEYS = Object.keys(SHELLS);

// ---------------------------------------------------------------------------
// 弾道
// ---------------------------------------------------------------------------

/** 弾道係数 k = ρCdA/2m [1/m]。dv/dt = -(g + k v²) の k。 */
function ballisticK(mass, radius, cd, rho) {
  const A = Math.PI * radius * radius;
  return (0.5 * rho * cd * A) / mass;
}

/** 代表速度における実際の抗力係数（粒子側と同じ相関式を使う） */
function effectiveK(mass, radius, shape, speed, rho, mu) {
  const Re = (rho * Math.max(speed, 0.1) * 2 * radius) / mu;
  return ballisticK(mass, radius, Atmosphere.dragCoefficient(Re) * shape, rho);
}

// 開発の瞬間もまだ上昇している速度 [m/s]。
// 実際の花火は頂点で開くのではなく、少し手前でまだ昇りながら開く。
const RISE_RESIDUAL = 24;

/**
 * 目標高度で開くための初速と導火線長を、二次抗力込みで解く。
 *
 *   高度と速度の関係（上昇中）: v²(h) = (v0² + g/k)·e^{-2kh} − g/k
 *     → v0² = (v_r² + g/k)·e^{2kh} − g/k          （v_r = 開発時の残存速度）
 *   時刻:  t = [ arctan(v0√(k/g)) − arctan(v_r√(k/g)) ] / √(kg)
 *
 * Cd 自体が速度（Reynolds 数）に依存するので、初速を数回反復して整合させる。
 */
export function solveLaunch(shell, targetAltitude, atmo) {
  const g = atmo.gravity;
  const r = shell.caliber * 0.5;
  const h = clamp(targetAltitude, 15, 900);
  const vr = RISE_RESIDUAL;
  let v0 = Math.sqrt(vr * vr + 2 * g * h);
  let k = 0;

  if (atmo.dragEnabled) {
    const rho = atmo.densityAt(h * 0.5);
    const mu = atmo.viscosityAt(h * 0.5);
    for (let it = 0; it < 3; it++) {
      k = effectiveK(shell.mass, r, SHAPE.shell, v0 * 0.65, rho, mu);
      const gk = g / k;
      v0 = Math.sqrt(Math.max(1, (vr * vr + gk) * Math.exp(2 * k * h) - gk));
      v0 = Math.min(v0, 500);
    }
  }

  let fuse;
  if (k > 1e-7) {
    const s = Math.sqrt(k / g);
    fuse = (Math.atan(v0 * s) - Math.atan(vr * s)) / Math.sqrt(k * g);
  } else {
    fuse = (v0 - vr) / g;
  }
  return { v0, fuse, k };
}

/**
 * 開花半径 R に届く星の初速。
 *   到達距離: x(t) = ln(1 + k v0 t) / k  → v0 = (e^{kR} − 1) / (k t)
 * t は星の燃焼時間。ここでも Cd を反復して整合させる。
 */
export function solveEjectionSpeed(R, mass, radius, burnTime, atmo, altitude) {
  const t = Math.max(0.2, burnTime);
  if (!atmo.dragEnabled) return R / t;
  const rho = atmo.densityAt(altitude);
  const mu = atmo.viscosityAt(altitude);
  let v = (R / t) * 2;
  for (let it = 0; it < 3; it++) {
    const k = effectiveK(mass, radius, SHAPE.star, v * 0.5, rho, mu);
    v = k < 1e-7 ? R / t : Math.expm1(k * R) / (k * t);
    v = clamp(v, 1, 600);
  }
  return v;
}

function starMass(comp, radius) {
  return comp.density * (4 / 3) * Math.PI * radius * radius * radius;
}

// ---------------------------------------------------------------------------
// 配色
// ---------------------------------------------------------------------------

const SCHEMES = ['mono', 'mono', 'duo', 'duo', 'triad', 'rainbow', 'warm', 'cool'];
const WARM = ['strontium', 'calcium', 'sodium', 'glitter', 'charcoal'];
const COOL = ['copper', 'aqua', 'barium', 'purple', 'magnesium'];

export function makePalette(scheme = null) {
  const s = scheme || pick(SCHEMES);
  switch (s) {
    case 'mono': { const c = pick(COLOR_KEYS); return [c]; }
    case 'duo': { const a = pick(COLOR_KEYS); let b = pick(COLOR_KEYS); if (b === a) b = 'magnesium'; return [a, b]; }
    case 'triad': { const out = []; while (out.length < 3) { const c = pick(COLOR_KEYS); if (!out.includes(c)) out.push(c); } return out; }
    case 'warm': return WARM.slice();
    case 'cool': return COOL.slice();
    default: return ['strontium', 'sodium', 'barium', 'aqua', 'copper', 'purple'];
  }
}

const compOf = (key) => COMPOSITIONS[key] || COMPOSITIONS.strontium;

// ---------------------------------------------------------------------------
// 星の放出ヘルパ
// ---------------------------------------------------------------------------

const _d = [0, 0, 0];
const _p = [0, 0, 0];
const _v = [0, 0, 0];
const _t = [0, 0, 0];
const _b = [0, 0, 0];

/**
 * 花が開ききるまでの時間 [s]。
 * 星の燃焼時間ではなく「割薬で飛ばされた星が開花半径に届くまで」の時間で、
 * 大玉ほど長い（尺玉でおよそ 2.5 秒）。柳のように燃焼時間が長い星は、
 * 開ききったあとも燃え続けながら重力で垂れていく。
 */
function spreadTime(burstR, burnTime) {
  return Math.min(clamp(0.8 + 1.7 * (burstR / 160), 0.5, 4.0), burnTime * 0.85);
}

/** 星の燃焼速度：燃焼時間が指定されていれば半径から逆算する */
function resolveBurnRate(o, comp, radius) {
  if (o.burnTime) return radius / o.burnTime;
  return o.burnRate ?? comp.burn;
}

/**
 * 球状に星をばら撒く（牡丹・菊の基本形）。
 * ctx.vel は玉本体の速度で、開発後も慣性として残るため花全体が上に流れる。
 */
function emitSphere(ps, ctx, o) {
  const { pos, vel } = ctx;
  const count = Math.max(4, Math.round(o.count));
  const comps = o.comps;
  const radius = o.radius;
  const burnRate = resolveBurnRate(o, comps[0], radius);
  const burnTime = radius / burnRate;
  const speed = solveEjectionSpeed(
    o.burstR, starMass(comps[0], radius), radius,
    spreadTime(o.burstR, burnTime), ctx.atmo, pos[1]);

  for (let i = 0; i < count; i++) {
    fibonacciSphere(count, i, _d);
    // 割薬の不均一と星の抗力差による「ゆらぎ」
    perturb(_d, o.jitterAngle ?? 0.05, _t);
    const sp = speed * (o.speedJitter ? jitter(o.speedJitter) : jitter(0.06));
    const r = radius * jitter(0.07);
    _p[0] = pos[0] + _t[0] * ctx.shell.caliber * 0.5;
    _p[1] = pos[1] + _t[1] * ctx.shell.caliber * 0.5;
    _p[2] = pos[2] + _t[2] * ctx.shell.caliber * 0.5;
    _v[0] = vel[0] * (o.inherit ?? 1) + _t[0] * sp;
    _v[1] = vel[1] * (o.inherit ?? 1) + _t[1] * sp;
    _v[2] = vel[2] * (o.inherit ?? 1) + _t[2] * sp;
    // 色は緯度で分けず交互に配る（帯状に色が分かれるのを避ける）
    const comp = comps.length === 1 ? comps[0] : comps[i % comps.length];
    ps.spawnStar(_p, _v, comp, r, o.fx || 0, {
      burnRate,
      life: o.life ?? 30,
      lum: o.lum ?? 1,
      meta: o.trailRate ?? 0,
      timer: o.splitTime ? o.splitTime * jitter(0.08) : 0,
      payload: o.splitSpec || null,
    });
  }
  return speed;
}

/** 平面上のリング（環・土星） */
function emitRing(ps, ctx, o) {
  const { pos, vel } = ctx;
  const n = o.normal;
  orthoBasis(n, _t, _b);
  const count = Math.max(8, Math.round(o.count));
  const comp = o.comps[0];
  const radius = o.radius;
  const burnTime = radius / comp.burn;
  const speed = solveEjectionSpeed(
    o.burstR, starMass(comp, radius), radius,
    spreadTime(o.burstR, burnTime), ctx.atmo, pos[1]);
  for (let i = 0; i < count; i++) {
    const a = (i / count) * TAU + rand(-0.01, 0.01);
    const ca = Math.cos(a), sa = Math.sin(a);
    _d[0] = _t[0] * ca + _b[0] * sa;
    _d[1] = _t[1] * ca + _b[1] * sa;
    _d[2] = _t[2] * ca + _b[2] * sa;
    perturb(_d, 0.03, _v);
    const sp = speed * jitter(0.04);
    _p[0] = pos[0]; _p[1] = pos[1]; _p[2] = pos[2];
    const vv = [vel[0] + _v[0] * sp, vel[1] + _v[1] * sp, vel[2] + _v[2] * sp];
    ps.spawnStar(_p, vv, o.comps[i % o.comps.length], radius * jitter(0.05), o.fx || 0, { meta: o.trailRate ?? 0 });
  }
}

/** 型物（ハート・星形）。観客に向いた平面に 2D 形状を描く。 */
function emitShape(ps, ctx, o) {
  const { pos, vel } = ctx;
  const n = o.normal;
  orthoBasis(n, _t, _b);
  const comp = o.comps[0];
  const radius = o.radius;
  const burnTime = radius / comp.burn;
  const base = solveEjectionSpeed(
    o.burstR, starMass(comp, radius), radius,
    spreadTime(o.burstR, burnTime), ctx.atmo, pos[1]);
  const count = Math.max(24, Math.round(o.count));
  for (let i = 0; i < count; i++) {
    const s = i / count;
    const uv = o.shape(s * TAU);
    const sp = base;
    const ux = uv[0] * sp * jitter(0.03);
    const uy = uv[1] * sp * jitter(0.03);
    const vv = [
      vel[0] + _t[0] * ux + _b[0] * uy,
      vel[1] + _t[1] * ux + _b[1] * uy,
      vel[2] + _t[2] * ux + _b[2] * uy,
    ];
    _p[0] = pos[0]; _p[1] = pos[1]; _p[2] = pos[2];
    ps.spawnStar(_p, vv, o.comps[i % o.comps.length], radius * jitter(0.05), o.fx || 0, { meta: o.trailRate ?? 0 });
  }
}

/** カメラ方向を法線とする平面（型物が正面を向くように） */
function facingNormal(ctx) {
  const c = ctx.camPos;
  const dx = c[0] - ctx.pos[0], dy = c[1] - ctx.pos[1], dz = c[2] - ctx.pos[2];
  const l = Math.hypot(dx, dy, dz) || 1;
  // 完全な正面だと嘘っぽいので少し傾ける
  const n = [dx / l, dy / l, dz / l];
  return perturb(n, 0.22, [0, 0, 0]);
}

// ---------------------------------------------------------------------------
// 開発パターン
// ---------------------------------------------------------------------------

export const PATTERNS = {
  peony: {
    label: '牡丹', weight: 10,
    build(ps, ctx) {
      const s = ctx.shell, pal = ctx.palette;
      emitSphere(ps, ctx, {
        count: s.stars * ctx.density, radius: s.starR, burstR: s.burstR,
        comps: pal.map(compOf), fx: 0, jitterAngle: 0.045,
      });
      return { boom: 1.0 };
    },
  },

  chrysanthemum: {
    label: '菊', weight: 12,
    build(ps, ctx) {
      const s = ctx.shell, pal = ctx.palette;
      emitSphere(ps, ctx, {
        count: s.stars * ctx.density, radius: s.starR * 1.05, burstR: s.burstR,
        comps: pal.map(compOf), fx: FX_TRAIL, trailRate: 65, jitterAngle: 0.04,
      });
      return { boom: 1.0 };
    },
  },

  pistil: {
    label: '芯入り菊 (二重芯)', weight: 9,
    build(ps, ctx) {
      const s = ctx.shell, pal = ctx.palette;
      const outer = pal.map(compOf);
      const inner = [compOf(pal.length > 1 ? pal[1] : 'magnesium')];
      emitSphere(ps, ctx, {
        count: s.stars * ctx.density, radius: s.starR, burstR: s.burstR,
        comps: outer, fx: FX_TRAIL, trailRate: 55,
      });
      emitSphere(ps, ctx, {
        count: s.stars * 0.45 * ctx.density, radius: s.starR * 0.85, burstR: s.burstR * 0.5,
        comps: inner, fx: 0, jitterAngle: 0.03,
      });
      return { boom: 1.05 };
    },
  },

  triplePistil: {
    label: '三重芯', weight: 5,
    build(ps, ctx) {
      const s = ctx.shell;
      const layers = [
        { r: 1.0, c: compOf(ctx.palette[0]), fx: FX_TRAIL },
        { r: 0.62, c: compOf(ctx.palette[1] || 'barium'), fx: 0 },
        { r: 0.33, c: compOf(ctx.palette[2] || 'magnesium'), fx: 0 },
      ];
      for (const L of layers) {
        emitSphere(ps, ctx, {
          count: s.stars * ctx.density * (0.35 + 0.65 * L.r), radius: s.starR * (0.8 + 0.2 * L.r),
          burstR: s.burstR * L.r, comps: [L.c], fx: L.fx, trailRate: 50,
        });
      }
      return { boom: 1.1 };
    },
  },

  willow: {
    label: '柳', weight: 7,
    build(ps, ctx) {
      const s = ctx.shell;
      emitSphere(ps, ctx, {
        count: s.stars * 0.55 * ctx.density, radius: s.starR * 1.7, burstR: s.burstR * 0.55,
        comps: [COMPOSITIONS.charcoal], fx: FX_TRAIL, trailRate: 90,
        burnTime: 7.0, jitterAngle: 0.08, lum: 1.15,
      });
      return { boom: 0.9 };
    },
  },

  kamuro: {
    label: '冠菊 (かむろ)', weight: 5,
    build(ps, ctx) {
      const s = ctx.shell;
      emitSphere(ps, ctx, {
        count: s.stars * 0.8 * ctx.density, radius: s.starR * 2.1, burstR: s.burstR * 0.75,
        comps: [COMPOSITIONS.charcoal], fx: FX_TRAIL, trailRate: 120,
        burnTime: 9.5, jitterAngle: 0.05, lum: 1.3,
      });
      return { boom: 1.0 };
    },
  },

  dahlia: {
    label: 'ダリア', weight: 6,
    build(ps, ctx) {
      const s = ctx.shell;
      emitSphere(ps, ctx, {
        count: s.stars * 0.4 * ctx.density, radius: s.starR * 1.6, burstR: s.burstR * 1.25,
        comps: ctx.palette.map(compOf), fx: FX_TRAIL, trailRate: 40, speedJitter: 0.03,
      });
      return { boom: 1.05 };
    },
  },

  spider: {
    label: '蜘蛛', weight: 4,
    build(ps, ctx) {
      const s = ctx.shell;
      emitSphere(ps, ctx, {
        count: s.stars * 0.7 * ctx.density, radius: s.starR * 0.75, burstR: s.burstR * 1.45,
        comps: [compOf(ctx.palette[0])], fx: FX_TRAIL, trailRate: 30,
        burnTime: 1.8, speedJitter: 0.02, jitterAngle: 0.02,
      });
      return { boom: 1.1 };
    },
  },

  ring: {
    label: '環 (リング)', weight: 5,
    build(ps, ctx) {
      const s = ctx.shell;
      emitRing(ps, ctx, {
        count: Math.max(40, s.stars * 0.7 * ctx.density), radius: s.starR, burstR: s.burstR,
        comps: ctx.palette.map(compOf), normal: facingNormal(ctx), fx: 0,
      });
      return { boom: 0.95 };
    },
  },

  saturn: {
    label: '土星', weight: 4,
    build(ps, ctx) {
      const s = ctx.shell;
      emitRing(ps, ctx, {
        count: Math.max(40, s.stars * 0.55 * ctx.density), radius: s.starR, burstR: s.burstR,
        comps: [compOf(ctx.palette[0])], normal: facingNormal(ctx),
      });
      emitSphere(ps, ctx, {
        count: s.stars * 0.5 * ctx.density, radius: s.starR * 0.9, burstR: s.burstR * 0.45,
        comps: [compOf(ctx.palette[1] || 'magnesium')],
      });
      return { boom: 1.0 };
    },
  },

  heart: {
    label: 'ハート (型物)', weight: 3,
    build(ps, ctx) {
      const s = ctx.shell;
      emitShape(ps, ctx, {
        count: Math.max(60, s.stars * 0.8 * ctx.density), radius: s.starR, burstR: s.burstR,
        comps: ctx.palette.map(compOf), normal: facingNormal(ctx), fx: FX_TRAIL, trailRate: 30,
        shape: (t) => {
          const x = 16 * Math.pow(Math.sin(t), 3);
          const y = 13 * Math.cos(t) - 5 * Math.cos(2 * t) - 2 * Math.cos(3 * t) - Math.cos(4 * t);
          return [x / 17, y / 17];
        },
      });
      return { boom: 0.95 };
    },
  },

  star: {
    label: '星形 (型物)', weight: 3,
    build(ps, ctx) {
      const s = ctx.shell;
      emitShape(ps, ctx, {
        count: Math.max(60, s.stars * 0.8 * ctx.density), radius: s.starR, burstR: s.burstR,
        comps: ctx.palette.map(compOf), normal: facingNormal(ctx),
        shape: (t) => {
          const k = 5;
          const r = 0.55 + 0.45 * Math.cos(k * t);
          return [Math.cos(t) * r, Math.sin(t) * r];
        },
      });
      return { boom: 0.95 };
    },
  },

  palm: {
    label: '椰子 (パーム)', weight: 5,
    build(ps, ctx) {
      const s = ctx.shell;
      emitSphere(ps, ctx, {
        count: Math.max(10, s.stars * 0.16 * ctx.density), radius: s.starR * 2.6, burstR: s.burstR * 0.95,
        comps: [COMPOSITIONS.charcoal], fx: FX_TRAIL, trailRate: 200,
        burnTime: 6.5, jitterAngle: 0.02, lum: 1.5,
      });
      return { boom: 1.0 };
    },
  },

  crossette: {
    label: '八方咲き (クロセット)', weight: 5,
    build(ps, ctx) {
      const s = ctx.shell;
      const child = compOf(ctx.palette[1] || ctx.palette[0]);
      emitSphere(ps, ctx, {
        count: Math.max(8, s.stars * 0.22 * ctx.density), radius: s.starR * 1.8, burstR: s.burstR * 0.62,
        comps: [compOf(ctx.palette[0])], fx: FX_TRAIL | FX_SPLIT, trailRate: 45,
        splitTime: 1.35, splitSpec: { count: 4, speed: s.burstR * 0.22, comp: child, radius: s.starR * 0.9 },
      });
      return { boom: 1.0 };
    },
  },

  crackle: {
    label: '千輪 (爆ぜ)', weight: 6,
    build(ps, ctx) {
      const s = ctx.shell;
      emitSphere(ps, ctx, {
        count: s.stars * 1.1 * ctx.density, radius: s.starR * 0.85, burstR: s.burstR * 0.9,
        comps: [compOf(ctx.palette[0]), COMPOSITIONS.titanium], fx: FX_CRACKLE, jitterAngle: 0.06,
      });
      return { boom: 1.0 };
    },
  },

  strobe: {
    label: '点滅 (ストロボ)', weight: 4,
    build(ps, ctx) {
      const s = ctx.shell;
      emitSphere(ps, ctx, {
        count: s.stars * 0.9 * ctx.density, radius: s.starR * 1.5, burstR: s.burstR * 0.85,
        comps: [COMPOSITIONS.glitter], fx: FX_STROBE, burnTime: 6.0, lum: 1.4,
      });
      return { boom: 0.95 };
    },
  },

  salute: {
    label: '雷 (号砲)', weight: 3,
    build(ps, ctx) {
      const s = ctx.shell;
      ps.spawnFlash(ctx.pos[0], ctx.pos[1], ctx.pos[2], s.caliber * 22, 240, 0.16);
      emitSphere(ps, ctx, {
        count: Math.max(20, s.stars * 0.35 * ctx.density), radius: s.starR * 0.5, burstR: s.burstR * 1.5,
        comps: [COMPOSITIONS.titanium], fx: 0, burnTime: 0.9, lum: 2.2,
      });
      return { boom: 2.8, sharp: true };
    },
  },
};

export const PATTERN_KEYS = Object.keys(PATTERNS);

const WEIGHTED = [];
for (const k of PATTERN_KEYS) {
  for (let i = 0; i < PATTERNS[k].weight; i++) WEIGHTED.push(k);
}
export const randomPattern = () => pick(WEIGHTED);

// ---------------------------------------------------------------------------
// 開発の実行
// ---------------------------------------------------------------------------

/**
 * 玉が開く。閃光・割薬の煙・星を生成し、音のためのパラメータを返す。
 */
export function detonate(ps, ev, atmo, camPos, opts = {}) {
  const shell = ev.shell;
  const pattern = PATTERNS[shell.pattern] || PATTERNS.peony;
  const pos = [ev.x, ev.y, ev.z];
  const vel = [ev.vx, ev.vy, ev.vz];

  const ctx = {
    shell, pos, vel, atmo, camPos,
    palette: shell.palette,
    density: opts.density ?? 1,
  };

  // 割薬の閃光
  ps.spawnFlash(pos[0], pos[1], pos[2], shell.caliber * 9, 26 * shell.charge, 0.1);

  const res = pattern.build(ps, ctx) || {};

  // 割薬の煙（開いた点に球状に広がる）
  if (ps.smokeEnabled) {
    const nSmoke = Math.round(clamp(shell.charge * 14, 6, 40) * (opts.density ?? 1) * ps.quality);
    for (let i = 0; i < nSmoke; i++) {
      const d = [randn(), randn(), randn()];
      const l = Math.hypot(d[0], d[1], d[2]) || 1;
      const sp = rand(3, 14);
      ps.spawnSmoke(pos[0], pos[1], pos[2],
        vel[0] * 0.4 + (d[0] / l) * sp, vel[1] * 0.4 + (d[1] / l) * sp, vel[2] * 0.4 + (d[2] / l) * sp,
        rand(1.5, 4) * Math.sqrt(shell.charge), rand(8, 16));
    }
  }
  return res;
}

/** クロセットの分火 */
export function applySplit(ps, ev) {
  const spec = ev.spec;
  if (!spec) return;
  const n = spec.count || 4;
  // 進行方向に直交する平面上に、十字に飛ばす
  const v = [ev.vx, ev.vy, ev.vz];
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  const dir = [v[0] / l, v[1] / l, v[2] / l];
  const t = [0, 0, 0], b = [0, 0, 0];
  orthoBasis(dir, t, b);
  const phase = rng() * TAU;
  for (let i = 0; i < n; i++) {
    const a = phase + (i / n) * TAU;
    const ca = Math.cos(a), sa = Math.sin(a);
    const sp = spec.speed * jitter(0.12);
    const vv = [
      v[0] * 0.35 + (t[0] * ca + b[0] * sa) * sp,
      v[1] * 0.35 + (t[1] * ca + b[1] * sa) * sp,
      v[2] * 0.35 + (t[2] * ca + b[2] * sa) * sp,
    ];
    ps.spawnStar([ev.x, ev.y, ev.z], vv, spec.comp, spec.radius * jitter(0.1), FX_TRAIL, { meta: 55 });
  }
  ps.spawnFlash(ev.x, ev.y, ev.z, 2.5, 1.4, 0.07);
}

let shellSerial = 0;

/** ランダムな玉の仕様を作る */
export function makeShell(shellKey, patternKey, paletteScheme, opts = {}) {
  const base = SHELLS[shellKey] || SHELLS['5go'];
  return {
    ...base,
    key: shellKey,
    pattern: patternKey || randomPattern(),
    palette: makePalette(paletteScheme),
    // 昇り笛。実際の花火でも付いている玉は一部なので確率で決める。
    whistle: opts.whistle ?? (rng() < 0.22),
    id: ++shellSerial,
  };
}
