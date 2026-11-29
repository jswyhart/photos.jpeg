/* =====================================================================
 * photos.jpeg — Lytro light-field files (.lfr from the Illum, raw .lfp
 * from the first Lytro), in a thread of their own.
 *
 * A light-field camera has a sheet of tiny lenses in front of its sensor.
 * Each lens spreads the light that reaches it over the dozen pixels beneath
 * it, by the direction it came from — so the file records, for every point
 * of the picture, the rays that arrived there one by one. A photograph
 * focused at any depth is made afterwards by laying every ray down where
 * it would have met a sensor placed at that depth:
 *
 *   1. the container is read: metadata (JSON) and the packed sensor data;
 *   2. the lens grid comes from the metadata (pitch, rotation, offset) and
 *      is then centred on the picture itself — the mean brightness at each
 *      offset from the lens centres, over all lenses, is a disc that must
 *      sit in the middle. The same disc is the lenses' own shading, which
 *      every ray is divided by;
 *   3. each sensor pixel (still one colour of the Bayer pattern — nothing
 *      is demosaiced) is laid into the output at  lens centre + focus ×
 *      its offset from that centre; what is left between is filled by
 *      smoothing sums and weights alike. A smaller aperture uses only the
 *      rays near the lens centres;
 *   4. white balance and the camera's colour matrix from the metadata.
 *
 * Depth: when the focus plane lies at the depth of what a place shows, all the
 * rays laid on that place agree; anywhere else they come from different things
 * and differ. The file is swept through its range of focus, and for each place
 * the focus at which its rays agree best is its depth — where there is texture
 * to tell by; smooth areas take theirs from their surroundings. With the depth
 * known, a picture sharp from front to back is made in one pass: every lens's
 * rays are laid down at that lens's own depth instead of one focus for all.
 *
 * in:  { id, op: 'render', key, bytes?: Uint8Array, focus, aperture, scale, mode: 0 focused | 1 all in focus | 2 the depth map }
 *      { id, op: 'depthAt', key, bytes?, x, y } → { id, slope }: the focus at which the spot (fractions of the picture) is sharp
 * out: { id, need: true } when the file's bytes are wanted (not held for key),
 *      { id, width, height, rgba: Uint8ClampedArray, info } or { id, error }
 * The last file's decoded sensor data is kept, so moving the focus is quick.
 * ===================================================================== */
'use strict';

