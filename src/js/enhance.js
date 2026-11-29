/* =====================================================================
 * photos.jpeg — AI noise reduction and AI upscaling.
 *
 * Two small neural networks that turn a picture into a better picture,
 * run on this computer's graphics card (js/enhanceworker.js):
 *   denoise   NAFNet (SIDD, width 32)   noisy photo → clean photo, same size
 *   upscale   Real-ESRGAN general x4v3  photo → 4× larger (used at 2×)
 * A photo is worked through in overlapping tiles, so its size does not
 * matter and the graphics card's memory is never asked for much.
 *
 * The graphics-card runtime and the denoise model are not part of any
 * build: they are downloaded the first time, after asking (about 88 MB),
 * checked against the sizes and SHA-256 sums built into the app, and kept
 * in the data folder. Nothing of a photo leaves the computer.
 * ===================================================================== */
(function (global) {
  'use strict';
  const UI = PJ.UI, Cat = PJ.Catalog, E = PJ.Engine, API = PJ.API, P = PJ.Pipeline;
  const { h, icon } = UI;

  const RUNTIME = ['ort.webgpu.min.mjs', 'ort-wasm-simd-threaded.asyncify.mjs', 'ort-wasm-simd-threaded.asyncify.wasm'];
  const KINDS = {
    denoise: { file: 'nafnet-sidd-width32-h.onnx', scale: 1, mult: 16, tile: 512, halo: 24, name: 'AI noise reduction' },
    upscale: { file: 'realesr-general-x4v3.onnx', scale: 4, mult: 1, tile: 256, halo: 12, name: 'AI upscaling' }
  };
  /** 'gpu' (the fast graphics card), 'igpu' (the power-saving one) or 'cpu'. */
  const device = () => Cat.pref('ai.device', 'gpu');

  /* ---------------- the files ---------------- */
  /** What a feature still needs downloaded: [{ name, size }]. Empty when it is ready (or nothing can be told). */
  async function missing(kind) {
    if (!API.modelStatus) return [];
    const list = await API.modelStatus().catch(() => []), want = RUNTIME.concat(KINDS[kind].file);
    return want.map(n => list.find(m => m.name === n)).filter(m => m && !m.have);
  }
  let hooked = false;
  /** Make sure a feature's files are here; asks before downloading. Resolves to true when it can run. */
  async function ensure(kind) {
    const need = await missing(kind);
    if (!need.length) return true;
    if (!API.modelFetch) return false;
    const mb = need.reduce((a, m) => a + m.size, 0) / 1048576;
    const newer = need.some(m => m.stale);      // files of an earlier version are here: this version brings newer ones
    const ok = await UI.confirm(newer ? `Update ${KINDS[kind].name}?` : `Download ${KINDS[kind].name}?`, newer ? `This version of photos.jpeg comes with newer files for ${KINDS[kind].name} (${(need.reduce((a, m) => a + m.size, 0) / 1048576).toFixed(0)} MB). They replace the ones downloaded before, from the photos.jpeg repository on GitHub; your photos are not sent anywhere.` : `${KINDS[kind].name} needs ${need.length === 1 ? 'a file' : need.length + ' files'} that ${need.length === 1 ? 'is' : 'are'} not installed yet (${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB). ${need.length === 1 ? 'It is' : 'They are'} downloaded once from the photos.jpeg repository on GitHub and kept on this computer; your photos are not sent anywhere.`, 'Download');
    if (!ok) return false;
    let done = 0;
    const total = need.reduce((a, m) => a + m.size, 0);
    if (!hooked && API.onModelProgress) { hooked = true; API.onModelProgress((p) => { if (ensure.cur && p.name === ensure.cur.name) UI.activity(`Downloading ${KINDS[ensure.kind].name}…`, (ensure.done + p.frac * ensure.cur.size) / ensure.total); }); }
    try {
      for (const m of need) {
        Object.assign(ensure, { cur: m, done, total, kind });
        UI.activity(`Downloading ${KINDS[kind].name}…`, done / total);
        await API.modelFetch(m.name);
        done += m.size;
      }
      return true;
    } catch (e) {
      UI.toast('The download did not finish: ' + (e && e.message || e), 'triangle-exclamation');
      return false;
    } finally { ensure.cur = null; UI.activity(''); }
  }

  /* ---------------- the models' thread ---------------- */
  let worker = null, seq = 0;
  const waiting = new Map();
  function thread() {
    if (!worker) {
      worker = new Worker(new URL('js/enhanceworker.js', location.href).href, { type: 'module' });
      worker.onmessage = (ev) => { const m = ev.data, w = waiting.get(m.id); if (!w) return; waiting.delete(m.id); if (m.error) w.reject(new Error(m.error)); else w.resolve(m); };
      worker.onerror = (ev) => {
        const err = new Error('The model could not be started: ' + (ev && ev.message || 'its thread failed to load'));
        for (const w of waiting.values()) w.reject(err);
        waiting.clear();
        try { worker.terminate(); } catch (_) { }
        worker = null;
      };
    }
    return worker;
  }
  const ask = (msg, transfer) => new Promise((resolve, reject) => { const id = ++seq; waiting.set(id, { resolve, reject }); thread().postMessage(Object.assign({ id }, msg), transfer || []); });
  /** Start afresh (the device was changed in Preferences). */
  function reset() { if (worker) { try { worker.terminate(); } catch (_) { } worker = null; } for (const w of waiting.values()) w.reject(new Error('stopped')); waiting.clear(); }
  /** Offered where the models can be downloaded and a graphics card is likely to run them (not on phones). */
  const available = () => !!(API.modelStatus && API.modelFetch && API.platform !== 'android');
  /** Give the graphics card's memory back (after a job). */
  function release() { if (worker) ask({ op: 'drop' }).catch(() => { }); }

  /* ---------------- a picture through a model, tile by tile ---------------- */
  /**
   * img: { width, height, data, channels (3 or 4), max (255 or 65535) } — sRGB-encoded.
   * Returns { width, height, data (same kind of array, same channels), backend, adapter, ms }.
   * o: { out: 1 | 2 | 4 (size of the result against the input; a 4× model is averaged down for 2),
   *      amount: 0…1 (denoise: how much of the model's result is taken), onProgress(f, text), signal }.
   */
  async function run(kind, img, o) {
    o = o || {};
    const K = KINDS[kind], W = img.width, H = img.height, C = img.channels || 4, max = img.max || 255, src = img.data;
    const S = K.scale, outS = K.scale === 1 ? 1 : (o.out || K.scale), down = S / outS;       // 4× model at 2×: average 2×2
    const OW = W * outS, OH = H * outS;
    const out = new src.constructor(OW * OH * C);
    if (C === 4) for (let i = 3; i < out.length; i += 4) out[i] = max;
    const T = K.tile, halo = K.halo, amount = o.amount == null ? 1 : o.amount;
    const cols = Math.ceil(W / T), rows = Math.ceil(H / T), total = cols * rows;
    let n = 0, backend = '', adapter = '';
    const t0 = performance.now(), dev = device();
    for (let ty = 0; ty < rows; ty++) for (let tx = 0; tx < cols; tx++) {
      if (o.signal && o.signal.cancelled) return null;
      // the tile, its surroundings (so that its edges are worked out with what lies beyond them), and padding to the size the model wants
      const cx0 = tx * T, cy0 = ty * T, cx1 = Math.min(W, cx0 + T), cy1 = Math.min(H, cy0 + T);
      const x0 = Math.max(0, cx0 - halo), y0 = Math.max(0, cy0 - halo), x1 = Math.min(W, cx1 + halo), y1 = Math.min(H, cy1 + halo);
      const tw0 = x1 - x0, th0 = y1 - y0, tw = Math.ceil(tw0 / K.mult) * K.mult, th = Math.ceil(th0 / K.mult) * K.mult, N = tw * th;
      const inp = new Float32Array(3 * N);
      for (let y = 0; y < th; y++) {
        const sy = y0 + Math.min(y, th0 - 1);
        for (let x = 0; x < tw; x++) {
          const q = (sy * W + x0 + Math.min(x, tw0 - 1)) * C, k = y * tw + x;
          inp[k] = src[q] / max; inp[N + k] = src[q + 1] / max; inp[2 * N + k] = src[q + 2] / max;
        }
      }
      const r = await ask({ file: K.file, input: inp, dims: [1, 3, th, tw], device: dev }, [inp.buffer]);
      backend = r.backend; adapter = r.adapter || adapter;
      const d = r.data, ow = r.dims[3], oh = r.dims[2], ON = ow * oh;
      if (ow !== tw * S || oh !== th * S) throw new Error(`The model gave ${ow} × ${oh} for a ${tw} × ${th} tile`);
      // the tile's own part of the result goes into the picture
      for (let y = cy0 * outS; y < cy1 * outS; y++) {
        for (let x = cx0 * outS; x < cx1 * outS; x++) {
          const q = (y * OW + x) * C;
          for (let c = 0; c < 3; c++) {
            let v;
            if (down === 1) v = d[c * ON + (y - y0 * outS) * ow + (x - x0 * outS)];
            else { const yy = (y - y0 * outS) * down, xx = (x - x0 * outS) * down, b = c * ON + yy * ow + xx; v = (d[b] + d[b + 1] + d[b + ow] + d[b + ow + 1]) / 4; }
            if (S === 1 && amount < 1) { const s0 = src[q + c] / max; v = s0 + (v - s0) * amount; }
            v = v * max;
            out[q + c] = v < 0 ? 0 : v > max ? max : v + 0.5;
          }
        }
      }
      n++;
      if (o.onProgress) o.onProgress(n / total, `${n} / ${total}`, { backend, adapter, ms: performance.now() - t0 });
    }
    return { width: OW, height: OH, data: out, channels: C, max, backend, adapter, ms: performance.now() - t0 };
  }

  global.PJ.Enhance = { KINDS, RUNTIME, missing, ensure, run, release, reset, available, device };
})(window);
