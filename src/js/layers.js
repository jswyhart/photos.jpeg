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
 *   adjust  brightness, contrast, saturation, hue, blur, invert — or curves, levels,
 *           hue/saturation by colour — for everything below it
 *   group   a folder of layers (layer.parent names the folder a layer is in; the folder
 *           stands above what it holds), with an opacity, a mask and a blend mode of its own
 * Every layer has an opacity, a fill, a blend mode, a place (moved, scaled, stretched,
 * turned, mirrored), may be locked, may be clipped to the layer below it (shown only
 * where that one shows), and may have a mask and a style (shadow, glow, outline,
 * colour overlay). A selection — rectangle, ellipse, lasso, magic wand, or the subject
 * found by the mask model — says where painting, filling and deleting act.
 * Compositions live in the catalog; masks and painted pixels in the thumbnail store.
 *
 * The picture is put together on the graphics card in 16-bit floating point
 * (js/layergl.js) — the preview at up to 2048 pixels, the export at full size from
 * the photos' full-size renders, piece by piece. Where that is not possible the
 * browser's 2D canvas does it, without folders' masks, clipping and the newer
 * adjustments.
 * ===================================================================== */
(function (global) {
  'use strict';
  const UI = PJ.UI, Cat = PJ.Catalog, E = PJ.Engine, API = PJ.API, P = PJ.Pipeline, Dec = PJ.Decode;
  const { h, icon } = UI;

  const BLENDS = [['source-over', 'Normal'], ['multiply', 'Multiply'], ['screen', 'Screen'], ['overlay', 'Overlay'], ['soft-light', 'Soft light'], ['hard-light', 'Hard light'],
    ['darken', 'Darken'], ['lighten', 'Lighten'], ['color-dodge', 'Colour dodge'], ['color-burn', 'Colour burn'], ['difference', 'Difference'], ['exclusion', 'Exclusion'],
    ['hue', 'Hue'], ['saturation', 'Saturation'], ['color', 'Colour'], ['luminosity', 'Luminosity'],
    ['linear-dodge', 'Linear dodge (add)'], ['linear-burn', 'Linear burn'], ['vivid-light', 'Vivid light'], ['linear-light', 'Linear light'], ['pin-light', 'Pin light'], ['hard-mix', 'Hard mix'],
    ['subtract', 'Subtract'], ['divide', 'Divide'], ['darker-color', 'Darker colour'], ['lighter-color', 'Lighter colour']];
  const CANVAS_BLENDS = new Set(['source-over', 'multiply', 'screen', 'overlay', 'soft-light', 'hard-light', 'darken', 'lighten', 'color-dodge', 'color-burn', 'difference', 'exclusion', 'hue', 'saturation', 'color', 'luminosity']);
  const canvasBlend = (b) => CANVAS_BLENDS.has(b) ? b : 'source-over';
  // the preview's longest edge; masks, painted pixels and the selection are as fine as the picture itself, up to these
  const PREVIEW = 2048, MASK_EDGE = 8192, PAINT_EDGE = 8192, SEL_EDGE = 8192, SEL_PIXELS = 40e6, MAX_EDGE = 16384, MAX_PIXELS = 200e6, UNDO_PIXELS = 200e6;
  const ICONS = { photo: 'image', paint: 'paintbrush', fill: 'fill-drip', text: 'font', adjust: 'sliders', group: 'folder' };
  const FONTS = [['', 'System'], ['Georgia, "Times New Roman", serif', 'Serif'], ['"Segoe UI", Helvetica, Arial, sans-serif', 'Sans'], ['Consolas, "Courier New", monospace', 'Mono'], ['Impact, "Arial Black", sans-serif', 'Display'], ['"Segoe Script", "Brush Script MT", cursive', 'Script'],
    ['"Times New Roman", Times, serif', 'Times'], ['Arial, Helvetica, sans-serif', 'Arial'], ['Verdana, Geneva, sans-serif', 'Verdana'], ['"Trebuchet MS", sans-serif', 'Trebuchet'], ['"Palatino Linotype", Palatino, serif', 'Palatino'], ['"Comic Sans MS", "Comic Neue", cursive', 'Comic']];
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
  function textFont(l) { return `${l.italic ? 'italic ' : ''}${l.bold ? '700' : '400'} ${l.size}px ${l.font || 'system-ui, "Segoe UI", sans-serif'}`; }
  const spacingOf = (l) => (l.spacing || 0) + 'px';
  /** A text layer's lines: as typed, or — when the layer has a box width — wrapped at it. Each: { s, end } (end: the last line of its paragraph). */
  function textLines(l) {
    if (!measure) measure = Dec.makeCanvas(8, 8).getContext('2d');
    measure.font = textFont(l); if ('letterSpacing' in measure) measure.letterSpacing = spacingOf(l);
    const out = [];
    for (const para of String(l.text || ' ').split('\n')) {
      if (!(l.box > 0)) { out.push({ s: para, end: true }); continue; }
      let line = '';
      for (const word of para.split(' ')) {
        const t = line ? line + ' ' + word : word;
        if (line && measure.measureText(t).width > l.box) { out.push({ s: line, end: false }); line = word; } else line = t;
      }
      out.push({ s: line, end: true });
    }
    return out;
  }
  function textSize(l) {
    const lines = textLines(l), lh = l.lineHeight || 1.25;
    return [l.box > 0 ? Math.ceil(l.box) : Math.max(4, Math.ceil(Math.max(...lines.map(x => measure.measureText(x.s || ' ').width)))), Math.ceil(lines.length * l.size * lh)];
  }
  /** Document point → the layer's own box (0…w, 0…h). */
  function toLayer(l, x, y) {
    const a = -(l.rot || 0) * Math.PI / 180, dx = x - l.x, dy = y - l.y, s = l.scale || 1;
    let u = (dx * Math.cos(a) - dy * Math.sin(a)) / (s * (l.stretch || 1)), v = (dx * Math.sin(a) + dy * Math.cos(a)) / s;
    if (l.flipH) u = -u; if (l.flipV) v = -v;
    return [u + l.w / 2, v + l.h / 2];
  }
  /** The layer's four corners in the document, clockwise from the top left. */
  function corners(l) {
    const a = (l.rot || 0) * Math.PI / 180, c = Math.cos(a), s = Math.sin(a), hw = l.w * l.scale * (l.stretch || 1) / 2, hh = l.h * l.scale / 2;
    return [[-hw, -hh], [hw, -hh], [hw, hh], [-hw, hh]].map(([u, v]) => [l.x + u * c - v * s, l.y + u * s + v * c]);
  }
  /** Document coordinates → pixels of a bitmap that covers the layer's box (its mask, its painted pixels). */
  function docToBits(l, c) {
    const s = l.scale || 1;
    return new DOMMatrix().scale(c.width / l.w, c.height / l.h).translate(l.w / 2, l.h / 2).scale((l.flipH ? -1 : 1) / (s * (l.stretch || 1)), (l.flipV ? -1 : 1) / s).rotate(-(l.rot || 0)).translate(-l.x, -l.y);
  }
  const whole = (l) => l.type === 'adjust' || l.type === 'fill' || l.type === 'group';

  /* ---------------- pulling a picture out of shape ---------------- */
  /** The unit square carried onto four corners (top left, top right, bottom right, bottom left) the way a camera sees a plane: (u, v) → [x, y]. */
  function homography(q) {
    const [p0, p1, p2, p3] = q, dx1 = p1[0] - p2[0], dx2 = p3[0] - p2[0], sx = p0[0] - p1[0] + p2[0] - p3[0], dy1 = p1[1] - p2[1], dy2 = p3[1] - p2[1], sy = p0[1] - p1[1] + p2[1] - p3[1];
    const den = dx1 * dy2 - dx2 * dy1;
    let g = 0, hh = 0;
    if (Math.abs(den) > 1e-9 && (Math.abs(sx) > 1e-9 || Math.abs(sy) > 1e-9)) { g = (sx * dy2 - dx2 * sy) / den; hh = (dx1 * sy - sx * dy1) / den; }
    const a = p1[0] - p0[0] + g * p1[0], b = p3[0] - p0[0] + hh * p3[0], c = p0[0], d = p1[1] - p0[1] + g * p1[1], e = p3[1] - p0[1] + hh * p3[1], f = p0[1];
    return (u, v) => { const w = g * u + hh * v + 1; return [(a * u + b * v + c) / w, (d * u + e * v + f) / w]; };
  }
  /** A sheet held by 4 × 4 points (row by row): (u, v) → [x, y] on the smooth surface through them. */
  function patch(G) {
    const B = (t) => { const s = 1 - t; return [s * s * s, 3 * t * s * s, 3 * t * t * s, t * t * t]; };
    return (u, v) => { const bu = B(u), bv = B(v); let x = 0, y = 0; for (let j = 0; j < 4; j++) for (let i = 0; i < 4; i++) { const w = bu[i] * bv[j], p = G[j * 4 + i]; x += w * p[0]; y += w * p[1]; } return [x, y]; };
  }
  /** One triangle of a picture drawn onto another triangle (s: in the picture's pixels, d: in the canvas's). */
  function drawTriangle(ctx, img, s0, s1, s2, d0, d1, d2) {
    const den = s0[0] * (s1[1] - s2[1]) + s1[0] * (s2[1] - s0[1]) + s2[0] * (s0[1] - s1[1]);
    if (Math.abs(den) < 1e-9) return;
    const m = (k) => [(d0[k] * (s1[1] - s2[1]) + d1[k] * (s2[1] - s0[1]) + d2[k] * (s0[1] - s1[1])) / den, (d0[k] * (s2[0] - s1[0]) + d1[k] * (s0[0] - s2[0]) + d2[k] * (s1[0] - s0[0])) / den,
      (d0[k] * (s1[0] * s2[1] - s2[0] * s1[1]) + d1[k] * (s2[0] * s0[1] - s0[0] * s2[1]) + d2[k] * (s0[0] * s1[1] - s1[0] * s0[1])) / den];
    const X = m(0), Y = m(1), cx = (d0[0] + d1[0] + d2[0]) / 3, cy = (d0[1] + d1[1] + d2[1]) / 3;
    // (drawn a little larger than it is, so that no hairline shows between neighbours)
    const out = (p) => { const dx = p[0] - cx, dy = p[1] - cy, n = Math.hypot(dx, dy) || 1; return [p[0] + dx / n * 0.8, p[1] + dy / n * 0.8]; };
    const a = out(d0), b = out(d1), c = out(d2);
    ctx.save(); ctx.beginPath(); ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]); ctx.lineTo(c[0], c[1]); ctx.closePath(); ctx.clip();
    ctx.transform(X[0], Y[0], X[1], Y[1], X[2], Y[2]); ctx.drawImage(img, 0, 0); ctx.restore();
  }
  /**
   * A picture's box drawn out of shape. box: the box's corners in the composition before (TL, TR, BR, BL); sk: the
   * picture's pixels per composition pixel; fn(u, v) → where that point of the box goes; map: composition → canvas.
   */
  function drawMesh(ctx, img, sk, box, fn, N, map) {
    const S = (u, v) => [(box[0][0] + (box[1][0] - box[0][0]) * u + (box[3][0] - box[0][0]) * v) * sk, (box[0][1] + (box[1][1] - box[0][1]) * u + (box[3][1] - box[0][1]) * v) * sk];
    const src = [], dst = [];
    for (let j = 0; j <= N; j++) for (let i = 0; i <= N; i++) { src.push(S(i / N, j / N)); dst.push(map(fn(i / N, j / N))); }
    for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
      const a = j * (N + 1) + i, b = a + 1, c = a + N + 2, d = a + N + 1;
      drawTriangle(ctx, img, src[a], src[b], src[c], dst[a], dst[b], dst[c]);
      drawTriangle(ctx, img, src[a], src[c], src[d], dst[a], dst[c], dst[d]);
    }
  }

  /* ---------------- folders ---------------- */
  /** The folders a layer is in, innermost first. */
  function parents(layers, l) {
    const out = [];
    let x = l, n = 0;
    while (x && x.parent && n++ < 64) { x = layers.find(g => g.id === x.parent && g.type === 'group'); if (x) out.push(x); }
    return out;
  }
  /** Everything inside a folder, at any depth, in the stack's order. */
  const inside = (layers, g) => layers.filter(l => l !== g && parents(layers, l).includes(g));
  /** Is the layer shown — itself, and every folder it is in? */
  const shows = (layers, l) => l.visible !== false && parents(layers, l).every(g => g.visible !== false);
  /**
   * Put the list in order: what a folder holds lies directly below it, a parent that is no folder (any more) is
   * forgotten, and no folder is inside itself. The order among neighbours stays.
   */
  function tidy(layers) {
    const ids = new Map(layers.map(l => [l.id, l]));
    for (const l of layers) {
      const p = l.parent && ids.get(l.parent);
      if (!p || p.type !== 'group' || p === l) { delete l.parent; continue; }
      let x = p, n = 0; while (x && x !== l && n++ < 64) x = x.parent && ids.get(x.parent);
      if (x === l) delete l.parent;
    }
    const out = [], put = (parent) => { for (const l of layers) { if ((l.parent || null) !== parent) continue; if (l.type === 'group') put(l.id); out.push(l); } };
    put(null);
    for (let i = 0; i < out.length; i++) layers[i] = out[i];
    layers.length = out.length;
    return layers;
  }

  /* ---------------- putting the picture together ---------------- */
  function place(ctx, l, k, ox, oy) {
    ctx.setTransform(k, 0, 0, k, -(ox || 0), -(oy || 0));
    ctx.translate(l.x, l.y);
    ctx.rotate((l.rot || 0) * Math.PI / 180);
    ctx.scale((l.scale || 1) * (l.stretch || 1) * (l.flipH ? -1 : 1), (l.scale || 1) * (l.flipV ? -1 : 1));
    ctx.translate(-l.w / 2, -l.h / 2);
  }
  function drawContent(ctx, l, k, src, ox, oy) {
    place(ctx, l, k, ox, oy);
    if (l.type === 'photo') {
      if (src) { ctx.imageSmoothingQuality = 'high'; ctx.drawImage(src, 0, 0, l.w, l.h); }
      else { ctx.fillStyle = '#2a2d33'; ctx.fillRect(0, 0, l.w, l.h); ctx.strokeStyle = '#555'; ctx.lineWidth = Math.max(2, l.w / 300); ctx.strokeRect(0, 0, l.w, l.h); }
    } else if (l.type === 'paint') {
      if (src) { ctx.imageSmoothingQuality = 'high'; ctx.drawImage(src, 0, 0, l.w, l.h); }
    } else if (l.type === 'fill') {
      const g = l.grad;
      if (g && g.stops && g.stops.length > 1) {
        const ax = g.a[0] * l.w, ay = g.a[1] * l.h, bx = g.b[0] * l.w, by = g.b[1] * l.h;
        const gr = g.type === 'radial' ? ctx.createRadialGradient(ax, ay, 0, ax, ay, Math.hypot(bx - ax, by - ay) || 1) : ctx.createLinearGradient(ax, ay, bx, by);
        for (const s of g.stops) gr.addColorStop(Math.max(0, Math.min(1, s.at)), rgba(s.color, s.alpha == null ? 1 : s.alpha));
        ctx.fillStyle = gr;
      } else ctx.fillStyle = l.color || '#808080';
      ctx.fillRect(0, 0, l.w, l.h);
    } else if (l.type === 'text') {
      const lines = textLines(l), lh = l.lineHeight || 1.25;
      ctx.font = textFont(l); ctx.fillStyle = l.color || '#ffffff'; ctx.textBaseline = 'top'; if ('letterSpacing' in ctx) ctx.letterSpacing = spacingOf(l);
      ctx.textAlign = l.align === 'center' ? 'center' : l.align === 'right' ? 'right' : 'left';
      const x = l.align === 'center' ? l.w / 2 : l.align === 'right' ? l.w : 0;
      lines.forEach((ln, i) => {
        const y = i * l.size * lh + l.size * 0.1, words = ln.s.split(' ');
        if (l.align === 'justify' && l.box > 0 && !ln.end && words.length > 1) {
          // a justified line: the room that is left over is shared out between its words
          ctx.textAlign = 'left';
          const used = words.reduce((a, wd) => a + ctx.measureText(wd).width, 0), gap = (l.w - used) / (words.length - 1);
          let px = 0; for (const wd of words) { ctx.fillText(wd, px, y); px += ctx.measureText(wd).width + gap; }
        } else { if (l.align === 'justify') ctx.textAlign = 'left'; ctx.fillText(ln.s, l.align === 'justify' ? 0 : x, y); }
      });
      if ('letterSpacing' in ctx) ctx.letterSpacing = '0px';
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
    const GL = PJ.LayerGL, only = opts && opts.only ? (typeof opts.only === 'function' ? opts.only : (l) => l === opts.only) : null;
    if (GL && !(opts && opts.canvas2d) && GL.render(doc, { k, w: out.width, h: out.height, srcOf, maskOf, sheets: styledSheets, only })) { GL.toCanvas(out); return out; }
    return compose2d(out, doc, k, srcOf, maskOf, opts);
  }
  /** A layer drawn by the 2D canvas for the graphics card to take over: text, and layers with a style. */
  function styledSheets(l, W, H, k, X, Y, src, mask) {
    const [s, t] = sheet(1, W, H);
    drawContent(t, l, k, src, X, Y);
    if (mask) { t.globalCompositeOperation = 'destination-in'; place(t, l, k, X, Y); t.imageSmoothingQuality = 'high'; t.drawImage(mask, 0, 0, l.w, l.h); t.globalCompositeOperation = 'source-over'; }
    t.setTransform(1, 0, 0, 1, 0, 0);
    return { front: s, behind: hasFx(l) ? styles(l, s, t, k, W, H) : null };
  }
  /** The same by the 2D canvas alone (where the graphics card cannot): folders only pass on whether they are shown and how opaque they are. */
  function compose2d(out, doc, k, srcOf, maskOf, opts) {
    const W = out.width, H = out.height, ctx = out.getContext('2d');
    const only0 = opts && opts.only ? (typeof opts.only === 'function' ? opts.only : (l) => l === opts.only) : null;
    const only = only0 ? (l) => only0(l) || parents(doc.layers, l).some(only0) : null;
    ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.globalAlpha = 1; ctx.globalCompositeOperation = 'source-over'; ctx.filter = 'none';
    ctx.clearRect(0, 0, W, H);
    if (doc.bg && doc.bg !== 'transparent' && !only) { ctx.fillStyle = doc.bg; ctx.fillRect(0, 0, W, H); }
    for (const l of doc.layers) {
      if (l.type === 'group' || !shows(doc.layers, l) || (only && !only(l))) continue;
      if (l.type === 'adjust' && l.kind && l.kind !== 'basic') continue;
      const through = parents(doc.layers, l).reduce((a, g) => a * Math.max(0, Math.min(1, (g.opacity == null ? 100 : g.opacity) / 100)), 1);
      const mask = maskOf(l), alpha = through * Math.max(0, Math.min(1, (l.opacity == null ? 100 : l.opacity) / 100)), fill = Math.max(0, Math.min(1, (l.fill == null ? 100 : l.fill) / 100));
      if (!alpha) continue;
      const fx = l.type !== 'adjust' && hasFx(l);
      if (l.type !== 'adjust' && !mask && !fx) {
        ctx.globalAlpha = alpha * fill; ctx.globalCompositeOperation = canvasBlend(l.blend);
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
      ctx.globalCompositeOperation = l.type === 'adjust' ? 'source-over' : canvasBlend(l.blend);
      if (behind) { ctx.globalAlpha = alpha; ctx.drawImage(behind, 0, 0); }
      ctx.globalAlpha = alpha * (l.type === 'adjust' ? 1 : fill);
      ctx.drawImage(s, 0, 0);
      ctx.globalAlpha = 1; ctx.globalCompositeOperation = 'source-over';
    }
    return out;
  }

  /** How far a composition's blurs, shadows, glows and outlines reach, in its pixels. */
  function reach(d) {
    let m = 0;
    for (const l of d.layers) {
      if (l.type === 'adjust' && l.blur) m = Math.max(m, l.blur * 3);
      const f = l.fx;
      if (!f) continue;
      if (f.shadow && f.shadow.on) m = Math.max(m, (f.shadow.dist == null ? 12 : f.shadow.dist) + (f.shadow.blur == null ? 12 : f.shadow.blur) * 2);
      if (f.glow && f.glow.on) m = Math.max(m, (f.glow.size == null ? 16 : f.glow.size) * 2);
      if (f.stroke && f.stroke.on) m = Math.max(m, f.stroke.size == null ? 4 : f.stroke.size);
    }
    return Math.min(1024, Math.ceil(m) + 2);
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

  /** The guided filter: p (0…1) made smooth where the guide I is smooth, and kept sharp along I's edges — window (2r+1)², eps: how flat counts as smooth. */
  function guided(p, I, W, H, r, eps) {
    const N = W * H, Ip = new Float32Array(N), II = new Float32Array(N);
    for (let i = 0; i < N; i++) { Ip[i] = I[i] * p[i]; II[i] = I[i] * I[i]; }
    const mI = boxBlur(I, W, H, r), mP = boxBlur(p, W, H, r), mIp = boxBlur(Ip, W, H, r), mII = boxBlur(II, W, H, r), a = new Float32Array(N), b = new Float32Array(N);
    for (let i = 0; i < N; i++) { a[i] = (mIp[i] - mI[i] * mP[i]) / (mII[i] - mI[i] * mI[i] + eps); b[i] = mP[i] - a[i] * mI[i]; }
    const mA = boxBlur(a, W, H, r), mB = boxBlur(b, W, H, r), out = new Float32Array(N);
    for (let i = 0; i < N; i++) { const v = mA[i] * I[i] + mB[i]; out[i] = v < 0 ? 0 : v > 1 ? 1 : v; }
    return out;
  }

  const TOOLS = [
    ['move', 'arrow-pointer', 'Move, resize and turn layers (V)'], ['marquee', 'expand', 'Rectangle selection (M)'], ['ellipse', 'circle', 'Ellipse selection (Shift+M)'],
    ['lasso', 'draw-polygon', 'Lasso: draw a selection freehand (L)'], ['pen', 'pen-nib', 'Pen: click to set points, drag to bend the line; click the first point to close (P)'], ['quick', 'highlighter', 'Quick selection: brush over what to select; it grows to the edges (W)'], ['wand', 'wand-magic-sparkles', 'Magic wand: select an area of like colour (Shift+W)'], ['eyedropper', 'eye-dropper', 'Eyedropper: take the colour under the pointer (I)'],
    ['heal', 'bandage', 'Spot healing: paint over something and it is filled in from its surroundings (J)'], ['stamp', 'stamp', 'Clone stamp: Alt-click where to copy from, then paint (S)'],
    ['retouch', 'droplet', 'Retouch: dodge, burn, blur, sharpen, smudge (O)'],
    ['brush', 'paintbrush', 'Brush (B)'], ['eraser', 'eraser', 'Eraser (E)'], ['bucket', 'fill-drip', 'Paint bucket: fill an area of like colour (G)'], ['gradient', 'circle-half-stroke', 'Gradient: drag from the foreground to the background colour (Shift+G)'],
    ['text', 'font', 'Text: click where the text goes (T)'], ['hand', 'hand', 'Hand: move the view (H, or hold Space)'], ['zoom', 'magnifying-glass', 'Zoom: click to zoom in, Alt-click to zoom out (Z)']];
  const PAINTS = ['brush', 'eraser', 'bucket', 'gradient'];
  const RETOUCH = [['dodge', 'Dodge', 'lightens what is brushed over'], ['burn', 'Burn', 'darkens what is brushed over'], ['blur', 'Blur', 'softens what is brushed over'], ['sharpen', 'Sharpen', 'makes what is brushed over crisper'], ['smudge', 'Smudge', 'drags colour along with the brush']];

  function create(app) {
    /* ---------------- state ---------------- */
    let doc = null, selId = null, shown = false, tool = 'move', target = 'pix';        // target: what the brush paints on a paint layer — its pixels or its mask
    const view = { zoom: 1, ox: 0, oy: 0, fit: true };
    const brush = { size: 60, hard: 60, opacity: 100, tip: Cat.pref('layers.tip', 'round'), pressure: Cat.pref('layers.pressure', 'size') }, opt = { feather: 0, tol: 32, contig: true, gradAlpha: false, refine: true, holes: true, healAI: Cat.pref('layers.healAI', false) || false }, quick = { size: 90 };
    let fg = Cat.pref('layers.fg', '#000000'), bg = Cat.pref('layers.bg', '#ffffff');
    const sources = new Map();      // photo id → { canvas, sig, loading }
    const bits = new Map();         // mask and pixel bitmaps by id (this session's; read from the store when first needed)
    const bitsLoading = new Set(), old = [];      // old: bitmaps that only undo steps still use, oldest first
    let hist = [], hi = -1;         // history: [{ label, json }]
    let selc = null, ants = null, antsPhase = 0, antsTimer = 0;      // the selection (alpha = selected), at the preview's size
    let clip = null, cloneSrc = null, dabC = null;                   // what was copied; where the clone stamp copies from; a scratch for its dabs
    const SIZED = ['brush', 'eraser', 'quick', 'stamp', 'heal', 'retouch'];     // tools with a brush circle
    const retouch = { mode: 'dodge', strength: 40 };
    const RUL = 18, viewOpt = { rulers: !!Cat.pref('layers.rulers', false), guides: Cat.pref('layers.guides', true) !== false, snap: Cat.pref('layers.snap', true) !== false };
    const TIPS = [['round', 'Round'], ['square', 'Square'], ['flat', 'Flat (calligraphy)'], ['chalk', 'Chalk'], ['spray', 'Spray']];
    const chalk = new Map();
    /** How hard a pen presses (0…1); a mouse or a finger counts as full. */
    const pressureOf = (e) => e && e.pointerType === 'pen' ? Math.max(0.02, e.pressure || 0) : 1;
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
    /** A bitmap was drawn on: the compositor takes it afresh. */
    const touch = (c) => { c._v = (c._v | 0) + 1; return c; };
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
    const snap = () => JSON.stringify({ w: doc.w, h: doc.h, bg: doc.bg, name: doc.name, layers: doc.layers, paths: doc.paths || [], guides: doc.guides || [] });
    function commit(label) {
      if (!doc) return;
      tidy(doc.layers);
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
      Object.assign(doc, { w: o.w, h: o.h, bg: o.bg, name: o.name, layers: o.layers, paths: o.paths || [], guides: o.guides || [] });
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
      const i = doc.layers.findIndex(x => x.id === selId), at = doc.layers[i];
      if (at && at.type === 'group' && at.open !== false && l.type !== 'group') { l.parent = at.id; doc.layers.splice(i, 0, l); }     // into the folder, on top of what it holds
      else { if (at && at.parent) l.parent = at.parent; doc.layers.splice(i < 0 ? doc.layers.length : i + 1, 0, l); }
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
    function addFill(gradient) {
      if (!doc) return null;
      const l = base('fill', gradient ? 'Gradient fill' : 'Colour fill'); l.color = fg;
      // a gradient: from a to b (fractions of the layer's box) through its stops
      if (gradient) l.grad = { type: 'linear', a: [0.5, 0], b: [0.5, 1], stops: [{ at: 0, color: fg, alpha: 1 }, { at: 1, color: bg, alpha: 1 }] };
      return push(l, false, l.name);
    }
    function addText(at) {
      if (!doc) return null;
      const l = base('text', 'Text');
      Object.assign(l, { text: 'Text', size: Math.round(Math.min(doc.w, doc.h) / 10), color: lum(fg) < 0.05 && doc.bg === '#000000' ? '#ffffff' : fg, bold: true, align: 'left' });
      [l.w, l.h] = textSize(l);
      if (at) { l.x = at[0] + l.w / 2; l.y = at[1]; }
      return push(l, false, 'Text');
    }
    function addAdjust(preset) {
      if (!doc) return null;
      const l = base('adjust', preset && preset.name || 'Adjustment');
      Object.assign(l, { brightness: 0, contrast: 0, saturation: 0, hue: 0, blur: 0, invert: false }, preset && preset.set);
      return push(l, false, l.name);
    }
    const ADJUSTS = {
      curves: () => ({ name: 'Curves', set: { kind: 'curves', curves: { rgb: [[0, 0], [1, 1]] } } }),
      levels: () => ({ name: 'Levels', set: { kind: 'levels', levels: { rgb: PJ.LayerGL.LEVEL0() } } }),
      huesat: () => ({ name: 'Hue / Saturation', set: { kind: 'huesat', hs: { all: { h: 0, s: 0, l: 0 } } } })
    };
    /** How bright what lies below a layer is: counts per level for red, green, blue and all together (256 each), from a small copy of the picture. */
    function histogramBelow(l) {
      const i = doc.layers.indexOf(l), k = Math.min(1, 320 / Math.max(doc.w, doc.h)), c = blank(doc.w * k, doc.h * k);
      const below = new Set(doc.layers.slice(0, i));
      compose(c, doc, c.width / doc.w, srcOf, maskOf, { only: (x) => below.has(x) });
      const d = c.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, c.width, c.height).data, out = { r: new Uint32Array(256), g: new Uint32Array(256), b: new Uint32Array(256), rgb: new Uint32Array(256) };
      for (let p = 0; p < d.length; p += 4) { if (d[p + 3] < 128) continue; out.r[d[p]]++; out.g[d[p + 1]]++; out.b[d[p + 2]]++; out.rgb[Math.round(0.299 * d[p] + 0.587 * d[p + 1] + 0.114 * d[p + 2])]++; }
      return out;
    }
    function drawHistogram(x, hist, W, H, color) {
      let max = 1; for (let i = 1; i < 255; i++) if (hist[i] > max) max = hist[i];
      x.fillStyle = color; x.beginPath(); x.moveTo(0, H);
      for (let i = 0; i < 256; i++) x.lineTo(i / 255 * W, H - Math.min(1, hist[i] / max) * H * 0.96);
      x.lineTo(W, H); x.closePath(); x.fill();
    }
    const CH = [['rgb', 'RGB'], ['r', 'Red'], ['g', 'Green'], ['b', 'Blue']], CHCOL = { rgb: '#d6d6d6', r: '#ff6b6b', g: '#5fd27a', b: '#6b9bff' };
    let adjCh = 'rgb', hsRange = 'all';
    /** The curve of a curves layer, to be pulled about: click adds a point, dragging moves it, dragging it off the box (or a double-click) takes it away. */
    function curveEditor(l) {
      const S = 232, dpr = window.devicePixelRatio || 1, c = h('canvas', { width: Math.round(S * dpr), height: Math.round(S * dpr), class: 'ly-curve', style: { width: S + 'px', height: S + 'px' } });
      const hist = histogramBelow(l);
      const pts = () => (l.curves[adjCh] || (l.curves[adjCh] = [[0, 0], [1, 1]]));
      let grab = -1;
      const paint = () => {
        const x = c.getContext('2d'); x.setTransform(dpr, 0, 0, dpr, 0, 0); x.clearRect(0, 0, S, S);
        x.fillStyle = '#15171b'; x.fillRect(0, 0, S, S);
        drawHistogram(x, hist[adjCh], S, S, 'rgba(255,255,255,.13)');
        x.strokeStyle = 'rgba(255,255,255,.09)'; x.lineWidth = 1; x.beginPath(); for (let i = 1; i < 4; i++) { x.moveTo(i * S / 4 + 0.5, 0); x.lineTo(i * S / 4 + 0.5, S); x.moveTo(0, i * S / 4 + 0.5); x.lineTo(S, i * S / 4 + 0.5); } x.moveTo(0, S); x.lineTo(S, 0); x.stroke();
        for (const [ch] of CH) { if (ch === adjCh || !l.curves[ch] || l.curves[ch].length < 2) continue; const t = PJ.LayerGL.curve(l.curves[ch], S); x.strokeStyle = CHCOL[ch]; x.globalAlpha = 0.35; x.beginPath(); for (let i = 0; i < S; i++) x.lineTo(i + 0.5, S - t[i] * S); x.stroke(); x.globalAlpha = 1; }
        const t = PJ.LayerGL.curve(pts(), S); x.strokeStyle = CHCOL[adjCh]; x.lineWidth = 1.6; x.beginPath(); for (let i = 0; i < S; i++) x.lineTo(i + 0.5, S - t[i] * S); x.stroke();
        x.fillStyle = '#fff'; x.strokeStyle = '#000'; x.lineWidth = 1;
        pts().forEach((p, i) => { x.beginPath(); x.arc(p[0] * S, S - p[1] * S, i === grab ? 5 : 3.6, 0, Math.PI * 2); x.fill(); x.stroke(); });
      };
      const at = (e) => { const r = c.getBoundingClientRect(); return [(e.clientX - r.left) / r.width, 1 - (e.clientY - r.top) / r.height]; };
      c.addEventListener('pointerdown', (e) => {
        const [px, py] = at(e), p = pts();
        grab = p.findIndex(q => Math.hypot((q[0] - px) * S, (q[1] - py) * S) < 9);
        if (grab < 0) { p.push([Math.max(0, Math.min(1, px)), Math.max(0, Math.min(1, py))]); p.sort((a, b) => a[0] - b[0]); grab = p.findIndex(q => q[0] === Math.max(0, Math.min(1, px))); }
        try { c.setPointerCapture(e.pointerId); } catch (_) { }
        paint(); redraw();
      });
      c.addEventListener('pointermove', (e) => {
        if (grab < 0) return;
        const [px, py] = at(e), p = pts(), lo = grab > 0 ? p[grab - 1][0] + 0.004 : 0, hi = grab < p.length - 1 ? p[grab + 1][0] - 0.004 : 1;
        // pulled well off the box: the point goes (the two ends stay)
        if (p.length > 2 && (py < -0.12 || py > 1.12 || px < -0.12 || px > 1.12)) { p.splice(grab, 1); grab = -1; paint(); redraw(); return; }
        p[grab] = [Math.max(lo, Math.min(hi, px)), Math.max(0, Math.min(1, py))]; paint(); redraw();
      });
      const done = () => { if (grab >= 0 || true) { grab = -1; paint(); commit('Curves'); } };
      c.addEventListener('pointerup', done); c.addEventListener('pointercancel', done);
      c.addEventListener('dblclick', (e) => { const [px, py] = at(e), p = pts(), i = p.findIndex(q => Math.hypot((q[0] - px) * S, (q[1] - py) * S) < 9); if (i >= 0 && p.length > 2) { p.splice(i, 1); paint(); redraw(); commit('Curves'); } });
      paint();
      return c;
    }
    /** Levels: the darkest and the lightest tones that are in the picture become black and white (a thousandth at either end is let go). */
    function autoLevels(l) {
      const hist = histogramBelow(l).rgb; let n = 0; for (const v of hist) n += v;
      if (!n) return;
      let lo = 0, hi = 255, s = 0; while (lo < 250 && (s += hist[lo]) < n * 0.001) lo++; s = 0; while (hi > lo + 4 && (s += hist[hi]) < n * 0.001) hi--;
      l.levels.rgb = Object.assign(PJ.LayerGL.LEVEL0(), l.levels.rgb, { inB: lo, inW: hi });
      commit('Auto levels'); renderProps(); redraw();
    }
    function removeLayer(l) {
      const i = doc.layers.indexOf(l);
      if (i < 0) return;
      const gone = new Set([l, ...(l.type === 'group' ? inside(doc.layers, l) : [])]);
      doc.layers = doc.layers.filter(x => !gone.has(x));
      selId = (doc.layers[Math.min(Math.max(0, i - gone.size + 1), doc.layers.length - 1)] || {}).id || null;
      commit(l.type === 'group' ? 'Delete group' : 'Delete layer'); renderAll();
    }
    /** A copy of a layer's entry with bitmaps of its own. */
    function cloneLayer(l) {
      const c = JSON.parse(JSON.stringify(l));
      c.id = Cat.uid('l');
      for (const key of ['mask', 'pix']) { const b = l[key] && bits.get(l[key].id); if (b) { const n = blank(b.width, b.height); n.getContext('2d').drawImage(b, 0, 0); const id = Cat.uid('k'); bits.set(id, n); c[key] = { id }; } else delete c[key]; }
      return c;
    }
    function duplicate(l) {
      const run = l.type === 'group' ? [...inside(doc.layers, l), l] : [l], ids = new Map();
      const copies = run.map(x => { const c = cloneLayer(x); ids.set(x.id, c.id); if (!whole(c)) { c.x += doc.w * 0.02; c.y += doc.h * 0.02; } return c; });
      for (const c of copies) if (c.parent && ids.has(c.parent)) c.parent = ids.get(c.parent);
      const top = copies[copies.length - 1]; top.name = l.name + ' copy';
      doc.layers.splice(doc.layers.indexOf(l) + 1, 0, ...copies);
      selId = top.id; commit(l.type === 'group' ? 'Duplicate group' : 'Duplicate layer'); renderAll();
    }
    /** One step up or down among the layers of the same folder (a folder moves with what it holds). */
    function move(l, by) {
      const sib = doc.layers.filter(x => (x.parent || null) === (l.parent || null)), i = sib.indexOf(l), j = i + by;
      if (i < 0 || j < 0 || j >= sib.length) return;
      const other = sib[j], runOf = (x) => x.type === 'group' ? [...inside(doc.layers, x), x] : [x], mine = runOf(l), set = new Set(mine);
      const rest = doc.layers.filter(x => !set.has(x)), theirs = runOf(other);
      const at = by > 0 ? rest.indexOf(other) + 1 : rest.indexOf(theirs[0]);
      rest.splice(at, 0, ...mine);
      doc.layers = rest;
      commit(by > 0 ? 'Bring forward' : 'Send backward'); renderAll();
    }
    /** An empty folder above the selected layer — or, with: the selected layer put into a new folder. */
    function addGroup(withSelected) {
      if (!doc) return null;
      const l = sel(), g = base('group', `Group ${doc.layers.filter(x => x.type === 'group').length + 1}`);
      g.blend = 'pass'; g.open = true;
      if (withSelected && l) {
        if (l.parent) g.parent = l.parent;
        const run = l.type === 'group' ? [...inside(doc.layers, l), l] : [l];
        doc.layers.splice(doc.layers.indexOf(l) + 1, 0, g);
        l.parent = g.id; void run;
        selId = g.id; commit('Group layers'); renderAll();
        return g;
      }
      const keep = selId; selId = l && l.type === 'group' ? null : keep;       // (a new folder goes beside a selected folder, not into it)
      if (l && l.type === 'group') { if (l.parent) g.parent = l.parent; doc.layers.splice(doc.layers.indexOf(l) + 1, 0, g); selId = g.id; commit('New group'); renderAll(); return g; }
      return push(g, false, 'New group');
    }
    /** The folder goes; what it held stays where it was. */
    function ungroup(g) {
      if (!g || g.type !== 'group') return;
      for (const x of doc.layers) if (x.parent === g.id) { if (g.parent) x.parent = g.parent; else delete x.parent; }
      const i = doc.layers.indexOf(g); doc.layers.splice(i, 1);
      selId = (doc.layers[Math.max(0, i - 1)] || {}).id || null;
      commit('Ungroup'); renderAll();
    }
    /** Clip a layer to the one below it (it shows only where that one shows), or release it. */
    function toggleClip(l) {
      if (!l) return;
      const sib = doc.layers.filter(x => (x.parent || null) === (l.parent || null));
      if (!l.clip && sib.indexOf(l) < 1) return UI.toast('There is no layer below this one to clip it to', 'circle-info');
      if (l.clip) delete l.clip; else l.clip = true;
      commit(l.clip ? 'Create clipping mask' : 'Release clipping mask'); renderAll();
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
    async function rasterize(d, which, onProgress, signal, ground, deep) {
      const W = d.w, H = d.h;
      if (W > MAX_EDGE || H > MAX_EDGE) throw new Error('The composition is larger than 16,384 pixels on a side');
      const used = d.layers.filter(l => l.visible !== false && (!which || which(l)));
      const full = new Map(), ids = [...new Set(used.filter(l => l.type === 'photo').map(l => l.photo))];
      for (let i = 0; i < ids.length; i++) {
        if (signal && signal.cancelled) return null;
        const p = Cat.get(ids[i]);
        onProgress && onProgress(0.8 * i / Math.max(1, ids.length), p ? `developing ${Cat.displayName(p)}` : '');
        if (!p || p.missing) continue;
        try {
          const res = await E.renderFull(p, P.clone(p.settings), null, deep ? { out16: true } : {});
          if (res) { const c = E.toCanvas(Object.assign({}, res, { space: 'srgb' })); full.set(p.id, deep && res.data16 ? { canvas: c, data16: res.data16, width: res.width, height: res.height } : c); }
        }
        catch (e) { console.warn('layers: full render', p.name, e); }
        E.dropFull();
      }
      for (const l of used) for (const [kind, ref] of [['mask', l.mask], ['pix', l.pix]]) if (ref && !bits.has(ref.id)) await readBits(kind, ref.id);
      onProgress && onProgress(0.85, 'putting the layers together');
      const srcFull = (l) => l.type === 'photo' ? full.get(l.photo) || null : l.type === 'paint' ? pixOf(l) : null;
      const only = which || ground === false ? (which || (() => true)) : null, GL = PJ.LayerGL;
      let out = deep ? null : Dec.makeCanvas(W, H), data = null, done = false;
      if (GL && GL.available()) {
        // piece by piece, so that a large picture does not need all of the graphics card's memory at once; the pieces overlap by what blurs and shadows reach
        const T = Math.min(deep ? 2048 : 4096, GL.maxSize()), M = W <= T && H <= T ? 0 : reach(d);
        if (deep) data = new Uint16Array(W * H * 4);
        done = true;
        pieces: for (let ty = 0; ty < H; ty += T) for (let tx = 0; tx < W; tx += T) {
          if (signal && signal.cancelled) { GL.drop(); return null; }
          const tw = Math.min(T, W - tx), th = Math.min(T, H - ty), x0 = Math.max(0, tx - M), y0 = Math.max(0, ty - M), x1 = Math.min(W, tx + tw + M), y1 = Math.min(H, ty + th + M);
          if (!GL.render(d, { k: 1, x: x0, y: y0, w: x1 - x0, h: y1 - y0, srcOf: srcFull, maskOf, sheets: styledSheets, only })) { done = false; break pieces; }
          if (deep) { const r = GL.read16(), rw = r.width; for (let y = 0; y < th; y++) { const from = ((y + ty - y0) * rw + tx - x0) * 4; data.set(r.data.subarray(from, from + tw * 4), ((ty + y) * W + tx) * 4); } }
          else GL.toCanvas(out, tx, ty, false, tx - x0, ty - y0, tw, th);
          onProgress && onProgress(0.85 + 0.07 * Math.min(1, (ty * W + (tx + tw) * th) / (W * H)), 'putting the layers together');
        }
        GL.drop();
      }
      if (!done) {
        // the 2D canvas alone (8 bits; a 16-bit file then holds 8-bit steps)
        if (!out) out = Dec.makeCanvas(W, H);
        compose2d(out, d, 1, (l) => { const s = srcFull(l); return s && s.canvas || s; }, maskOf, only ? { only } : null);
        if (deep) { const a = out.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, W, H).data; data = new Uint16Array(W * H * 4); for (let i = 0; i < a.length; i++) data[i] = a[i] * 257; }
      }
      for (const s of sheets) if (s) { s.width = s.height = 1; }
      return deep ? { width: W, height: H, data } : out;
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
        const gone = new Set(list); for (const g of list) if (g.type === 'group') for (const x of inside(doc.layers, g)) gone.add(x);
        const at = Math.min(...[...gone].map(l => doc.layers.indexOf(l))), low = doc.layers[at], into = low && low.parent && !gone.has(doc.layers.find(g => g.id === low.parent)) ? low.parent : (list.length === 1 && list[0].parent) || null;
        doc.layers = doc.layers.filter(l => !gone.has(l));
        const l = base('paint', list.length === 1 ? list[0].name : 'Merged'); const id = Cat.uid('k'); bits.set(id, c); l.pix = { id };
        if (into && doc.layers.some(g => g.id === into)) l.parent = into;
        doc.layers.splice(Math.min(at, doc.layers.length), 0, l); selId = l.id; target = 'pix';
        commit(label); renderAll();
      });
    }
    function mergeDown() {
      const l = sel();
      if (!doc || !l) return Promise.resolve();
      if (l.type === 'group') return mergeLayers([l], 'Merge group');
      const sib = doc.layers.filter(x => (x.parent || null) === (l.parent || null)), below = sib[sib.indexOf(l) - 1];
      if (!below) { UI.toast('There is no layer below to merge into', 'circle-info'); return Promise.resolve(); }
      if (below.type === 'group') { UI.toast('The layer below is a group — merge the group first, or drag this layer into it', 'circle-info'); return Promise.resolve(); }
      return mergeLayers([below, l], 'Merge down');
    }
    function flatten() { return doc ? mergeLayers(doc.layers.filter(l => shows(doc.layers, l)), 'Flatten image') : Promise.resolve(); }
    function stampVisible() {
      if (!doc) return Promise.resolve();
      return busy('Stamp visible…', async () => { const c = await rasterize(doc, null, null, null, false); if (!c) return; selId = (doc.layers[doc.layers.length - 1] || {}).id; addPaint('Stamp', c, true); commit('Stamp visible'); renderAll(); });
    }
    /** A photo, text or colour layer becomes pixels that can be painted on. */
    function rasterizeLayer(l) { return l && l.type !== 'paint' && l.type !== 'adjust' ? mergeLayers([l], 'Rasterize layer') : Promise.resolve(); }

    /* ---------------- selection ---------------- */
    /** The selection is kept at the picture's own size (a very large picture's a little smaller), so that what is cut, masked or filled along it is sharp. */
    const selScale = () => Math.min(1, SEL_EDGE / Math.max(doc.w, doc.h), Math.sqrt(SEL_PIXELS / (doc.w * doc.h)));
    function selCanvas() {
      const k = selScale(), w = Math.max(1, Math.round(doc.w * k)), hgt = Math.max(1, Math.round(doc.h * k));
      if (!selc || selc.width !== w || selc.height !== hgt) selc = blank(w, hgt);
      return selc;
    }
    function dropSelection() { selc = null; ants = null; clearInterval(antsTimer); antsTimer = 0; if (shown) drawOverlay(); syncBars(); }
    /** After the selection changed: is anything selected, and where is its edge (for the moving outline)? */
    /** The selection's edge as a bitmap of W × H (the size the picture is shown at): white where the outline runs. Null when nothing is selected. */
    function edgeOf(W, H) {
      let c = selc;
      if (W !== selc.width || H !== selc.height) { c = blank(W, H); const cx = c.getContext('2d', { willReadFrequently: true }); cx.imageSmoothingQuality = 'high'; cx.drawImage(selc, 0, 0, W, H); }
      const d = c.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, W, H).data, edge = new ImageData(W, H), e = edge.data;
      let any = false;
      const on = (x, y) => x >= 0 && y >= 0 && x < W && y < H && d[(y * W + x) * 4 + 3] >= 128;
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        if (!on(x, y)) continue;
        any = true;
        if (!on(x - 1, y) || !on(x + 1, y) || !on(x, y - 1) || !on(x, y + 1)) { const i = (y * W + x) * 4; e[i] = e[i + 1] = e[i + 2] = e[i + 3] = 255; }
      }
      if (!any) return null;
      const out = blank(W, H); out.getContext('2d').putImageData(edge, 0, 0);
      return out;
    }
    /** The edge for the picture as it is shown now (sizes are taken in steps, so that zooming does not work it out for every frame). */
    function antsNow(dpr) {
      const step = (v, max) => Math.max(16, Math.min(max, Math.round(Math.pow(2, Math.round(Math.log2(Math.max(1, v)) * 8) / 8))));
      const W = step(doc.w * view.zoom * dpr, Math.min(selc.width, 4096)), H = Math.max(16, Math.min(selc.height, Math.round(W * doc.h / doc.w)));
      if (!ants || ants.width !== W || ants.height !== H) ants = edgeOf(W, H);
      return ants;
    }
    function selectionChanged() {
      // (whether anything is selected is told on a copy no larger than the preview)
      const f = Math.min(1, PREVIEW / Math.max(selc.width, selc.height));
      ants = edgeOf(Math.max(1, Math.round(selc.width * f)), Math.max(1, Math.round(selc.height * f)));
      if (!ants) return dropSelection();
      if (!antsTimer) antsTimer = setInterval(() => { antsPhase = (antsPhase + 1) % 8; if (shown && ants) drawOverlay(); }, 140);
      drawOverlay(); syncBars();
    }
    /** Add a shape to the selection (or take it away, or start afresh). draw(ctx) paints the shape in document coordinates. */
    function select(draw, mode, firm) {
      const c = selCanvas(), x = c.getContext('2d'), k = c.width / doc.w;
      let shape = blank(c.width, c.height);
      const sx = shape.getContext('2d');
      sx.setTransform(k, 0, 0, k, 0, 0); sx.fillStyle = '#fff'; draw(sx); sx.setTransform(1, 0, 0, 1, 0, 0);
      if (firm > 1.3) {
        // a shape that was found on the smaller preview and enlarged: its edge is made as crisp again as it was there
        const id = sx.getImageData(0, 0, c.width, c.height), a = id.data;
        for (let i = 3; i < a.length; i += 4) { const v = a[i]; if (v !== 0 && v !== 255) a[i] = Math.max(0, Math.min(255, Math.round((v - 127.5) * firm + 127.5))); }
        sx.putImageData(id, 0, 0);
      }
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
    const selectBitmap = (s, mode, soft) => select((cx) => { cx.save(); cx.setTransform(1, 0, 0, 1, 0, 0); cx.imageSmoothingQuality = 'high'; cx.drawImage(s, 0, 0, cx.canvas.width, cx.canvas.height); cx.restore(); }, mode, soft ? 0 : selCanvas().width / s.width);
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
      if (final && c.width > W * 1.3) return selectBitmap(alphaCanvas(m, W, H), q.sub ? 'sub' : 'add');
      x.globalCompositeOperation = q.sub ? 'destination-out' : 'source-over';
      x.imageSmoothingQuality = 'high'; x.drawImage(alphaCanvas(m, W, H), 0, 0, c.width, c.height);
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
    async function selectSubject(kind) {
      kind = kind || 'subject';
      if (!doc || !comp || !PJ.AIMask || !PJ.AIMask.probability) return;
      const K = PJ.AIMask.KINDS[kind] || PJ.AIMask.KINDS.subject, flip = !!K.invert;
      draw();
      UI.activity(K.busy || 'Looking at the picture…', null);
      try {
        const W = comp.width, H = comp.height, img = comp.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, W, H);
        const prob = await PJ.AIMask.probability(flip ? 'subject' : kind, { data: img.data, width: W, height: H });
        if (prob.found === false) throw new Error(kind === 'sky' ? 'No sky was found in this picture' : kind === 'people' ? 'No people were found in this picture' : 'No clear subject was found in this picture');
        selectBitmap(alphaFromProb(prob, W, H), 'new', true);
        if (!selc && kind !== 'subject') throw new Error(kind === 'sky' ? 'No sky was found in this picture' : 'Nothing of that kind was found in this picture');
        if (flip) selectInverse();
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
      touch(c);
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
    /** One touch of the brush. pr: how hard the pen presses (0…1) — it makes the touch smaller, fainter or both, as the brush is set. */
    function dab(st, x, y, pr) {
      pr = pr == null ? 1 : pr;
      const by = brush.pressure, sizeK = pr < 1 && (by === 'size' || by === 'both') ? Math.max(0.08, pr) : 1, alphaK = pr < 1 && (by === 'opacity' || by === 'both') ? Math.max(0.04, pr) : 1;
      const p = st.m.transformPoint(new DOMPoint(x, y)), f = st.c.width / st.l.w, r = Math.max(0.5, brush.size / 2 / (st.l.scale || 1) * f * sizeK);
      const g = strokeBuf.getContext('2d'), hard = Math.min(0.98, brush.hard / 100), tip = brush.tip || 'round';
      const soft = () => { const grad = g.createRadialGradient(0, 0, r * hard, 0, 0, r); grad.addColorStop(0, rgba(st.color, 1)); grad.addColorStop(1, rgba(st.color, 0)); return grad; };
      g.save(); g.globalAlpha = alphaK; g.translate(p.x, p.y);
      if (tip === 'square') { g.fillStyle = rgba(st.color, 1); g.fillRect(-r, -r, r * 2, r * 2); }
      else if (tip === 'flat') { g.rotate(-Math.PI / 4); g.scale(1, 0.26); g.fillStyle = soft(); g.beginPath(); g.arc(0, 0, r, 0, Math.PI * 2); g.fill(); }
      else if (tip === 'spray') {
        g.fillStyle = rgba(st.color, 0.55);
        const n = Math.max(6, Math.round(r * 0.5)), dot = Math.max(0.6, r * 0.05);
        for (let i = 0; i < n; i++) { const a = Math.random() * Math.PI * 2, d = r * Math.sqrt(Math.random()); g.beginPath(); g.arc(Math.cos(a) * d, Math.sin(a) * d, dot, 0, Math.PI * 2); g.fill(); }
      } else if (tip === 'chalk') {
        // a grainy tip: a soft disc with specks knocked out of it, turned a little differently each time
        const key = Math.round(r) + '|' + st.color + '|' + brush.hard;
        let c = chalk.get(key);
        if (!c) {
          if (chalk.size > 12) chalk.clear();
          const d = Math.max(2, Math.ceil(r * 2)); c = blank(d, d);
          const cx = c.getContext('2d'), gr = cx.createRadialGradient(d / 2, d / 2, d / 2 * hard, d / 2, d / 2, d / 2);
          gr.addColorStop(0, rgba(st.color, 1)); gr.addColorStop(1, rgba(st.color, 0)); cx.fillStyle = gr; cx.fillRect(0, 0, d, d);
          cx.globalCompositeOperation = 'destination-out';
          for (let i = 0, n = Math.round(d * d * 0.09); i < n; i++) { cx.globalAlpha = 0.35 + Math.random() * 0.65; const s = 0.6 + Math.random() * Math.max(1, d / 28); cx.fillRect(Math.random() * d, Math.random() * d, s, s); }
          chalk.set(key, c);
        }
        g.rotate(Math.random() * Math.PI * 2); g.drawImage(c, -r, -r, r * 2, r * 2);
      } else { g.fillStyle = soft(); g.beginPath(); g.arc(0, 0, r, 0, Math.PI * 2); g.fill(); }
      g.restore();
    }
    /** One stroke through points of the document (what the brush does as the pointer moves). */
    function strokeThrough(pts, eraser) {
      const st = beginPaint(eraser);
      if (!st) return false;
      const step = Math.max(1, brush.size * 0.12);
      // (a point may carry a third number: how hard the pen pressed there)
      const pr = (q) => q[2] == null ? 1 : q[2];
      dab(st, pts[0][0], pts[0][1], pr(pts[0]));
      for (let i = 1; i < pts.length; i++) { const dx = pts[i][0] - pts[i - 1][0], dy = pts[i][1] - pts[i - 1][1], n = Math.max(1, Math.floor(Math.hypot(dx, dy) / step)); for (let j = 1; j <= n; j++) dab(st, pts[i - 1][0] + dx * j / n, pts[i - 1][1] + dy * j / n, pr(pts[i - 1]) + (pr(pts[i]) - pr(pts[i - 1])) * j / n); }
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
      const cur = sel();
      if (cur && cur.type === 'fill' && cur.grad && target !== 'mask' && !cur.locked) {
        // a gradient layer: the drag says where it starts and ends — nothing is painted, it can be dragged again
        const p = toLayer(cur, a[0], a[1]), q = toLayer(cur, b[0], b[1]);
        cur.grad.a = [p[0] / cur.w, p[1] / cur.h]; cur.grad.b = [q[0] / cur.w, q[1] / cur.h];
        commit('Gradient'); renderProps(); redraw();
        return;
      }
      const st = beginPaint(false);
      if (!st) return;
      const p0 = st.m.transformPoint(new DOMPoint(a[0], a[1])), p1 = st.m.transformPoint(new DOMPoint(b[0], b[1])), g = strokeBuf.getContext('2d');
      const grad = opt.gradType === 'radial' ? g.createRadialGradient(p0.x, p0.y, 0, p0.x, p0.y, Math.hypot(p1.x - p0.x, p1.y - p0.y) || 1) : g.createLinearGradient(p0.x, p0.y, p1.x, p1.y);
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
     * engine 'ai': the small fill model makes the material up (js/enhance.js; its file is downloaded the first time) —
     * it invents what could be there, where the other engine copies what is around. engine 'lama': the large fill
     * model does — slower to start and a larger download, and much better with large holes.
     */
    async function contentFill(mask, label, engine) {
      if (!doc) return;
      const ai = engine === 'ai' || engine === 'lama', kind = engine === 'lama' ? 'inpaintHQ' : 'inpaint';
      if (ai ? !(PJ.Enhance && PJ.Enhance.available()) : !(PJ.Fill && PJ.Fill.inpaint)) return UI.toast(ai ? 'AI fill is not available in this version of the app' : 'Content-aware fill is not part of this version', 'circle-info');
      const mk = mask || selc;
      if (!mk) return UI.toast('Select what should be filled first — or paint over it with the spot healing brush (J)', 'circle-info');
      if (ai && !(await PJ.Enhance.ensure(kind))) return;
      return busy(ai ? (kind === 'inpaintHQ' ? 'AI fill (large model; the first one takes a while to start)…' : 'AI fill…') : 'Content-aware fill…', async () => {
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
          const made = await PJ.Enhance.inpaint({ width: pw, height: ph, data: d }, hole, kind);      // (the model stays loaded until the tab is left: the next fill starts at once)
          img.data.set(made.data);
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
    function selCanvasSize() { const k = selScale(); return blank(Math.max(1, Math.round(doc.w * k)), Math.max(1, Math.round(doc.h * k))); }
    /** Spot healing: what was painted over is filled in from its surroundings. */
    const healStroke = (pts, engine) => contentFill(strokeMask(pts, brush.size), 'Spot healing', engine || (opt.healAI === 'lama' ? 'lama' : opt.healAI ? 'ai' : ''));

    /* ---------------- depth blur ---------------- */
    /**
     * The picture blurred by how far each part is from the distance in focus. D: Float32 depth (0 far … 1 near) of
     * w0 × h0; o: { focus 0…1, range 0…1 (how far from the focus still counts as sharp), amount (the largest blur,
     * in pixels of the output) }. Draws into ctx (w × h) from src.
     */
    function drawDepthBlur(ctx, src, w, hgt, D, w0, h0, o) {
      ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.globalCompositeOperation = 'source-over'; ctx.filter = 'none'; ctx.clearRect(0, 0, w, hgt);
      ctx.imageSmoothingQuality = 'high'; ctx.drawImage(src, 0, 0, w, hgt);
      const STEPS = 4, N = w0 * h0, span = Math.max(0.05, Math.max(o.focus, 1 - o.focus) - o.range);
      const tmp = blank(w, hgt), tx = tmp.getContext('2d');
      for (let i = 1; i <= STEPS; i++) {
        // where the blur wanted is at least this step's: the picture blurred that much, laid over what is there
        const img = new ImageData(w0, h0), a = img.data, lo = (i - 1) / STEPS;
        for (let p = 0, q = 0; p < N; p++, q += 4) { const coc = Math.max(0, Math.min(1, (Math.abs(D[p] - o.focus) - o.range) / span)), t = Math.max(0, Math.min(1, (coc - lo) * STEPS)); a[q] = a[q + 1] = a[q + 2] = 255; a[q + 3] = Math.round(t * t * (3 - 2 * t) * 255); }
        const m = blank(w0, h0); m.getContext('2d').putImageData(img, 0, 0);
        tx.setTransform(1, 0, 0, 1, 0, 0); tx.globalCompositeOperation = 'copy'; tx.filter = `blur(${(o.amount * i / STEPS).toFixed(2)}px)`; tx.drawImage(src, 0, 0, w, hgt);
        tx.filter = 'none'; tx.globalCompositeOperation = 'destination-in'; tx.imageSmoothingQuality = 'high'; tx.drawImage(m, 0, 0, w, hgt);
        ctx.drawImage(tmp, 0, 0);
      }
    }
    /** Filter → Depth Blur: the depth model says how far away each part is; what is away from the chosen distance is blurred, onto a new layer. */
    async function depthBlur(preset) {
      if (!doc) return;
      if (!PJ.Enhance || !PJ.Enhance.available() || !PJ.Enhance.depth) return UI.toast('Depth blur is not available in this version of the app', 'circle-info');
      if (!(await PJ.Enhance.ensure('depth'))) return;
      draw();
      const W = comp.width, H = comp.height, N = W * H, pic = comp.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, W, H);
      let D;
      UI.activity('Measuring how far things are…', null);
      try {
        const d = await PJ.Enhance.depth({ width: W, height: H, data: pic.data });
        // the model's coarse answer, enlarged, and its steps drawn to the picture's own edges
        const small = blank(d.w, d.h), id = new ImageData(d.w, d.h); for (let i = 0; i < d.data.length; i++) { id.data[i * 4] = id.data[i * 4 + 1] = id.data[i * 4 + 2] = Math.round(d.data[i] * 255); id.data[i * 4 + 3] = 255; }
        small.getContext('2d').putImageData(id, 0, 0);
        const up = blank(W, H), ux = up.getContext('2d', { willReadFrequently: true }); ux.imageSmoothingQuality = 'high'; ux.drawImage(small, 0, 0, W, H);
        const u = ux.getImageData(0, 0, W, H).data, raw = new Float32Array(N), I = new Float32Array(N);
        for (let p = 0, q = 0; p < N; p++, q += 4) { raw[p] = u[q] / 255; I[p] = (0.299 * pic.data[q] + 0.587 * pic.data[q + 1] + 0.114 * pic.data[q + 2]) / 255; }
        D = guided(raw, I, W, H, Math.max(2, Math.round(W / 250)), 0.002);
      } catch (e) { UI.activity(''); return UI.toast('Depth could not be measured: ' + (e && e.message || e), 'triangle-exclamation'); }
      UI.activity('');
      // in focus to begin with: what is nearest (the 90th hundredth of the depths)
      const sorted = Float32Array.from(D).sort(), o = Object.assign({ focus: Math.round(sorted[Math.floor(N * 0.9)] * 100), range: 12, amount: Math.max(4, Math.round(Math.max(doc.w, doc.h) / 160)) }, preset || {});
      const params = (scale) => ({ focus: o.focus / 100, range: o.range / 100, amount: o.amount * scale });
      const run = () => busy('Depth blur…', async () => {
        const full = await fullPicture();
        if (!full) return;
        const out = blank(doc.w, doc.h);
        drawDepthBlur(out.getContext('2d'), full, doc.w, doc.h, D, W, H, params(1));
        selId = (doc.layers[doc.layers.length - 1] || {}).id;
        addPaint('Depth blur', out, true); commit('Depth blur'); renderAll();
      });
      if (preset && preset.apply) return run();
      const fitK = Math.min(1, 720 / W, Math.max(240, innerHeight - 330) / H), pv = h('canvas', { width: Math.round(W * fitK), height: Math.round(H * fitK), class: 'ly-refine', title: 'Click what should be sharp' }), px = pv.getContext('2d');
      const paint = () => drawDepthBlur(px, comp, pv.width, pv.height, D, W, H, params(pv.width / doc.w));
      const later = UI.debounce(paint, 30);
      const sl = (label, key, min, max) => UI.slider({ label, min, max, def: o[key], value: o[key], signed: false, onInput: (v) => { o[key] = v; later(); } });
      const focus = sl('Focus', 'focus', 0, 100);
      pv.addEventListener('click', (e) => { const r = pv.getBoundingClientRect(), x = Math.floor((e.clientX - r.left) / r.width * W), y = Math.floor((e.clientY - r.top) / r.height * H); o.focus = Math.round(D[Math.max(0, Math.min(N - 1, y * W + x))] * 100); focus.set && focus.set(o.focus); paint(); });
      UI.modal({
        title: 'Depth Blur', icon: 'droplet', wide: true,
        body: h('div', null, h('div', { class: 'ly-refine-view', style: { margin: '0 auto 10px', width: 'fit-content' } }, pv), focus.el, sl('Sharp range', 'range', 0, 60).el, sl('Blur', 'amount', 1, Math.max(40, Math.round(Math.max(doc.w, doc.h) / 40))).el,
          h('div', { class: 'muted small', style: { marginTop: '6px', lineHeight: 1.45 } }, 'Click the picture to say what should be sharp (Focus: 0 is the farthest thing, 100 the nearest). The result is a new layer on top; the layers below stay as they are.')),
        buttons: [{ label: 'Cancel' }, { label: 'Apply', primary: true, onClick: () => { run(); } }]
      });
      paint();
    }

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
      const what = h('select', { style: { width: '100%' } }, h('option', { value: 'fg' }, 'Foreground colour'), h('option', { value: 'bg' }, 'Background colour'), selc ? h('option', { value: 'aware' }, 'Content-aware') : null,
        selc && canAi ? h('option', { value: 'ai' }, 'Content-aware — small AI model') : null,
        selc && canAi ? h('option', { value: 'lama' }, 'Content-aware — large AI model') : null,
        h('option', { value: '#000000' }, 'Black'), h('option', { value: '#808080' }, '50% grey'), h('option', { value: '#ffffff' }, 'White'));
      what.value = selc ? 'aware' : 'fg';
      const op = h('input', { type: 'number', min: 1, max: 100, value: 100, style: { width: '80px' } }); op.addEventListener('keydown', e => e.stopPropagation());
      const field = (label, c) => h('label', { class: 'field' }, h('span', null, label), c);
      UI.modal({
        title: 'Fill', icon: 'fill-drip',
        body: h('div', null, h('div', { class: 'form-grid' }, field('Contents', what), field('Opacity %', op)),
          selc ? h('div', { class: 'muted small', style: { marginTop: '10px', lineHeight: 1.5 } }, 'Content-aware copies what is around the selection. The AI models make up what could be there: the small one is quick, the large one (a larger download) does better with large areas.') : null),
        buttons: [{ label: 'Cancel' }, { label: 'OK', primary: true, onClick: () => {
          const v = what.value, a = Math.max(0.01, Math.min(1, (+op.value || 100) / 100));
          if (v === 'aware') contentFill(); else if (v === 'ai' || v === 'lama') contentFill(null, null, v); else fillWith(v === 'fg' ? fg : v === 'bg' ? bg : v, a);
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
        ? [find('Select', 'Deselect'), find('Select', 'Inverse'), find('Select', 'Select and Mask'), '-', find('Edit', 'Fill…'), M.Edit.find(it => it !== '-' && it.label === 'Content-Aware Fill'), find('Edit', 'Content-Aware Fill (AI'), find('Edit', 'Content-Aware Fill (large'), find('Edit', 'Stroke'), '-', find('Layer', 'Layer via Copy'), find('Edit', 'Copy'), find('Edit', 'Cut'), find('Edit', 'Paste'), '-',
          find('Layer', 'Add Mask'), find('Image', 'Crop to Selection'), '-', find('Select', 'Expand'), find('Select', 'Contract'), find('Select', 'Feather')]
        : [find('Edit', 'Paste'), find('Select', 'All'), find('Select', 'Subject'), '-', find('Layer', 'Layer Style'), find('Layer', 'Duplicate Layer'), find('Layer', 'Delete Layer'), find('Layer', 'Rasterize Layer'),
          l && l.type === 'photo' ? { label: 'Edit in Develop', action: () => app.openDevelop(l.photo) } : null, '-', find('Layer', 'Group Layer'), M.Layer.find(it => it !== '-' && /Clipping Mask/.test(it.label)), '-', find('Layer', 'Bring Forward'), find('Layer', 'Send Backward'), find('Layer', 'Merge ')];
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
    /** Layer → Remove Background: what the mask model takes for the layer's subject stays, the rest is hidden by a mask (which can be painted on). */
    async function removeBackground(l) {
      if (!l || !PJ.AIMask || !PJ.AIMask.probability) return;
      if (l.type === 'photo') return subjectMask(l);
      if (l.type === 'adjust' || l.type === 'group' || l.type === 'fill') return UI.toast('Select a layer that shows a picture first', 'circle-info');
      UI.activity('Finding the subject…', null);
      try {
        draw();
        const c = blank(comp.width, comp.height), keep = [l.opacity, l.blend, l.clip, l.mask];
        Object.assign(l, { opacity: 100, blend: 'source-over' }); delete l.clip; delete l.mask;
        try { compose(c, doc, c.width / doc.w, srcOf, maskOf, { only: l }); } finally { Object.assign(l, { opacity: keep[0], blend: keep[1] }); if (keep[2]) l.clip = true; if (keep[3]) l.mask = keep[3]; }
        const flat = blank(c.width, c.height), fx = flat.getContext('2d', { willReadFrequently: true }); fx.fillStyle = '#808080'; fx.fillRect(0, 0, flat.width, flat.height); fx.drawImage(c, 0, 0);
        const prob = await PJ.AIMask.probability('subject', { data: fx.getImageData(0, 0, flat.width, flat.height).data, width: flat.width, height: flat.height });
        if (!prob.found) throw new Error('No clear subject was found in this layer');
        const [m] = fork(l, 'mask'), x = m.getContext('2d');
        x.clearRect(0, 0, m.width, m.height); x.setTransform(docToBits(l, m)); x.imageSmoothingQuality = 'high'; x.drawImage(alphaFromProb(prob, c.width, c.height), 0, 0, doc.w, doc.h); x.setTransform(1, 0, 0, 1, 0, 0);
        touch(m); commit('Remove background'); renderAll();
      } catch (e) { UI.toast(String(e && e.message || e), 'triangle-exclamation'); }
      UI.activity('');
    }

    /* ---------------- Select and Mask: a selection's edge worked over ---------------- */
    /**
     * What the workspace does to a selection (all at the preview's size). a0: the selection (0…1), I: the picture's
     * brightness, brushed: Uint8 alpha of where the refine brush went (or null), o: { shift, smooth, radius, contrast,
     * feather, brush } in the preview's pixels.
     */
    function refineSelection(a0, I, W, H, brushed, o) {
      const blur2 = (a, r) => r >= 1 ? boxBlur(boxBlur(a, W, H, Math.round(r)), W, H, Math.round(r)) : a, c01 = (v) => v < 0 ? 0 : v > 1 ? 1 : v;
      let a = a0;
      if (o.shift) { const b = blur2(a, Math.max(1, Math.abs(o.shift))), th = o.shift > 0 ? 0.2 : 0.8; a = b.map(v => c01((v - th) / 0.2 + 0.5)); }         // the edge moved out or in
      if (o.smooth) a = blur2(a, Math.max(1, o.smooth)).map(v => c01((v - 0.5) * 3 + 0.5));                                                               // bumps of the outline evened out
      if (o.radius) {
        // within this distance of the edge the picture's own edges decide what is in
        const r = Math.max(1, Math.round(o.radius)), g = guided(a, I, W, H, r, 0.0015), m = boxBlur(a, W, H, r);
        a = a.map((v, i) => m[i] > 0.985 ? 1 : m[i] < 0.015 ? 0 : c01((g[i] - 0.12) / 0.76));
      }
      if (brushed) {
        // under the refine brush: fine, half-transparent detail (hair, fur) is taken from the picture
        const g = guided(a, I, W, H, Math.max(3, Math.round(o.brush * 0.3)), 0.0006);
        a = a.map((v, i) => { const t = brushed[i * 4 + 3] / 255; return t ? v + (g[i] - v) * t : v; });
      }
      if (o.contrast) { const k = 1 + o.contrast / 20; a = a.map(v => c01((v - 0.5) * k + 0.5)); }
      if (o.feather) a = blur2(a, Math.max(1, o.feather));
      return a;
    }
    function selectAndMask() {
      if (!doc) return;
      if (!selc) return UI.toast('Select something first — Select → Subject finds what the picture shows, quick selection (W) brushes it together', 'circle-info');
      draw();
      const W = comp.width, H = comp.height, N = W * H, k = W / doc.w;
      const pic = comp.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, W, H).data, I = new Float32Array(N);
      for (let p = 0, i = 0; p < N; p++, i += 4) I[p] = (0.299 * pic[i] + 0.587 * pic[i + 1] + 0.114 * pic[i + 2]) / 255;
      const s0 = blank(W, H), s0x = s0.getContext('2d', { willReadFrequently: true }); s0x.imageSmoothingQuality = 'high'; s0x.drawImage(selc, 0, 0, W, H);
      const sd = s0x.getImageData(0, 0, W, H).data, A0 = new Float32Array(N); for (let p = 0; p < N; p++) A0[p] = sd[p * 4 + 3] / 255;
      const saved = Cat.pref('layers.refine', {}), o = { radius: 0, smooth: 0, feather: 0, contrast: 0, shift: 0, brush: saved.brush || 80, view: saved.view || 'overlay', out: saved.out || 'selection' };
      const brushed = blank(W, H), bx = brushed.getContext('2d', { willReadFrequently: true });
      let A = A0, touched = false, done = false;
      const fitK = Math.min(1, (Math.min(1240, innerWidth - 40) - 300) / W, Math.max(240, innerHeight - 220) / H), vc = h('canvas', { width: W, height: H, class: 'ly-refine', style: { width: Math.round(W * fitK) + 'px', height: Math.round(H * fitK) + 'px' } }), vx = vc.getContext('2d');
      const paint = () => {
        const img = vx.createImageData(W, H), d = img.data, v = o.view;
        for (let p = 0, i = 0; p < N; p++, i += 4) {
          const a = A[p];
          if (v === 'mask') { d[i] = d[i + 1] = d[i + 2] = Math.round(a * 255); }
          else if (v === 'black') { d[i] = pic[i] * a; d[i + 1] = pic[i + 1] * a; d[i + 2] = pic[i + 2] * a; }
          else if (v === 'white') { const w = 255 * (1 - a); d[i] = pic[i] * a + w; d[i + 1] = pic[i + 1] * a + w; d[i + 2] = pic[i + 2] * a + w; }
          else { const t = (1 - a) * 0.55; d[i] = pic[i] * (1 - t) + 255 * t; d[i + 1] = pic[i + 1] * (1 - t) + 40 * t; d[i + 2] = pic[i + 2] * (1 - t) + 40 * t; }     // what is not selected, under red
          d[i + 3] = 255;
        }
        vx.putImageData(img, 0, 0);
      };
      const compute = () => { A = refineSelection(A0, I, W, H, touched ? bx.getImageData(0, 0, W, H).data : null, { shift: o.shift * k, smooth: o.smooth * k, radius: o.radius * k, contrast: o.contrast, feather: o.feather * k, brush: o.brush * k }); paint(); };
      const later = UI.debounce(compute, 60);
      // the refine brush: paint along hair and other fine edges; Alt takes the brushing away again
      let down = null;
      const at = (e) => { const r = vc.getBoundingClientRect(); return [(e.clientX - r.left) / r.width * W, (e.clientY - r.top) / r.height * H]; };
      const mark = (a, b, erase) => {
        bx.globalCompositeOperation = erase ? 'destination-out' : 'source-over'; bx.strokeStyle = '#fff'; bx.lineWidth = Math.max(2, o.brush * k); bx.lineCap = 'round';
        bx.beginPath(); bx.moveTo(a[0], a[1]); bx.lineTo(b[0] + 0.01, b[1]); bx.stroke();
        vx.strokeStyle = erase ? 'rgba(255,255,255,.35)' : 'rgba(80,220,120,.35)'; vx.lineWidth = Math.max(2, o.brush * k); vx.lineCap = 'round'; vx.beginPath(); vx.moveTo(a[0], a[1]); vx.lineTo(b[0] + 0.01, b[1]); vx.stroke();
      };
      vc.addEventListener('pointerdown', (e) => { down = at(e); try { vc.setPointerCapture(e.pointerId); } catch (_) { } mark(down, down, e.altKey); });
      vc.addEventListener('pointermove', (e) => { if (!down) return; const p = at(e); mark(down, p, e.altKey); down = p; });
      const up = () => { if (!down) return; down = null; touched = true; compute(); };
      vc.addEventListener('pointerup', up); vc.addEventListener('pointercancel', up);
      const sl = (label, key, min, max, tip) => { const s = UI.slider({ label, min, max, def: 0, value: o[key], signed: min < 0, onInput: (v) => { o[key] = v; later(); } }); s.el.title = tip; return s.el; };
      const views = UI.seg([{ label: 'Overlay', value: 'overlay', title: 'What is not selected lies under red' }, { label: 'On black', value: 'black' }, { label: 'On white', value: 'white' }, { label: 'Mask', value: 'mask', title: 'The selection itself: white is in, black is out' }], o.view, (v) => { o.view = v; paint(); });
      const outs = h('select', null, h('option', { value: 'selection' }, 'Selection'), h('option', { value: 'mask' }, 'Mask on the selected layer'), h('option', { value: 'layer' }, 'New layer with the selected part'));
      outs.value = o.out; outs.addEventListener('change', () => { o.out = outs.value; });
      const brushSize = UI.slider({ label: 'Brush size', min: 8, max: Math.max(300, Math.round(Math.max(doc.w, doc.h) / 6)), def: 80, value: o.brush, signed: false, onInput: (v) => { o.brush = v; } });
      const apply = () => {
        const img = new ImageData(W, H), d = img.data;
        for (let p = 0, i = 0; p < N; p++, i += 4) { d[i] = d[i + 1] = d[i + 2] = 255; d[i + 3] = Math.round(A[p] * 255); }
        const ac = blank(W, H); ac.getContext('2d').putImageData(img, 0, 0);
        selectBitmap(ac, 'new', true);
        Cat.setPref('layers.refine', { brush: o.brush, view: o.view, out: o.out });
        if (!selc) return;
        if (o.out === 'mask' && sel()) { addMask(sel(), true); dropSelection(); }
        else if (o.out === 'layer' && sel()) layerViaCopy().then(() => dropSelection());
      };
      UI.modal({
        title: 'Select and Mask', icon: 'wand-magic-sparkles', wide: true,
        body: h('div', { class: 'ly-refine-box' }, h('div', { class: 'ly-refine-view' }, vc),
          h('div', { class: 'ly-refine-side' },
            h('div', { class: 'lbl', style: { marginBottom: '4px' } }, 'Show'), views.el,
            h('div', { class: 'lbl', style: { margin: '12px 0 2px' } }, 'Refine brush'),
            h('div', { class: 'muted small', style: { lineHeight: 1.45, marginBottom: '4px' } }, 'Paint along hair, fur and other fine edges: there the picture decides what is in. Alt takes the brushing away.'), brushSize.el,
            h('div', { class: 'lbl', style: { margin: '12px 0 2px' } }, 'The whole edge'),
            sl('Radius', 'radius', 0, 60, 'How far from the outline the picture\'s own edges decide what is in'),
            sl('Smooth', 'smooth', 0, 60, 'Evens out a bumpy outline'), sl('Feather', 'feather', 0, 100, 'A soft edge'),
            sl('Contrast', 'contrast', 0, 100, 'A firmer edge'), sl('Shift edge', 'shift', -40, 40, 'Moves the outline out (+) or in (−)'),
            h('div', { class: 'lbl', style: { margin: '12px 0 4px' } }, 'Output to'), outs)),
        buttons: [{ label: 'Cancel' }, { label: 'OK', primary: true, onClick: () => { done = true; apply(); } }]
      });
      void done;
      paint();
    }

    /* ---------------- the pen: paths of straight and curved pieces ---------------- */
    let path = null, penSel = null;       // path: { pts: [{ x, y, ix, iy, ox, oy }], closed } — a corner has no handles (ix…: coming in, ox…: going out)
    function tracePath(cx, pa) {
      const p = pa.pts;
      if (!p.length) return;
      const piece = (a, b) => cx.bezierCurveTo(a.ox == null ? a.x : a.ox, a.oy == null ? a.y : a.oy, b.ix == null ? b.x : b.ix, b.iy == null ? b.y : b.iy, b.x, b.y);
      cx.moveTo(p[0].x, p[0].y);
      for (let i = 1; i < p.length; i++) piece(p[i - 1], p[i]);
      if (pa.closed && p.length > 1) { piece(p[p.length - 1], p[0]); cx.closePath(); }
    }
    const hasPath = () => !!(path && path.pts.length > 1);
    const needPath = () => { if (hasPath()) return true; UI.toast('Draw a path with the pen first (P): click to set points, drag to bend the line', 'circle-info'); return false; };
    function pathToSelection(mode) { if (!needPath()) return; select((cx) => { cx.beginPath(); tracePath(cx, path); cx.closePath(); cx.fill(); }, mode || 'new'); }
    function paintPath(fill) {
      if (!needPath()) return;
      const st = beginPixels(fill ? 'Shape' : 'Stroke');
      if (!st) return;
      const g = strokeBuf.getContext('2d');
      g.setTransform(st.m); g.beginPath(); tracePath(g, path);
      if (fill) { g.fillStyle = fg; g.fill(); } else { g.strokeStyle = fg; g.lineWidth = Math.max(1, brush.size); g.lineCap = 'round'; g.lineJoin = 'round'; g.stroke(); }
      g.setTransform(1, 0, 0, 1, 0, 0);
      lay(st, false, brush.opacity / 100);
      commit(fill ? 'Fill path' : 'Stroke path'); renderAll();
    }
    function pathToMask() { if (!needPath() || !sel()) return; const keep = selc; selc = null; pathToSelection('new'); if (selc) addMask(sel(), true); selc = keep; if (selc) selectionChanged(); else dropSelection(); }
    async function savePath() {
      if (!needPath()) return;
      const n = await UI.prompt('Save path', `Path ${(doc.paths || []).length + 1}`);
      if (!n) return;
      (doc.paths || (doc.paths = [])).push({ id: Cat.uid('p'), name: n, closed: path.closed, pts: JSON.parse(JSON.stringify(path.pts)) });
      commit('Save path'); renderOptions();
    }
    function loadPath(id) { const p = (doc.paths || []).find(x => x.id === id); if (!p) return; path = { closed: !!p.closed, pts: JSON.parse(JSON.stringify(p.pts)) }; penSel = null; if (tool !== 'pen') setTool('pen'); renderOptions(); drawOverlay(); }
    function deletePath(id) { doc.paths = (doc.paths || []).filter(x => x.id !== id); commit('Delete path'); renderOptions(); }
    function setPath(p) { path = p ? { closed: !!p.closed, pts: JSON.parse(JSON.stringify(p.pts)) } : null; penSel = null; renderOptions(); drawOverlay(); }
    function penDown(e, x, y) {
      if (!path) path = { pts: [], closed: false };
      const p = path.pts, near = (px, py) => Math.hypot((px - x) * view.zoom, (py - y) * view.zoom) < 9;
      if (penSel != null && p[penSel]) {
        const a = p[penSel];
        if (a.ox != null && near(a.ox, a.oy)) { drag = { kind: 'pen', what: 'out', i: penSel }; return; }
        if (a.ix != null && near(a.ix, a.iy)) { drag = { kind: 'pen', what: 'in', i: penSel }; return; }
      }
      const hit = p.findIndex(a => near(a.x, a.y));
      if (hit === 0 && !path.closed && p.length > 2 && !e.ctrlKey) { path.closed = true; penSel = 0; drawOverlay(); renderOptions(); return; }
      if (hit >= 0) {
        if (e.altKey) { delete p[hit].ix; delete p[hit].iy; delete p[hit].ox; delete p[hit].oy; }           // Alt-click: a corner again
        penSel = hit; drag = { kind: 'pen', what: 'anchor', i: hit, x, y, a: Object.assign({}, p[hit]) }; drawOverlay(); return;
      }
      if (path.closed) return;
      p.push({ x, y }); penSel = p.length - 1; drag = { kind: 'pen', what: 'new', i: penSel };
      drawOverlay(); renderOptions();
    }
    function penMove(e, x, y) {
      const d = drag, a = path.pts[d.i];
      if (!a) return;
      if (d.what === 'new' || d.what === 'out') { a.ox = x; a.oy = y; if (!e.altKey || d.what === 'new') { a.ix = 2 * a.x - x; a.iy = 2 * a.y - y; } }
      else if (d.what === 'in') { a.ix = x; a.iy = y; if (!e.altKey) { a.ox = 2 * a.x - x; a.oy = 2 * a.y - y; } }
      else { const dx = x - d.x, dy = y - d.y, o = d.a; a.x = o.x + dx; a.y = o.y + dy; if (o.ix != null) { a.ix = o.ix + dx; a.iy = o.iy + dy; } if (o.ox != null) { a.ox = o.ox + dx; a.oy = o.oy + dy; } }
      drawOverlay();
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

    /* ---------------- free transform ---------------- */
    let xf = null;                 // { l, before, mode: 'free' | 'distort' | 'warp', src, box, quad, grid }
    const GEOM = ['x', 'y', 'scale', 'stretch', 'rot', 'flipH', 'flipV'];
    function beginTransform() {
      const l = sel();
      if (!l || whole(l)) return UI.toast('Select a layer that has a place and a size first — a photo, painted pixels or text', 'circle-info');
      if (l.locked) return UI.toast('This layer is locked', 'lock');
      if (xf) return;
      if (tool !== 'move') setTool('move');
      xf = { l, before: Object.fromEntries(GEOM.map(k => [k, l[k]])), mode: 'free', src: null, box: null, quad: null, grid: null };
      renderOptions(); redraw();
    }
    /** Free: move, resize, stretch, turn (the layer stays what it is). Distort: its four corners go anywhere. Warp: 16 points bend it. The last two turn it into pixels when applied. */
    function transformMode(m) {
      if (!xf || xf.mode === m) return;
      if (m === 'free') { xf.src = null; xf.quad = null; xf.grid = null; }
      else {
        if (!xf.src) {
          draw();
          const c = blank(comp.width, comp.height), keep = [xf.l.opacity, xf.l.blend, xf.l.clip];
          Object.assign(xf.l, { opacity: 100, blend: 'source-over' }); delete xf.l.clip;
          compose(c, doc, c.width / doc.w, srcOf, maskOf, { only: xf.l });
          Object.assign(xf.l, { opacity: keep[0], blend: keep[1] }); if (keep[2]) xf.l.clip = true;
          xf.src = c; xf.box = corners(xf.l); xf.quad = xf.box.map(p => p.slice());
        }
        if (m === 'warp') { const f = homography(xf.quad); xf.grid = []; for (let j = 0; j < 4; j++) for (let i = 0; i < 4; i++) xf.grid.push(f(i / 3, j / 3)); }
        else xf.grid = null;
      }
      xf.mode = m; renderOptions(); redraw();
    }
    const shapeFn = (t) => t.mode === 'warp' ? patch(t.grid) : homography(t.quad);
    function cancelTransform() {
      if (!xf) return;
      for (const k of GEOM) { if (xf.before[k] === undefined) delete xf.l[k]; else xf.l[k] = xf.before[k]; }
      xf = null; renderOptions(); renderProps(); redraw();
    }
    function applyTransform() {
      if (!xf) return Promise.resolve();
      const t = xf; xf = null;
      if (!t.src) { commit('Free transform'); renderAll(); return Promise.resolve(); }
      return busy(t.mode === 'warp' ? 'Warp…' : 'Distort…', async () => {
        const l = t.l, keep = [l.opacity, l.blend, l.clip];
        Object.assign(l, { opacity: 100, blend: 'source-over' }); delete l.clip;
        let full = null;
        try { full = await rasterize(doc, (q) => q === l, null, null, false); } finally { Object.assign(l, { opacity: keep[0], blend: keep[1] }); if (keep[2]) l.clip = true; }
        if (!full) return;
        const fn = shapeFn(t);
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (let j = 0; j <= 16; j++) for (let i = 0; i <= 16; i++) { const p = fn(i / 16, j / 16); x0 = Math.min(x0, p[0]); y0 = Math.min(y0, p[1]); x1 = Math.max(x1, p[0]); y1 = Math.max(y1, p[1]); }
        x0 = Math.floor(Math.max(-doc.w, x0)); y0 = Math.floor(Math.max(-doc.h, y0)); x1 = Math.ceil(Math.min(2 * doc.w, x1)); y1 = Math.ceil(Math.min(2 * doc.h, y1));
        const bw = Math.max(1, x1 - x0), bh = Math.max(1, y1 - y0), f = Math.min(1, PAINT_EDGE / Math.max(bw, bh));
        const out = blank(bw * f, bh * f), ox = out.getContext('2d');
        ox.imageSmoothingQuality = 'high';
        drawMesh(ox, full, 1, t.box, fn, 48, (p) => [(p[0] - x0) * f, (p[1] - y0) * f]);
        // the layer becomes pixels of this shape (a photo is no longer tied to Develop, a text no longer text)
        const n = base('paint', l.name);
        Object.assign(n, { x: x0 + bw / 2, y: y0 + bh / 2, w: bw, h: bh, opacity: l.opacity, blend: l.blend, visible: l.visible });
        if (l.parent) n.parent = l.parent; if (l.clip) n.clip = true;
        const id = Cat.uid('k'); bits.set(id, out); n.pix = { id };
        doc.layers.splice(doc.layers.indexOf(l), 1, n); selId = n.id; target = 'pix';
        commit(t.mode === 'warp' ? 'Warp' : 'Distort'); renderAll();
      });
    }
    /** The handles of the transform in screen coordinates: [{ id, p }]. */
    function transformHandles() {
      const S = (p) => toScreen(p[0], p[1]);
      if (xf.mode === 'warp') return xf.grid.map((p, i) => ({ id: 'g' + i, p: S(p) }));
      if (xf.mode === 'distort') return xf.quad.map((p, i) => ({ id: 'q' + i, p: S(p) }));
      const c = corners(xf.l).map(S), mid = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], hd = handles(xf.l);
      return [...c.map((p, i) => ({ id: 'c' + i, p })), ...[0, 1, 2, 3].map(i => ({ id: 's' + i, p: mid(c[i], c[(i + 1) % 4]) })), { id: 'knob', p: hd.knob }];
    }
    const outlineOf = () => xf.mode === 'free' ? corners(xf.l) : xf.mode === 'distort' ? xf.quad : (() => { const f = patch(xf.grid), o = []; for (let i = 0; i <= 12; i++) o.push(f(i / 12, 0)); for (let i = 1; i <= 12; i++) o.push(f(1, i / 12)); for (let i = 11; i >= 0; i--) o.push(f(i / 12, 1)); for (let i = 11; i > 0; i--) o.push(f(0, i / 12)); return o; })();
    function inPolygon(poly, x, y) { let c = false; for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) { const a = poly[i], b = poly[j]; if ((a[1] > y) !== (b[1] > y) && x < (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1]) + a[0]) c = !c; } return c; }
    function transformDown(e, sx, sy, x, y) {
      const hit = transformHandles().find(k => Math.hypot(k.p[0] - sx, k.p[1] - sy) < 11), l = xf.l;
      if (hit) { drag = { kind: 'xf', id: hit.id, a0: Math.atan2(y - l.y, x - l.x), rot: l.rot || 0, d0: Math.hypot(x - l.x, y - l.y) || 1, s0: l.scale || 1 }; return; }
      if (inPolygon(outlineOf(), x, y)) drag = { kind: 'xf', id: 'move', x, y, lx: l.x, ly: l.y, quad: xf.quad && xf.quad.map(p => p.slice()), grid: xf.grid && xf.grid.map(p => p.slice()) };
    }
    function transformMove(e, x, y) {
      const d = drag, l = xf.l, id = d.id;
      if (id === 'move') {
        const dx = x - d.x, dy = y - d.y;
        if (xf.mode === 'free') { l.x = d.lx + dx; l.y = d.ly + dy; }
        else { xf.quad = d.quad.map(p => [p[0] + dx, p[1] + dy]); if (d.grid) xf.grid = d.grid.map(p => [p[0] + dx, p[1] + dy]); }
      } else if (id[0] === 'q') xf.quad[+id.slice(1)] = [x, y];
      else if (id[0] === 'g') xf.grid[+id.slice(1)] = [x, y];
      else if (id === 'knob') { let r = d.rot + (Math.atan2(y - l.y, x - l.x) - d.a0) * 180 / Math.PI; if (e.shiftKey) r = Math.round(r / 15) * 15; l.rot = ((r % 360) + 540) % 360 - 180; }
      else {
        // the pointer in the layer's own, unturned frame, from its centre
        const a = -(l.rot || 0) * Math.PI / 180, lx = Math.abs((x - l.x) * Math.cos(a) - (y - l.y) * Math.sin(a)), ly = Math.abs((x - l.x) * Math.sin(a) + (y - l.y) * Math.cos(a));
        const width = l.w * (l.scale || 1) * (l.stretch || 1);
        if (id[0] === 'c' && !e.shiftKey) l.scale = Math.max(0.005, d.s0 * Math.hypot(x - l.x, y - l.y) / d.d0);       // a corner: larger or smaller, in proportion
        else if (id[0] === 'c') { const ns = Math.max(0.005, 2 * ly / l.h); l.stretch = Math.max(0.005, 2 * lx / l.w) / ns; l.scale = ns; }      // with Shift: width and height each by itself
        else if (id === 's1' || id === 's3') l.stretch = Math.max(0.005, 2 * lx / l.w) / (l.scale || 1);                // a side: the width alone
        else { const ns = Math.max(0.005, 2 * ly / l.h); l.stretch = width / (l.w * ns); l.scale = ns; }                 // top or bottom: the height alone
      }
      redraw(); syncTransformFields();
    }
    let xfFields = null;
    function syncTransformFields() {
      if (!xf || !xfFields) return;
      const l = xf.l, v = { x: Math.round(l.x), y: Math.round(l.y), w: +((l.scale || 1) * (l.stretch || 1) * 100).toFixed(1), h: +((l.scale || 1) * 100).toFixed(1), a: +(l.rot || 0).toFixed(1) };
      for (const k of Object.keys(xfFields)) if (document.activeElement !== xfFields[k]) xfFields[k].value = v[k];
    }

    /* ---------------- retouching: dodge, burn, blur, sharpen, smudge ---------------- */
    /** Dodge and burn paint light and dark onto a layer of their own above the picture (soft light), so the picture stays as it is. */
    function dodgeLayer() {
      let l = sel();
      if (l && l.db && !l.locked) return l;
      const at = l ? doc.layers.filter(x => (x.parent || null) === (l.parent || null)) : [], above = l ? at[at.indexOf(l) + 1] : null;
      if (above && above.db && !above.locked) { selId = above.id; return above; }
      l = addPaint('Dodge & burn', null, true); l.db = true; l.blend = 'soft-light';
      return l;
    }
    /** Blur or sharpen what a stroke went over, in the selected layer's own pixels. pts: points of the document. */
    function retouchStroke(pts, mode) {
      const l = sel();
      if (!l || l.type !== 'paint') { UI.toast('Blur, sharpen and smudge change pixels: select a painted layer — Layer → Rasterize Layer turns a photo into one, Layer → Stamp Visible makes one of the whole picture', 'circle-info'); return false; }
      const st = beginPaint(false);
      if (!st) return false;
      const c = st.c, W = c.width, H = c.height, f = W / l.w / (l.scale || 1), r = Math.max(1, brush.size / 2 * f), x = c.getContext('2d', { willReadFrequently: true });
      const P = pts.map(p => { const q = st.m.transformPoint(new DOMPoint(p[0], p[1])); return [q.x, q.y]; });
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const p of P) { x0 = Math.min(x0, p[0] - r); y0 = Math.min(y0, p[1] - r); x1 = Math.max(x1, p[0] + r); y1 = Math.max(y1, p[1] + r); }
      const pad = 24; x0 = Math.max(0, Math.floor(x0 - pad)); y0 = Math.max(0, Math.floor(y0 - pad)); x1 = Math.min(W, Math.ceil(x1 + pad)); y1 = Math.min(H, Math.ceil(y1 + pad));
      const w = x1 - x0, hgt = y1 - y0;
      if (w < 2 || hgt < 2) return false;
      // where the brush went, soft at its edge
      const mk = blank(w, hgt), mx = mk.getContext('2d', { willReadFrequently: true });
      mx.strokeStyle = '#fff'; mx.fillStyle = '#fff'; mx.lineWidth = r * 2; mx.lineCap = 'round'; mx.lineJoin = 'round'; mx.filter = `blur(${Math.max(0.5, r * (1 - brush.hard / 100) * 0.5).toFixed(1)}px)`;
      mx.beginPath(); P.forEach((p, i) => i ? mx.lineTo(p[0] - x0, p[1] - y0) : mx.moveTo(p[0] - x0, p[1] - y0)); if (P.length === 1) mx.lineTo(P[0][0] - x0 + 0.01, P[0][1] - y0); mx.stroke();
      const m = mx.getImageData(0, 0, w, hgt).data, img = x.getImageData(x0, y0, w, hgt), d = img.data, N = w * hgt, k = retouch.strength / 100;
      const ch = [0, 1, 2, 3].map(q => { const a = new Float32Array(N); for (let p = 0; p < N; p++) a[p] = q < 3 ? d[p * 4 + q] * d[p * 4 + 3] / 255 : d[p * 4 + 3]; return a; });      // colour weighted by how much is there
      const rad = mode === 'blur' ? Math.max(1, Math.round(r * 0.12 * (0.5 + k))) : Math.max(1, Math.round(1 + r * 0.02));
      const soft = ch.map(a => boxBlur(boxBlur(a, w, hgt, rad), w, hgt, rad));
      for (let p = 0; p < N; p++) {
        const t = m[p * 4 + 3] / 255 * (mode === 'blur' ? 1 : 1);
        if (t <= 0) continue;
        const a0 = ch[3][p], aS = soft[3][p];
        for (let q = 0; q < 3; q++) {
          const o = a0 > 0 ? ch[q][p] / a0 * 255 : 0, s = aS > 0 ? soft[q][p] / aS * 255 : o;
          const v = mode === 'blur' ? s : o + (o - s) * 2.2 * k;
          d[p * 4 + q] = Math.max(0, Math.min(255, Math.round(o + (v - o) * t)));
        }
        if (mode === 'blur') d[p * 4 + 3] = Math.round(a0 + (aS - a0) * t);
      }
      x.putImageData(img, x0, y0); touch(c);
      commit(mode === 'blur' ? 'Blur brush' : 'Sharpen brush'); renderLayers(); redraw();
      return true;
    }
    /** Smudge: the brush picks up what is under it and drags it along. */
    function smudgeBegin(x, y) {
      const l = sel();
      if (!l || l.type !== 'paint') { UI.toast('Blur, sharpen and smudge change pixels: select a painted layer — Layer → Rasterize Layer turns a photo into one, Layer → Stamp Visible makes one of the whole picture', 'circle-info'); return null; }
      const st = beginPaint(false);
      if (!st) return null;
      const f = st.c.width / l.w / (l.scale || 1), r = Math.max(2, Math.round(brush.size / 2 * f)), d = r * 2;
      const carry = blank(d, d), tip = blank(d, d), tmp = blank(d, d), tx = tip.getContext('2d'), g = tx.createRadialGradient(r, r, r * Math.min(0.98, brush.hard / 100), r, r, r);
      g.addColorStop(0, '#fff'); g.addColorStop(1, 'rgba(255,255,255,0)'); tx.fillStyle = g; tx.fillRect(0, 0, d, d);
      const p = st.m.transformPoint(new DOMPoint(x, y));
      carry.getContext('2d').drawImage(st.c, p.x - r, p.y - r, d, d, 0, 0, d, d);
      return { st, r, carry, tip, tmp, last: [x, y] };
    }
    function smudgeDab(s, x, y) {
      const c = s.st.c, cx = c.getContext('2d'), p = s.st.m.transformPoint(new DOMPoint(x, y)), d = s.r * 2, t = s.tmp.getContext('2d');
      // what is carried, in the brush's shape, laid down at its strength — then the brush takes up what is there now
      t.globalCompositeOperation = 'copy'; t.drawImage(s.carry, 0, 0); t.globalCompositeOperation = 'destination-in'; t.drawImage(s.tip, 0, 0); t.globalCompositeOperation = 'source-over';
      cx.setTransform(1, 0, 0, 1, 0, 0); cx.globalCompositeOperation = 'source-over'; cx.globalAlpha = Math.max(0.05, Math.min(0.98, retouch.strength / 100));
      cx.drawImage(s.tmp, p.x - s.r, p.y - s.r); cx.globalAlpha = 1;
      const k = s.carry.getContext('2d'); k.globalCompositeOperation = 'copy'; k.drawImage(c, p.x - s.r, p.y - s.r, d, d, 0, 0, d, d); k.globalCompositeOperation = 'source-over';
      touch(c);
    }
    function smudgeMove(s, x, y) {
      const step = Math.max(1, brush.size * 0.08), dx = x - s.last[0], dy = y - s.last[1], n = Math.floor(Math.hypot(dx, dy) / step);
      for (let i = 1; i <= n; i++) smudgeDab(s, s.last[0] + dx * i / n, s.last[1] + dy * i / n);
      if (n) s.last = [x, y];
      return n > 0;
    }
    function smudgeStroke(pts) { const s = smudgeBegin(pts[0][0], pts[0][1]); if (!s) return false; for (const p of pts.slice(1)) smudgeMove(s, p[0], p[1]); commit('Smudge'); renderLayers(); redraw(); return true; }
    /** Dodge or burn along points of the document (what the tool does as the pointer moves). */
    function dodgeStroke(pts, burn) {
      dodgeLayer();
      const st = beginPaint(false);
      if (!st) return false;
      st.color = burn ? '#000000' : '#ffffff';
      const step = Math.max(1, brush.size * 0.12);
      dab(st, pts[0][0], pts[0][1]);
      for (let i = 1; i < pts.length; i++) { const dx = pts[i][0] - pts[i - 1][0], dy = pts[i][1] - pts[i - 1][1], n = Math.max(1, Math.floor(Math.hypot(dx, dy) / step)); for (let j = 1; j <= n; j++) dab(st, pts[i - 1][0] + dx * j / n, pts[i - 1][1] + dy * j / n); }
      lay(st, false, retouch.strength / 100 * 0.6);
      commit(burn ? 'Burn' : 'Dodge'); renderAll();
      return true;
    }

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
    let PAL = 40;          // the tool palette's width: the picture is fitted beside it (72 when it takes two columns)
    /** One column of tools, or two when the window is too short for one. Returns true when that changed. */
    function layoutPalette() {
      const two = el.clientHeight > 0 && el.clientHeight < TOOLS.length * 30 + 84;
      palette.classList.toggle('two', two);
      const w = two ? 72 : 40, changed = w !== PAL;
      PAL = w;
      return changed;
    }
    function fit() {
      if (!doc) return;
      const [vw, vh] = vp(), left = PAL + (viewOpt.rulers ? RUL : 0), top = viewOpt.rulers ? RUL : 0;
      view.zoom = Math.min((vw - left - 48) / doc.w, (vh - top - 48) / doc.h);
      view.ox = left + (vw - left - doc.w * view.zoom) / 2; view.oy = top + (vh - top - doc.h * view.zoom) / 2; view.fit = true;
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
      const bent = xf && xf.src ? xf.l : null, shownBefore = bent && bent.visible;
      if (bent) bent.visible = false;
      compose(comp, doc, cw / doc.w, srcOf, maskOf);
      if (bent) bent.visible = shownBefore;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const x = view.ox, y = view.oy, w = doc.w * view.zoom, hgt = doc.h * view.zoom;
      ctx.save(); ctx.beginPath(); ctx.rect(x, y, w, hgt); ctx.clip();
      ctx.fillStyle = '#c8c8c8'; ctx.fillRect(x, y, w, hgt); ctx.fillStyle = '#ffffff';
      for (let j = 0; j * 10 < hgt; j++) for (let i = j % 2; i * 10 < w; i += 2) ctx.fillRect(x + i * 10, y + j * 10, 10, 10);
      ctx.restore();
      ctx.imageSmoothingQuality = 'high'; ctx.imageSmoothingEnabled = view.zoom * (doc.w / cw) < 3;
      ctx.drawImage(comp, x, y, w, hgt);
      if (bent) { ctx.globalAlpha = Math.max(0.05, (bent.opacity == null ? 100 : bent.opacity) / 100); drawMesh(ctx, xf.src, xf.src.width / doc.w, xf.box, shapeFn(xf), xf.mode === 'warp' ? 20 : 14, (p) => toScreen(p[0], p[1])); ctx.globalAlpha = 1; }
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
      if (ants && selc && ov.width > 1 && antsNow(dpr)) {
        if (!stripes) stripes = Dec.makeCanvas(8, 8);
        const sx = stripes.getContext('2d'); sx.fillStyle = '#fff'; sx.fillRect(0, 0, 8, 8); sx.fillStyle = '#000';
        for (let i = 0; i < 8; i++) for (let j = 0; j < 8; j++) if (((i + j + antsPhase) & 7) < 4) sx.fillRect(i, j, 1, 1);
        if (!antsSheet) antsSheet = Dec.makeCanvas(ov.width, ov.height);
        if (antsSheet.width !== ov.width || antsSheet.height !== ov.height) { antsSheet.width = ov.width; antsSheet.height = ov.height; }
        const ax = antsSheet.getContext('2d');
        ax.setTransform(1, 0, 0, 1, 0, 0); ax.globalCompositeOperation = 'source-over'; ax.clearRect(0, 0, antsSheet.width, antsSheet.height);
        ax.imageSmoothingEnabled = false;
        ax.drawImage(ants, view.ox * dpr, view.oy * dpr, doc.w * view.zoom * dpr, doc.h * view.zoom * dpr);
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
      if (xf) {
        const poly = outlineOf().map(p => toScreen(p[0], p[1]));
        ctx.strokeStyle = '#4f8ff7'; ctx.lineWidth = 1.5; ctx.beginPath(); poly.forEach((p, i) => i ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1])); ctx.closePath(); ctx.stroke();
        if (xf.mode === 'warp') { const f = patch(xf.grid); ctx.lineWidth = 1; ctx.strokeStyle = 'rgba(79,143,247,.55)'; for (const t of [1 / 3, 2 / 3]) for (const dir of [0, 1]) { ctx.beginPath(); for (let i = 0; i <= 12; i++) { const p = dir ? f(t, i / 12) : f(i / 12, t), s = toScreen(p[0], p[1]); i ? ctx.lineTo(s[0], s[1]) : ctx.moveTo(s[0], s[1]); } ctx.stroke(); } }
        ctx.fillStyle = '#fff'; ctx.strokeStyle = '#4f8ff7'; ctx.lineWidth = 1.5;
        for (const k of transformHandles()) {
          if (k.id === 'knob') { const top = handles(xf.l).top; ctx.beginPath(); ctx.moveTo(top[0], top[1]); ctx.lineTo(k.p[0], k.p[1]); ctx.stroke(); ctx.beginPath(); ctx.arc(k.p[0], k.p[1], 5.5, 0, Math.PI * 2); ctx.fill(); ctx.stroke(); continue; }
          const r = k.id[0] === 's' || (k.id[0] === 'g' && ![0, 3, 12, 15].includes(+k.id.slice(1))) ? 3.5 : 4.5;
          ctx.fillRect(k.p[0] - r, k.p[1] - r, r * 2, r * 2); ctx.strokeRect(k.p[0] - r, k.p[1] - r, r * 2, r * 2);
        }
      } else if (l && tool === 'move' && !whole(l)) {
        const hd = handles(l);
        ctx.strokeStyle = '#4f8ff7'; ctx.lineWidth = 1.5;
        ctx.beginPath(); hd.c.forEach((p, i) => i ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1])); ctx.closePath(); ctx.stroke();
        ctx.beginPath(); ctx.moveTo(hd.top[0], hd.top[1]); ctx.lineTo(hd.knob[0], hd.knob[1]); ctx.stroke();
        ctx.fillStyle = '#fff';
        for (const p of hd.c) { ctx.fillRect(p[0] - 4.5, p[1] - 4.5, 9, 9); ctx.strokeRect(p[0] - 4.5, p[1] - 4.5, 9, 9); }
        ctx.beginPath(); ctx.arc(hd.knob[0], hd.knob[1], 5.5, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      }
      if (tool === 'pen' && path && path.pts.length) {
        ctx.save(); ctx.translate(view.ox, view.oy); ctx.scale(view.zoom, view.zoom); ctx.beginPath(); tracePath(ctx, path); ctx.restore();
        ctx.strokeStyle = 'rgba(255,255,255,.95)'; ctx.lineWidth = 2.4; ctx.stroke(); ctx.strokeStyle = '#2f7bff'; ctx.lineWidth = 1.2; ctx.stroke();
        const S = (px, py) => toScreen(px, py);
        path.pts.forEach((a, i) => {
          const p = S(a.x, a.y);
          if (i === penSel) for (const [hx, hy] of [[a.ix, a.iy], [a.ox, a.oy]]) { if (hx == null) continue; const q = S(hx, hy); ctx.strokeStyle = '#2f7bff'; ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(p[0], p[1]); ctx.lineTo(q[0], q[1]); ctx.stroke(); ctx.fillStyle = '#fff'; ctx.beginPath(); ctx.arc(q[0], q[1], 3.2, 0, Math.PI * 2); ctx.fill(); ctx.stroke(); }
          ctx.fillStyle = i === penSel ? '#2f7bff' : '#fff'; ctx.strokeStyle = '#2f7bff'; ctx.lineWidth = 1.2; ctx.fillRect(p[0] - 3.5, p[1] - 3.5, 7, 7); ctx.strokeRect(p[0] - 3.5, p[1] - 3.5, 7, 7);
        });
      }
      if (tool === 'stamp' && cloneSrc) { const s = toScreen(cloneSrc.x, cloneSrc.y); ctx.strokeStyle = '#fff'; ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(s[0] - 7, s[1]); ctx.lineTo(s[0] + 7, s[1]); ctx.moveTo(s[0], s[1] - 7); ctx.lineTo(s[0], s[1] + 7); ctx.stroke(); }
      const [vw, vh] = vp();
      if (viewOpt.guides && doc.guides && doc.guides.length) {
        ctx.strokeStyle = '#19d3e6'; ctx.lineWidth = 1; ctx.beginPath();
        for (const g of doc.guides) { if (g.axis === 'x') { const s = Math.round(g.at * view.zoom + view.ox) + 0.5; ctx.moveTo(s, 0); ctx.lineTo(s, vh); } else { const s = Math.round(g.at * view.zoom + view.oy) + 0.5; ctx.moveTo(0, s); ctx.lineTo(vw, s); } }
        ctx.stroke();
      }
      if (viewOpt.rulers) {
        // numbers every so many pixels of the composition that they stand at least 56 screen pixels apart, with five strokes between
        const want = 56 / view.zoom, pow = Math.pow(10, Math.floor(Math.log10(want))), step = [1, 2, 5, 10].map(m => m * pow).find(s => s >= want) || 10 * pow, x0 = PAL + RUL;
        ctx.fillStyle = '#1b1e24'; ctx.fillRect(PAL, 0, vw - PAL, RUL); ctx.fillRect(PAL, 0, RUL, vh);
        ctx.strokeStyle = '#3a3f49'; ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(PAL, RUL + 0.5); ctx.lineTo(vw, RUL + 0.5); ctx.moveTo(x0 + 0.5, 0); ctx.lineTo(x0 + 0.5, vh); ctx.stroke();
        ctx.fillStyle = '#9aa1ad'; ctx.strokeStyle = '#6b7280'; ctx.font = '9px system-ui, sans-serif'; ctx.textBaseline = 'top'; ctx.textAlign = 'left';
        ctx.beginPath();
        for (let v = Math.floor(-view.ox / view.zoom / step) * step; v * view.zoom + view.ox < vw; v += step / 5) {
          const s = Math.round(v * view.zoom + view.ox) + 0.5; if (s < x0) continue;
          const big = Math.abs(v / step - Math.round(v / step)) < 1e-6;
          ctx.moveTo(s, big ? 0 : RUL - 5); ctx.lineTo(s, RUL); if (big) ctx.fillText(String(Math.round(v)), s + 2, 1);
        }
        for (let v = Math.floor(-view.oy / view.zoom / step) * step; v * view.zoom + view.oy < vh; v += step / 5) {
          const s = Math.round(v * view.zoom + view.oy) + 0.5; if (s < RUL) continue;
          const big = Math.abs(v / step - Math.round(v / step)) < 1e-6;
          ctx.moveTo(PAL + (big ? 0 : RUL - 5), s); ctx.lineTo(x0, s);
          if (big) { ctx.save(); ctx.translate(PAL + 1, s + 4); ctx.rotate(Math.PI / 2); ctx.fillText(String(Math.round(v)), 0, -8); ctx.restore(); }
        }
        ctx.stroke();
        if (hover) { ctx.strokeStyle = '#e5e7eb'; ctx.beginPath(); ctx.moveTo(hover[0] + 0.5, 0); ctx.lineTo(hover[0] + 0.5, RUL); ctx.moveTo(PAL, hover[1] + 0.5); ctx.lineTo(x0, hover[1] + 0.5); ctx.stroke(); }
        ctx.fillStyle = '#1b1e24'; ctx.fillRect(PAL, 0, RUL, RUL);
      }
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
        if (whole(l) || !shows(doc.layers, l)) continue;
        const [u, v] = toLayer(l, x, y);
        if (u >= 0 && v >= 0 && u <= l.w && v <= l.h) return l;
      }
      return null;
    }
    let drag = null, spaceDown = false;
    /** What things snap to along an axis ('x' or 'y'): the guides, the picture's edges and its middle. */
    const snapTargets = (axis) => [0, (axis === 'x' ? doc.w : doc.h) / 2, axis === 'x' ? doc.w : doc.h, ...(viewOpt.guides ? (doc.guides || []).filter(g => g.axis === axis).map(g => g.at) : [])];
    /** A coordinate drawn to the nearest of those when it is within 8 screen pixels (and snapping is on). */
    function snapTo(v, axis, off) {
      if (!viewOpt.snap || off) return v;
      let best = v, far = 8 / view.zoom;
      for (const t of snapTargets(axis)) if (Math.abs(t - v) < far) { far = Math.abs(t - v); best = t; }
      return best;
    }
    /** A layer that is being moved: its edges and its middle are drawn to guides, the picture's edges and its middle. */
    function snapLayer(l) {
      if (!viewOpt.snap) return;
      const c = corners(l);
      for (const [axis, k] of [['x', 0], ['y', 1]]) {
        const lo = Math.min(...c.map(p => p[k])), hi = Math.max(...c.map(p => p[k])), mine = [lo, (lo + hi) / 2, hi];
        let move = 0, far = 8 / view.zoom;
        for (const t of snapTargets(axis)) for (const m of mine) if (Math.abs(t - m) < far) { far = Math.abs(t - m); move = t - m; }
        if (k === 0) l.x += move; else l.y += move;
      }
    }
    function setViewOpt(key, on) {
      viewOpt[key] = on; Cat.setPref('layers.' + key, on);
      if (key === 'rulers' && view.fit) fit();
      redraw(); drawOverlay();
    }
    async function newGuide() {
      const s = await UI.prompt('New guide — "x 300" for an upright one 300 pixels from the left, "y 300" for a level one 300 from the top; 50% works too', 'x 50%');
      const m = s && /^\s*([xy])\s*(-?[\d.]+)\s*(%?)\s*$/i.exec(s);
      if (!m) { if (s) UI.toast('Type x or y, then a number — for example "y 250" or "x 50%"', 'circle-info'); return; }
      const axis = m[1].toLowerCase(), at = m[3] ? (axis === 'x' ? doc.w : doc.h) * +m[2] / 100 : +m[2];
      addGuide(axis, at);
    }
    function addGuide(axis, at) { (doc.guides || (doc.guides = [])).push({ axis, at: Math.round(at) }); viewOpt.guides = true; commit('New guide'); drawOverlay(); }
    function clearGuides() { if (!doc.guides || !doc.guides.length) return; doc.guides = []; commit('Clear guides'); drawOverlay(); }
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
      if (xf) return transformDown(e, sx, sy, x, y);
      if (viewOpt.rulers && sx >= PAL && (sy < RUL || sx < PAL + RUL)) {
        // dragged out of a ruler: a new guide (level from the top ruler, upright from the left one)
        if (sy < RUL && sx < PAL + RUL) return;
        const g = { axis: sy < RUL ? 'y' : 'x', at: 0 }; drag = { kind: 'guide', g, isNew: true }; viewOpt.guides = true; return;
      }
      if (tool === 'move' && viewOpt.guides && doc.guides) {
        const g = doc.guides.find(q => Math.abs((q.axis === 'x' ? q.at * view.zoom + view.ox - sx : q.at * view.zoom + view.oy - sy)) < 4);
        if (g) { drag = { kind: 'guide', g, isNew: false }; return; }
      }
      if (tool === 'zoom') return zoomTo(view.zoom * (e.altKey ? 0.5 : 2), sx, sy);
      if (tool === 'eyedropper') { drag = { kind: 'pickColor' }; return pickColor(x, y, e.altKey); }
      if (tool === 'text') { const hit = pick(x, y); if (hit && hit.type === 'text') { selId = hit.id; renderAll(); } else { addText([x, y]); setTimeout(() => { const ta = right.querySelector('textarea'); if (ta) { ta.focus(); ta.select(); } }, 50); } return; }
      if (tool === 'wand') return wandAt(x, y, modeOf(e));
      if (tool === 'quick') { const q = quickBegin(e.altKey); drag = { kind: 'quick', q }; quickMove(q, x, y); quickShow(q, false); return; }
      if (tool === 'bucket') return bucketAt(x, y);
      if (tool === 'marquee' || tool === 'ellipse') { const ax = snapTo(x, 'x'), ay = snapTo(y, 'y'); drag = { kind: tool, a: [ax, ay], mode: modeOf(e) }; rubber = { kind: tool, a: toScreen(ax, ay), b: toScreen(ax, ay) }; return; }
      if (tool === 'lasso') { drag = { kind: 'lasso', pts: [[x, y]], mode: modeOf(e) }; rubber = { kind: 'lasso', pts: [[sx, sy]] }; return; }
      if (tool === 'pen') return penDown(e, x, y);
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
        drag = { kind: 'paint', st, l: st.l, eraser: tool === 'eraser', last: [x, y], lastP: pressureOf(e) };
        dab(st, x, y, drag.lastP); lay(st, st.erase, brush.opacity / 100); redraw();
        return;
      }
      if (tool === 'retouch') {
        const mode = retouch.mode === 'dodge' && e.altKey ? 'burn' : retouch.mode === 'burn' && e.altKey ? 'dodge' : retouch.mode;
        if (mode === 'dodge' || mode === 'burn') {
          dodgeLayer();
          const st = beginPaint(false);
          if (!st) return;
          st.color = mode === 'burn' ? '#000000' : '#ffffff';
          drag = { kind: 'paint', st, l: st.l, last: [x, y], alpha: retouch.strength / 100 * 0.6, label: mode === 'burn' ? 'Burn' : 'Dodge' };
          dab(st, x, y); lay(st, false, drag.alpha); renderLayers(); redraw();
        } else if (mode === 'smudge') { const s = smudgeBegin(x, y); if (s) drag = { kind: 'smudge', s }; }
        else { drag = { kind: 'retouch', mode, pts: [[x, y]] }; rubber = { kind: 'healpath', pts: [[sx, sy]], w: brush.size * view.zoom }; drawOverlay(); }
        return;
      }
      // the move tool
      if (l && !whole(l) && !l.locked) {
        const hd = handles(l), near = (p) => Math.hypot(p[0] - sx, p[1] - sy) < 10;
        if (near(hd.knob)) { drag = { kind: 'rotate', l, a0: Math.atan2(y - l.y, x - l.x), rot: l.rot || 0 }; return; }
        if (hd.c.some(near)) { drag = { kind: 'scale', l, d0: Math.hypot(x - l.x, y - l.y) || 1, s0: l.scale }; return; }
      }
      const hit = pick(x, y);
      if (l && l.type === 'group' && hit && parents(doc.layers, hit).includes(l)) {
        // a folder is selected and something in it was taken hold of: everything in the folder moves
        if (!l.locked) drag = { kind: 'movegroup', l, x, y, kids: inside(doc.layers, l).filter(k => !whole(k) && !k.locked).map(k => [k, k.x, k.y]) };
        redraw(); return;
      }
      if (hit && hit !== l) { selId = hit.id; l = hit; renderLayers(); renderProps(); }
      if (hit && !hit.locked) drag = { kind: 'move', l, x, y, lx: l.x, ly: l.y };
      redraw();
    });
    el.addEventListener('pointermove', (e) => {
      const [sx, sy] = local(e), [x, y] = toDoc(sx, sy);
      if (SIZED.includes(tool) || viewOpt.rulers) { hover = [sx, sy, e.altKey]; if (!drag) drawOverlay(); }
      if (!drag) return;
      if (drag.kind === 'heal' || drag.kind === 'retouch') { drag.pts.push([x, y]); rubber.pts.push([sx, sy]); drawOverlay(); return; }
      if (drag.kind === 'xf') { transformMove(e, x, y); return; }
      if (drag.kind === 'guide') {
        const g = drag.g; g.at = Math.round(snapTo(g.axis === 'x' ? x : y, g.axis, e.ctrlKey));
        if (drag.isNew && !(doc.guides || []).includes(g)) (doc.guides || (doc.guides = [])).push(g);
        drag.out = g.axis === 'x' ? sx < PAL + RUL : sy < RUL;          // back on the ruler: it goes when let go
        drawOverlay(); return;
      }
      if (drag.kind === 'pen') { penMove(e, x, y); return; }
      if (drag.kind === 'smudge') { if (smudgeMove(drag.s, x, y)) redraw(); return; }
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
      else if (drag.kind === 'marquee' || drag.kind === 'ellipse') { let bx = snapTo(x, 'x', e.ctrlKey), by = snapTo(y, 'y', e.ctrlKey); if (e.shiftKey && drag.mode === 'new') { const s = Math.max(Math.abs(x - drag.a[0]), Math.abs(y - drag.a[1])); bx = drag.a[0] + Math.sign(x - drag.a[0]) * s; by = drag.a[1] + Math.sign(y - drag.a[1]) * s; } drag.b = [bx, by]; rubber.b = toScreen(bx, by); drawOverlay(); return; }
      else if (drag.kind === 'lasso') { drag.pts.push([x, y]); rubber.pts.push([sx, sy]); drawOverlay(); return; }
      else if (drag.kind === 'gradient') { drag.b = [x, y]; rubber.b = [sx, sy]; drawOverlay(); return; }
      else if (drag.kind === 'movegroup') { let dx = x - drag.x, dy = y - drag.y; if (e.shiftKey) { if (Math.abs(dx) > Math.abs(dy)) dy = 0; else dx = 0; } for (const [kid, kx, ky] of drag.kids) { kid.x = kx + dx; kid.y = ky + dy; } }
      else if (drag.kind === 'move') { l.x = drag.lx + x - drag.x; l.y = drag.ly + y - drag.y; if (e.shiftKey) { if (Math.abs(x - drag.x) > Math.abs(y - drag.y)) l.y = drag.ly; else l.x = drag.lx; } if (!e.ctrlKey) snapLayer(l); }
      else if (drag.kind === 'scale') l.scale = Math.max(0.01, drag.s0 * Math.hypot(x - l.x, y - l.y) / drag.d0);
      else if (drag.kind === 'rotate') { let r = drag.rot + (Math.atan2(y - l.y, x - l.x) - drag.a0) * 180 / Math.PI; if (e.shiftKey) r = Math.round(r / 15) * 15; l.rot = ((r % 360) + 540) % 360 - 180; }
      else if (drag.kind === 'paint') {
        const step = Math.max(1, brush.size * 0.12), dx = x - drag.last[0], dy = y - drag.last[1], n = Math.floor(Math.hypot(dx, dy) / step);
        const p0 = drag.lastP == null ? 1 : drag.lastP, p1 = drag.lastP == null ? 1 : pressureOf(e);
        for (let i = 1; i <= n; i++) dab(drag.st, drag.last[0] + dx * i / n, drag.last[1] + dy * i / n, p0 + (p1 - p0) * i / n);
        if (n && drag.lastP != null) drag.lastP = p1;
        if (n) { drag.last = [x, y]; lay(drag.st, drag.alpha != null ? false : drag.st.erase, drag.alpha != null ? drag.alpha : brush.opacity / 100); }
      }
      redraw();
    });
    const end = () => {
      if (!drag) return;
      const d = drag; drag = null; rubber = null;
      if (d.kind === 'quick') quickShow(d.q, true);
      else if (d.kind === 'heal') healStroke(d.pts);
      else if (d.kind === 'stamp') { commit('Clone stamp'); renderAll(); }
      else if (d.kind === 'paint') { commit(d.label || (d.eraser ? 'Eraser' : 'Brush')); renderLayers(); }
      else if (d.kind === 'retouch') retouchStroke(d.pts, d.mode);
      else if (d.kind === 'smudge') { commit('Smudge'); renderLayers(); }
      else if (d.kind === 'xf') { renderOptions(); }
      else if (d.kind === 'guide') { if (d.out || (d.isNew && !(doc.guides || []).includes(d.g))) doc.guides = (doc.guides || []).filter(q => q !== d.g); commit(d.out ? 'Remove guide' : d.isNew ? 'New guide' : 'Move guide'); }
      else if (d.kind === 'pen') { const a = path && path.pts[d.i]; if (a && d.what === 'new' && a.ox != null && Math.hypot(a.ox - a.x, a.oy - a.y) * view.zoom < 3) { delete a.ox; delete a.oy; delete a.ix; delete a.iy; } renderOptions(); }
      else if (d.kind === 'marquee' || d.kind === 'ellipse') {
        const b = d.b || d.a, x0 = Math.min(d.a[0], b[0]), y0 = Math.min(d.a[1], b[1]), w = Math.abs(b[0] - d.a[0]), hgt = Math.abs(b[1] - d.a[1]);
        if (w < 2 || hgt < 2) { if (d.mode === 'new') dropSelection(); }
        else select((x) => { if (d.kind === 'marquee') x.fillRect(x0, y0, w, hgt); else { x.beginPath(); x.ellipse(x0 + w / 2, y0 + hgt / 2, w / 2, hgt / 2, 0, 0, Math.PI * 2); x.fill(); } }, d.mode);
      } else if (d.kind === 'lasso') {
        if (d.pts.length > 2) select((x) => { x.beginPath(); d.pts.forEach((p, i) => i ? x.lineTo(p[0], p[1]) : x.moveTo(p[0], p[1])); x.closePath(); x.fill(); }, d.mode);
        else if (d.mode === 'new') dropSelection();
      } else if (d.kind === 'gradient') { if (d.b && Math.hypot(d.b[0] - d.a[0], d.b[1] - d.a[1]) > 2) gradientFromTo(d.a, d.b); }
      else if (d.kind === 'move' || d.kind === 'movegroup') { commit('Move'); renderProps(); }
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
    new ResizeObserver(() => { if (shown) { layoutPalette(); if (view.fit) fit(); else redraw(); } }).observe(el);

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
          { label: 'Open Photoshop File (.psd)…', action: openPsdDialog },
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
          { label: 'Free Transform', key: 'Ctrl+T', disabled: !l || whole(l), action: beginTransform },
          '-',
          { label: 'Fill…', key: 'Shift+F5', disabled: !has, action: fillDialog },
          { label: 'Content-Aware Fill', key: 'Shift+Backspace', disabled: !hasSel, action: () => contentFill() },
          { label: 'Content-Aware Fill (AI model)', disabled: !hasSel || !(PJ.Enhance && PJ.Enhance.available()), action: () => contentFill(null, null, 'ai') },
          { label: 'Content-Aware Fill (large AI model)', disabled: !hasSel || !(PJ.Enhance && PJ.Enhance.available()), action: () => contentFill(null, null, 'lama') },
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
          { label: 'Depth Blur…', disabled: !has || !(PJ.Enhance && PJ.Enhance.available()), action: () => depthBlur() },
          '-',
          { label: 'Flatten Image', disabled: !has, action: flatten }],
        Layer: [
          { label: 'New Layer', key: 'Ctrl+Shift+N', disabled: !has, action: () => addPaint() },
          { label: 'New Layer from Selected Photos', disabled: !has, action: addSelectedPhotos },
          { label: 'New Colour Fill', disabled: !has, action: () => addFill() },
          { label: 'New Gradient Fill', disabled: !has, action: () => addFill(true) },
          { label: 'New Curves', disabled: !has, action: () => addAdjust(ADJUSTS.curves()) }, { label: 'New Levels', disabled: !has, action: () => addAdjust(ADJUSTS.levels()) }, { label: 'New Hue / Saturation', disabled: !has, action: () => addAdjust(ADJUSTS.huesat()) },
          { label: 'New Text', disabled: !has, action: () => addText() },
          { label: 'New Group', disabled: !has, action: () => addGroup(false) },
          { label: 'Group Layer', key: 'Ctrl+G', disabled: !l, action: () => addGroup(true) },
          { label: 'Ungroup', key: 'Ctrl+Shift+G', disabled: !l || l.type !== 'group', action: () => ungroup(l) },
          { label: hasSel ? 'Layer via Copy' : 'Duplicate Layer', key: 'Ctrl+J', disabled: !l, action: layerViaCopy },
          { label: 'Delete Layer', disabled: !l, action: () => removeLayer(l) },
          '-',
          { label: 'Layer Style…', disabled: !l || l.type === 'adjust', action: () => styleDialog(l) },
          { label: hasSel ? 'Add Mask from Selection' : 'Add Mask', disabled: !l, action: () => addMask(l, true) },
          { label: l && l.clip ? 'Release Clipping Mask' : 'Create Clipping Mask', key: 'Ctrl+Alt+G', disabled: !l, action: () => toggleClip(l) },
          { label: 'Remove Background', disabled: !l || !(PJ.AIMask && PJ.AIMask.probability) || l.type === 'adjust' || l.type === 'group' || l.type === 'fill', action: () => removeBackground(l) },
          { label: 'Rasterize Layer', disabled: !l || l.type === 'paint' || l.type === 'adjust', action: () => rasterizeLayer(l) },
          '-',
          { label: 'Bring Forward', key: 'Ctrl+]', disabled: !l, action: () => move(l, 1) }, { label: 'Send Backward', key: 'Ctrl+[', disabled: !l, action: () => move(l, -1) },
          '-',
          { label: l && l.type === 'group' ? 'Merge Group' : 'Merge Down', key: 'Ctrl+E', disabled: !l, action: mergeDown },
          { label: 'Stamp Visible', key: 'Ctrl+Alt+Shift+E', disabled: !has, action: stampVisible },
          { label: 'Flatten Image', disabled: !has, action: flatten }],
        View: [
          { label: 'Rulers', key: 'Ctrl+R', icon: viewOpt.rulers ? 'check' : null, disabled: !has, action: () => setViewOpt('rulers', !viewOpt.rulers) },
          { label: 'Guides', key: 'Ctrl+;', icon: viewOpt.guides ? 'check' : null, disabled: !has, action: () => setViewOpt('guides', !viewOpt.guides) },
          { label: 'Snap to Guides and Edges', key: 'Ctrl+Shift+;', icon: viewOpt.snap ? 'check' : null, disabled: !has, action: () => setViewOpt('snap', !viewOpt.snap) },
          '-',
          { label: 'New Guide…', disabled: !has, action: newGuide }, { label: 'Clear Guides', disabled: !has || !(doc.guides && doc.guides.length), action: clearGuides },
          '-',
          { label: 'Fit on Screen', key: 'Ctrl+0', disabled: !has, action: fit }, { label: '100%', key: 'Ctrl+1', disabled: !has, action: () => zoomTo(1) },
          { label: 'Zoom In', key: 'Ctrl++', disabled: !has, action: () => zoomTo(view.zoom * 1.5) }, { label: 'Zoom Out', key: 'Ctrl+-', disabled: !has, action: () => zoomTo(view.zoom / 1.5) }],
        Select: [
          { label: 'All', key: 'Ctrl+A', disabled: !has, action: selectAll }, { label: 'Deselect', key: 'Ctrl+D', disabled: !hasSel, action: dropSelection },
          { label: 'Inverse', key: 'Ctrl+Shift+I', disabled: !has, action: selectInverse },
          '-',
          { label: 'Subject', disabled: !has || !(PJ.AIMask && PJ.AIMask.probability), action: () => selectSubject('subject') },
          { label: 'Sky', disabled: !has || !(PJ.AIMask && PJ.AIMask.probability), action: () => selectSubject('sky') },
          { label: 'People', disabled: !has || !(PJ.AIMask && PJ.AIMask.probability), action: () => selectSubject('people') },
          { label: 'Background', disabled: !has || !(PJ.AIMask && PJ.AIMask.probability), action: () => selectSubject('background') },
          '-',
          { label: 'Select and Mask…', key: 'Ctrl+Alt+R', disabled: !hasSel, action: selectAndMask },
          { label: 'From Path', disabled: !hasPath(), action: () => pathToSelection('new') },
          '-',
          { label: 'Expand…', disabled: !hasSel, action: () => askModify('expand') }, { label: 'Contract…', disabled: !hasSel, action: () => askModify('contract') }, { label: 'Feather…', disabled: !hasSel, action: () => askModify('feather') }]
      };
    }
    const TOOLKEYS = { v: 'move', m: 'marquee', l: 'lasso', j: 'heal', s: 'stamp', o: 'retouch', p: 'pen', w: 'quick', i: 'eyedropper', b: 'brush', e: 'eraser', g: 'bucket', t: 'text', h: 'hand', z: 'zoom' };
    function onKey(e) {
      const k = e.key, kl = k.toLowerCase(), mod = e.ctrlKey || e.metaKey, l = sel();
      if (k === ' ') { spaceDown = true; return true; }
      if (xf && k === 'Enter') { applyTransform(); return true; }
      if (xf && k === 'Escape') { cancelTransform(); return true; }
      if (xf && !mod && k.startsWith('Arrow') && xf.mode === 'free') { const s = e.shiftKey ? 10 : 1; if (k === 'ArrowLeft') xf.l.x -= s; if (k === 'ArrowRight') xf.l.x += s; if (k === 'ArrowUp') xf.l.y -= s; if (k === 'ArrowDown') xf.l.y += s; redraw(); syncTransformFields(); return true; }
      if (xf && !mod && k.length === 1) return true;                // (no other tool while a transform is open)
      if (tool === 'pen' && path && path.pts.length && !mod) {
        if (k === 'Enter') { pathToSelection(e.shiftKey ? 'add' : e.altKey ? 'sub' : 'new'); return true; }
        if (k === 'Escape') { setPath(null); return true; }
        if (k === 'Delete' || k === 'Backspace') { path.pts.splice(penSel != null && path.pts[penSel] ? penSel : path.pts.length - 1, 1); if (path.pts.length < 3) path.closed = false; penSel = path.pts.length ? path.pts.length - 1 : null; drawOverlay(); renderOptions(); return true; }
      }
      if (mod) {
        if (kl === 'z') { e.shiftKey ? doRedo() : doUndo(); return true; }
        if (kl === 'y') { doRedo(); return true; }
        if (kl === 'a') { selectAll(); return true; }
        if (kl === 'c') { copySel(e.shiftKey); return true; }
        if (kl === 'x') { copySel(false, true); return true; }
        if (kl === 'v') { paste(); return true; }
        if (kl === 'd') { dropSelection(); return true; }
        if (kl === 'i' && e.shiftKey) { selectInverse(); return true; }
        if (kl === 't') { beginTransform(); return true; }
        if (kl === 'r' && !e.altKey && doc) { setViewOpt('rulers', !viewOpt.rulers); return true; }
        if (k === ';' && doc) { if (e.shiftKey) setViewOpt('snap', !viewOpt.snap); else setViewOpt('guides', !viewOpt.guides); return true; }
        if (k === ':' && doc) { setViewOpt('snap', !viewOpt.snap); return true; }
        if (kl === 'r' && e.altKey) { selectAndMask(); return true; }
        if (kl === 'g' && l) { if (e.altKey) toggleClip(l); else if (e.shiftKey) ungroup(l); else addGroup(true); return true; }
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
      if (k.startsWith('Arrow') && l && (!whole(l) || l.type === 'group') && !l.locked) {
        const s = e.shiftKey ? 10 : 1, dx = k === 'ArrowLeft' ? -s : k === 'ArrowRight' ? s : 0, dy = k === 'ArrowUp' ? -s : k === 'ArrowDown' ? s : 0;
        for (const x of l.type === 'group' ? inside(doc.layers, l).filter(q => !whole(q) && !q.locked) : [l]) { x.x += dx; x.y += dy; }
        commit('Nudge'); redraw(); return true;
      }
      if (k === 'Escape') { if (selc) dropSelection(); else if (tool !== 'move') setTool('move'); return true; }
      return false;
    }
    window.addEventListener('keyup', (e) => { if (e.key === ' ') spaceDown = false; });
    function setTool(t) {
      if (xf && t !== 'move') applyTransform();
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
      layoutPalette();
      palette.replaceChildren(...TOOLS.map(([id, ic, tip]) => {
        const b = h('button', { class: tool === id ? 'on' : '', title: tip, dataset: { tool: id } }, icon(ic));
        b.addEventListener('click', () => setTool(id));
        return b;
      }), h('div', { class: 'ly-tsep' }), swatchBox);
    }
    const menuBar = h('div', { class: 'ly-menus' }, ['File', 'Edit', 'Image', 'Layer', 'Select', 'View'].map(name => {
      const b = h('button', null, name);
      b.addEventListener('click', () => { const r = b.getBoundingClientRect(); b.blur(); UI.menu(r.left, r.bottom + 2, menus()[name]); });
      return b;
    }));
    const optBar = h('div', { class: 'ly-opts row' });
    // (a narrow window: the bar scrolls sideways, with the wheel too)
    optBar.addEventListener('wheel', (e) => { if (optBar.scrollWidth > optBar.clientWidth && Math.abs(e.deltaY) > Math.abs(e.deltaX)) { optBar.scrollLeft += e.deltaY; e.preventDefault(); } }, { passive: false });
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
      xfFields = null;
      if (xf) {
        const tl = xf.l, free = xf.mode === 'free';
        const fld = (label, key, get, set, unit) => { const i = h('input', { type: 'number', step: 'any', value: get(), title: label }); i.disabled = !free; i.addEventListener('input', () => { const v = parseFloat(i.value); if (isFinite(v)) { set(v); redraw(); } }); i.addEventListener('keydown', e => { if (e.key !== 'Enter' && e.key !== 'Escape') e.stopPropagation(); }); xfFields[key] = i; return h('label', { class: 'ly-opt' }, label, i, unit ? h('span', { class: 'muted' }, unit) : null); };
        xfFields = {};
        optBar.replaceChildren(h('span', { class: 'ly-tname' }, icon('up-right-and-down-left-from-center'), ' Free Transform'),
          UI.seg([{ label: 'Free', value: 'free', title: 'Move, resize, stretch and turn — the layer stays what it is' }, { label: 'Distort', value: 'distort', title: 'Each corner goes where it is dragged (perspective). Applying turns the layer into pixels' }, { label: 'Warp', value: 'warp', title: 'Sixteen points bend the layer. Applying turns the layer into pixels' }], xf.mode, transformMode).el,
          h('button', { class: 'btn sm primary', title: 'Apply (Enter)', onclick: () => applyTransform() }, icon('check'), 'Apply'), h('button', { class: 'btn sm', title: 'Cancel (Esc)', onclick: cancelTransform }, 'Cancel'),
          fld('X', 'x', () => Math.round(tl.x), (v) => { tl.x = v; }), fld('Y', 'y', () => Math.round(tl.y), (v) => { tl.y = v; }),
          fld('W', 'w', () => +((tl.scale || 1) * (tl.stretch || 1) * 100).toFixed(1), (v) => { tl.stretch = Math.max(0.5, v) / 100 / (tl.scale || 1); }, '%'),
          fld('H', 'h', () => +((tl.scale || 1) * 100).toFixed(1), (v) => { const wd = (tl.scale || 1) * (tl.stretch || 1); tl.scale = Math.max(0.5, v) / 100; tl.stretch = wd / tl.scale; }, '%'),
          fld('Turn', 'a', () => +(tl.rot || 0).toFixed(1), (v) => { tl.rot = v; }, '°'),
          h('span', { class: 'muted ly-what' }, free ? 'corner: size (Shift: width and height apart) · side: stretch · knob: turn' : xf.mode === 'distort' ? 'drag the corners — applying turns the layer into pixels' : 'drag the points — applying turns the layer into pixels'));
        return;
      }
      if (tool === 'brush' || tool === 'eraser') {
        const pick = (label, tip, list, key, pref) => { const s = h('select', { title: tip }, list.map(([v, n]) => h('option', { value: v }, n))); s.value = brush[key]; s.addEventListener('change', () => { brush[key] = s.value; Cat.setPref(pref, s.value); }); return h('label', { class: 'ly-opt' }, label, s); };
        items.push(num('Size', brush, 'size', 1, 4000, 'Brush size in pixels of the composition ([ and ])', 'px'), num('Hardness', brush, 'hard', 0, 100, 'How firm the edge of the brush is', '%'), num('Opacity', brush, 'opacity', 1, 100, 'How much one stroke lays down (number keys: 5 = 50%)', '%'),
          pick('Tip', 'The shape of the brush', TIPS, 'tip', 'layers.tip'),
          pick('Pen', 'What pressing harder with a pen does', [['size', 'pressure: size'], ['opacity', 'pressure: opacity'], ['both', 'pressure: both'], ['off', 'pressure: off']], 'pressure', 'layers.pressure'));
        if (l) items.push(h('span', { class: 'muted ly-what' }, l.type === 'paint' && target !== 'mask' ? `paints on “${l.name}”` : `paints the mask of “${l.name}”: dark hides, light reveals`));
      } else if (tool === 'stamp') {
        items.push(num('Size', brush, 'size', 1, 4000, 'Brush size in pixels of the composition ([ and ])', 'px'), num('Hardness', brush, 'hard', 0, 100, '', '%'), num('Opacity', brush, 'opacity', 1, 100, '', '%'),
          h('span', { class: 'muted ly-what' }, cloneSrc ? 'paint to copy from the marked place — Alt-click sets another' : 'Alt-click the place to copy from, then paint'));
      } else if (tool === 'retouch') {
        const mode = RETOUCH.find(m => m[0] === retouch.mode) || RETOUCH[0];
        items.push(UI.seg(RETOUCH.map(([v, n, tip]) => ({ label: n, value: v, title: n + ': ' + tip })), retouch.mode, (v) => { retouch.mode = v; renderOptions(); }).el,
          num('Size', brush, 'size', 1, 4000, 'Brush size in pixels of the composition ([ and ])', 'px'), num('Hardness', brush, 'hard', 0, 100, '', '%'), num('Strength', retouch, 'strength', 1, 100, 'How much one stroke does', '%'),
          h('span', { class: 'muted ly-what' }, mode[0] === 'dodge' || mode[0] === 'burn' ? mode[2] + ' — on a layer of its own above the picture; Alt does the opposite' : mode[2] + ' — in a painted layer\'s own pixels'));
      } else if (tool === 'heal') {
        items.push(num('Size', brush, 'size', 1, 4000, 'Brush size in pixels of the composition ([ and ])', 'px'),
          PJ.Enhance && PJ.Enhance.available() ? (() => { const s = h('select', { title: 'What fills in what is painted over' }, h('option', { value: '' }, 'from the surroundings'), h('option', { value: 'ai' }, 'small AI model'), h('option', { value: 'lama' }, 'large AI model')); s.value = opt.healAI === 'lama' ? 'lama' : opt.healAI ? 'ai' : ''; s.addEventListener('change', () => { opt.healAI = s.value === 'lama' ? 'lama' : s.value === 'ai'; Cat.setPref('layers.healAI', opt.healAI); }); return h('label', { class: 'ly-opt' }, 'Fill', s); })() : null,
          h('span', { class: 'muted ly-what' }, 'paint over what should go: it is filled in from its surroundings, on a layer of its own above a photo'));
      } else if (tool === 'quick') {
        items.push(num('Size', quick, 'size', 4, 2000, 'Brush size in pixels of the composition ([ and ])', 'px'), num('Tolerance', opt, 'tol', 0, 255, 'How far the selection spreads into colours unlike those under the brush'),
          UI.checkbox('Refine edges', opt.refine, (v) => { opt.refine = v; }).el, h('span', { class: 'muted ly-what' }, 'brush over what to select — Alt takes away'));
      } else if (tool === 'bucket' || tool === 'wand') {
        items.push(num('Tolerance', opt, 'tol', 0, 255, 'How different a colour may be and still count as the same'), UI.checkbox('Contiguous', opt.contig, (v) => { opt.contig = v; }).el);
        if (tool === 'wand') items.push(UI.checkbox('Refine edges', opt.refine, (v) => { opt.refine = v; }).el, UI.checkbox('Fill holes', opt.holes, (v) => { opt.holes = v; }).el, h('span', { class: 'muted ly-what' }, 'Shift adds, Alt takes away'));
        if (tool === 'bucket') items.push(num('Opacity', brush, 'opacity', 1, 100, '', '%'));
      } else if (tool === 'gradient') {
        const onGrad = l && l.type === 'fill' && l.grad && target !== 'mask';
        if (onGrad) items.push(h('span', { class: 'muted ly-what' }, `drag across the picture: sets where the gradient of “${l.name}” starts and ends`));
        else items.push(UI.seg([{ label: 'Linear', value: 'linear' }, { label: 'Radial', value: 'radial' }], opt.gradType || 'linear', (v) => { opt.gradType = v; }).el,
          UI.checkbox('Foreground to transparent', opt.gradAlpha, (v) => { opt.gradAlpha = v; }).el, num('Opacity', brush, 'opacity', 1, 100, '', '%'), h('span', { class: 'muted ly-what' }, 'drag across the picture — for a gradient that stays editable: Layer → New Gradient Fill'));
      } else if (tool === 'pen') {
        const list = doc && doc.paths || [], pick = h('select', { title: 'Saved paths of this composition' }, h('option', { value: '' }, list.length ? 'Saved paths…' : 'No saved paths'), list.map(p => h('option', { value: p.id }, p.name)));
        pick.disabled = !list.length; pick.addEventListener('change', () => { if (pick.value) loadPath(pick.value); });
        const b = (label, tip, fn, off) => { const x = h('button', { class: 'btn sm', title: tip, onclick: fn }, label); x.disabled = !!off; return x; };
        items.push(b('Selection', 'Make a selection of the path (Enter; Shift adds, Alt takes away)', () => pathToSelection('new'), !hasPath()), b('Mask', 'Hide what lies outside the path with a mask on the selected layer', pathToMask, !hasPath() || !l),
          b('Fill', 'Fill the path with the foreground colour, on painted pixels', () => paintPath(true), !hasPath()), b('Stroke', 'Draw along the path with the brush\'s size and the foreground colour', () => paintPath(false), !hasPath()),
          num('Width', brush, 'size', 1, 4000, 'The width of Stroke', 'px'), b('Save…', 'Keep this path with the composition', savePath, !hasPath()), pick, b('Clear', 'Take the path away (Esc)', () => setPath(null), !path || !path.pts.length),
          h('span', { class: 'muted ly-what' }, path && path.closed ? 'closed — drag points and handles to adjust; Alt-click a point makes it a corner' : 'click: a corner · drag: a curve · click the first point to close · Backspace removes a point'));
      } else if (tool === 'marquee' || tool === 'ellipse' || tool === 'lasso') {
        items.push(num('Feather', opt, 'feather', 0, 500, 'How soft the edge of the next selection is', 'px'), h('span', { class: 'muted ly-what' }, 'Shift adds, Alt takes away'));
      } else if (tool === 'move') items.push(h('span', { class: 'muted ly-what' }, 'drag a layer; a corner resizes, the knob turns (Shift: steps of 15°)'));
      else if (tool === 'eyedropper') items.push(h('span', { class: 'muted ly-what' }, 'click a colour — Alt-click sets the background colour'));
      else if (tool === 'text') items.push(h('span', { class: 'muted ly-what' }, 'click where the text goes, then type it on the right'));
      const hint = items.find(x => x && x.classList && x.classList.contains('ly-what'));
      if (hint) { hint.title = hint.textContent; items[0].title = hint.textContent; }        // (when the bar is narrow the hint is cut short; it stays readable on hovering)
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
            ...[['V', 'move'], ['M', 'select a rectangle'], ['L', 'lasso'], ['W', 'quick selection'], [UI.keys('Shift+W'), 'magic wand'], ['B / E', 'brush / eraser'], ['J / S', 'spot healing / clone stamp'], ['O', 'dodge, burn, blur, sharpen, smudge'], ['P', 'pen'], ['G', 'paint bucket'], ['T', 'text'], ['I', 'eyedropper'], ['X / D', 'switch colours / black and white'], ['[ ]', 'brush size'],
              [UI.keys('Ctrl+D'), 'deselect'], [UI.keys('Ctrl+T'), 'free transform'], [UI.keys('Ctrl+G'), 'group'], [UI.keys('Ctrl+Alt+G'), 'clip to the layer below'], [UI.keys('Ctrl+R'), 'rulers'], [UI.keys('Ctrl+J'), 'copy to a new layer'], [UI.keys('Ctrl+E'), 'merge down'], [UI.keys('Alt+Backspace'), 'fill'], ['Space', 'move the view']].map(([k, t]) => h('div', null, h('b', null, k), ' ', t)))));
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
      const isGroup = !!l && l.type === 'group';
      const blend = h('select', { class: 'ly-blend', title: isGroup ? 'Blend mode of the group: Pass through lets the layers inside mix with what lies below, as if they were not in a group' : 'Blend mode: how this layer mixes with those below' },
        isGroup ? h('option', { value: 'pass' }, 'Pass through') : null, BLENDS.map(([v, n]) => h('option', { value: v }, n)));
      blend.value = l && l.blend || (isGroup ? 'pass' : 'source-over'); blend.disabled = !l || l.type === 'adjust';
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
        const ups = parents(doc.layers, x);
        if (ups.some(g => g.open === false)) return null;          // inside a closed folder
        const p = x.type === 'photo' && Cat.get(x.photo);
        const swatch = (f) => f.grad && f.grad.stops ? `linear-gradient(90deg, ${f.grad.stops.map(s => `${rgba(s.color, s.alpha == null ? 1 : s.alpha)} ${Math.round(s.at * 100)}%`).join(', ')})` : f.color;
        const main = p && (p.thumbV || !API.hasThumbStore) ? h('img', { src: API.thumbUrl(p.id, p.thumbV), draggable: 'false' }) : x.type === 'fill' ? h('span', { class: 'ly-sw', style: { background: swatch(x) } }) : x.type === 'paint' ? thumbOf(pixOf(x))
          : x.type === 'group' ? h('span', { class: 'ly-ic ly-folder', title: x.open === false ? 'Open the group' : 'Close the group' }, icon(x.open === false ? 'folder' : 'folder-open')) : h('span', { class: 'ly-ic' }, icon(ICONS[x.type]));
        if (x.type === 'group') main.addEventListener('click', (e) => { e.stopPropagation(); x.open = x.open === false; Cat.scheduleSave(); renderLayers(); });
        main.classList.add('ly-th'); if (x === l && !(x.mask && (target === 'mask' || x.type !== 'paint'))) main.classList.add('aim');
        main.addEventListener('click', (e) => { if (x === sel()) { e.stopPropagation(); target = 'pix'; renderLayers(); renderOptions(); } });
        let mth = null;
        if (x.mask) { mth = maskThumb(maskOf(x)); mth.classList.add('ly-th', 'ly-mth'); if (x === l && (target === 'mask' || x.type !== 'paint')) mth.classList.add('aim'); mth.title = 'The mask: click to paint on it'; mth.addEventListener('click', (e) => { e.stopPropagation(); selId = x.id; target = 'mask'; renderLayers(); renderProps(); renderOptions(); redraw(); }); }
        const item = h('div', { class: 'ly-item' + (x === l ? ' on' : '') + (shows(doc.layers, x) ? '' : ' off') + (x.type === 'group' ? ' ly-group' : ''), title: x.type === 'group' ? 'Double-click to rename; drag to reorder; drop layers onto it to put them inside' : 'Double-click to rename; drag to reorder', draggable: 'true' },
          h('button', { class: 'ly-eye', title: x.visible === false ? 'Show' : 'Hide', onclick: (e) => { e.stopPropagation(); x.visible = x.visible === false; commit(x.visible ? 'Show layer' : 'Hide layer'); renderLayers(); redraw(); } }, icon(x.visible === false ? 'eye-slash' : 'eye')),
          ups.length ? h('span', { class: 'ly-indent', style: { width: ups.length * 12 + 'px' } }) : null,
          x.clip ? h('span', { class: 'ly-clip', title: 'Clipped to the layer below: it shows only where that one shows' }, icon('turn-down')) : null,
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
          const run = new Set(dragLayer.type === 'group' ? [...inside(doc.layers, dragLayer), dragLayer] : [dragLayer]);
          if (run.has(x)) { dragLayer = null; return; }                                            // a folder cannot go into itself
          const moving = doc.layers.filter(y => run.has(y)), rest = doc.layers.filter(y => !run.has(y));
          let at, parent;
          if (above) { at = rest.indexOf(x) + 1; parent = x.parent || null; }
          else if (x.type === 'group' && x.open !== false) { at = rest.indexOf(x); parent = x.id; }          // under an open folder's row: into it, on top
          else { at = rest.indexOf(x.type === 'group' ? (inside(rest, x)[0] || x) : x); parent = x.parent || null; }
          if (parent) dragLayer.parent = parent; else delete dragLayer.parent;
          rest.splice(at, 0, ...moving); doc.layers = rest;
          selId = dragLayer.id; dragLayer = null; commit('Reorder layers'); renderLayers(); redraw();
        });
        return item;
      }).filter(Boolean);
      const adjB = h('button', { class: 'btn sm icon', title: 'New adjustment or fill layer' }, icon('circle-half-stroke'));
      adjB.addEventListener('click', () => { const r = adjB.getBoundingClientRect(); UI.menu(r.left, r.top - 250, [
        { label: 'Curves', icon: 'bezier-curve', action: () => addAdjust(ADJUSTS.curves()) }, { label: 'Levels', icon: 'chart-line', action: () => addAdjust(ADJUSTS.levels()) },
        { label: 'Hue / Saturation', icon: 'palette', action: () => addAdjust(ADJUSTS.huesat()) }, { label: 'Brightness / Contrast', icon: 'sun', action: () => addAdjust({ name: 'Brightness / Contrast' }) },
        { label: 'Black & White', icon: 'circle-half-stroke', action: () => addAdjust({ name: 'Black & White', set: { saturation: -100 } }) }, { label: 'Invert', icon: 'right-left', action: () => addAdjust({ name: 'Invert', set: { invert: true } }) },
        { label: 'Blur', icon: 'droplet', action: () => addAdjust({ name: 'Blur', set: { blur: Math.max(2, Math.round(Math.max(doc.w, doc.h) / 300)) } }) }, { label: 'Colour Fill', icon: 'fill-drip', action: () => addFill() }, { label: 'Gradient Fill', icon: 'circle-half-stroke', action: () => addFill(true) }]); });
      layersPane.replaceChildren(h('h4', null, icon('layer-group'), 'Layers'),
        h('div', { class: 'ly-row' }, blend, h('label', { class: 'ly-opt' }, 'Opacity', pct('opacity', 'Opacity of the layer with its style'), h('span', { class: 'muted' }, '%'))),
        h('div', { class: 'ly-row' }, h('span', { class: 'lbl' }, 'Lock'), lock, h('span', { class: 'spacer' }), h('label', { class: 'ly-opt' }, 'Fill', pct('fill', 'Opacity of what the layer shows, leaving its style (shadow, outline) as it is'), h('span', { class: 'muted' }, '%'))),
        h('div', { class: 'ly-list' }, rows.length ? rows : h('div', { class: 'muted', style: { padding: '8px 4px' } }, 'No layers yet. Layer → New Layer makes one to paint on; drag photos here from the filmstrip.')),
        h('div', { class: 'ly-bar' },
          h('button', { class: 'btn sm icon ly-fxb', title: 'Layer style: shadow, glow, outline, colour overlay', onclick: () => styleDialog(sel()) }, 'fx'),
          h('button', { class: 'btn sm icon', title: selc ? 'Add a mask from the selection' : 'Add a mask', onclick: () => { if (sel()) addMask(sel(), true); } }, icon('circle-dot')),
          adjB,
          h('button', { class: 'btn sm icon', title: 'Add the photos selected in the filmstrip as layers', onclick: addSelectedPhotos }, icon('image')),
          h('button', { class: 'btn sm icon', title: UI.keys('New group: a folder for layers (Ctrl+G puts the selected layer into one)'), onclick: () => addGroup(false) }, icon('folder')),
          h('button', { class: 'btn sm icon', title: UI.keys('New layer to paint on (Ctrl+Shift+N)'), onclick: () => addPaint() }, icon('file-circle-plus')),
          h('button', { class: 'btn sm icon danger', title: 'Delete the layer', onclick: () => { if (sel()) removeLayer(sel()); } }, icon('trash-can'))));
    }
    function renderProps() {
      const l = sel();
      if (!doc || !l) { propsPane.replaceChildren(h('h4', null, icon('sliders'), 'Properties'), h('div', { class: 'muted' }, doc ? 'Select a layer.' : '')); return; }
      const sl = (label, key, min, max, def, extra) => UI.slider({ label, min, max, def, value: l[key] == null ? def : l[key], signed: min < 0, onInput: (v, phase) => { l[key] = v; if (extra) extra(); redraw(); if (phase === 'commit') commit(label); } }).el;
      const kids = [h('h4', null, icon(ICONS[l.type]), 'Properties', h('span', { class: 'spacer' }), h('span', { class: 'muted', style: { textTransform: 'none', letterSpacing: 0, fontWeight: 400, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '150px' } }, l.name))];
      if (l.type === 'fill' && l.grad) {
        const g = l.grad, picker = (s) => { const c = h('input', { type: 'color', value: s.color, style: { width: '40px', height: '24px', padding: 0, border: 0, background: 'none' } }); c.addEventListener('input', () => { s.color = c.value; redraw(); }); c.addEventListener('change', () => { commit('Gradient colour'); renderLayers(); }); return c; };
        const kind = UI.seg([{ label: 'Linear', value: 'linear' }, { label: 'Radial', value: 'radial' }], g.type || 'linear', (v) => { g.type = v; if (v === 'radial' && g.a[0] === 0.5 && g.a[1] === 0) { g.a = [0.5, 0.5]; g.b = [0.5, 1]; } commit('Gradient'); renderProps(); redraw(); });
        const ang = Math.round(Math.atan2((g.b[1] - g.a[1]) * l.h, (g.b[0] - g.a[0]) * l.w) * 180 / Math.PI);
        const stopRow = (s, i) => h('div', { class: 'row', style: { gap: '6px', marginBottom: '4px' } }, picker(s),
          UI.slider({ label: i === 0 ? 'Start' : i === g.stops.length - 1 ? 'End' : 'Middle', min: 0, max: 100, def: 100, value: Math.round((s.alpha == null ? 1 : s.alpha) * 100), signed: false, onInput: (v, phase) => { s.alpha = v / 100; redraw(); if (phase === 'commit') { commit('Gradient opacity'); renderLayers(); } } }).el,
          i > 0 && i < g.stops.length - 1 ? h('button', { class: 'btn sm icon', title: 'Remove this colour', onclick: () => { g.stops.splice(i, 1); commit('Gradient'); renderProps(); renderLayers(); redraw(); } }, icon('xmark')) : null);
        kids.push(h('div', { class: 'row', style: { gap: '8px', marginBottom: '6px' } }, h('label', { class: 'lbl' }, 'Gradient'), kind.el),
          ...g.stops.map(stopRow),
          g.type === 'radial' ? null : UI.slider({ label: 'Angle °', min: -180, max: 180, def: 90, value: ang, onInput: (v, phase) => { const a = v * Math.PI / 180, dx = Math.cos(a), dy = Math.sin(a), t = Math.min(l.w / (2 * Math.max(1e-9, Math.abs(dx))), l.h / (2 * Math.max(1e-9, Math.abs(dy)))); g.a = [0.5 - dx * t / l.w, 0.5 - dy * t / l.h]; g.b = [1 - g.a[0], 1 - g.a[1]]; redraw(); if (phase === 'commit') commit('Gradient angle'); } }).el,
          h('div', { class: 'btnrow', style: { margin: '4px 0' } },
            h('button', { class: 'btn sm', title: 'Swap the two ends', onclick: () => { g.stops = g.stops.map(s => Object.assign({}, s, { at: 1 - s.at })).reverse(); commit('Reverse gradient'); renderProps(); renderLayers(); redraw(); } }, 'Reverse'),
            g.stops.length < 8 ? h('button', { class: 'btn sm', title: 'Another colour in the middle', onclick: () => { g.stops.splice(g.stops.length - 1, 0, { at: (g.stops[g.stops.length - 2].at + 1) / 2, color: '#808080', alpha: 1 }); commit('Gradient'); renderProps(); renderLayers(); redraw(); } }, icon('plus'), 'Colour') : null),
          h('div', { class: 'muted small', style: { lineHeight: 1.45 } }, 'With the gradient tool (Shift+G), drag across the picture to set where it starts and ends.'));
      } else if (l.type === 'fill') {
        const col = h('input', { type: 'color', value: l.color || '#808080', style: { width: '44px', height: '24px', padding: 0, border: 0, background: 'none' } });
        col.addEventListener('input', () => { l.color = col.value; redraw(); }); col.addEventListener('change', () => { commit('Colour'); renderLayers(); });
        kids.push(h('div', { class: 'row', style: { gap: '8px', marginBottom: '6px' } }, h('label', { class: 'lbl' }, 'Colour'), col));
      }
      if (l.type === 'text') {
        const ta = h('textarea', { rows: 2, style: { width: '100%', resize: 'vertical' } }); ta.value = l.text || '';
        const fix = () => { const ow = l.w, oh = l.h, a = (l.rot || 0) * Math.PI / 180, s = l.scale || 1; [l.w, l.h] = textSize(l); const dx = (l.w - ow) / 2 * s * (l.stretch || 1) * (l.align === 'right' ? -1 : l.align === 'center' ? 0 : 1) * (l.flipH ? -1 : 1), dy = (l.h - oh) / 2 * s * (l.flipV ? -1 : 1); l.x += dx * Math.cos(a) - dy * Math.sin(a); l.y += dx * Math.sin(a) + dy * Math.cos(a); };
        ta.addEventListener('keydown', e => e.stopPropagation());
        ta.addEventListener('input', () => { l.text = ta.value; fix(); redraw(); }); ta.addEventListener('change', () => { l.name = (ta.value.split('\n')[0] || 'Text').slice(0, 24); commit('Edit text'); renderLayers(); });
        const col = h('input', { type: 'color', value: l.color || '#ffffff', style: { width: '44px', height: '24px', padding: 0, border: 0, background: 'none' } });
        col.addEventListener('input', () => { l.color = col.value; redraw(); }); col.addEventListener('change', () => commit('Text colour'));
        const align = UI.seg([{ icon: 'align-left', value: 'left' }, { icon: 'align-center', value: 'center' }, { icon: 'align-right', value: 'right' }, { icon: 'align-justify', value: 'justify', title: 'Justified: every line of a box reaches both edges' }], l.align || 'left', (v) => { l.align = v; commit('Align text'); redraw(); });
        const own = h('input', { type: 'text', placeholder: 'or any font on this computer', value: l.font && ![...FONTS].some(f => f[0] === l.font) ? l.font : '', style: { flex: 1, minWidth: 0 } });
        own.addEventListener('keydown', e => e.stopPropagation()); own.addEventListener('change', () => { l.font = own.value.trim() ? (/[,"']/.test(own.value) ? own.value.trim() : `"${own.value.trim()}", sans-serif`) : ''; fix(); commit('Font'); redraw(); renderProps(); });
        const fonts = h('select', { style: { flex: 1, minWidth: 0 } }, FONTS.map(([v, n]) => h('option', { value: v }, n)));
        fonts.value = l.font || ''; fonts.addEventListener('change', () => { l.font = fonts.value; fix(); commit('Font'); redraw(); });
        const span = Math.max(400, Math.round(Math.max(doc.w, doc.h)));
        kids.push(ta, h('div', { class: 'row', style: { gap: '8px', margin: '6px 0' } }, h('label', { class: 'lbl' }, 'Font'), fonts), h('div', { class: 'row', style: { gap: '8px', margin: '0 0 6px' } }, h('label', { class: 'lbl' }, ''), own),
          sl('Size', 'size', 8, Math.max(400, Math.round(Math.max(doc.w, doc.h) / 2)), 100, fix),
          UI.slider({ label: 'Box width', min: 0, max: span, def: 0, value: Math.round(l.box || 0), signed: false, onInput: (v, phase) => { const was = l.box > 0 ? l.w : 0; if (v > 0) l.box = v; else delete l.box; fix(); redraw(); if (phase === 'commit') commit('Text box'); void was; } }).el,
          UI.slider({ label: 'Line height %', min: 70, max: 300, def: 125, value: Math.round((l.lineHeight || 1.25) * 100), signed: false, onInput: (v, phase) => { l.lineHeight = v / 100; fix(); redraw(); if (phase === 'commit') commit('Line height'); } }).el,
          UI.slider({ label: 'Letter spacing', min: -20, max: 200, def: 0, value: Math.round(l.spacing || 0), onInput: (v, phase) => { l.spacing = v; fix(); redraw(); if (phase === 'commit') commit('Letter spacing'); } }).el,
          h('div', { class: 'row', style: { gap: '10px', margin: '4px 0 6px' } }, h('label', { class: 'lbl' }, 'Colour'), col, UI.checkbox('Bold', !!l.bold, (v) => { l.bold = v; fix(); commit('Bold'); redraw(); }).el, UI.checkbox('Italic', !!l.italic, (v) => { l.italic = v; fix(); commit('Italic'); redraw(); }).el), h('div', { class: 'row', style: { gap: '10px', margin: '0 0 6px' } }, h('label', { class: 'lbl' }, 'Align'), align.el),
          h('div', { class: 'muted small', style: { lineHeight: 1.45 } }, 'Box width 0: every line is as long as it is typed. With a box width, lines are wrapped to it.'));
      }
      const chSel = (onChange) => { const s = h('select', { class: 'ly-ch' }, CH.map(([v, n]) => h('option', { value: v }, n))); s.value = adjCh; s.addEventListener('change', () => { adjCh = s.value; onChange(); }); return s; };
      const below = h('div', { class: 'muted small', style: { marginTop: '4px', lineHeight: 1.45 } }, l.clip ? 'Clipped: acts only on the layer below it; its mask says where.' : 'Acts on everything below this layer; its mask says where. Layer → Create Clipping Mask limits it to the layer below.');
      if (l.type === 'adjust' && l.kind === 'curves') {
        if (!l.curves) l.curves = { rgb: [[0, 0], [1, 1]] };
        kids.push(h('div', { class: 'row', style: { gap: '8px', marginBottom: '6px' } }, h('label', { class: 'lbl' }, 'Channel'), chSel(renderProps), h('span', { class: 'spacer' }),
          h('button', { class: 'btn sm', title: 'A straight line again for this channel', onclick: () => { l.curves[adjCh] = [[0, 0], [1, 1]]; commit('Reset curve'); renderProps(); redraw(); } }, 'Reset')),
          curveEditor(l),
          h('div', { class: 'btnrow', style: { margin: '6px 0 2px' } },
            ...[['Contrast', [[0, 0], [0.25, 0.18], [0.75, 0.82], [1, 1]]], ['Lighter', [[0, 0], [0.5, 0.62], [1, 1]]], ['Darker', [[0, 0], [0.5, 0.38], [1, 1]]], ['Fade', [[0, 0.08], [1, 0.94]]]].map(([n, p]) => h('button', { class: 'btn sm', onclick: () => { l.curves[adjCh] = p.map(q => q.slice()); commit('Curves'); renderProps(); redraw(); } }, n))),
          h('div', { class: 'muted small', style: { lineHeight: 1.45 } }, 'Click the line to add a point and drag it; drag a point off the box to remove it.'), below);
      } else if (l.type === 'adjust' && l.kind === 'levels') {
        if (!l.levels) l.levels = {};
        const v = l.levels[adjCh] || (l.levels[adjCh] = PJ.LayerGL.LEVEL0()), hist = histogramBelow(l), S = 232;
        const hc = h('canvas', { width: S, height: 64, class: 'ly-curve', style: { width: S + 'px', height: '64px' } });
        const paintH = () => { const x = hc.getContext('2d'); x.fillStyle = '#15171b'; x.fillRect(0, 0, S, 64); drawHistogram(x, hist[adjCh], S, 64, CHCOL[adjCh]); x.fillStyle = 'rgba(79,143,247,.9)'; x.fillRect(v.inB / 255 * S - 0.5, 0, 1.5, 64); x.fillRect(v.inW / 255 * S - 0.5, 0, 1.5, 64); };
        const lv = (label, key, min, max, def, scale) => UI.slider({ label, min, max, def, value: Math.round(v[key] * (scale || 1)), signed: false, onInput: (val, phase) => { v[key] = val / (scale || 1); if (key === 'inB' && v.inW < v.inB + 2) v.inW = v.inB + 2; if (key === 'inW' && v.inB > v.inW - 2) v.inB = v.inW - 2; paintH(); redraw(); if (phase === 'commit') commit('Levels'); } }).el;
        paintH();
        kids.push(h('div', { class: 'row', style: { gap: '8px', marginBottom: '6px' } }, h('label', { class: 'lbl' }, 'Channel'), chSel(renderProps), h('span', { class: 'spacer' }),
          h('button', { class: 'btn sm', title: 'Black and white points from the darkest and lightest tones below this layer', onclick: () => { adjCh = 'rgb'; autoLevels(l); } }, 'Auto'),
          h('button', { class: 'btn sm', onclick: () => { l.levels[adjCh] = PJ.LayerGL.LEVEL0(); commit('Reset levels'); renderProps(); redraw(); } }, 'Reset')),
          hc, lv('Black point', 'inB', 0, 253, 0), lv('Midtones ×100', 'gamma', 10, 400, 100, 100), lv('White point', 'inW', 2, 255, 255), lv('Output black', 'outB', 0, 255, 0), lv('Output white', 'outW', 0, 255, 255), below);
      } else if (l.type === 'adjust' && l.kind === 'huesat') {
        if (!l.hs) l.hs = {};
        const v = l.hs[hsRange] || (l.hs[hsRange] = { h: 0, s: 0, l: 0 });
        const rs = h('select', { class: 'ly-ch' }, [['all', 'All colours'], ['red', 'Reds'], ['yellow', 'Yellows'], ['green', 'Greens'], ['cyan', 'Cyans'], ['blue', 'Blues'], ['magenta', 'Magentas']].map(([k, n]) => h('option', { value: k }, n + (k !== 'all' && l.hs[k] && (l.hs[k].h || l.hs[k].s || l.hs[k].l) ? ' •' : ''))));
        rs.value = hsRange; rs.addEventListener('change', () => { hsRange = rs.value; renderProps(); });
        const hv = (label, key, min, max) => UI.slider({ label, min, max, def: 0, value: v[key] || 0, signed: true, onInput: (val, phase) => { v[key] = val; redraw(); if (phase === 'commit') commit('Hue / Saturation'); } }).el;
        kids.push(h('div', { class: 'row', style: { gap: '8px', marginBottom: '6px' } }, h('label', { class: 'lbl' }, 'Colours'), rs, h('span', { class: 'spacer' }),
          h('button', { class: 'btn sm', onclick: () => { l.hs[hsRange] = { h: 0, s: 0, l: 0 }; commit('Reset'); renderProps(); redraw(); } }, 'Reset')),
          hv('Hue', 'h', -180, 180), hv('Saturation', 's', -100, 100), hv('Lightness', 'l', -100, 100), below);
      } else if (l.type === 'adjust') {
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
    right.className = 'ly-right';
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

    /* ---------------- Photoshop files ---------------- */
    /** The composition as a Photoshop file with its layers: { bytes, notes: [what could not be kept as it is] }. */
    async function psdBytes(d, onProgress, signal) {
      const W = d.w, H = d.h, notes = new Set(), recs = [], total = Math.max(1, d.layers.length);
      let n = 0;
      // a mask as the file wants it: a grey picture in the composition's frame
      const maskRec = (l) => {
        const m = maskOf(l);
        if (!m) return null;
        const c = blank(W, H), x = c.getContext('2d', { willReadFrequently: true });
        place(x, l, 1); x.imageSmoothingQuality = 'high'; x.drawImage(m, 0, 0, l.w, l.h); x.setTransform(1, 0, 0, 1, 0, 0);
        const a = x.getImageData(0, 0, W, H).data, data = new Uint8Array(W * H);
        for (let i = 0; i < data.length; i++) data[i] = a[i * 4 + 3];
        return { x: 0, y: 0, w: W, h: H, data, def: 0 };
      };
      const common = (l) => ({ name: l.name, opacity: (l.opacity == null ? 100 : l.opacity) / 100, blend: l.blend || 'source-over', visible: l.visible !== false, clip: !!l.clip });
      const put = async (node) => {
        const l = node.l;
        if (signal && signal.cancelled) return;
        onProgress && onProgress(0.05 + 0.8 * (n++ / total), 'layer “' + l.name + '”');
        if (l.type === 'group') {
          recs.push({ kind: 'end' });
          for (const k of node.kids) { await put(k); }
          recs.push(Object.assign(common(l), { kind: 'group', blend: l.blend || 'pass', open: l.open !== false, mask: maskRec(l) }));
        } else if (l.type === 'adjust') {
          const blocks = PJ.PSD.adjustBlocks(l);
          if (blocks.note) notes.add(blocks.note);
          if (!blocks.length && !blocks.note) notes.add('an adjustment layer that changes nothing was left out');
          blocks.forEach((b, i) => recs.push(Object.assign(common(l), { kind: 'adjust', block: b, name: blocks.length > 1 ? b.name : l.name, mask: maskRec(l), clip: !!l.clip || (i > 0 && false) })));
        } else {
          // the layer alone, as pixels in the composition's frame — without its mask, opacity and blend mode, which the file keeps beside the pixels
          const alone = Object.assign({}, l, { opacity: 100, blend: 'source-over', visible: true, fill: l.fill });
          delete alone.mask; delete alone.clip; delete alone.parent;
          const c = await rasterize({ w: W, h: H, bg: 'transparent', layers: [alone] }, null, null, signal, false);
          if (!c) return;
          const a = c.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, W, H).data;
          let x0 = W, y0 = H, x1 = -1, y1 = -1;
          for (let y = 0; y < H; y++) { const row = y * W * 4; for (let x = 0; x < W; x++) if (a[row + x * 4 + 3]) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; } }
          const rec = Object.assign(common(l), { kind: 'layer', mask: maskRec(l) });
          if (x1 >= x0) {
            const w = x1 - x0 + 1, hh = y1 - y0 + 1, rgba = new Uint8ClampedArray(w * hh * 4);
            for (let y = 0; y < hh; y++) rgba.set(a.subarray(((y0 + y) * W + x0) * 4, ((y0 + y) * W + x0 + w) * 4), y * w * 4);
            Object.assign(rec, { x: x0, y: y0, w, h: hh, rgba });
          } else Object.assign(rec, { x: 0, y: 0, w: 1, h: 1, rgba: new Uint8ClampedArray(4) });       // an empty layer still has a place in the stack
          recs.push(rec);
          if (hasFx(l)) notes.add('layer styles (shadow, glow, outline) became part of their layers\' pixels');
          if (l.type === 'text') notes.add('text became pixels');
          if (l.type === 'fill' && l.grad) notes.add('gradient fills became pixels');
        }
        for (const c of node.clips) await put(c);
      };
      for (const node of PJ.LayerGL.tree(d.layers)) await put(node);
      if (signal && signal.cancelled) return null;
      onProgress && onProgress(0.88, 'the whole picture');
      const whole0 = await rasterize(d, null, null, signal);
      if (!whole0) return null;
      const flat = blank(W, H), fx = flat.getContext('2d', { willReadFrequently: true }); fx.fillStyle = '#fff'; fx.fillRect(0, 0, W, H); fx.drawImage(whole0, 0, 0);
      onProgress && onProgress(0.94, 'writing the file');
      const bytes = PJ.PSD.write({ width: W, height: H, layers: recs, composite: fx.getImageData(0, 0, W, H).data, icc: PJ.ICC ? PJ.ICC.profile('srgb') : null });
      return { bytes, notes: [...notes] };
    }
    /** A Photoshop file's layers as a new composition. */
    async function importPsd(bytes, name) {
      const psd = await PJ.PSD.read(bytes);
      if (psd.width > MAX_EDGE || psd.height > MAX_EDGE) throw new Error('The file is larger than 16,384 pixels on a side');
      const d = addDoc(String(name || 'Photoshop file').replace(/\.psd$/i, ''), psd.width, psd.height, 'transparent'), W = psd.width, H = psd.height;
      const mk = (type, nm) => ({ id: Cat.uid('l'), type, name: nm, visible: true, opacity: 100, blend: 'source-over', x: W / 2, y: H / 2, w: W, h: H, scale: 1, rot: 0 });
      const canvasOf = (rgba, w, hh) => { const c = blank(w, hh); c.getContext('2d').putImageData(new ImageData(rgba, w, hh), 0, 0); return c; };
      // a mask of the file (a grey picture somewhere in the composition) as this app's: alpha over the layer's own box
      const maskFor = (m, bx, by, bw, bh) => {
        const f = Math.min(1, MASK_EDGE / Math.max(bw, bh)), img = new ImageData(bw, bh), o = img.data;
        for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) {
          const mx = x + bx - m.x, my = y + by - m.y, v = mx >= 0 && my >= 0 && mx < m.w && my < m.h ? m.data[my * m.w + mx] : m.def, q = (y * bw + x) * 4;
          o[q] = o[q + 1] = o[q + 2] = 255; o[q + 3] = v;
        }
        let c = canvasOf(o, bw, bh);
        if (f < 1) { const s = blank(bw * f, bh * f), sx = s.getContext('2d'); sx.imageSmoothingQuality = 'high'; sx.drawImage(c, 0, 0, s.width, s.height); c = s; }
        const id = Cat.uid('k'); bits.set(id, c);
        return { id };
      };
      const stack = [];
      const finish = (l, r) => { Object.assign(l, { opacity: Math.round((r.opacity == null ? 1 : r.opacity) * 100), visible: r.visible !== false }); if (r.clip) l.clip = true; if (stack.length) l.parent = stack[stack.length - 1]; d.layers.push(l); return l; };
      for (const r of psd.layers) {
        if (r.kind === 'end') { stack.push(Cat.uid('l')); continue; }
        if (r.kind === 'group') {
          const id = stack.pop() || Cat.uid('l'), g = mk('group', r.name || 'Group'); g.id = id; g.blend = r.blend || 'pass'; g.open = r.open !== false;
          if (r.mask && r.mask.data) g.mask = maskFor(r.mask, 0, 0, W, H);
          finish(g, r); continue;
        }
        if (r.kind === 'adjust') {
          const l = mk('adjust', r.name || r.adjust.name || 'Adjustment');
          Object.assign(l, { brightness: 0, contrast: 0, saturation: 0, hue: 0, blur: 0, invert: false }, r.adjust); delete l.name; l.name = r.name || r.adjust.name || 'Adjustment'; if (l.kind === 'basic') delete l.kind;
          if (r.mask && r.mask.data) l.mask = maskFor(r.mask, 0, 0, W, H);
          finish(l, r); continue;
        }
        if (r.kind === 'fill') {
          const l = mk('fill', r.name || 'Colour fill'); l.color = hex2(r.color[0], r.color[1], r.color[2]); l.blend = r.blend || 'source-over';
          if (r.mask && r.mask.data) l.mask = maskFor(r.mask, 0, 0, W, H);
          finish(l, r); continue;
        }
        if (!r.rgba || !r.w || !r.h) continue;
        const l = mk('paint', r.name || 'Layer');
        Object.assign(l, { x: r.x + r.w / 2, y: r.y + r.h / 2, w: r.w, h: r.h, blend: r.blend || 'source-over' });
        const id = Cat.uid('k'); bits.set(id, canvasOf(r.rgba, r.w, r.h)); l.pix = { id };
        if (r.mask && r.mask.data) l.mask = maskFor(r.mask, r.x, r.y, r.w, r.h);
        finish(l, r);
      }
      if (!d.layers.length) { const l = mk('paint', 'Background'); const id = Cat.uid('k'); bits.set(id, canvasOf(psd.composite, W, H)); l.pix = { id }; d.layers.push(l); psd.notes.push('the file has no layers; its picture was read as one'); }
      tidy(d.layers);
      open(d);
      hist = [{ label: 'Open Photoshop file', json: snap() }]; hi = 0;
      Cat.scheduleSave(); storeBits(); renderAll();
      return { doc: d, notes: psd.notes };
    }
    function openPsdDialog() {
      const inp = h('input', { type: 'file', accept: '.psd', style: { display: 'none' } });
      inp.addEventListener('change', async () => {
        const f = inp.files && inp.files[0]; inp.remove();
        if (!f) return;
        UI.activity('Reading ' + f.name + '…', null);
        try {
          const r = await importPsd(new Uint8Array(await f.arrayBuffer()), f.name);
          UI.toast(`${f.name}: ${r.doc.layers.length} layer${r.doc.layers.length === 1 ? '' : 's'}${r.notes.length ? ' — ' + r.notes.join('; ') : ''}`, r.notes.length ? 'circle-info' : 'layer-group', r.notes.length ? 9000 : undefined);
        } catch (e) { console.error('layers: psd', e); UI.toast('The file could not be read: ' + (e && e.message || e), 'triangle-exclamation'); }
        UI.activity('');
      });
      document.body.appendChild(inp); inp.click();
    }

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
      if (o.format === 'psd') {
        const r = await psdBytes(d, onProgress, signal);
        if (!r) return null;
        const name = String(o.name || d.name).replace(/[\\/:*?"<>|]+/g, '_').trim() || 'composition';
        const written = await API.writeFile(API.joinPath(o.folder, `${name}.psd`), r.bytes, o.conflict || 'unique'), path = (written && written.path) || written;
        if (typeof path !== 'string') throw new Error('The file could not be written');
        return { path, width: d.w, height: d.h, photo: null, notes: r.notes };
      }
      if (o.format === 'tiff' && +o.bits === 16 && !o.ai2x) {
        // 16 bits: put together in floating point from the photos' own 16-bit renders; what is transparent is laid on white
        const r = await rasterize(d, null, onProgress, signal, undefined, true);
        if (!r) return null;
        onProgress && onProgress(0.94, 'writing the file');
        const n = r.width * r.height, rgb16 = new Uint16Array(n * 3), s = r.data;
        for (let p = 0, i = 0, j = 0; p < n; p++, i += 4, j += 3) { const a = s[i + 3] / 65535; rgb16[j] = Math.round(s[i] * a + 65535 * (1 - a)); rgb16[j + 1] = Math.round(s[i + 1] * a + 65535 * (1 - a)); rgb16[j + 2] = Math.round(s[i + 2] * a + 65535 * (1 - a)); }
        const bytes = PJ.Exporter.encodeTiffRich({ width: r.width, height: r.height, data16: rgb16 }, PJ.ICC ? PJ.ICC.profile('srgb') : null);
        const name = String(o.name || d.name).replace(/[\\/:*?"<>|]+/g, '_').trim() || 'composition';
        const written = await API.writeFile(API.joinPath(o.folder, `${name}.tif`), bytes, o.conflict || 'unique'), path = (written && written.path) || written;
        if (typeof path !== 'string') throw new Error('The file could not be written');
        let photo = null;
        if (o.add && API.scanPaths && app.importDescs) { const sc = await API.scanPaths([path]); photo = (await app.importDescs(Array.isArray(sc) ? sc : (sc && sc.files) || [], true))[0] || null; }
        return { path, width: r.width, height: r.height, photo, bits: 16 };
      }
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
      const fmt = h('select', null, h('option', { value: 'jpeg' }, 'JPEG'), h('option', { value: 'png' }, 'PNG (lossless, keeps transparency)'), h('option', { value: 'tiff' }, 'TIFF (uncompressed, 8 bits)'), h('option', { value: 'tiff16' }, 'TIFF (uncompressed, 16 bits — from the photos\' full depth)'), h('option', { value: 'psd' }, 'Photoshop (.psd, with the layers)'));
      fmt.value = o.format === 'tiff' && +o.bits === 16 ? 'tiff16' : o.format;
      fmt.addEventListener('change', () => { o.format = fmt.value === 'tiff16' ? 'tiff' : fmt.value; o.bits = fmt.value === 'tiff16' ? 16 : 8; q.parentElement.style.display = o.format === 'jpeg' ? '' : 'none'; });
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
          Cat.setPref('layers.export', { format: o.format, bits: o.bits, quality: o.quality, add: o.add, reveal: o.reveal, folder: o.folder }); runExport(o);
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
        UI.toast(`Composition exported: ${r.width} × ${r.height}${r.notes && r.notes.length ? ' — ' + r.notes.join('; ') : ''}`, 'file-export', r.notes && r.notes.length ? 9000 : undefined);
        if (o.add) app.refresh();
        if (o.reveal && API.showInFolder) API.showInFolder(r.path);
      } catch (e) { m.close(); UI.activity(''); console.error('layers export', e); UI.toast('The composition could not be exported: ' + (e && e.message || e), 'triangle-exclamation'); }
    }

    /* ---------------- the tab ---------------- */
    function show(on) {
      shown = !!on;
      el.classList.toggle('hidden', !shown);
      if (!shown) { if (PJ.Enhance && PJ.Enhance.release) PJ.Enhance.release(); return; }        // (the fill and depth models' memory on the graphics card is given back)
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
      get doc() { return doc; }, get tool() { return tool; }, setTool, addPhoto, addPaint, addFill, addText, addAdjust, ADJUSTS, histogramBelow, autoLevels, beginTransform, transformMode, applyTransform, cancelTransform, transform: () => xf, retouch, retouchStroke, smudgeStroke, dodgeStroke, viewOpt, setViewOpt, addGuide, clearGuides, snapTo, pressureOf, psdBytes, importPsd, depthBlur, drawDepthBlur, selectSubject, removeBackground, selectAndMask, refineSelection, setPath, path: () => path, pathToSelection, paintPath, pathToMask, loadPath, deletePath, addGroup, ungroup, toggleClip, removeLayer, duplicate, moveLayer: move, rasterize, select: (id) => { selId = id; renderLayers(); renderProps(); redraw(); }, sel,
      undo: doUndo, redo: doRedo, commit, redraw, draw, subjectMask, invertMask, addMask, maskOf, pixOf, view, comps, setColors, colors: () => [fg, bg], brush, opt,
      selectRect: (x, y, w, hgt, mode) => select((c) => c.fillRect(x, y, w, hgt), mode || 'new'), selectAll, selectInverse, deselect: dropSelection, selection: () => selc, selectionBox, wandAt, quickStroke, quick, contentFill, healStroke, stampStroke, copySel, paste, modifySelection, strokeSelection, rotateCanvas, flipCanvas, resizeImage, contextItems, fillDialog,
      fillWith, clearSelection, bucketAt, gradientFromTo, strokeThrough, layerViaCopy, mergeDown, flatten, stampVisible, cropToSelection, styleDialog, setStyle,
      setTarget: (t) => { target = t; renderLayers(); }, working: () => working, history: () => ({ labels: hist.map(e => e.label), at: hi }), goto, preview: () => comp
    };
  }

  global.PJ.Layers = { create, textLines, guided, homography, patch, drawMesh, compose, compose2d, flood, planes, region, fillHoles, refineEdges, BLENDS, toLayer, corners, textSize, docToBits, tidy, parents, inside, shows, reach };
})(window);