/** The sections of an LFP container: [{ name, data }]. */
function sections(b) {
  if (!(b.length > 32 && b[0] === 0x89 && b[1] === 0x4c && b[2] === 0x46 && b[3] === 0x50)) throw new Error('This is not a Lytro file');
  const out = []; let o = 16;
  while (o + 96 <= b.length) {
    if (!(b[o] === 0x89 && b[o + 1] === 0x4c && b[o + 2] === 0x46)) break;
    const len = (b[o + 12] << 24 | b[o + 13] << 16 | b[o + 14] << 8 | b[o + 15]) >>> 0;
    out.push({ data: b.subarray(o + 96, Math.min(b.length, o + 96 + len)) });
    o += 96 + len; o += (16 - (o % 16)) % 16;
  }
  return out;
}
/** { meta, raw, w, h, bits } of a raw light-field file. */
function parse(b) {
  const secs = sections(b), dec = new TextDecoder();
  let meta = null;
  for (const s of secs) {
    if (s.data[0] !== 0x7b) continue;
    try { const j = JSON.parse(dec.decode(s.data)); if (j.image && j.devices && j.devices.mla && j.devices.sensor) { meta = j; break; } } catch (_) { /* not this one */ }
  }
  if (!meta) throw new Error('This Lytro file holds no light-field picture (a processed picture, perhaps, not the camera\'s raw file)');
  const im = meta.image, det = im.rawDetails || im, w = det.width, h = det.height, bits = (det.pixelPacking || {}).bitsPerPixel;
  if (!(w > 0 && h > 0) || (bits !== 10 && bits !== 12)) throw new Error('This Lytro file\'s sensor data is of a kind that is not read');
  const need = Math.ceil(w * h * bits / 8), raw = secs.map(s => s.data).find(d => d.length === need);
  if (!raw) throw new Error('This Lytro file holds no sensor data of the size its metadata gives');
  return { meta, det, raw, w, h, bits };
}
/** Packed sensor data → Uint16Array. 10 bit (Illum): four high bytes, then a byte with the four pairs of low bits. 12 bit (first Lytro): two pixels in three bytes. */
function unpack(raw, w, h, bits) {
  const out = new Uint16Array(w * h), n = w * h;
  if (bits === 10) for (let i = 0, o = 0; o + 3 < n; i += 5, o += 4) { const l = raw[i + 4]; out[o] = (raw[i] << 2) | (l & 3); out[o + 1] = (raw[i + 1] << 2) | ((l >> 2) & 3); out[o + 2] = (raw[i + 2] << 2) | ((l >> 4) & 3); out[o + 3] = (raw[i + 3] << 2) | ((l >> 6) & 3); }
  else for (let i = 0, o = 0; o + 1 < n; i += 3, o += 2) { out[o] = (raw[i] << 4) | (raw[i + 1] >> 4); out[o + 1] = ((raw[i + 1] & 15) << 8) | raw[i + 2]; }
  return out;
}
/** The microlens grid of the metadata: lens (i, j) sits at o + i·a + j·b, in sensor pixels. */
function grid(meta, w, h) {
  const m = meta.devices.mla, pp = meta.devices.sensor.pixelPitch, p = m.lensPitch / pp;
  const sx = (m.scaleFactor && m.scaleFactor.x) || 1, sy = (m.scaleFactor && m.scaleFactor.y) || 1, c = Math.cos(m.rotation || 0), s = Math.sin(m.rotation || 0);
  // rows of lenses along x; the next row lies half a pitch across and √3/2 of a pitch down
  const ax = p * sx, bx = p * sx / 2, by = p * sy * Math.sqrt(3) / 2, off = m.sensorOffset || { x: 0, y: 0 };
  return { p, a: [ax * c, ax * s], b: [bx * c - by * s, bx * s + by * c], o: [w / 2 + off.x / pp, h / 2 + off.y / pp] };
}
/** Which colour (0 red, 1 green, 2 blue) the sensor pixel (x & 1, y & 1) is: from the metadata's mosaic. */
function mosaic(det) {
  const mo = det.mosaic || { tile: 'r,gr:gb,b', upperLeftPixel: 'gr' };
  const tile = String(mo.tile).split(':').map(r => r.split(',')), want = String(mo.upperLeftPixel);
  let tx = 0, ty = 0; for (let y = 0; y < 2; y++) for (let x = 0; x < 2; x++) if (tile[y][x] === want) { tx = x; ty = y; }
  const ch = (n) => n === 'r' ? 0 : n === 'b' ? 2 : 1, out = new Uint8Array(4);
  for (let y = 0; y < 2; y++) for (let x = 0; x < 2; x++) out[y * 2 + x] = ch(tile[(y + ty) % 2][(x + tx) % 2]);
  return out;
}

