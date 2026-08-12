// アプリ本体：入力・カメラ・打ち上げ制御・プログラム演出。

import { clamp, lerp, rand, randInt, randn, rng, pick, DEG } from './math.js';
import { Atmosphere } from './atmosphere.js';
import { ParticleSystem, T_SHELL } from './particles.js';
import { Renderer } from './renderer.js';
import { AudioEngine, ENVIRONMENTS } from './audio.js';
import { buildPanel } from './ui.js';
import { setupPWA, isStandalone } from './pwa.js';
import { COMPOSITIONS } from './color.js';
import {
  SHELLS, SHELL_KEYS, PATTERNS, PATTERN_KEYS,
  makeShell, solveLaunch, detonate, applySplit, randomPattern,
} from './shells.js';

const canvas = document.getElementById('view');
const hudFps = document.getElementById('hud-fps');
const hudCount = document.getElementById('hud-count');
const readout = document.getElementById('readout');
const panelRoot = document.getElementById('panel-body');
const toast = document.getElementById('toast');

const config = {
  // 演出
  auto: true,
  interval: 2.6,
  shellSize: '10go',
  pattern: 'random',
  palette: 'random',
  density: 1.0,
  // 物理
  distance: 620,
  gravity: 9.80665,
  windSpeed: 3.0,
  windDir: 60,
  turbulence: 0.45,
  tempC: 24,
  humidity: 0.6,
  drag: true,
  timeScale: 1.0,
  // 描画
  exposure: 1.0,
  bloom: 1.05,
  bloomRadius: 1.0,
  bloomThreshold: 0.9,
  motionBlur: 2.4,
  water: true,
  reflection: 0.28,
  skyBrightness: 1.0,
  starBrightness: 1.0,
  grain: 0.35,
  vignette: 0.42,
  smoke: true,
  resScale: 1.0,
  // 音
  sound: false,
  volume: 0.7,
  soundEnv: 'open',
  whistles: false,
};

const atmo = new Atmosphere();
const ps = new ParticleSystem(160000);
const audio = new AudioEngine();
let renderer;
try {
  renderer = new Renderer(canvas);
} catch (e) {
  document.getElementById('fatal').style.display = 'flex';
  document.getElementById('fatal-msg').textContent = e.message;
  throw e;
}

// ---------------------------------------------------------------------------
// カメラ（観客の視点。打ち上げ地点は原点）
// ---------------------------------------------------------------------------
const cam = {
  position: new Float32Array([0, 1.7, config.distance]),
  target: new Float32Array([0, 120, 0]),
  up: new Float32Array([0, 1, 0]),
  fov: 55 * DEG,
  yaw: Math.PI,        // -Z 方向を向く
  pitch: 0.34,
};

const camFwd = new Float32Array(3);
const camUp = new Float32Array(3);

function updateCamera() {
  cam.position[2] = config.distance;
  const cp = Math.cos(cam.pitch), sp = Math.sin(cam.pitch);
  cam.target[0] = cam.position[0] + Math.sin(cam.yaw) * cp * 100;
  cam.target[1] = cam.position[1] + sp * 100;
  cam.target[2] = cam.position[2] + Math.cos(cam.yaw) * cp * 100;

  // 受音点の姿勢。up は前方と直交させておく（HRTF が正しく効くように）
  const fx = Math.sin(cam.yaw) * cp, fy = sp, fz = Math.cos(cam.yaw) * cp;
  camFwd[0] = fx; camFwd[1] = fy; camFwd[2] = fz;
  // right = normalize(forward × worldUp), up = right × forward
  let rx = -fz, rz = fx;
  const rl = Math.hypot(rx, rz) || 1;
  rx /= rl; rz /= rl;
  camUp[0] = -rz * fy;
  camUp[1] = rz * fx - rx * fz;
  camUp[2] = rx * fy;
  const ul = Math.hypot(camUp[0], camUp[1], camUp[2]) || 1;
  camUp[0] /= ul; camUp[1] /= ul; camUp[2] /= ul;
  audio.updateListener(cam.position, camFwd, camUp);
}

// 打ち上げ地点をちょうど良い仰角で捉える初期姿勢。
// 水平線が画面内に残る範囲で、なるべく開発点を中央に寄せる。
function frameShell() {
  const alt = (SHELLS[config.shellSize] || SHELLS['10go']).altitude;
  const elevation = Math.atan2(alt, config.distance);
  cam.pitch = clamp(elevation * 0.85, 0.05, cam.fov * 0.36);
  updateCamera();
}

