/* =====================================================================
 * photos.jpeg — Lytro light-field photos in the editor.
 *
 * A .lfr (Lytro Illum) or raw .lfp (first Lytro) file is developed by
 * js/lytroworker.js into an ordinary picture, focused where the photo's
 * settings say:
 *   settings.lf = { focus: −100…100 (0 = where the camera focused),
 *                   aperture: 10…100 (% of the lens opening),
 *                   mode: 0 focused there | 1 all in focus | 2 the depth map }
 * The two sliders are in Develop → Light Field. Changing them develops
 * the file again (the decoded sensor data stays in the worker, so that
 * takes well under a second); everything else in the editor then works
 * on the result as on any photo.
 * ===================================================================== */
(function (global) {
  'use strict';
  const EXT = new Set(['lfr', 'lfp']);
  const SLOPE = 0.2;                       // focus slider units → the worker's focus measure (±100 → ±20; in Lytro's Illum sample of keys in mid-air the ground is sharp near 30 and the keys near 70)
  const SCALE = 4;                         // output pixels per microlens: 2164 × 1503 from an Illum
  const is = (name) => EXT.has(String(name || '').split('.').pop().toLowerCase());
  const lf = (photo) => { const s = photo && photo.settings && photo.settings.lf; return { focus: Math.max(-100, Math.min(100, +(s && s.focus) || 0)), aperture: Math.max(10, Math.min(100, s && s.aperture != null ? +s.aperture : 100)), mode: s && (s.mode === 1 || s.mode === 2) ? s.mode : 0 }; };
  /** What a developed source was made with: when the photo's settings say otherwise, it is made again. */
  const sig = (photo) => { if (!is(photo && photo.name)) return undefined; const v = lf(photo); return v.mode === 2 ? 'depth' : v.mode === 1 ? 'all|' + v.aperture : v.focus + '|' + v.aperture; };

  let worker = null, seq = 0;
  const waiting = new Map();
  function post(msg, transfer) {
    if (!worker) {
      worker = new Worker(new URL('js/lytroworker.js', location.href).href);
      worker.onmessage = (ev) => {
        // the depth of a file is worked out once, which takes a few seconds: say so
        if (ev.data.progress != null) { if (global.PJ.UI && PJ.UI.activity) PJ.UI.activity(ev.data.progress < 1 ? 'Light field: working out depth…' : '', ev.data.progress < 1 ? ev.data.progress : 0); return; }
        const w = waiting.get(ev.data.id); if (!w) return; waiting.delete(ev.data.id); if (ev.data.error) w.reject(new Error(ev.data.error)); else w.resolve(ev.data); };
      worker.onerror = (ev) => { for (const w of waiting.values()) w.reject(new Error('The Lytro file could not be read' + (ev && ev.message ? ': ' + ev.message : ' (not enough memory?)'))); waiting.clear(); try { worker.terminate(); } catch (_) { } worker = null; };
    }
    return new Promise((resolve, reject) => { const id = ++seq; waiting.set(id, { resolve, reject }); worker.postMessage(Object.assign({ id, op: 'render' }, msg), transfer || []); });
  }
  /**
   * Develop the photo at its focus and aperture. getBytes: () => Promise<Uint8Array> — only called when the
   * worker does not already hold this file. Resolves to { pixels: { data, width, height }, exif, lfSig, info }.
   */
  async function develop(photo, getBytes) {
    const v = lf(photo), made = sig(photo), job = { key: photo.path, focus: v.focus * SLOPE, aperture: v.aperture / 100, scale: SCALE, mode: v.mode };
    let r = await post(job);
    if (r.need) { const bytes = await getBytes(); const copy = bytes.slice(); r = await post(Object.assign({ bytes: copy }, job), [copy.buffer]); }
    if (r.need) throw new Error('The Lytro file could not be read');
    const i = r.info || {};
    return {
      pixels: { data: r.rgba, width: r.width, height: r.height }, width: r.width, height: r.height, lfSig: made, info: i,
      exif: { make: i.make, model: i.model, iso: i.iso, exposureTime: i.exposureTime, fNumber: i.fNumber, focalLength: i.focalLength, captureTime: i.captureTime, orientation: 1 }
    };
  }
  /**
   * The focus slider value at which the thing at (x, y) — fractions of the picture's width and height — is sharp.
   * Needs the photo's depth, which the worker works out the first time (a few seconds; progress is shown).
   */
  async function focusAt(photo, x, y, getBytes) {
    const job = { op: 'depthAt', key: photo.path, x, y };
    let r = await post(job);
    if (r.need) { const bytes = await getBytes(); const copy = bytes.slice(); r = await post(Object.assign({ bytes: copy }, job), [copy.buffer]); }
    if (r.need || r.slope == null) throw new Error('The depth of this photo could not be worked out');
    return Math.max(-100, Math.min(100, Math.round(r.slope / SLOPE)));
  }
  function drop() { if (worker) worker.postMessage({ op: 'drop' }); }

  global.PJ.Lytro = { is, sig, lf, develop, focusAt, drop, EXT };
})(window);