const Q = 8;                 // offsets from the lens centre are kept in eighths of a pixel
/** Everything worked out once per file: sensor values, every pixel's offset from its lens centre, the lenses' shading. */
function prepare(bytes) {
  const f = parse(bytes), w = f.w, h = f.h, px = unpack(f.raw, w, h, f.bits), g = grid(f.meta, w, h);
  const fmt = f.det.pixelFormat || {}, black = (fmt.black && (fmt.black.gr ?? fmt.black.r)) || 0, white = ((fmt.white && (fmt.white.gr ?? fmt.white.r)) || ((1 << f.bits) - 1)) - black;
  const [ax, ay] = g.a, [bx, by] = g.b, det = ax * by - ay * bx;
  const U = new Int8Array(w * h), V = new Int8Array(w * h), cfa = mosaic(f.det);
  const fill = () => {
    const [ox, oy] = g.o;
    for (let y = 0; y < h; y++) {
      const dy = y - oy, row = y * w;
      for (let x = 0; x < w; x++) {
        const dx = x - ox, i0 = Math.floor((dx * by - dy * bx) / det), j0 = Math.floor((dy * ax - dx * ay) / det);
        let best = 1e9, u = 0, v = 0;
        for (let dj = 0; dj <= 1; dj++) for (let di = 0; di <= 1; di++) { const ux = dx - (i0 + di) * ax - (j0 + dj) * bx, vy = dy - (i0 + di) * ay - (j0 + dj) * by, d = ux * ux + vy * vy; if (d < best) { best = d; u = ux; v = vy; } }
        U[row + x] = Math.round(u * Q); V[row + x] = Math.round(v * Q);
      }
    }
  };
  // the shading: mean brightness of the green pixels at each offset from the lens centre (half-pixel bins)
  const K = 2, R = Math.ceil(g.p * 0.62), n = 2 * R * K + 1, prof = new Float32Array(n * n), bin = (q) => Math.round(q * K / Q) + R * K;
  const profile = (step) => {
    const sum = new Float64Array(n * n), cnt = new Uint32Array(n * n);
    for (let y = 0; y < h; y += step) for (let x = 0; x < w; x += step) { if (cfa[(y & 1) * 2 + (x & 1)] !== 1) continue; const i = y * w + x, k = bin(V[i]) * n + bin(U[i]); sum[k] += px[i] - black; cnt[k]++; }
    let max = 0; for (let i = 0; i < n * n; i++) { prof[i] = cnt[i] ? Math.max(0, sum[i] / cnt[i]) : 0; if (prof[i] > max) max = prof[i]; }
    let cx = 0, cy = 0, ws = 0;
    for (let i = 0; i < n * n; i++) { const wv = Math.max(0, prof[i] - max * 0.5); cx += wv * ((i % n) - R * K) / K; cy += wv * (Math.floor(i / n) - R * K) / K; ws += wv; }
    return { max: max || 1, cx: ws ? cx / ws : 0, cy: ws ? cy / ws : 0 };
  };
  // the grid is moved until that disc sits in the middle of the lenses
  let p = null, moved = [0, 0];
  for (let pass = 0; pass < 3; pass++) { fill(); p = profile(pass < 2 ? 3 : 1); if (pass === 2 || Math.hypot(p.cx, p.cy) < 0.03) { if (pass < 2) p = profile(1); break; } g.o[0] += p.cx; g.o[1] += p.cy; moved[0] += p.cx; moved[1] += p.cy; }
  for (let i = 0; i < n * n; i++) prof[i] /= p.max;
  // how far from the centre a lens still passes light well: where the shading has fallen to 60 %
  let reach = 0; for (let r = 1; r <= R; r += 0.25) { let s = 0, c = 0; for (let a = 0; a < 16; a++) { const k = (Math.round(Math.sin(a * Math.PI / 8) * r * K) + R * K) * n + Math.round(Math.cos(a * Math.PI / 8) * r * K) + R * K; s += prof[k]; c++; } if (s / c >= 0.6) reach = r; else break; }
  return { f, w, h, px, g, U, V, prof, K, R, n, cfa, black, white, reach: Math.max(2, reach), moved };
}

const toSrgb8 = (() => { const t = new Uint8Array(4097); for (let i = 0; i <= 4096; i++) { const v = i / 4096; t[i] = Math.round(255 * (v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055)); } return t; })();
/**
 * The picture focused at `slope` (0: where the camera's lens was focused; each unit moves every ray by its
 * offset from the lens centre), through `aperture` (0…1] of the lens opening, at `scale` output pixels per lens.
 */
