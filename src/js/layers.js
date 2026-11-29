/* =====================================================================
 * photos.jpeg — Layers: pictures put together from several layers.
 *
 * A composition has a size and a stack of layers, bottom to top:
 *   photo   a photo of the catalog, drawn as Develop makes it (its edits stay live)
 *   fill    one colour
 *   text    a line or more of text
 *   adjust  brightness, contrast, saturation, hue and blur for everything below it
 * Every layer has an opacity, a blend mode, a place (moved, scaled, turned, mirrored)
 * and may have a mask: painted with a brush, or the photo's subject found by the
 * mask model. Compositions live in the catalog; their masks in the thumbnail store.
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
  const PREVIEW = 2048, MASK_EDGE = 2048, MAX_EDGE = 16384, MAX_PIXELS = 200e6;
  const ICONS = { photo: 'image', fill: 'fill-drip', text: 'font', adjust: 'sliders' };
  const comps = () => (Cat.state.comps || (Cat.state.comps = []));
  const maskKey = (id) => 'lm_' + id;

  /* ---------------- geometry ---------------- */
  /** A photo's size as Develop puts it out. */
  function photoSize(p) { const g = P.buildGeometry(p.settings, p.width || 3000, p.height || 2000); return [g.outW, g.outH]; }
  let measure = null;
  function textFont(l) { return `${l.bold ? '700' : '400'} ${l.size}px ${l.font || 'system-ui, "Segoe UI", sans-serif'}`; }
  /** The size of a text layer's box. */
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
  /** The layer's four corners in the document, clockwise from the top left (as drawn, mirroring apart). */
  function corners(l) {
    const a = (l.rot || 0) * Math.PI / 180, c = Math.cos(a), s = Math.sin(a), hw = l.w * l.scale / 2, hh = l.h * l.scale / 2;
    return [[-hw, -hh], [hw, -hh], [hw, hh], [-hw, hh]].map(([u, v]) => [l.x + u * c - v * s, l.y + u * s + v * c]);
  }
  const whole = (l) => l.type === 'adjust' || (l.type === 'fill' && l.whole !== false);

  /* ---------------- putting the picture together ---------------- */
  /** Set the canvas so that drawing in the layer's own box lands where the layer is; k: output pixels per document pixel. */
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
    } else if (l.type === 'fill') {
      ctx.fillStyle = l.color || '#808080'; ctx.fillRect(0, 0, l.w, l.h);
    } else if (l.type === 'text') {
      ctx.font = textFont(l); ctx.fillStyle = l.color || '#ffffff'; ctx.textBaseline = 'top';
      ctx.textAlign = l.align === 'center' ? 'center' : l.align === 'right' ? 'right' : 'left';
      const x = l.align === 'center' ? l.w / 2 : l.align === 'right' ? l.w : 0;
      String(l.text || '').split('\n').forEach((s, i) => ctx.fillText(s, x, i * l.size * 1.25 + l.size * 0.1));
    }
  }
  const adjustFilter = (l, k) => `brightness(${100 + (l.brightness || 0)}%) contrast(${100 + (l.contrast || 0)}%) saturate(${100 + (l.saturation || 0)}%) hue-rotate(${l.hue || 0}deg)${l.blur ? ` blur(${(l.blur * k).toFixed(2)}px)` : ''}`;
  let scratch = null;
  /**
   * Draw the composition into a canvas. k: output pixels per document pixel; srcOf(layer) → the photo's
   * picture (or null while it loads); maskOf(layer) → its mask canvas or null; opts.only: draw just that layer.
   */
  function compose(out, doc, k, srcOf, maskOf, opts) {
    const W = out.width, H = out.height, ctx = out.getContext('2d');
    ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.globalAlpha = 1; ctx.globalCompositeOperation = 'source-over'; ctx.filter = 'none';
    ctx.clearRect(0, 0, W, H);
    if (doc.bg && doc.bg !== 'transparent' && !(opts && opts.only)) { ctx.fillStyle = doc.bg; ctx.fillRect(0, 0, W, H); }
    for (const l of doc.layers) {
      if (l.visible === false || (opts && opts.only && opts.only !== l)) continue;
      const mask = maskOf(l), alpha = Math.max(0, Math.min(1, (l.opacity == null ? 100 : l.opacity) / 100));
      if (!alpha) continue;
      if (l.type !== 'adjust' && !mask) {
        ctx.globalAlpha = alpha; ctx.globalCompositeOperation = l.blend || 'source-over';
        drawContent(ctx, l, k, srcOf(l));
        ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.globalAlpha = 1; ctx.globalCompositeOperation = 'source-over';
        continue;
      }
      // a layer with a mask, or an adjustment: made on a sheet of its own first
      if (!scratch) scratch = Dec.makeCanvas(W, H);
      if (scratch.width !== W || scratch.height !== H) { scratch.width = W; scratch.height = H; }
      const t = scratch.getContext('2d');
      t.setTransform(1, 0, 0, 1, 0, 0); t.globalAlpha = 1; t.globalCompositeOperation = 'source-over'; t.filter = 'none';
      t.clearRect(0, 0, W, H);
      if (l.type === 'adjust') { t.filter = adjustFilter(l, k); t.drawImage(out, 0, 0); t.filter = 'none'; }
      else drawContent(t, l, k, srcOf(l));
      if (mask) { t.globalCompositeOperation = 'destination-in'; place(t, l, k); t.imageSmoothingQuality = 'high'; t.drawImage(mask, 0, 0, l.w, l.h); t.globalCompositeOperation = 'source-over'; }
      t.setTransform(1, 0, 0, 1, 0, 0);
      ctx.globalAlpha = alpha; ctx.globalCompositeOperation = l.type === 'adjust' ? 'source-over' : (l.blend || 'source-over');
      ctx.drawImage(scratch, 0, 0);
      ctx.globalAlpha = 1; ctx.globalCompositeOperation = 'source-over';
    }
    return out;
  }

  function create(app) {
    /* ---------------- state ---------------- */
    let doc = null, selId = null, shown = false, tool = 'move';
    const view = { zoom: 1, ox: 0, oy: 0, fit: true };
    const brush = { size: 200, soft: 60, hide: true };
    const sources = new Map();      // photo id → { canvas, sig, loading }
    const masks = new Map();        // mask id → canvas (this session's; loaded from the store when first needed)
    const maskLoading = new Set();
    const undo = [], redo = [];
    let last = '';                  // the composition as it was after the latest change (JSON)
    const sel = () => doc && doc.layers.find(l => l.id === selId) || null;
    const maskOf = (l) => l.mask && masks.get(l.mask.id) || null;

    /* ---------------- DOM ---------------- */
    const cv = h('canvas'), ov = h('canvas');
    const hint = h('div', { class: 'ly-empty' });
    const el = h('div', { class: 'layers-view hidden', tabindex: '0' }, cv, ov, hint);
    const left = h('div'), right = h('div'), topbar = h('div', { class: 'row', style: { flex: 1, gap: '8px', minWidth: 0 } }), bottombar = h('div', { class: 'row', style: { flex: 1, gap: '6px', minWidth: 0 } });
    let comp = null;                // the preview, put together at up to PREVIEW pixels

    /* ---------------- photos and masks ---------------- */
    const sigOf = (p) => p.historyIndex + ':' + ((p.history[p.historyIndex] || {}).t || 0) + ':' + (p.width || 0);
    function srcOf(l) {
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
              // a crop made in Develop since changes the photo's shape: the layer keeps its width
              for (const d of comps()) for (const x of d.layers) if (x.type === 'photo' && x.photo === p.id) x.h = Math.max(1, Math.round(x.w * s.canvas.height / s.canvas.width));
            }
          } catch (e) { console.warn('layers: photo', p.name, e); s.sig = sig; }
          s.loading = false;
          redraw();
        })();
      }
      return s.canvas;
    }
    function loadMask(l) {
      const id = l.mask && l.mask.id;
      if (!id || masks.has(id) || maskLoading.has(id) || !API.hasThumbStore) return;
      maskLoading.add(id);
      (async () => {
        try {
          const r = await fetch(API.thumbUrl(maskKey(id), 1));
          if (r.ok) {
            const bm = await createImageBitmap(await r.blob());
            const c = Dec.makeCanvas(bm.width, bm.height); c.getContext('2d').drawImage(bm, 0, 0);
            masks.set(id, c);
          }
        } catch (e) { console.warn('layers: mask', id, e); }
        maskLoading.delete(id);
        redraw();
      })();
    }
    async function storeMask(id) {
      const c = masks.get(id);
      if (!c || !API.saveThumb) return;
      try {
        const blob = c.convertToBlob ? await c.convertToBlob({ type: 'image/png' }) : await new Promise(r => c.toBlob(r, 'image/png'));
        await API.saveThumb(maskKey(id), new Uint8Array(await blob.arrayBuffer()));
      } catch (e) { console.warn('layers: could not store a mask', e); }
    }
    /** A mask for a layer to paint on: its own when it has one (copied, so that undo keeps the old), else all visible. */
    function newMask(l, from) {
      const f = Math.min(1, MASK_EDGE / Math.max(l.w, l.h)), w = Math.max(1, Math.round(l.w * f)), hgt = Math.max(1, Math.round(l.h * f));
      const c = Dec.makeCanvas(w, hgt), x = c.getContext('2d');
      if (from) x.drawImage(from, 0, 0, w, hgt); else { x.fillStyle = '#fff'; x.fillRect(0, 0, w, hgt); }
      const id = Cat.uid('k');
      masks.set(id, c);
      l.mask = { id };
      return c;
    }

    /* ---------------- changes, undo ---------------- */
    const snap = () => JSON.stringify({ w: doc.w, h: doc.h, bg: doc.bg, name: doc.name, layers: doc.layers });
    function commit() {
      if (!doc) return;
      const now = snap();
      if (now === last) return;
      undo.push(last); if (undo.length > 80) undo.shift();
      redo.length = 0; last = now;
      doc.edited = new Date().toISOString();
      Cat.scheduleSave();
      syncBars();
    }
    function restore(json) {
      const o = JSON.parse(json);
      Object.assign(doc, { w: o.w, h: o.h, bg: o.bg, name: o.name, layers: o.layers });
      if (!sel()) selId = doc.layers.length ? doc.layers[doc.layers.length - 1].id : null;
      last = json; Cat.scheduleSave();
      if (view.fit) fit();
      renderAll();
    }
    function doUndo() { if (!doc || !undo.length) return; redo.push(last); restore(undo.pop()); }
    function doRedo() { if (!doc || !redo.length) return; undo.push(last); restore(redo.pop()); }

    /* ---------------- compositions ---------------- */
    function open(d) {
      doc = d; undo.length = 0; redo.length = 0;
      selId = d && d.layers.length ? d.layers[d.layers.length - 1].id : null;
      last = d ? snap() : '';
      view.fit = true;
      if (d) Cat.setPref('layers.open', d.id);
      renderAll();
      if (shown) fit();
    }
    function addDoc(name, w, hgt, bg) {
      const d = { id: Cat.uid('c'), name: name || 'Composition', w: Math.round(w), h: Math.round(hgt), bg: bg || '#000000', layers: [], created: new Date().toISOString() };
      comps().push(d);
      Cat.scheduleSave();
      return d;
    }
    /** A new composition from photos: the first gives it its size and lies at the bottom, the others go on top in order. */
    function newFromPhotos(photos) {
      const list = photos.filter(p => p.kind !== 'video' && !p.missing);
      if (!list.length) { UI.toast('Select one or more photos in the filmstrip first', 'circle-info'); return null; }
      let [w, hgt] = photoSize(list[0]);
      const k = Math.min(1, MAX_EDGE / Math.max(w, hgt), Math.sqrt(MAX_PIXELS / (w * hgt)));
      w = Math.round(w * k); hgt = Math.round(hgt * k);
      const d = addDoc(list[0].name.replace(/\.[^.]+$/, '') + (list.length > 1 ? ` + ${list.length - 1}` : ''), w, hgt, '#000000');
      open(d);
      for (const p of list) addPhoto(p, true);
      last = snap(); undo.length = 0;
      renderAll();
      return d;
    }
    async function newBlank() {
      const sizes = [['1920x1080', '1920 × 1080 (HD)'], ['3840x2160', '3840 × 2160 (4K)'], ['3000x2000', '3000 × 2000 (3:2)'], ['4000x3000', '4000 × 3000 (4:3)'], ['2000x2000', '2000 × 2000 (square)'], ['1080x1920', '1080 × 1920 (upright)']];
      const s = h('select', null, sizes.map(([v, l]) => h('option', { value: v }, l)));
      const wi = h('input', { type: 'number', min: 16, max: MAX_EDGE, value: 3000, style: { width: '90px' } }), hi = h('input', { type: 'number', min: 16, max: MAX_EDGE, value: 2000, style: { width: '90px' } });
      [wi, hi].forEach(i => i.addEventListener('keydown', e => e.stopPropagation()));
      s.value = '3000x2000';
      s.addEventListener('change', () => { const [a, b] = s.value.split('x'); wi.value = a; hi.value = b; });
      const bg = h('select', null, h('option', { value: '#000000' }, 'Black'), h('option', { value: '#ffffff' }, 'White'), h('option', { value: 'transparent' }, 'Transparent'));
      const name = h('input', { type: 'text', value: 'Composition', style: { width: '100%' } });
      name.addEventListener('keydown', e => e.stopPropagation());
      const field = (label, c) => h('label', { class: 'field' }, h('span', null, label), c);
      UI.modal({
        title: 'New composition', icon: 'layer-group',
        body: h('div', { class: 'form-grid' }, field('Name', name), field('Size', s), field('Width × height (pixels)', h('div', { class: 'row' }, wi, h('span', { class: 'muted' }, '×'), hi)), field('Background', bg)),
        buttons: [{ label: 'Cancel' }, { label: 'Create', primary: true, onClick: () => {
          const w = Math.max(16, Math.min(MAX_EDGE, +wi.value || 3000)), hgt = Math.max(16, Math.min(MAX_EDGE, +hi.value || 2000));
          open(addDoc(name.value.trim() || 'Composition', w, hgt, bg.value));
        } }]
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
    function push(l, quiet) {
      const i = doc.layers.findIndex(x => x.id === selId);
      doc.layers.splice(i < 0 ? doc.layers.length : i + 1, 0, l);
      selId = l.id;
      if (!quiet) { commit(); renderAll(); }
      return l;
    }
    function addPhoto(p, quiet, at) {
      if (!doc) return null;
      const [pw, ph] = photoSize(p), l = base('photo', p.name.replace(/\.[^.]+$/, ''));
      l.photo = p.id; l.w = pw; l.h = ph;
      l.scale = Math.min(1, doc.w / pw, doc.h / ph);            // all of it in view; 100% is the photo's own pixels
      if (at) { l.x = at[0]; l.y = at[1]; }
      return push(l, quiet);
    }
    function addFill() { if (!doc) return; const l = base('fill', 'Colour'); l.color = '#3d6fd6'; l.opacity = 50; push(l); }
    function addText() {
      if (!doc) return;
      const l = base('text', 'Text');
      Object.assign(l, { text: 'Text', size: Math.round(Math.min(doc.w, doc.h) / 10), color: '#ffffff', bold: true, align: 'left' });
      [l.w, l.h] = textSize(l);
      push(l);
    }
    function addAdjust() { if (!doc) return; const l = base('adjust', 'Adjustment'); Object.assign(l, { brightness: 0, contrast: 0, saturation: 0, hue: 0, blur: 0 }); push(l); }
    function removeLayer(l) {
      const i = doc.layers.indexOf(l);
      if (i < 0) return;
      doc.layers.splice(i, 1);
      selId = (doc.layers[Math.min(i, doc.layers.length - 1)] || {}).id || null;
      commit(); renderAll();
    }
    function duplicate(l) {
      const c = JSON.parse(JSON.stringify(l));
      c.id = Cat.uid('l'); c.name = l.name + ' copy'; c.x += doc.w * 0.02; c.y += doc.h * 0.02;
      const m = maskOf(l);
      if (m) { newMask(c, m); storeMask(c.mask.id); }
      doc.layers.splice(doc.layers.indexOf(l) + 1, 0, c);
      selId = c.id; commit(); renderAll();
    }
    function move(l, by) {
      const i = doc.layers.indexOf(l), j = i + by;
      if (i < 0 || j < 0 || j >= doc.layers.length) return;
      doc.layers.splice(i, 1); doc.layers.splice(j, 0, l);
      commit(); renderAll();
    }
    /** Make a layer as large as the composition allows: 'fit' shows all of it, 'fill' covers the composition. */
    function sizeTo(l, how) {
      const a = (l.rot || 0) % 180 ? [l.h, l.w] : [l.w, l.h];
      l.scale = how === 'fill' ? Math.max(doc.w / a[0], doc.h / a[1]) : Math.min(doc.w / a[0], doc.h / a[1]);
      l.x = doc.w / 2; l.y = doc.h / 2;
      commit(); renderRight(); redraw();
    }

    /* ---------------- masks ---------------- */
    async function subjectMask(l) {
      const p = l.type === 'photo' && Cat.get(l.photo);
      if (!p || !PJ.AIMask || !PJ.AIMask.probability) return UI.toast('Select a photo layer first', 'circle-info');
      UI.activity('Finding the subject…', null);
      try {
        const res = await E.render(p, P.clone(p.settings), 'draft', {}, 0);
        if (!res) throw new Error('The photo could not be rendered');
        const prob = await PJ.AIMask.probability('subject', res);
        if (!prob.found) throw new Error('No clear subject was found in this photo');
        // the network's coarse answer, enlarged smoothly, then made firm: below a third is out, above two thirds is in
        const small = Dec.makeCanvas(prob.w, prob.h), sx = small.getContext('2d'), id = sx.createImageData(prob.w, prob.h);
        for (let i = 0; i < prob.data.length; i++) { id.data[i * 4] = id.data[i * 4 + 1] = id.data[i * 4 + 2] = 255; id.data[i * 4 + 3] = Math.round(prob.data[i] * 255); }
        sx.putImageData(id, 0, 0);
        const c = newMask(l), x = c.getContext('2d', { willReadFrequently: true });
        x.clearRect(0, 0, c.width, c.height); x.imageSmoothingQuality = 'high'; x.drawImage(small, 0, 0, c.width, c.height);
        const d = x.getImageData(0, 0, c.width, c.height), a = d.data;
        for (let i = 3; i < a.length; i += 4) { const t = Math.max(0, Math.min(1, (a[i] / 255 - 0.33) / 0.34)); a[i] = Math.round(t * t * (3 - 2 * t) * 255); }
        x.putImageData(d, 0, 0);
        await storeMask(l.mask.id);
        commit(); renderRight(); redraw();
      } catch (e) { UI.toast(String(e && e.message || e), 'triangle-exclamation'); }
      UI.activity('');
    }
    function invertMask(l) {
      const m = maskOf(l);
      if (!m) return;
      const c = newMask(l), x = c.getContext('2d');
      x.clearRect(0, 0, c.width, c.height); x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height);
      x.globalCompositeOperation = 'destination-out'; x.drawImage(m, 0, 0, c.width, c.height); x.globalCompositeOperation = 'source-over';
      storeMask(l.mask.id); commit(); redraw();
    }
    function dropMask(l) { delete l.mask; commit(); renderRight(); redraw(); }

    /* ---------------- view ---------------- */
    const vp = () => { const r = el.getBoundingClientRect(); return [Math.max(1, r.width), Math.max(1, r.height)]; };
    function fit() {
      if (!doc) return;
      const [vw, vh] = vp();
      view.zoom = Math.min((vw - 48) / doc.w, (vh - 48) / doc.h);
      view.ox = (vw - doc.w * view.zoom) / 2; view.oy = (vh - doc.h * view.zoom) / 2; view.fit = true;
      redraw();
    }
    function zoomTo(z, sx, sy) {
      const [vw, vh] = vp(); if (sx == null) { sx = vw / 2; sy = vh / 2; }
      const dx = (sx - view.ox) / view.zoom, dy = (sy - view.oy) / view.zoom;
      view.zoom = Math.max(0.02, Math.min(8, z)); view.fit = false;
      view.ox = sx - dx * view.zoom; view.oy = sy - dy * view.zoom;
      redraw();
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
      hint.classList.toggle('hidden', !!doc);
      if (!doc) { drawOverlay(); return; }
      for (const l of doc.layers) loadMask(l);
      const k = Math.min(1, PREVIEW / Math.max(doc.w, doc.h)), cw = Math.max(1, Math.round(doc.w * k)), ch = Math.max(1, Math.round(doc.h * k));
      if (!comp) comp = Dec.makeCanvas(cw, ch);
      if (comp.width !== cw || comp.height !== ch) { comp.width = cw; comp.height = ch; }
      compose(comp, doc, cw / doc.w, srcOf, maskOf);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const x = view.ox, y = view.oy, w = doc.w * view.zoom, hgt = doc.h * view.zoom;
      // the chequered ground shows where the picture is transparent
      ctx.save(); ctx.beginPath(); ctx.rect(x, y, w, hgt); ctx.clip();
      ctx.fillStyle = '#3a3b3e'; ctx.fillRect(x, y, w, hgt); ctx.fillStyle = '#4a4b4f';
      for (let j = 0; j * 12 < hgt; j++) for (let i = j % 2; i * 12 < w; i += 2) ctx.fillRect(x + i * 12, y + j * 12, 12, 12);
      ctx.restore();
      ctx.imageSmoothingQuality = 'high'; ctx.imageSmoothingEnabled = view.zoom * (doc.w / cw) < 3;
      ctx.drawImage(comp, x, y, w, hgt);
      // a photo that is still being developed shows as a grey box until it arrives: say so
      if ([...sources.values()].some(s => s.loading)) {
        ctx.font = '11px system-ui, sans-serif'; ctx.textBaseline = 'bottom'; ctx.textAlign = 'left';
        const t = 'Developing photos…', tw = ctx.measureText(t).width;
        ctx.fillStyle = 'rgba(0,0,0,.6)'; ctx.fillRect(10, vh - 30, tw + 14, 20); ctx.fillStyle = '#ccc'; ctx.fillText(t, 17, vh - 14);
      }
      drawOverlay();
    }
    let hover = null;
    function handles(l) {
      const c = corners(l).map(p => toScreen(p[0], p[1]));
      const top = [(c[0][0] + c[1][0]) / 2, (c[0][1] + c[1][1]) / 2], a = (l.rot || 0) * Math.PI / 180;
      return { c, knob: [top[0] + Math.sin(a) * 26, top[1] - Math.cos(a) * 26], top };
    }
    function drawOverlay() {
      const dpr = window.devicePixelRatio || 1, ctx = ov.getContext('2d');
      ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, ov.width, ov.height); ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const l = sel();
      if (!doc || !l) return;
      if (tool === 'move' && !whole(l)) {
        const hd = handles(l);
        ctx.strokeStyle = '#4f8ff7'; ctx.lineWidth = 1.5;
        ctx.beginPath(); hd.c.forEach((p, i) => i ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1])); ctx.closePath(); ctx.stroke();
        ctx.beginPath(); ctx.moveTo(hd.top[0], hd.top[1]); ctx.lineTo(hd.knob[0], hd.knob[1]); ctx.stroke();
        ctx.fillStyle = '#fff';
        for (const p of hd.c) { ctx.fillRect(p[0] - 4.5, p[1] - 4.5, 9, 9); ctx.strokeRect(p[0] - 4.5, p[1] - 4.5, 9, 9); }
        ctx.beginPath(); ctx.arc(hd.knob[0], hd.knob[1], 5.5, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      }
      if (tool === 'brush' && hover) {
        const r = brush.size * view.zoom / 2;
        ctx.strokeStyle = 'rgba(255,255,255,.9)'; ctx.lineWidth = 1.2; ctx.beginPath(); ctx.arc(hover[0], hover[1], r, 0, Math.PI * 2); ctx.stroke();
        ctx.strokeStyle = 'rgba(0,0,0,.6)'; ctx.beginPath(); ctx.arc(hover[0], hover[1], r + 1.2, 0, Math.PI * 2); ctx.stroke();
        ctx.fillStyle = brush.hide ? '#ff8080' : '#fff'; ctx.font = '600 12px sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillText(brush.hide ? '−' : '+', hover[0], hover[1]);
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
    function dab(l, c, x, y) {
      const [u, v] = toLayer(l, x, y), f = c.width / l.w, r = Math.max(0.5, brush.size / 2 / (l.scale || 1) * f), cx = u * f, cy = v * f;
      const g = c.getContext('2d'), grad = g.createRadialGradient(cx, cy, r * Math.max(0, 1 - brush.soft / 100) * 0.98, cx, cy, r);
      grad.addColorStop(0, 'rgba(255,255,255,1)'); grad.addColorStop(1, 'rgba(255,255,255,0)');
      g.globalCompositeOperation = brush.hide ? 'destination-out' : 'source-over';
      g.fillStyle = grad; g.beginPath(); g.arc(cx, cy, r, 0, Math.PI * 2); g.fill();
      g.globalCompositeOperation = 'source-over';
    }
    let drag = null, spaceDown = false;
    const local = (e) => { const r = el.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
    el.addEventListener('pointerdown', (e) => {
      if (!doc) return;
      el.focus();
      const [sx, sy] = local(e), [x, y] = toDoc(sx, sy);
      try { el.setPointerCapture(e.pointerId); } catch (_) { }
      if (e.button === 1 || spaceDown || (e.button === 0 && e.altKey && tool !== 'brush')) { drag = { kind: 'pan', sx, sy, ox: view.ox, oy: view.oy }; return; }
      if (e.button !== 0) return;
      let l = sel();
      if (tool === 'brush') {
        if (!l) return UI.toast('Select a layer to paint its mask', 'circle-info');
        const c = newMask(l, maskOf(l));
        drag = { kind: 'paint', l, c, last: [x, y] };
        dab(l, c, x, y); redraw();
        return;
      }
      if (l && !whole(l)) {
        const hd = handles(l), near = (p) => Math.hypot(p[0] - sx, p[1] - sy) < 10;
        if (near(hd.knob)) { drag = { kind: 'rotate', l, a0: Math.atan2(y - l.y, x - l.x), rot: l.rot || 0 }; return; }
        if (hd.c.some(near)) { drag = { kind: 'scale', l, d0: Math.hypot(x - l.x, y - l.y) || 1, s0: l.scale }; return; }
      }
      const hit = pick(x, y);
      if (hit && hit !== l) { selId = hit.id; l = hit; renderRight(); }
      if (hit) drag = { kind: 'move', l, x, y, lx: l.x, ly: l.y };
      else if (!hit && l && !whole(l)) { selId = null; renderRight(); }
      redraw();
    });
    el.addEventListener('pointermove', (e) => {
      const [sx, sy] = local(e), [x, y] = toDoc(sx, sy);
      if (tool === 'brush') { hover = [sx, sy]; if (!drag) drawOverlay(); }
      if (!drag) return;
      const l = drag.l;
      if (drag.kind === 'pan') { view.ox = drag.ox + sx - drag.sx; view.oy = drag.oy + sy - drag.sy; view.fit = false; }
      else if (drag.kind === 'move') { l.x = drag.lx + x - drag.x; l.y = drag.ly + y - drag.y; if (e.shiftKey) { if (Math.abs(x - drag.x) > Math.abs(y - drag.y)) l.y = drag.ly; else l.x = drag.lx; } }
      else if (drag.kind === 'scale') l.scale = Math.max(0.01, drag.s0 * Math.hypot(x - l.x, y - l.y) / drag.d0);
      else if (drag.kind === 'rotate') { let r = drag.rot + (Math.atan2(y - l.y, x - l.x) - drag.a0) * 180 / Math.PI; if (e.shiftKey) r = Math.round(r / 15) * 15; l.rot = ((r % 360) + 540) % 360 - 180; }
      else if (drag.kind === 'paint') {
        const step = Math.max(1, brush.size * 0.15), dx = x - drag.last[0], dy = y - drag.last[1], n = Math.floor(Math.hypot(dx, dy) / step);
        for (let i = 1; i <= n; i++) dab(l, drag.c, drag.last[0] + dx * i / n, drag.last[1] + dy * i / n);
        if (n) drag.last = [x, y];
      }
      redraw();
    });
    const end = () => {
      if (!drag) return;
      const d = drag; drag = null;
      if (d.kind === 'paint') { storeMask(d.l.mask.id); commit(); renderRight(); }
      else if (d.kind !== 'pan') { commit(); renderRight(); }
      redraw();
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
    el.addEventListener('dblclick', (e) => { if (!doc) return; const [sx, sy] = local(e), l = pick(...toDoc(sx, sy)); if (l && l.type === 'photo' && tool === 'move') app.openDevelop(l.photo); });
    // photos dragged from the filmstrip become layers where they are dropped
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
      commit(); renderAll();
    });
    new ResizeObserver(() => { if (shown) { if (view.fit) fit(); else redraw(); } }).observe(el);

    /** Keys while the Layers tab is open. Returns true when the key was used. */
    function onKey(e) {
      const k = e.key, kl = k.toLowerCase(), mod = e.ctrlKey || e.metaKey, l = sel();
      if (k === ' ') { spaceDown = true; return true; }
      if (mod && kl === 'z') { e.shiftKey ? doRedo() : doUndo(); return true; }
      if (mod && kl === 'y') { doRedo(); return true; }
      if (mod && kl === 'j' && l) { duplicate(l); return true; }
      if (mod && kl === 'e' && e.shiftKey) { exportDialog(); return true; }
      if (mod) return false;
      if (kl === 'v') { setTool('move'); return true; }
      if (kl === 'b') { setTool('brush'); return true; }
      if (kl === 'x' && tool === 'brush') { brush.hide = !brush.hide; renderRight(); drawOverlay(); return true; }
      if (k === '[' || k === ']') { brush.size = Math.max(4, Math.min(4000, Math.round(brush.size * (k === ']' ? 1.25 : 0.8)))); renderRight(); drawOverlay(); return true; }
      if ((k === 'Delete' || k === 'Backspace') && l) { removeLayer(l); return true; }
      if (k.startsWith('Arrow') && l && !whole(l)) {
        const s = e.shiftKey ? 10 : 1;
        if (k === 'ArrowLeft') l.x -= s; if (k === 'ArrowRight') l.x += s; if (k === 'ArrowUp') l.y -= s; if (k === 'ArrowDown') l.y += s;
        commit(); redraw(); return true;
      }
      if (k === '0') { fit(); return true; }
      if (k === '1') { zoomTo(1); return true; }
      if (k === 'Escape') { if (tool !== 'move') setTool('move'); else { selId = null; renderRight(); redraw(); } return true; }
      return false;
    }
    window.addEventListener('keyup', (e) => { if (e.key === ' ') spaceDown = false; });
    function setTool(t) { tool = t; el.classList.toggle('cur-brush', t === 'brush'); renderRight(); syncBars(); redraw(); }

    /* ---------------- panels ---------------- */
    function renderLeft() {
      const list = comps();
      left.replaceChildren(
        h('div', { class: 'panel' }, h('div', { class: 'ph' }, icon('layer-group'), h('span', null, 'Compositions')),
          h('div', { class: 'pb' },
            h('div', { class: 'btnrow', style: { marginBottom: '8px' } },
              h('button', { class: 'btn sm primary', title: 'A new composition from the photos selected in the filmstrip: the first gives it its size', onclick: () => newFromPhotos(app.selectedPhotos()) }, icon('images'), 'From selection'),
              h('button', { class: 'btn sm', onclick: () => newBlank() }, icon('plus'), 'Blank…')),
            list.length ? h('div', { class: 'mask-list' }, list.slice().reverse().map(d => {
              const item = h('div', { class: 'mask-item' + (d === doc ? ' on' : ''), title: 'Double-click to rename' },
                h('span', { class: 'mi-ic' }, icon('layer-group')),
                h('span', { class: 'mi-n' }, d.name, h('span', { class: 'muted small' }, `  ${d.w} × ${d.h} · ${d.layers.length} layer${d.layers.length === 1 ? '' : 's'}`)),
                h('button', { title: 'Delete this composition', onclick: (e) => { e.stopPropagation(); removeDoc(d); } }, icon('trash-can')));
              item.addEventListener('click', () => { if (d !== doc) open(d); });
              item.addEventListener('dblclick', async () => { const n = await UI.prompt('Rename composition', d.name); if (n) { d.name = n; if (d === doc) commit(); else Cat.scheduleSave(); renderAll(); } });
              return item;
            })) : h('div', { class: 'muted', style: { lineHeight: 1.5 } }, 'No compositions yet. Select photos in the filmstrip below and press From selection, or drag photos onto the middle.'))),
        h('div', { class: 'panel' }, h('div', { class: 'ph' }, icon('circle-info'), h('span', null, 'How it works')),
          h('div', { class: 'pb muted', style: { lineHeight: 1.55, fontSize: '11.5px' } },
            h('div', null, 'Drag photos from the filmstrip onto the picture to add them as layers.'),
            h('div', null, 'Drag a layer to move it, a corner to resize it, the knob above it to turn it (Shift: steps of 15°).'),
            h('div', null, 'B paints a layer’s mask: what is hidden shows the layers below. X switches between hiding and revealing.'),
            h('div', null, 'A photo layer keeps following its edits in Develop — double-click it to go there.'),
            h('div', null, 'Wheel zooms, Space-drag moves the view, 0 fits it.'))));
    }
    function renderRight() {
      if (!doc) { right.replaceChildren(h('div', { class: 'toolpane muted' }, 'Open or create a composition on the left.')); return; }
      const l = sel();
      const rows = doc.layers.slice().reverse().map(x => {
        const p = x.type === 'photo' && Cat.get(x.photo);
        const thumb = p && (p.thumbV || !API.hasThumbStore) ? h('img', { src: API.thumbUrl(p.id, p.thumbV), draggable: 'false' }) : x.type === 'fill' ? h('span', { class: 'ly-sw', style: { background: x.color } }) : h('span', { class: 'ly-ic' }, icon(ICONS[x.type]));
        const item = h('div', { class: 'ly-item' + (x === l ? ' on' : '') + (x.visible === false ? ' off' : ''), title: 'Double-click to rename' },
          h('button', { title: x.visible === false ? 'Show' : 'Hide', onclick: (e) => { e.stopPropagation(); x.visible = x.visible === false; commit(); renderRight(); redraw(); } }, icon(x.visible === false ? 'eye-slash' : 'eye')),
          thumb,
          h('span', { class: 'mi-n' }, x.name, x.type === 'photo' && !p ? h('span', { class: 'muted small' }, '  (photo no longer in the catalog)') : null),
          x.mask ? h('span', { class: 'ly-mask', title: 'Has a mask' }, icon('circle-half-stroke')) : null,
          x.blend && x.blend !== 'source-over' ? h('span', { class: 'muted small' }, (BLENDS.find(b => b[0] === x.blend) || [])[1] || '') : null,
          (x.opacity == null ? 100 : x.opacity) < 100 ? h('span', { class: 'muted small mono' }, `${x.opacity}%`) : null);
        item.addEventListener('click', () => { selId = x.id; renderRight(); redraw(); });
        item.addEventListener('dblclick', async () => { const n = await UI.prompt('Rename layer', x.name); if (n) { x.name = n; commit(); renderRight(); } });
        return item;
      });
      const addRow = h('div', { class: 'add-row', style: { gridTemplateColumns: 'repeat(4, 1fr)' } },
        h('button', { class: 'btn sm', title: 'Add the photos selected in the filmstrip as layers (or drag them onto the picture)', onclick: () => { const ps = app.selectedPhotos().filter(p => p.kind !== 'video'); if (!ps.length) return UI.toast('Select photos in the filmstrip first', 'circle-info'); ps.forEach(p => addPhoto(p, true)); commit(); renderAll(); } }, icon('image'), 'Photo'),
        h('button', { class: 'btn sm', title: 'A layer of one colour', onclick: addFill }, icon('fill-drip'), 'Colour'),
        h('button', { class: 'btn sm', onclick: addText }, icon('font'), 'Text'),
        h('button', { class: 'btn sm', title: 'Brightness, contrast, saturation, hue and blur for everything below', onclick: addAdjust }, icon('sliders'), 'Adjust'));
      const act = l ? h('div', { class: 'btnrow', style: { margin: '6px 0 2px' } },
        h('button', { class: 'btn sm icon', title: 'Move up', onclick: () => move(l, 1) }, icon('arrow-up')),
        h('button', { class: 'btn sm icon', title: 'Move down', onclick: () => move(l, -1) }, icon('arrow-down')),
        h('button', { class: 'btn sm icon', title: UI.keys('Duplicate (Ctrl+J)'), onclick: () => duplicate(l) }, icon('clone')),
        h('span', { class: 'spacer' }),
        h('button', { class: 'btn sm icon danger', title: 'Delete the layer (Del)', onclick: () => removeLayer(l) }, icon('trash-can'))) : null;
      const pane = h('div', { class: 'toolpane' }, h('h4', null, icon('layer-group'), 'Layers'), addRow, h('div', { class: 'ly-list' }, rows.length ? rows : h('div', { class: 'muted' }, 'No layers yet.')), act);
      right.replaceChildren(pane);
      if (!l) return;

      const sl = (label, key, min, max, def, extra) => UI.slider(Object.assign({ label, min, max, def, value: l[key] == null ? def : l[key], signed: min < 0, onInput: (v, phase) => { l[key] = v; if (extra) extra(); redraw(); if (phase === 'commit') { commit(); if (key === 'opacity') renderRight(); } } }, null)).el;
      const blend = h('select', { style: { flex: 1 } }, BLENDS.map(([v, n]) => h('option', { value: v }, n)));
      blend.value = l.blend || 'source-over';
      blend.addEventListener('change', () => { l.blend = blend.value; commit(); renderRight(); redraw(); });
      const props = h('div', { class: 'toolpane' }, h('h4', null, icon(ICONS[l.type]), l.name));
      props.append(sl('Opacity', 'opacity', 0, 100, 100));
      if (l.type !== 'adjust') props.append(h('div', { class: 'row', style: { margin: '4px 0 8px', gap: '8px' } }, h('label', { class: 'lbl' }, 'Blend'), blend));
      if (l.type === 'fill') {
        const col = h('input', { type: 'color', value: l.color || '#808080', style: { width: '44px', height: '24px', padding: 0, border: 0, background: 'none' } });
        col.addEventListener('input', () => { l.color = col.value; redraw(); }); col.addEventListener('change', () => { commit(); renderRight(); });
        props.append(h('div', { class: 'row', style: { gap: '8px', marginBottom: '6px' } }, h('label', { class: 'lbl' }, 'Colour'), col));
      }
      if (l.type === 'text') {
        const ta = h('textarea', { rows: 2, style: { width: '100%', resize: 'vertical' } }); ta.value = l.text || '';
        const fix = () => { [l.w, l.h] = textSize(l); };
        ta.addEventListener('keydown', e => e.stopPropagation());
        ta.addEventListener('input', () => { l.text = ta.value; fix(); redraw(); }); ta.addEventListener('change', () => { l.name = (ta.value.split('\n')[0] || 'Text').slice(0, 24); commit(); renderRight(); });
        const col = h('input', { type: 'color', value: l.color || '#ffffff', style: { width: '44px', height: '24px', padding: 0, border: 0, background: 'none' } });
        col.addEventListener('input', () => { l.color = col.value; redraw(); }); col.addEventListener('change', () => commit());
        const align = UI.seg([{ icon: 'align-left', value: 'left' }, { icon: 'align-center', value: 'center' }, { icon: 'align-right', value: 'right' }], l.align || 'left', (v) => { l.align = v; commit(); redraw(); });
        props.append(ta, sl('Size', 'size', 8, Math.max(400, Math.round(Math.max(doc.w, doc.h) / 2)), 100, fix),
          h('div', { class: 'row', style: { gap: '10px', margin: '4px 0 6px' } }, h('label', { class: 'lbl' }, 'Colour'), col, UI.checkbox('Bold', !!l.bold, (v) => { l.bold = v; fix(); commit(); redraw(); }).el, align.el));
      }
      if (l.type === 'adjust') {
        props.append(sl('Brightness', 'brightness', -100, 100, 0), sl('Contrast', 'contrast', -100, 100, 0), sl('Saturation', 'saturation', -100, 100, 0), sl('Hue', 'hue', -180, 180, 0), sl('Blur', 'blur', 0, Math.max(40, Math.round(Math.max(doc.w, doc.h) / 40)), 0),
          h('div', { class: 'muted small', style: { marginTop: '4px', lineHeight: 1.45 } }, 'Acts on everything below this layer; its mask says where.'));
      }
      if (!whole(l)) {
        const pct = UI.slider({ label: 'Size %', min: 1, max: 400, def: 100, value: Math.round(l.scale * 100), signed: false, onInput: (v, phase) => { l.scale = v / 100; redraw(); if (phase === 'commit') commit(); } });
        const rot = UI.slider({ label: 'Turn °', min: -180, max: 180, def: 0, value: Math.round(l.rot || 0), onInput: (v, phase) => { l.rot = v; redraw(); if (phase === 'commit') commit(); } });
        props.append(h('div', { class: 'sub' }, 'Place'), pct.el, rot.el,
          h('div', { class: 'btnrow', style: { margin: '4px 0' } },
            h('button', { class: 'btn sm', title: 'As large as fits inside the composition', onclick: () => sizeTo(l, 'fit') }, 'Fit'),
            h('button', { class: 'btn sm', title: 'Large enough to cover the composition', onclick: () => sizeTo(l, 'fill') }, 'Fill'),
            h('button', { class: 'btn sm icon', title: 'Mirror left to right', onclick: () => { l.flipH = !l.flipH; commit(); redraw(); } }, icon('left-right')),
            h('button', { class: 'btn sm icon', title: 'Mirror top to bottom', onclick: () => { l.flipV = !l.flipV; commit(); redraw(); } }, icon('up-down')),
            l.type === 'photo' ? h('button', { class: 'btn sm', title: 'Edit this photo in Develop; the layer follows', onclick: () => app.openDevelop(l.photo) }, icon('sliders'), 'Develop') : null));
      }
      // the mask
      const paint = UI.seg([{ label: 'Hide', value: true, title: 'Paint away parts of the layer' }, { label: 'Reveal', value: false, title: 'Paint parts back' }], brush.hide, (v) => { brush.hide = v; setTool('brush'); });
      props.append(h('div', { class: 'sub' }, 'Mask'),
        h('div', { class: 'row', style: { gap: '8px', marginBottom: '6px' } },
          h('button', { class: 'btn sm' + (tool === 'brush' ? ' active' : ''), title: 'Paint the mask (B)', onclick: () => setTool(tool === 'brush' ? 'move' : 'brush') }, icon('paintbrush'), 'Brush'), paint.el),
        UI.slider({ label: 'Brush', min: 4, max: Math.max(400, Math.round(Math.max(doc.w, doc.h) / 2)), def: 200, value: brush.size, signed: false, onInput: (v) => { brush.size = v; } }).el,
        UI.slider({ label: 'Softness', min: 0, max: 100, def: 60, value: brush.soft, signed: false, onInput: (v) => { brush.soft = v; } }).el,
        h('div', { class: 'btnrow', style: { marginTop: '6px' } },
          l.type === 'photo' && PJ.AIMask && PJ.AIMask.probability ? h('button', { class: 'btn sm ai-add', title: 'Keep only the photo’s subject: the rest is hidden, and can be painted back', onclick: () => subjectMask(l) }, icon('user-large'), 'Cut out subject') : null,
          l.mask ? h('button', { class: 'btn sm', onclick: () => invertMask(l) }, 'Invert') : null,
          l.mask ? h('button', { class: 'btn sm', onclick: () => dropMask(l) }, 'Remove') : null));
      right.append(props);
    }
    const nameEl = h('span', { style: { fontWeight: 600 } }), subEl = h('span', { class: 'muted' });
    topbar.append(nameEl, subEl);
    const toolSeg = UI.seg([{ icon: 'arrow-pointer', value: 'move', title: 'Move, resize and turn layers (V)' }, { icon: 'paintbrush', value: 'brush', title: 'Paint the selected layer’s mask (B)' }], 'move', (v) => setTool(v));
    const undoB = h('button', { class: 'btn sm icon', title: UI.keys('Undo (Ctrl+Z)'), onclick: doUndo }, icon('rotate-left'));
    const redoB = h('button', { class: 'btn sm icon', title: UI.keys('Redo (Ctrl+Shift+Z)'), onclick: doRedo }, icon('rotate-right'));
    const exportB = h('button', { class: 'btn sm primary', title: UI.keys('Save the picture as a file (Ctrl+Shift+E)'), onclick: () => exportDialog() }, icon('file-export'), 'Export…');
    bottombar.append(h('label', { class: 'lbl' }, 'Tool'), toolSeg.el, h('span', { class: 'sep' }), undoB, redoB, h('span', { class: 'sep' }),
      h('label', { class: 'lbl' }, 'Zoom'), h('button', { class: 'btn sm', onclick: fit }, 'Fit'), h('button', { class: 'btn sm', onclick: () => zoomTo(1) }, '1:1'),
      h('span', { class: 'spacer' }), exportB);
    function syncBars() {
      nameEl.textContent = doc ? doc.name : 'Layers';
      subEl.textContent = doc ? `${doc.w} × ${doc.h} · ${doc.layers.length} layer${doc.layers.length === 1 ? '' : 's'}` : '';
      toolSeg.set(tool); undoB.disabled = !undo.length; redoB.disabled = !redo.length; exportB.disabled = !doc;
    }
    function renderAll() { renderLeft(); renderRight(); syncBars(); redraw(); }
    hint.append(icon('layer-group'), h('b', null, 'Put pictures together from layers'),
      h('div', null, 'Select photos in the filmstrip below and press From selection on the left, or drag photos here. The first photo sets the size; the others lie on top, each with its own opacity, blend mode, place and mask.'));

    /* ---------------- export ---------------- */
    /**
     * The composition at full size, from the photos' full-size renders. Returns a canvas, or null when cancelled.
     * A composition holds whole photos; one photo is rendered at a time and kept until the picture is put together.
     */
    async function renderFull(d, onProgress, signal) {
      d = d || doc;
      const W = d.w, H = d.h;
      if (W > MAX_EDGE || H > MAX_EDGE) throw new Error('The composition is larger than 16,384 pixels on a side');
      const full = new Map(), ids = [...new Set(d.layers.filter(l => l.type === 'photo' && l.visible !== false).map(l => l.photo))];
      for (let i = 0; i < ids.length; i++) {
        if (signal && signal.cancelled) return null;
        const p = Cat.get(ids[i]);
        onProgress && onProgress(0.8 * i / Math.max(1, ids.length), p ? `developing ${Cat.displayName(p)}` : '');
        if (!p || p.missing) continue;
        try { const res = await E.renderFull(p, P.clone(p.settings), null, {}); if (res) full.set(p.id, E.toCanvas(Object.assign({}, res, { space: 'srgb' }))); }
        catch (e) { console.warn('layers: full render', p.name, e); }
        E.dropFull();
      }
      // masks that were never needed on screen (the tab not opened on this composition) are read first
      for (const l of d.layers) if (l.mask && !masks.has(l.mask.id)) {
        try { const r = await fetch(API.thumbUrl(maskKey(l.mask.id), 1)); if (r.ok) { const bm = await createImageBitmap(await r.blob()); const c = Dec.makeCanvas(bm.width, bm.height); c.getContext('2d').drawImage(bm, 0, 0); masks.set(l.mask.id, c); } } catch (_) { }
      }
      onProgress && onProgress(0.85, 'putting the layers together');
      const out = Dec.makeCanvas(W, H);
      compose(out, d, 1, (l) => l.type === 'photo' ? full.get(l.photo) || null : null, maskOf);
      if (scratch) { scratch.width = scratch.height = 1; }      // the full-size sheet is not kept
      return out;
    }
    async function encode(canvas, fmt, quality) {
      if (fmt === 'tiff') return PJ.Exporter.encodeTiffRich(canvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, canvas.width, canvas.height), PJ.ICC ? PJ.ICC.profile('srgb') : null);
      const type = fmt === 'png' ? 'image/png' : 'image/jpeg';
      const blob = canvas.convertToBlob ? await canvas.convertToBlob({ type, quality: quality / 100 }) : await new Promise(r => canvas.toBlob(r, type, quality / 100));
      let bytes = new Uint8Array(await blob.arrayBuffer());
      if (fmt === 'jpeg' && PJ.ICC) bytes = PJ.ICC.jpeg(bytes, PJ.ICC.profile('srgb'));
      return bytes;
    }
    /** Write the composition to a file. o: { folder, name, format: 'jpeg' | 'png' | 'tiff', quality, add (to the catalog) }. Returns { path, width, height, photo }. */
    async function exportTo(o, onProgress, signal) {
      const d = o.doc || doc;
      let canvas = await renderFull(d, onProgress, signal);
      if (!canvas) return null;
      if (o.format === 'jpeg' && (!d.bg || d.bg === 'transparent')) {           // a JPEG cannot be transparent: on white
        const c = Dec.makeCanvas(canvas.width, canvas.height), x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height); x.drawImage(canvas, 0, 0); canvas = c;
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
      UI.modal({
        title: `Export “${doc.name}”`, icon: 'file-export', wide: true,
        body: h('div', null, h('div', { class: 'form-grid' }, field('File name', name), h('div', { class: 'field' }, h('span', null, 'Folder'), h('div', { class: 'row' }, folderLabel, choose)), field('Format', fmt), qf),
          h('div', { class: 'row', style: { gap: '18px', marginTop: '8px' } }, UI.checkbox('Add the picture to the catalog', o.add, (v) => { o.add = v; }).el, UI.checkbox('Show it in the file manager', o.reveal, (v) => { o.reveal = v; }).el),
          h('div', { class: 'muted', style: { marginTop: '10px' } }, `${doc.w} × ${doc.h} pixels, made from the photos at full size with their Develop settings.`)),
        buttons: [{ label: 'Cancel' }, { label: 'Export', primary: true, icon: 'file-export', onClick: () => { Cat.setPref('layers.export', { format: o.format, quality: o.quality, add: o.add, reveal: o.reveal, folder: o.folder }); runExport(o); } }]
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
      if (!doc && comps().length) { const id = Cat.pref('layers.open', ''); doc = null; open(comps().find(d => d.id === id) || comps()[comps().length - 1]); }
      renderAll();
      if (view.fit) setTimeout(fit, 0);
    }
    /** Mask files the compositions still use (for the catalog clean-up), this session's undo steps included. */
    function storeKeys() {
      const keep = new Set();
      for (const d of comps()) for (const l of d.layers) if (l.mask) keep.add(maskKey(l.mask.id));
      for (const j of undo.concat(redo)) { const m = j.match(/"mask":\{"id":"([^"]+)"/g) || []; for (const s of m) keep.add(maskKey(s.slice(14))); }
      return [...keep];
    }

    return {
      el, left, right, topbar, bottombar, show, onKey, storeKeys, newFromPhotos, exportTo, renderFull, open,
      get doc() { return doc; }, get tool() { return tool; }, setTool, addPhoto, addFill, addText, addAdjust, select: (id) => { selId = id; renderRight(); redraw(); }, sel,
      undo: doUndo, redo: doRedo, commit, redraw, subjectMask, invertMask, maskOf, view, comps
    };
  }

  global.PJ.Layers = { create, compose, BLENDS, toLayer, corners, textSize };
})(window);
