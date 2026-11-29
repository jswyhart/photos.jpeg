/* =====================================================================
 * photos.jpeg — Time-lapse: a run of photos becomes a video.
 *
 * Each photo is rendered with its own Develop settings (the same render an
 * export makes), fitted into the frame, and handed to the video encoder
 * that graded clips use (video/vexport.js). Photos go in capture order.
 * ===================================================================== */
(function (global) {
  'use strict';
  const UI = PJ.UI, Cat = PJ.Catalog, E = PJ.Engine, API = PJ.API, Dec = PJ.Decode, P = PJ.Pipeline;
  const { h, icon } = UI;

  const SHAPES = { '16:9': 16 / 9, '3:2': 3 / 2, '4:3': 4 / 3, '1:1': 1, '9:16': 9 / 16 };
  const DEFAULTS = { fps: 24, hold: 1, size: '1080', shape: '16:9', fill: 'fill', vcodec: 'avc', vquality: 'high', folder: '', add: true, reveal: true };

  /** The photos a time-lapse is made of, in the order they were taken. */
  function ordered(photos) {
    return photos.filter(p => p.kind !== 'video' && !p.missing && !p._unreadable)
      .sort((a, b) => String(a.captureTime || '').localeCompare(String(b.captureTime || '')) || String(a.name).localeCompare(String(b.name), undefined, { numeric: true }));
  }
  /** A photo's size as it comes out of Develop (crop and rotation applied). */
  function outSize(p) {
    const g = P.buildGeometry(p.settings, p.width || 4000, p.height || 3000);
    return [g.outW, g.outH];
  }
  /** The video frame: o.size is its short edge, o.shape its proportions ('photo' = the first photo's). Even numbers, as encoders want. */
  function frameSize(o, first) {
    const [pw, ph] = first ? outSize(first) : [3, 2];
    const ratio = o.shape === 'photo' ? pw / ph : (SHAPES[o.shape] || 16 / 9), short = Math.max(144, +o.size || 1080);
    let w = ratio >= 1 ? short * ratio : short, hgt = ratio >= 1 ? short : short / ratio;
    w = Math.round(w); hgt = Math.round(hgt);
    return [w - (w % 2), hgt - (hgt % 2)];
  }
  /** Draw a picture into the frame: 'fill' covers it (the overhang is cut off), 'fit' shows all of it on black. */
  function place(ctx, pic, W, H, mode) {
    const s = mode === 'fit' ? Math.min(W / pic.width, H / pic.height) : Math.max(W / pic.width, H / pic.height);
    const w = pic.width * s, hgt = pic.height * s;
    ctx.fillStyle = '#000'; ctx.fillRect(0, 0, W, H);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(pic, (W - w) / 2, (H - hgt) / 2, w, hgt);
  }

  /**
   * Make the video. o: DEFAULTS; onProgress(fraction, text); signal: { cancelled }.
   * Returns { path, frames, photos, seconds, warnings } or null when the file was skipped or it was cancelled.
   */
  async function make(photos, o, onProgress, signal) {
    const list = ordered(photos);
    if (list.length < 2) throw new Error('A time-lapse needs at least two photos');
    if (!PJ.VExport || !PJ.VExport.hasWebCodecs()) throw new Error('This system has no video encoder the app can use');
    const [W, H] = frameSize(o, list[0]);
    const hold = Math.max(1, Math.round(+o.hold || 1)), fps = +o.fps || 24, total = list.length * hold;
    const frame = Dec.makeCanvas(W, H), ctx = frame.getContext('2d');
    const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
    const path = API.joinPath(o.folder, `timelapse-${stamp}.mp4`);
    const skipped = [];
    let at = -1, drawn = false;
    const next = async (i) => {
      if (i >= total) return null;
      const k = Math.floor(i / hold);
      if (k !== at) {
        at = k;
        const p = list[k];
        try {
          const res = await E.renderFull(p, p.settings, null, {});
          place(ctx, E.toCanvas(Object.assign({}, res, { space: 'srgb' })), W, H, o.fill);
          drawn = true;
        } catch (e) {
          // a photo that cannot be opened keeps the frame before it, so the video keeps its length
          console.warn('time-lapse: skipped', p.name, e);
          skipped.push(Cat.displayName(p));
          if (!drawn) { ctx.fillStyle = '#000'; ctx.fillRect(0, 0, W, H); }
        }
        E.dropFull();
        onProgress && onProgress(k / list.length, `Photo ${k + 1} / ${list.length}`);
      }
      return frame;
    };
    const r = await PJ.VExport.encodeFrames(path, { vcodec: o.vcodec, vquality: o.vquality, width: W, height: H, fps, conflict: 'unique' }, next, signal);
    if (!r) return null;
    const warnings = r.warnings.slice();
    if (skipped.length) warnings.push(`${skipped.length} photo${skipped.length === 1 ? '' : 's'} could not be opened and ${skipped.length === 1 ? 'was' : 'were'} left out: ${skipped.slice(0, 3).join(', ')}${skipped.length > 3 ? '…' : ''}`);
    return { path: r.path, frames: r.frames, photos: list.length, seconds: r.frames / fps, width: W, height: H, warnings };
  }

  async function open(photos) {
    const list = ordered(photos);
    if (list.length < 2) return UI.toast('Select the photos of the time-lapse first (two or more)', 'circle-info');
    if (!PJ.VExport || !PJ.VExport.hasWebCodecs() || !API.openWrite) return UI.toast('This system has no video encoder the app can use', 'triangle-exclamation');
    const o = Object.assign({}, DEFAULTS, Cat.pref('timelapse.last', {}));
    if (!o.folder) o.folder = (Cat.pref('export.last', {}) || {}).folder || await API.defaultExportDir();
    const field = (label, el) => h('label', { class: 'field' }, h('span', null, label), el);
    const note = h('div', { class: 'muted', style: { marginTop: '10px' } });
    const sel = (key, opts) => {
      const s = h('select', null, opts.map(([v, l]) => h('option', { value: v }, l)));
      s.value = String(o[key]);
      s.addEventListener('change', () => { o[key] = s.value; refresh(); });
      return s;
    };
    const folderLabel = h('span', { class: 'mono', style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1, color: 'var(--text-2)' } });
    const choose = h('button', { class: 'btn sm' }, icon('folder-open'), 'Choose…');
    choose.addEventListener('click', async () => { const d = await API.chooseDirectory(o.folder); if (d) { o.folder = d; refresh(); } });
    function refresh() {
      const [W, H] = frameSize(o, list[0]), frames = list.length * Math.max(1, +o.hold || 1), secs = frames / (+o.fps || 24);
      folderLabel.textContent = o.folder; folderLabel.title = o.folder;
      note.textContent = `${list.length} photos → ${secs < 10 ? secs.toFixed(1) : Math.round(secs)} s of video, ${W} × ${H} at ${o.fps} frames a second. Each photo is used with its Develop settings, in the order they were taken.`;
    }
    const body = h('div', null,
      h('div', { class: 'form-grid' },
        field('Frames a second', sel('fps', [['24', '24'], ['25', '25'], ['30', '30'], ['60', '60']])),
        field('Each photo stays for', sel('hold', [['1', '1 frame'], ['2', '2 frames'], ['3', '3 frames'], ['4', '4 frames'], ['6', '6 frames'], ['12', '12 frames'], ['24', '24 frames']])),
        field('Size', sel('size', [['2160', '2160p (4K)'], ['1440', '1440p'], ['1080', '1080p'], ['720', '720p']])),
        field('Shape', sel('shape', [['16:9', '16:9 (wide screen)'], ['photo', 'The photos\' own shape'], ['3:2', '3:2'], ['4:3', '4:3'], ['1:1', 'Square'], ['9:16', '9:16 (upright)']])),
        field('When a photo has another shape', sel('fill', [['fill', 'Fill the frame (the edges are cut off)'], ['fit', 'Show all of it (black bars)']])),
        field('Codec', sel('vcodec', [['avc', 'H.264 (most compatible)'], ['hevc', 'HEVC / H.265 (smaller files)']])),
        field('Quality', sel('vquality', [['high', 'High'], ['medium', 'Medium'], ['low', 'Small file']])),
        h('div', { class: 'field' }, h('span', null, 'Folder'), h('div', { class: 'row' }, folderLabel, choose))),
      h('div', { class: 'row', style: { gap: '18px', marginTop: '8px' } },
        UI.checkbox('Add the video to the catalog', o.add, (v) => { o.add = v; }).el,
        UI.checkbox('Show it in the file manager', o.reveal, (v) => { o.reveal = v; }).el),
      note);
    refresh();
    UI.modal({
      title: `Time-lapse from ${list.length} photos`, icon: 'film', wide: true, body,
      buttons: [{ label: 'Cancel' }, { label: 'Make video', primary: true, icon: 'film', onClick: () => { Cat.setPref('timelapse.last', o); run(list, o); } }]
    });
  }

  async function run(list, o) {
    const signal = { cancelled: false };
    const bar = h('i', { style: { width: '0%' } }), text = h('div', { class: 'muted' }, 'Preparing…');
    const m = UI.modal({
      title: 'Making the time-lapse', icon: 'film', sticky: true,
      body: h('div', null, text, h('div', { class: 'progress', style: { marginTop: '8px' } }, bar)),
      buttons: [{ label: 'Cancel', onClick: () => { signal.cancelled = true; text.textContent = 'Stopping…'; return false; } }]
    });
    try {
      const r = await make(list, o, (f, t) => { bar.style.width = Math.round(f * 100) + '%'; if (!signal.cancelled) text.textContent = t; UI.activity('Time-lapse: ' + t, f); }, signal);
      UI.activity(''); m.close();
      if (!r) return UI.toast(signal.cancelled ? 'Time-lapse cancelled — nothing was kept' : 'The time-lapse was not written', 'circle-info');
      UI.toast(`Time-lapse made: ${r.photos} photos, ${r.seconds < 10 ? r.seconds.toFixed(1) : Math.round(r.seconds)} s`, 'film');
      if (r.warnings.length) setTimeout(() => UI.toast(r.warnings.join(' · '), 'circle-info'), 2600);
      if (o.add && API.scanPaths) {
        try { const d = await API.scanPaths([r.path]); Cat.addPhotos(d).forEach(p => E.queueThumb(p)); if (PJ.App) PJ.App.refresh(); }
        catch (e) { console.warn('time-lapse: adding to the catalog', e); }
      }
      if (o.reveal && API.showInFolder) API.showInFolder(r.path);
      return r;
    } catch (e) {
      UI.activity(''); m.close();
      console.error('time-lapse failed', e);
      UI.toast('The time-lapse could not be made: ' + (e && e.message || e), 'triangle-exclamation');
    }
  }

  global.PJ.Timelapse = { open, make, frameSize, ordered, DEFAULTS };
})(window);