function refocus(S, slope, aperture, scale, field) {
  const { f, w, h, px, g, U, V, prof, K, R, n, cfa, black, white } = S, q = scale / g.p;
  const W = Math.round(w * q), H = Math.round(h * q), N = W * H;
  const sum = [new Float32Array(N), new Float32Array(N), new Float32Array(N)], wgt = [new Float32Array(N), new Float32Array(N), new Float32Array(N)];
  const col = f.det.color || {}, wb = col.whiteBalanceGain || { r: 1, b: 1 }, gain = [wb.r / white, 1 / white, wb.b / white];
  const rMax = S.reach * Math.max(0.12, Math.min(1, aperture)), r2 = rMax * rMax * Q * Q, binK = K / Q, RK = R * K;
  let sQ = slope / Q;
  // a depth field: each lens's rays are laid down at that lens's own depth (the field covers the sensor at its own size)
  const fd = field ? field.data : null, fw = field ? field.w : 0, fh = field ? field.h : 0, fq = field ? field.w / w : 0;
  for (let y = 0; y < h; y++) {
    const row = y * w, cy = (y & 1) * 2;
    for (let x = 0; x < w; x++) {
      const i = row + x, u = U[i], v = V[i];
      if (u * u + v * v > r2) continue;
      const pf = prof[(Math.round(v * binK) + RK) * n + Math.round(u * binK) + RK];
      if (pf < 0.35) continue;
      const c = cfa[cy + (x & 1)], val = (px[i] - black) * gain[c] / pf;
      if (fd !== null) { const lx = ((x - u / Q) * fq) | 0, ly = ((y - v / Q) * fq) | 0; sQ = fd[(ly < 0 ? 0 : ly >= fh ? fh - 1 : ly) * fw + (lx < 0 ? 0 : lx >= fw ? fw - 1 : lx)] / Q; }
      const X = (x - u / Q + sQ * u) * q, Y = (y - v / Q + sQ * v) * q, x0 = Math.floor(X), y0 = Math.floor(Y);
      if (x0 < 0 || y0 < 0 || x0 >= W - 1 || y0 >= H - 1) continue;
      const tx = X - x0, ty = Y - y0, o = y0 * W + x0, s = sum[c], wt = wgt[c], w00 = (1 - tx) * (1 - ty), w10 = tx * (1 - ty), w01 = (1 - tx) * ty, w11 = tx * ty;
      s[o] += val * w00; wt[o] += w00; s[o + 1] += val * w10; wt[o + 1] += w10; s[o + W] += val * w01; wt[o + W] += w01; s[o + W + 1] += val * w11; wt[o + W + 1] += w11;
    }
  }
  // Between the rays: sums and weights are smoothed alike and then divided. With the focus at 0 each lens
  // lays all its rays on one spot, a lens apart from the next; the further the focus, the wider each lens
  // spreads them and the less smoothing is needed.
  const spread = field ? 0 : Math.abs(slope) * rMax * q * 2, sigma = Math.max(0.6, scale * 0.5 * Math.max(0, 1 - spread / scale));
  const tmp = new Float32Array(N);
  const box = (a, r) => {
    const ia = 1 / (2 * r + 1);
    for (let y = 0; y < H; y++) { const row = y * W; let acc = 0; for (let x = -r; x <= r; x++) acc += a[row + Math.min(W - 1, Math.max(0, x))]; for (let x = 0; x < W; x++) { tmp[row + x] = acc * ia; acc += a[row + Math.min(W - 1, x + r + 1)] - a[row + Math.max(0, x - r)]; } }
    for (let x = 0; x < W; x++) { let acc = 0; for (let y = -r; y <= r; y++) acc += tmp[Math.min(H - 1, Math.max(0, y)) * W + x]; for (let y = 0; y < H; y++) { a[y * W + x] = acc * ia; acc += tmp[Math.min(H - 1, y + r + 1) * W + x] - tmp[Math.max(0, y - r) * W + x]; } }
  };
  const r = Math.max(1, Math.round(Math.sqrt(sigma * sigma * 4 + 1) / 2 - 0.5));
  if (!field) { for (let c = 0; c < 3; c++) for (let k = 0; k < 3; k++) { box(sum[c], r); box(wgt[c], r); } }
  else {
    // With a depth field the rays lie dense where the scene is far from the camera's own focus and a lens
    // apart where it is at it. Each place takes the lightly smoothed picture where enough rays fell, and
    // the widely smoothed one (as for focus 0) where they did not.
    for (let c = 0; c < 3; c++) {
      const fs = Float32Array.from(sum[c]), fwt = Float32Array.from(wgt[c]);
      for (let k = 0; k < 3; k++) { box(fs, 1); box(fwt, 1); box(sum[c], r); box(wgt[c], r); }
      let mean = 0; for (let i = 0; i < N; i += 7) mean += wgt[c][i]; mean = mean / Math.ceil(N / 7) || 1;
      const need = mean * 0.6, a = sum[c], b = wgt[c];
      for (let i = 0; i < N; i++) { const t = fwt[i] >= need ? 1 : fwt[i] / need, coarse = b[i] > 1e-6 ? a[i] / b[i] : 0, fine = fwt[i] > 1e-6 ? fs[i] / fwt[i] : coarse; a[i] = fine * t + coarse * (1 - t); b[i] = 1; }
    }
  }
  // colour: the camera's matrix for this light; brightness: the lenses' own loss, which the camera measured
  const m = col.ccm && col.ccm.length === 9 ? col.ccm : [1, 0, 0, 0, 1, 0, 0, 0, 1], ev = Math.pow(2, Math.max(0, Math.min(1, +f.det.modulationExposureBias || 0)));
  const rgba = new Uint8ClampedArray(N * 4);
  for (let i = 0, o = 0; i < N; i++, o += 4) {
    const R0 = wgt[0][i] > 1e-6 ? sum[0][i] / wgt[0][i] : 0, G0 = wgt[1][i] > 1e-6 ? sum[1][i] / wgt[1][i] : 0, B0 = wgt[2][i] > 1e-6 ? sum[2][i] / wgt[2][i] : 0;
    // a blown sensor pixel has no colour left: towards white instead of the matrix's tint
    const hi = Math.max(R0 / (wb.r || 1), G0, B0 / (wb.b || 1)), t = hi <= 0.9 ? 0 : hi >= 1 ? 1 : (hi - 0.9) * 10;
    let r1 = (m[0] * R0 + m[1] * G0 + m[2] * B0) * ev, g1 = (m[3] * R0 + m[4] * G0 + m[5] * B0) * ev, b1 = (m[6] * R0 + m[7] * G0 + m[8] * B0) * ev;
    if (t > 0) { const y1 = Math.max(r1, g1, b1, 1); r1 += (y1 - r1) * t; g1 += (y1 - g1) * t; b1 += (y1 - b1) * t; }
    rgba[o] = toSrgb8[r1 <= 0 ? 0 : r1 >= 1 ? 4096 : (r1 * 4096 + 0.5) | 0]; rgba[o + 1] = toSrgb8[g1 <= 0 ? 0 : g1 >= 1 ? 4096 : (g1 * 4096 + 0.5) | 0]; rgba[o + 2] = toSrgb8[b1 <= 0 ? 0 : b1 >= 1 ? 4096 : (b1 * 4096 + 0.5) | 0]; rgba[o + 3] = 255;
  }
  return { width: W, height: H, rgba };
}
const DEPTH_RANGE = 20, DEPTH_STEPS = 21, DEPTH_SCALE = 2;
/**
 * How much the rays laid on each place disagree when the focus plane is at `slope`: the variance of the green
 * sensor pixels that land there (smoothed), at DEPTH_SCALE output pixels per lens. Small where that focus is right.
 */