// ---------------------------------------------------------------------------
// 打ち上げ
// ---------------------------------------------------------------------------

const pending = [];   // 遅延発射のキュー
let lastBurst = null;

function launch(opts = {}) {
  const key = opts.shellSize || (config.shellSize === 'random' ? pick(SHELL_KEYS) : config.shellSize);
  const patternKey = opts.pattern
    || (config.pattern === 'random' ? randomPattern() : config.pattern);
  const shell = makeShell(key, patternKey, config.palette === 'random' ? null : config.palette,
    { whistle: opts.whistle });

  const altitude = opts.altitude || shell.altitude * (0.92 + rng() * 0.16);
  const { v0, fuse } = solveLaunch(shell, altitude, atmo);

  const padX = opts.x ?? randn() * 18;
  const padZ = opts.z ?? randn() * 8;
  // 実際の打上筒も真上ではなく数度傾けてある
  const tilt = (opts.tilt ?? 0) + rand(-1.2, 1.2) * DEG;
  const az = opts.azimuth ?? rand(0, Math.PI * 2);
  const vx = v0 * Math.sin(tilt) * Math.cos(az);
  const vz = v0 * Math.sin(tilt) * Math.sin(az);
  const vy = v0 * Math.cos(tilt);

  ps.spawnShell([padX, 1.2, padZ], [vx, vy, vz], shell, fuse * (opts.fuseScale ?? 1));

  // 発射炎と煙
  ps.spawnFlash(padX, 1.5, padZ, shell.caliber * 5, 3.0 * shell.charge, 0.09);
  const nSpark = Math.round(30 * Math.sqrt(shell.charge) * ps.quality);
  for (let i = 0; i < nSpark; i++) {
    ps.spawnEmber(padX, 1.4, padZ,
      randn() * 5, Math.abs(randn()) * 16 + 4, randn() * 5,
      rand(2000, 2800), rand(0.0004, 0.0012), rand(0.3, 0.9), COMPOSITIONS.charcoal);
  }
  if (config.smoke) {
    for (let i = 0; i < Math.round(8 * ps.quality); i++) {
      ps.spawnSmoke(padX, 1.5, padZ, randn() * 2.5, rand(1, 5), randn() * 2.5, rand(1.5, 3.5), rand(7, 13));
    }
  }

  audio.launch({ pos: [padX, 1.5, padZ], charge: shell.charge, caliber: shell.caliber });
  if (shell.whistle && audio.whistleStart(shell.id, [padX, 1.2, padZ], 700 + rng() * 700)) {
    activeWhistles.add(shell.id);
  }
  return shell;
}

function distanceToCam(x, y, z) {
  return Math.hypot(x - cam.position[0], y - cam.position[1], z - cam.position[2]);
}

function schedule(delay, fn) {
  pending.push({ t: delay, fn });
}

// ---------------------------------------------------------------------------
// プログラム（打ち上げ演出）
// ---------------------------------------------------------------------------

const BIG = ['7go', '10go', '10go', '20go'];
const SMALL = ['3go', '3go', '4go', '5go'];

const CUES = [
  { w: 24, name: '単発', run() { launch({ x: randn() * 25 }); } },
  {
    w: 14, name: '段打ち', run() {
      const n = randInt(2, 3);
      const p = randomPattern();
      const s = config.shellSize === 'random' ? pick(BIG) : config.shellSize;
      for (let i = 0; i < n; i++) {
        schedule(i * 0.12, () => launch({ x: (i - (n - 1) / 2) * rand(50, 90), pattern: p, shellSize: s }));
      }
    },
  },
  {
    w: 12, name: '早打ち', run() {
      const n = randInt(4, 8);
      for (let i = 0; i < n; i++) {
        schedule(i * rand(0.16, 0.3), () => launch({
          x: randn() * 60, shellSize: pick(SMALL),
          altitude: rand(110, 190),
        }));
      }
    },
  },
  {
    w: 8, name: 'スターマイン', run() {
      const n = randInt(14, 24);
      const p = randomPattern();
      for (let i = 0; i < n; i++) {
        schedule(i * rand(0.08, 0.16), () => launch({
          x: rand(-180, 180), shellSize: pick(SMALL),
          altitude: rand(90, 210), pattern: rng() < 0.6 ? p : randomPattern(),
        }));
      }
    },
  },
  {
    w: 5, name: '大玉', run() {
      launch({ shellSize: rng() < 0.35 ? '30go' : '20go', x: randn() * 10 });
    },
  },
];

