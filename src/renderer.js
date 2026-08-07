// WebGL2 レンダラ
//
//  1. 空 + 水面をフルスクリーン三角形で HDR バッファに描く
//  2. 粒子をインスタンス描画で加算合成（速度方向に伸びるモーションストリーク付き）
//     ・水面反射は同じ粒子を Y 反転してもう一度描く
//  3. 明部を抽出してミップチェーンでブルーム
//  4. ACES トーンマップして表示バッファへ
//
// 発光の強度は物理量（表面積 × T^4）そのままの HDR 値なので、露出を上げ下げ
// すると実際のカメラのように白飛び / 色の乗りが変化する。

import { mat4, clamp } from './math.js';
import { INSTANCE_STRIDE } from './particles.js';

const VS_FULLSCREEN = `#version 300 es
void main() {
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

const FS_SKY = `#version 300 es
precision highp float;
out vec4 outColor;
uniform mat4 uInvVP;
uniform vec3 uCamPos;
uniform vec2 uRes;
uniform float uTime;
uniform float uStarBright;
uniform float uWater;
uniform vec3 uZenith;
uniform vec3 uHorizon;
uniform vec3 uGlow;

float hash31(vec3 p) {
  p = fract(p * 0.1031 + vec3(0.11, 0.37, 0.59));
  p += dot(p, p.yzx + 33.33);
  return fract((p.x + p.y) * p.z);
}

vec3 starfield(vec3 d) {
  vec3 c = vec3(0.0);
  for (int i = 0; i < 2; i++) {
    float scale = 210.0 + float(i) * 480.0;
    vec3 g = d * scale;
    vec3 id = floor(g);
    vec3 f = fract(g) - 0.5;
    float h = hash31(id);
    if (h > 0.9855) {
      float br = pow(hash31(id + 7.3), 7.0);
      float dd = dot(f, f);
      float s = exp(-dd * 240.0) * br;
      float tw = 0.72 + 0.28 * sin(uTime * (1.5 + 7.0 * hash31(id + 3.1)) + h * 40.0);
      vec3 tint = mix(vec3(0.72, 0.82, 1.0), vec3(1.0, 0.86, 0.72), hash31(id + 11.0));
      c += s * tw * tint;
    }
  }
  return c;
}

vec3 skyColor(vec3 d) {
  float t = clamp(d.y, 0.0, 1.0);
  vec3 c = mix(uHorizon, uZenith, pow(t, 0.55));
  // 地上の灯りによる光害（地平線付近が明るい）
  c += uGlow * exp(-max(d.y, 0.0) * 9.0);
  c += starfield(d) * uStarBright * smoothstep(-0.02, 0.12, d.y);
  return c;
}

void main() {
  vec2 uv = gl_FragCoord.xy / uRes;
  vec4 h = uInvVP * vec4(uv * 2.0 - 1.0, 1.0, 1.0);
  vec3 dir = normalize(h.xyz / h.w - uCamPos);

  vec3 col;
  if (dir.y >= 0.0 || uWater < 0.5) {
    col = skyColor(dir);
    if (dir.y < 0.0) col *= 0.25 + 0.75 * exp(dir.y * 24.0);
  } else {
    // 水面：視線と水面(y=0)の交点をとり、そこでの波の法線で空を反射する。
    // 遠いほど波が視線方向に圧縮されて均されるので、振幅を距離で落とす。
    float tHit = -uCamPos.y / dir.y;
    vec3 hit = uCamPos + dir * tHit;
    float atten = 1.0 / (1.0 + tHit * 0.03);

    float wx = sin(hit.x * 0.42 + hit.z * 0.27 + uTime * 1.9)
             + 0.55 * sin(hit.x * 0.19 - hit.z * 0.37 - uTime * 1.25)
             + 0.30 * sin(hit.x * 1.07 + hit.z * 0.71 + uTime * 3.3);
    float wz = sin(hit.z * 0.39 - hit.x * 0.24 + uTime * 1.6)
             + 0.55 * sin(hit.z * 0.21 + hit.x * 0.33 - uTime * 1.1)
             + 0.30 * sin(hit.z * 0.97 - hit.x * 0.83 + uTime * 2.9);

    vec3 n = normalize(vec3(wx * 0.035 * atten, 1.0, wz * 0.035 * atten));
    vec3 r = reflect(dir, n);
    r.y = max(r.y, 0.0008);

    // フレネル：水面すれすれほどよく映る
    float fres = 0.02 + 0.98 * pow(1.0 - clamp(-dir.y, 0.0, 1.0), 5.0);
    col = skyColor(normalize(r)) * fres;
  }
  outColor = vec4(col, 1.0);
}`;

const VS_PARTICLE = `#version 300 es
precision highp float;
layout(location = 0) in vec2 aCorner;
layout(location = 1) in vec3 aPos;
layout(location = 2) in vec3 aVel;
layout(location = 3) in float aSize;
layout(location = 4) in vec3 aColor;
layout(location = 5) in float aIntensity;
layout(location = 6) in float aSoft;