function disagreement(S, slope) {
  const { w, h, px, g, U, V, prof, K, R, n, cfa, black, white } = S, q = DEPTH_SCALE / g.p, W = Math.round(w * q), H = Math.round(h * q), N = W * H;
  const s1 = new Float32Array(N), s2 = new Float32Array(N), wt = new Float32Array(N), r2 = S.reach * S.reach * Q * Q, sQ = slope / Q, binK = K / Q, RK = R * K, k = 1 / white;
  for (let y = 0; y < h; y++) {
    const row = y * w, cy = (y & 1) * 2;
    for (let x = cfa[cy] === 1 ? 0 : 1; x < w; x += 2) {              // the green pixels of this row
      const i = row + x, u = U[i], v = V[i];
      if (u * u + v * v > r2) continue;
      const pf = prof[(Math.round(v * binK) + RK) * n + Math.round(u * binK) + RK];
      if (pf < 0.35) continue;
      const val = (px[i] - black) * k / pf, X = ((x - u / Q + sQ * u) * q + 0.5) | 0, Y = ((y - v / Q + sQ * v) * q + 0.5) | 0;
      if (X < 0 || Y < 0 || X >= W || Y >= H) continue;
      const o = Y * W + X; s1[o] += val; s2[o] += val * val; wt[o]++;
    }
  }
  const tmp = new Float32Array(N);
  const box = (a, r) => {
    const ia = 1 / (2 * r + 1);
    for (let y = 0; y < H; y++) { const row = y * W; let acc = 0; for (let x = -r; x <= r; x++) acc += a[row + Math.min(W - 1, Math.max(0, x))]; for (let x = 0; x < W; x++) { tmp[row + x] = acc * ia; acc += a[row + Math.min(W - 1, x + r + 1)] - a[row + Math.max(0, x - r)]; } }
    for (let x = 0; x < W; x++) { let acc = 0; for (let y = -r; y <= r; y++) acc += tmp[Math.min(H - 1, Math.max(0, y)) * W + x]; for (let y = 0; y < H; y++) { a[y * W + x] = acc * ia; acc += tmp[Math.min(H - 1, y + r + 1) * W + x] - tmp[Math.max(0, y - r) * W + x]; } }
  };
  // Gathered twice from the same sums. Narrowly (about a lens each way): right to the pixel where there is
  // detail, which is what laying the rays down sharply needs. Widely (about three lenses): single noisy
  // sensor pixels no longer decide, which is what a depth map to look at and to select by needs.
  const rel = (a, b, c) => { const out = new Float32Array(N); for (let i = 0; i < N; i++) { const m = c[i] > 1e-4 ? a[i] / c[i] : 0; out[i] = c[i] > 1e-4 ? Math.max(0, b[i] / c[i] - m * m) / (m * m + 0.002) : 1e9; } return out; };      // relative, so dark and bright areas count alike
  for (let p = 0; p < 2; p++) { box(s1, 2); box(s2, 2); box(wt, 2); }
  const fine = rel(s1, s2, wt);
  for (let p = 0; p < 2; p++) { box(s1, 4); box(s2, 4); box(wt, 4); }
  return { w: W, h: H, data: fine, wide: rel(s1, s2, wt) };
}
/**
 * The depth of every place, as the focus setting at which it is sharp: { w, h, data: Float32Array, sure: Float32Array 0…1 }.
 * Worked out once per file (a sweep of DEPTH_STEPS focus settings) and kept with it.
 */
