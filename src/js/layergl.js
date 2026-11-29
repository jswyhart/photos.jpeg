/* =====================================================================
 * photos.jpeg — Layers: putting the picture together on the graphics card.
 *
 * The layers of a composition are laid onto each other in 16-bit floating
 * point (WebGL2), so that many layers, soft gradients and stacked
 * adjustments do not band, and a 16-bit file can be written from 16-bit
 * photos. What it knows:
 *   - folders (groups) of layers, with their own opacity, mask and blend
 *     mode; "pass through" lets the layers inside mix with what lies below
 *   - clipping: a layer shown only where the layer below it shows
 *   - blend modes, opacity and fill, masks
 *   - adjustment layers: brightness/contrast/saturation/hue/invert/blur,
 *     curves and levels (a table per channel), hue/saturation by colour
 *   - colour and gradient fills, made by the shader itself
 * Text and layers with a style (shadow, outline …) are drawn by the 2D
 * canvas as before and handed over as pictures.
 *
 * The flat list of a composition says who is in which folder through
 * layer.parent (a folder's id); a folder stands above what it holds.
 * ===================================================================== */
(function (global) {
  'use strict';
  const MODES = ['source-over', 'multiply', 'screen', 'overlay', 'soft-light', 'hard-light', 'darken', 'lighten', 'color-dodge', 'color-burn', 'difference', 'exclusion',
    'hue', 'saturation', 'color', 'luminosity', 'linear-dodge', 'linear-burn', 'vivid-light', 'linear-light', 'pin-light', 'hard-mix', 'subtract', 'divide', 'darker-color', 'lighter-color'];
  const clamp01 = (v) => v < 0 ? 0 : v > 1 ? 1 : v;
  const rgb = (hex) => { const n = parseInt(String(hex).slice(1), 16) || 0; return [(n >> 16 & 255) / 255, (n >> 8 & 255) / 255, (n & 255) / 255]; };
  const hasFx = (l) => !!(l.fx && ((l.fx.shadow && l.fx.shadow.on) || (l.fx.glow && l.fx.glow.on) || (l.fx.stroke && l.fx.stroke.on) || (l.fx.overlay && l.fx.overlay.on)));

  /* ---------------- the stack as a tree ---------------- */
  /** The flat list (bottom to top) as nodes { l, kids, clips }: folders hold their layers, a clipped layer hangs on the one it is clipped to. */
  function tree(layers) {
    const byId = new Map(layers.map(l => [l.id, { l, kids: [], clips: [] }])), top = [];
    for (const l of layers) { const n = byId.get(l.id), p = l.parent && byId.get(l.parent); (p && p.l.type === 'group' && p !== n ? p.kids : top).push(n); }
    const clip = (list) => { const out = []; for (const n of list) { if (n.l.type === 'group') n.kids = clip(n.kids); if (n.l.clip && out.length) out[out.length - 1].clips.push(n); else out.push(n); } return out; };
    return clip(top);
  }

  /* ---------------- curves and levels as tables ---------------- */
  /** A smooth curve through points [[x, y], …] (0…1, x rising) that never overshoots between them: n samples as Float32Array. */
  function curve(points, n) {
    const p = (points && points.length ? points : [[0, 0], [1, 1]]).slice().sort((a, b) => a[0] - b[0]), out = new Float32Array(n), m = p.length;
    if (m === 1) { out.fill(p[0][1]); return out; }
    const d = [], t = new Array(m);
    for (let i = 0; i < m - 1; i++) d.push((p[i + 1][1] - p[i][1]) / Math.max(1e-6, p[i + 1][0] - p[i][0]));
    t[0] = d[0]; t[m - 1] = d[m - 2];
    for (let i = 1; i < m - 1; i++) t[i] = d[i - 1] * d[i] <= 0 ? 0 : (d[i - 1] + d[i]) / 2;
    for (let i = 0; i < m - 1; i++) {          // (Fritsch–Carlson: the slopes are held back where they would overshoot)
      if (d[i] === 0) { t[i] = t[i + 1] = 0; continue; }
      const a = t[i] / d[i], b = t[i + 1] / d[i], s = a * a + b * b;
      if (s > 9) { const q = 3 / Math.sqrt(s); t[i] = q * a * d[i]; t[i + 1] = q * b * d[i]; }
    }
    let j = 0;
    for (let i = 0; i < n; i++) {
      const x = i / (n - 1);
      if (x <= p[0][0]) { out[i] = p[0][1]; continue; }
      if (x >= p[m - 1][0]) { out[i] = p[m - 1][1]; continue; }
      while (j < m - 2 && x > p[j + 1][0]) j++;
      const h = p[j + 1][0] - p[j][0], u = (x - p[j][0]) / h, u2 = u * u, u3 = u2 * u;
      out[i] = clamp01((2 * u3 - 3 * u2 + 1) * p[j][1] + (u3 - 2 * u2 + u) * h * t[j] + (-2 * u3 + 3 * u2) * p[j + 1][1] + (u3 - u2) * h * t[j + 1]);
    }
    return out;
  }
  const LEVEL0 = () => ({ inB: 0, inW: 255, gamma: 1, outB: 0, outW: 255 });
  function levelsTable(v, n) {
    const o = Object.assign(LEVEL0(), v || {}), out = new Float32Array(n), b = o.inB / 255, w = Math.max(b + 1 / 255, o.inW / 255), g = 1 / Math.max(0.1, Math.min(9.99, o.gamma || 1));
    for (let i = 0; i < n; i++) { const t = Math.pow(clamp01((i / (n - 1) - b) / (w - b)), g); out[i] = clamp01((o.outB + t * (o.outW - o.outB)) / 255); }
    return out;
  }
  const LUT_N = 1024;
  const at = (tab, x) => { const f = clamp01(x) * (LUT_N - 1), i = Math.floor(f), j = Math.min(LUT_N - 1, i + 1); return tab[i] + (tab[j] - tab[i]) * (f - i); };
  /** A curves or levels layer as one table: RGBA floats, LUT_N entries — each channel's own curve after the one for all three. */
  function tableOf(l) {
    const make = l.kind === 'levels' ? (c) => levelsTable(l.levels && l.levels[c], LUT_N) : (c) => curve(l.curves && l.curves[c], LUT_N);
    const all = make('rgb'), ch = [make('r'), make('g'), make('b')], out = new Float32Array(LUT_N * 4);
    for (let i = 0; i < LUT_N; i++) { for (let c = 0; c < 3; c++) out[i * 4 + c] = at(ch[c], all[i]); out[i * 4 + 3] = 1; }
    return out;
  }
  /** What a curves or levels layer makes of one value (0…1) in a channel (0 red, 1 green, 2 blue) — for the editors and the tests. */
  function mapValue(l, c, x) { const t = tableOf(l); let f = clamp01(x) * (LUT_N - 1), i = Math.floor(f), j = Math.min(LUT_N - 1, i + 1); return t[i * 4 + c] + (t[j * 4 + c] - t[i * 4 + c]) * (f - i); }

  /* ---------------- WebGL ---------------- */
  let gl = null, canvas = null, state = null, P = null, norm16 = null, frame = 0, result = null, lost = false;
  const pool = [], texs = new Map(), luts = new Map();
  let sheetTex = [null, null], white = null;

  const VS = `#version 300 es
in vec2 a; out vec2 v;
void main(){ v = a * 0.5 + 0.5; gl_Position = vec4(a, 0.0, 1.0); }`;
  const HEAD = `#version 300 es
precision highp float; precision highp int;
in vec2 v; out vec4 o;
`;
  // a doc-space mask (a folder's, an adjustment's): where the output pixel lies in the composition
  const MASK = `uniform sampler2D uMask; uniform int uHasMask; uniform vec4 uMRect; uniform vec2 uSize;
float maskAt(){ if (uHasMask == 0) return 1.0; vec2 p = (v * uSize + uMRect.xy) * uMRect.zw; if (p.x < 0.0 || p.y < 0.0 || p.x > 1.0 || p.y > 1.0) return 0.0; return texture(uMask, p).a; }
`;
  const FS = {
    // one layer's content, placed: the output pixel is carried back into the layer's own box
    layer: HEAD + `uniform sampler2D uSrc, uLMask; uniform int uKind, uHasLMask, uGradN, uGradType; uniform mat3 uInv; uniform vec2 uSize, uLSize, uPix; uniform float uAlpha; uniform vec4 uColor;
uniform vec4 uStops[8]; uniform float uAt[8]; uniform vec4 uGrad;
void main(){
  vec2 px = v * uSize; vec2 q = (uInv * vec3(px, 1.0)).xy; vec2 uv = q / uLSize;
  vec2 d = min(uv, 1.0 - uv) * uLSize * uPix;           // distance to the box's edge, in output pixels
  float cov = clamp(d.x + 0.5, 0.0, 1.0) * clamp(d.y + 0.5, 0.0, 1.0);
  if (cov <= 0.0) { o = vec4(0.0); return; }
  vec2 cu = clamp(uv, 0.0, 1.0); vec4 c;
  if (uKind == 0) c = texture(uSrc, cu);
  else if (uKind == 1) c = vec4(uColor.rgb * uColor.a, uColor.a);
  else if (uKind == 3) c = vec4(texture(uSrc, cu).rgb, 1.0);
  else {
    float t;
    if (uGradType == 0) { vec2 ab = uGrad.zw - uGrad.xy; t = dot(cu - uGrad.xy, ab) / max(1e-6, dot(ab, ab)); }
    else { vec2 ab = (uGrad.zw - uGrad.xy) * uLSize; t = length((cu - uGrad.xy) * uLSize) / max(1e-6, length(ab)); }
    t = clamp(t, 0.0, 1.0);
    vec4 g = uStops[0];
    for (int i = 1; i < 8; i++) { if (i >= uGradN) break; float s = clamp((t - uAt[i - 1]) / max(1e-6, uAt[i] - uAt[i - 1]), 0.0, 1.0); g = mix(g, uStops[i], s); }
    c = vec4(g.rgb * g.a, g.a);
  }
  float m = uHasLMask == 1 ? texture(uLMask, cu).a : 1.0;
  o = c * (cov * m * uAlpha);
}`,
    blend: HEAD + MASK + `uniform sampler2D uDst, uTop; uniform int uMode, uKeep; uniform float uOpacity;
float lum(vec3 c){ return dot(c, vec3(0.3, 0.59, 0.11)); }
vec3 clipColor(vec3 c){ float l = lum(c), n = min(min(c.r, c.g), c.b), x = max(max(c.r, c.g), c.b); if (n < 0.0) c = l + (c - l) * l / (l - n); if (x > 1.0) c = l + (c - l) * (1.0 - l) / (x - l); return c; }
vec3 setLum(vec3 c, float l){ return clipColor(c + (l - lum(c))); }
float sat(vec3 c){ return max(max(c.r, c.g), c.b) - min(min(c.r, c.g), c.b); }
vec3 setSat(vec3 c, float s){ float mx = max(max(c.r, c.g), c.b), mn = min(min(c.r, c.g), c.b); return mx > mn ? (c - mn) * s / (mx - mn) : vec3(0.0); }
float dodge(float b, float s){ return b <= 0.0 ? 0.0 : (s >= 1.0 ? 1.0 : min(1.0, b / (1.0 - s))); }
float burn(float b, float s){ return b >= 1.0 ? 1.0 : (s <= 0.0 ? 0.0 : 1.0 - min(1.0, (1.0 - b) / s)); }
float hard(float b, float s){ return s <= 0.5 ? b * 2.0 * s : b + (2.0 * s - 1.0) - b * (2.0 * s - 1.0); }
float soft(float b, float s){ if (s <= 0.5) return b - (1.0 - 2.0 * s) * b * (1.0 - b); float d = b <= 0.25 ? ((16.0 * b - 12.0) * b + 4.0) * b : sqrt(b); return b + (2.0 * s - 1.0) * (d - b); }
float one(int m, float b, float s){
  if (m == 1) return b * s; if (m == 2) return b + s - b * s; if (m == 3) return hard(s, b); if (m == 4) return soft(b, s); if (m == 5) return hard(b, s);
  if (m == 6) return min(b, s); if (m == 7) return max(b, s); if (m == 8) return dodge(b, s); if (m == 9) return burn(b, s); if (m == 10) return abs(b - s); if (m == 11) return b + s - 2.0 * b * s;
  if (m == 16) return min(1.0, b + s); if (m == 17) return max(0.0, b + s - 1.0); if (m == 18) return s <= 0.5 ? burn(b, 2.0 * s) : dodge(b, 2.0 * s - 1.0);
  if (m == 19) return clamp(b + 2.0 * s - 1.0, 0.0, 1.0); if (m == 20) return s <= 0.5 ? min(b, 2.0 * s) : max(b, 2.0 * s - 1.0);
  if (m == 21) return (s <= 0.5 ? burn(b, 2.0 * s) : dodge(b, 2.0 * s - 1.0)) >= 0.5 ? 1.0 : 0.0; if (m == 22) return max(0.0, b - s); if (m == 23) return s <= 0.0 ? 1.0 : min(1.0, b / s);
  return s;
}
vec3 mixed(int m, vec3 b, vec3 s){
  if (m == 0) return s;
  b = clamp(b, 0.0, 1.0); s = clamp(s, 0.0, 1.0);
  if (m == 12) return setLum(setSat(s, sat(b)), lum(b)); if (m == 13) return setLum(setSat(b, sat(s)), lum(b)); if (m == 14) return setLum(s, lum(b)); if (m == 15) return setLum(b, lum(s));
  if (m == 24) return lum(s) < lum(b) ? s : b; if (m == 25) return lum(s) > lum(b) ? s : b;
  return vec3(one(m, b.r, s.r), one(m, b.g, s.g), one(m, b.b, s.b));
}
void main(){
  vec4 d = texture(uDst, v), t = texture(uTop, v);
  float as = t.a * uOpacity * maskAt(), ab = d.a;
  if (as <= 0.0) { o = d; return; }
  vec3 cs = t.rgb / max(t.a, 1e-6), cb = ab > 0.0 ? d.rgb / ab : vec3(0.0);
  vec3 B = ab > 0.0 ? mixed(uMode, cb, cs) : cs;
  if (uKeep == 1) { o = vec4(mix(cb, B, as) * ab, ab); return; }
  o = vec4(as * (1.0 - ab) * cs + as * ab * B + (1.0 - as) * ab * cb, as + ab * (1.0 - as));
}`,
    adjust: HEAD + `uniform sampler2D uDst, uLut; uniform int uKind, uInvert; uniform float uBright, uContrast, uSat, uHue; uniform vec3 uHS[7];
vec3 toHsl(vec3 c){ float mx = max(max(c.r, c.g), c.b), mn = min(min(c.r, c.g), c.b), l = (mx + mn) * 0.5, d = mx - mn, h = 0.0, s = 0.0;
  if (d > 1e-6) { s = d / (1.0 - abs(2.0 * l - 1.0) + 1e-6); if (mx == c.r) h = mod((c.g - c.b) / d, 6.0); else if (mx == c.g) h = (c.b - c.r) / d + 2.0; else h = (c.r - c.g) / d + 4.0; h /= 6.0; }
  return vec3(h, clamp(s, 0.0, 1.0), l); }
vec3 toRgb(vec3 x){ float h = fract(x.x) * 6.0, c = (1.0 - abs(2.0 * x.z - 1.0)) * x.y, m = x.z - c * 0.5, k = c * (1.0 - abs(mod(h, 2.0) - 1.0)); vec3 r = h < 1.0 ? vec3(c, k, 0.0) : h < 2.0 ? vec3(k, c, 0.0) : h < 3.0 ? vec3(0.0, c, k) : h < 4.0 ? vec3(0.0, k, c) : h < 5.0 ? vec3(k, 0.0, c) : vec3(c, 0.0, k); return r + m; }
void main(){
  vec4 d = texture(uDst, v);
  if (d.a <= 0.0) { o = d; return; }
  vec3 c = d.rgb / d.a;
  if (uKind == 0) {
    c = clamp(c * uBright, 0.0, 1.0);
    c = clamp((c - 0.5) * uContrast + 0.5, 0.0, 1.0);
    c = clamp(mix(vec3(dot(c, vec3(0.213, 0.715, 0.072))), c, uSat), 0.0, 1.0);
    if (uHue != 0.0) { float k = cos(uHue), s = sin(uHue);
      c = clamp(vec3(dot(c, vec3(0.213 + k * 0.787 - s * 0.213, 0.715 - k * 0.715 - s * 0.715, 0.072 - k * 0.072 + s * 0.928)),
                     dot(c, vec3(0.213 - k * 0.213 + s * 0.143, 0.715 + k * 0.285 + s * 0.140, 0.072 - k * 0.072 - s * 0.283)),
                     dot(c, vec3(0.213 - k * 0.213 - s * 0.787, 0.715 - k * 0.715 + s * 0.715, 0.072 + k * 0.928 + s * 0.072))), 0.0, 1.0); }
    if (uInvert == 1) c = 1.0 - c;
  } else if (uKind == 1) {
    c = clamp(c, 0.0, 1.0); vec3 q = (c * 1023.0 + 0.5) / 1024.0;
    c = vec3(texture(uLut, vec2(q.r, 0.5)).r, texture(uLut, vec2(q.g, 0.5)).g, texture(uLut, vec2(q.b, 0.5)).b);
  } else {
    vec3 x = toHsl(clamp(c, 0.0, 1.0)); vec3 a = uHS[0];
    // the six colours of the wheel, each reaching 30° to either side and fading over another 30°; greys belong to none
    for (int i = 0; i < 6; i++) { float dist = abs(fract(x.x - float(i) / 6.0 + 0.5) - 0.5) * 360.0; float w = clamp((60.0 - dist) / 30.0, 0.0, 1.0) * smoothstep(0.02, 0.12, x.y); a += uHS[i + 1] * w; }
    x.x = fract(x.x + a.x / 360.0);
    x.y = clamp(a.y < 0.0 ? x.y * (1.0 + a.y) : x.y + (1.0 - x.y) * a.y * x.y / max(x.y, 0.25), 0.0, 1.0);
    c = toRgb(x);
    c = a.z < 0.0 ? c * (1.0 + a.z) : c + (1.0 - c) * a.z;
  }
  o = vec4(c * d.a, d.a);
}`,
    mix: HEAD + MASK + `uniform sampler2D uA, uB; uniform float uOpacity;
void main(){ o = mix(texture(uA, v), texture(uB, v), uOpacity * maskAt()); }`,
    blur: HEAD + `uniform sampler2D uSrc; uniform vec2 uStep; uniform float uSigma;
void main(){ vec4 s = texture(uSrc, v); float n = 1.0;
  for (int i = 1; i <= 32; i++) { float x = float(i); if (x > uSigma * 3.0) break; float w = exp(-0.5 * x * x / (uSigma * uSigma)); s += (texture(uSrc, v + uStep * x) + texture(uSrc, v - uStep * x)) * w; n += 2.0 * w; }
  o = s / n; }`,
    copy: HEAD + `uniform sampler2D uSrc; uniform float uAlpha; uniform int uFlip, uDither;
float hash(vec2 p){ return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
void main(){ vec2 p = uFlip == 1 ? vec2(v.x, 1.0 - v.y) : v; vec4 c = texture(uSrc, p) * uAlpha;
  if (uDither == 1) c += (hash(gl_FragCoord.xy) - 0.5) * (0.998 / 255.0);
  o = c; }`
  };

  function init() {
    if (gl && !lost) return true;
    if (state === false) return false;
    try {
      canvas = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(16, 16) : document.createElement('canvas');
      gl = canvas.getContext('webgl2', { alpha: true, premultipliedAlpha: true, antialias: false, depth: false, stencil: false, preserveDrawingBuffer: true });
      if (!gl || !(gl.getExtension('EXT_color_buffer_float') || gl.getExtension('EXT_color_buffer_half_float'))) { state = false; gl = null; return false; }
      norm16 = gl.getExtension('EXT_texture_norm16');
      canvas.addEventListener && canvas.addEventListener('webglcontextlost', (e) => { e.preventDefault(); lost = true; });
      lost = false; pool.length = 0; texs.clear(); luts.clear(); sheetTex = [null, null]; white = null; result = null;
      const sh = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s)); return s; };
      const vs = sh(gl.VERTEX_SHADER, VS);
      P = {};
      for (const name of Object.keys(FS)) {
        const p = gl.createProgram(); gl.attachShader(p, vs); gl.attachShader(p, sh(gl.FRAGMENT_SHADER, FS[name])); gl.bindAttribLocation(p, 0, 'a'); gl.linkProgram(p);
        if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(name + ': ' + gl.getProgramInfoLog(p));
        const u = {}, n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
        for (let i = 0; i < n; i++) { const info = gl.getActiveUniform(p, i), nm = info.name.replace(/\[0\]$/, ''); u[nm] = gl.getUniformLocation(p, info.name); }
        P[name] = { p, u };
      }
      const vb = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, vb); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
      gl.disable(gl.BLEND); gl.disable(gl.DEPTH_TEST);
      state = true;
      return true;
    } catch (e) { console.warn('layers: the graphics card cannot put layers together here; the 2D canvas does it', e); state = false; gl = null; return false; }
  }
  const available = () => init();

  /** Textures are made and filled on a unit of their own: a pass that has already bound its pictures must not lose one to it. */
  const aside = () => gl.activeTexture(gl.TEXTURE0 + 15);
  function acquire(w, h) {
    for (let i = 0; i < pool.length; i++) if (pool[i].w === w && pool[i].h === h) return pool.splice(i, 1)[0];
    aside();
    const tex = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA16F, w, h);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const fb = gl.createFramebuffer(); gl.bindFramebuffer(gl.FRAMEBUFFER, fb); gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw new Error('layers: a 16-bit picture cannot be drawn into on this graphics card');
    return { tex, fb, w, h };
  }
  const release = (b) => { if (b) pool.push(b); };
  function trim() {
    // buffers of sizes no longer in use, and pictures of bitmaps that were not drawn for a while, are given back
    while (pool.length > 10) { const b = pool.shift(); gl.deleteTexture(b.tex); gl.deleteFramebuffer(b.fb); }
    if (frame % 120 === 0) for (const [k, t] of texs) if (frame - t.frame > 240) { gl.deleteTexture(t.tex); texs.delete(k); }
  }
  function clear(b, c) { gl.bindFramebuffer(gl.FRAMEBUFFER, b.fb); gl.viewport(0, 0, b.w, b.h); gl.clearColor(c ? c[0] : 0, c ? c[1] : 0, c ? c[2] : 0, c ? c[3] : 0); gl.clear(gl.COLOR_BUFFER_BIT); }
  let unit = 0;
  function use(name, w, h) { const pr = P[name]; gl.useProgram(pr.p); unit = 0; if (pr.u.uSize) gl.uniform2f(pr.u.uSize, w, h); return pr.u; }
  function bind(loc, tex) { gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D, tex); gl.uniform1i(loc, unit); unit++; }
  function drawTo(b) { gl.bindFramebuffer(gl.FRAMEBUFFER, b ? b.fb : null); gl.viewport(0, 0, b ? b.w : canvas.width, b ? b.h : canvas.height); gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4); }

  /** A bitmap (a canvas) as a texture, kept until the bitmap changes (its _v counts the changes). */
  function texOf(c, R) {
    const max = gl.getParameter(gl.MAX_TEXTURE_SIZE);
    let t = texs.get(c);
    const ver = c._v | 0;
    if (t && t.v === ver && t.w === c.width && t.h === c.height) { t.frame = frame; return t.tex; }
    if (!t) { t = { tex: gl.createTexture() }; texs.set(c, t); }
    let src = c;
    if (c.width > max || c.height > max) { const f = Math.min(max / c.width, max / c.height); src = new OffscreenCanvas(Math.max(1, Math.floor(c.width * f)), Math.max(1, Math.floor(c.height * f))); const x = src.getContext('2d'); x.imageSmoothingQuality = 'high'; x.drawImage(c, 0, 0, src.width, src.height); }
    aside(); gl.bindTexture(gl.TEXTURE_2D, t.tex);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true); gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, R && R.nearest ? gl.NEAREST : gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    t.v = ver; t.w = c.width; t.h = c.height; t.frame = frame;
    return t.tex;
  }
  /** A photo in 16 bits ({ data16: RGB, width, height }) as a texture, kept as long as the same data is asked for. */
  function tex16(s) {
    let t = texs.get(s.data16);
    if (t) { t.frame = frame; return t.tex; }
    t = { tex: gl.createTexture(), frame }; texs.set(s.data16, t);
    aside(); gl.bindTexture(gl.TEXTURE_2D, t.tex);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false); gl.pixelStorei(gl.UNPACK_ALIGNMENT, 2);
    gl.texImage2D(gl.TEXTURE_2D, 0, norm16.RGB16_EXT, s.width, s.height, 0, gl.RGB, gl.UNSIGNED_SHORT, s.data16);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return t.tex;
  }
  /** A sheet of the 2D canvas (it is drawn on again for the next layer), taken as it is now. */
  function sheetOf(i, c) {
    if (!sheetTex[i]) sheetTex[i] = gl.createTexture();
    aside(); gl.bindTexture(gl.TEXTURE_2D, sheetTex[i]);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, c);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return sheetTex[i];
  }
  function lutTex(l) {
    const key = l.kind + JSON.stringify(l.kind === 'levels' ? l.levels || null : l.curves || null);
    let t = luts.get(key);
    if (!t) {
      if (luts.size > 24) { for (const x of luts.values()) gl.deleteTexture(x); luts.clear(); }
      aside(); t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, t);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, LUT_N, 1, 0, gl.RGBA, gl.FLOAT, tableOf(l));
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      luts.set(key, t);
    }
    return t;
  }
  function whiteTex() {
    if (!white) { aside(); white = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, white); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([255, 255, 255, 255])); }
    return white;
  }
  /** The mask of a folder or an adjustment (it covers the whole composition) for a pass that knows where its pixels lie. */
  function docMask(u, R, mask) {
    gl.uniform1i(u.uHasMask, mask ? 1 : 0);
    bind(u.uMask, mask ? texOf(mask) : whiteTex());
    if (mask) gl.uniform4f(u.uMRect, R.X, R.Y, 1 / (R.doc.w * R.k), 1 / (R.doc.h * R.k));
  }

  /* ---------------- passes: each takes buffers and gives a new one ---------------- */
  function blendBuf(dst, top, mode, opacity, mask, keep, R) {
    const out = acquire(R.W, R.H), u = use('blend', R.W, R.H);
    bind(u.uDst, dst.tex); bind(u.uTop, top.tex); docMask(u, R, mask);
    gl.uniform1i(u.uMode, Math.max(0, MODES.indexOf(mode || 'source-over'))); gl.uniform1i(u.uKeep, keep ? 1 : 0); gl.uniform1f(u.uOpacity, opacity);
    drawTo(out); release(dst);
    return out;
  }
  function mixBuf(a, b, opacity, mask, R) {
    const out = acquire(R.W, R.H), u = use('mix', R.W, R.H);
    bind(u.uA, a.tex); bind(u.uB, b.tex); docMask(u, R, mask); gl.uniform1f(u.uOpacity, opacity);
    drawTo(out); release(a); release(b);
    return out;
  }
  function copyBuf(src, w, h, alpha) {
    const out = acquire(w, h), u = use('copy', w, h);
    bind(u.uSrc, src.tex || src); gl.uniform1f(u.uAlpha, alpha == null ? 1 : alpha); gl.uniform1i(u.uFlip, 0); gl.uniform1i(u.uDither, 0);
    drawTo(out);
    return out;
  }
  /** A soft copy (Gaussian, sigma in output pixels): large ones are made on a smaller picture and brought back up. */
  function blurBuf(src, sigma) {
    let cur = src, own = false, s = 1;
    while (sigma / s > 10 && cur.w > 8 && cur.h > 8) { const n = copyBuf(cur, Math.max(1, Math.round(cur.w / 2)), Math.max(1, Math.round(cur.h / 2))); if (own) release(cur); cur = n; own = true; s *= 2; }
    for (const dir of [0, 1]) {
      const out = acquire(cur.w, cur.h), u = use('blur', cur.w, cur.h);
      bind(u.uSrc, cur.tex); gl.uniform2f(u.uStep, dir ? 0 : 1 / cur.w, dir ? 1 / cur.h : 0); gl.uniform1f(u.uSigma, Math.max(0.1, sigma / s));
      drawTo(out); if (own) release(cur); cur = out; own = true;
    }
    if (s > 1) { const n = copyBuf(cur, src.w, src.h); release(cur); cur = n; }
    return cur;
  }
  function adjustBuf(acc, l, opacity, mask, R) {
    let out = acquire(R.W, R.H);
    const u = use('adjust', R.W, R.H), kind = l.kind === 'curves' || l.kind === 'levels' ? 1 : l.kind === 'huesat' ? 2 : 0;
    bind(u.uDst, acc.tex); bind(u.uLut, kind === 1 ? lutTex(l) : whiteTex());
    gl.uniform1i(u.uKind, kind);
    gl.uniform1f(u.uBright, 1 + (l.brightness || 0) / 100); gl.uniform1f(u.uContrast, 1 + (l.contrast || 0) / 100); gl.uniform1f(u.uSat, Math.max(0, 1 + (l.saturation || 0) / 100));
    gl.uniform1f(u.uHue, (l.hue || 0) * Math.PI / 180); gl.uniform1i(u.uInvert, l.invert ? 1 : 0);
    if (kind === 2) { const hs = l.hs || {}, a = new Float32Array(21); ['all', 'red', 'yellow', 'green', 'cyan', 'blue', 'magenta'].forEach((n, i) => { const v = hs[n] || {}; a[i * 3] = v.h || 0; a[i * 3 + 1] = (v.s || 0) / 100; a[i * 3 + 2] = (v.l || 0) / 100; }); gl.uniform3fv(u.uHS, a); }
    drawTo(out);
    if (kind === 0 && l.blur > 0) { const b = blurBuf(out, l.blur * R.k); release(out); out = b; }
    return mixBuf(acc, out, opacity, mask, R);
  }
  /** A layer's own content as a buffer: { front, behind } (behind: its shadow, glow and outline, or null). */
  function layerBufs(l, R) {
    const o = R.o, src = o.srcOf(l), mask = o.maskOf(l), fill = clamp01((l.fill == null ? 100 : l.fill) / 100);
    if (l.type === 'text' || hasFx(l) || (l.type === 'photo' && !src)) {
      const s = o.sheets(l, R.W, R.H, R.k, R.X, R.Y, src && src.canvas ? src.canvas : src && src.data16 ? null : src, mask);
      const front = copyBuf(sheetOf(0, s.front), R.W, R.H, fill), behind = s.behind ? copyBuf(sheetOf(1, s.behind), R.W, R.H, 1) : null;
      return { front, behind };
    }
    const front = acquire(R.W, R.H);
    if ((l.type === 'paint' || l.type === 'photo') && !src) { clear(front); return { front, behind: null }; }
    const u = use('layer', R.W, R.H), sx = (l.scale || 1) * (l.stretch || 1), sy = l.scale || 1;
    // the output pixel carried back into the layer's box: the layer's placing, undone
    const inv = new DOMMatrix().translate(l.w / 2, l.h / 2).scale((l.flipH ? -1 : 1) / sx, (l.flipV ? -1 : 1) / sy).rotate(-(l.rot || 0)).translate(-l.x, -l.y).scale(1 / R.k).translate(R.X, R.Y);
    gl.uniformMatrix3fv(u.uInv, false, [inv.a, inv.b, 0, inv.c, inv.d, 0, inv.e, inv.f, 1]);
    gl.uniform2f(u.uLSize, l.w, l.h); gl.uniform2f(u.uPix, sx * R.k, sy * R.k); gl.uniform1f(u.uAlpha, fill);
    let kind = 0, tex = whiteTex();
    if (l.type === 'fill') {
      const g = l.grad;
      if (g && g.stops && g.stops.length > 1) {
        kind = 2;
        const st = g.stops.slice(0, 8).sort((a, b) => a.at - b.at), cols = new Float32Array(32), ats = new Float32Array(8);
        st.forEach((s, i) => { const c = rgb(s.color); cols.set([c[0], c[1], c[2], s.alpha == null ? 1 : s.alpha], i * 4); ats[i] = s.at; });
        gl.uniform4fv(u.uStops, cols); gl.uniform1fv(u.uAt, ats); gl.uniform1i(u.uGradN, st.length); gl.uniform1i(u.uGradType, g.type === 'radial' ? 1 : 0);
        gl.uniform4f(u.uGrad, g.a[0], g.a[1], g.b[0], g.b[1]);
      } else { kind = 1; const c = rgb(l.color || '#808080'); gl.uniform4f(u.uColor, c[0], c[1], c[2], 1); }
    } else if (src.data16 && norm16) { kind = 3; tex = tex16(src); }
    else tex = texOf(src.canvas || src);
    gl.uniform1i(u.uKind, kind); bind(u.uSrc, tex);
    gl.uniform1i(u.uHasLMask, mask ? 1 : 0); bind(u.uLMask, mask ? texOf(mask) : whiteTex());
    drawTo(front);
    return { front, behind: null };
  }
  const opacityOf = (l) => clamp01((l.opacity == null ? 100 : l.opacity) / 100);
  /** What is clipped to a layer is laid onto it, staying inside what the layer itself shows. */
  function withClips(buf, n, R, inh) {
    for (const c of n.clips) {
      const l = c.l, op = opacityOf(l);
      if (l.visible === false || !op || !(inh || !R.only || R.only(l))) continue;
      if (l.type === 'adjust') { buf = adjustBuf(buf, l, op, R.o.maskOf(l), R); continue; }
      if (l.type === 'group') { let g = acquire(R.W, R.H); clear(g); g = drawList(c.kids, g, R, true); buf = blendBuf(buf, g, l.blend === 'pass' ? 'source-over' : l.blend, op, R.o.maskOf(l), true, R); release(g); continue; }
      const b = layerBufs(l, R); if (b.behind) release(b.behind);
      buf = blendBuf(buf, b.front, l.blend, op, null, true, R); release(b.front);
    }
    return buf;
  }
  function drawList(nodes, acc, R, inh) {
    for (const n of nodes) {
      const l = n.l, op = opacityOf(l);
      if (l.visible === false || !op) continue;
      const mine = inh || !R.only || R.only(l);
      if (!mine) {
        // not asked for itself: what is inside it or clipped to it may be — those are then drawn as they are, on their own
        if (l.type === 'group') acc = drawList(n.kids, acc, R, false);
        for (const c of n.clips) if (R.only(c.l) || c.l.type === 'group') acc = drawList([{ l: c.l, kids: c.kids, clips: [] }], acc, R, false);
        continue;
      }
      if (l.type === 'group') {
        const mask = mine ? R.o.maskOf(l) : null, o = mine ? op : 1;
        if ((l.blend || 'pass') === 'pass' && !n.clips.length) {
          // pass through: the layers inside mix with what lies below the folder, as if the folder were not there
          if (o === 1 && !mask) { acc = drawList(n.kids, acc, R, mine); continue; }
          const before = copyBuf(acc, R.W, R.H);
          acc = drawList(n.kids, acc, R, mine);
          acc = mixBuf(before, acc, o, mask, R);
          continue;
        }
        let g = acquire(R.W, R.H); clear(g);
        g = drawList(n.kids, g, R, mine);
        g = withClips(g, n, R, mine);
        acc = blendBuf(acc, g, l.blend === 'pass' ? 'source-over' : l.blend, o, mask, false, R); release(g);
        continue;
      }
      if (l.type === 'adjust') { acc = adjustBuf(acc, l, op, R.o.maskOf(l), R); continue; }
      const b = layerBufs(l, R);
      b.front = withClips(b.front, n, R, inh);
      if (b.behind) { acc = blendBuf(acc, b.behind, l.blend, op, null, false, R); release(b.behind); }
      acc = blendBuf(acc, b.front, l.blend, op, null, false, R); release(b.front);
    }
    return acc;
  }

  /**
   * Put a composition together. o: { k (output pixels per composition pixel), x, y, w, h (the part wanted, in output
   * pixels; all of it when left out), srcOf(layer) → canvas, { data16, width, height } or null, maskOf(layer) → canvas
   * or null, sheets(layer, W, H, k, x, y, src, mask) → { front, behind } drawn by the 2D canvas, only (layer → bool),
   * ground (false: no background colour) }. False when the graphics card cannot do it. The picture stays here until
   * the next call; toCanvas / read16 fetch it.
   */
  function render(doc, o) {
    if (!init()) return false;
    try {
      frame++;
      const W = o.w || Math.max(1, Math.round(doc.w * o.k)), H = o.h || Math.max(1, Math.round(doc.h * o.k));
      const R = { doc, o, k: o.k, W, H, X: o.x || 0, Y: o.y || 0, only: o.only || null };
      let acc = acquire(W, H);
      const bg = doc.bg && doc.bg !== 'transparent' && !o.only && o.ground !== false ? rgb(doc.bg) : null;
      clear(acc, bg ? [bg[0], bg[1], bg[2], 1] : null);
      acc = drawList(tree(doc.layers), acc, R, false);
      if (result) release(result);
      result = acc;
      trim();
      if (gl.isContextLost()) { lost = true; return false; }
      return true;
    } catch (e) { console.warn('layers: the graphics card gave up; the 2D canvas takes over', e); state = false; return false; }
  }
  /** The picture of the last render, drawn into a 2D canvas at (dx, dy) — in 8 bits, the last bit dithered. */
  function toCanvas(out, dx, dy, replace, sx, sy, sw, sh) {
    if (!result) return false;
    if (canvas.width !== result.w || canvas.height !== result.h) { canvas.width = result.w; canvas.height = result.h; }
    const u = use('copy', result.w, result.h);
    bind(u.uSrc, result.tex); gl.uniform1f(u.uAlpha, 1); gl.uniform1i(u.uFlip, 1); gl.uniform1i(u.uDither, 1);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.viewport(0, 0, result.w, result.h); gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    const x = out.getContext('2d');
    x.save(); x.setTransform(1, 0, 0, 1, 0, 0); x.globalAlpha = 1; x.filter = 'none';
    if (sw) { x.clearRect(dx, dy, sw, sh); x.drawImage(canvas, sx, sy, sw, sh, dx, dy, sw, sh); x.restore(); return true; }      // a part of it (a piece of a large picture, without its overlap)
    x.globalCompositeOperation = replace === false ? 'source-over' : 'copy';
    if (replace !== false && (dx || dy || out.width !== result.w || out.height !== result.h)) { x.globalCompositeOperation = 'source-over'; x.clearRect(dx || 0, dy || 0, result.w, result.h); }
    x.drawImage(canvas, dx || 0, dy || 0);
    x.restore();
    return true;
  }
  /** The picture of the last render in 16 bits: { width, height, data: Uint16Array RGBA, not premultiplied }. */
  function read16() {
    if (!result) return null;
    const w = result.w, h = result.h, f = new Float32Array(w * h * 4), out = new Uint16Array(w * h * 4);
    gl.bindFramebuffer(gl.FRAMEBUFFER, result.fb); gl.readPixels(0, 0, w, h, gl.RGBA, gl.FLOAT, f);
    for (let i = 0; i < f.length; i += 4) {
      const a = f[i + 3];
      if (a <= 0) continue;
      out[i] = Math.round(clamp01(f[i] / a) * 65535); out[i + 1] = Math.round(clamp01(f[i + 1] / a) * 65535); out[i + 2] = Math.round(clamp01(f[i + 2] / a) * 65535); out[i + 3] = Math.round(clamp01(a) * 65535);
    }
    return { width: w, height: h, data: out };
  }
  /** Give the memory on the graphics card back (after an export). */
  function drop() {
    if (!gl) return;
    for (const b of pool) { gl.deleteTexture(b.tex); gl.deleteFramebuffer(b.fb); } pool.length = 0;
    if (result) { gl.deleteTexture(result.tex); gl.deleteFramebuffer(result.fb); result = null; }
    for (const t of texs.values()) gl.deleteTexture(t.tex); texs.clear();
  }

  global.PJ.LayerGL = { available, render, toCanvas, read16, drop, tree, curve, levelsTable, tableOf, mapValue, MODES, hasFx, LEVEL0, maxSize: () => (init() ? gl.getParameter(gl.MAX_TEXTURE_SIZE) : 0) };
})(window);
