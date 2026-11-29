/* =====================================================================
 * photos.jpeg — Layers: pictures put together from several layers, with
 * the working ways layer editors share: a tool palette beside the picture,
 * an options bar above it, menus, selections, and panels for colour,
 * history and layers.
 *
 * A composition has a size and a stack of layers, bottom to top:
 *   photo   a photo of the catalog, drawn as Develop makes it (its edits stay live)
 *   paint   pixels of its own: painted with the brush, filled, or made by merging layers
 *   fill    one colour
 *   text    a line or more of text
 *   adjust  brightness, contrast, saturation, hue, blur, invert for everything below it
 * Every layer has an opacity, a fill, a blend mode, a place (moved, scaled, turned,
 * mirrored), may be locked, and may have a mask and a style (shadow, glow, outline,
 * colour overlay). A selection — rectangle, ellipse, lasso, magic wand, or the subject
 * found by the mask model — says where painting, filling and deleting act.
 * Compositions live in the catalog; masks and painted pixels in the thumbnail store.
 *
 * The picture is put together by the browser's own 2D canvas, which draws on the
 * graphics card: the preview at up to 2048 pixels, the export at full size from
 * the photos' full-size renders.
 * ===================================================================== */
(function (global) {
  'use strict';
  const UI = PJ.UI, Cat = PJ.Catalog, E = PJ.Engine, API = PJ.API, P = PJ.Pipeline, Dec = PJ.Decode;
  const { h, icon } = UI;

  const BLENDS = [['source-over', 'Normal'], ['multiply', 'Multiply'], ['screen', 'Screen'], ['overlay', 'Overlay'], ['soft-light', 'Soft light'], ['hard-light', 'Hard light'],
    ['darken', 'Darken'], ['lighten', 'Lighten'], ['color-dodge', 'Colour dodge'], ['color-burn', 'Colour burn'], ['difference', 'Difference'], ['exclusion', 'Exclusion'],
    ['hue', 'Hue'], ['saturation', 'Saturation'], ['color', 'Colour'], ['luminosity', 'Luminosity']];
  const PREVIEW = 2048, MASK_EDGE = 2048, PAINT_EDGE = 4096, MAX_EDGE = 16384, MAX_PIXELS = 200e6, UNDO_PIXELS = 160e6;
  const ICONS = { photo: 'image', paint: 'paintbrush', fill: 'fill-drip', text: 'font', adjust: 'sliders' };
  const SWATCHES = ['#000000', '#ffffff', '#7f7f7f', '#c3c3c3', '#e5534b', '#f08a3c', '#f2c94c', '#57ab5a', '#39c5cf', '#4f8ff7', '#986ee2', '#e275ad', '#6b3e26', '#f5d0a9', '#1f3a5f', '#2e5d34'];
  const comps = () => (Cat.state.comps || (Cat.state.comps = []));
  const bitKey = (kind, id) => (kind === 'pix' ? 'lp_' : 'lm_') + id;
  const lum = (hex) => { const n = parseInt(String(hex).slice(1), 16) || 0; return (0.299 * (n >> 16 & 255) + 0.587 * (n >> 8 & 255) + 0.114 * (n & 255)) / 255; };
  const rgb = (hex) => { const n = parseInt(String(hex).slice(1), 16) || 0; return [n >> 16 & 255, n >> 8 & 255, n & 255]; };
  const hex2 = (r, g, b) => '#' + [r, g, b].map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('');
  const rgba = (hex, a) => { const c = rgb(hex); return `rgba(${c[0]},${c[1]},${c[2]},${a})`; };

  /* ---------------- geometry ---------------- */
  function photoSize(p) { const g = P.buildGeometry(p.settings, p.width || 3000, p.height || 2000); return [g.outW, g.outH]; }
  let measure = null;
  function textFont(l) { return `${l.bold ? '700' : '400'} ${l.size}px ${l.font || 'system-ui, "Segoe UI", sans-serif'}`; }
  function textSize(l) {
    if (!measure) measure = Dec.makeCanvas(8, 8).getContext('2d');
    measure.font = textFont(l);
    const lines = String(l.text || ' ').split('\n');
    return [Math.max(4, Math.ceil(Math.max(...lines.map(s => measure.measureText(s || ' ').width)))), Math.ceil(lines.length * l.size * 1.25)];
  }
  /** Document point → the layer's own box (0…w, 0…h). */
  function toLayer(l, x, y) {
    const a = -(l.rot || 0) * Math.PI / 180, dx = x - l.x, dy = y - l.y, s = l.scale || 1;
    let u = (dx * Math.cos(a) - dy * Math.sin(a)) / s, v = (dx * Math.sin(a) + dy * Math.cos(a)) / s;
    if (l.flipH) u = -u; if (l.flipV) v = -v;
    return [u + l.w / 2, v + l.h / 2];
  }
  /** The layer's four corners in the document, clockwise from the top left. */
  function corners(l) {
    const a = (l.rot || 0) * Math.PI / 180, c = Math.cos(a), s = Math.sin(a), hw = l.w * l.scale / 2, hh = l.h * l.scale / 2;
    return [[-hw, -hh], [hw, -hh], [hw, hh], [-hw, hh]].map(([u, v]) => [l.x + u * c - v * s, l.y + u * s + v * c]);
  }
  /** Document coordinates → pixels of a bitmap that covers the layer's box (its mask, its painted pixels). */
  function docToBits(l, c) {
    const s = l.scale || 1;
    return new DOMMatrix().scale(c.width / l.w, c.height / l.h).translate(l.w / 2, l.h / 2).scale((l.flipH ? -1 : 1) / s, (l.flipV ? -1 : 1) / s).rotate(-(l.rot || 0)).translate(-l.x, -l.y);
  }
  const whole = (l) => l.type === 'adjust' || l.type === 'fill';

  /* ---------------- putting the picture together ---------------- */
  function place(ctx, l, k) {
    ctx.setTransform(k, 0, 0, k, 0, 0);
    ctx.translate(l.x, l.y);
    ctx.rotate((l.rot || 0) * Math.PI / 180);
    ctx.scale((l.scale || 1) * (l.flipH ? -1 : 1), (l.scale || 1) * (l.flipV ? -1 : 1));
    ctx.translate(-l.w / 2, -l.h / 2);
  }
  function drawContent(ctx, l, k, src) {
    place(ctx, l, k);
    if (l.type === 'photo') {
      if (src) { ctx.imageSmoothingQuality = 'high'; ctx.drawImage(src, 0, 0, l.w, l.h); }
      else { ctx.fillStyle = '#2a2d33'; ctx.fillRect(0, 0, l.w, l.h); ctx.strokeStyle = '#555'; ctx.lineWidth = Math.max(2, l.w / 300); ctx.strokeRect(0, 0, l.w, l.h); }
    } else if (l.type === 'paint') {
      if (src) { ctx.imageSmoothingQuality = 'high'; ctx.drawImage(src, 0, 0, l.w, l.h); }
    } else if (l.type === 'fill') {
      ctx.fillStyle = l.color || '#808080'; ctx.fillRect(0, 0, l.w, l.h);
    } else if (l.type === 'text') {
      ctx.font = textFont(l); ctx.fillStyle = l.color || '#ffffff'; ctx.textBaseline = 'top';
      ctx.textAlign = l.align === 'center' ? 'center' : l.align === 'right' ? 'right' : 'left';
      const x = l.align === 'center' ? l.w / 2 : l.align === 'right' ? l.w : 0;
      String(l.text || '').split('\n').forEach((s, i) => ctx.fillText(s, x, i * l.size * 1.25 + l.size * 0.1));
    }
  }
  const adjustFilter = (l, k) => `brightness(${100 + (l.brightness || 0)}%) contrast(${100 + (l.contrast || 0)}%) saturate(${100 + (l.saturation || 0)}%) hue-rotate(${l.hue || 0}deg)${l.invert ? ' invert(100%)' : ''}${l.blur ? ` blur(${(l.blur * k).toFixed(2)}px)` : ''}`;
  const hasFx = (l) => !!(l.fx && ((l.fx.shadow && l.fx.shadow.on) || (l.fx.glow && l.fx.glow.on) || (l.fx.stroke && l.fx.stroke.on) || (l.fx.overlay && l.fx.overlay.on)));
  const sheets = [];
  function sheet(i, W, H) {
    if (!sheets[i]) sheets[i] = Dec.makeCanvas(W, H);
    const c = sheets[i];
    if (c.width !== W || c.height !== H) { c.width = W; c.height = H; }
    const t = c.getContext('2d');
    t.setTransform(1, 0, 0, 1, 0, 0); t.globalAlpha = 1; t.globalCompositeOperation = 'source-over'; t.filter = 'none'; t.shadowColor = 'transparent'; t.shadowBlur = 0; t.shadowOffsetX = 0; t.shadowOffsetY = 0;
    t.clearRect(0, 0, W, H);
    return [c, t];
  }
  /**
   * A layer's style, drawn from the sheet that holds the layer (s): what lies behind it (shadow, glow, outline)
   * goes onto its own sheet, which is returned (or null); a colour overlay is laid onto the layer's sheet itself.
   */
  function styles(l, s, st, k, W, H) {
    const fx = l.fx, FAR = W + H + 4000;
    if (fx.overlay && fx.overlay.on) { st.setTransform(1, 0, 0, 1, 0, 0); st.globalCompositeOperation = 'source-atop'; st.globalAlpha = (fx.overlay.opacity == null ? 100 : fx.overlay.opacity) / 100; st.fillStyle = fx.overlay.color || '#ff0000'; st.fillRect(0, 0, W, H); st.globalAlpha = 1; st.globalCompositeOperation = 'source-over'; }
    if (!((fx.shadow && fx.shadow.on) || (fx.glow && fx.glow.on) || (fx.stroke && fx.stroke.on))) return null;
    const [b, bt] = sheet(2, W, H);
    // a shadow of the sheet alone: the sheet is drawn far off the picture and its shadow thrown back onto it
    const cast = (color, opacity, blur, dx, dy) => { bt.shadowColor = rgba(color, opacity); bt.shadowBlur = blur * k; bt.shadowOffsetX = dx * k + FAR; bt.shadowOffsetY = dy * k; bt.drawImage(s, -FAR, 0); bt.shadowColor = 'transparent'; bt.shadowBlur = 0; bt.shadowOffsetX = 0; bt.shadowOffsetY = 0; };
    if (fx.shadow && fx.shadow.on) { const a = (fx.shadow.angle == null ? 135 : fx.shadow.angle) * Math.PI / 180, d = fx.shadow.dist == null ? 12 : fx.shadow.dist; cast(fx.shadow.color || '#000000', (fx.shadow.opacity == null ? 60 : fx.shadow.opacity) / 100, fx.shadow.blur == null ? 12 : fx.shadow.blur, -Math.cos(a) * d, Math.sin(a) * d); }
    if (fx.glow && fx.glow.on) { const o = (fx.glow.opacity == null ? 75 : fx.glow.opacity) / 100; cast(fx.glow.color || '#ffffaa', o, fx.glow.size == null ? 16 : fx.glow.size, 0, 0); cast(fx.glow.color || '#ffffaa', o, (fx.glow.size == null ? 16 : fx.glow.size) / 2, 0, 0); }
    if (fx.stroke && fx.stroke.on) {
      // an outline: the sheet laid down all round at the outline's width, then given one colour
      const [o, ot] = sheet(3, W, H), r = Math.max(0.5, (fx.stroke.size == null ? 4 : fx.stroke.size) * k), n = Math.max(12, Math.ceil(r * 2));
      for (let i = 0; i < n; i++) { const a = i / n * Math.PI * 2; ot.drawImage(s, Math.cos(a) * r, Math.sin(a) * r); }
      ot.globalCompositeOperation = 'source-in'; ot.fillStyle = fx.stroke.color || '#ffffff'; ot.fillRect(0, 0, W, H); ot.globalCompositeOperation = 'source-over';
      bt.drawImage(o, 0, 0);
    }
    return b;
  }
  /**
   * Draw the composition into a canvas. k: output pixels per document pixel; srcOf(layer) → a photo layer's picture
   * or a paint layer's pixels (null while loading); maskOf(layer) → its mask canvas or null;
   * opts.only: a layer or a function (layer → bool) — draw just those, on a transparent ground.
   */
  function compose(out, doc, k, srcOf, maskOf, opts) {
    const W = out.width, H = out.height, ctx = out.getContext('2d');
    const only = opts && opts.only ? (typeof opts.only === 'function' ? opts.only : (l) => l === opts.only) : null;
    ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.globalAlpha = 1; ctx.globalCompositeOperation = 'source-over'; ctx.filter = 'none';
    ctx.clearRect(0, 0, W, H);
    if (doc.bg && doc.bg !== 'transparent' && !only) { ctx.fillStyle = doc.bg; ctx.fillRect(0, 0, W, H); }
    for (const l of doc.layers) {
      if (l.visible === false || (only && !only(l))) continue;
      const mask = maskOf(l), alpha = Math.max(0, Math.min(1, (l.opacity == null ? 100 : l.opacity) / 100)), fill = Math.max(0, Math.min(1, (l.fill == null ? 100 : l.fill) / 100));
      if (!alpha) continue;
      const fx = l.type !== 'adjust' && hasFx(l);
      if (l.type !== 'adjust' && !mask && !fx) {
        ctx.globalAlpha = alpha * fill; ctx.globalCompositeOperation = l.blend || 'source-over';
        drawContent(ctx, l, k, srcOf(l));
        ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.globalAlpha = 1; ctx.globalCompositeOperation = 'source-over';
        continue;
      }
      // a layer with a mask or a style, or an adjustment: made on a sheet of its own first
      const [s, t] = sheet(1, W, H);
      if (l.type === 'adjust') { t.filter = adjustFilter(l, k); t.drawImage(out, 0, 0); t.filter = 'none'; }
      else drawContent(t, l, k, srcOf(l));
      if (mask) { t.globalCompositeOperation = 'destination-in'; place(t, l, k); t.imageSmoothingQuality = 'high'; t.drawImage(mask, 0, 0, l.w, l.h); t.globalCompositeOperation = 'source-over'; }
      t.setTransform(1, 0, 0, 1, 0, 0);
      const behind = fx ? styles(l, s, t, k, W, H) : null;
      ctx.globalCompositeOperation = l.type === 'adjust' ? 'source-over' : (l.blend || 'source-over');
      if (behind) { ctx.globalAlpha = alpha; ctx.drawImage(behind, 0, 0); }
      ctx.globalAlpha = alpha * (l.type === 'adjust' ? 1 : fill);
      ctx.drawImage(s, 0, 0);
      ctx.globalAlpha = 1; ctx.globalCompositeOperation = 'source-over';
    }
    return out;
  }

  /** Flood fill: which pixels are reached from (x, y) — Uint8Array, 1 = reached. d: RGBA; tol: 0…255 per channel; all: every like pixel, connected or not. */
  function flood(d, W, H, x, y, tol, all) {
    const out = new Uint8Array(W * H), i0 = (y * W + x) * 4, r0 = d[i0], g0 = d[i0 + 1], b0 = d[i0 + 2], a0 = d[i0 + 3];
    const like = (p) => { const i = p * 4; return Math.abs(d[i] - r0) <= tol && Math.abs(d[i + 1] - g0) <= tol && Math.abs(d[i + 2] - b0) <= tol && Math.abs(d[i + 3] - a0) <= tol; };
    if (all) { for (let p = 0; p < W * H; p++) if (like(p)) out[p] = 1; return out; }
    const stack = [y * W + x];
    out[y * W + x] = 1;
    while (stack.length) {
      const p = stack.pop(), px = p % W;
      if (px > 0 && !out[p - 1] && like(p - 1)) { out[p - 1] = 1; stack.push(p - 1); }
      if (px < W - 1 && !out[p + 1] && like(p + 1)) { out[p + 1] = 1; stack.push(p + 1); }
      if (p >= W && !out[p - W] && like(p - W)) { out[p - W] = 1; stack.push(p - W); }
      if (p < W * (H - 1) && !out[p + W] && like(p + W)) { out[p + W] = 1; stack.push(p + W); }
    }
    return out;
  }

  /* ---------------- regions of like colour (magic wand, quick selection) ---------------- */
  /** Mean over a (2r+1)² window, edges repeated: Float32Array in, Float32Array out. */
  function boxBlur(src, W, H, r) {
    const tmp = new Float32Array(W * H), out = new Float32Array(W * H), n = 2 * r + 1;
    for (let y = 0; y < H; y++) {
      const row = y * W;
      let sum = 0;
      for (let k = -r; k <= r; k++) sum += src[row + Math.min(W - 1, Math.max(0, k))];
      for (let x = 0; x < W; x++) { tmp[row + x] = sum / n; sum += src[row + Math.min(W - 1, x + r + 1)] - src[row + Math.max(0, x - r)]; }
    }
    for (let x = 0; x < W; x++) {
      let sum = 0;
      for (let k = -r; k <= r; k++) sum += tmp[Math.min(H - 1, Math.max(0, k)) * W + x];
      for (let y = 0; y < H; y++) { out[y * W + x] = sum / n; sum += tmp[Math.min(H - 1, y + r + 1) * W + x] - tmp[Math.max(0, y - r) * W + x]; }
    }
    return out;
  }
  /**
   * A picture made ready for finding regions: its colours smoothed a little (3×3), so that grain neither stops a
   * region from growing nor leaves holes in it, and its brightness (0…1) for following edges afterwards.
   */
  function planes(d, W, H) {
    const N = W * H, r = new Float32Array(N), g = new Float32Array(N), b = new Float32Array(N), a = new Float32Array(N), lum = new Float32Array(N);
    for (let p = 0, i = 0; p < N; p++, i += 4) { r[p] = d[i]; g[p] = d[i + 1]; b[p] = d[i + 2]; a[p] = d[i + 3]; lum[p] = (0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]) / 255; }
    const P0 = { W, H, r: boxBlur(r, W, H, 1), g: boxBlur(g, W, H, 1), b: boxBlur(b, W, H, 1), a: boxBlur(a, W, H, 1), lum };
    // how strong an edge runs through each pixel (0…255): the change of the smoothed colours from one side to the other
    const edge = P0.edge = new Float32Array(N);
    for (let y = 1; y < H - 1; y++) for (let x = 1, p = y * W + 1; x < W - 1; x++, p++) {
      let m = 0;
      for (const c of [P0.r, P0.g, P0.b, P0.a]) { const gx = c[p + 1] - c[p - 1], gy = c[p + W] - c[p - W], v = Math.abs(gx) + Math.abs(gy); if (v > m) m = v; }
      edge[p] = m;
    }
    return P0;
  }
  /**
   * The region of colour like ref ([r, g, b, a]) that is reached from the seeds (pixel numbers): 0…255 per pixel.
   * Well inside the tolerance a pixel is fully in; towards it, and a little beyond on the region's rim, it is partly
   * in — that is what an edge that was soft in the picture looks like, and it keeps the outline from being jagged.
   * o.contig false: every like pixel of the box counts, connected or not. o.box: [x0, y0, x1, y1] to stay inside.
   * o.edge: how much an edge in the picture counts against crossing it (0 = colour alone decides): a line between
   * two areas of nearly the same colour then still stops the region. o.fall: { cx, cy, r0, r1 } — the tolerance is
   * whole within r0 of the centre and falls to a third at r1, beyond which nothing is taken: a region that is being
   * brushed together grows a good way from the brush, but not across the whole picture.
   */
  function region(P, seeds, ref, tol, o) {
    const W = P.W, H = P.H, out = new Uint8Array(W * H), box = o && o.box || [0, 0, W - 1, H - 1], x0 = box[0], y0 = box[1], x1 = box[2], y1 = box[3];
    tol = Math.max(1, tol);
    const ew = o && o.edge || 0, fall = o && o.fall || null;
    // a pixel's distance from the wanted colour, as a share of what is allowed there (≤ 1: in)
    const dist = (p) => {
      let dd = Math.max(Math.abs(P.r[p] - ref[0]), Math.abs(P.g[p] - ref[1]), Math.abs(P.b[p] - ref[2]), Math.abs(P.a[p] - ref[3])) + ew * P.edge[p], t = tol;
      if (fall) {
        const x = p % W, y = (p - x) / W, far = Math.hypot(x - fall.cx, y - fall.cy);
        if (far > fall.r1) return 1e9;
        if (far > fall.r0) t = tol * (1 - 0.67 * (far - fall.r0) / (fall.r1 - fall.r0));
      }
      return dd / t * tol;
    };
    const soft = (dd) => dd <= 0.7 * tol ? 255 : Math.round(255 - 127 * (dd - 0.7 * tol) / (0.3 * tol));
    const rim = (dd) => Math.round(127 * (1.4 * tol - dd) / (0.4 * tol));
    if (o && o.contig === false) {
      for (let y = y0; y <= y1; y++) for (let x = x0, p = y * W + x0; x <= x1; x++, p++) { const dd = dist(p); if (dd <= tol) out[p] = soft(dd); else if (dd < 1.4 * tol) out[p] = rim(dd); }
      return out;
    }
    const seen = new Uint8Array(W * H), stack = [];
    for (const p of seeds) if (!seen[p]) { seen[p] = 1; out[p] = 255; stack.push(p); }
    const visit = (q) => {
      if (seen[q]) return;
      seen[q] = 1;
      const dd = dist(q);
      if (dd <= tol) { out[q] = soft(dd); stack.push(q); } else if (dd < 1.4 * tol) out[q] = rim(dd);
    };
    while (stack.length) {
      const p = stack.pop(), x = p % W, y = (p - x) / W;
      if (x > x0) visit(p - 1); if (x < x1) visit(p + 1); if (y > y0) visit(p - W); if (y < y1) visit(p + W);
    }
    return out;
  }
  /** Close the small holes of a region (specks of other colour inside it): those of at most maxArea pixels. */
  function fillHoles(m, W, H, maxArea) {
    if (maxArea <= 0) return m;
    let x0 = W, y0 = H, x1 = -1, y1 = -1;
    for (let y = 0; y < H; y++) for (let x = 0, p = y * W; x < W; x++, p++) if (m[p] >= 128) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    if (x1 < 0) return m;
    x0 = Math.max(0, x0 - 1); y0 = Math.max(0, y0 - 1); x1 = Math.min(W - 1, x1 + 1); y1 = Math.min(H - 1, y1 + 1);
    const mark = new Uint8Array(W * H);            // 1: outside the region, reached from the box's border
    const spread = (start, tag, list) => {
      const stack = [start]; mark[start] = tag; let n = 0;
      while (stack.length) {
        const p = stack.pop(), x = p % W, y = (p - x) / W; n++; if (list) list.push(p);
        for (const q of [x > x0 ? p - 1 : -1, x < x1 ? p + 1 : -1, y > y0 ? p - W : -1, y < y1 ? p + W : -1]) if (q >= 0 && !mark[q] && m[q] < 128) { mark[q] = tag; stack.push(q); }
      }
      return n;
    };
    for (let x = x0; x <= x1; x++) { for (const p of [y0 * W + x, y1 * W + x]) if (!mark[p] && m[p] < 128) spread(p, 1); }
    for (let y = y0; y <= y1; y++) { for (const p of [y * W + x0, y * W + x1]) if (!mark[p] && m[p] < 128) spread(p, 1); }
    for (let y = y0; y <= y1; y++) for (let x = x0, p = y * W + x0; x <= x1; x++, p++) {
      if (mark[p] || m[p] >= 128) continue;
      const list = [];
      if (spread(p, 2, list) <= maxArea) for (const q of list) m[q] = 255;
    }
    return m;
  }
  /**
   * Let a region's outline follow the picture's own edges (a guided filter on the brightness): where the outline ran
   * a pixel or two beside a real edge, or stepped along a slanted one, it is drawn to it. Only the outline moves;
   * what was clearly in or clearly out stays so.
   */
  function refineEdges(m, lum, W, H, r) {
    const N = W * H, p = new Float32Array(N), Ip = new Float32Array(N), II = new Float32Array(N);
    for (let i = 0; i < N; i++) { p[i] = m[i] / 255; Ip[i] = lum[i] * p[i]; II[i] = lum[i] * lum[i]; }
    const mI = boxBlur(lum, W, H, r), mP = boxBlur(p, W, H, r), mIp = boxBlur(Ip, W, H, r), mII = boxBlur(II, W, H, r);
    const a = new Float32Array(N), b = new Float32Array(N), eps = 0.0015;
    for (let i = 0; i < N; i++) { a[i] = (mIp[i] - mI[i] * mP[i]) / (mII[i] - mI[i] * mI[i] + eps); b[i] = mP[i] - a[i] * mI[i]; }
    const mA = boxBlur(a, W, H, r), mB = boxBlur(b, W, H, r), out = new Uint8Array(N);
    for (let i = 0; i < N; i++) {
      if (mP[i] > 0.985) { out[i] = 255; continue; }
      if (mP[i] < 0.015) { out[i] = 0; continue; }
      let v = mA[i] * lum[i] + mB[i];
      v = (v - 0.25) / 0.5; v = v < 0 ? 0 : v > 1 ? 1 : v;         // firm again: the filter's answer is a soft one
      out[i] = Math.round(v * v * (3 - 2 * v) * 255);
    }
    return out;
  }

  const TOOLS = [
    ['move', 'arrow-pointer', 'Move, resize and turn layers (V)'], ['marquee', 'expand', 'Rectangle selection (M)'], ['ellipse', 'circle', 'Ellipse selection (Shift+M)'],
    ['lasso', 'draw-polygon', 'Lasso: draw a selection freehand (L)'], ['quick', 'highlighter', 'Quick selection: brush over what to select; it grows to the edges (W)'], ['wand', 'wand-magic-sparkles', 'Magic wand: select an area of like colour (Shift+W)'], ['eyedropper', 'eye-dropper', 'Eyedropper: take the colour under the pointer (I)'],
    ['heal', 'bandage', 'Spot healing: paint over something and it is filled in from its surroundings (J)'], ['stamp', 'stamp', 'Clone stamp: Alt-click where to copy from, then paint (S)'],
    ['brush', 'paintbrush', 'Brush (B)'], ['eraser', 'eraser', 'Eraser (E)'], ['bucket', 'fill-drip', 'Paint bucket: fill an area of like colour (G)'], ['gradient', 'circle-half-stroke', 'Gradient: drag from the foreground to the background colour (Shift+G)'],
    ['text', 'font', 'Text: click where the text goes (T)'], ['hand', 'hand', 'Hand: move the view (H, or hold Space)'], ['zoom', 'magnifying-glass', 'Zoom: click to zoom in, Alt-click to zoom out (Z)']];
  const PAINTS = ['brush', 'eraser', 'bucket', 'gradient'];

  function create(app) {
    /* ---------------- state ---------------- */
    let doc = null, selId = null, shown = false, tool = 'move', target = 'pix';        // target: what the brush paints on a paint layer — its pixels or its mask
    const view = { zoom: 1, ox: 0, oy: 0, fit: true };
    const brush = { size: 60, hard: 60, opacity: 100 }, opt = { feather: 0, tol: 32, contig: true, gradAlpha: false, refine: true, holes: true, healAI: !!Cat.pref('layers.healAI', false) }, quick = { size: 90 };
    let fg = Cat.pref('layers.fg', '#000000'), bg = Cat.pref('layers.bg', '#ffffff');
    const sources = new Map();      // photo id → { canvas, sig, loading }
    const bits = new Map();         // mask and pixel bitmaps by id (this session's; read from the store when first needed)
    const bitsLoading = new Set(), old = [];      // old: bitmaps that only undo steps still use, oldest first
    let hist = [], hi = -1;         // history: [{ label, json }]
    let selc = null, ants = null, antsPhase = 0, antsTimer = 0;      // the selection (alpha = selected), at the preview's size
    let clip = null, cloneSrc = null, dabC = null;                   // what was copied; where the clone stamp copies from; a scratch for its dabs
    const SIZED = ['brush', 'eraser', 'quick', 'stamp', 'heal'];     // tools with a brush circle
    const sel = () => doc && doc.layers.find(l => l.id === selId) || null;
    const maskOf = (l) => l.mask && bits.get(l.mask.id) || null;
    const pixOf = (l) => l.pix && bits.get(l.pix.id) || null;

    /* ---------------- DOM ---------------- */
    const cv = h('canvas'), ov = h('canvas');
    const hint = h('div', { class: 'ly-empty' });
    const palette = h('div', { class: 'ly-tools' });
    const el = h('div', { class: 'layers-view hidden', tabindex: '0' }, cv, ov, hint, palette);
    const left = h('div'), right = h('div'), topbar = h('div', { class: 'row ly-top', style: { flex: 1, gap: '8px', minWidth: 0 } }), bottombar = h('div', { class: 'row', style: { flex: 1, gap: '8px', minWidth: 0 } });
    let comp = null;

    /* ---------------- photos, masks, painted pixels ---------------- */
    const sigOf = (p) => p.historyIndex + ':' + ((p.history[p.historyIndex] || {}).t || 0) + ':' + (p.width || 0);
    function srcOf(l) {
      if (l.type === 'paint') return pixOf(l);
      if (l.type !== 'photo') return null;
      const p = Cat.get(l.photo);
      if (!p || p.missing) return null;
      let s = sources.get(p.id);
      const sig = sigOf(p);
      if (!s) sources.set(p.id, s = { canvas: null, sig: '', loading: false });
      if (s.sig !== sig && !s.loading) {
        s.loading = true;
        (async () => {
          try {
            const res = await E.render(p, P.clone(p.settings), 'proxy', {}, 0);
            if (res) {
              s.canvas = E.toCanvas(res); s.sig = sig;
              for (const d of comps()) for (const x of d.layers) if (x.type === 'photo' && x.photo === p.id) x.h = Math.max(1, Math.round(x.w * s.canvas.height / s.canvas.width));
            }
          } catch (e) { console.warn('layers: photo', p.name, e); s.sig = sig; }
          s.loading = false;
          redraw();
        })();
      }
      return s.canvas;
    }
    async function readBits(kind, id) {
      try {
        const r = await fetch(API.thumbUrl(bitKey(kind, id), 1));
        if (!r.ok) return null;
        const bm = await createImageBitmap(await r.blob());
        const c = Dec.makeCanvas(bm.width, bm.height); c.getContext('2d').drawImage(bm, 0, 0);
        bits.set(id, c);
        return c;
      } catch (e) { console.warn('layers: bitmap', id, e); return null; }
    }
    function loadBits(l) {
      for (const [kind, ref] of [['mask', l.mask], ['pix', l.pix]]) {
        const id = ref && ref.id;
        if (!id || bits.has(id) || bitsLoading.has(id) || !API.hasThumbStore) continue;
        bitsLoading.add(id);
        readBits(kind, id).then(() => { bitsLoading.delete(id); redraw(); renderLayers(); });
      }
    }
    const stored = new Set();
    /** Keep the bitmaps of the composition as it is now in the store (a little after the last change). */
    const storeBits = UI.debounce(async () => {
      if (!doc || !API.saveThumb) return;
      for (const l of doc.layers) for (const [kind, ref] of [['mask', l.mask], ['pix', l.pix]]) {
        const id = ref && ref.id, c = id && bits.get(id);
        if (!c || stored.has(id)) continue;
        stored.add(id);
        try {
          const blob = c.convertToBlob ? await c.convertToBlob({ type: 'image/png' }) : await new Promise(r => c.toBlob(r, 'image/png'));
          await API.saveThumb(bitKey(kind, id), new Uint8Array(await blob.arrayBuffer()));
        } catch (e) { stored.delete(id); console.warn('layers: could not store a bitmap', e); }
      }
    }, 1200);
    function blank(w, hgt, fillWhite) {
      const c = Dec.makeCanvas(Math.max(1, Math.round(w)), Math.max(1, Math.round(hgt)));
      if (fillWhite) { const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height); }
      return c;
    }
    /**
     * A fresh copy of a layer's mask ('mask') or pixels ('pix') to change: the layer points at the copy, and the
     * one it had stays for undo. Returns [the copy, what it was before (or null)].
     */
    function fork(l, kind) {
      const key = kind === 'pix' ? 'pix' : 'mask', before = l[key] && bits.get(l[key].id) || null;
      let c;
      if (before) { c = blank(before.width, before.height); c.getContext('2d').drawImage(before, 0, 0); }
      else { const f = Math.min(1, (kind === 'pix' ? PAINT_EDGE : MASK_EDGE) / Math.max(l.w, l.h)); c = blank(l.w * f, l.h * f, kind !== 'pix'); }
      if (l[key]) old.push(l[key].id);
      const id = Cat.uid('k');
      bits.set(id, c);
      l[key] = { id };
      prune();
      return [c, before];
    }
    /** Undo steps keep the bitmaps they need; when those grow past a budget the oldest steps are given up. */
    function prune() {
      let total = 0;
      for (const id of old) { const c = bits.get(id); if (c) total += c.width * c.height; }
      while (total > UNDO_PIXELS && old.length > 1) {
        const id = old[0], c = bits.get(id), cur = hist[hi] ? hist[hi].json : '';
        if (cur.includes('"' + id + '"')) break;                                  // the picture as it is now still uses it
        old.shift();
        if (!c) continue;
        total -= c.width * c.height; bits.delete(id);
        // the steps that need this bitmap can no longer be gone back to
        let lastUse = -1;
        for (let i = 0; i < hist.length; i++) if (hist[i].json.includes('"' + id + '"')) lastUse = i;
        if (lastUse >= 0 && lastUse < hi) { hist.splice(0, lastUse + 1); hi -= lastUse + 1; }
      }
    }

    /* ---------------- changes, history ---------------- */
    const snap = () => JSON.stringify({ w: doc.w, h: doc.h, bg: doc.bg, name: doc.name, layers: doc.layers });
    function commit(label) {
      if (!doc) return;
      const now = snap();
      if (hist[hi] && now === hist[hi].json) return;
      hist.length = hi + 1;
      hist.push({ label: label || 'Change', json: now }); hi = hist.length - 1;
      if (hist.length > 60) { hist.shift(); hi--; }
      doc.edited = new Date().toISOString();
      Cat.scheduleSave(); storeBits();
      syncBars(); renderHistory();
    }
    function goto(i) {
      if (!doc || i < 0 || i >= hist.length || i === hi) return;
      hi = i;
      const o = JSON.parse(hist[i].json), resized = o.w !== doc.w || o.h !== doc.h;
      Object.assign(doc, { w: o.w, h: o.h, bg: o.bg, name: o.name, layers: o.layers });
      if (!sel()) selId = doc.layers.length ? doc.layers[doc.layers.length - 1].id : null;
      if (resized) dropSelection();
      Cat.scheduleSave(); storeBits();
      if (view.fit) fit();
      renderAll();
    }
    const doUndo = () => goto(hi - 1), doRedo = () => goto(hi + 1);

    /* ---------------- compositions ---------------- */
    function open(d) {
      doc = d; hist = []; hi = -1; old.length = 0;
      selId = d && d.layers.length ? d.layers[d.layers.length - 1].id : null;
      if (d) { hist.push({ label: 'Open', json: snap() }); hi = 0; Cat.setPref('layers.open', d.id); }
      dropSelection();
      view.fit = true;
      renderAll();
      if (shown) fit();
    }
    function addDoc(name, w, hgt, bgc) {
      const d = { id: Cat.uid('c'), name: name || 'Composition', w: Math.round(w), h: Math.round(hgt), bg: bgc || '#000000', layers: [], created: new Date().toISOString() };
      comps().push(d);
      Cat.scheduleSave();
      return d;
    }
    function newFromPhotos(photos) {
      const list = photos.filter(p => p.kind !== 'video' && !p.missing);
      if (!list.length) { UI.toast('Select one or more photos in the filmstrip first', 'circle-info'); return null; }
      let [w, hgt] = photoSize(list[0]);
      const k = Math.min(1, MAX_EDGE / Math.max(w, hgt), Math.sqrt(MAX_PIXELS / (w * hgt)));
      w = Math.round(w * k); hgt = Math.round(hgt * k);
      const d = addDoc(list[0].name.replace(/\.[^.]+$/, '') + (list.length > 1 ? ` + ${list.length - 1}` : ''), w, hgt, '#000000');
      open(d);
      for (const p of list) addPhoto(p, true);
      hist = [{ label: 'New composition', json: snap() }]; hi = 0;
      renderAll();
      return d;
    }
    function sizeDialog(title, o, done) {
      const sizes = [['1920x1080', '1920 × 1080 (HD)'], ['3840x2160', '3840 × 2160 (4K)'], ['3000x2000', '3000 × 2000 (3:2)'], ['4000x3000', '4000 × 3000 (4:3)'], ['2000x2000', '2000 × 2000 (square)'], ['1080x1920', '1080 × 1920 (upright)']];
      const s = h('select', null, h('option', { value: '' }, 'Custom'), sizes.map(([v, l]) => h('option', { value: v }, l)));
      const wi = h('input', { type: 'number', min: 16, max: MAX_EDGE, value: o.w, style: { width: '90px' } }), hgi = h('input', { type: 'number', min: 16, max: MAX_EDGE, value: o.h, style: { width: '90px' } });
      [wi, hgi].forEach(i => i.addEventListener('keydown', e => e.stopPropagation()));
      s.value = sizes.some(x => x[0] === `${o.w}x${o.h}`) ? `${o.w}x${o.h}` : '';
      s.addEventListener('change', () => { if (!s.value) return; const [a, b] = s.value.split('x'); wi.value = a; hgi.value = b; });
      const bgs = h('select', null, h('option', { value: '#000000' }, 'Black'), h('option', { value: '#ffffff' }, 'White'), h('option', { value: 'transparent' }, 'Transparent'));
      bgs.value = ['#000000', '#ffffff', 'transparent'].includes(o.bg) ? o.bg : '#000000';
      const name = h('input', { type: 'text', value: o.name || 'Composition', style: { width: '100%' } });
      name.addEventListener('keydown', e => e.stopPropagation());
      const field = (label, c) => h('label', { class: 'field' }, h('span', null, label), c);
      UI.modal({
        title, icon: 'layer-group',
        body: h('div', { class: 'form-grid' }, o.noName ? null : field('Name', name), field('Size', s), field('Width × height (pixels)', h('div', { class: 'row' }, wi, h('span', { class: 'muted' }, '×'), hgi)), field('Background', bgs)),
        buttons: [{ label: 'Cancel' }, { label: o.ok || 'Create', primary: true, onClick: () => done({ name: name.value.trim() || 'Composition', w: Math.max(16, Math.min(MAX_EDGE, +wi.value || o.w)), h: Math.max(16, Math.min(MAX_EDGE, +hgi.value || o.h)), bg: bgs.value }) }]
      });
    }
    const newBlank = () => sizeDialog('New composition', { w: 3000, h: 2000, bg: '#ffffff' }, (r) => open(addDoc(r.name, r.w, r.h, r.bg)));
    function canvasSize() {
      if (!doc) return;
      sizeDialog('Canvas size', { w: doc.w, h: doc.h, bg: doc.bg, noName: true, ok: 'Apply' }, (r) => {
        const dx = (r.w - doc.w) / 2, dy = (r.h - doc.h) / 2;       // the picture stays in the middle
        for (const l of doc.layers) { l.x += dx; l.y += dy; if (whole(l)) { l.w = r.w; l.h = r.h; l.x = r.w / 2; l.y = r.h / 2; l.rot = 0; l.flipH = l.flipV = false; if (l.mask) delete l.mask; } }
        doc.w = r.w; doc.h = r.h; doc.bg = r.bg;
        dropSelection(); commit('Canvas size'); fit(); renderAll();
      });
    }
    async function removeDoc(d) {
      const ok = await UI.confirm('Delete this composition?', `“${d.name}” and its layers are removed. The photos it uses stay in the catalog and on disk. This cannot be undone.`, 'Delete', true);
      if (!ok) return;
      const i = comps().indexOf(d);
      if (i >= 0) comps().splice(i, 1);
      Cat.scheduleSave();
      if (doc === d) open(comps()[0] || null); else renderLeft();
    }

    /* ---------------- layers ---------------- */
    function base(type, name) { return { id: Cat.uid('l'), type, name, visible: true, opacity: 100, blend: 'source-over', x: doc.w / 2, y: doc.h / 2, w: doc.w, h: doc.h, scale: 1, rot: 0 }; }
    function push(l, quiet, label) {
      const i = doc.layers.findIndex(x => x.id === selId);
      doc.layers.splice(i < 0 ? doc.layers.length : i + 1, 0, l);
      selId = l.id;
      if (!quiet) { commit(label || 'New layer'); renderAll(); }
      return l;
    }
    function addPhoto(p, quiet, at) {
      if (!doc) return null;
      const [pw, ph] = photoSize(p), l = base('photo', p.name.replace(/\.[^.]+$/, ''));
      l.photo = p.id; l.w = pw; l.h = ph;
      l.scale = Math.min(1, doc.w / pw, doc.h / ph);
      if (at) { l.x = at[0]; l.y = at[1]; }
      return push(l, quiet, 'Add photo');
    }
    /** An empty layer to paint on; from: a canvas of the composition's shape to start from (a merge, a copy). */
    function addPaint(name, from, quiet) {
      if (!doc) return null;
      const l = base('paint', name || `Layer ${doc.layers.filter(x => x.type === 'paint').length + 1}`);
      let c;
      if (from) c = from;
      else { const f = Math.min(1, PAINT_EDGE / Math.max(doc.w, doc.h)); c = blank(doc.w * f, doc.h * f); }
      const id = Cat.uid('k'); bits.set(id, c); l.pix = { id };
      target = 'pix';
      return push(l, quiet, 'New layer');
    }
    function addFill() { if (!doc) return; const l = base('fill', 'Colour fill'); l.color = fg; push(l, false, 'Colour fill'); }
    function addText(at) {
      if (!doc) return null;
      const l = base('text', 'Text');
      Object.assign(l, { text: 'Text', size: Math.round(Math.min(doc.w, doc.h) / 10), color: lum(fg) < 0.05 && doc.bg === '#000000' ? '#ffffff' : fg, bold: true, align: 'left' });
      [l.w, l.h] = textSize(l);
      if (at) { l.x = at[0] + l.w / 2; l.y = at[1]; }
      return push(l, false, 'Text');
    }
    function addAdjust(preset) {
      if (!doc) return;
      const l = base('adjust', preset && preset.name || 'Adjustment');
      Object.assign(l, { brightness: 0, contrast: 0, saturation: 0, hue: 0, blur: 0, invert: false }, preset && preset.set);
      push(l, false, l.name);
    }
    function removeLayer(l) {
      const i = doc.layers.indexOf(l);
      if (i < 0) return;
      doc.layers.splice(i, 1);
      selId = (doc.layers[Math.min(i, doc.layers.length - 1)] || {}).id || null;
      commit('Delete layer'); renderAll();
    }
    function duplicate(l) {
      const c = JSON.parse(JSON.stringify(l));
      c.id = Cat.uid('l'); c.name = l.name + ' copy'; c.x += doc.w * 0.02; c.y += doc.h * 0.02;
      for (const key of ['mask', 'pix']) { const b = l[key] && bits.get(l[key].id); if (b) { const n = blank(b.width, b.height); n.getContext('2d').drawImage(b, 0, 0); const id = Cat.uid('k'); bits.set(id, n); c[key] = { id }; } else delete c[key]; }
      doc.layers.splice(doc.layers.indexOf(l) + 1, 0, c);
      selId = c.id; commit('Duplicate layer'); renderAll();
    }
    function move(l, by) {
      const i = doc.layers.indexOf(l), j = i + by;
      if (i < 0 || j < 0 || j >= doc.layers.length) return;
      doc.layers.splice(i, 1); doc.layers.splice(j, 0, l);
      commit(by > 0 ? 'Bring forward' : 'Send backward'); renderAll();
    }
    function sizeTo(l, how) {
      const a = (l.rot || 0) % 180 ? [l.h, l.w] : [l.w, l.h];
      l.scale = how === 'fill' ? Math.max(doc.w / a[0], doc.h / a[1]) : Math.min(doc.w / a[0], doc.h / a[1]);
      l.x = doc.w / 2; l.y = doc.h / 2;
      commit(how === 'fill' ? 'Fill the canvas' : 'Fit to the canvas'); renderProps(); redraw();
    }

    /* ---------------- full-size pictures: merging, flattening, export ---------------- */
    let working = false;
    /** Layers put together at the composition's own size, from the photos' full-size renders. which: layer → bool (all visible ones, on the background, when left out). */
    async function rasterize(d, which, onProgress, signal, ground) {
      const W = d.w, H = d.h;
      if (W > MAX_EDGE || H > MAX_EDGE) throw new Error('The composition is larger than 16,384 pixels on a side');
      const used = d.layers.filter(l => l.visible !== false && (!which || which(l)));
      const full = new Map(), ids = [...new Set(used.filter(l => l.type === 'photo').map(l => l.photo))];
      for (let i = 0; i < ids.length; i++) {
        if (signal && signal.cancelled) return null;
        const p = Cat.get(ids[i]);
        onProgress && onProgress(0.8 * i / Math.max(1, ids.length), p ? `developing ${Cat.displayName(p)}` : '');
        if (!p || p.missing) continue;
        try { const res = await E.renderFull(p, P.clone(p.settings), null, {}); if (res) full.set(p.id, E.toCanvas(Object.assign({}, res, { space: 'srgb' }))); }
        catch (e) { console.warn('layers: full render', p.name, e); }
        E.dropFull();
      }
      for (const l of used) for (const [kind, ref] of [['mask', l.mask], ['pix', l.pix]]) if (ref && !bits.has(ref.id)) await readBits(kind, ref.id);
      onProgress && onProgress(0.85, 'putting the layers together');
      const out = Dec.makeCanvas(W, H);
      compose(out, d, 1, (l) => l.type === 'photo' ? full.get(l.photo) || null : l.type === 'paint' ? pixOf(l) : null, maskOf, which || ground === false ? { only: which || (() => true) } : null);
      for (const s of sheets) if (s) { s.width = s.height = 1; }
      return out;
    }
    const renderFull = (d, onProgress, signal) => rasterize(d || doc, null, onProgress, signal);
    async function busy(text, fn) {
      if (working) return UI.toast('Still working on the last step', 'circle-info');
      working = true; UI.activity(text, null);
      try { await fn(); } catch (e) { console.error('layers', e); UI.toast(String(e && e.message || e), 'triangle-exclamation'); }
      working = false; UI.activity('');
    }
    /** Merge layers into one paint layer that takes the place of the lowest of them. */
    function mergeLayers(list, label) {
      if (!doc || list.length < 1) return Promise.resolve();
      return busy(label + '…', async () => {
        const set = new Set(list), c = await rasterize(doc, (l) => set.has(l), null, null, false);
        if (!c) return;
        const at = Math.min(...list.map(l => doc.layers.indexOf(l)));
        doc.layers = doc.layers.filter(l => !set.has(l));
        const l = base('paint', list.length === 1 ? list[0].name : 'Merged'); const id = Cat.uid('k'); bits.set(id, c); l.pix = { id };
        doc.layers.splice(Math.min(at, doc.layers.length), 0, l); selId = l.id; target = 'pix';
        commit(label); renderAll();
      });
    }
    function mergeDown() { const l = sel(), i = doc ? doc.layers.indexOf(l) : -1; if (!l || i < 1) { UI.toast('There is no layer below to merge into', 'circle-info'); return Promise.resolve(); } return mergeLayers([doc.layers[i - 1], l], 'Merge down'); }
    function flatten() { return doc ? mergeLayers(doc.layers.filter(l => l.visible !== false), 'Flatten image') : Promise.resolve(); }
    function stampVisible() {
      if (!doc) return Promise.resolve();
      return busy('Stamp visible…', async () => { const c = await rasterize(doc, null, null, null, false); if (!c) return; selId = (doc.layers[doc.layers.length - 1] || {}).id; addPaint('Stamp', c, true); commit('Stamp visible'); renderAll(); });
    }
    /** A photo, text or colour layer becomes pixels that can be painted on. */
    function rasterizeLayer(l) { return l && l.type !== 'paint' && l.type !== 'adjust' ? mergeLayers([l], 'Rasterize layer') : Promise.resolve(); }

    /* ---------------- selection ---------------- */
    function selCanvas() {
      const k = Math.min(1, PREVIEW / Math.max(doc.w, doc.h)), w = Math.max(1, Math.round(doc.w * k)), hgt = Math.max(1, Math.round(doc.h * k));
      if (!selc || selc.width !== w || selc.height !== hgt) selc = blank(w, hgt);
      return selc;
    }
    function dropSelection() { selc = null; ants = null; clearInterval(antsTimer); antsTimer = 0; if (shown) drawOverlay(); syncBars(); }
    /** After the selection changed: is anything selected, and where is its edge (for the moving outline)? */
    function selectionChanged() {
      const c = selc, W = c.width, H = c.height, d = c.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, W, H).data;
      const edge = new ImageData(W, H), e = edge.data;
      let any = false;
      const on = (x, y) => x >= 0 && y >= 0 && x < W && y < H && d[(y * W + x) * 4 + 3] >= 128;
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        if (!on(x, y)) continue;
        any = true;
        if (!on(x - 1, y) || !on(x + 1, y) || !on(x, y - 1) || !on(x, y + 1)) { const i = (y * W + x) * 4; e[i] = e[i + 1] = e[i + 2] = e[i + 3] = 255; }
      }
      if (!any) return dropSelection();
      ants = blank(W, H); ants.getContext('2d').putImageData(edge, 0, 0);
      if (!antsTimer) antsTimer = setInterval(() => { antsPhase = (antsPhase + 1) % 8; if (shown && ants) drawOverlay(); }, 140);
      drawOverlay(); syncBars();
    }
    /** Add a shape to the selection (or take it away, or start afresh). draw(ctx) paints the shape in document coordinates. */
    function select(draw, mode) {
      const c = selCanvas(), x = c.getContext('2d'), k = c.width / doc.w;
      let shape = blank(c.width, c.height);
      const sx = shape.getContext('2d');
      sx.setTransform(k, 0, 0, k, 0, 0); sx.fillStyle = '#fff'; draw(sx); sx.setTransform(1, 0, 0, 1, 0, 0);
      if (opt.feather > 0) { const f = blank(c.width, c.height), fx = f.getContext('2d'); fx.filter = `blur(${(opt.feather * k).toFixed(2)}px)`; fx.drawImage(shape, 0, 0); shape = f; }
      x.setTransform(1, 0, 0, 1, 0, 0);
      if (mode === 'new') x.clearRect(0, 0, c.width, c.height);
      x.globalCompositeOperation = mode === 'sub' ? 'destination-out' : 'source-over';
      x.drawImage(shape, 0, 0);
      x.globalCompositeOperation = 'source-over';
      selectionChanged();
    }
    const selectAll = () => { if (doc) select((x) => x.fillRect(0, 0, doc.w, doc.h), 'new'); };
    function selectInverse() {
      if (!doc) return;
      if (!selc) return selectAll();
      const c = selc, n = blank(c.width, c.height), x = n.getContext('2d');
      x.fillStyle = '#fff'; x.fillRect(0, 0, n.width, n.height); x.globalCompositeOperation = 'destination-out'; x.drawImage(c, 0, 0);
      selc = n; selectionChanged();
    }
    /** Lay a bitmap of the preview's size into the selection. */
    const selectBitmap = (s, mode) => select((cx) => { cx.save(); cx.setTransform(1, 0, 0, 1, 0, 0); cx.drawImage(s, 0, 0); cx.restore(); }, mode);
    /** Magic wand: the area of like colour around a point of the picture as it looks now. */
    /** The picture as it looks now, ready for finding regions in it. */
    function picture() {
      draw();           // (not the last frame shown: a change made a moment ago must be in it)
      const W = comp.width, H = comp.height;
      return planes(comp.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, W, H).data, W, H);
    }
    function alphaCanvas(m, W, H) {
      const img = new ImageData(W, H), o = img.data;
      for (let p = 0, i = 0; p < m.length; p++, i += 4) if (m[p]) { o[i] = o[i + 1] = o[i + 2] = 255; o[i + 3] = m[p]; }
      const s = blank(W, H); s.getContext('2d').putImageData(img, 0, 0);
      return s;
    }
    /** What "Fill holes" closes: specks up to a two-thousandth of the picture. */
    const holeArea = (W, H) => opt.holes ? Math.max(16, Math.round(W * H / 2000)) : 0;
    function wandAt(x, y, mode) {
      if (!doc) return;
      const P0 = picture(), W = P0.W, H = P0.H, px = Math.floor(x * W / doc.w), py = Math.floor(y * H / doc.h);
      if (px < 0 || py < 0 || px >= W || py >= H) return;
      const s = py * W + px;
      // (an edge counts a little against being crossed, so that a line between two areas of nearly one colour holds the wand back)
      let m = region(P0, [s], [P0.r[s], P0.g[s], P0.b[s], P0.a[s]], opt.tol, { contig: opt.contig, edge: opt.contig ? 0.3 : 0 });
      if (opt.contig) fillHoles(m, W, H, holeArea(W, H));
      if (opt.refine) m = refineEdges(m, P0.lum, W, H, 3);
      selectBitmap(alphaCanvas(m, W, H), mode || 'new');
    }

    /* ---- quick selection: brush over a thing and the selection grows to its edges ---- */
    /** Start a stroke: sub takes away from the selection instead of adding to it. */
    function quickBegin(sub) {
      const P0 = picture(), c = selc;
      let base = null;
      if (c) { base = blank(c.width, c.height); base.getContext('2d').drawImage(c, 0, 0); }
      return { P: P0, m: new Uint8Array(P0.W * P0.H), base, sub: !!sub, last: null };
    }
    /** One touch of the brush at a point of the document: what lies under it is in, and so is all of like colour around it. */
    function quickDab(q, x, y) {
      const P0 = q.P, W = P0.W, H = P0.H, k = W / doc.w, cx = x * k, cy = y * k, rr = Math.max(2, quick.size / 2 * k);
      const bx0 = Math.max(0, Math.floor(cx - rr)), by0 = Math.max(0, Math.floor(cy - rr)), bx1 = Math.min(W - 1, Math.ceil(cx + rr)), by1 = Math.min(H - 1, Math.ceil(cy + rr));
      const seeds = [];
      let sr = 0, sg = 0, sb = 0, sa = 0, s2 = 0;
      for (let yy = by0; yy <= by1; yy++) for (let xx = bx0; xx <= bx1; xx++) {
        if ((xx - cx) * (xx - cx) + (yy - cy) * (yy - cy) > rr * rr) continue;
        const p = yy * W + xx; seeds.push(p); sr += P0.r[p]; sg += P0.g[p]; sb += P0.b[p]; sa += P0.a[p];
      }
      if (!seeds.length) return;
      const n = seeds.length, ref = [sr / n, sg / n, sb / n, sa / n];
      for (const p of seeds) s2 += Math.max(Math.abs(P0.r[p] - ref[0]), Math.abs(P0.g[p] - ref[1]), Math.abs(P0.b[p] - ref[2]));
      // how much the colour varies under the brush says how much it may vary in what is taken along
      const tol = Math.max(10, Math.min(70, opt.tol * 0.6 + 1.6 * s2 / n));
      const reach = rr * 5, box = [Math.max(0, Math.floor(cx - reach)), Math.max(0, Math.floor(cy - reach)), Math.min(W - 1, Math.ceil(cx + reach)), Math.min(H - 1, Math.ceil(cy + reach))];
      const got = region(P0, seeds, ref, tol, { contig: true, box, edge: 0.7, fall: { cx, cy, r0: rr, r1: reach } });
      const m = q.m;
      for (let yy = box[1]; yy <= box[3]; yy++) for (let xx = box[0], p = yy * W + box[0]; xx <= box[2]; xx++, p++) if (got[p] > m[p]) m[p] = got[p];
    }
    /** Show the stroke so far (final: with its holes closed and its outline drawn to the picture's edges). */
    function quickShow(q, final) {
      const W = q.P.W, H = q.P.H;
      let m = q.m;
      if (final) { m = fillHoles(m.slice(), W, H, holeArea(W, H)); if (opt.refine) m = refineEdges(m, q.P.lum, W, H, 3); }
      const c = selCanvas(), x = c.getContext('2d');
      x.setTransform(1, 0, 0, 1, 0, 0); x.globalCompositeOperation = 'source-over'; x.clearRect(0, 0, c.width, c.height);
      if (q.base) x.drawImage(q.base, 0, 0);
      x.globalCompositeOperation = q.sub ? 'destination-out' : 'source-over';
      x.drawImage(alphaCanvas(m, W, H), 0, 0);
      x.globalCompositeOperation = 'source-over';
      selectionChanged();
    }
    function quickMove(q, x, y) {
      const step = Math.max(2, quick.size * 0.3);
      if (!q.last) { quickDab(q, x, y); q.last = [x, y]; return true; }
      const dx = x - q.last[0], dy = y - q.last[1], n = Math.floor(Math.hypot(dx, dy) / step);
      for (let i = 1; i <= n; i++) quickDab(q, q.last[0] + dx * i / n, q.last[1] + dy * i / n);
      if (n) q.last = [x, y];
      return n > 0;
    }
    /** A whole stroke through points of the document (what the tool does as the pointer moves). */
    function quickStroke(pts, sub) {
      if (!doc || !pts.length) return;
      const q = quickBegin(sub);
      for (const p of pts) quickMove(q, p[0], p[1]);
      quickShow(q, true);
    }
    /** Select → Subject: what the mask model takes for the subject of the picture as it looks now. */
    async function selectSubject() {
      if (!doc || !comp || !PJ.AIMask || !PJ.AIMask.probability) return;
      UI.activity('Finding the subject…', null);
      try {
        const W = comp.width, H = comp.height, img = comp.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, W, H);
        const prob = await PJ.AIMask.probability('subject', { data: img.data, width: W, height: H });
        if (!prob.found) throw new Error('No clear subject was found in this picture');
        selectBitmap(alphaFromProb(prob, W, H), 'new');
      } catch (e) { UI.toast(String(e && e.message || e), 'triangle-exclamation'); }
      UI.activity('');
    }
    /** The network's coarse answer, enlarged smoothly and made firm (below a third is out, above two thirds is in), as a canvas of alpha. */
    function alphaFromProb(prob, W, H) {
      const small = Dec.makeCanvas(prob.w, prob.h), sx = small.getContext('2d'), id = sx.createImageData(prob.w, prob.h);
      for (let i = 0; i < prob.data.length; i++) { id.data[i * 4] = id.data[i * 4 + 1] = id.data[i * 4 + 2] = 255; id.data[i * 4 + 3] = Math.round(prob.data[i] * 255); }
      sx.putImageData(id, 0, 0);
      const c = blank(W, H), x = c.getContext('2d', { willReadFrequently: true });
      x.imageSmoothingQuality = 'high'; x.drawImage(small, 0, 0, W, H);
      const d = x.getImageData(0, 0, W, H), a = d.data;
      for (let i = 3; i < a.length; i += 4) { const t = Math.max(0, Math.min(1, (a[i] / 255 - 0.33) / 0.34)); a[i] = Math.round(t * t * (3 - 2 * t) * 255); }
      x.putImageData(d, 0, 0);
      return c;
    }
    /** The selection's box in the document: [x, y, w, h], or null. */
    function selectionBox() {
      if (!selc) return null;
      const W = selc.width, H = selc.height, d = selc.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, W, H).data;
      let x0 = W, y0 = H, x1 = -1, y1 = -1;
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (d[(y * W + x) * 4 + 3] >= 128) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
      if (x1 < x0) return null;
      const k = doc.w / W;
      return [Math.round(x0 * k), Math.round(y0 * k), Math.round((x1 - x0 + 1) * k), Math.round((y1 - y0 + 1) * k)];
    }
    function cropToSelection() {
      const b = selectionBox();
      if (!b) return UI.toast('Select the part to keep first (M drags a rectangle)', 'circle-info');
      for (const l of doc.layers) { l.x -= b[0]; l.y -= b[1]; if (whole(l)) { l.w = b[2]; l.h = b[3]; l.x = b[2] / 2; l.y = b[3] / 2; l.rot = 0; l.flipH = l.flipV = false; if (l.mask) delete l.mask; } }
      doc.w = Math.max(16, b[2]); doc.h = Math.max(16, b[3]);
      dropSelection(); commit('Crop'); fit(); renderAll();
    }

    /* ---------------- painting ---------------- */
    let strokeBuf = null, strokeCut = null;
    function scratch(which, w, hgt) {
      let c = which === 0 ? strokeBuf : strokeCut;
      if (!c) { c = blank(w, hgt); if (which === 0) strokeBuf = c; else strokeCut = c; }
      if (c.width !== w || c.height !== hgt) { c.width = w; c.height = hgt; }
      const x = c.getContext('2d'); x.setTransform(1, 0, 0, 1, 0, 0); x.globalCompositeOperation = 'source-over'; x.globalAlpha = 1; x.clearRect(0, 0, w, hgt);
      return c;
    }
    /** What a painting tool acts on for the selected layer: its pixels (a paint layer) or its mask (any other, or when the mask is chosen). */
    function paintTarget(l) { return l.type === 'paint' && target !== 'mask' ? 'pix' : 'mask'; }
    /**
     * Lay what was painted (strokeBuf, in the bitmap's own pixels) onto the bitmap: on top of how the bitmap was
     * before the stroke, only inside the selection, at the stroke's opacity; erase: it takes away instead.
     */
    function lay(st, erase, alpha, whole) {
      const c = st.c, x = c.getContext('2d'), w = c.width, hgt = c.height;
      let s = strokeBuf;
      if (selc && !whole) {
        s = scratch(1, w, hgt);
        const sx = s.getContext('2d');
        sx.drawImage(strokeBuf, 0, 0);
        sx.globalCompositeOperation = 'destination-in'; sx.setTransform(st.m); sx.imageSmoothingQuality = 'high'; sx.drawImage(selc, 0, 0, doc.w, doc.h);
        sx.setTransform(1, 0, 0, 1, 0, 0); sx.globalCompositeOperation = 'source-over';
      }
      x.setTransform(1, 0, 0, 1, 0, 0); x.globalAlpha = 1; x.globalCompositeOperation = 'source-over';
      x.clearRect(0, 0, w, hgt);
      if (st.before) x.drawImage(st.before, 0, 0, w, hgt); else if (st.kind === 'mask') { x.fillStyle = '#fff'; x.fillRect(0, 0, w, hgt); }
      x.globalAlpha = alpha; x.globalCompositeOperation = erase ? 'destination-out' : 'source-over';
      x.drawImage(s, 0, 0);
      x.globalAlpha = 1; x.globalCompositeOperation = 'source-over';
    }
    /**
     * A paint layer that does not cover the picture (something pasted, a layer that was moved, turned or resized)
     * is given pixels for the whole picture before it is painted on: looking the same, lying straight, and with
     * room everywhere — otherwise paint outside its old box would have nowhere to go.
     */
    function spread(l) {
      if (l.type !== 'paint') return;
      if (l.w === doc.w && l.h === doc.h && Math.abs(l.x - doc.w / 2) < 0.01 && Math.abs(l.y - doc.h / 2) < 0.01 && (l.scale || 1) === 1 && !(l.rot || 0) && !l.flipH && !l.flipV) return;
      for (const [key, edge] of [['pix', PAINT_EDGE], ['mask', MASK_EDGE]]) {
        const b = l[key] && bits.get(l[key].id);
        if (!b) continue;
        // as fine as the layer's own pixels were on the picture, and at least as fine as a new layer would be
        const dens = Math.min(1, b.width / Math.max(1, l.w * (l.scale || 1))), f = Math.min(1, Math.max(edge / Math.max(doc.w, doc.h), dens));
        const c = blank(doc.w * f, doc.h * f), x = c.getContext('2d'), k = c.width / doc.w;
        if (key === 'mask') { x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height); x.globalCompositeOperation = 'destination-out'; place(x, l, k); x.fillRect(0, 0, l.w, l.h); x.globalCompositeOperation = 'source-over'; }
        place(x, l, k); x.imageSmoothingQuality = 'high'; x.drawImage(b, 0, 0, l.w, l.h); x.setTransform(1, 0, 0, 1, 0, 0);
        old.push(l[key].id);
        const id = Cat.uid('k'); bits.set(id, c); l[key] = { id };
      }
      Object.assign(l, { x: doc.w / 2, y: doc.h / 2, w: doc.w, h: doc.h, scale: 1, rot: 0, flipH: false, flipV: false });
    }
    /** Start changing the selected layer with a painting tool. Returns the stroke's state, or null (with a word why). */
    function beginPaint(eraser, forceMask) {
      const l = sel();
      if (!l) { UI.toast('Select a layer first — or make one to paint on with Layer → New Layer', 'circle-info'); return null; }
      if (l.locked) { UI.toast('This layer is locked', 'lock'); return null; }
      const kind = forceMask ? 'mask' : paintTarget(l);
      if (kind === 'pix') spread(l);
      // on pixels the brush lays colour and the eraser takes it away; on a mask a dark colour hides and a light one reveals
      const col = eraser ? bg : fg, erase = kind === 'pix' ? !!eraser : lum(col) < 0.5;
      const [c, before] = fork(l, kind);
      scratch(0, c.width, c.height);
      return { l, c, before, kind, erase, color: kind === 'pix' ? fg : '#ffffff', m: docToBits(l, c) };
    }
    function dab(st, x, y) {
      const p = st.m.transformPoint(new DOMPoint(x, y)), f = st.c.width / st.l.w, r = Math.max(0.5, brush.size / 2 / (st.l.scale || 1) * f);
      const g = strokeBuf.getContext('2d'), grad = g.createRadialGradient(p.x, p.y, r * Math.min(0.98, brush.hard / 100), p.x, p.y, r);
      grad.addColorStop(0, rgba(st.color, 1)); grad.addColorStop(1, rgba(st.color, 0));
      g.fillStyle = grad; g.beginPath(); g.arc(p.x, p.y, r, 0, Math.PI * 2); g.fill();
    }
    /** One stroke through points of the document (what the brush does as the pointer moves). */
    function strokeThrough(pts, eraser) {
      const st = beginPaint(eraser);
      if (!st) return false;
      const step = Math.max(1, brush.size * 0.12);
      dab(st, pts[0][0], pts[0][1]);
      for (let i = 1; i < pts.length; i++) { const dx = pts[i][0] - pts[i - 1][0], dy = pts[i][1] - pts[i - 1][1], n = Math.max(1, Math.floor(Math.hypot(dx, dy) / step)); for (let j = 1; j <= n; j++) dab(st, pts[i - 1][0] + dx * j / n, pts[i - 1][1] + dy * j / n); }
      lay(st, st.erase, brush.opacity / 100);
      commit(eraser ? 'Eraser' : 'Brush'); renderLayers(); redraw();
      return true;
    }
    /** Fill the selection (or everything) of the selected layer with a colour. */
    function fillWith(color, alpha) {
      if (!doc) return;
      const st = beginPaint(false);
      if (!st) return;
      const g = strokeBuf.getContext('2d');
      g.fillStyle = st.kind === 'pix' ? color : '#ffffff'; g.fillRect(0, 0, st.c.width, st.c.height);
      lay(st, st.kind === 'pix' ? false : lum(color) < 0.5, alpha == null ? 1 : alpha);
      commit('Fill'); renderLayers(); redraw();
    }
    function bucketAt(x, y) {
      const st = beginPaint(false);
      if (!st) return;
      const c = st.c, W = c.width, H = c.height, p = st.m.transformPoint(new DOMPoint(x, y)), px = Math.floor(p.x), py = Math.floor(p.y);
      const g = strokeBuf.getContext('2d');
      if (px >= 0 && py >= 0 && px < W && py < H) {
        const d = c.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, W, H).data, hit = flood(d, W, H, px, py, opt.tol, !opt.contig), col = rgb(st.color);
        const img = new ImageData(W, H), o = img.data;
        for (let q = 0; q < hit.length; q++) if (hit[q]) { const i = q * 4; o[i] = col[0]; o[i + 1] = col[1]; o[i + 2] = col[2]; o[i + 3] = 255; }
        g.putImageData(img, 0, 0);
      }
      lay(st, st.erase, brush.opacity / 100);
      commit('Paint bucket'); renderLayers(); redraw();
    }
    function gradientFromTo(a, b) {
      const st = beginPaint(false);
      if (!st) return;
      const p0 = st.m.transformPoint(new DOMPoint(a[0], a[1])), p1 = st.m.transformPoint(new DOMPoint(b[0], b[1])), g = strokeBuf.getContext('2d');
      const grad = g.createLinearGradient(p0.x, p0.y, p1.x, p1.y);
      if (st.kind === 'pix') { grad.addColorStop(0, fg); grad.addColorStop(1, opt.gradAlpha ? rgba(fg, 0) : bg); }
      else { grad.addColorStop(0, 'rgba(255,255,255,1)'); grad.addColorStop(1, 'rgba(255,255,255,0)'); }      // on a mask: hidden at the start, fading to shown
      g.fillStyle = grad; g.fillRect(0, 0, st.c.width, st.c.height);
      lay(st, st.kind === 'mask', brush.opacity / 100);
      commit('Gradient'); renderLayers(); redraw();
    }
    /** Delete: with a selection its part goes — pixels on a paint layer, hidden by the mask on any other; without one the layer goes. */
    function clearSelection() {
      const l = sel();
      if (!l) return;
      if (!selc) return removeLayer(l);
      const st = beginPaint(true, l.type !== 'paint');
      if (!st) return;
      const g = strokeBuf.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, st.c.width, st.c.height);
      lay(st, true, 1);
      commit('Clear'); renderLayers(); redraw();
    }
    /** Ctrl+J with a selection: the selected part of the layer on a new layer of its own. */
    function layerViaCopy() {
      const l = sel();
      if (!l) return Promise.resolve();
      if (!selc) { duplicate(l); return Promise.resolve(); }
      return busy('Layer via copy…', async () => {
        const c = await rasterize(doc, (x) => x === l, null, null, false);
        if (!c) return;
        const x = c.getContext('2d'); x.globalCompositeOperation = 'destination-in'; x.imageSmoothingQuality = 'high'; x.drawImage(selc, 0, 0, doc.w, doc.h); x.globalCompositeOperation = 'source-over';
        addPaint(l.name + ' copy', c, true); commit('Layer via copy'); renderAll();
      });
    }

    /* ---------------- pixels to work on; the picture at full size ---------------- */
    /**
     * Start changing pixels: on the selected layer when it is one that holds pixels, otherwise on a new layer above
     * it (photos, text and fills are not painted into — what is added lies on a layer of its own and can be removed).
     */
    function beginPixels(name) {
      const l = sel();
      if (l && l.locked) { UI.toast('This layer is locked', 'lock'); return null; }
      if (!l || l.type !== 'paint') addPaint(name, null, true);
      target = 'pix';
      return beginPaint(false);
    }
    /** The whole picture at the composition's own size (the preview itself when the composition is no larger than it). */
    async function fullPicture() {
      draw();
      if (comp.width === doc.w && comp.height === doc.h) { const c = blank(doc.w, doc.h); c.getContext('2d').drawImage(comp, 0, 0); return c; }
      return rasterize(doc, null);
    }
    const alphaOf = (c) => c.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, c.width, c.height).data;

    /* ---------------- content-aware fill ---------------- */
    /**
     * Fill a hole with material made from what surrounds it (js/fillworker.js). mask: a canvas of the preview's size
     * whose alpha says where the hole is — the selection when left out. The result goes onto the selected paint
     * layer, or onto a new layer above a photo, so the photo itself stays as it is.
     * engine 'ai': the fill model makes the material up (js/enhance.js; its file is downloaded the first time) —
     * it invents what could be there, where the other engine copies what is around.
     */
    async function contentFill(mask, label, engine) {
      if (!doc) return;
      const ai = engine === 'ai';
      if (ai ? !(PJ.Enhance && PJ.Enhance.available()) : !(PJ.Fill && PJ.Fill.inpaint)) return UI.toast(ai ? 'AI fill is not available in this version of the app' : 'Content-aware fill is not part of this version', 'circle-info');
      const mk = mask || selc;
      if (!mk) return UI.toast('Select what should be filled first — or paint over it with the spot healing brush (J)', 'circle-info');
      if (ai && !(await PJ.Enhance.ensure('inpaint'))) return;
      return busy(ai ? 'AI fill…' : 'Content-aware fill…', async () => {
        const W = mk.width, H = mk.height, md = alphaOf(mk), ks = doc.w / W;
        let x0 = W, y0 = H, x1 = -1, y1 = -1;
        for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (md[(y * W + x) * 4 + 3] >= 100) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
        if (x1 < 0) return;
        // the hole with room around it to take material from, in the composition's pixels
        const hw = (x1 - x0 + 1) * ks, hh = (y1 - y0 + 1) * ks, room = Math.max(hw, hh) * 0.9 + 48 * ks;
        const rx = Math.max(0, Math.floor(x0 * ks - room)), ry = Math.max(0, Math.floor(y0 * ks - room)), rw = Math.min(doc.w, Math.ceil((x1 + 1) * ks + room)) - rx, rh = Math.min(doc.h, Math.ceil((y1 + 1) * ks + room)) - ry;
        const full = await fullPicture();
        if (!full) return;
        // (the model was made for 512 × 512 pictures: the piece is brought to that size for it, and back afterwards)
        const k = Math.min(1, 1024 / Math.max(rw, rh)), pw = ai ? 512 : Math.max(8, Math.round(rw * k)), ph = ai ? 512 : Math.max(8, Math.round(rh * k));
        const part = blank(pw, ph), px = part.getContext('2d', { willReadFrequently: true });
        px.imageSmoothingQuality = 'high'; px.drawImage(full, rx, ry, rw, rh, 0, 0, pw, ph);
        const d = px.getImageData(0, 0, pw, ph).data;
        const ms = blank(pw, ph), mx = ms.getContext('2d', { willReadFrequently: true });
        mx.drawImage(mk, rx / ks, ry / ks, rw / ks, rh / ks, 0, 0, pw, ph);
        const ma = mx.getImageData(0, 0, pw, ph).data, hole = new Uint8Array(pw * ph), rgb = new Uint8Array(pw * ph * 3);
        let n = 0;
        // (filled a little past the hole's edge, so that the blend at the edge never shows what was there)
        for (let y = 0; y < ph; y++) for (let x = 0; x < pw; x++) {
          const i = y * pw + x; rgb[i * 3] = d[i * 4]; rgb[i * 3 + 1] = d[i * 4 + 1]; rgb[i * 3 + 2] = d[i * 4 + 2];
          if (ma[i * 4 + 3] < 40) continue;
          for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) { const xx = x + dx, yy = y + dy; if (xx >= 0 && yy >= 0 && xx < pw && yy < ph && !hole[yy * pw + xx]) { hole[yy * pw + xx] = 1; n++; } }
        }
        if (n >= pw * ph * 0.7) throw new Error('That area is too large to fill from what is left around it');
        const shape = new ImageData(pw, ph);
        for (let i = 0; i < hole.length; i++) if (hole[i]) shape.data[i * 4 + 3] = 255;
        const img = new ImageData(pw, ph);
        if (ai) {
          const made = await PJ.Enhance.inpaint({ width: pw, height: ph, data: d }, hole);
          img.data.set(made.data); PJ.Enhance.release();
        } else {
          const out = await PJ.Fill.inpaint({ w: pw, h: ph, rgb, mask: hole });
          for (let i = 0; i < pw * ph; i++) { img.data[i * 4] = out[i * 3]; img.data[i * 4 + 1] = out[i * 3 + 1]; img.data[i * 4 + 2] = out[i * 3 + 2]; img.data[i * 4 + 3] = 255; }
        }
        const piece = blank(pw, ph), pc = piece.getContext('2d'); pc.putImageData(img, 0, 0);
        const edge = blank(pw, ph); edge.getContext('2d').putImageData(shape, 0, 0);
        pc.globalCompositeOperation = 'destination-in'; pc.filter = 'blur(1.2px)'; pc.drawImage(edge, 0, 0); pc.filter = 'none'; pc.globalCompositeOperation = 'source-over';
        const st = beginPixels(ai ? 'AI fill' : 'Content-aware fill');
        if (!st) return;
        const g = strokeBuf.getContext('2d');
        g.setTransform(st.m); g.imageSmoothingQuality = 'high'; g.drawImage(piece, rx, ry, rw, rh); g.setTransform(1, 0, 0, 1, 0, 0);
        lay(st, false, 1, true);
        commit(label || (ai ? 'AI fill' : 'Content-aware fill')); renderAll();
      });
    }
    /** A stroke of the brush's width through points of the document, as a mask of the preview's size. */
    function strokeMask(pts, width) {
      const c = selCanvasSize(), k = c.width / doc.w, x = c.getContext('2d');
      x.strokeStyle = '#fff'; x.fillStyle = '#fff'; x.lineWidth = Math.max(2, width * k); x.lineCap = 'round'; x.lineJoin = 'round';
      if (pts.length === 1) { x.beginPath(); x.arc(pts[0][0] * k, pts[0][1] * k, Math.max(1, width * k / 2), 0, Math.PI * 2); x.fill(); }
      else { x.beginPath(); pts.forEach((p, i) => i ? x.lineTo(p[0] * k, p[1] * k) : x.moveTo(p[0] * k, p[1] * k)); x.stroke(); }
      return c;
    }
    function selCanvasSize() { const k = Math.min(1, PREVIEW / Math.max(doc.w, doc.h)); return blank(Math.max(1, Math.round(doc.w * k)), Math.max(1, Math.round(doc.h * k))); }
    /** Spot healing: what was painted over is filled in from its surroundings. */
    const healStroke = (pts, engine) => contentFill(strokeMask(pts, brush.size), 'Spot healing', engine || (opt.healAI ? 'ai' : ''));

    /* ---------------- clone stamp ---------------- */
    /** Alt-click: this is where the stamp copies from (the whole picture as it is now, at full size). */
    function setCloneSource(x, y) {
      return busy('Clone stamp: taking the picture to copy from…', async () => {
        const pic = await fullPicture();
        if (!pic) return;
        cloneSrc = { x, y, pic };
        UI.toast('The clone stamp copies from here — now paint where it should go', 'stamp');
      });
    }
    function stampDab(d, x, y) {
      const st = d.st, p = st.m.transformPoint(new DOMPoint(x, y)), f = st.c.width / st.l.w, r = Math.max(1, brush.size / 2 / (st.l.scale || 1) * f), n = Math.ceil(r * 2) + 2;
      if (!dabC) dabC = blank(n, n);
      if (dabC.width < n || dabC.height < n) { dabC.width = n; dabC.height = n; }
      const g = dabC.getContext('2d');
      g.setTransform(1, 0, 0, 1, 0, 0); g.globalCompositeOperation = 'source-over'; g.clearRect(0, 0, dabC.width, dabC.height);
      // the picture, moved so that the place copied from lies under the brush
      g.setTransform(new DOMMatrix().translate(-(p.x - r - 1), -(p.y - r - 1)).multiply(st.m).translate(-d.off[0], -d.off[1]));
      g.imageSmoothingQuality = 'high'; g.drawImage(cloneSrc.pic, 0, 0, doc.w, doc.h);
      g.setTransform(1, 0, 0, 1, 0, 0); g.globalCompositeOperation = 'destination-in';
      const grad = g.createRadialGradient(r + 1, r + 1, r * Math.min(0.98, brush.hard / 100), r + 1, r + 1, r);
      grad.addColorStop(0, 'rgba(0,0,0,1)'); grad.addColorStop(1, 'rgba(0,0,0,0)');
      g.fillStyle = grad; g.fillRect(0, 0, n, n); g.globalCompositeOperation = 'source-over';
      strokeBuf.getContext('2d').drawImage(dabC, 0, 0, n, n, p.x - r - 1, p.y - r - 1, n, n);
    }
    /** A whole clone-stamp stroke: from: the place copied from, pts: where it is painted (the first point lines up with from). */
    async function stampStroke(from, pts) {
      await setCloneSource(from[0], from[1]);
      const st = beginPixels('Clone');
      if (!st || !cloneSrc) return;
      const d = { st, off: [cloneSrc.x - pts[0][0], cloneSrc.y - pts[0][1]] }, step = Math.max(1, brush.size * 0.2);
      stampDab(d, pts[0][0], pts[0][1]);
      for (let i = 1; i < pts.length; i++) { const dx = pts[i][0] - pts[i - 1][0], dy = pts[i][1] - pts[i - 1][1], n = Math.max(1, Math.floor(Math.hypot(dx, dy) / step)); for (let j = 1; j <= n; j++) stampDab(d, pts[i - 1][0] + dx * j / n, pts[i - 1][1] + dy * j / n); }
      lay(st, false, brush.opacity / 100);
      commit('Clone stamp'); renderAll();
    }

    /* ---------------- copy, cut, paste ---------------- */
    /** Copy the selected part (or all) of the layer — merged: of the whole picture. Kept inside the app. */
    function copySel(merged, cut) {
      const l = sel();
      if (!doc || (!l && !merged)) return Promise.resolve();
      return busy('Copying…', async () => {
        const c = await rasterize(doc, merged ? null : (x) => x === l, null, null, merged ? undefined : false);
        if (!c) return;
        const b = selectionBox() || [0, 0, doc.w, doc.h];
        if (selc) { const x = c.getContext('2d'); x.globalCompositeOperation = 'destination-in'; x.imageSmoothingQuality = 'high'; x.drawImage(selc, 0, 0, doc.w, doc.h); x.globalCompositeOperation = 'source-over'; }
        const out = blank(b[2], b[3]); out.getContext('2d').drawImage(c, b[0], b[1], b[2], b[3], 0, 0, b[2], b[3]);
        clip = { c: out, x: b[0] + b[2] / 2, y: b[1] + b[3] / 2 };
        if (cut && !merged) clearSelection();
        UI.toast(cut ? 'Cut' : merged ? 'Copied (merged)' : 'Copied', 'copy');
      });
    }
    function paste() {
      if (!doc) return;
      if (!clip) return UI.toast('Nothing has been copied yet (Ctrl+C copies the selection)', 'circle-info');
      const l = base('paint', 'Pasted'), c = blank(clip.c.width, clip.c.height);
      c.getContext('2d').drawImage(clip.c, 0, 0);
      const id = Cat.uid('k'); bits.set(id, c); l.pix = { id };
      l.w = c.width; l.h = c.height; l.x = Math.min(doc.w, Math.max(0, clip.x)); l.y = Math.min(doc.h, Math.max(0, clip.y));
      target = 'pix'; dropSelection();
      push(l, false, 'Paste');
    }

    /* ---------------- changing the selection; an outline along it ---------------- */
    /** The selection grown (px > 0) or shrunk (px < 0) by so many pixels of the composition, as a new canvas. */
    function grown(src, px) {
      const k = src.width / doc.w, r = Math.max(0.5, Math.abs(px) * k), w = src.width, hgt = src.height;
      const c = blank(w, hgt), x = c.getContext('2d', { willReadFrequently: true });
      // blurred, then cut at a low level (grows by about two blur widths) or a high one (shrinks by as much)
      x.filter = `blur(${(r / 2).toFixed(2)}px)`; x.drawImage(src, 0, 0); x.filter = 'none';
      const img = x.getImageData(0, 0, w, hgt), a = img.data, cut = px > 0 ? 6 : 249;
      for (let i = 3; i < a.length; i += 4) { const on = a[i] >= cut; a[i - 3] = a[i - 2] = a[i - 1] = 255; a[i] = on ? 255 : 0; }
      x.putImageData(img, 0, 0);
      const soft = blank(w, hgt), sx = soft.getContext('2d'); sx.filter = 'blur(0.6px)'; sx.drawImage(c, 0, 0);
      return soft;
    }
    function modifySelection(kind, px) {
      if (!selc || !(px > 0)) return;
      if (kind === 'feather') { const c = blank(selc.width, selc.height), x = c.getContext('2d'); x.filter = `blur(${(px * selc.width / doc.w).toFixed(2)}px)`; x.drawImage(selc, 0, 0); selc = c; }
      else selc = grown(selc, kind === 'expand' ? px : -px);
      selectionChanged();
    }
    async function askModify(kind) {
      if (!selc) return UI.toast('There is no selection', 'circle-info');
      const title = { expand: 'Expand the selection by (pixels)', contract: 'Contract the selection by (pixels)', feather: 'Feather the selection by (pixels)' }[kind];
      const v = await UI.prompt(title, String(Math.max(2, Math.round(Math.max(doc.w, doc.h) / 400))));
      const px = parseFloat(v);
      if (px > 0) modifySelection(kind, px);
    }
    /** Edit → Stroke: a line of the foreground colour along the selection's outline, so many pixels wide. */
    function strokeSelection(width) {
      if (!doc || !selc) { UI.toast('Select something first', 'circle-info'); return; }
      const w = Math.max(1, width), ring = grown(selc, w / 2), rx = ring.getContext('2d');
      rx.filter = 'none'; rx.globalCompositeOperation = 'destination-out'; rx.drawImage(grown(selc, -w / 2), 0, 0); rx.globalCompositeOperation = 'source-over';
      const st = beginPixels('Stroke');
      if (!st) return;
      const g = strokeBuf.getContext('2d');
      g.fillStyle = fg; g.fillRect(0, 0, st.c.width, st.c.height);
      g.globalCompositeOperation = 'destination-in'; g.setTransform(st.m); g.imageSmoothingQuality = 'high'; g.drawImage(ring, 0, 0, doc.w, doc.h); g.setTransform(1, 0, 0, 1, 0, 0); g.globalCompositeOperation = 'source-over';
      lay(st, false, 1, true);
      commit('Stroke'); renderAll();
    }
    async function askStroke() {
      if (!selc) return UI.toast('Select something first', 'circle-info');
      const v = await UI.prompt('Stroke the selection: width of the line (pixels)', String(Math.max(2, Math.round(Math.max(doc.w, doc.h) / 300))));
      if (parseFloat(v) > 0) strokeSelection(parseFloat(v));
    }
    /** Edit → Fill…: what to fill the selection (or the layer) with. */
    function fillDialog() {
      if (!doc) return;
      const canAi = !!(PJ.Enhance && PJ.Enhance.available());
      const what = h('select', null, h('option', { value: 'fg' }, 'Foreground colour'), h('option', { value: 'bg' }, 'Background colour'), selc ? h('option', { value: 'aware' }, 'Content-aware (copied from the surroundings)') : null,
        selc && canAi ? h('option', { value: 'ai' }, 'Content-aware (made up by the AI model)') : null,
        h('option', { value: '#000000' }, 'Black'), h('option', { value: '#808080' }, '50% grey'), h('option', { value: '#ffffff' }, 'White'));
      what.value = selc ? 'aware' : 'fg';
      const op = h('input', { type: 'number', min: 1, max: 100, value: 100, style: { width: '80px' } }); op.addEventListener('keydown', e => e.stopPropagation());
      const field = (label, c) => h('label', { class: 'field' }, h('span', null, label), c);
      UI.modal({
        title: 'Fill', icon: 'fill-drip',
        body: h('div', { class: 'form-grid' }, field('Contents', what), field('Opacity %', op)),
        buttons: [{ label: 'Cancel' }, { label: 'OK', primary: true, onClick: () => {
          const v = what.value, a = Math.max(0.01, Math.min(1, (+op.value || 100) / 100));
          if (v === 'aware') contentFill(); else if (v === 'ai') contentFill(null, null, 'ai'); else fillWith(v === 'fg' ? fg : v === 'bg' ? bg : v, a);
        } }]
      });
    }

    /* ---------------- the whole picture: turned, mirrored, resized ---------------- */
    function rotateCanvas(cw) {
      if (!doc) return;
      const W = doc.w, H = doc.h;
      for (const l of doc.layers) { const x = l.x, y = l.y; if (cw) { l.x = H - y; l.y = x; } else { l.x = y; l.y = W - x; } l.rot = ((((l.rot || 0) + (cw ? 90 : -90)) % 360) + 540) % 360 - 180; }
      doc.w = H; doc.h = W;
      dropSelection(); cloneSrc = null; commit(cw ? 'Rotate 90° clockwise' : 'Rotate 90° counter-clockwise'); fit(); renderAll();
    }
    function flipCanvas(horizontal) {
      if (!doc) return;
      for (const l of doc.layers) { if (horizontal) { l.x = doc.w - l.x; l.flipH = !l.flipH; } else { l.y = doc.h - l.y; l.flipV = !l.flipV; } l.rot = -(l.rot || 0); }
      dropSelection(); cloneSrc = null; commit(horizontal ? 'Flip canvas horizontal' : 'Flip canvas vertical'); renderAll();
    }
    /** Image → Image Size: everything larger or smaller by one factor. */
    function resizeImage(f) {
      if (!doc || !(f > 0) || f === 1) return;
      f = Math.min(f, MAX_EDGE / Math.max(doc.w, doc.h));
      const w = Math.max(16, Math.round(doc.w * f)), hgt = Math.max(16, Math.round(doc.h * f)), fx = w / doc.w, fy = hgt / doc.h;
      for (const l of doc.layers) { l.x *= fx; l.y *= fy; if (whole(l) && !(l.rot || 0)) { l.w = w; l.h = hgt; } else l.scale = (l.scale || 1) * fx; }
      doc.w = w; doc.h = hgt;
      dropSelection(); cloneSrc = null; commit('Image size'); fit(); renderAll();
    }
    function imageSize() {
      if (!doc) return;
      const wi = h('input', { type: 'number', min: 16, max: MAX_EDGE, value: doc.w, style: { width: '90px' } }), hgi = h('input', { type: 'number', min: 16, max: MAX_EDGE, value: doc.h, style: { width: '90px' } }), ratio = doc.w / doc.h;
      wi.addEventListener('input', () => { hgi.value = Math.round((+wi.value || doc.w) / ratio); }); hgi.addEventListener('input', () => { wi.value = Math.round((+hgi.value || doc.h) * ratio); });
      [wi, hgi].forEach(i => i.addEventListener('keydown', e => e.stopPropagation()));
      UI.modal({
        title: 'Image size', icon: 'up-right-and-down-left-from-center',
        body: h('div', { style: { lineHeight: 1.6 } }, h('div', { class: 'row', style: { gap: '8px' } }, wi, h('span', { class: 'muted' }, '×'), hgi, h('span', { class: 'muted' }, 'pixels')),
          h('p', { class: 'muted', style: { maxWidth: '380px' } }, 'Every layer is made larger or smaller with the picture. Photo layers are drawn again from the photo at the new size, so nothing is lost by going down and up again; painted layers keep the pixels they have. For a larger picture with new detail drawn in, use Export → Enlarge 2× with AI upscaling.')),
        buttons: [{ label: 'Cancel' }, { label: 'Apply', primary: true, onClick: () => resizeImage((+wi.value || doc.w) / doc.w) }]
      });
    }

    /* ---------------- right-click ---------------- */
    let pop = null;
    function closePop() { if (pop) { pop.remove(); pop = null; document.removeEventListener('pointerdown', popOutside, true); } }
    function popOutside(e) { if (pop && !pop.contains(e.target)) closePop(); }
    /** The brush's size, hardness and opacity, at the pointer (right-click with a painting tool). */
    function brushPopover(cx, cy) {
      closePop();
      const o = tool === 'quick' ? quick : brush, lim = Math.max(400, Math.round(Math.max(doc.w, doc.h) / 2));
      const sl = (label, obj, key, min, max) => UI.slider({ label, min, max, def: obj[key], value: obj[key], signed: false, onInput: (v) => { obj[key] = v; renderOptions(); drawOverlay(); } }).el;
      pop = h('div', { class: 'ly-pop' }, sl('Size', o, 'size', 1, lim), tool === 'quick' ? null : sl('Hardness', brush, 'hard', 0, 100), tool === 'quick' || tool === 'heal' ? null : sl('Opacity', brush, 'opacity', 1, 100));
      document.body.appendChild(pop);
      const r = pop.getBoundingClientRect();
      pop.style.left = Math.max(6, Math.min(cx, innerWidth - r.width - 6)) + 'px'; pop.style.top = Math.max(6, Math.min(cy, innerHeight - r.height - 6)) + 'px';
      setTimeout(() => document.addEventListener('pointerdown', popOutside, true), 0);
    }
    /** What a right-click on the picture offers: with a selection what can be done with it, otherwise the layer under the pointer. */
    function contextItems() {
      const M = menus(), find = (menu, starts) => M[menu].find(it => it !== '-' && it.label.startsWith(starts)), l = sel();
      const items = selc
        ? [find('Select', 'Deselect'), find('Select', 'Inverse'), '-', find('Edit', 'Fill…'), M.Edit.find(it => it !== '-' && it.label === 'Content-Aware Fill'), find('Edit', 'Content-Aware Fill (AI'), find('Edit', 'Stroke'), '-', find('Layer', 'Layer via Copy'), find('Edit', 'Copy'), find('Edit', 'Cut'), find('Edit', 'Paste'), '-',
          find('Layer', 'Add Mask'), find('Image', 'Crop to Selection'), '-', find('Select', 'Expand'), find('Select', 'Contract'), find('Select', 'Feather')]
        : [find('Edit', 'Paste'), find('Select', 'All'), find('Select', 'Subject'), '-', find('Layer', 'Layer Style'), find('Layer', 'Duplicate Layer'), find('Layer', 'Delete Layer'), find('Layer', 'Rasterize Layer'),
          l && l.type === 'photo' ? { label: 'Edit in Develop', action: () => app.openDevelop(l.photo) } : null, '-', find('Layer', 'Bring Forward'), find('Layer', 'Send Backward'), find('Layer', 'Merge Down')];
      return items.filter(Boolean);
    }

    /* ---------------- masks ---------------- */
    function addMask(l, fromSelection) {
      if (!l) return;
      const [c] = fork(l, 'mask'), x = c.getContext('2d');
      if (fromSelection && selc) { x.clearRect(0, 0, c.width, c.height); x.setTransform(docToBits(l, c)); x.imageSmoothingQuality = 'high'; x.drawImage(selc, 0, 0, doc.w, doc.h); x.setTransform(1, 0, 0, 1, 0, 0); }
      target = 'mask';
      commit(fromSelection && selc ? 'Mask from selection' : 'Add mask'); renderAll();
    }
    async function subjectMask(l) {
      const p = l && l.type === 'photo' && Cat.get(l.photo);
      if (!p || !PJ.AIMask || !PJ.AIMask.probability) return UI.toast('Select a photo layer first', 'circle-info');
      UI.activity('Finding the subject…', null);
      try {
        const res = await E.render(p, P.clone(p.settings), 'draft', {}, 0);
        if (!res) throw new Error('The photo could not be rendered');
        const prob = await PJ.AIMask.probability('subject', res);
        if (!prob.found) throw new Error('No clear subject was found in this photo');
        const [c] = fork(l, 'mask'), x = c.getContext('2d');
        x.clearRect(0, 0, c.width, c.height); x.drawImage(alphaFromProb(prob, c.width, c.height), 0, 0);
        commit('Cut out subject'); renderAll();
      } catch (e) { UI.toast(String(e && e.message || e), 'triangle-exclamation'); }
      UI.activity('');
    }
    function invertMask(l) {
      const m = maskOf(l);
      if (!m) return;
      const [c] = fork(l, 'mask'), x = c.getContext('2d');
      x.clearRect(0, 0, c.width, c.height); x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height);
      x.globalCompositeOperation = 'destination-out'; x.drawImage(m, 0, 0, c.width, c.height); x.globalCompositeOperation = 'source-over';
      commit('Invert mask'); renderLayers(); redraw();
    }
    function dropMask(l) { delete l.mask; if (target === 'mask') target = 'pix'; commit('Delete mask'); renderAll(); }

    /* ---------------- layer styles ---------------- */
    const FX0 = () => ({ shadow: { on: false, color: '#000000', opacity: 60, angle: 135, dist: 12, blur: 12 }, glow: { on: false, color: '#ffffaa', opacity: 75, size: 16 }, stroke: { on: false, color: '#ffffff', size: 4 }, overlay: { on: false, color: '#e5534b', opacity: 100 } });
    function styleDialog(l) {
      if (!l || l.type === 'adjust') return UI.toast('Select a layer that shows something first', 'circle-info');
      const before = JSON.stringify(l.fx || null);
      const fx = l.fx = Object.assign(FX0(), l.fx || {});
      const reach = Math.max(40, Math.round(Math.max(doc.w, doc.h) / 20));
      const col = (o) => { const c = h('input', { type: 'color', value: o.color, style: { width: '40px', height: '22px', padding: 0, border: 0, background: 'none' } }); c.addEventListener('input', () => { o.color = c.value; redraw(); }); return c; };
      const sl = (o, key, label, min, max) => UI.slider({ label, min, max, def: o[key], value: o[key], signed: false, onInput: (v) => { o[key] = v; redraw(); } }).el;
      const part = (o, title, ...rows) => {
        const box = h('div', { class: 'fx-rows' }, rows);
        const chk = UI.checkbox(title, o.on, (v) => { o.on = v; box.style.display = v ? '' : 'none'; redraw(); });
        box.style.display = o.on ? '' : 'none';
        return h('div', { class: 'fx-part' }, h('div', { class: 'row', style: { gap: '10px' } }, chk.el, h('span', { class: 'spacer' }), col(o)), box);
      };
      let kept = false;
      UI.modal({
        title: `Layer style — ${l.name}`, icon: 'wand-magic-sparkles',
        body: h('div', { style: { width: '380px' } },
          part(fx.shadow, 'Drop shadow', sl(fx.shadow, 'opacity', 'Opacity', 0, 100), sl(fx.shadow, 'angle', 'Angle °', 0, 360), sl(fx.shadow, 'dist', 'Distance', 0, reach), sl(fx.shadow, 'blur', 'Size', 0, reach)),
          part(fx.glow, 'Outer glow', sl(fx.glow, 'opacity', 'Opacity', 0, 100), sl(fx.glow, 'size', 'Size', 0, reach)),
          part(fx.stroke, 'Outline', sl(fx.stroke, 'size', 'Width', 1, Math.round(reach / 2))),
          part(fx.overlay, 'Colour overlay', sl(fx.overlay, 'opacity', 'Opacity', 0, 100))),
        buttons: [{ label: 'Cancel' }, { label: 'OK', primary: true, onClick: () => { kept = true; } }],
        onClose: () => { if (!kept) { l.fx = JSON.parse(before); if (!l.fx) delete l.fx; } else commit('Layer style'); renderAll(); }
      });
      redraw();
    }
    /** Set a layer's style without the dialog: { shadow: {…}, stroke: {…}, … } — each part given is switched on. */
    function setStyle(l, parts) {
      const fx = l.fx = Object.assign(FX0(), l.fx || {});
      for (const k of Object.keys(parts)) fx[k] = Object.assign({}, fx[k], parts[k], { on: parts[k].on !== false });
      commit('Layer style'); renderAll();
    }

    /* ---------------- view ---------------- */
    const vp = () => { const r = el.getBoundingClientRect(); return [Math.max(1, r.width), Math.max(1, r.height)]; };
    const PAL = 40;        // the tool palette's width: the picture is fitted beside it
    function fit() {
      if (!doc) return;
      const [vw, vh] = vp();
      view.zoom = Math.min((vw - PAL - 48) / doc.w, (vh - 48) / doc.h);
      view.ox = PAL + (vw - PAL - doc.w * view.zoom) / 2; view.oy = (vh - doc.h * view.zoom) / 2; view.fit = true;
      redraw(); syncBars();
    }
    function zoomTo(z, sx, sy) {
      const [vw, vh] = vp(); if (sx == null) { sx = (vw + PAL) / 2; sy = vh / 2; }
      const dx = (sx - view.ox) / view.zoom, dy = (sy - view.oy) / view.zoom;
      view.zoom = Math.max(0.02, Math.min(16, z)); view.fit = false;
      view.ox = sx - dx * view.zoom; view.oy = sy - dy * view.zoom;
      redraw(); syncBars();
    }
    const toDoc = (sx, sy) => [(sx - view.ox) / view.zoom, (sy - view.oy) / view.zoom];
    const toScreen = (x, y) => [x * view.zoom + view.ox, y * view.zoom + view.oy];

    let raf = 0;
    function redraw() { if (!shown || raf) return; raf = requestAnimationFrame(() => { raf = 0; draw(); }); }
    function draw() {
      const dpr = window.devicePixelRatio || 1, [vw, vh] = vp();
      for (const c of [cv, ov]) { const w = Math.round(vw * dpr), hh = Math.round(vh * dpr); if (c.width !== w || c.height !== hh) { c.width = w; c.height = hh; c.style.width = vw + 'px'; c.style.height = vh + 'px'; } }
      const ctx = cv.getContext('2d');
      ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, cv.width, cv.height);
      hint.classList.toggle('hidden', !!doc); palette.classList.toggle('hidden', !doc);
      if (!doc) { drawOverlay(); return; }
      for (const l of doc.layers) loadBits(l);
      const k = Math.min(1, PREVIEW / Math.max(doc.w, doc.h)), cw = Math.max(1, Math.round(doc.w * k)), ch = Math.max(1, Math.round(doc.h * k));
      if (!comp) comp = Dec.makeCanvas(cw, ch);
      if (comp.width !== cw || comp.height !== ch) { comp.width = cw; comp.height = ch; }
      compose(comp, doc, cw / doc.w, srcOf, maskOf);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const x = view.ox, y = view.oy, w = doc.w * view.zoom, hgt = doc.h * view.zoom;
      ctx.save(); ctx.beginPath(); ctx.rect(x, y, w, hgt); ctx.clip();
      ctx.fillStyle = '#c8c8c8'; ctx.fillRect(x, y, w, hgt); ctx.fillStyle = '#ffffff';
      for (let j = 0; j * 10 < hgt; j++) for (let i = j % 2; i * 10 < w; i += 2) ctx.fillRect(x + i * 10, y + j * 10, 10, 10);
      ctx.restore();
      ctx.imageSmoothingQuality = 'high'; ctx.imageSmoothingEnabled = view.zoom * (doc.w / cw) < 3;
      ctx.drawImage(comp, x, y, w, hgt);
      if ([...sources.values()].some(s => s.loading)) {
        ctx.font = '11px system-ui, sans-serif'; ctx.textBaseline = 'bottom'; ctx.textAlign = 'left';
        const t = 'Developing photos…', tw = ctx.measureText(t).width;
        ctx.fillStyle = 'rgba(0,0,0,.6)'; ctx.fillRect(PAL + 10, vh - 30, tw + 14, 20); ctx.fillStyle = '#ccc'; ctx.fillText(t, PAL + 17, vh - 14);
      }
      drawOverlay();
    }
    let hover = null, rubber = null, antsSheet = null, stripes = null;
    function handles(l) {
      const c = corners(l).map(p => toScreen(p[0], p[1]));
      const top = [(c[0][0] + c[1][0]) / 2, (c[0][1] + c[1][1]) / 2], a = (l.rot || 0) * Math.PI / 180;
      return { c, knob: [top[0] + Math.sin(a) * 26, top[1] - Math.cos(a) * 26], top };
    }
    function drawOverlay() {
      const dpr = window.devicePixelRatio || 1, ctx = ov.getContext('2d');
      ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, ov.width, ov.height); ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      if (!doc) return;
      const l = sel();
      // the selection's moving outline: its edge, shown through black and white stripes that walk
      if (ants && ov.width > 1) {
        if (!stripes) stripes = Dec.makeCanvas(8, 8);
        const sx = stripes.getContext('2d'); sx.fillStyle = '#fff'; sx.fillRect(0, 0, 8, 8); sx.fillStyle = '#000';
        for (let i = 0; i < 8; i++) for (let j = 0; j < 8; j++) if (((i + j + antsPhase) & 7) < 4) sx.fillRect(i, j, 1, 1);
        if (!antsSheet) antsSheet = Dec.makeCanvas(ov.width, ov.height);
        if (antsSheet.width !== ov.width || antsSheet.height !== ov.height) { antsSheet.width = ov.width; antsSheet.height = ov.height; }
        const ax = antsSheet.getContext('2d');
        ax.setTransform(1, 0, 0, 1, 0, 0); ax.globalCompositeOperation = 'source-over'; ax.clearRect(0, 0, antsSheet.width, antsSheet.height);
        ax.imageSmoothingEnabled = false;
        // (the edge is drawn one screen pixel to each side as well, so that it stays visible when the picture is shown small)
        for (const [dx, dy] of [[0, 0], [1, 0], [0, 1]]) ax.drawImage(ants, (view.ox + dx) * dpr, (view.oy + dy) * dpr, doc.w * view.zoom * dpr, doc.h * view.zoom * dpr);
        ax.globalCompositeOperation = 'source-in'; ax.fillStyle = ax.createPattern(stripes, 'repeat'); ax.fillRect(0, 0, antsSheet.width, antsSheet.height);
        ctx.save(); ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.drawImage(antsSheet, 0, 0); ctx.restore();
      }
      if (rubber && rubber.kind === 'healpath') {
        ctx.strokeStyle = 'rgba(255,70,70,.45)'; ctx.lineWidth = Math.max(2, rubber.w); ctx.lineCap = 'round'; ctx.lineJoin = 'round';
        ctx.beginPath(); rubber.pts.forEach((p, i) => i ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1]));
        if (rubber.pts.length === 1) ctx.lineTo(rubber.pts[0][0] + 0.01, rubber.pts[0][1]);
        ctx.stroke(); ctx.lineCap = 'butt';
      } else if (rubber) {
        ctx.strokeStyle = '#fff'; ctx.lineWidth = 1; ctx.setLineDash([4, 4]);
        ctx.beginPath();
        if (rubber.kind === 'marquee') ctx.rect(rubber.a[0], rubber.a[1], rubber.b[0] - rubber.a[0], rubber.b[1] - rubber.a[1]);
        else if (rubber.kind === 'ellipse') ctx.ellipse((rubber.a[0] + rubber.b[0]) / 2, (rubber.a[1] + rubber.b[1]) / 2, Math.abs(rubber.b[0] - rubber.a[0]) / 2, Math.abs(rubber.b[1] - rubber.a[1]) / 2, 0, 0, Math.PI * 2);
        else if (rubber.kind === 'gradient') { ctx.moveTo(rubber.a[0], rubber.a[1]); ctx.lineTo(rubber.b[0], rubber.b[1]); }
        else rubber.pts.forEach((p, i) => i ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1]));
        ctx.stroke(); ctx.strokeStyle = '#000'; ctx.lineDashOffset = 4; ctx.stroke(); ctx.setLineDash([]); ctx.lineDashOffset = 0;
      }
      if (l && tool === 'move' && !whole(l)) {
        const hd = handles(l);
        ctx.strokeStyle = '#4f8ff7'; ctx.lineWidth = 1.5;
        ctx.beginPath(); hd.c.forEach((p, i) => i ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1])); ctx.closePath(); ctx.stroke();
        ctx.beginPath(); ctx.moveTo(hd.top[0], hd.top[1]); ctx.lineTo(hd.knob[0], hd.knob[1]); ctx.stroke();
        ctx.fillStyle = '#fff';
        for (const p of hd.c) { ctx.fillRect(p[0] - 4.5, p[1] - 4.5, 9, 9); ctx.strokeRect(p[0] - 4.5, p[1] - 4.5, 9, 9); }
        ctx.beginPath(); ctx.arc(hd.knob[0], hd.knob[1], 5.5, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      }
      if (tool === 'stamp' && cloneSrc) { const s = toScreen(cloneSrc.x, cloneSrc.y); ctx.strokeStyle = '#fff'; ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(s[0] - 7, s[1]); ctx.lineTo(s[0] + 7, s[1]); ctx.moveTo(s[0], s[1] - 7); ctx.lineTo(s[0], s[1] + 7); ctx.stroke(); }
      if (SIZED.includes(tool) && hover) {
        const r = (tool === 'quick' ? quick.size : brush.size) * view.zoom / 2;
        if (tool === 'quick') { ctx.fillStyle = '#fff'; ctx.strokeStyle = '#000'; ctx.lineWidth = 2.5; ctx.font = '600 13px sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; const s = hover[2] ? '−' : '+'; ctx.strokeText(s, hover[0], hover[1]); ctx.fillText(s, hover[0], hover[1]); }
        ctx.strokeStyle = 'rgba(255,255,255,.95)'; ctx.lineWidth = 1; ctx.beginPath(); ctx.arc(hover[0], hover[1], r, 0, Math.PI * 2); ctx.stroke();
        ctx.strokeStyle = 'rgba(0,0,0,.7)'; ctx.beginPath(); ctx.arc(hover[0], hover[1], r + 1, 0, Math.PI * 2); ctx.stroke();
      }
    }

    /* ---------------- pointer ---------------- */
    function pick(x, y) {
      for (let i = doc.layers.length - 1; i >= 0; i--) {
        const l = doc.layers[i];
        if (l.visible === false || whole(l)) continue;
        const [u, v] = toLayer(l, x, y);
        if (u >= 0 && v >= 0 && u <= l.w && v <= l.h) return l;
      }
      return null;
    }
    let drag = null, spaceDown = false;
    const local = (e) => { const r = el.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
    const modeOf = (e) => e.shiftKey ? 'add' : e.altKey ? 'sub' : 'new';
    function pickColor(x, y, toBg) {
      if (!comp) return;
      const px = Math.floor(x * comp.width / doc.w), py = Math.floor(y * comp.height / doc.h);
      if (px < 0 || py < 0 || px >= comp.width || py >= comp.height) return;
      const d = comp.getContext('2d', { willReadFrequently: true }).getImageData(px, py, 1, 1).data;
      setColors(toBg ? fg : hex2(d[0], d[1], d[2]), toBg ? hex2(d[0], d[1], d[2]) : bg);
    }
    el.addEventListener('pointerdown', (e) => {
      if (!doc || e.target.closest('.ly-tools')) return;
      el.focus();
      const [sx, sy] = local(e), [x, y] = toDoc(sx, sy);
      try { el.setPointerCapture(e.pointerId); } catch (_) { }
      if (e.button === 1 || spaceDown || tool === 'hand') { drag = { kind: 'pan', sx, sy, ox: view.ox, oy: view.oy }; return; }
      if (e.button !== 0) return;
      let l = sel();
      if (tool === 'zoom') return zoomTo(view.zoom * (e.altKey ? 0.5 : 2), sx, sy);
      if (tool === 'eyedropper') { drag = { kind: 'pickColor' }; return pickColor(x, y, e.altKey); }
      if (tool === 'text') { const hit = pick(x, y); if (hit && hit.type === 'text') { selId = hit.id; renderAll(); } else { addText([x, y]); setTimeout(() => { const ta = right.querySelector('textarea'); if (ta) { ta.focus(); ta.select(); } }, 50); } return; }
      if (tool === 'wand') return wandAt(x, y, modeOf(e));
      if (tool === 'quick') { const q = quickBegin(e.altKey); drag = { kind: 'quick', q }; quickMove(q, x, y); quickShow(q, false); return; }
      if (tool === 'bucket') return bucketAt(x, y);
      if (tool === 'marquee' || tool === 'ellipse') { drag = { kind: tool, a: [x, y], mode: modeOf(e) }; rubber = { kind: tool, a: [sx, sy], b: [sx, sy] }; return; }
      if (tool === 'lasso') { drag = { kind: 'lasso', pts: [[x, y]], mode: modeOf(e) }; rubber = { kind: 'lasso', pts: [[sx, sy]] }; return; }
      if (tool === 'gradient') { drag = { kind: 'gradient', a: [x, y] }; rubber = { kind: 'gradient', a: [sx, sy], b: [sx, sy] }; return; }
      if (tool === 'heal') { drag = { kind: 'heal', pts: [[x, y]] }; rubber = { kind: 'healpath', pts: [[sx, sy]], w: brush.size * view.zoom }; drawOverlay(); return; }
      if (tool === 'stamp') {
        if (e.altKey) { setCloneSource(x, y); return; }
        if (!cloneSrc) { UI.toast('Alt-click the place to copy from first', 'circle-info'); return; }
        const st = beginPixels('Clone');
        if (!st) return;
        drag = { kind: 'stamp', st, l: st.l, off: [cloneSrc.x - x, cloneSrc.y - y], last: [x, y] };
        stampDab(drag, x, y); lay(st, false, brush.opacity / 100); redraw();
        return;
      }
      if (tool === 'brush' || tool === 'eraser') {
        const st = beginPaint(tool === 'eraser');
        if (!st) return;
        drag = { kind: 'paint', st, l: st.l, eraser: tool === 'eraser', last: [x, y] };
        dab(st, x, y); lay(st, st.erase, brush.opacity / 100); redraw();
        return;
      }
      // the move tool
      if (l && !whole(l) && !l.locked) {
        const hd = handles(l), near = (p) => Math.hypot(p[0] - sx, p[1] - sy) < 10;
        if (near(hd.knob)) { drag = { kind: 'rotate', l, a0: Math.atan2(y - l.y, x - l.x), rot: l.rot || 0 }; return; }
        if (hd.c.some(near)) { drag = { kind: 'scale', l, d0: Math.hypot(x - l.x, y - l.y) || 1, s0: l.scale }; return; }
      }
      const hit = pick(x, y);
      if (hit && hit !== l) { selId = hit.id; l = hit; renderLayers(); renderProps(); }
      if (hit && !hit.locked) drag = { kind: 'move', l, x, y, lx: l.x, ly: l.y };
      redraw();
    });
    el.addEventListener('pointermove', (e) => {
      const [sx, sy] = local(e), [x, y] = toDoc(sx, sy);
      if (SIZED.includes(tool)) { hover = [sx, sy, e.altKey]; if (!drag) drawOverlay(); }
      if (!drag) return;
      if (drag.kind === 'heal') { drag.pts.push([x, y]); rubber.pts.push([sx, sy]); drawOverlay(); return; }
      if (drag.kind === 'stamp') {
        const step = Math.max(1, brush.size * 0.2), dx = x - drag.last[0], dy = y - drag.last[1], n = Math.floor(Math.hypot(dx, dy) / step);
        for (let i = 1; i <= n; i++) stampDab(drag, drag.last[0] + dx * i / n, drag.last[1] + dy * i / n);
        if (n) { drag.last = [x, y]; lay(drag.st, false, brush.opacity / 100); redraw(); }
        return;
      }
      if (drag.kind === 'quick') { if (quickMove(drag.q, x, y)) quickShow(drag.q, false); return; }
      const l = drag.l;
      if (drag.kind === 'pan') { view.ox = drag.ox + sx - drag.sx; view.oy = drag.oy + sy - drag.sy; view.fit = false; }
      else if (drag.kind === 'pickColor') pickColor(x, y, e.altKey);
      else if (drag.kind === 'marquee' || drag.kind === 'ellipse') { let bx = x, by = y; if (e.shiftKey && drag.mode === 'new') { const s = Math.max(Math.abs(x - drag.a[0]), Math.abs(y - drag.a[1])); bx = drag.a[0] + Math.sign(x - drag.a[0]) * s; by = drag.a[1] + Math.sign(y - drag.a[1]) * s; } drag.b = [bx, by]; rubber.b = toScreen(bx, by); drawOverlay(); return; }
      else if (drag.kind === 'lasso') { drag.pts.push([x, y]); rubber.pts.push([sx, sy]); drawOverlay(); return; }
      else if (drag.kind === 'gradient') { drag.b = [x, y]; rubber.b = [sx, sy]; drawOverlay(); return; }
      else if (drag.kind === 'move') { l.x = drag.lx + x - drag.x; l.y = drag.ly + y - drag.y; if (e.shiftKey) { if (Math.abs(x - drag.x) > Math.abs(y - drag.y)) l.y = drag.ly; else l.x = drag.lx; } }
      else if (drag.kind === 'scale') l.scale = Math.max(0.01, drag.s0 * Math.hypot(x - l.x, y - l.y) / drag.d0);
      else if (drag.kind === 'rotate') { let r = drag.rot + (Math.atan2(y - l.y, x - l.x) - drag.a0) * 180 / Math.PI; if (e.shiftKey) r = Math.round(r / 15) * 15; l.rot = ((r % 360) + 540) % 360 - 180; }
      else if (drag.kind === 'paint') {
        const step = Math.max(1, brush.size * 0.12), dx = x - drag.last[0], dy = y - drag.last[1], n = Math.floor(Math.hypot(dx, dy) / step);
        for (let i = 1; i <= n; i++) dab(drag.st, drag.last[0] + dx * i / n, drag.last[1] + dy * i / n);
        if (n) { drag.last = [x, y]; lay(drag.st, drag.st.erase, brush.opacity / 100); }
      }
      redraw();
    });
    const end = () => {
      if (!drag) return;
      const d = drag; drag = null; rubber = null;
      if (d.kind === 'quick') quickShow(d.q, true);
      else if (d.kind === 'heal') healStroke(d.pts);
      else if (d.kind === 'stamp') { commit('Clone stamp'); renderAll(); }
      else if (d.kind === 'paint') { commit(d.eraser ? 'Eraser' : 'Brush'); renderLayers(); }
      else if (d.kind === 'marquee' || d.kind === 'ellipse') {
        const b = d.b || d.a, x0 = Math.min(d.a[0], b[0]), y0 = Math.min(d.a[1], b[1]), w = Math.abs(b[0] - d.a[0]), hgt = Math.abs(b[1] - d.a[1]);
        if (w < 2 || hgt < 2) { if (d.mode === 'new') dropSelection(); }
        else select((x) => { if (d.kind === 'marquee') x.fillRect(x0, y0, w, hgt); else { x.beginPath(); x.ellipse(x0 + w / 2, y0 + hgt / 2, w / 2, hgt / 2, 0, 0, Math.PI * 2); x.fill(); } }, d.mode);
      } else if (d.kind === 'lasso') {
        if (d.pts.length > 2) select((x) => { x.beginPath(); d.pts.forEach((p, i) => i ? x.lineTo(p[0], p[1]) : x.moveTo(p[0], p[1])); x.closePath(); x.fill(); }, d.mode);
        else if (d.mode === 'new') dropSelection();
      } else if (d.kind === 'gradient') { if (d.b && Math.hypot(d.b[0] - d.a[0], d.b[1] - d.a[1]) > 2) gradientFromTo(d.a, d.b); }
      else if (d.kind === 'move') { commit('Move'); renderProps(); }
      else if (d.kind === 'scale' || d.kind === 'rotate') { commit('Transform'); renderProps(); }
      redraw(); drawOverlay();
    };
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
    el.addEventListener('pointerleave', () => { hover = null; drawOverlay(); });
    el.addEventListener('wheel', (e) => {
      if (!doc) return;
      e.preventDefault();
      const [sx, sy] = local(e);
      zoomTo(view.zoom * Math.pow(1.0018, -e.deltaY * (e.deltaMode === 1 ? 30 : 1)), sx, sy);
    }, { passive: false });
    el.addEventListener('dblclick', (e) => { if (!doc || e.target.closest('.ly-tools')) return; const [sx, sy] = local(e), l = pick(...toDoc(sx, sy)); if (l && l.type === 'photo' && tool === 'move') app.openDevelop(l.photo); });
    el.addEventListener('contextmenu', (e) => {
      if (!doc || e.target.closest('.ly-tools')) return;
      e.preventDefault();
      if (SIZED.includes(tool)) return brushPopover(e.clientX, e.clientY);
      const [sx, sy] = local(e), hit = pick(...toDoc(sx, sy));
      if (hit && hit !== sel() && !selc) { selId = hit.id; renderLayers(); renderProps(); redraw(); }
      UI.menu(e.clientX, e.clientY, contextItems());
    });
    el.addEventListener('dragover', (e) => { if (e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('application/x-pj-ids')) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } });
    el.addEventListener('drop', (e) => {
      let ids = [];
      try { ids = JSON.parse(e.dataTransfer.getData('application/x-pj-ids') || '[]'); } catch (_) { }
      const ps = ids.map(id => Cat.get(id)).filter(p => p && p.kind !== 'video');
      if (!ps.length) return;
      e.preventDefault();
      if (!doc) { newFromPhotos(ps); return; }
      const at = toDoc(...local(e));
      for (const p of ps) addPhoto(p, true, at);
      commit('Add photo'); renderAll();
    });
    new ResizeObserver(() => { if (shown) { if (view.fit) fit(); else redraw(); } }).observe(el);

    /* ---------------- colours ---------------- */
    function setColors(f, b) {
      fg = f; bg = b; Cat.setPref('layers.fg', fg); Cat.setPref('layers.bg', bg);
      fgEl.value = fg; bgEl.value = bg;
      renderColor();
    }

    /* ---------------- keys and menus ---------------- */
    function addSelectedPhotos() { const ps = app.selectedPhotos().filter(p => p.kind !== 'video'); if (!ps.length) return UI.toast('Select photos in the filmstrip first', 'circle-info'); ps.forEach(p => addPhoto(p, true)); commit('Add photo'); renderAll(); }
    /** What the menus offer. */
    function menus() {
      const l = sel(), has = !!doc, hasSel = !!selc;
      return {
        File: [
          { label: 'New…', key: 'Ctrl+N', action: newBlank },
          { label: 'New from Selected Photos', action: () => newFromPhotos(app.selectedPhotos()) },
          '-',
          { label: 'Export…', key: 'Ctrl+Shift+E', disabled: !has, action: () => exportDialog() },
          { label: 'Rename…', disabled: !has, action: async () => { const n = await UI.prompt('Rename composition', doc.name); if (n) { doc.name = n; commit('Rename'); renderAll(); } } },
          { label: 'Delete Composition…', disabled: !has, action: () => removeDoc(doc) }],
        Edit: [
          { label: 'Undo', key: 'Ctrl+Z', disabled: hi <= 0, action: doUndo }, { label: 'Redo', key: 'Ctrl+Shift+Z', disabled: hi >= hist.length - 1, action: doRedo },
          '-',
          { label: 'Cut', key: 'Ctrl+X', disabled: !l, action: () => copySel(false, true) }, { label: 'Copy', key: 'Ctrl+C', disabled: !l, action: () => copySel(false) },
          { label: 'Copy Merged', key: 'Ctrl+Shift+C', disabled: !has, action: () => copySel(true) }, { label: 'Paste', key: 'Ctrl+V', disabled: !has || !clip, action: paste },
          '-',
          { label: 'Fill…', key: 'Shift+F5', disabled: !has, action: fillDialog },
          { label: 'Content-Aware Fill', key: 'Shift+Backspace', disabled: !hasSel, action: () => contentFill() },
          { label: 'Content-Aware Fill (AI model)', disabled: !hasSel || !(PJ.Enhance && PJ.Enhance.available()), action: () => contentFill(null, null, 'ai') },
          { label: 'Stroke…', disabled: !hasSel, action: askStroke },
          { label: 'Fill with Foreground Colour', key: 'Alt+Backspace', disabled: !l, action: () => fillWith(fg) },
          { label: 'Fill with Background Colour', key: 'Ctrl+Backspace', disabled: !l, action: () => fillWith(bg) },
          { label: hasSel ? 'Clear the Selected Part' : 'Delete Layer', key: 'Del', disabled: !l, action: clearSelection }],
        Image: [
          { label: 'Image Size…', disabled: !has, action: imageSize },
          { label: 'Canvas Size…', disabled: !has, action: canvasSize },
          '-',
          { label: 'Rotate 90° Clockwise', disabled: !has, action: () => rotateCanvas(true) }, { label: 'Rotate 90° Counter-clockwise', disabled: !has, action: () => rotateCanvas(false) },
          { label: 'Flip Canvas Horizontal', disabled: !has, action: () => flipCanvas(true) }, { label: 'Flip Canvas Vertical', disabled: !has, action: () => flipCanvas(false) },
          '-',
          { label: 'Crop to Selection', disabled: !hasSel, action: cropToSelection },
          '-',
          { label: 'Flatten Image', disabled: !has, action: flatten }],
        Layer: [
          { label: 'New Layer', key: 'Ctrl+Shift+N', disabled: !has, action: () => addPaint() },
          { label: 'New Layer from Selected Photos', disabled: !has, action: addSelectedPhotos },
          { label: 'New Colour Fill', disabled: !has, action: addFill },
          { label: 'New Text', disabled: !has, action: () => addText() },
          { label: hasSel ? 'Layer via Copy' : 'Duplicate Layer', key: 'Ctrl+J', disabled: !l, action: layerViaCopy },
          { label: 'Delete Layer', disabled: !l, action: () => removeLayer(l) },
          '-',
          { label: 'Layer Style…', disabled: !l || l.type === 'adjust', action: () => styleDialog(l) },
          { label: hasSel ? 'Add Mask from Selection' : 'Add Mask', disabled: !l, action: () => addMask(l, true) },
          { label: 'Cut out Subject (mask)', disabled: !l || l.type !== 'photo', action: () => subjectMask(l) },
          { label: 'Rasterize Layer', disabled: !l || l.type === 'paint' || l.type === 'adjust', action: () => rasterizeLayer(l) },
          '-',
          { label: 'Bring Forward', key: 'Ctrl+]', disabled: !l, action: () => move(l, 1) }, { label: 'Send Backward', key: 'Ctrl+[', disabled: !l, action: () => move(l, -1) },
          '-',
          { label: 'Merge Down', key: 'Ctrl+E', disabled: !l, action: mergeDown },
          { label: 'Stamp Visible', key: 'Ctrl+Alt+Shift+E', disabled: !has, action: stampVisible },
          { label: 'Flatten Image', disabled: !has, action: flatten }],
        Select: [
          { label: 'All', key: 'Ctrl+A', disabled: !has, action: selectAll }, { label: 'Deselect', key: 'Ctrl+D', disabled: !hasSel, action: dropSelection },
          { label: 'Inverse', key: 'Ctrl+Shift+I', disabled: !has, action: selectInverse },
          '-',
          { label: 'Subject', disabled: !has || !(PJ.AIMask && PJ.AIMask.probability), action: selectSubject },
          '-',
          { label: 'Expand…', disabled: !hasSel, action: () => askModify('expand') }, { label: 'Contract…', disabled: !hasSel, action: () => askModify('contract') }, { label: 'Feather…', disabled: !hasSel, action: () => askModify('feather') }]
      };
    }
    const TOOLKEYS = { v: 'move', m: 'marquee', l: 'lasso', j: 'heal', s: 'stamp', w: 'quick', i: 'eyedropper', b: 'brush', e: 'eraser', g: 'bucket', t: 'text', h: 'hand', z: 'zoom' };
    function onKey(e) {
      const k = e.key, kl = k.toLowerCase(), mod = e.ctrlKey || e.metaKey, l = sel();
      if (k === ' ') { spaceDown = true; return true; }
      if (mod) {
        if (kl === 'z') { e.shiftKey ? doRedo() : doUndo(); return true; }
        if (kl === 'y') { doRedo(); return true; }
        if (kl === 'a') { selectAll(); return true; }
        if (kl === 'c') { copySel(e.shiftKey); return true; }
        if (kl === 'x') { copySel(false, true); return true; }
        if (kl === 'v') { paste(); return true; }
        if (kl === 'd') { dropSelection(); return true; }
        if (kl === 'i' && e.shiftKey) { selectInverse(); return true; }
        if (kl === 'j' && l) { layerViaCopy(); return true; }
        if (kl === 'e' && e.shiftKey && e.altKey) { stampVisible(); return true; }
        if (kl === 'e' && e.shiftKey) { exportDialog(); return true; }
        if (kl === 'e' && l) { mergeDown(); return true; }
        if (kl === 'n' && e.shiftKey) { if (doc) addPaint(); return true; }
        if (kl === 'n') { newBlank(); return true; }
        if (k === ']' && l) { move(l, 1); return true; }
        if (k === '[' && l) { move(l, -1); return true; }
        if (k === 'Backspace' && l) { fillWith(bg); return true; }
        if (k === '0') { fit(); return true; }
        if (k === '1') { zoomTo(1); return true; }
        if (k === '=' || k === '+') { zoomTo(view.zoom * 1.5); return true; }
        if (k === '-') { zoomTo(view.zoom / 1.5); return true; }
        return false;
      }
      if (e.altKey && k === 'Backspace' && l) { fillWith(fg); return true; }
      if (e.shiftKey && (k === 'F5' || k === 'Backspace')) { if (k === 'F5') fillDialog(); else contentFill(); return true; }
      if (e.shiftKey && kl === 'm') { setTool('ellipse'); return true; }
      if (e.shiftKey && kl === 'g') { setTool('gradient'); return true; }
      if (e.shiftKey && kl === 'w') { setTool('wand'); return true; }
      if (TOOLKEYS[kl] && !e.altKey) { setTool(TOOLKEYS[kl]); return true; }
      if (kl === 'x') { setColors(bg, fg); return true; }
      if (kl === 'd') { setColors('#000000', '#ffffff'); return true; }
      if (k === 'Escape' && pop) { closePop(); return true; }
      if (k === '[' || k === ']') { const o = tool === 'quick' ? quick : brush; o.size = Math.max(1, Math.min(4000, Math.round(o.size * (k === ']' ? 1.25 : 0.8)))); renderOptions(); drawOverlay(); return true; }
      if (/^[0-9]$/.test(k) && PAINTS.includes(tool)) { brush.opacity = k === '0' ? 100 : +k * 10; renderOptions(); return true; }
      if (/^[0-9]$/.test(k) && l && tool === 'move') { l.opacity = k === '0' ? 100 : +k * 10; commit('Opacity'); renderLayers(); redraw(); return true; }
      if ((k === 'Delete' || k === 'Backspace') && l) { clearSelection(); return true; }
      if (k.startsWith('Arrow') && l && !whole(l) && !l.locked) {
        const s = e.shiftKey ? 10 : 1;
        if (k === 'ArrowLeft') l.x -= s; if (k === 'ArrowRight') l.x += s; if (k === 'ArrowUp') l.y -= s; if (k === 'ArrowDown') l.y += s;
        commit('Nudge'); redraw(); return true;
      }
      if (k === 'Escape') { if (selc) dropSelection(); else if (tool !== 'move') setTool('move'); return true; }
      return false;
    }
    window.addEventListener('keyup', (e) => { if (e.key === ' ') spaceDown = false; });
    function setTool(t) {
      tool = t;
      el.dataset.tool = t;
      renderPalette(); renderOptions(); syncBars(); redraw(); drawOverlay();
    }

    /* ---------------- tool palette, options bar, menus ---------------- */
    const fgEl = h('input', { type: 'color', value: fg, title: 'Foreground colour (the brush paints with it)' }), bgEl = h('input', { type: 'color', value: bg, title: 'Background colour' });
    fgEl.addEventListener('input', () => setColors(fgEl.value, bg)); bgEl.addEventListener('input', () => setColors(fg, bgEl.value));
    const swatchBox = h('div', { class: 'ly-colors' }, bgEl, fgEl,
      h('button', { class: 'ly-swap', title: 'Switch the two colours (X)', onclick: () => setColors(bg, fg) }, icon('rotate')),
      h('button', { class: 'ly-reset', title: 'Black and white (D)', onclick: () => setColors('#000000', '#ffffff') }, icon('circle-half-stroke')));
    function renderPalette() {
      palette.replaceChildren(...TOOLS.map(([id, ic, tip]) => {
        const b = h('button', { class: tool === id ? 'on' : '', title: tip, dataset: { tool: id } }, icon(ic));
        b.addEventListener('click', () => setTool(id));
        return b;
      }), h('div', { class: 'ly-tsep' }), swatchBox);
    }
    const menuBar = h('div', { class: 'ly-menus' }, ['File', 'Edit', 'Image', 'Layer', 'Select'].map(name => {
      const b = h('button', null, name);
      b.addEventListener('click', () => { const r = b.getBoundingClientRect(); UI.menu(r.left, r.bottom + 2, menus()[name]); });
      return b;
    }));
    const optBar = h('div', { class: 'ly-opts row' });
    topbar.append(menuBar, h('span', { class: 'sep' }), optBar);
    function renderOptions() {
      const num = (label, obj, key, min, max, tip, unit) => {
        const i = h('input', { type: 'number', min, max, value: obj[key], title: tip || '' });
        i.addEventListener('input', () => { obj[key] = Math.max(min, Math.min(max, +i.value || 0)); drawOverlay(); });
        i.addEventListener('keydown', e => e.stopPropagation());
        return h('label', { class: 'ly-opt' }, label, i, unit ? h('span', { class: 'muted' }, unit) : null);
      };
      const t = TOOLS.find(x => x[0] === tool) || TOOLS[0];
      const items = [h('span', { class: 'ly-tname' }, icon(t[1]), ' ', t[2].replace(/ \(.*$/, '').replace(/:.*$/, ''))];
      const l = sel();
      if (tool === 'brush' || tool === 'eraser') {
        items.push(num('Size', brush, 'size', 1, 4000, 'Brush size in pixels of the composition ([ and ])', 'px'), num('Hardness', brush, 'hard', 0, 100, 'How firm the edge of the brush is', '%'), num('Opacity', brush, 'opacity', 1, 100, 'How much one stroke lays down (number keys: 5 = 50%)', '%'));
        if (l) items.push(h('span', { class: 'muted ly-what' }, l.type === 'paint' && target !== 'mask' ? `paints on “${l.name}”` : `paints the mask of “${l.name}”: dark hides, light reveals`));
      } else if (tool === 'stamp') {
        items.push(num('Size', brush, 'size', 1, 4000, 'Brush size in pixels of the composition ([ and ])', 'px'), num('Hardness', brush, 'hard', 0, 100, '', '%'), num('Opacity', brush, 'opacity', 1, 100, '', '%'),
          h('span', { class: 'muted ly-what' }, cloneSrc ? 'paint to copy from the marked place — Alt-click sets another' : 'Alt-click the place to copy from, then paint'));
      } else if (tool === 'heal') {
        items.push(num('Size', brush, 'size', 1, 4000, 'Brush size in pixels of the composition ([ and ])', 'px'),
          PJ.Enhance && PJ.Enhance.available() ? UI.checkbox('AI model', opt.healAI, (v) => { opt.healAI = v; Cat.setPref('layers.healAI', v); }).el : null,
          h('span', { class: 'muted ly-what' }, 'paint over what should go: it is filled in from its surroundings, on a layer of its own above a photo'));
      } else if (tool === 'quick') {
        items.push(num('Size', quick, 'size', 4, 2000, 'Brush size in pixels of the composition ([ and ])', 'px'), num('Tolerance', opt, 'tol', 0, 255, 'How far the selection spreads into colours unlike those under the brush'),
          UI.checkbox('Refine edges', opt.refine, (v) => { opt.refine = v; }).el, h('span', { class: 'muted ly-what' }, 'brush over what to select — Alt takes away'));
      } else if (tool === 'bucket' || tool === 'wand') {
        items.push(num('Tolerance', opt, 'tol', 0, 255, 'How different a colour may be and still count as the same'), UI.checkbox('Contiguous', opt.contig, (v) => { opt.contig = v; }).el);
        if (tool === 'wand') items.push(UI.checkbox('Refine edges', opt.refine, (v) => { opt.refine = v; }).el, UI.checkbox('Fill holes', opt.holes, (v) => { opt.holes = v; }).el, h('span', { class: 'muted ly-what' }, 'Shift adds, Alt takes away'));
        if (tool === 'bucket') items.push(num('Opacity', brush, 'opacity', 1, 100, '', '%'));
      } else if (tool === 'gradient') {
        items.push(UI.checkbox('Foreground to transparent', opt.gradAlpha, (v) => { opt.gradAlpha = v; }).el, num('Opacity', brush, 'opacity', 1, 100, '', '%'), h('span', { class: 'muted ly-what' }, 'drag across the picture'));
      } else if (tool === 'marquee' || tool === 'ellipse' || tool === 'lasso') {
        items.push(num('Feather', opt, 'feather', 0, 500, 'How soft the edge of the next selection is', 'px'), h('span', { class: 'muted ly-what' }, 'Shift adds, Alt takes away'));
      } else if (tool === 'move') items.push(h('span', { class: 'muted ly-what' }, 'drag a layer; a corner resizes, the knob turns (Shift: steps of 15°)'));
      else if (tool === 'eyedropper') items.push(h('span', { class: 'muted ly-what' }, 'click a colour — Alt-click sets the background colour'));
      else if (tool === 'text') items.push(h('span', { class: 'muted ly-what' }, 'click where the text goes, then type it on the right'));
      optBar.replaceChildren(...items);
    }

    /* ---------------- panels ---------------- */
    const historyList = h('div', { class: 'ly-hist' });
    const historyPanel = h('div', { class: 'panel' }, h('div', { class: 'ph' }, icon('clock-rotate-left'), h('span', null, 'History')), h('div', { class: 'pb' }, historyList));
    function renderHistory() {
      historyList.replaceChildren(...(hist.length ? hist.map((e, i) => {
        const it = h('div', { class: 'ly-hrow' + (i === hi ? ' on' : i > hi ? ' later' : '') }, e.label);
        it.addEventListener('click', () => goto(i));
        return it;
      }) : [h('div', { class: 'muted' }, 'Nothing yet.')]));
      const on = historyList.querySelector('.on'); if (on) historyList.scrollTop = Math.max(0, on.offsetTop - historyList.clientHeight + on.offsetHeight + 4);
    }
    function renderLeft() {
      const list = comps();
      left.replaceChildren(
        h('div', { class: 'panel' }, h('div', { class: 'ph' }, icon('layer-group'), h('span', null, 'Compositions')),
          h('div', { class: 'pb' },
            h('div', { class: 'btnrow', style: { marginBottom: '8px', marginTop: 0 } },
              h('button', { class: 'btn sm primary', title: 'A new composition from the photos selected in the filmstrip: the first gives it its size', onclick: () => newFromPhotos(app.selectedPhotos()) }, icon('images'), 'From selection'),
              h('button', { class: 'btn sm', title: UI.keys('A blank composition (Ctrl+N)'), onclick: () => newBlank() }, icon('plus'), 'Blank…')),
            list.length ? h('div', { class: 'mask-list' }, list.slice().reverse().map(d => {
              const item = h('div', { class: 'mask-item' + (d === doc ? ' on' : ''), title: 'Double-click to rename' },
                h('span', { class: 'mi-ic' }, icon('layer-group')),
                h('span', { class: 'mi-n' }, d.name, h('span', { class: 'muted small' }, `  ${d.w} × ${d.h}`)),
                h('button', { title: 'Delete this composition', onclick: (e) => { e.stopPropagation(); removeDoc(d); } }, icon('trash-can')));
              item.addEventListener('click', () => { if (d !== doc) open(d); });
              item.addEventListener('dblclick', async () => { const n = await UI.prompt('Rename composition', d.name); if (n) { d.name = n; if (d === doc) commit('Rename'); else Cat.scheduleSave(); renderAll(); } });
              return item;
            })) : h('div', { class: 'muted', style: { lineHeight: 1.5 } }, 'No compositions yet. Select photos in the filmstrip below and press From selection, or drag photos onto the middle.'))),
        historyPanel,
        h('div', { class: 'panel' }, h('div', { class: 'ph' }, icon('circle-info'), h('span', null, 'Keys')),
          h('div', { class: 'pb muted ly-keys' },
            ...[['V', 'move'], ['M', 'select a rectangle'], ['L', 'lasso'], ['W', 'quick selection'], [UI.keys('Shift+W'), 'magic wand'], ['B / E', 'brush / eraser'], ['J / S', 'spot healing / clone stamp'], ['G', 'paint bucket'], ['T', 'text'], ['I', 'eyedropper'], ['X / D', 'switch colours / black and white'], ['[ ]', 'brush size'],
              [UI.keys('Ctrl+D'), 'deselect'], [UI.keys('Ctrl+J'), 'copy to a new layer'], [UI.keys('Ctrl+E'), 'merge down'], [UI.keys('Alt+Backspace'), 'fill'], ['Space', 'move the view']].map(([k, t]) => h('div', null, h('b', null, k), ' ', t)))));
    }
    const colorPane = h('div', { class: 'toolpane ly-colorpane' }), propsPane = h('div', { class: 'toolpane' }), layersPane = h('div', { class: 'toolpane ly-layers' });
    function renderColor() {
      const sw = (c) => { const b = h('button', { class: 'ly-swatch', title: c + ' — click: foreground, Alt-click: background', style: { background: c } }); b.addEventListener('click', (e) => e.altKey ? setColors(fg, c) : setColors(c, bg)); return b; };
      colorPane.replaceChildren(h('h4', null, icon('palette'), 'Colour'),
        h('div', { class: 'row', style: { gap: '10px', marginBottom: '8px' } },
          h('span', { class: 'ly-chip', style: { background: fg }, title: 'Foreground' }), h('span', { class: 'mono small' }, fg), h('span', { class: 'spacer' }),
          h('span', { class: 'ly-chip', style: { background: bg }, title: 'Background' }), h('span', { class: 'mono small' }, bg)),
        h('div', { class: 'ly-swatches' }, SWATCHES.map(sw)));
      renderOptions();
    }
    function thumbOf(c) { const t = h('canvas', { width: 40, height: 28 }), x = t.getContext('2d'); x.fillStyle = '#bbb'; x.fillRect(0, 0, 40, 28); x.fillStyle = '#fff'; for (let j = 0; j < 4; j++) for (let i = j % 2; i < 6; i += 2) x.fillRect(i * 7, j * 7, 7, 7); if (c) { const s = Math.min(40 / c.width, 28 / c.height); x.drawImage(c, (40 - c.width * s) / 2, (28 - c.height * s) / 2, c.width * s, c.height * s); } return t; }
    function maskThumb(c) { const t = h('canvas', { width: 40, height: 28 }), x = t.getContext('2d'); x.fillStyle = '#000'; x.fillRect(0, 0, 40, 28); if (c) x.drawImage(c, 0, 0, 40, 28); return t; }
    let dragLayer = null;
    function renderLayers() {
      if (!doc) { layersPane.replaceChildren(h('h4', null, icon('layer-group'), 'Layers'), h('div', { class: 'muted' }, 'Open or create a composition on the left.')); return; }
      const l = sel();
      const blend = h('select', { class: 'ly-blend', title: 'Blend mode: how this layer mixes with those below' }, BLENDS.map(([v, n]) => h('option', { value: v }, n)));
      blend.value = l && l.blend || 'source-over'; blend.disabled = !l || l.type === 'adjust';
      blend.addEventListener('change', () => { l.blend = blend.value; commit('Blend mode'); redraw(); });
      const pct = (key, tip) => {
        const i = h('input', { type: 'number', min: 0, max: 100, value: l ? (l[key] == null ? 100 : l[key]) : 100, title: tip });
        i.disabled = !l;
        i.addEventListener('input', () => { l[key] = Math.max(0, Math.min(100, +i.value || 0)); redraw(); });
        i.addEventListener('change', () => commit(key === 'fill' ? 'Fill' : 'Opacity'));
        i.addEventListener('keydown', e => e.stopPropagation());
        return i;
      };
      const lock = h('button', { class: 'btn sm icon' + (l && l.locked ? ' active' : ''), title: 'Lock: the layer cannot be moved or painted on' }, icon(l && l.locked ? 'lock' : 'lock-open'));
      lock.disabled = !l; lock.addEventListener('click', () => { l.locked = !l.locked; commit(l.locked ? 'Lock' : 'Unlock'); renderLayers(); });
      const rows = doc.layers.slice().reverse().map(x => {
        const p = x.type === 'photo' && Cat.get(x.photo);
        const main = p && (p.thumbV || !API.hasThumbStore) ? h('img', { src: API.thumbUrl(p.id, p.thumbV), draggable: 'false' }) : x.type === 'fill' ? h('span', { class: 'ly-sw', style: { background: x.color } }) : x.type === 'paint' ? thumbOf(pixOf(x)) : h('span', { class: 'ly-ic' }, icon(ICONS[x.type]));
        main.classList.add('ly-th'); if (x === l && !(x.mask && (target === 'mask' || x.type !== 'paint'))) main.classList.add('aim');
        main.addEventListener('click', (e) => { if (x === sel()) { e.stopPropagation(); target = 'pix'; renderLayers(); renderOptions(); } });
        let mth = null;
        if (x.mask) { mth = maskThumb(maskOf(x)); mth.classList.add('ly-th', 'ly-mth'); if (x === l && (target === 'mask' || x.type !== 'paint')) mth.classList.add('aim'); mth.title = 'The mask: click to paint on it'; mth.addEventListener('click', (e) => { e.stopPropagation(); selId = x.id; target = 'mask'; renderLayers(); renderProps(); renderOptions(); redraw(); }); }
        const item = h('div', { class: 'ly-item' + (x === l ? ' on' : '') + (x.visible === false ? ' off' : ''), title: 'Double-click to rename; drag to reorder', draggable: 'true' },
          h('button', { class: 'ly-eye', title: x.visible === false ? 'Show' : 'Hide', onclick: (e) => { e.stopPropagation(); x.visible = x.visible === false; commit(x.visible ? 'Show layer' : 'Hide layer'); renderLayers(); redraw(); } }, icon(x.visible === false ? 'eye-slash' : 'eye')),
          main, mth,
          h('span', { class: 'mi-n' }, x.name, x.type === 'photo' && !p ? h('span', { class: 'muted small' }, '  (photo no longer in the catalog)') : null),
          hasFx(x) ? h('span', { class: 'ly-fx', title: 'Has a layer style' }, 'fx') : null,
          x.locked ? h('span', { class: 'ly-mask' }, icon('lock')) : null);
        item.addEventListener('click', () => { if (selId !== x.id) { selId = x.id; if (x.type !== 'paint') target = 'pix'; renderLayers(); renderProps(); renderOptions(); redraw(); } });
        item.addEventListener('dblclick', async () => { const n = await UI.prompt('Rename layer', x.name); if (n) { x.name = n; commit('Rename layer'); renderLayers(); renderProps(); } });
        item.addEventListener('contextmenu', (e) => { e.preventDefault(); selId = x.id; renderLayers(); renderProps(); UI.menu(e.clientX, e.clientY, menus().Layer); });
        item.addEventListener('dragstart', (e) => { dragLayer = x; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', x.id); });
        item.addEventListener('dragover', (e) => { if (dragLayer && dragLayer !== x) { e.preventDefault(); const r = item.getBoundingClientRect(); item.classList.toggle('drop-above', e.clientY < r.top + r.height / 2); item.classList.toggle('drop-below', e.clientY >= r.top + r.height / 2); } });
        item.addEventListener('dragleave', () => item.classList.remove('drop-above', 'drop-below'));
        item.addEventListener('drop', (e) => {
          e.preventDefault(); item.classList.remove('drop-above', 'drop-below');
          if (!dragLayer || dragLayer === x) return;
          const r = item.getBoundingClientRect(), above = e.clientY < r.top + r.height / 2;       // above in the list = higher in the stack
          doc.layers.splice(doc.layers.indexOf(dragLayer), 1);
          doc.layers.splice(doc.layers.indexOf(x) + (above ? 1 : 0), 0, dragLayer);
          selId = dragLayer.id; dragLayer = null; commit('Reorder layers'); renderLayers(); redraw();
        });
        return item;
      });
      const adjB = h('button', { class: 'btn sm icon', title: 'New adjustment or fill layer' }, icon('circle-half-stroke'));
      adjB.addEventListener('click', () => { const r = adjB.getBoundingClientRect(); UI.menu(r.left, r.top - 170, [
        { label: 'Brightness / Contrast', icon: 'sun', action: () => addAdjust({ name: 'Brightness / Contrast' }) }, { label: 'Hue / Saturation', icon: 'palette', action: () => addAdjust({ name: 'Hue / Saturation' }) },
        { label: 'Black & White', icon: 'circle-half-stroke', action: () => addAdjust({ name: 'Black & White', set: { saturation: -100 } }) }, { label: 'Invert', icon: 'right-left', action: () => addAdjust({ name: 'Invert', set: { invert: true } }) },
        { label: 'Blur', icon: 'droplet', action: () => addAdjust({ name: 'Blur', set: { blur: Math.max(2, Math.round(Math.max(doc.w, doc.h) / 300)) } }) }, { label: 'Colour Fill', icon: 'fill-drip', action: addFill }]); });
      layersPane.replaceChildren(h('h4', null, icon('layer-group'), 'Layers'),
        h('div', { class: 'ly-row' }, blend, h('label', { class: 'ly-opt' }, 'Opacity', pct('opacity', 'Opacity of the layer with its style'), h('span', { class: 'muted' }, '%'))),
        h('div', { class: 'ly-row' }, h('span', { class: 'lbl' }, 'Lock'), lock, h('span', { class: 'spacer' }), h('label', { class: 'ly-opt' }, 'Fill', pct('fill', 'Opacity of what the layer shows, leaving its style (shadow, outline) as it is'), h('span', { class: 'muted' }, '%'))),
        h('div', { class: 'ly-list' }, rows.length ? rows : h('div', { class: 'muted', style: { padding: '8px 4px' } }, 'No layers yet. Layer → New Layer makes one to paint on; drag photos here from the filmstrip.')),
        h('div', { class: 'ly-bar' },
          h('button', { class: 'btn sm icon ly-fxb', title: 'Layer style: shadow, glow, outline, colour overlay', onclick: () => styleDialog(sel()) }, 'fx'),
          h('button', { class: 'btn sm icon', title: selc ? 'Add a mask from the selection' : 'Add a mask', onclick: () => { if (sel()) addMask(sel(), true); } }, icon('circle-dot')),
          adjB,
          h('button', { class: 'btn sm icon', title: 'Add the photos selected in the filmstrip as layers', onclick: addSelectedPhotos }, icon('image')),
          h('button', { class: 'btn sm icon', title: UI.keys('New layer to paint on (Ctrl+Shift+N)'), onclick: () => addPaint() }, icon('file-circle-plus')),
          h('button', { class: 'btn sm icon danger', title: 'Delete the layer', onclick: () => { if (sel()) removeLayer(sel()); } }, icon('trash-can'))));
    }
    function renderProps() {
      const l = sel();
      if (!doc || !l) { propsPane.replaceChildren(h('h4', null, icon('sliders'), 'Properties'), h('div', { class: 'muted' }, doc ? 'Select a layer.' : '')); return; }
      const sl = (label, key, min, max, def, extra) => UI.slider({ label, min, max, def, value: l[key] == null ? def : l[key], signed: min < 0, onInput: (v, phase) => { l[key] = v; if (extra) extra(); redraw(); if (phase === 'commit') commit(label); } }).el;
      const kids = [h('h4', null, icon(ICONS[l.type]), 'Properties', h('span', { class: 'spacer' }), h('span', { class: 'muted', style: { textTransform: 'none', letterSpacing: 0, fontWeight: 400, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '150px' } }, l.name))];
      if (l.type === 'fill') {
        const col = h('input', { type: 'color', value: l.color || '#808080', style: { width: '44px', height: '24px', padding: 0, border: 0, background: 'none' } });
        col.addEventListener('input', () => { l.color = col.value; redraw(); }); col.addEventListener('change', () => { commit('Colour'); renderLayers(); });
        kids.push(h('div', { class: 'row', style: { gap: '8px', marginBottom: '6px' } }, h('label', { class: 'lbl' }, 'Colour'), col));
      }
      if (l.type === 'text') {
        const ta = h('textarea', { rows: 2, style: { width: '100%', resize: 'vertical' } }); ta.value = l.text || '';
        const fix = () => { [l.w, l.h] = textSize(l); };
        ta.addEventListener('keydown', e => e.stopPropagation());
        ta.addEventListener('input', () => { l.text = ta.value; fix(); redraw(); }); ta.addEventListener('change', () => { l.name = (ta.value.split('\n')[0] || 'Text').slice(0, 24); commit('Edit text'); renderLayers(); });
        const col = h('input', { type: 'color', value: l.color || '#ffffff', style: { width: '44px', height: '24px', padding: 0, border: 0, background: 'none' } });
        col.addEventListener('input', () => { l.color = col.value; redraw(); }); col.addEventListener('change', () => commit('Text colour'));
        const align = UI.seg([{ icon: 'align-left', value: 'left' }, { icon: 'align-center', value: 'center' }, { icon: 'align-right', value: 'right' }], l.align || 'left', (v) => { l.align = v; commit('Align text'); redraw(); });
        const fonts = h('select', { style: { flex: 1, minWidth: 0 } }, [['', 'System'], ['Georgia, "Times New Roman", serif', 'Serif'], ['"Segoe UI", Helvetica, Arial, sans-serif', 'Sans'], ['Consolas, "Courier New", monospace', 'Mono'], ['Impact, "Arial Black", sans-serif', 'Display'], ['"Segoe Script", "Brush Script MT", cursive', 'Script']].map(([v, n]) => h('option', { value: v }, n)));
        fonts.value = l.font || ''; fonts.addEventListener('change', () => { l.font = fonts.value; fix(); commit('Font'); redraw(); });
        kids.push(ta, h('div', { class: 'row', style: { gap: '8px', margin: '6px 0' } }, h('label', { class: 'lbl' }, 'Font'), fonts), sl('Size', 'size', 8, Math.max(400, Math.round(Math.max(doc.w, doc.h) / 2)), 100, fix),
          h('div', { class: 'row', style: { gap: '10px', margin: '4px 0 6px' } }, h('label', { class: 'lbl' }, 'Colour'), col, UI.checkbox('Bold', !!l.bold, (v) => { l.bold = v; fix(); commit('Bold'); redraw(); }).el, align.el));
      }
      if (l.type === 'adjust') {
        kids.push(sl('Brightness', 'brightness', -100, 100, 0), sl('Contrast', 'contrast', -100, 100, 0), sl('Saturation', 'saturation', -100, 100, 0), sl('Hue', 'hue', -180, 180, 0), sl('Blur', 'blur', 0, Math.max(40, Math.round(Math.max(doc.w, doc.h) / 40)), 0),
          UI.checkbox('Invert', !!l.invert, (v) => { l.invert = v; commit('Invert'); redraw(); }).el,
          h('div', { class: 'muted small', style: { marginTop: '4px', lineHeight: 1.45 } }, 'Acts on everything below this layer; its mask says where.'));
      }
      if (!whole(l)) {
        const pct = UI.slider({ label: 'Size %', min: 1, max: 400, def: 100, value: Math.round(l.scale * 100), signed: false, onInput: (v, phase) => { l.scale = v / 100; redraw(); if (phase === 'commit') commit('Transform'); } });
        const rot = UI.slider({ label: 'Turn °', min: -180, max: 180, def: 0, value: Math.round(l.rot || 0), onInput: (v, phase) => { l.rot = v; redraw(); if (phase === 'commit') commit('Transform'); } });
        kids.push(pct.el, rot.el,
          h('div', { class: 'btnrow', style: { margin: '4px 0' } },
            h('button', { class: 'btn sm', title: 'As large as fits inside the composition', onclick: () => sizeTo(l, 'fit') }, 'Fit'),
            h('button', { class: 'btn sm', title: 'Large enough to cover the composition', onclick: () => sizeTo(l, 'fill') }, 'Fill'),
            h('button', { class: 'btn sm icon', title: 'Mirror left to right', onclick: () => { l.flipH = !l.flipH; commit('Flip'); redraw(); } }, icon('left-right')),
            h('button', { class: 'btn sm icon', title: 'Mirror top to bottom', onclick: () => { l.flipV = !l.flipV; commit('Flip'); redraw(); } }, icon('up-down')),
            l.type === 'photo' ? h('button', { class: 'btn sm', title: 'Edit this photo in Develop; the layer follows', onclick: () => app.openDevelop(l.photo) }, icon('sliders'), 'Develop') : null));
      }
      kids.push(h('div', { class: 'btnrow', style: { marginTop: '6px' } },
        l.type === 'photo' && PJ.AIMask && PJ.AIMask.probability ? h('button', { class: 'btn sm ai-add', title: 'Keep only the photo’s subject: the rest is hidden by a mask, and can be painted back', onclick: () => subjectMask(l) }, icon('user-large'), 'Cut out subject') : null,
        l.mask ? h('button', { class: 'btn sm', onclick: () => invertMask(l) }, 'Invert mask') : null,
        l.mask ? h('button', { class: 'btn sm', onclick: () => dropMask(l) }, 'Delete mask') : null));
      propsPane.replaceChildren(...kids);
    }
    right.append(colorPane, propsPane, layersPane);

    const nameEl = h('span', { style: { fontWeight: 600 } }), subEl = h('span', { class: 'muted' }), zoomEl = h('span', { class: 'mono muted', style: { minWidth: '52px' } }), selEl = h('span', { class: 'muted' });
    const undoB = h('button', { class: 'btn sm icon', title: UI.keys('Undo (Ctrl+Z)'), onclick: doUndo }, icon('rotate-left'));
    const redoB = h('button', { class: 'btn sm icon', title: UI.keys('Redo (Ctrl+Shift+Z)'), onclick: doRedo }, icon('rotate-right'));
    const exportB = h('button', { class: 'btn sm primary', title: UI.keys('Save the picture as a file (Ctrl+Shift+E)'), onclick: () => exportDialog() }, icon('file-export'), 'Export…');
    bottombar.append(zoomEl, h('button', { class: 'btn sm', title: UI.keys('Fit the picture in the window (Ctrl+0)'), onclick: fit }, 'Fit'), h('button', { class: 'btn sm', title: UI.keys('Every pixel of the composition as one screen pixel (Ctrl+1)'), onclick: () => zoomTo(1) }, '1:1'),
      h('span', { class: 'sep' }), nameEl, subEl, selEl, h('span', { class: 'spacer' }), undoB, redoB, exportB);
    function syncBars() {
      nameEl.textContent = doc ? doc.name : 'Layers';
      subEl.textContent = doc ? `${doc.w} × ${doc.h} px` : '';
      zoomEl.textContent = doc ? (view.zoom * 100 < 10 ? (view.zoom * 100).toFixed(1) : Math.round(view.zoom * 100)) + '%' : '';
      selEl.textContent = selc ? '· selection' : '';
      undoB.disabled = hi <= 0; redoB.disabled = hi >= hist.length - 1; exportB.disabled = !doc;
    }
    function renderAll() { renderLeft(); renderPalette(); renderColor(); renderProps(); renderLayers(); renderHistory(); syncBars(); redraw(); }
    hint.append(icon('layer-group'), h('b', null, 'Put pictures together from layers'),
      h('div', null, 'Select photos in the filmstrip below and press From selection on the left, or drag photos here. File → New… starts an empty picture to paint on.'));

    /* ---------------- export ---------------- */
    async function encode(canvas, fmt, quality) {
      if (fmt === 'tiff') return PJ.Exporter.encodeTiffRich(canvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, canvas.width, canvas.height), PJ.ICC ? PJ.ICC.profile('srgb') : null);
      const type = fmt === 'png' ? 'image/png' : 'image/jpeg';
      const blob = canvas.convertToBlob ? await canvas.convertToBlob({ type, quality: quality / 100 }) : await new Promise(r => canvas.toBlob(r, type, quality / 100));
      let bytes = new Uint8Array(await blob.arrayBuffer());
      if (fmt === 'jpeg' && PJ.ICC) bytes = PJ.ICC.jpeg(bytes, PJ.ICC.profile('srgb'));
      return bytes;
    }
    async function exportTo(o, onProgress, signal) {
      const d = o.doc || doc;
      let canvas = await renderFull(d, onProgress, signal);
      if (!canvas) return null;
      if (o.format === 'jpeg' && (!d.bg || d.bg === 'transparent')) {
        const c = Dec.makeCanvas(canvas.width, canvas.height), x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height); x.drawImage(canvas, 0, 0); canvas = c;
      }
      if (o.ai2x && PJ.Enhance) {
        // twice the size, the detail drawn in by the upscaling model (js/enhance.js)
        if (canvas.width * 2 > 16000 || canvas.height * 2 > 16000 || canvas.width * canvas.height * 4 > 200e6) throw new Error('The composition is too large to enlarge 2× (the result would exceed 16,000 pixels on a side)');
        const kind = o.ai2x === 'hq' ? 'upscaleHQ' : 'upscale';
        if ((await PJ.Enhance.missing(kind)).length) throw new Error('AI upscaling is not installed');
        const id = canvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, canvas.width, canvas.height);
        const up = await PJ.Enhance.run(kind, { width: id.width, height: id.height, data: id.data, channels: 4, max: 255 }, { out: 2, signal, onProgress: (f, t) => onProgress && onProgress(0.6 + 0.3 * f, 'enlarging, tile ' + t) });
        PJ.Enhance.release();
        if (!up) return null;
        // (the model sees colour only: what was transparent stays so, enlarged the plain way)
        const big = Dec.makeCanvas(up.width, up.height), bx = big.getContext('2d');
        bx.putImageData(new ImageData(up.data, up.width, up.height), 0, 0);
        if (!d.bg || d.bg === 'transparent') { bx.globalCompositeOperation = 'destination-in'; bx.imageSmoothingQuality = 'high'; bx.drawImage(canvas, 0, 0, up.width, up.height); bx.globalCompositeOperation = 'source-over'; }
        canvas = big;
      }
      onProgress && onProgress(0.92, 'writing the file');
      const bytes = await encode(canvas, o.format, o.quality || 92), ext = { jpeg: 'jpg', png: 'png', tiff: 'tif' }[o.format];
      const name = String(o.name || d.name).replace(/[\\/:*?"<>|]+/g, '_').trim() || 'composition';
      const written = await API.writeFile(API.joinPath(o.folder, `${name}.${ext}`), bytes, o.conflict || 'unique');
      const path = (written && written.path) || written;
      if (typeof path !== 'string') throw new Error('The file could not be written');
      let photo = null;
      if (o.add && API.scanPaths && app.importDescs) { const r = await API.scanPaths([path]); photo = (await app.importDescs(Array.isArray(r) ? r : (r && r.files) || [], true))[0] || null; }
      return { path, width: canvas.width, height: canvas.height, photo };
    }
    async function exportDialog() {
      if (!doc) return;
      if (!API.writeFile) return UI.toast('Saving files is not available here', 'circle-info');
      const o = Object.assign({ format: 'jpeg', quality: 92, add: false, reveal: true, folder: '' }, Cat.pref('layers.export', {}), { name: doc.name });
      if (!o.folder) o.folder = (Cat.pref('export.last', {}) || {}).folder || await API.defaultExportDir();
      const field = (label, c) => h('label', { class: 'field' }, h('span', null, label), c);
      const fmt = h('select', null, h('option', { value: 'jpeg' }, 'JPEG'), h('option', { value: 'png' }, 'PNG (lossless, keeps transparency)'), h('option', { value: 'tiff' }, 'TIFF (uncompressed)'));
      fmt.value = o.format; fmt.addEventListener('change', () => { o.format = fmt.value; q.parentElement.style.display = o.format === 'jpeg' ? '' : 'none'; });
      const q = h('input', { type: 'number', min: 10, max: 100, value: o.quality, style: { width: '80px' } }); q.addEventListener('input', () => { o.quality = +q.value || 92; }); q.addEventListener('keydown', e => e.stopPropagation());
      const name = h('input', { type: 'text', value: o.name }); name.addEventListener('input', () => { o.name = name.value; }); name.addEventListener('keydown', e => e.stopPropagation());
      const folderLabel = h('span', { class: 'mono', style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1, color: 'var(--text-2)' } }, o.folder);
      const choose = h('button', { class: 'btn sm', onclick: async () => { const dir = await API.chooseDirectory(o.folder); if (dir) { o.folder = dir; folderLabel.textContent = dir; } } }, icon('folder-open'), 'Choose…');
      const qf = field('Quality', q); qf.style.display = o.format === 'jpeg' ? '' : 'none';
      const canUp = !!(PJ.Enhance && PJ.Enhance.available());
      const size = h('select', null, h('option', { value: '1' }, `${doc.w} × ${doc.h} (as it is)`), canUp ? h('option', { value: '2' }, `${doc.w * 2} × ${doc.h * 2} — enlarged 2× with AI upscaling (fast)`) : null,
        canUp ? h('option', { value: 'hq' }, `${doc.w * 2} × ${doc.h * 2} — enlarged 2× with AI upscaling (best quality, slow)`) : null);
      o.ai2x = false; size.addEventListener('change', () => { o.ai2x = size.value === '2' ? true : size.value === 'hq' ? 'hq' : false; });
      UI.modal({
        title: `Export “${doc.name}”`, icon: 'file-export', wide: true,
        body: h('div', null, h('div', { class: 'form-grid' }, field('File name', name), h('div', { class: 'field' }, h('span', null, 'Folder'), h('div', { class: 'row' }, folderLabel, choose)), field('Format', fmt), qf, field('Size', size)),
          h('div', { class: 'row', style: { gap: '18px', marginTop: '8px' } }, UI.checkbox('Add the picture to the catalog', o.add, (v) => { o.add = v; }).el, UI.checkbox('Show it in the file manager', o.reveal, (v) => { o.reveal = v; }).el),
          h('div', { class: 'muted', style: { marginTop: '10px' } }, `${doc.w} × ${doc.h} pixels, made from the photos at full size with their Develop settings.`)),
        buttons: [{ label: 'Cancel' }, { label: 'Export', primary: true, icon: 'file-export', onClick: async () => {
          if (o.ai2x && !(await PJ.Enhance.ensure(o.ai2x === 'hq' ? 'upscaleHQ' : 'upscale'))) return false;        // its files are downloaded first, after asking
          Cat.setPref('layers.export', { format: o.format, quality: o.quality, add: o.add, reveal: o.reveal, folder: o.folder }); runExport(o);
        } }]
      });
    }
    async function runExport(o) {
      const signal = { cancelled: false }, bar = h('i', { style: { width: '0%' } }), text = h('div', { class: 'muted' }, 'Preparing…');
      const m = UI.modal({ title: 'Exporting the composition', icon: 'file-export', sticky: true, body: h('div', { style: { minWidth: '320px' } }, text, h('div', { class: 'progress', style: { marginTop: '8px' } }, bar)), buttons: [{ label: 'Cancel', onClick: () => { signal.cancelled = true; text.textContent = 'Stopping…'; return false; } }] });
      try {
        const r = await exportTo(o, (f, t) => { bar.style.width = Math.round(f * 100) + '%'; if (!signal.cancelled && t) text.textContent = t; UI.activity('Layers: ' + (t || 'exporting'), f); }, signal);
        m.close(); UI.activity('');
        if (!r) return UI.toast('Export cancelled — nothing was written', 'circle-info');
        UI.toast(`Composition exported: ${r.width} × ${r.height}`, 'file-export');
        if (o.add) app.refresh();
        if (o.reveal && API.showInFolder) API.showInFolder(r.path);
      } catch (e) { m.close(); UI.activity(''); console.error('layers export', e); UI.toast('The composition could not be exported: ' + (e && e.message || e), 'triangle-exclamation'); }
    }

    /* ---------------- the tab ---------------- */
    function show(on) {
      shown = !!on;
      el.classList.toggle('hidden', !shown);
      if (!shown) return;
      if (!doc && comps().length) { const id = Cat.pref('layers.open', ''); open(comps().find(d => d.id === id) || comps()[comps().length - 1]); }
      el.dataset.tool = tool;
      renderAll();
      if (view.fit) setTimeout(fit, 0);
    }
    /** Bitmap files the compositions still use (for the catalog clean-up), this session's undo steps included. */
    function storeKeys() {
      const keep = new Set(), take = (json) => { for (const m of json.matchAll(/"(mask|pix)":\{"id":"([^"]+)"/g)) keep.add(bitKey(m[1], m[2])); };
      for (const d of comps()) take(JSON.stringify(d.layers));
      for (const e of hist) take(e.json);
      return [...keep];
    }

    renderPalette(); renderOptions();
    return {
      el, left, right, topbar, bottombar, show, onKey, storeKeys, newFromPhotos, exportTo, renderFull, open, menus, addDoc,
      get doc() { return doc; }, get tool() { return tool; }, setTool, addPhoto, addPaint, addFill, addText, addAdjust, select: (id) => { selId = id; renderLayers(); renderProps(); redraw(); }, sel,
      undo: doUndo, redo: doRedo, commit, redraw, draw, subjectMask, invertMask, addMask, maskOf, pixOf, view, comps, setColors, colors: () => [fg, bg], brush, opt,
      selectRect: (x, y, w, hgt, mode) => select((c) => c.fillRect(x, y, w, hgt), mode || 'new'), selectAll, selectInverse, deselect: dropSelection, selection: () => selc, selectionBox, wandAt, quickStroke, quick, contentFill, healStroke, stampStroke, copySel, paste, modifySelection, strokeSelection, rotateCanvas, flipCanvas, resizeImage, contextItems, fillDialog,
      fillWith, clearSelection, bucketAt, gradientFromTo, strokeThrough, layerViaCopy, mergeDown, flatten, stampVisible, cropToSelection, styleDialog, setStyle,
      setTarget: (t) => { target = t; renderLayers(); }, working: () => working, history: () => ({ labels: hist.map(e => e.label), at: hi }), goto, preview: () => comp
    };
  }

  global.PJ.Layers = { create, compose, flood, planes, region, fillHoles, refineEdges, BLENDS, toLayer, corners, textSize, docToBits };
})(window);