function depth(S, progress) {
  if (S.depth) return S.depth;
  const maps = [];
  for (let k = 0; k < DEPTH_STEPS; k++) { maps.push(disagreement(S, -DEPTH_RANGE + 2 * DEPTH_RANGE * k / (DEPTH_STEPS - 1))); if (progress) progress((k + 1) / DEPTH_STEPS); }
  const W = maps[0].w, H = maps[0].h, N = W * H, step = 2 * DEPTH_RANGE / (DEPTH_STEPS - 1);
  const solve = (maps) => {
  const d = new Float32Array(N), sure = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    let best = 0, lo = Infinity, hi = 0, sum = 0;
    for (let k = 0; k < DEPTH_STEPS; k++) { const v = maps[k].data[i]; if (v < lo) { lo = v; best = k; } if (v > hi && v < 1e8) hi = v; sum += v < 1e8 ? v : 0; }
    // between the steps: the lowest point of the curve through the best step and its neighbours
    let off = 0, near = lo;
    if (best > 0 && best < DEPTH_STEPS - 1) { const a = maps[best - 1].data[i], b = lo, c = maps[best + 1].data[i], den = a - 2 * b + c; if (den > 1e-12) off = Math.max(-0.5, Math.min(0.5, 0.5 * (a - c) / den)); near = (a + b + c) / 3; }
    else near = (lo + maps[best > 0 ? best - 1 : 1].data[i]) / 2;
    d[i] = -DEPTH_RANGE + (best + off) * step;
    // sure where the rays agree much better around the best focus than on average. That takes texture; and
    // it takes the neighbouring steps to be low as well — in a smooth, noisy area one step is lowest by chance.
    const mean = sum / DEPTH_STEPS;
    sure[i] = mean > 1e-9 ? Math.max(0, Math.min(1, (mean - near) / mean * 2.2 - 0.5)) * Math.min(1, mean * 400) : 0;
  }
  // single places that came out far from all around them (noise, a repeating pattern) are set right first: the median of 5 × 5
  {
    const src = Float32Array.from(d), win = new Float32Array(25);
    for (let y = 2; y < H - 2; y++) for (let x = 2; x < W - 2; x++) {
      let k = 0; for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) win[k++] = src[(y + dy) * W + x + dx];
      // the 13th smallest of 25, found by partial selection
      for (let i = 0; i <= 12; i++) { let m = i; for (let j = i + 1; j < 25; j++) if (win[j] < win[m]) m = j; const t = win[i]; win[i] = win[m]; win[m] = t; }
      d[y * W + x] = win[12];
    }
  }
  // smooth areas take their depth from around them: depth and sureness smoothed together, then divided — twice, wide then narrow
  const tmp = new Float32Array(N);
  const box = (a, r) => {
    const ia = 1 / (2 * r + 1);
    for (let y = 0; y < H; y++) { const row = y * W; let acc = 0; for (let x = -r; x <= r; x++) acc += a[row + Math.min(W - 1, Math.max(0, x))]; for (let x = 0; x < W; x++) { tmp[row + x] = acc * ia; acc += a[row + Math.min(W - 1, x + r + 1)] - a[row + Math.max(0, x - r)]; } }
    for (let x = 0; x < W; x++) { let acc = 0; for (let y = -r; y <= r; y++) acc += tmp[Math.min(H - 1, Math.max(0, y)) * W + x]; for (let y = 0; y < H; y++) { a[y * W + x] = acc * ia; acc += tmp[Math.min(H - 1, y + r + 1) * W + x] - tmp[Math.max(0, y - r) * W + x]; } }
  };
  const spreadOut = (r) => { const num = new Float32Array(N), den = new Float32Array(N); for (let i = 0; i < N; i++) { const c = sure[i] * sure[i] + 1e-4; num[i] = d[i] * c; den[i] = c; } for (let p = 0; p < 3; p++) { box(num, r); box(den, r); } return [num, den]; };
  { const [num, den] = spreadOut(Math.max(6, Math.round(W / 40))); for (let i = 0; i < N; i++) { const far = num[i] / den[i], t = sure[i]; d[i] = d[i] * t + far * (1 - t); } }
  { const [num, den] = spreadOut(3); for (let i = 0; i < N; i++) d[i] = num[i] / den[i]; }
  return { d, sure };
  };
  const fine = solve(maps), wide = solve(maps.map(m => ({ data: m.wide })));
  // data: for laying the rays down (all in focus); map: the depth map to look at
  S.depth = { w: W, h: H, data: fine.d, sure: wide.sure, map: wide.d };
  return S.depth;
}
/** The depth map as a picture the size of the developed photo: near is light, far is dark. */
function depthPicture(S, scale) {
  const D = depth(S), q = scale / S.g.p, W = Math.round(S.w * q), H = Math.round(S.h * q), rgba = new Uint8ClampedArray(W * H * 4);
  const M = D.map;
  // the range shown: from the 1st to the 99th percentile, so a few stray places do not flatten the rest
  const sorted = Float32Array.from(M.filter((_, i) => i % 7 === 0)).sort(), lo = sorted[Math.floor(sorted.length * 0.01)], hi = sorted[Math.floor(sorted.length * 0.99)];
  const k = 255 / Math.max(1e-6, hi - lo);
  for (let y = 0; y < H; y++) { const sy = Math.min(D.h - 1, (y * D.h / H) | 0) * D.w; for (let x = 0; x < W; x++) { const v = (M[sy + Math.min(D.w - 1, (x * D.w / W) | 0)] - lo) * k, o = (y * W + x) * 4; rgba[o] = rgba[o + 1] = rgba[o + 2] = v; rgba[o + 3] = 255; } }
  return { width: W, height: H, rgba, range: [lo, hi] };
}

