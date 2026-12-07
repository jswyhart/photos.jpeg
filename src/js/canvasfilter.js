/**
 * photos.jpeg — canvas filters where the web view has none.
 * Chromium (Windows, Android) has CanvasRenderingContext2D.filter; WebKit (the Mac app) does not: there
 * `ctx.filter = 'blur(4px)'` is accepted and does nothing, so soft brush edges, feathering, growing and
 * shrinking a selection, adjustment layers and depth blur all came out unfiltered. This adds the property
 * for the filters the editor uses — blur, brightness, contrast, saturate, hue-rotate, invert, grayscale,
 * sepia and opacity — and changes nothing where the property already exists.
 *
 * How: a drawing call made while a filter is set is carried out on the emptied canvas, what it drew is
 * filtered, the canvas is put back and the filtered drawing laid on it with the context's own opacity,
 * blend mode and shadow. (A clipping region is not taken into account: the editor does not filter under one.)
 */
(function (global) {
  'use strict';
  const targets = [global.CanvasRenderingContext2D, global.OffscreenCanvasRenderingContext2D].filter(Boolean).map(c => c.prototype);
  if (!targets.length || targets.every(p => 'filter' in p)) return;

  const state = new WeakMap();      // context -> { filter, stack }
  const st = (ctx) => { let s = state.get(ctx); if (!s) { s = { filter: 'none', stack: [] }; state.set(ctx, s); } return s; };
  const sheets = [];
  function sheet(i, w, h) {
    let c = sheets[i];
    if (!c) c = sheets[i] = typeof document !== 'undefined' ? document.createElement('canvas') : new OffscreenCanvas(1, 1);
    if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
    return c;
  }

  /** "blur(2px) contrast(120%)" -> [['blur', 2], ['contrast', 1.2]]; null when there is nothing to do. */
  function parse(text) {
    if (!text || text === 'none') return null;
    const out = [], re = /([a-z-]+)\(\s*([^)]*)\)/g;
    let m;
    while ((m = re.exec(text))) {
      const v = parseFloat(m[2]), unit = m[2].trim().replace(/^[-+0-9.e]+/i, '');
      if (!isFinite(v)) continue;
      if (m[1] === 'blur') { if (v > 0) out.push(['blur', v]); }
      else if (m[1] === 'hue-rotate') { const deg = unit === 'rad' ? v * 180 / Math.PI : unit === 'turn' ? v * 360 : v; if (deg % 360) out.push(['hue-rotate', deg]); }
      else {
        const k = unit === '%' ? v / 100 : v, none = m[1] === 'invert' || m[1] === 'grayscale' || m[1] === 'sepia' ? 0 : 1;
        if (k !== none) out.push([m[1], k]);
      }
    }
    return out.length ? out : null;
  }

  /** Three box blurs are as good as a Gaussian of that standard deviation: their half-widths. */
  function boxes(sigma) {
    const ideal = Math.sqrt(12 * sigma * sigma / 3 + 1);
    let lo = Math.floor(ideal); if (lo % 2 === 0) lo--;
    const m = Math.round((12 * sigma * sigma - 3 * lo * lo - 12 * lo - 9) / (-4 * lo - 4));
    return [0, 1, 2].map(i => ((i < m ? lo : lo + 2) - 1) / 2);
  }
  function boxPass(src, dst, w, h, r, horizontal) {
    if (r < 1) { dst.set(src); return; }
    const n = horizontal ? w : h, lines = horizontal ? h : w, step = horizontal ? 1 : w, inv = 1 / (2 * r + 1);
    for (let l = 0; l < lines; l++) {
      const base = horizontal ? l * w : l;
      let sum = 0;
      for (let i = 0; i <= r && i < n; i++) sum += src[base + i * step];
      for (let i = 0; i < n; i++) {
        dst[base + i * step] = sum * inv;
        const add = i + r + 1, drop = i - r;
        if (add < n) sum += src[base + add * step];
        if (drop >= 0) sum -= src[base + drop * step];
      }
    }
  }
  /** A blur under one pixel still softens an edge: a 1-2-1 pass weighted to that much. */
  function smallPass(src, dst, w, h, sigma, horizontal) {
    const k = Math.min(0.25, sigma * sigma / 2), c = 1 - 2 * k;      // the variance of [k, 1-2k, k] is 2k
    const n = horizontal ? w : h, lines = horizontal ? h : w, step = horizontal ? 1 : w;
    for (let l = 0; l < lines; l++) {
      const base = horizontal ? l * w : l;
      for (let i = 0; i < n; i++) {
        const q = base + i * step;
        dst[q] = src[q] * c + ((i > 0 ? src[q - step] : 0) + (i < n - 1 ? src[q + step] : 0)) * k;
      }
    }
  }
  function blur(d, w, h, sigma) {
    // only where something is, and as far around it as the blur reaches
    let x0 = w, y0 = h, x1 = -1, y1 = -1;
    for (let y = 0, i = 3; y < h; y++) for (let x = 0; x < w; x++, i += 4) if (d[i]) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    if (x1 < 0) return;
    const reach = Math.ceil(sigma * 3) + 1;
    x0 = Math.max(0, x0 - reach); y0 = Math.max(0, y0 - reach); x1 = Math.min(w - 1, x1 + reach); y1 = Math.min(h - 1, y1 + reach);
    const bw = x1 - x0 + 1, bh = y1 - y0 + 1, N = bw * bh, small = sigma < 1.2, rs = small ? null : boxes(sigma);
    const a = new Float32Array(N), b = new Float32Array(N), alpha = new Float32Array(N);
    for (let c = 3; c >= 0; c--) {      // alpha first: the colours are un-multiplied by the blurred alpha
      for (let y = 0; y < bh; y++) { let i = ((y + y0) * w + x0) * 4; for (let x = 0, q = y * bw; x < bw; x++, q++, i += 4) a[q] = c === 3 ? d[i + 3] : d[i + c] * d[i + 3] / 255; }
      if (small) { smallPass(a, b, bw, bh, sigma, true); smallPass(b, a, bw, bh, sigma, false); }
      else for (const r of rs) { boxPass(a, b, bw, bh, r, true); boxPass(b, a, bw, bh, r, false); }
      if (c === 3) alpha.set(a);
      else for (let y = 0; y < bh; y++) { let i = ((y + y0) * w + x0) * 4; for (let x = 0, q = y * bw; x < bw; x++, q++, i += 4) { const al = alpha[q]; d[i + c] = al > 0.001 ? Math.min(255, a[q] * 255 / al + 0.5) : 0; } }
    }
    for (let y = 0; y < bh; y++) { let i = ((y + y0) * w + x0) * 4 + 3; for (let x = 0, q = y * bw; x < bw; x++, q++, i += 4) d[i] = Math.min(255, alpha[q] + 0.5); }
  }
  const clamp = (v) => v < 0 ? 0 : v > 255 ? 255 : v;
  function matrix(d, m) {
    for (let i = 0; i < d.length; i += 4) {
      if (!d[i + 3]) continue;
      const r = d[i], g = d[i + 1], b = d[i + 2];
      d[i] = clamp(m[0] * r + m[1] * g + m[2] * b); d[i + 1] = clamp(m[3] * r + m[4] * g + m[5] * b); d[i + 2] = clamp(m[6] * r + m[7] * g + m[8] * b);
    }
  }
  function curve(d, fn) {
    const t = new Uint8ClampedArray(256); for (let i = 0; i < 256; i++) t[i] = fn(i / 255) * 255;
    for (let i = 0; i < d.length; i += 4) { if (!d[i + 3]) continue; d[i] = t[d[i]]; d[i + 1] = t[d[i + 1]]; d[i + 2] = t[d[i + 2]]; }
  }
  /** The filters of the CSS specification, in its numbers. */
  function apply(img, list) {
    const d = img.data, w = img.width, h = img.height;
    for (const [name, v] of list) {
      if (name === 'blur') blur(d, w, h, v);
      else if (name === 'brightness') curve(d, c => c * v);
      else if (name === 'contrast') curve(d, c => (c - 0.5) * v + 0.5);
      else if (name === 'invert') curve(d, c => c + (1 - 2 * c) * Math.min(1, v));
      else if (name === 'opacity') { for (let i = 3; i < d.length; i += 4) d[i] = d[i] * Math.max(0, Math.min(1, v)); }
      else if (name === 'saturate') matrix(d, [0.213 + 0.787 * v, 0.715 - 0.715 * v, 0.072 - 0.072 * v, 0.213 - 0.213 * v, 0.715 + 0.285 * v, 0.072 - 0.072 * v, 0.213 - 0.213 * v, 0.715 - 0.715 * v, 0.072 + 0.928 * v]);
      else if (name === 'grayscale') { const s = 1 - Math.min(1, v); matrix(d, [0.2126 + 0.7874 * s, 0.7152 - 0.7152 * s, 0.0722 - 0.0722 * s, 0.2126 - 0.2126 * s, 0.7152 + 0.2848 * s, 0.0722 - 0.0722 * s, 0.2126 - 0.2126 * s, 0.7152 - 0.7152 * s, 0.0722 + 0.9278 * s]); }
      else if (name === 'sepia') { const s = 1 - Math.min(1, v); matrix(d, [0.393 + 0.607 * s, 0.769 - 0.769 * s, 0.189 - 0.189 * s, 0.349 - 0.349 * s, 0.686 + 0.314 * s, 0.168 - 0.168 * s, 0.272 - 0.272 * s, 0.534 - 0.534 * s, 0.131 + 0.869 * s]); }
      else if (name === 'hue-rotate') {
        const a = v * Math.PI / 180, c = Math.cos(a), s = Math.sin(a);
        matrix(d, [0.213 + c * 0.787 - s * 0.213, 0.715 - c * 0.715 - s * 0.715, 0.072 - c * 0.072 + s * 0.928,
          0.213 - c * 0.213 + s * 0.143, 0.715 + c * 0.285 + s * 0.140, 0.072 - c * 0.072 - s * 0.283,
          0.213 - c * 0.213 - s * 0.787, 0.715 - c * 0.715 + s * 0.715, 0.072 + c * 0.928 + s * 0.072]);
      }
    }
  }

  const DRAWS = ['drawImage', 'fill', 'stroke', 'fillRect', 'strokeRect', 'fillText', 'strokeText'];
  let busy = false;      // the calls made while filtering are the real ones
  for (const proto of targets) {
    if ('filter' in proto) continue;
    const real = {};
    for (const name of DRAWS.concat('save', 'restore')) real[name] = proto[name];
    const filtered = (ctx, list, draw) => {
      const cv = ctx.canvas, w = cv.width, h = cv.height;
      if (!w || !h) return;
      busy = true;
      try {
        const keep = sheet(0, w, h), kx = keep.getContext('2d');
        kx.globalCompositeOperation = 'copy'; kx.drawImage(cv, 0, 0);
        // the drawing on its own…
        real.save.call(ctx);
        real.save.call(ctx); ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, w, h); real.restore.call(ctx);
        ctx.globalAlpha = 1; ctx.globalCompositeOperation = 'source-over'; ctx.shadowColor = 'transparent';
        draw();
        real.restore.call(ctx);
        // …filtered…
        const made = sheet(1, w, h), mx = made.getContext('2d', { willReadFrequently: true });
        mx.globalCompositeOperation = 'copy'; mx.drawImage(cv, 0, 0);
        const img = mx.getImageData(0, 0, w, h);
        apply(img, list);
        mx.putImageData(img, 0, 0);
        // …and laid on the canvas as it was
        real.save.call(ctx);
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        real.save.call(ctx); ctx.globalAlpha = 1; ctx.globalCompositeOperation = 'copy'; ctx.shadowColor = 'transparent'; real.drawImage.call(ctx, keep, 0, 0); real.restore.call(ctx);
        real.drawImage.call(ctx, made, 0, 0);
        real.restore.call(ctx);
      } finally { busy = false; }
    };
    for (const name of DRAWS) {
      proto[name] = function (...args) {
        const list = busy ? null : parse(st(this).filter);
        if (!list) return real[name].apply(this, args);
        filtered(this, list, () => real[name].apply(this, args));
      };
    }
    proto.save = function () { const s = st(this); s.stack.push(s.filter); return real.save.call(this); };
    proto.restore = function () { const s = st(this); if (s.stack.length) s.filter = s.stack.pop(); return real.restore.call(this); };
    Object.defineProperty(proto, 'filter', {
      configurable: true, enumerable: true,
      get() { return st(this).filter; },
      set(v) { if (typeof v === 'string' && (v === 'none' || /^\s*([a-z-]+\([^)]*\)\s*)+$/.test(v))) st(this).filter = v.trim(); }
    });
  }
  global.PJ = global.PJ || {};
  global.PJ.canvasFilterPolyfill = true;
})(typeof self !== 'undefined' ? self : this);
