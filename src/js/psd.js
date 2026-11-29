/* =====================================================================
 * photos.jpeg — Photoshop files (.psd): reading and writing layers.
 *
 * Written and read: 8-bit RGB with layers — each layer's pixels, name,
 * place, opacity, blend mode, visibility, clipping, mask, folders
 * (groups), and the adjustment layers both sides know: curves, levels,
 * hue/saturation, brightness/contrast, invert. Also read: 16-bit files
 * (taken down to 8 bits), greyscale, and zip-compressed layers.
 * Not kept either way: layer styles, text as text, smart objects (their
 * pixels are), other adjustment and fill layers, vector shapes.
 *
 * Both sides speak of layers as plain records, bottom to top:
 *   { kind: 'layer' | 'group' | 'end' | 'adjust', name, x, y, w, h, rgba,
 *     mask: { x, y, w, h, data, def }, opacity (0…1), blend, visible, clip,
 *     open, adjust: { kind, … } }
 * A folder is an 'end' record (below what it holds) … and a 'group' record
 * above it, as in the file itself.
 * ===================================================================== */
(function (global) {
  'use strict';
  const BLEND = { 'source-over': 'norm', multiply: 'mul ', screen: 'scrn', overlay: 'over', 'soft-light': 'sLit', 'hard-light': 'hLit', darken: 'dark', lighten: 'lite', 'color-dodge': 'div ', 'color-burn': 'idiv',
    difference: 'diff', exclusion: 'smud', hue: 'hue ', saturation: 'sat ', color: 'colr', luminosity: 'lum ', 'linear-dodge': 'lddg', 'linear-burn': 'lbrn', 'vivid-light': 'vLit', 'linear-light': 'lLit',
    'pin-light': 'pLit', 'hard-mix': 'hMix', subtract: 'fsub', divide: 'fdiv', 'darker-color': 'dkCl', 'lighter-color': 'lgCl', pass: 'pass' };
  const UNBLEND = Object.fromEntries(Object.entries(BLEND).map(([k, v]) => [v, k]));
  const HS_RANGES = [['red', [315, 345, 15, 45]], ['yellow', [15, 45, 75, 105]], ['green', [75, 105, 135, 165]], ['cyan', [135, 165, 195, 225]], ['blue', [195, 225, 255, 285]], ['magenta', [255, 285, 315, 345]]];

  /* ---------------- bytes ---------------- */
  class Out {
    constructor() { this.parts = []; this.len = 0; }
    bytes(a) { this.parts.push(a); this.len += a.length; return this; }
    u8(...v) { return this.bytes(Uint8Array.from(v)); }
    u16(v) { return this.u8(v >> 8 & 255, v & 255); }
    i16(v) { return this.u16(v < 0 ? v + 65536 : v); }
    u32(v) { return this.u8(v >>> 24 & 255, v >>> 16 & 255, v >>> 8 & 255, v & 255); }
    i32(v) { return this.u32(v < 0 ? v + 4294967296 : v); }
    str(s) { const a = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) a[i] = s.charCodeAt(i) & 255; return this.bytes(a); }
    out(o) { for (const p of o.parts) this.parts.push(p); this.len += o.len; return this; }
    pad(n) { const r = this.len % n; if (r) this.bytes(new Uint8Array(n - r)); return this; }
    done() { const a = new Uint8Array(this.len); let o = 0; for (const p of this.parts) { a.set(p, o); o += p.length; } return a; }
  }
  class In {
    constructor(a, o) { this.a = a; this.o = o || 0; this.v = new DataView(a.buffer, a.byteOffset, a.byteLength); }
    u8() { return this.a[this.o++]; }
    u16() { const v = this.v.getUint16(this.o); this.o += 2; return v; }
    i16() { const v = this.v.getInt16(this.o); this.o += 2; return v; }
    u32() { const v = this.v.getUint32(this.o); this.o += 4; return v; }
    i32() { const v = this.v.getInt32(this.o); this.o += 4; return v; }
    str(n) { let s = ''; for (let i = 0; i < n; i++) s += String.fromCharCode(this.a[this.o + i]); this.o += n; return s; }
    take(n) { const s = this.a.subarray(this.o, this.o + n); this.o += n; return s; }
    /** Step over a part that says its own length first. */
    skip() { const n = this.u32(); this.o += n; }
  }

  /** One row of bytes (every stride-th from off) packed the PackBits way into out at o; returns the new o. */
  function packRow(src, off, n, stride, out, o) {
    let i = 0;
    while (i < n) {
      const v = src[off + i * stride];
      let j = i + 1;
      while (j < n && j - i < 128 && src[off + j * stride] === v) j++;
      if (j - i >= 2) { out[o++] = 257 - (j - i); out[o++] = v; i = j; continue; }
      const s = i; j = i + 1;
      while (j < n && j - s < 128 && !(j + 1 < n && src[off + j * stride] === src[off + (j + 1) * stride])) j++;
      out[o++] = j - s - 1;
      for (let k = s; k < j; k++) out[o++] = src[off + k * stride];
      i = j;
    }
    return o;
  }
  /** A channel of w × h bytes (every stride-th of src from off) as a file's channel: compression word, row lengths, packed rows. */
  function packChannel(src, off, stride, w, h) {
    if (!w || !h) return Uint8Array.from([0, 0]);
    const buf = new Uint8Array(2 + 2 * h + h * (w + Math.ceil(w / 128) + 1));
    buf[1] = 1;
    let o = 2 + 2 * h;
    for (let y = 0; y < h; y++) { const s = o; o = packRow(src, off + y * w * stride, w, stride, buf, o); const n = o - s; buf[2 + y * 2] = n >> 8; buf[3 + y * 2] = n & 255; }
    return buf.subarray(0, o);
  }
  function unpackRow(src, o, len, out, at, n) {
    const end = o + len;
    let k = 0;
    while (o < end && k < n) {
      const c = src[o++];
      if (c < 128) { const m = Math.min(c + 1, n - k); for (let i = 0; i < m; i++) out[at + k++] = src[o + i]; o += c + 1; }
      else if (c > 128) { const m = Math.min(257 - c, n - k), v = src[o++]; for (let i = 0; i < m; i++) out[at + k++] = v; }
    }
  }
  async function inflate(bytes) {
    const ds = new DecompressionStream('deflate'), w = ds.writable.getWriter();
    w.write(bytes); w.close();
    return new Uint8Array(await new Response(ds.readable).arrayBuffer());
  }
  /** A channel's data as one byte per pixel (16-bit files: the high byte). */
  async function readChannel(r, len, w, h, depth) {
    const start = r.o, comp = r.u16(), bps = depth / 8, out = new Uint8Array(w * h);
    if (!w || !h) { r.o = start + len; return out; }
    let raw;
    if (comp === 0) raw = r.a.subarray(r.o, r.o + w * h * bps);
    else if (comp === 1) {
      const counts = []; for (let y = 0; y < h; y++) counts.push(r.u16());
      raw = new Uint8Array(w * h * bps);
      let o = r.o; for (let y = 0; y < h; y++) { unpackRow(r.a, o, counts[y], raw, y * w * bps, w * bps); o += counts[y]; }
    } else if (comp === 2 || comp === 3) {
      raw = await inflate(r.a.subarray(r.o, start + len));
      if (comp === 3) {          // every row holds differences from the sample before
        if (bps === 1) for (let y = 0; y < h; y++) for (let x = 1, p = y * w + 1; x < w; x++, p++) raw[p] = (raw[p] + raw[p - 1]) & 255;
        else if (bps === 2) for (let y = 0; y < h; y++) for (let x = 1, p = (y * w + 1) * 2; x < w; x++, p += 2) { const v = ((raw[p] << 8 | raw[p + 1]) + (raw[p - 2] << 8 | raw[p - 1])) & 65535; raw[p] = v >> 8; raw[p + 1] = v & 255; }
      }
    } else throw new Error('This file compresses its layers in a way that is not read here');
    if (bps === 1) out.set(raw.subarray(0, w * h)); else for (let i = 0; i < w * h; i++) out[i] = raw[i * bps];
    r.o = start + len;
    return out;
  }

  /* ---------------- adjustment layers ---------------- */
  const to255 = (v) => Math.max(0, Math.min(255, Math.round(v * 255)));
  /** One of this app's adjustment layers as the file's blocks: [{ key, data }] (several when the file needs more than one layer for it); note: what is lost. */
  function adjustBlocks(l) {
    const out = [], o = () => new Out();
    if (l.kind === 'curves') {
      const sets = ['rgb', 'r', 'g', 'b'].map(c => l.curves && l.curves[c] && l.curves[c].length > 1 ? l.curves[c] : null);
      const w = o().u8(0).u16(1); let bits = 0; sets.forEach((s, i) => { if (s) bits |= 1 << i; });
      if (!bits) { bits = 1; sets[0] = [[0, 0], [1, 1]]; }
      w.u32(bits);
      for (const s of sets) if (s) { const p = s.slice(0, 19).sort((a, b) => a[0] - b[0]); w.u16(p.length); for (const q of p) w.i16(to255(q[1])).i16(to255(q[0])); }
      const used = sets.map((x, i) => [x, i]).filter(q => q[0]);
      w.str('Crv ').u16(4).u32(used.length);
      for (const [x, i] of used) { const p = x.slice(0, 19).sort((m, n) => m[0] - n[0]); w.u16(i).u16(p.length); for (const q of p) w.i16(to255(q[1])).i16(to255(q[0])); }
      out.push({ key: 'curv', data: w.done() });
    } else if (l.kind === 'levels') {
      const w = o().u16(2), L0 = { inB: 0, inW: 255, gamma: 1, outB: 0, outW: 255 };
      for (let i = 0; i < 29; i++) { const v = Object.assign({}, L0, i < 4 && l.levels ? l.levels[['rgb', 'r', 'g', 'b'][i]] : null); w.u16(Math.round(v.inB)).u16(Math.round(v.inW)).u16(Math.round(v.outB)).u16(Math.round(v.outW)).u16(Math.max(10, Math.min(999, Math.round(v.gamma * 100)))); }
      out.push({ key: 'levl', data: w.done() });
    } else if (l.kind === 'huesat') {
      const hs = l.hs || {}, get = (n) => Object.assign({ h: 0, s: 0, l: 0 }, hs[n]);
      const w = o().u16(2).u8(0, 0).i16(0).i16(25).i16(0), m = get('all'); w.i16(Math.round(m.h)).i16(Math.round(m.s)).i16(Math.round(m.l));
      for (const [n, r] of HS_RANGES) { const v = get(n); for (const x of r) w.i16(x); w.i16(Math.round(v.h)).i16(Math.round(v.s)).i16(Math.round(v.l)); }
      out.push({ key: 'hue2', data: w.done() });
    } else {
      // brightness, contrast, saturation, hue, invert and blur in one layer here: one layer each there (blur has none)
      if (l.brightness || l.contrast) out.push({ key: 'brit', name: 'Brightness / Contrast', data: o().i16(Math.round(l.brightness || 0)).i16(Math.round(l.contrast || 0)).i16(127).u8(0, 0).done() });
      if (l.saturation || l.hue) { const w = o().u16(2).u8(0, 0).i16(0).i16(25).i16(0).i16(Math.round(l.hue || 0)).i16(Math.round(l.saturation || 0)).i16(0); for (const [, r] of HS_RANGES) { for (const x of r) w.i16(x); w.i16(0).i16(0).i16(0); } out.push({ key: 'hue2', name: 'Hue / Saturation', data: w.done() }); }
      if (l.invert) out.push({ key: 'nvrt', name: 'Invert', data: new Uint8Array(0) });
      if (l.blur) out.note = 'a blur adjustment has no counterpart in a Photoshop file and was left out';
    }
    return out;
  }
  /** A block of the file as one of this app's adjustment layers ({ kind, … }), or null when it is not one this app has. */
  function adjustOf(key, data) {
    const r = new In(data);
    try {
      if (key === 'nvrt') return { kind: 'basic', invert: true, name: 'Invert' };
      if (key === 'brit') return { kind: 'basic', brightness: Math.max(-100, Math.min(100, r.i16())), contrast: Math.max(-100, Math.min(100, r.i16())), name: 'Brightness / Contrast' };
      if (key === 'levl') {
        r.u16(); const levels = {};
        ['rgb', 'r', 'g', 'b'].forEach((c) => { const inB = r.u16(), inW = r.u16(), outB = r.u16(), outW = r.u16(), g = r.u16() / 100; if (inB || inW !== 255 || outB || outW !== 255 || g !== 1 || c === 'rgb') levels[c] = { inB, inW, outB, outW, gamma: g }; });
        return { kind: 'levels', levels, name: 'Levels' };
      }
      if (key === 'curv') {
        if (r.u8() !== 0) return null;                  // a drawn-in table rather than points
        r.u16(); const bits = r.u32(), curves = {};
        ['rgb', 'r', 'g', 'b'].forEach((c, i) => { if (!(bits & (1 << i))) return; const n = r.u16(), p = []; for (let k = 0; k < n; k++) { const y = r.i16(), x = r.i16(); p.push([x / 255, y / 255]); } curves[c] = p; });
        if (!curves.rgb) curves.rgb = [[0, 0], [1, 1]];
        return { kind: 'curves', curves, name: 'Curves' };
      }
      if (key === 'hue2') {
        r.u16(); const colorize = r.u8(); r.u8(); r.i16(); r.i16(); r.i16();
        if (colorize) return null;
        const hs = { all: { h: r.i16(), s: r.i16(), l: r.i16() } };
        for (const [n] of HS_RANGES) { r.o += 8; const v = { h: r.i16(), s: r.i16(), l: r.i16() }; if (v.h || v.s || v.l) hs[n] = v; }
        return { kind: 'huesat', hs, name: 'Hue / Saturation' };
      }
    } catch (e) { return null; }
    return null;
  }
  const ADJ_KEYS = new Set(['levl', 'curv', 'hue2', 'brit', 'nvrt', 'expA', 'vibA', 'blnc', 'blwh', 'phfl', 'mixr', 'clrL', 'thrs', 'post', 'selc', 'grdm', 'CgEd']);
  const FILL_KEYS = new Set(['SoCo', 'GdFl', 'PtFl']);

  /* ---------------- writing ---------------- */
  /**
   * A Photoshop file. doc: { width, height, layers: [records, bottom to top], composite: RGBA bytes of the whole
   * picture (what programs show that do not read layers), icc: profile bytes (optional) }.
   */
  function write(doc) {
    const W = doc.width, H = doc.height, f = new Out();
    f.str('8BPS').u16(1).bytes(new Uint8Array(6)).u16(3).u32(H).u32(W).u16(8).u16(3);
    f.u32(0);                                             // colour mode data
    const res = new Out();
    if (doc.icc && doc.icc.length) { res.str('8BIM').u16(0x040F).u16(0).u32(doc.icc.length).bytes(doc.icc).pad(2); }
    f.u32(res.len).out(res);
    const recs = new Out(), data = new Out();
    for (const l of doc.layers) {
      const w = l.rgba ? l.w : 0, h = l.rgba ? l.h : 0, chans = [];
      for (const [id, off] of [[-1, 3], [0, 0], [1, 1], [2, 2]]) chans.push([id, l.rgba ? packChannel(l.rgba, off, 4, w, h) : Uint8Array.from([0, 0])]);
      const m = l.mask && l.mask.w > 0 && l.mask.h > 0 ? l.mask : null;
      if (m) chans.push([-2, packChannel(m.data, 0, 1, m.w, m.h)]);
      const x = l.rgba ? l.x : 0, y = l.rgba ? l.y : 0;
      recs.i32(y).i32(x).i32(y + h).i32(x + w).u16(chans.length);
      for (const [id, d] of chans) { recs.i16(id).u32(d.length); data.bytes(d); }
      const key = l.kind === 'end' ? 'norm' : BLEND[l.blend] || 'norm';
      recs.str('8BIM').str(key).u8(to255(l.opacity == null ? 1 : l.opacity), l.clip ? 1 : 0, (l.visible === false ? 2 : 0) | (l.rgba ? 0 : 0x18), 0);
      const ex = new Out();
      if (m) ex.u32(20).i32(m.y).i32(m.x).i32(m.y + m.h).i32(m.x + m.w).u8(m.def ? 255 : 0, 0, 0, 0); else ex.u32(0);
      ex.u32(0);                                          // blending ranges
      const name = String(l.kind === 'end' ? '</Layer group>' : l.name || 'Layer'), ascii = name.replace(/[^\x20-\x7e]/g, '?').slice(0, 255);
      ex.u8(ascii.length).str(ascii); { const r = (1 + ascii.length) % 4; if (r) ex.bytes(new Uint8Array(4 - r)); }
      const block = (k, d) => { ex.str('8BIM').str(k).u32(d.length + (d.length & 1)).bytes(d); if (d.length & 1) ex.u8(0); };
      { const u = new Out().u32(name.length); for (let i = 0; i < name.length; i++) u.u16(name.charCodeAt(i)); if (name.length & 1) u.u16(0); block('luni', u.done()); }
      if (l.kind === 'group') block('lsct', new Out().u32(l.open === false ? 2 : 1).str('8BIM').str(key).done());
      if (l.kind === 'end') block('lsct', new Out().u32(3).done());
      if (l.kind === 'adjust' && l.block) block(l.block.key, l.block.data);
      recs.u32(ex.len).out(ex);
    }
    const info = new Out().i16(doc.layers.length).out(recs).out(data).pad(2);
    const lm = new Out().u32(info.len).out(info).u32(0);      // layer info, then no global mask
    f.u32(lm.len).out(lm);
    // the whole picture, for programs that do not read layers: three channels, rows packed
    const c = doc.composite, rows = new Out(), body = new Out();
    for (let ch = 0; ch < 3; ch++) { const p = packChannel(c, ch, 4, W, H); rows.bytes(p.subarray(2, 2 + 2 * H)); body.bytes(p.subarray(2 + 2 * H)); }
    f.u16(1).out(rows).out(body);
    return f.done();
  }

  /* ---------------- reading ---------------- */
  /** Read a Photoshop file: { width, height, depth, layers: [records, bottom to top], composite: RGBA bytes, notes: [what was left out] }. */
  async function read(bytes) {
    const r = new In(bytes);
    if (r.str(4) !== '8BPS') throw new Error('This is not a Photoshop file');
    const version = r.u16(); r.o += 6;
    if (version !== 1) throw new Error('Large-document files (.psb) are not read; save a copy as .psd');
    const nch = r.u16(), H = r.u32(), W = r.u32(), depth = r.u16(), mode = r.u16();
    if (depth !== 8 && depth !== 16) throw new Error(`${depth}-bit Photoshop files are not read; convert the file to 8 or 16 bits per channel`);
    if (mode !== 3 && mode !== 1) throw new Error('Only RGB and greyscale Photoshop files are read (this one is ' + ({ 0: 'bitmap', 2: 'indexed', 4: 'CMYK', 7: 'multichannel', 8: 'duotone', 9: 'Lab' }[mode] || 'in another mode') + ')');
    r.skip();                                       // colour mode data
    r.skip();                                       // image resources
    const lmLen = r.u32(), lmEnd = r.o + lmLen, notes = new Set(), layers = [];
    const grey = mode === 1;
    const readInfo = async (len) => {
      const end = r.o + len;
      if (len < 2) { r.o = end; return; }
      const count = Math.abs(r.i16()), recs = [];
      for (let i = 0; i < count; i++) {
        const top = r.i32(), left = r.i32(), bottom = r.i32(), right = r.i32(), n = r.u16(), ch = [];
        for (let k = 0; k < n; k++) ch.push([r.i16(), r.u32()]);
        r.o += 4; const key = r.str(4), opacity = r.u8(), clip = r.u8(), flags = r.u8(); r.u8();
        const exEnd = r.u32() + r.o;
        const L = { kind: 'layer', x: left, y: top, w: Math.max(0, right - left), h: Math.max(0, bottom - top), blend: UNBLEND[key] || 'source-over', opacity: opacity / 255, clip: clip === 1, visible: !(flags & 2), ch, mask: null, name: 'Layer' };
        if (!UNBLEND[key]) notes.add('a blend mode this app does not have was read as Normal');
        const mLen = r.u32();
        if (mLen >= 20) { const mt = r.i32(), ml = r.i32(), mb = r.i32(), mr = r.i32(), def = r.u8(), mf = r.u8(); L.mask = { x: ml, y: mt, w: Math.max(0, mr - ml), h: Math.max(0, mb - mt), def: def ? 255 : 0, off: !!(mf & 2) }; r.o += mLen - 18; } else r.o += mLen;
        r.skip();                                   // blending ranges
        const nl = r.u8(); L.name = r.str(nl) || 'Layer'; r.o += (4 - (1 + nl) % 4) % 4;
        while (r.o + 12 <= exEnd) {
          const sig = r.str(4), k = r.str(4), bl = r.u32(), at = r.o;
          if (sig !== '8BIM' && sig !== '8B64') break;
          const d = r.a.subarray(at, at + bl);
          if (k === 'luni') { const q = new In(d), m = q.u32(); let s = ''; for (let j = 0; j < m; j++) s += String.fromCharCode(q.u16()); if (s) L.name = s.replace(/\0+$/, ''); }
          else if (k === 'lsct' || k === 'lsdk') { const q = new In(d), t = q.u32(); if (t === 1 || t === 2) { L.kind = 'group'; L.open = t === 1; if (bl >= 12) { q.o += 4; const bk = q.str(4); if (UNBLEND[bk]) L.blend = UNBLEND[bk]; } } else if (t === 3) L.kind = 'end'; }
          else if (ADJ_KEYS.has(k)) { const a = adjustOf(k, d); if (a) { L.kind = 'adjust'; L.adjust = a; } else { L.kind = 'skip'; notes.add('adjustment layers of kinds this app does not have were left out'); } }
          else if (FILL_KEYS.has(k)) {
            // a colour fill: its colour is kept; gradients and patterns are not
            const m = k === 'SoCo' && /Rd  doub([\s\S]{8})[\s\S]*?Grn doub([\s\S]{8})[\s\S]*?Bl  doub([\s\S]{8})/.exec(Array.from(d, c => String.fromCharCode(c)).join(''));
            if (m) { const num = (s) => { const b = new Uint8Array(8); for (let j = 0; j < 8; j++) b[j] = s.charCodeAt(j); return new DataView(b.buffer).getFloat64(0); }; L.kind = 'fill'; L.color = [num(m[1]), num(m[2]), num(m[3])]; }
            else { L.kind = 'skip'; notes.add('gradient and pattern fill layers were left out'); }
          }
          else if (k === 'lfx2' || k === 'lrFX') notes.add('layer styles (shadows, outlines …) were left out');
          else if (k === 'TySh') notes.add('text layers were read as pixels');
          else if (k === 'SoLd' || k === 'PlLd' || k === 'SoLE') notes.add('smart objects were read as pixels');
          else if (k === 'vmsk' || k === 'vsms') notes.add('vector masks and shapes were left out');
          r.o = at + bl + (bl & 1);
        }
        r.o = exEnd;
        recs.push(L);
      }
      for (const L of recs) {
        const px = L.w * L.h, got = {};
        for (const [id, len] of L.ch) {
          const mk = id === -2, w = mk ? (L.mask ? L.mask.w : 0) : id < -2 ? 0 : L.w, h = mk ? (L.mask ? L.mask.h : 0) : id < -2 ? 0 : L.h;
          if (id < -2 || (mk && !L.mask)) { r.o += len; continue; }
          got[id] = await readChannel(r, len, w, h, depth);
        }
        delete L.ch;
        if (L.kind === 'layer' && px > 0) {
          const d = new Uint8ClampedArray(px * 4), R = got[0], G = grey ? got[0] : got[1], B = grey ? got[0] : got[2], A = got[-1];
          for (let i = 0, q = 0; i < px; i++, q += 4) { d[q] = R ? R[i] : 0; d[q + 1] = G ? G[i] : 0; d[q + 2] = B ? B[i] : 0; d[q + 3] = A ? A[i] : 255; }
          L.rgba = d;
        } else if (L.kind === 'layer') L.kind = 'skip';       // nothing in it
        if (L.mask) { if (L.mask.off || !got[-2]) L.mask = null; else L.mask.data = got[-2]; }
        if (L.kind !== 'skip') layers.push(L);
      }
      r.o = end;
    };
    if (lmLen > 0) {
      await readInfo(r.u32());
      // (the global mask, then blocks: 16-bit files keep their layers in one of those)
      if (r.o + 4 <= lmEnd) { r.skip(); }
      while (r.o + 12 <= lmEnd) {
        const sig = r.str(4), k = r.str(4), bl = r.u32(), at = r.o;
        if (sig !== '8BIM' && sig !== '8B64') break;
        if ((k === 'Lr16' || k === 'Layr') && !layers.length) { await readInfo(bl); }
        r.o = at + bl + ((4 - bl % 4) % 4);
      }
    }
    r.o = lmEnd;
    // the whole picture
    const comp = r.u16(), bps = depth / 8, composite = new Uint8ClampedArray(W * H * 4), planes = [];
    const use = Math.min(nch, grey ? 2 : 4);
    if (comp === 0) for (let c = 0; c < use; c++) { const p = new Uint8Array(W * H); for (let i = 0; i < W * H; i++) p[i] = r.a[r.o + (c * W * H + i) * bps]; planes.push(p); }
    else if (comp === 1) {
      const counts = []; for (let i = 0; i < nch * H; i++) counts.push(r.u16());
      let o = r.o; const row = new Uint8Array(W * bps);
      for (let c = 0; c < nch; c++) { const p = c < use ? new Uint8Array(W * H) : null; for (let y = 0; y < H; y++) { const n = counts[c * H + y]; if (p) { unpackRow(r.a, o, n, row, 0, W * bps); for (let x = 0; x < W; x++) p[y * W + x] = row[x * bps]; } o += n; } if (p) planes.push(p); }
    }
    for (let i = 0, q = 0; i < W * H; i++, q += 4) { composite[q] = planes[0] ? planes[0][i] : 0; composite[q + 1] = grey ? composite[q] : planes[1] ? planes[1][i] : 0; composite[q + 2] = grey ? composite[q] : planes[2] ? planes[2][i] : 0; composite[q + 3] = 255; }
    if (depth === 16) notes.add('the file has 16 bits per channel; its layers were taken down to 8');
    return { width: W, height: H, depth, layers, composite, notes: [...notes] };
  }

  global.PJ.PSD = { read, write, adjustBlocks, adjustOf, BLEND, packChannel, _test: { packRow, unpackRow } };
})(window);