/** What the catalog shows about the photo, from the file's metadata. */
function info(S) {
  const m = S.f.meta, d = m.devices || {}, cam = m.camera || {}, sh = d.shutter || {}, lens = d.lens || {}, im = S.f.det;
  return {
    make: cam.make ? String(cam.make).replace(/,? Inc\.?$/, '') : 'Lytro', model: cam.model || 'Light field camera',
    iso: +im.iso || undefined, exposureTime: +sh.frameExposureDuration || +sh.pixelExposureDuration || undefined,
    fNumber: lens.fNumber ? +(+lens.fNumber).toFixed(1) : undefined, focalLength: lens.focalLength ? +(lens.focalLength * 1000).toFixed(1) : undefined,
    captureTime: d.clock && d.clock.zuluTime ? String(d.clock.zuluTime).replace('Z', '').slice(0, 19) : undefined,
    sensor: S.w + '×' + S.h, lenses: Math.round(S.w / S.g.p) + '×' + Math.round(S.h / (S.g.p * Math.sqrt(3) / 2)), gridMoved: S.moved.map(v => +v.toFixed(2))
  };
}

let held = null;             // { key, state }: the last file, decoded
if (typeof self !== 'undefined' && typeof window === 'undefined' && typeof self.postMessage === 'function') {
  self.onmessage = (ev) => {
    const m = ev.data;
    try {
      if (m.op === 'drop') { held = null; return; }
      if (!held || held.key !== m.key) {
        if (!m.bytes) { self.postMessage({ id: m.id, need: true }); return; }
        held = null;
        held = { key: m.key, state: prepare(m.bytes) };
      }
      if (m.op === 'depthAt') {
        // the depth at one spot: the middle value of a small neighbourhood of the fine depth, so a single stray place does not decide
        const S0 = held.state, D = depth(S0, (p) => self.postMessage({ id: m.id, progress: p }));
        const cx = Math.max(0, Math.min(D.w - 1, Math.round(m.x * D.w))), cy = Math.max(0, Math.min(D.h - 1, Math.round(m.y * D.h))), vals = [];
        for (let dy = -3; dy <= 3; dy++) for (let dx = -3; dx <= 3; dx++) { const x = cx + dx, y = cy + dy; if (x >= 0 && y >= 0 && x < D.w && y < D.h) vals.push(D.data[y * D.w + x]); }
        vals.sort((a, b) => a - b);
        self.postMessage({ id: m.id, slope: vals[vals.length >> 1] });
        return;
      }
      const S = held.state, scale = +m.scale || 4, mode = m.mode | 0;
      if (mode && !S.depth) depth(S, (p) => self.postMessage({ id: m.id, progress: p }));
      const r = mode === 2 ? depthPicture(S, scale) : refocus(S, +m.focus || 0, m.aperture == null ? 1 : +m.aperture, scale, mode === 1 ? S.depth : null);
      self.postMessage({ id: m.id, width: r.width, height: r.height, rgba: r.rgba, info: info(held.state) }, [r.rgba.buffer]);
    } catch (e) { self.postMessage({ id: m.id, error: String(e && e.message || e) }); }
  };
}
if (typeof module !== 'undefined') module.exports = { parse, unpack, grid, mosaic, prepare, refocus, info, depth, depthPicture, disagreement };