const CUE_POOL = [];
for (const c of CUES) for (let i = 0; i < c.w; i++) CUE_POOL.push(c);

function finale() {
  for (let i = 0; i < 46; i++) {
    schedule(i * rand(0.05, 0.14), () => launch({
      x: rand(-220, 220),
      shellSize: rng() < 0.75 ? pick(SMALL) : pick(BIG),
      altitude: rand(90, 260),
    }));
  }
  schedule(4.4, () => launch({ shellSize: '30go', x: 0, pattern: 'triplePistil' }));
  showToast('フィナーレ');
}

let cueTimer = 1.2;
let showTime = 0;
let nextFinale = 100;

function updateShow(dt) {
  for (let i = pending.length - 1; i >= 0; i--) {
    pending[i].t -= dt;
    if (pending[i].t <= 0) { pending[i].fn(); pending.splice(i, 1); }
  }
  if (!config.auto) return;
  showTime += dt;
  cueTimer -= dt;
  if (cueTimer <= 0) {
    if (showTime > nextFinale) { finale(); nextFinale = showTime + rand(150, 240); cueTimer = 9; }
    else { pick(CUE_POOL).run(); cueTimer = config.interval * (0.7 + rng() * 0.8); }
  }
}

// ---------------------------------------------------------------------------
// イベント処理（開発・分火）
// ---------------------------------------------------------------------------

const _prop = {};

function processEvents() {
  const evs = ps.events;
  for (let i = 0; i < evs.length; i++) {
    const ev = evs[i];
    if (ev.kind === 'burst') {
      const res = detonate(ps, ev, atmo, cam.position, { density: config.density });
      audio.whistleStop(ev.shell.id);
      activeWhistles.delete(ev.shell.id);
      audio.burst({
        pos: [ev.x, ev.y, ev.z], vel: [ev.vx, ev.vy, ev.vz],
        charge: ev.shell.charge, boom: res.boom || 1, sharp: !!res.sharp,
      });
      const p = atmo.soundPropagation([ev.x, ev.y, ev.z], cam.position, _prop);
      lastBurst = {
        shell: ev.shell, altitude: ev.y, distance: p.distance,
        delay: p.delay, speed: Math.hypot(ev.vx, ev.vy, ev.vz),
        diameter: ev.shell.burstR * 2,
        pattern: (PATTERNS[ev.shell.pattern] || {}).label || ev.shell.pattern,
        upwind: p.shadowDb,
      };
    } else if (ev.kind === 'split') {
      applySplit(ps, ev);
      audio.split({ pos: [ev.x, ev.y, ev.z], vel: [ev.vx, ev.vy, ev.vz], charge: 1 });
    } else if (ev.kind === 'crackle') {
      audio.crackle({ pos: [ev.x, ev.y, ev.z], vel: [ev.vx, ev.vy, ev.vz], charge: 1 });
    }
  }
  evs.length = 0;
}

// ---------------------------------------------------------------------------
// 昇り笛：上昇中の玉を毎フレーム追跡し、消えた玉の笛を止める
// ---------------------------------------------------------------------------

const activeWhistles = new Set();
const _seenWhistles = new Set();
const _wpos = [0, 0, 0];
const _wvel = [0, 0, 0];

function trackWhistles() {
  if (!activeWhistles.size) return;
  _seenWhistles.clear();
  for (let i = 0; i < ps.n; i++) {
    if (ps.type[i] !== T_SHELL) continue;
    const sh = ps.payload[i];
    if (!sh || !sh.whistle) continue;
    _seenWhistles.add(sh.id);
    _wpos[0] = ps.px[i]; _wpos[1] = ps.py[i]; _wpos[2] = ps.pz[i];
    _wvel[0] = ps.vx[i]; _wvel[1] = ps.vy[i]; _wvel[2] = ps.vz[i];
    audio.whistleTrack(sh.id, _wpos, _wvel);
  }
  // 開発せずに消えた玉（着地・寿命切れ）の後始末
  for (const id of activeWhistles) {
    if (!_seenWhistles.has(id)) { audio.whistleStop(id); activeWhistles.delete(id); }
  }
}