uniform mat4 uView;
uniform mat4 uProj;
uniform float uStreak;      // シャッター時間 [s]
uniform float uMirror;      // 1.0 通常 / -1.0 水面反射
uniform float uGain;
uniform float uPixelScale;  // 距離1における1単位あたりのピクセル数
uniform float uMinPixel;
uniform float uTime;

out vec3 vColor;
out vec2 vLocal;
out float vAspect;
out float vSoft;

void main() {
  vec3 wp = aPos;
  vec3 wv = aVel;
  if (uMirror < 0.0) {
    wp.y = -wp.y;
    wv.y = -wv.y;
    float w = sin(wp.x * 0.28 + uTime * 1.5) + sin(wp.z * 0.21 - uTime * 1.15);
    wp.x += w * 0.9;
    wp.z += w * 0.5;
  }
  vec4 vp = uView * vec4(wp, 1.0);
  vec3 vv = mat3(uView) * wv;

  float dist = max(-vp.z, 0.05);
  float minWorld = uMinPixel * dist / uPixelScale;
  float size = max(aSize, minWorld);

  vec2 dir = vv.xy;
  float dl = length(dir);
  vec2 ax = dl > 1e-4 ? dir / dl : vec2(1.0, 0.0);
  vec2 pe = vec2(-ax.y, ax.x);
  float stretch = size + dl * uStreak * 0.5;
  float aspect = stretch / size;

  vp.xy += ax * (aCorner.x * stretch) + pe * (aCorner.y * size);
  gl_Position = uProj * vp;

  // 伸びた分だけ単位面積あたりの輝度を落とす（露光量の保存）
  vColor = aColor * (aIntensity * uGain / aspect);
  vLocal = aCorner;
  vAspect = aspect;
  vSoft = aSoft;
}`;

const FS_PARTICLE = `#version 300 es
precision highp float;
in vec3 vColor;
in vec2 vLocal;
in float vAspect;
in float vSoft;
out vec4 outColor;

void main() {
  float sx = vLocal.x * vAspect;
  float L = max(vAspect - 1.0, 0.0);
  vec2 q = vec2(max(abs(sx) - L, 0.0), vLocal.y);
  float d2 = dot(q, q);
  float core = exp(-4.2 * d2);
  float halo = exp(-1.1 * d2) * 0.16;
  float soft = exp(-2.0 * d2);
  float a = mix(core + halo, soft, vSoft);
  if (a < 0.002) discard;
  outColor = vec4(vColor * a, 1.0);
}`;

const FS_DOWNSAMPLE = `#version 300 es
precision highp float;
uniform sampler2D uTex;
uniform vec2 uTexel;
uniform float uThreshold;   // <0 なら閾値なし
uniform float uKnee;
out vec4 outColor;

vec3 fetch(vec2 uv) { return texture(uTex, uv).rgb; }