// ---------------------------------------------------------------------------
// 入力
// ---------------------------------------------------------------------------

let dragging = false, dragMoved = 0, lastX = 0, lastY = 0, pinchDist = 0;

canvas.addEventListener('pointerdown', (e) => {
  dragging = true; dragMoved = 0;
  lastX = e.clientX; lastY = e.clientY;
  canvas.setPointerCapture(e.pointerId);
});

canvas.addEventListener('pointermove', (e) => {
  if (!dragging) return;
  const dx = e.clientX - lastX, dy = e.clientY - lastY;
  lastX = e.clientX; lastY = e.clientY;
  dragMoved += Math.abs(dx) + Math.abs(dy);
  const k = cam.fov / (canvas.clientHeight || 1);
  cam.yaw -= dx * k;
  cam.pitch = clamp(cam.pitch - dy * k, -0.5, 1.45);
  updateCamera();
});

canvas.addEventListener('pointerup', (e) => {
  dragging = false;
  if (dragMoved < 6) aimAndLaunch(e.clientX, e.clientY);
});
canvas.addEventListener('pointercancel', () => { dragging = false; });

canvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  cam.fov = clamp(cam.fov * Math.exp(e.deltaY * 0.0012), 12 * DEG, 90 * DEG);
}, { passive: false });

canvas.addEventListener('touchmove', (e) => {
  if (e.touches.length === 2) {
    const d = Math.hypot(
      e.touches[0].clientX - e.touches[1].clientX,
      e.touches[0].clientY - e.touches[1].clientY);
    if (pinchDist) cam.fov = clamp(cam.fov * (pinchDist / d), 12 * DEG, 90 * DEG);
    pinchDist = d;
    dragging = false;
  }
}, { passive: true });
canvas.addEventListener('touchend', () => { pinchDist = 0; });

/** 画面をタップした方向へ打ち上げる（打上筒の位置と導火線長を逆算する） */
function aimAndLaunch(clientX, clientY) {
  const rect = canvas.getBoundingClientRect();
  const ndcX = ((clientX - rect.left) / rect.width) * 2 - 1;
  const ndcY = 1 - ((clientY - rect.top) / rect.height) * 2;
  const ty = Math.tan(cam.fov / 2);
  const aspect = rect.width / rect.height;

  // カメラ基底
  const fx = cam.target[0] - cam.position[0];
  const fy = cam.target[1] - cam.position[1];
  const fz = cam.target[2] - cam.position[2];
  const fl = Math.hypot(fx, fy, fz) || 1;
  const f = [fx / fl, fy / fl, fz / fl];
  const r = [f[2], 0, -f[0]];
  const rl = Math.hypot(r[0], r[2]) || 1;
  r[0] /= rl; r[2] /= rl;
  const u = [
    r[1] * f[2] - r[2] * f[1],
    r[2] * f[0] - r[0] * f[2],
    r[0] * f[1] - r[1] * f[0],
  ];
  const d = [
    f[0] + r[0] * ndcX * ty * aspect + u[0] * ndcY * ty,
    f[1] + r[1] * ndcX * ty * aspect + u[1] * ndcY * ty,
    f[2] + r[2] * ndcX * ty * aspect + u[2] * ndcY * ty,
  ];

  // 打上筒の並ぶ z=0 平面と交差させる
  let x = randn() * 20, alt = SHELLS[config.shellSize]?.altitude || 200;
  if (Math.abs(d[2]) > 1e-4) {
    const t = -cam.position[2] / d[2];
    if (t > 0) {
      x = clamp(cam.position[0] + d[0] * t, -400, 400);
      alt = clamp(cam.position[1] + d[1] * t, 45, 720);
    }
  }
  launch({ x, altitude: alt });
}

window.addEventListener('keydown', (e) => {
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT') return;
  if (e.code === 'Space') { e.preventDefault(); launch(); }
  else if (e.key === 'a' || e.key === 'A') { config.auto = !config.auto; panel.syncAll(); showToast(config.auto ? '自動演出 ON' : '自動演出 OFF'); }
  else if (e.key === 'h' || e.key === 'H') { document.body.classList.toggle('hide-ui'); }
  else if (e.key === 'f' || e.key === 'F') { finale(); }
});

// ---------------------------------------------------------------------------
// 設定パネル
// ---------------------------------------------------------------------------