void main() {
  vec2 uv = gl_FragCoord.xy * uTexel * 2.0; // 出力は半解像度
  vec2 t = uTexel;
  vec3 a = fetch(uv + vec2(-2.0, 2.0) * t);
  vec3 b = fetch(uv + vec2( 0.0, 2.0) * t);
  vec3 c = fetch(uv + vec2( 2.0, 2.0) * t);
  vec3 d = fetch(uv + vec2(-2.0, 0.0) * t);
  vec3 e = fetch(uv);
  vec3 f = fetch(uv + vec2( 2.0, 0.0) * t);
  vec3 g = fetch(uv + vec2(-2.0,-2.0) * t);
  vec3 h = fetch(uv + vec2( 0.0,-2.0) * t);
  vec3 i = fetch(uv + vec2( 2.0,-2.0) * t);
  vec3 j = fetch(uv + vec2(-1.0, 1.0) * t);
  vec3 k = fetch(uv + vec2( 1.0, 1.0) * t);
  vec3 l = fetch(uv + vec2(-1.0,-1.0) * t);
  vec3 m = fetch(uv + vec2( 1.0,-1.0) * t);

  vec3 col = e * 0.125;
  col += (a + c + g + i) * 0.03125;
  col += (b + d + f + h) * 0.0625;
  col += (j + k + l + m) * 0.125;

  if (uThreshold >= 0.0) {
    float br = max(col.r, max(col.g, col.b));
    float soft = clamp(br - uThreshold + uKnee, 0.0, 2.0 * uKnee);
    soft = soft * soft / (4.0 * uKnee + 1e-5);
    float contrib = max(soft, br - uThreshold) / max(br, 1e-5);
    col *= contrib;
  }
  outColor = vec4(col, 1.0);
}`;

const FS_UPSAMPLE = `#version 300 es
precision highp float;
uniform sampler2D uTex;
uniform vec2 uTexel;   // 入力（小さい方）のテクセルサイズ
uniform vec2 uOutRes;
uniform float uRadius;
out vec4 outColor;

void main() {
  vec2 uv = gl_FragCoord.xy / uOutRes;
  vec2 t = uTexel * uRadius;
  vec3 col = texture(uTex, uv + vec2(-1.0, 1.0) * t).rgb * 1.0;
  col += texture(uTex, uv + vec2( 0.0, 1.0) * t).rgb * 2.0;
  col += texture(uTex, uv + vec2( 1.0, 1.0) * t).rgb * 1.0;
  col += texture(uTex, uv + vec2(-1.0, 0.0) * t).rgb * 2.0;
  col += texture(uTex, uv).rgb * 4.0;
  col += texture(uTex, uv + vec2( 1.0, 0.0) * t).rgb * 2.0;
  col += texture(uTex, uv + vec2(-1.0,-1.0) * t).rgb * 1.0;
  col += texture(uTex, uv + vec2( 0.0,-1.0) * t).rgb * 2.0;
  col += texture(uTex, uv + vec2( 1.0,-1.0) * t).rgb * 1.0;
  outColor = vec4(col / 16.0, 1.0);
}`;

const FS_COMPOSITE = `#version 300 es
precision highp float;
uniform sampler2D uScene;
uniform sampler2D uBloom;
uniform vec2 uRes;
uniform float uExposure;
uniform float uBloomStrength;
uniform float uVignette;
uniform float uGrain;
uniform float uTime;
out vec4 outColor;

vec3 aces(vec3 x) {
  const float a = 2.51, b = 0.03, c = 2.43, d = 0.59, e = 0.14;
  return clamp((x * (a * x + b)) / (x * (c * x + d) + e), 0.0, 1.0);
}

float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

void main() {
  vec2 uv = gl_FragCoord.xy / uRes;
  vec3 scene = texture(uScene, uv).rgb;
  vec3 bloom = texture(uBloom, uv).rgb;
  vec3 col = scene + bloom * uBloomStrength;

  col *= uExposure;

  // 周辺減光
  vec2 q = (uv - 0.5) * vec2(uRes.x / uRes.y, 1.0);
  float vig = 1.0 - uVignette * dot(q, q) * 0.9;
  col *= max(vig, 0.0);

  col = aces(col);
  col = pow(col, vec3(1.0 / 2.2));

  // フィルムグレイン + バンディング除去のディザ
  float n = hash12(gl_FragCoord.xy + fract(uTime) * 431.0);
  col += (n - 0.5) * (uGrain * 0.06 + 1.0 / 255.0);

  outColor = vec4(col, 1.0);
}`;

function compile(gl, type, src) {
  const sh = gl.createShader(type);
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    throw new Error('shader compile error: ' + gl.getShaderInfoLog(sh) + '\n' + src);
  }
  return sh;
}

function program(gl, vs, fs) {
  const p = gl.createProgram();
  gl.attachShader(p, compile(gl, gl.VERTEX_SHADER, vs));
  gl.attachShader(p, compile(gl, gl.FRAGMENT_SHADER, fs));
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
    throw new Error('program link error: ' + gl.getProgramInfoLog(p));
  }
  const uniforms = {};
  const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
  for (let i = 0; i < n; i++) {
    const info = gl.getActiveUniform(p, i);
    uniforms[info.name] = gl.getUniformLocation(p, info.name);
  }
  return { p, u: uniforms };
}

const BLOOM_LEVELS = 6;

export class Renderer {
  constructor(canvas) {
    const gl = canvas.getContext('webgl2', {
      alpha: false, antialias: false, depth: false, stencil: false,
      powerPreference: 'high-performance', preserveDrawingBuffer: false,
      desynchronized: true,
    });
    if (!gl) throw new Error('WebGL2 が利用できません');
    this.gl = gl;
    this.canvas = canvas;

    this.floatOK = !!gl.getExtension('EXT_color_buffer_float')
                || !!gl.getExtension('EXT_color_buffer_half_float');
    this.hdrFormat = this.floatOK ? gl.RGBA16F : gl.RGBA8;
    this.hdrType = this.floatOK ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE;

    this.progSky = program(gl, VS_FULLSCREEN, FS_SKY);
    this.progPart = program(gl, VS_PARTICLE, FS_PARTICLE);
    this.progDown = program(gl, VS_FULLSCREEN, FS_DOWNSAMPLE);
    this.progUp = program(gl, VS_FULLSCREEN, FS_UPSAMPLE);
    this.progComp = program(gl, VS_FULLSCREEN, FS_COMPOSITE);

    // 粒子用ジオメトリ（三角形ストリップの四角形）
    this.quad = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quad);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);

    this.instanceBuf = gl.createBuffer();
    this.vao = gl.createVertexArray();
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quad);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.instanceBuf);
    const S = INSTANCE_STRIDE * 4;
    const attrs = [[1, 3, 0], [2, 3, 12], [3, 1, 24], [4, 3, 28], [5, 1, 40], [6, 1, 44]];
    for (const [loc, size, off] of attrs) {
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, size, gl.FLOAT, false, S, off);
      gl.vertexAttribDivisor(loc, 1);
    }
    gl.bindVertexArray(null);

    this.emptyVao = gl.createVertexArray();

    this.width = 0; this.height = 0;
    this.targets = null;
    this.bloom = [];
    this._view = mat4.create();
    this._proj = mat4.create();
    this._vp = mat4.create();
    this._invVP = mat4.create();
    this._instanceCapacity = 0;
  }

  _makeTarget(w, h) {
    const gl = this.gl;
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, this.hdrFormat, w, h, 0, gl.RGBA, this.hdrType, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return { tex, fbo, w, h };
  }

  _dispose(t) {
    if (!t) return;
    this.gl.deleteTexture(t.tex);
    this.gl.deleteFramebuffer(t.fbo);
  }

  resize(w, h) {
    w = Math.max(2, w | 0); h = Math.max(2, h | 0);
    if (w === this.width && h === this.height) return;
    this.width = w; this.height = h;
    const gl = this.gl;
    gl.canvas.width = w; gl.canvas.height = h;

    this._dispose(this.scene);
    for (const b of this.bloom) this._dispose(b);
    this.scene = this._makeTarget(w, h);
    this.bloom = [];
    let bw = w, bh = h;
    for (let i = 0; i < BLOOM_LEVELS; i++) {
      bw = Math.max(1, bw >> 1); bh = Math.max(1, bh >> 1);
      this.bloom.push(this._makeTarget(bw, bh));
      if (bw <= 2 || bh <= 2) break;
    }
  }

  _ensureInstanceBuffer(bytes) {
    const gl = this.gl;
    if (bytes <= this._instanceCapacity) return;
    this._instanceCapacity = Math.ceil(bytes * 1.3);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.instanceBuf);
    gl.bufferData(gl.ARRAY_BUFFER, this._instanceCapacity, gl.DYNAMIC_DRAW);
  }

  _fullscreen() {
    const gl = this.gl;
    gl.bindVertexArray(this.emptyVao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  /**
   * @param {ParticleSystem} ps
   * @param {object} cam  {position, target, up, fov}
   * @param {Atmosphere} atmo
   * @param {object} o    描画設定
   */
  render(ps, cam, atmo, o) {
    const gl = this.gl;
    const w = this.width, h = this.height;

    mat4.lookAt(this._view, cam.position, cam.target, cam.up);
    mat4.perspective(this._proj, cam.fov, w / h, 0.5, 8000);
    mat4.multiply(this._vp, this._proj, this._view);
    mat4.invert(this._invVP, this._vp);

    gl.viewport(0, 0, w, h);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.scene.fbo);
    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);

    // --- 空・水面 ---
    const sky = this.progSky;
    gl.useProgram(sky.p);
    gl.uniformMatrix4fv(sky.u.uInvVP, false, this._invVP);
    gl.uniform3fv(sky.u.uCamPos, cam.position);
    gl.uniform2f(sky.u.uRes, w, h);
    gl.uniform1f(sky.u.uTime, o.time);
    gl.uniform1f(sky.u.uStarBright, o.starBrightness);
    gl.uniform1f(sky.u.uWater, o.water ? 1 : 0);
    gl.uniform3fv(sky.u.uZenith, o.zenithColor);
    gl.uniform3fv(sky.u.uHorizon, o.horizonColor);
    gl.uniform3fv(sky.u.uGlow, o.glowColor);
    this._fullscreen();

    // --- 粒子 ---
    const count = ps.buildInstances(cam.position, atmo, o.dt);
    this.lastInstanceCount = count;
    if (count > 0) {
      const bytes = count * INSTANCE_STRIDE * 4;
      this._ensureInstanceBuffer(bytes);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.instanceBuf);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, ps.instances, 0, count * INSTANCE_STRIDE);

      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE);
      const pp = this.progPart;
      gl.useProgram(pp.p);
      gl.uniformMatrix4fv(pp.u.uView, false, this._view);
      gl.uniformMatrix4fv(pp.u.uProj, false, this._proj);
      gl.uniform1f(pp.u.uStreak, o.shutter);
      gl.uniform1f(pp.u.uPixelScale, (0.5 * h) / Math.tan(cam.fov / 2));
      gl.uniform1f(pp.u.uMinPixel, o.minPixel);
      gl.uniform1f(pp.u.uTime, o.time);
      gl.bindVertexArray(this.vao);

      if (o.water && o.reflection > 0) {
        gl.uniform1f(pp.u.uMirror, -1);
        gl.uniform1f(pp.u.uGain, o.reflection);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, count);
      }
      gl.uniform1f(pp.u.uMirror, 1);
      gl.uniform1f(pp.u.uGain, 1);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, count);
      gl.bindVertexArray(null);
      gl.disable(gl.BLEND);
    }

    // --- ブルーム ---
    if (o.bloomStrength > 0 && this.bloom.length) {
      const down = this.progDown;
      gl.useProgram(down.p);
      let src = this.scene;
      for (let i = 0; i < this.bloom.length; i++) {
        const dst = this.bloom[i];
        gl.bindFramebuffer(gl.FRAMEBUFFER, dst.fbo);
        gl.viewport(0, 0, dst.w, dst.h);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, src.tex);
        gl.uniform1i(down.u.uTex, 0);
        gl.uniform2f(down.u.uTexel, 1 / src.w, 1 / src.h);
        gl.uniform1f(down.u.uThreshold, i === 0 ? o.bloomThreshold : -1);
        gl.uniform1f(down.u.uKnee, 0.6);
        this._fullscreen();
        src = dst;
      }
      const up = this.progUp;
      gl.useProgram(up.p);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE);
      for (let i = this.bloom.length - 1; i > 0; i--) {
        const s = this.bloom[i], d = this.bloom[i - 1];
        gl.bindFramebuffer(gl.FRAMEBUFFER, d.fbo);
        gl.viewport(0, 0, d.w, d.h);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, s.tex);
        gl.uniform1i(up.u.uTex, 0);
        gl.uniform2f(up.u.uTexel, 1 / s.w, 1 / s.h);
        gl.uniform2f(up.u.uOutRes, d.w, d.h);
        gl.uniform1f(up.u.uRadius, o.bloomRadius);
        this._fullscreen();
      }
      gl.disable(gl.BLEND);
    }

    // --- 合成 ---
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, w, h);
    const cp = this.progComp;
    gl.useProgram(cp.p);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.scene.tex);
    gl.uniform1i(cp.u.uScene, 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, (this.bloom[0] || this.scene).tex);
    gl.uniform1i(cp.u.uBloom, 1);
    gl.uniform2f(cp.u.uRes, w, h);
    gl.uniform1f(cp.u.uExposure, o.exposure);
    gl.uniform1f(cp.u.uBloomStrength, o.bloomStrength);
    gl.uniform1f(cp.u.uVignette, o.vignette);
    gl.uniform1f(cp.u.uGrain, o.grain);
    gl.uniform1f(cp.u.uTime, o.time);
    this._fullscreen();
    gl.bindVertexArray(null);
  }
}