const shellOptions = [{ value: 'random', label: 'ランダム' }]
  .concat(SHELL_KEYS.map((k) => ({ value: k, label: SHELLS[k].label })));
const patternOptions = [{ value: 'random', label: 'ランダム' }]
  .concat(PATTERN_KEYS.map((k) => ({ value: k, label: PATTERNS[k].label })));
const paletteOptions = [
  { value: 'random', label: 'ランダム' },
  { value: 'mono', label: '単色' },
  { value: 'duo', label: '二色' },
  { value: 'triad', label: '三色' },
  { value: 'warm', label: '暖色' },
  { value: 'cool', label: '寒色' },
  { value: 'rainbow', label: '虹' },
];

const schema = [
  {
    title: '打ち上げ',
    controls: [
      { type: 'buttons', buttons: [
        { label: '打ち上げ', primary: true, action: () => launch() },
        { label: 'フィナーレ', action: () => finale() },
        { label: 'クリア', action: () => { ps.clear(); pending.length = 0; } },
      ] },
      { type: 'toggle', key: 'auto', label: '自動演出' },
      { type: 'slider', key: 'interval', label: '打ち上げ間隔', min: 0.4, max: 8, step: 0.1, unit: ' 秒', digits: 1 },
      { type: 'select', key: 'shellSize', label: '玉の号数', options: shellOptions },
      { type: 'select', key: 'pattern', label: '型（開発）', options: patternOptions },
      { type: 'select', key: 'palette', label: '配色', options: paletteOptions },
      { type: 'slider', key: 'density', label: '星の数', min: 0.2, max: 2, step: 0.05, unit: '×', digits: 2 },
    ],
  },
  {
    title: '物理条件',
    controls: [
      { type: 'slider', key: 'distance', label: '観覧距離', min: 80, max: 1200, step: 5, unit: ' m', digits: 0 },
      { type: 'slider', key: 'windSpeed', label: '風速 (高度10m)', min: 0, max: 20, step: 0.1, unit: ' m/s', digits: 1 },
      { type: 'slider', key: 'windDir', label: '風向', min: 0, max: 360, step: 1, unit: '°', digits: 0 },
      { type: 'slider', key: 'turbulence', label: '乱流強度', min: 0, max: 2, step: 0.05, digits: 2 },
      { type: 'slider', key: 'tempC', label: '気温', min: -10, max: 40, step: 0.5, unit: ' ℃', digits: 1 },
      { type: 'slider', key: 'humidity', label: '湿度', min: 0.02, max: 1, step: 0.01, digits: 0, format: (v) => `${Math.round(v * 100)} %` },
      { type: 'slider', key: 'gravity', label: '重力加速度', min: 0.5, max: 25, step: 0.05, unit: ' m/s²', digits: 2 },
      { type: 'toggle', key: 'drag', label: '空気抵抗' },
      { type: 'slider', key: 'timeScale', label: '時間の流れ', min: 0.05, max: 2, step: 0.05, unit: '×', digits: 2 },
      { type: 'note', text: '空気抵抗を切ると開花が真球のまま伸び続け、星が減速しなくなります。重力を下げると柳が垂れません。' },
    ],
  },
  {
    title: '映像',
    collapsed: true,
    controls: [
      { type: 'slider', key: 'exposure', label: '露出', min: 0.1, max: 4, step: 0.05, unit: '×', digits: 2 },
      { type: 'slider', key: 'bloom', label: 'ブルーム', min: 0, max: 2.5, step: 0.05, digits: 2 },
      { type: 'slider', key: 'bloomRadius', label: 'ブルーム半径', min: 0.4, max: 2.5, step: 0.05, digits: 2 },
      { type: 'slider', key: 'motionBlur', label: '残像 (シャッター)', min: 0, max: 8, step: 0.1, digits: 1 },
      { type: 'toggle', key: 'water', label: '水面' },
      { type: 'slider', key: 'reflection', label: '水面反射', min: 0, max: 1, step: 0.02, digits: 2 },
      { type: 'toggle', key: 'smoke', label: '煙' },
      { type: 'slider', key: 'starBrightness', label: '星空', min: 0, max: 3, step: 0.05, digits: 2 },
      { type: 'slider', key: 'skyBrightness', label: '空の明るさ', min: 0, max: 3, step: 0.05, digits: 2 },
      { type: 'slider', key: 'grain', label: 'フィルム粒子', min: 0, max: 1.5, step: 0.05, digits: 2 },
      { type: 'slider', key: 'vignette', label: '周辺減光', min: 0, max: 1.5, step: 0.05, digits: 2 },
      { type: 'slider', key: 'resScale', label: '解像度', min: 0.4, max: 2, step: 0.05, unit: '×', digits: 2 },
    ],
  },
  {
    title: '音',
    collapsed: true,
    controls: [
      { type: 'toggle', key: 'sound', label: '音を鳴らす' },
      { type: 'slider', key: 'volume', label: '音量', min: 0, max: 1, step: 0.01, digits: 2 },
      { type: 'toggle', key: 'whistles', label: '昇り笛' },
      { type: 'select', key: 'soundEnv', label: '地形（反響）',
        options: Object.keys(ENVIRONMENTS).map((k) => ({ value: k, label: ENVIRONMENTS[k].label })) },
      { type: 'note', text: '音は距離÷音速だけ遅れて届きます。観覧距離を伸ばすと間が長くなり、立ち上がりが鈍って「パンッ」から「ドーン」に変わります。湿度を下げると高域がよく吸収され、遠くの音がこもります。風上に立つと音が小さくなります。' },
    ],
  },
];

const panel = buildPanel(panelRoot, schema, config, onConfigChange);

function onConfigChange(key, value) {
  switch (key) {
    case 'distance': frameShell(); break;
    case 'gravity': atmo.gravity = value; break;
    case 'windSpeed': atmo.windSpeed = value; break;
    case 'windDir': atmo.windDirDeg = value; break;
    case 'turbulence': atmo.turbulence = value; break;
    case 'tempC': atmo.groundTempC = value; audio.invalidateAtmosphere(); break;
    case 'humidity': atmo.humidity = value; audio.invalidateAtmosphere(); break;
    case 'soundEnv': audio.setEnvironment(value); break;
    case 'whistles': audio.whistlesEnabled = value; break;
    case 'drag': atmo.dragEnabled = value; break;
    case 'smoke': ps.smokeEnabled = value; break;
    case 'resScale': resize(); break;
    case 'shellSize': frameShell(); break;
    case 'volume': audio.setVolume(value); break;
    case 'sound':
      if (value) audio.enable().then((ok) => { if (!ok) showToast('この環境では音を出せません'); });
      else audio.disable();
      break;
  }
}

document.getElementById('panel-toggle').addEventListener('click', () => {
  document.getElementById('panel').classList.toggle('open');
});

let toastTimer = 0;
function showToast(msg) {
  toast.textContent = msg;
  toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove('show'), 1800);
}

// ---------------------------------------------------------------------------
// メインループ
// ---------------------------------------------------------------------------

function resize() {
  const dpr = Math.min(window.devicePixelRatio || 1, 2) * config.resScale;
  renderer.resize(Math.round(canvas.clientWidth * dpr), Math.round(canvas.clientHeight * dpr));
}
window.addEventListener('resize', resize);

// 初期化
atmo.gravity = config.gravity;
atmo.windSpeed = config.windSpeed;
atmo.windDirDeg = config.windDir;
atmo.turbulence = config.turbulence;
atmo.groundTempC = config.tempC;
atmo.humidity = config.humidity;
atmo.dragEnabled = config.drag;
audio.attach(atmo);
audio.setEnvironment(config.soundEnv);
audio.whistlesEnabled = config.whistles;
ps.smokeEnabled = config.smoke;
frameShell();
resize();

const SKY = {
  zenith: new Float32Array([0.006, 0.010, 0.024]),
  horizon: new Float32Array([0.030, 0.036, 0.058]),
  glow: new Float32Array([0.055, 0.038, 0.028]),
};
const zenith = new Float32Array(3), horizon = new Float32Array(3), glow = new Float32Array(3);

let prev = performance.now();
let fpsAvg = 60, msAvg = 16, physAvg = 0;
let hudTimer = 0;

function frame(now) {
  const rawDt = Math.min((now - prev) / 1000, 0.1);
  prev = now;
  const dt = rawDt * config.timeScale;

  atmo.time += dt;

  const t0 = performance.now();
  updateShow(rawDt);
  ps.update(dt, atmo);
  processEvents();
  trackWhistles();
  audio.frame();
  const t1 = performance.now();

  for (let i = 0; i < 3; i++) {
    zenith[i] = SKY.zenith[i] * config.skyBrightness;
    horizon[i] = SKY.horizon[i] * config.skyBrightness;
    glow[i] = SKY.glow[i] * config.skyBrightness;
  }

  renderer.render(ps, cam, atmo, {
    time: now / 1000,
    dt: rawDt,
    exposure: config.exposure,
    bloomStrength: config.bloom,
    bloomRadius: config.bloomRadius,
    bloomThreshold: config.bloomThreshold,
    shutter: rawDt * config.motionBlur,
    minPixel: 1.1,
    water: config.water,
    reflection: config.water ? config.reflection : 0,
    starBrightness: config.starBrightness,
    zenithColor: zenith,
    horizonColor: horizon,
    glowColor: glow,
    vignette: config.vignette,
    grain: config.grain,
  });
  const t2 = performance.now();

  // 負荷に応じて尾の粒の密度を自動調整
  msAvg = lerp(msAvg, t2 - t0, 0.08);
  physAvg = lerp(physAvg, t1 - t0, 0.08);
  fpsAvg = lerp(fpsAvg, 1 / Math.max(rawDt, 1e-4), 0.06);
  if (msAvg > 22 && ps.quality > 0.25) ps.quality *= 0.985;
  else if (msAvg < 12 && ps.quality < 1) ps.quality = Math.min(1, ps.quality * 1.01);

  hudTimer -= rawDt;
  if (hudTimer <= 0) {
    hudTimer = 0.25;
    hudFps.textContent = `${fpsAvg.toFixed(0)} fps`;
    const s = ps.stats;
    hudCount.textContent = `粒子 ${ps.n.toLocaleString()}（星 ${s.stars.toLocaleString()} / 火の粉 ${s.embers.toLocaleString()}）`;
    updateReadout();
  }

  requestAnimationFrame(frame);
}

function updateReadout() {
  if (!lastBurst) {
    readout.innerHTML = '<span class="dim">画面をタップすると、その位置に開くように打上筒の位置と導火線の長さを逆算して打ち上げます。</span>';
    return;
  }
  const b = lastBurst;
  const rho = atmo.densityAt(b.altitude);
  readout.innerHTML = `
    <div class="ro-title">${b.shell.label} ／ ${b.pattern}</div>
    <div class="ro-grid">
      <span>開発高度</span><b>${b.altitude.toFixed(0)} m</b>
      <span>開花直径</span><b>${b.diameter.toFixed(0)} m</b>
      <span>視距離</span><b>${b.distance.toFixed(0)} m</b>
      <span>音の遅れ</span><b>${b.delay.toFixed(2)} 秒</b>
      <span>開発時速度</span><b>${b.speed.toFixed(1)} m/s</b>
      <span>空気密度</span><b>${rho.toFixed(3)} kg/m³</b>
    </div>`;
}

document.getElementById('loading').style.display = 'none';
requestAnimationFrame(frame);

// ---------------------------------------------------------------------------
// PWA（オフライン動作・ホーム画面への追加・更新の通知）
// ---------------------------------------------------------------------------

const installBtn = document.getElementById('pwa-install');
const updateBtn = document.getElementById('pwa-update');

setupPWA({
  onUpdateReady(apply) {
    updateBtn.hidden = false;
    updateBtn.onclick = () => {
      updateBtn.disabled = true;
      updateBtn.textContent = '更新しています…';
      apply(); // 差し替え後、Service Worker 側の通知で自動的に再読み込みされる
    };
    showToast('新しい版があります');
  },
  onInstallable(prompt) {
    installBtn.hidden = false;
    installBtn.onclick = async () => {
      installBtn.disabled = true;
      const outcome = await prompt();
      if (outcome !== 'accepted') installBtn.disabled = false;
    };
  },
  onInstalled() {
    installBtn.hidden = true;
    showToast('ホーム画面に追加しました');
  },
});

// ホーム画面から起動したときは全画面で見せる
if (isStandalone()) document.body.classList.add('standalone');

// コンソールから物理パラメータを触れるようにしておく
window.fireworks = {
  ps, atmo, cam, config, audio, launch, finale, schedule, solveLaunch, SHELLS, PATTERNS,
  reset() { ps.clear(); pending.length = 0; lastBurst = null; },
  async soundOn() { config.sound = true; panel.syncAll(); return audio.enable(); },
};

// 起動直後に一発
schedule(0.6, () => launch({ shellSize: '10go', pattern: 'pistil' }));
