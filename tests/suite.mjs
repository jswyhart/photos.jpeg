// photos.jpeg — test suite. Started by tests/run.ps1, which launches the app on a scratch
// catalog and passes its debugging port. Each test runs code inside the editor and checks
// what comes back. Exit code 0 = everything passed.
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
const port = process.env.PJ_TEST_PORT || 9344, media = process.env.PJ_TEST_MEDIA, outDir = process.env.PJ_TEST_OUT;
const filter = (process.env.PJ_TEST_FILTER || '').toLowerCase(), phase = process.argv[2] || 'main';

const nap = (ms) => new Promise(r => setTimeout(r, ms));
let page, closePage = () => { };
if (process.env.PJ_TEST_TRANSPORT === 'http') {
  // macOS (tests/run.sh): WKWebView has no debugging port, so the app itself answers on the port (mac/Sources/TestSupport.swift)
  const base = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let i = 0; i < 120 && !ready; i++) {
    try { ready = (await (await fetch(base + '/ready')).json()).ready === true; } catch (_) { }
    if (!ready) await nap(500);
  }
  if (!ready) { console.log('The app did not open the editor within a minute'); process.exit(1); }
  /** Run a function inside the editor and return its (JSON) result. */
  page = async (fn, ...args) => {
    const body = `const v = await (${fn.toString()})(...${JSON.stringify(args)}); return v === undefined ? null : JSON.stringify(v);`;
    const r = await (await fetch(base + '/eval', { method: 'POST', body })).json();
    if (!r.ok) throw new Error(r.error || 'the editor did not answer');
    return r.value == null ? undefined : JSON.parse(r.value);
  };
} else {
  // Windows (tests/run.ps1): the editor's own page, once it is there: on a busy computer the window can still be on
  // its first, empty page when the debugging port already answers.
  let target = null;
  for (let i = 0; i < 120 && !target; i++) {
    try { target = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find(t => t.type === 'page' && /index\.html/.test(t.url)); } catch (_) { }
    if (!target) await nap(500);
  }
  if (!target) { console.log('The app did not open the editor within a minute'); process.exit(1); }
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  let seq = 0; const waits = new Map();
  ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && waits.has(m.id)) { waits.get(m.id)(m); waits.delete(m.id); } };
  await new Promise(r => ws.onopen = r);
  const send = (method, params = {}) => new Promise(r => { const i = ++seq; waits.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
  /** Run a function inside the editor and return its (JSON) result. */
  page = async (fn, ...args) => {
    const r = await send('Runtime.evaluate', { expression: `(${fn.toString()})(...${JSON.stringify(args)})`, awaitPromise: true, returnByValue: true });
    if (r.result.exceptionDetails) throw new Error((r.result.exceptionDetails.exception && r.result.exceptionDetails.exception.description) || r.result.exceptionDetails.text);
    return r.result.result.value;
  };
  closePage = () => ws.close();
}
for (let i = 0; i < 120; i++) {      // … and the editor in it, started
  let up = false;
  try { up = await page(() => typeof PJ === 'object' && !!PJ.App && document.readyState === 'complete'); } catch (_) { }
  if (up === true) break;
  await nap(500);
}
const platform = await page(() => PJ.API.platform);
const assert = (cond, what) => { if (!cond) throw new Error(what); };
const near = (a, b, tol, what) => assert(Math.abs(a - b) <= tol, `${what}: expected about ${b}, got ${a}`);

// A made-up release for the update test: the app is started with this address as its update address (tests/run.ps1).
const fakeSetup = Buffer.alloc(700000, 7), release = { manifest: null };
const updates = createServer((req, res) => {
  if (req.url.startsWith('/update.json') && release.manifest) { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(release.manifest)); }
  else if (req.url.startsWith('/setup.bin')) { res.writeHead(200, { 'Content-Length': fakeSetup.length }); res.end(fakeSetup); }
  else { res.writeHead(404); res.end(); }
});
updates.on('error', () => { });
updates.listen(+port + 2, '127.0.0.1'); updates.unref();

const tests = [];
const test = (name, fn, when = 'main') => tests.push({ name, fn, when });

// the editor reports its own errors here; any that appear during a test fail it ("ResizeObserver loop…" is a notice,
// not a fault: a layout pass the browser put off by a frame)
await page(() => { if (!window.__testErrors) { window.__testErrors = []; window.addEventListener('error', e => { if (!/^ResizeObserver loop/.test(e.message)) window.__testErrors.push(e.message); }); window.addEventListener('unhandledrejection', e => window.__testErrors.push(String(e.reason && e.reason.message || e.reason))); } });

test('app starts isolated, with workers and GPU', async () => {
  const s = await page(() => ({ platform: PJ.API.platform, iso: crossOriginIsolated, shared: PJ.Pipeline.SHARED, workers: PJ.Engine.pool.workers.length, gpu: PJ.Engine.gpuReady(), version: PJ.API.appVersion }));
  // WKWebView does not isolate a page served from the app's own scheme, so the Mac app runs without shared memory
  assert(s.platform === 'macos' || (s.platform === 'windows' && s.iso && s.shared), 'not cross-origin isolated: ' + JSON.stringify(s));
  assert(s.workers >= 2, 'no worker pool');
  return `${s.workers} workers, ${s.shared ? 'shared memory' : 'no shared memory'}, GPU previews ${s.gpu ? 'on' : 'off'}, version ${s.version}`;
});

test('import the test media', async () => {
  const r = await page(async (dir) => {
    // a camera card in the computer would ask to be imported and block the tests that check for dialogs: not here
    PJ.Catalog.setPref('import.detectCards', false);
    for (const b of document.querySelectorAll('.modal-back button')) if (/Not now/.test(b.textContent)) b.click();
    const descs = await PJ.API.scanPaths([dir]);
    PJ.Catalog.addPhotos(descs).forEach(p => PJ.Engine.queueThumb(p));
    PJ.App.library.setSource('all'); PJ.App.refresh();
    for (let i = 0; i < 300; i++) { await new Promise(r => setTimeout(r, 100)); if (PJ.Catalog.state.photos.every(p => p.thumbV || p.missing)) break; }
    return PJ.Catalog.state.photos.map(p => ({ name: p.name, kind: p.kind, thumb: p.thumbV, missing: !!p.missing, w: p.width }));
  }, media);
  assert(r.length >= 3, 'nothing imported');
  const bad = r.filter(p => p.missing || !p.thumb);
  assert(!bad.length, 'no thumbnail for: ' + bad.map(p => p.name).join(', '));
  return `${r.length} items, all with thumbnails`;
});

test('every item opens in Develop', async () => {
  const r = await page(async () => {
    const App = PJ.App, V = App.viewer, out = [];
    App.setModule('develop');
    for (const p of PJ.Catalog.state.photos) {
      App.selectIds([p.id]);
      let ok = false;
      for (let i = 0; i < 300; i++) { await new Promise(r => setTimeout(r, 50)); const a = V.st.after; if (V.st.photo === p && a && a.level === 'proxy' && !V.st.busy) { ok = true; break; } }
      out.push({ name: p.name, ok });
    }
    App.setModule('library');
    return out;
  });
  const bad = r.filter(x => !x.ok);
  assert(!bad.length, 'did not render: ' + bad.map(x => x.name).join(', '));
  return `${r.length} rendered`;
});

test('edit, undo, redo', async () => {
  const r = await page(() => {
    const Cat = PJ.Catalog, p = Cat.state.photos.find(x => x.name === 'gradient.jpg'), h0 = p.history.length;
    p.settings.exposure = 0.7; p.settings.contrast = 20; Cat.commit(p, 'Test edit');
    const after = p.settings.exposure; Cat.undo(p); const undone = p.settings.exposure; Cat.redo(p);
    const redone = p.settings.exposure; Cat.undo(p);
    return { added: p.history.length - h0, after, undone, redone };
  });
  assert(r.added === 1 && r.after === 0.7 && r.undone === 0 && r.redone === 0.7, JSON.stringify(r));
});

test('GPU preview matches the CPU render', async () => {
  const r = await page(async () => {
    const E = PJ.Engine, p = PJ.Catalog.state.photos.find(x => x.name === 'gradient.jpg');
    await E.ensureSource(p);
    const s = JSON.parse(JSON.stringify(p.settings)); s.exposure = 0.5; s.contrast = 25; s.vibrance = 30; s.lens.distortion = 15; s.transform.vertical = 12;
    const g = E.renderGPU(p, s, {}); if (!g) return { skipped: true };
    const c = await E.render(p, s, 'proxy', {}, 0);
    const px = (cv) => { const t = document.createElement('canvas'); t.width = cv.width; t.height = cv.height; const x = t.getContext('2d', { willReadFrequently: true }); x.drawImage(cv, 0, 0); return x.getImageData(0, 0, cv.width, cv.height).data; };
    const a = px(E.toCanvas(c)), b = px(g.canvas); let sum = 0, n = 0;
    for (let i = 0; i < a.length; i += 44) { sum += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]); n += 3; }
    return { mean: sum / n, same: c.width === g.width && c.height === g.height };
  });
  if (r.skipped) return 'skipped (no hardware WebGL 2)';
  assert(r.same, 'sizes differ'); assert(r.mean < 1.5, `renders differ by ${r.mean.toFixed(2)} levels on average`);
  return `mean difference ${r.mean.toFixed(2)} of 255`;
});

test('export: JPEG, PNG, WebP, TIFF 8 and 16 bit, colour profiles', async () => {
  const r = await page(async (dir) => {
    const A = PJ.API, X = PJ.Exporter, p = PJ.Catalog.state.photos.find(x => x.name === 'gradient.jpg'), out = {};
    const exp = async (o) => (await X.exportPhotos([p], Object.assign({}, X.DEFAULTS, { dest: 'choose', folder: dir, reveal: false, conflict: 'overwrite' }, o)))[0];
    const has = (b, t) => { const k = Array.from(t, c => c.charCodeAt(0)); outer: for (let i = 0; i < Math.min(b.length, 150000) - k.length; i++) { for (let j = 0; j < k.length; j++) if (b[i + j] !== k[j]) continue outer; return true; } return false; };
    for (const fmt of ['jpeg', 'png', 'webp']) {
      const e = await exp({ format: fmt, template: 'x-' + fmt, resize: 'long', long: 1000 });
      if (!e.ok) { out[fmt] = e.error; continue; }
      const b = await A.readFile(e.path), bm = await createImageBitmap(new Blob([b]));
      out[fmt] = { w: bm.width, h: bm.height, icc: fmt === 'jpeg' ? has(b, 'ICC_PROFILE') : fmt === 'png' ? has(b, 'iCCP') : null };
    }
    const t8 = await exp({ format: 'tiff', tiffBits: 8, template: 'x-t8' }), t16 = await exp({ format: 'tiff', tiffBits: 16, template: 'x-t16' });
    out.t8 = t8.ok ? await A.fileSize(t8.path) : t8.error; out.t16 = t16.ok ? await A.fileSize(t16.path) : t16.error;
    const p3 = await exp({ format: 'jpeg', colorSpace: 'p3', quality: 95, template: 'x-p3', resize: 'long', long: 1000 }), ref = await exp({ format: 'jpeg', quality: 95, template: 'x-ref', resize: 'long', long: 1000 });
    const mean = async (path) => { const bm = await createImageBitmap(new Blob([await A.readFile(path)])); const c = new OffscreenCanvas(32, 32), x = c.getContext('2d', { willReadFrequently: true }); x.drawImage(bm, 0, 0, 32, 32); const d = x.getImageData(0, 0, 32, 32).data; let s = 0; for (let i = 0; i < d.length; i += 4) s += d[i] + d[i + 1] + d[i + 2]; return s / (d.length / 4 * 3); };
    out.p3Shift = Math.abs(await mean(p3.path) - await mean(ref.path));
    return out;
  }, outDir);
  // the Mac's web view cannot write WebP: there the export has to say so instead of writing something else
  if (platform === 'macos' && typeof r.webp === 'string') { assert(/WEBP.*supported/i.test(r.webp), 'webp: ' + r.webp); delete r.webp; }
  for (const f of ['jpeg', 'png', 'webp']) { if (!(f in r)) continue; assert(typeof r[f] === 'object', `${f}: ${r[f]}`); assert(r[f].w === 1000, `${f} is ${r[f].w} wide, expected 1000`); }
  assert(r.jpeg.icc && r.png.icc, 'colour profile missing');
  near(r.t8, 3000 * 2000 * 3, 5000, '8-bit TIFF size'); near(r.t16, 3000 * 2000 * 6, 5000, '16-bit TIFF size');
  assert(r.p3Shift < 3, `Display P3 export is ${r.p3Shift.toFixed(1)} levels off after colour management`);
});

test('export: EXIF is written for sources without a JPEG header', async () => {
  const r = await page(() => {
    const app1 = PJ.Exporter.buildExifApp1({ exif: { make: 'TestCam', model: 'T-1', lens: 'Test 35mm f/2', iso: 800, exposureTime: 1 / 125, fNumber: 2.8, focalLength: 35, captureTime: '2026-05-04T10:20:30', gps: { lat: 48.5, lon: -122.25 } } });
    const jpeg = new Uint8Array(4 + app1.length); jpeg.set([0xff, 0xd8]); jpeg.set(app1, 2); jpeg.set([0xff, 0xd9], 2 + app1.length);
    return PJ.Decode.parseExif(jpeg);
  });
  assert(r.make === 'TestCam' && r.model === 'T-1' && r.iso === 800 && r.focalLength === 35 && r.captureTime === '2026-05-04T10:20:30', JSON.stringify(r));
  near(r.exposureTime, 1 / 125, 1e-6, 'exposure time'); near(r.gps.lat, 48.5, 1e-3, 'latitude'); near(r.gps.lon, -122.25, 1e-3, 'longitude');
});

test('video: H.264 and HEVC export are valid MP4 files', async () => {
  const r = await page(async (dir) => {
    const A = PJ.API, X = PJ.Exporter, p = PJ.Catalog.state.photos.find(x => x.name === 'clip.mp4'), out = {};
    if (!p) return { skipped: true };
    for (const codec of ['avc', 'hevc']) {
      const e = (await X.exportPhotos([p], Object.assign({}, X.DEFAULTS, { dest: 'choose', folder: dir, reveal: false, conflict: 'overwrite', vcodec: codec, template: 'v-' + codec })))[0];
      if (!e.ok) { out[codec] = { error: e.error }; continue; }
      const m = await PJ.MP4.demux(await PJ.Video.reader(e.path));
      out[codec] = { codec: m.video.codec, frames: m.video.frameCount, audio: !!m.audio, warnings: e.warnings };
    }
    return out;
  }, outDir);
  if (r.skipped) return 'skipped (no ffmpeg to make the test clip)';
  assert(r.avc.codec && r.avc.codec.startsWith('avc1') && r.avc.frames === 90 && r.avc.audio, 'H.264: ' + JSON.stringify(r.avc));
  assert(r.hevc.codec && (r.hevc.codec.startsWith('hvc1') || r.hevc.codec.startsWith('avc1')) && r.hevc.frames === 90, 'HEVC: ' + JSON.stringify(r.hevc));
  return `H.264 ${r.avc.frames} frames with sound; second export ${r.hevc.codec.slice(0, 4)}`;
});

test('video: ProRes and MKV go through optimized media', async () => {
  const r = await page(async () => {
    const caps = await PJ.API.videoTool('capabilities'); if (!caps.ffmpeg) return { skipped: true };
    const out = {};
    for (const name of ['prores.mov', 'clip.mkv']) { const p = PJ.Catalog.state.photos.find(x => x.name === name); if (!p) return { skipped: true }; out[name] = { w: p.width, proxy: !!(p.video && p.video.proxy), missing: !!p.missing }; }
    out.encoder = (await PJ.API.videoTool('capabilities')).encoder;
    return out;
  });
  if (r.skipped) return 'skipped (no ffmpeg)';
  assert(r['prores.mov'].w === 1280 && r['prores.mov'].proxy && !r['prores.mov'].missing, 'ProRes: ' + JSON.stringify(r['prores.mov']));
  assert(r['clip.mkv'].w === 1280 && !r['clip.mkv'].missing, 'MKV: ' + JSON.stringify(r['clip.mkv']));
  return `encoder: ${r.encoder}`;
});

test('lens database: lookup, distortion, vignetting, chromatic aberration', async () => {
  const r = await page(async () => {
    const L = PJ.Lens, T = L._test, db = await L.database();
    const hit = T.findLens(db, { make: 'NIKON CORPORATION', model: 'NIKON 1 J1', lens: '1 NIKKOR VR 10-30mm f/3.5-5.6', focalLength: 10, fNumber: 3.5 });
    const canon = T.findLens(db, { make: 'Canon', model: 'Canon EOS 5D Mark III', lens: 'EF24-70mm f/2.8L USM', focalLength: 24, fNumber: 2.8 });
    return {
      lenses: db.lenses.length, j1: hit && hit.lens.m, d: hit && T.distortionAt(hit.lens, 10, hit.camera[3]), t: hit && T.tcaAt(hit.lens, 10, hit.camera[3]),
      canon: canon && canon.lens.m, v: canon && T.vignettingAt(canon.lens, 24, 2.8, canon.camera[3]), none: !!T.findLens(db, { make: 'X', model: 'Y', lens: 'No Such 12-99mm f/9', focalLength: 20 })
    };
  });
  assert(r.lenses > 1000, 'database not loaded'); assert(r.j1 === '1 Nikkor VR 10-30mm f/3.5-5.6', 'wrong lens: ' + r.j1);
  near(r.d.pr, 0.5547, 0.001, 'distortion unit radius'); assert(r.d.p2 < 0, 'barrel distortion expected at 10 mm'); assert(r.t && r.t.tvr > 1, 'no chromatic aberration data');
  assert(r.canon === 'Canon EF 24-70mm f/2.8L USM' && r.v && r.v.v1 < 0, 'Canon lens or its vignetting not found'); assert(!r.none, 'an unknown lens matched something');
});

test('lens profile: both renderers agree, no empty border', async () => {
  const r = await page(async () => {
    const E = PJ.Engine, P = PJ.Pipeline, p = PJ.Catalog.state.photos.find(x => x.name === 'gradient.jpg');
    await E.ensureSource(p);
    const s = P.defaultSettings(); Object.assign(s.lens, { pr: 0.5547, p1: 0.0099, p2: -0.0271, p3: 0.006, vq: 1, v1: -0.6, v2: 0.1, v3: 0, tr: 0.5547, tvr: 1.003, tvb: 0.998 });
    s.transform.scale = PJ.Lens._test.fillScale(s.lens, 1.5);
    const c = await E.render(p, s, 'proxy', {}, 0), g = E.renderGPU(p, s, {});
    const d = c.data; let bg = 0; for (let x = 0; x < c.width; x += 3) for (const y of [0, c.height - 1]) { const i = (y * c.width + x) * 4; if (Math.abs(d[i] - 28) < 2 && Math.abs(d[i + 1] - 28) < 2 && Math.abs(d[i + 2] - 28) < 2) bg++; }
    if (!g) return { bg, skipped: true };
    const t = document.createElement('canvas'); t.width = g.width; t.height = g.height; const x = t.getContext('2d', { willReadFrequently: true }); x.drawImage(g.canvas, 0, 0); const b = x.getImageData(0, 0, g.width, g.height).data;
    let sum = 0, n = 0; for (let i = 0; i < d.length; i += 44) { sum += Math.abs(d[i] - b[i]) + Math.abs(d[i + 1] - b[i + 1]) + Math.abs(d[i + 2] - b[i + 2]); n += 3; }
    return { bg, mean: sum / n };
  });
  assert(r.bg === 0, `${r.bg} background pixels along the edges`);
  if (!r.skipped) assert(r.mean < 1.5, `renderers differ by ${r.mean.toFixed(2)}`);
});

test('auto upright straightens a tilted building', async () => {
  const r = await page(async () => {
    const E = PJ.Engine, P = PJ.Pipeline, U = PJ.Upright, p = PJ.Catalog.state.photos.find(x => x.name === 'building.jpg');
    await E.ensureSource(p);
    const s = P.defaultSettings(); s.transform.vertical = 28; s.transform.rotate = 2; s.transform.scale = 130;
    const tilted = await E.render(p, s, 'draft', {}, 0);
    const before = U._test.fitConvergence(U._test.findVerticals(tilted).lines, tilted.width);
    const straight = await E.render(p, P.defaultSettings(), 'draft', {}, 0);
    const after = U._test.fitConvergence(U._test.findVerticals(straight).lines, straight.width);
    const half = Math.max(tilted.width, tilted.height) / 2;
    return { before: before && before.a * half, lean: before && Math.atan(before.b) * 180 / Math.PI, after: after && after.a * half, lines: before && before.n };
  });
  assert(r.lines >= 8, 'too few lines found'); assert(Math.abs(r.before) > 0.05, 'convergence not detected');
  near(Math.abs(r.lean), 2, 0.4, 'lean of the tilted building, in degrees'); assert(Math.abs(r.after) < 0.01, `the straight building measured as converging (${r.after})`);
});

test('Sky mask: found, stored outside the settings, same on both renderers', async () => {
  const r = await page(async () => {
    const E = PJ.Engine, P = PJ.Pipeline, M = PJ.AIMask, p = PJ.Catalog.state.photos.find(x => x.name === 'building.jpg');
    if (!M) return { skipped: true };
    await E.ensureSource(p);
    let fields;
    try { fields = await M.create(p, 'sky'); } catch (e) { return { error: e.message }; }
    const map = P.getMaskMap(fields.map.id); let sum = 0, top = 0, bottom = 0;
    for (let i = 0; i < map.data.length; i++) { sum += map.data[i]; if (i < map.data.length * 0.1) top += map.data[i]; if (i > map.data.length * 0.9) bottom += map.data[i]; }
    const s = P.defaultSettings();
    s.masks = [Object.assign({ id: 'mk_test', type: 'brush', name: 'Sky', visible: true, invert: false, amount: 100, lumMin: 0, lumMax: 100, lumSmooth: 20, adj: P.defaultLocalAdj(), dabs: [] }, fields)];
    s.masks[0].adj.exposure = -1.5;
    const c = await E.render(p, s, 'proxy', {}, 0), plain = await E.render(p, P.defaultSettings(), 'proxy', {}, 0), g = E.renderGPU(p, s, {});
    let changed = 0, n = 0, diff = 0, gp = null;
    if (g) { const t = document.createElement('canvas'); t.width = g.width; t.height = g.height; const x = t.getContext('2d', { willReadFrequently: true }); x.drawImage(g.canvas, 0, 0); gp = x.getImageData(0, 0, g.width, g.height).data; }
    for (let i = 0; i < c.data.length; i += 44) { n++; if (Math.abs(c.data[i] - plain.data[i]) > 8) changed++; if (gp) diff += Math.abs(c.data[i] - gp[i]) + Math.abs(c.data[i + 1] - gp[i + 1]) + Math.abs(c.data[i + 2] - gp[i + 2]); }
    const disk = await fetch(PJ.API.thumbUrl('mm_' + fields.map.id, 1));
    const centre = map.data[(map.h >> 1) * map.w + (map.w >> 1)] / 255;
    return { centre, cover: sum / map.data.length / 255, top: top / (map.data.length * 0.1) / 255, bottom: bottom / (map.data.length * 0.1) / 255, settingsBytes: JSON.stringify(s.masks).length, darkened: changed / n, gpuDiff: gp ? diff / n / 3 : null, onDisk: disk.ok };
  });
  if (r.skipped) return 'skipped';
  assert(!r.error, r.error);
  assert(r.cover > 0.1 && r.cover < 0.7, `sky covers ${(r.cover * 100).toFixed(0)}% of the building picture`);
  // the test picture is a building against a plain sky: sky along the top and down both sides, none on the building
  assert(r.top > 0.8 && r.centre < 0.2, `sky should be along the top and not on the building (top ${r.top.toFixed(2)}, middle ${r.centre.toFixed(2)})`);
  assert(r.settingsBytes < 2000, `the mask adds ${r.settingsBytes} bytes to the settings`);
  assert(r.darkened > 0.08, 'the mask had no effect on the render'); assert(r.onDisk, 'the mask map was not stored');
  if (r.gpuDiff !== null) assert(r.gpuDiff < 1.5, `renderers differ by ${r.gpuDiff.toFixed(2)}`);
  return `sky covers ${(r.cover * 100).toFixed(0)}%`;
});

test('noise reduction removes noise and keeps edges', async () => {
  const r = await page(() => {
    // a flat grey field with a hard edge down the middle, plus noise of a known strength
    const P = PJ.Pipeline, w = 256, h = 256, clean = new Float32Array(w * h), noisy = new Float32Array(w * h);
    let seed = 7; const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
    for (let i = 0; i < w * h; i++) { clean[i] = (i % w) < w / 2 ? 0.3 : 0.6; noisy[i] = clean[i] + (rnd() + rnd() + rnd() - 1.5) * 0.06; }
    const out = P.waveletDenoise(noisy, w, h, 0.5, 0.5, 1);
    const err = (a) => { let s = 0; for (let i = 0; i < a.length; i++) s += (a[i] - clean[i]) ** 2; return Math.sqrt(s / a.length); };
    // the edge: the step between the two columns either side of the middle
    let step = 0; for (let y = 0; y < h; y++) step += out[y * w + w / 2 + 1] - out[y * w + w / 2 - 2]; step /= h;
    return { before: err(noisy), after: err(out), step };
  });
  assert(r.after < r.before * 0.5, `noise went from ${r.before.toFixed(4)} to only ${r.after.toFixed(4)}`);
  // at this strength a hard edge keeps at least five sixths of its contrast one pixel either side (a blur of the same strength keeps about half)
  assert(r.step > 0.25, `the edge was softened: a step of 0.30 became ${r.step.toFixed(3)}`);
  return `noise ${r.before.toFixed(3)} → ${r.after.toFixed(3)}, edge step ${r.step.toFixed(2)} of 0.30`;
});

test('masks: colour range and intersect / subtract, same on both renderers', async () => {
  const r = await page(async () => {
    const E = PJ.Engine, P = PJ.Pipeline, Cat = PJ.Catalog, p = Cat.state.photos.find(x => x.name === 'gradient.jpg');
    await E.ensureSource(p);
    const px = (cv) => { const t = document.createElement('canvas'); t.width = cv.width; t.height = cv.height; const x = t.getContext('2d', { willReadFrequently: true }); x.drawImage(cv, 0, 0); return x.getImageData(0, 0, cv.width, cv.height).data; };
    const mk = (o) => Object.assign({ id: Cat.uid('mk_'), type: 'radial', name: 'm', visible: true, invert: false, amount: 100, lumMin: 0, lumMax: 100, lumSmooth: 20, cx: 0.5, cy: 0.33, rx: 0.9, ry: 0.9, feather: 10, adj: Object.assign(P.defaultLocalAdj(), { exposure: 1.2 }) }, o);
    const base = P.defaultSettings(), plain = (await E.render(p, base, 'proxy', {}, 0)).data;
    const run = async (masks) => {
      const s = P.normalizeSettings(Object.assign(P.clone(base), { masks })), c = (await E.render(p, s, 'proxy', {}, 0)).data, g = E.renderGPU(p, s, {});
      const gp = g ? px(g.canvas) : null; let changed = 0, n = 0, diff = 0;
      for (let i = 0; i < c.length; i += 4) { n++; if (Math.abs(c[i] - plain[i]) + Math.abs(c[i + 1] - plain[i + 1]) + Math.abs(c[i + 2] - plain[i + 2]) > 9) changed++; if (gp) diff += (Math.abs(c[i] - gp[i]) + Math.abs(c[i + 1] - gp[i + 1]) + Math.abs(c[i + 2] - gp[i + 2])) / 3; }
      return { share: changed / n, gpu: gp ? diff / n : null };
    };
    const small = mk({ rx: 0.2, ry: 0.2, adj: P.defaultLocalAdj() });
    return {
      all: await run([mk({})]), orange: await run([mk({ colOn: true, colHue: 30, colRange: 30 })]),
      inside: await run([mk({ limit: { id: small.id, mode: 'intersect' } }), small]), outside: await run([mk({ limit: { id: small.id, mode: 'subtract' } }), small])
    };
  });
  assert(r.all.share > 0.95, 'the plain mask should cover the photo');
  assert(r.orange.share > 0.03 && r.orange.share < 0.9, `a colour-limited mask changed ${(r.orange.share * 100).toFixed(0)}% of the photo`);
  assert(r.inside.share < 0.35 && r.outside.share > 0.6 && Math.abs(r.inside.share + r.outside.share - r.all.share) < 0.12, `intersect ${r.inside.share.toFixed(2)} + subtract ${r.outside.share.toFixed(2)} should make up the whole ${r.all.share.toFixed(2)}`);
  for (const k of ['all', 'orange', 'inside', 'outside']) if (r[k].gpu !== null) assert(r[k].gpu < 1.5, `${k}: renderers differ by ${r[k].gpu.toFixed(2)}`);
  return `colour range keeps ${(r.orange.share * 100).toFixed(0)}%, intersect ${(r.inside.share * 100).toFixed(0)}%, subtract ${(r.outside.share * 100).toFixed(0)}%`;
});

test('a pasted Sky mask is found again in the other photo', async () => {
  const r = await page(async () => {
    const Cat = PJ.Catalog, M = PJ.AIMask, P = PJ.Pipeline, E = PJ.Engine;
    const a = Cat.state.photos.find(x => x.name === 'building.jpg'), b = Cat.state.photos.find(x => x.name === 'gradient.jpg');
    await E.ensureSource(a); await E.ensureSource(b);
    const f = await M.create(a, 'sky');
    const mask = Object.assign({ id: Cat.uid('mk_'), type: 'brush', dabs: [], visible: true, amount: 100, adj: P.defaultLocalAdj() }, f);
    const keep = P.clone(b.settings);
    b.settings = Cat.applyGroups(b.settings, { masks: [mask] }, ['masks']);
    const res = await M.retarget(b), m = b.settings.masks[0];
    const out = { redone: res.redone, ownMap: m.map.id !== f.map.id && m.map.of === b.id, again: (await M.retarget(b)).redone, seen: (await M.describe(a)).map(d => d.label) };
    b.settings = keep;
    return out;
  });
  assert(r.redone === 1 && r.ownMap && r.again === 0, JSON.stringify(r));
  assert(r.seen.includes('sky') || r.seen.includes('building'), 'the scene model saw: ' + r.seen.join(', '));
  return 'keyword suggestions for the building: ' + r.seen.join(', ');
});

test('smart collections follow the catalog', async () => {
  const r = await page(() => {
    const Cat = PJ.Catalog, App = PJ.App, p = Cat.state.photos.find(x => x.name === 'gradient.jpg');
    const c = Cat.addCollection('Four stars', [], { minRating: 4 });
    App.library.setSource('col:' + c.id);
    const before = App.library.visible().length; p.rating = 5; const after = App.library.visible().map(x => x.name);
    Cat.addToCollection(c.id, [p.id]); const manual = c.photoIds.length;
    p.rating = 0; Cat.removeCollection(c.id); App.library.setSource('all');
    return { before, after, manual };
  });
  assert(r.before === 0 && r.after.length === 1 && r.after[0] === 'gradient.jpg' && r.manual === 0, JSON.stringify(r));
});

test('export queue: two jobs run one after the other; JPEG XL', async () => {
  const r = await page(async (dir) => {
    const X = PJ.Exporter, A = PJ.API, p = PJ.Catalog.state.photos.find(x => x.name === 'gradient.jpg');
    const o = (extra) => Object.assign({}, X.DEFAULTS, { dest: 'choose', folder: dir, reveal: false, conflict: 'overwrite', resize: 'long', long: 800 }, extra);
    const a = X.run([p], o({ format: 'jxl', quality: 80, template: 'q-jxl' }), false), b = X.run([p], o({ format: 'jpeg', template: 'q-jpg' }), false);
    const queued = X.queueLength(), blocked = !!document.querySelector('.modal-back');
    await a; await b;
    const sep = PJ.API.platform === 'windows' ? String.fromCharCode(92) : '/', jxl = await A.readFile(dir + sep + 'q-jxl.jxl'), jpg = await A.fileSize(dir + sep + 'q-jpg.jpg');
    return { queued, blocked, left: X.queueLength(), sig: [jxl[0], jxl[1]], jxl: jxl.length, jpg, failed: [...document.querySelectorAll('.modal')].map(m => m.textContent).filter(t => /errors/.test(t)) };
  }, outDir);
  assert(r.queued === 2 && !r.blocked && r.left === 0, JSON.stringify(r));
  assert(!r.failed.length, r.failed.join(' '));
  assert(r.sig[0] === 0xff && r.sig[1] === 0x0a && r.jxl > 2000, 'not a JPEG XL file: ' + JSON.stringify(r));
  assert(r.jpg > 2000, 'the second job wrote nothing');
  return `JPEG XL ${(r.jxl / 1024).toFixed(0)} KB against JPEG ${(r.jpg / 1024).toFixed(0)} KB`;
});

test('catalog clean-up counts only what nothing refers to', async () => {
  const r = await page(async () => {
    const A = PJ.API, App = PJ.App;
    if (!A.cleanStore) return { skipped: true };
    const u = await A.cleanStore(App.storeKeys(), false, false), none = await A.cleanStore([], false, false);
    return { orphans: u.orphans, thumbs: u.thumbs, removed: u.removed, withoutKeys: none.orphans };
  });
  if (r.skipped) return 'skipped';
  assert(r.removed === 0 && r.thumbs > 0, JSON.stringify(r));
  return `${r.thumbs} files in the store, ${r.orphans} unreferenced`;
});

test('wide colour: unmarked photos render as before, marked ones keep colours beyond sRGB', async () => {
  const r = await page(() => {
    const P = PJ.Pipeline, w = 16, h = 16, dec = P.inputLUT('rawlog');
    // a developed RAW stand-in: codes in Display P3 primaries, with a strong red-orange that sRGB cannot hold
    const p3 = new Uint8ClampedArray(w * h * 4), srgb = new Uint8ClampedArray(w * h * 4), M = P.P3_TO_SRGB;
    for (let i = 0; i < w * h; i++) {
      const c = i % 2 ? [200, 6, 6] : [90 + (i % 7) * 8, 100, 110 - (i % 5) * 6];
      const l = c.map(v => dec[v]);
      const s = [M[0] * l[0] + M[1] * l[1] + M[2] * l[2], M[3] * l[0] + M[4] * l[1] + M[5] * l[2], M[6] * l[0] + M[7] * l[1] + M[8] * l[2]];
      for (let k = 0; k < 3; k++) { p3[i * 4 + k] = c[k]; srgb[i * 4 + k] = Math.round(P.rawLogEncode(Math.max(0, s[k])) * 255); }
      p3[i * 4 + 3] = srgb[i * 4 + 3] = 255;
    }
    const lut = new Float32Array(256); for (let i = 0; i < 256; i++) lut[i] = Math.min(1, dec[i] / 6);
    const go = (data, input, opts) => P.render({ src: { data, width: w, height: h }, settings: P.defaultSettings(), fullLongEdge: w, seed: 1, opts: Object.assign({ srcInput: input }, opts) });
    const old = go(srgb, { lut, matrix: null }, {}), std = go(p3, { lut, matrix: null, space: 'p3' }, {});
    const wideS = go(p3, { lut, matrix: null, space: 'p3' }, { wide: true }), wideP = go(p3, { lut, matrix: null, space: 'p3' }, { wide: true, outSpace: 'p3' });
    const diff = (a, b) => { let m = 0; for (let i = 0; i < a.length; i++) m = Math.max(m, Math.abs(a[i] - b[i])); return m; };
    const back = wideP.data.slice(); PJ.ICC.convert(back, 'srgb', 4, 255, 'p3');
    // the red pixel, taken back to linear sRGB: a negative channel means it lies outside sRGB
    const lin = [0, 1, 2].map(k => P.toLin(wideP.data[4 + k] / 255)), g = M[3] * lin[0] + M[4] * lin[1] + M[5] * lin[2];
    return { stdVsOld: diff(std.data, old.data), spaces: [std.space, wideS.space, wideP.space].join('/'), backVsWideS: diff(back, wideS.data), wideVsStd: diff(wideP.data, std.data), greenInSrgb: g };
  });
  assert(r.stdVsOld <= 3, `an unmarked photo no longer renders as it did: off by ${r.stdVsOld}`);
  assert(r.spaces === 'srgb/srgb/p3', r.spaces);
  assert(r.backVsWideS <= 1, `narrowing a P3 render to sRGB gives a different picture: ${r.backVsWideS}`);
  assert(r.greenInSrgb < -0.005, `the test colour is not outside sRGB (${r.greenInSrgb})`);
  return `unmarked matches the old rendering within ${r.stdVsOld}; the P3 render holds a colour outside sRGB`;
});

test('content-aware fill continues a pattern and is laid in through its soft edge', async () => {
  const r = await page(async () => {
    const P = PJ.Pipeline, w = 200, h = 160, truth = new Uint8Array(w * h * 3), rgb = new Uint8Array(w * h * 3), mask = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const v = Math.sin((x + y * 0.5) / 6) * 60 + 128, o = (y * w + x) * 3; truth[o] = v; truth[o + 1] = v * 0.8 + 20; truth[o + 2] = 255 - v; }
    rgb.set(truth);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (Math.hypot(x - 100, y - 80) < 22) { mask[y * w + x] = 1; rgb[(y * w + x) * 3] = 255; rgb[(y * w + x) * 3 + 1] = 0; rgb[(y * w + x) * 3 + 2] = 255; }
    const wk = new Worker(new URL('js/fillworker.js', location.href).href);
    const out = await new Promise((res, rej) => { wk.onmessage = (e) => e.data.error ? rej(new Error(e.data.error)) : res(e.data.rgb); wk.onerror = (e) => rej(new Error(e.message)); wk.postMessage({ id: 1, w, h, rgb, mask }); });
    wk.terminate();
    let err = 0, n = 0, outside = 0;
    for (let i = 0; i < w * h; i++) { if (mask[i]) { err += Math.abs(out[i * 3] - truth[i * 3]); n++; } else if (out[i * 3] !== truth[i * 3]) outside++; }
    // the piece in a photo: a red patch with a soft-edged alpha over a grey picture
    const W = 64, H = 64, src = new Uint8ClampedArray(W * H * 4).fill(128), map = new Uint8Array(16 * 16 * 4);
    for (let y = 0; y < 16; y++) for (let x = 0; x < 16; x++) { const o = (y * 16 + x) * 4; map[o] = 255; map[o + 1] = 0; map[o + 2] = 0; map[o + 3] = Math.hypot(x - 7.5, y - 7.5) < 5 ? 255 : 0; }
    P.setMaskMap('cf_test', 16, 16, map);
    const res = P.applySpots(src, W, H, [{ mode: 'fill', x: 0.5, y: 0.5, r: 0.05, pts: [[0.5, 0.5]], opacity: 100, patch: { id: 'cf_test', x: 16 / 64, y: 16 / 64, w: 32 / 64, h: 32 / 64 } }]);
    const at = (x, y) => res[(y * W + x) * 4];
    return { err: err / n, outside, centre: at(32, 32), corner: at(17, 17), far: at(4, 4), missing: P.applySpots(src, W, H, [{ mode: 'fill', pts: [[0.5, 0.5]], r: 0.05, patch: { id: 'nope', x: 0, y: 0, w: 1, h: 1 } }])[0] };
  });
  assert(r.err < 12 && r.outside === 0, `fill error ${r.err.toFixed(1)}, ${r.outside} pixels changed outside the hole`);
  assert(r.centre === 255 && r.corner === 128 && r.far === 128 && r.missing === 128, JSON.stringify(r));
  return `stripes continued with a mean error of ${r.err.toFixed(1)} levels`;
});

test('faces are grouped by person, named, and found by search', async () => {
  const r = await page(async () => {
    const F = PJ.Faces, Cat = PJ.Catalog, App = PJ.App, T = F._test, w = (ms) => new Promise(r => setTimeout(r, ms));
    // two made-up people: directions in the 128 numbers, each face a little off its person's
    let s = 5; const rnd = () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x7fffffff - 0.5; };
    const base = [0, 1].map(() => Float32Array.from({ length: 128 }, rnd));
    const face = (k) => ({ b: [0.4, 0.3, 0.1, 0.1], q: 0.9, v: T.pack(base[k].map(v => v + rnd() * 0.5)) });
    const ph = Cat.state.photos.filter(p => p.kind !== 'video').slice(0, 3);
    ph[0].faces = [face(0), face(1)]; ph[1].faces = [face(0)]; ph[2].faces = [face(1), face(0)];
    const g = F.groups(), sizes = g.map(x => x.faces.length).sort().join(',');
    const who = F.name(g[0].faces, 'Zed Test');
    const n1 = F.photosOf(who.id).length, left = F.unnamedCount();
    const sug = F.groups().length;
    App.setModule('library'); App.library.setSource('person:' + who.id); await w(200);
    const shown = App.visible().length;
    App.library.setSource('all'); await w(100);
    const sim = T.similarity([[0, 0], [10, 0], [5, 5], [2, 8], [8, 8]], [[20, 10], [20, 30], [10, 20], [4, 14], [4, 26]]);
    const names = F.namesIn(ph[0]).join();
    F.remove(who.id); for (const p of ph) { delete p.faces; delete p.facesV; }
    return { sizes, n1, left, sug, shown, names, sim: sim.map(v => +v.toFixed(3)), people: F.people().length };
  });
  assert(r.sizes === '2,3', `groups of ${r.sizes}`);
  assert(r.n1 === 3 && r.left === 2 && r.sug === 1 && r.shown === 3 && r.names === 'Zed Test' && r.people === 0, JSON.stringify(r));
  assert(Math.abs(r.sim[0]) < 0.01 && Math.abs(r.sim[1] - 2) < 0.01, 'the face alignment is off: ' + r.sim);
  return 'two people told apart; naming one filed 3 photos under them';
});

test('HDR merge keeps both ends of the scene; a panorama joins overlapping photos', async () => {
  const r = await page(async () => {
    let s = 3; const rnd = () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x7fffffff; };
    const SW = 700, SH = 300, scene = new Float32Array(SW * SH * 3);
    for (let i = 0; i < 400; i++) { const bx = rnd() * SW, by = rnd() * SH, rr = 4 + rnd() * 16, c = [rnd(), rnd(), rnd()]; for (let y = Math.max(0, by - rr | 0); y < Math.min(SH, by + rr); y++) for (let x = Math.max(0, bx - rr | 0); x < Math.min(SW, bx + rr); x++) if (Math.abs(x - bx) + Math.abs(y - by) < rr) for (let k = 0; k < 3; k++) scene[(y * SW + x) * 3 + k] = 0.15 + 0.7 * c[k]; }
    const shot = (x0, w, h, e, light) => { const rgb = new Uint8Array(w * h * 3); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) for (let k = 0; k < 3; k++) rgb[(y * w + x) * 3 + k] = Math.max(0, Math.min(255, 255 * Math.pow((scene[((y + 10) * SW + x + x0) * 3 + k] + 0.02) * e * (light ? light(x) : 1), 1 / 2.2))); return { w, h, rgb }; };
    const wk = new Worker(new URL('js/mergeworker.js', location.href).href);
    const run = (op, list, extra) => new Promise((res, rej) => {
      wk.onmessage = (e) => { if (e.data.progress != null) return; e.data.error ? rej(new Error(e.data.error)) : res(e.data); };
      wk.postMessage({ op: 'reset' }); for (const im of list) wk.postMessage({ op: 'image', w: im.w, h: im.h, rgb: im.rgb });
      wk.postMessage(Object.assign({ op, id: 1 }, extra));
    });
    const light = (x) => x > 200 ? 8 : 0.05;
    const ex = [0.15, 1, 7].map(e => shot(20, 400, 260, e, light)), hdr = await run('hdr', ex);
    const clipped = (a, max, n) => { let c = 0; for (let i = 1; i < n * 3; i += 3) if (a[i] <= 0.02 * max || a[i] >= 0.98 * max) c++; return c / n; };
    const pano = await run('pano', [shot(0, 300, 260, 1), shot(170, 300, 260, 1.2), shot(340, 300, 260, 0.9)], { focal: [4000, 4000, 4000], maxPixels: 4e6 });   // a long lens: the crops are sideways shifts, not a turning camera
    let refused = '';
    try { await run('pano', [shot(0, 300, 260, 1), { w: 300, h: 260, rgb: new Uint8Array(300 * 260 * 3).fill(90) }], { focal: [0, 0], maxPixels: 4e6 }); } catch (e) { refused = e.message; }
    wk.terminate();
    return { align: hdr.stats.align, ghost: hdr.stats.ghost, hdrClip: clipped(hdr.rgb16, 65535, 400 * 260), single: ex.map(im => clipped(im.rgb, 255, 400 * 260)), pano: [pano.w, pano.h], stats: pano.stats, refused };
  });
  assert(r.hdrClip < 0.12 && Math.min(...r.single) > r.hdrClip * 2, `merged ${r.hdrClip}, single exposures ${r.single}`);
  assert(r.align.length === 3 && r.align.includes('reference') && r.ghost.every(g => g < 0.05), 'HDR alignment: ' + JSON.stringify(r.align) + JSON.stringify(r.ghost));
  assert(r.pano[0] > 480 && r.pano[0] < 700 && r.stats.matches.every(m => m >= 10) && r.stats.overlapDiff < 6, JSON.stringify(r.pano) + JSON.stringify(r.stats));
  assert(/do not overlap/.test(r.refused), 'photos that do not overlap were joined anyway');
  return `HDR: ${(r.hdrClip * 100).toFixed(1)}% clipped against ${(Math.min(...r.single) * 100).toFixed(0)}% in the best single exposure; panorama ${r.pano[0]} × ${r.pano[1]} from three 300-wide photos`;
});

test('Display P3 is recognised by its profile name, in plain text and in the UTF-16 of version 4 profiles', async () => {
  const r = await page(() => {
    const D = PJ.Decode, file = (name, wide) => {
      const b = new Uint8Array(4000).fill(7), at = 1000;
      for (let i = 0; i < name.length; i++) { if (wide) { b[at + i * 2] = 0; b[at + i * 2 + 1] = name.charCodeAt(i); } else b[at + i] = name.charCodeAt(i); }
      return b;
    };
    return { plain: D.isDisplayP3(file('Display P3', false)), utf16: D.isDisplayP3(file('Display P3', true)), srgb: D.isDisplayP3(file('sRGB IEC61966-2.1', true)), other: D.isDisplayP3(file('Display P4', true)) };
  });
  assert(r.plain && r.utf16 && !r.srgb && !r.other, JSON.stringify(r));
});

test('canvas filters: blur and the colour filters do their work in this web view (drawn by the editor where it has none)', async () => {
  const r = await page(() => {
    const mk = () => { const c = document.createElement('canvas'); c.width = c.height = 60; return c; };
    const px = (x, a, b) => Array.from(x.getImageData(a, b, 1, 1).data);
    const out = { own: !PJ.canvasFilterPolyfill };
    { const c = mk(), x = c.getContext('2d'); x.filter = 'blur(4px)'; x.fillStyle = '#fff'; x.fillRect(20, 20, 20, 20); x.filter = 'none';
      out.blur = { centre: px(x, 30, 30)[3], edge: px(x, 20, 30)[3], outside: px(x, 16, 30)[3], far: px(x, 3, 30)[3], right: px(x, 39, 30)[3], bottom: px(x, 30, 39)[3] }; }
    { const c = mk(), x = c.getContext('2d'); x.fillStyle = '#00f'; x.fillRect(0, 0, 60, 60); x.strokeStyle = '#f00'; x.lineWidth = 10; x.filter = 'blur(3px)';
      x.beginPath(); x.moveTo(10, 30); x.lineTo(50, 30); x.stroke(); x.filter = 'none';
      out.stroke = { on: px(x, 30, 30), near: px(x, 30, 37), far: px(x, 30, 55) }; }
    { const c = mk(), x = c.getContext('2d'), s = mk(), sx = s.getContext('2d'); sx.fillStyle = 'rgb(200,100,50)'; sx.fillRect(0, 0, 60, 60);
      const run = (f) => { x.clearRect(0, 0, 60, 60); x.filter = f; x.drawImage(s, 0, 0); x.filter = 'none'; return px(x, 30, 30).slice(0, 3); };
      out.colour = { bright: run('brightness(150%)'), contrast: run('contrast(50%)'), grey: run('saturate(0%)'), hue: run('hue-rotate(180deg)'), invert: run('invert(100%)'), none: run('brightness(100%) contrast(100%) saturate(100%) hue-rotate(0deg)') }; }
    { const c = mk(), x = c.getContext('2d'); x.save(); x.filter = 'blur(2px)'; x.restore(); out.afterRestore = x.filter; }
    return out;
  });
  const close = (a, b, tol) => a.every((v, i) => Math.abs(v - b[i]) <= tol);
  const b = r.blur;
  assert(b.centre >= 250 && b.edge > 90 && b.edge < 180 && b.outside > 15 && b.outside < 90 && b.far === 0 && Math.abs(b.right - b.edge) <= 30 && Math.abs(b.bottom - b.edge) <= 30, 'blur: ' + JSON.stringify(b));
  assert(r.stroke.on[0] > 200 && r.stroke.near[0] > 20 && r.stroke.near[2] > 100 && close(r.stroke.far, [0, 0, 255, 255], 1), 'a blurred line over a picture: ' + JSON.stringify(r.stroke));
  const c = r.colour;
  assert(close(c.bright, [255, 150, 75], 3) && close(c.contrast, [164, 114, 89], 3) && close(c.grey, [118, 118, 118], 4) && close(c.hue, [35, 135, 185], 6) && close(c.invert, [55, 155, 205], 3) && close(c.none, [200, 100, 50], 1), 'colour filters: ' + JSON.stringify(c));
  assert(r.afterRestore === 'none', 'restore() must bring the filter back: ' + r.afterRestore);
  return r.own ? 'the web view has them' : 'drawn by the editor';
});

test('Display P3 pictures: narrowed for an sRGB edit, kept for a wide one; soft proof marks what sRGB cannot hold', async () => {
  const r = await page(() => {
    const P = PJ.Pipeline, w = 8, h = 8, src = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i++) { const c = i % 2 ? [250, 20, 20] : [120, 130, 110]; src.set([c[0], c[1], c[2], 255], i * 4); }
    const go = (opts) => P.render({ src: { data: src, width: w, height: h }, settings: P.defaultSettings(), fullLongEdge: w, seed: 1, opts: Object.assign({ srcInput: { space: 'p3' } }, opts) });
    const std = go({}), wide = go({ wide: true, outSpace: 'p3' }), proof = go({ wide: true, gamutWarn: true });
    const ref = src.slice(); PJ.ICC.convert(ref, 'srgb', 4, 255, 'p3');
    const diff = (a, b) => { let m = 0; for (let i = 0; i < a.length; i++) m = Math.max(m, Math.abs(a[i] - b[i])); return m; };
    const mag = (d, i) => d[i * 4] === 255 && d[i * 4 + 1] === 0 && d[i * 4 + 2] === 255;
    return { std: diff(std.data, ref), wide: diff(wide.data, src), spaces: std.space + '/' + wide.space + '/' + proof.space, redMarked: mag(proof.data, 1), greyMarked: mag(proof.data, 0), counted: proof.clip.out };
  });
  assert(r.std <= 1 && r.wide === 0 && r.spaces === 'srgb/p3/srgb', JSON.stringify(r));
  assert(r.redMarked && !r.greyMarked && r.counted === 32, 'soft proof marking: ' + JSON.stringify(r));
});

test('JPEG XL exports carry EXIF; a JPEG XL picture inside a DNG is found', async () => {
  const r = await page(() => {
    const X = PJ.Exporter, app1 = Uint8Array.from([0xff, 0xe1, 0, 16, 0x45, 0x78, 0x69, 0x66, 0, 0, 0x49, 0x49, 0x2a, 0, 8, 0, 0, 0]);
    const out = X.jxlWithExif(Uint8Array.from([0xff, 0x0a, 1, 2, 3]), app1), s = String.fromCharCode(...out);
    const same = X.jxlWithExif(Uint8Array.from([0, 0, 0, 0x0c, 0x4a, 0x58, 0x4c, 0x20]), app1).length;
    // a minimal DNG-like file: one IFD with a 3-sample, JPEG XL compressed, single-strip image
    const b = new Uint8Array(400), dv = new DataView(b.buffer); b[0] = b[1] = 0x49; dv.setUint16(2, 42, true); dv.setUint32(4, 8, true);
    const tags = [[254, 4, 1, 0], [256, 4, 1, 640], [257, 4, 1, 480], [259, 3, 1, 52546], [262, 3, 1, 34892], [273, 4, 1, 300], [277, 3, 1, 3], [279, 4, 1, 100]];
    dv.setUint16(8, tags.length, true);
    tags.forEach(([t, ty, n, v], i) => { const e = 10 + i * 12; dv.setUint16(e, t, true); dv.setUint16(e + 2, ty, true); dv.setUint32(e + 4, n, true); if (ty === 3) dv.setUint16(e + 8, v, true); else dv.setUint32(e + 8, v, true); });
    const found = PJ.Raw.jxlInDng(b); dv.setUint16(10 + 3 * 12 + 8, 7, true);
    return { head: Array.from(out.slice(0, 12)), exifAt: s.indexOf('Exif'), tiffAfter: s.indexOf('II*') - s.indexOf('Exif'), jxlc: s.indexOf('jxlc') > 0, tail: Array.from(out.slice(-5)), same, found, notJxl: PJ.Raw.jxlInDng(b) };
  });
  assert(r.head.join() === '0,0,0,12,74,88,76,32,13,10,135,10' && r.exifAt > 0 && r.tiffAfter === 8 && r.jxlc && r.tail.join() === '255,10,1,2,3' && r.same === 8, JSON.stringify(r));
  assert(r.found && r.found.offset === 300 && r.found.length === 100 && r.found.width === 640 && r.notJxl === null, JSON.stringify(r.found));
});

test('fill takes each part of a hole from material of its own kind', async () => {
  const r = await page(async () => {
    // left half red noise, right half blue noise, a hole across the border; the map says which half is which
    const w = 160, h = 120, rgb = new Uint8Array(w * h * 3), mask = new Uint8Array(w * h), label = new Uint8Array(w * h);
    let s = 9; const rnd = () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x7fffffff; };
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const i = y * w + x, L = x < 80, n = rnd() * 40; rgb.set(L ? [180 + n, 40, 40] : [40, 40, 180 + n], i * 3); label[i] = L ? 1 : 2; if (Math.abs(x - 80) < 22 && Math.abs(y - 60) < 22) { mask[i] = 1; rgb.set([0, 255, 0], i * 3); } }
    const wk = new Worker(new URL('js/fillworker.js', location.href).href);
    const out = await new Promise((res, rej) => { wk.onmessage = (e) => e.data.error ? rej(new Error(e.data.error)) : res(e.data.rgb); wk.postMessage({ id: 1, w, h, rgb, mask, label }); });
    wk.terminate();
    let wrong = 0, n = 0, green = 0;
    for (let y = 40; y < 80; y++) for (let x = 60; x < 100; x++) { if (Math.abs(x - 80) < 3) continue; const i = (y * w + x) * 3, red = out[i] > out[i + 2]; n++; if (red !== (x < 80)) wrong++; if (out[i + 1] > 150) green++; }
    return { wrong: wrong / n, green };
  });
  assert(r.green === 0 && r.wrong < 0.06, JSON.stringify(r));
  return `${(r.wrong * 100).toFixed(1)}% of the filled area took material from the wrong side`;
});

test('fill carries the border between two kinds straight through where an object hid it', async () => {
  const r = await page(async () => {
    // smooth pale sky above a sloping roofline, rough brown wall below; a sign (a kind found nowhere else) hangs across the line
    const w = 240, h = 180, rgb = new Uint8Array(w * h * 3), mask = new Uint8Array(w * h), label = new Uint8Array(w * h);
    let s = 3; const rnd = () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x7fffffff; };
    const wall = (x, y) => y > 30 + x * 0.45;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = y * w + x, n = rnd();
      if (wall(x, y)) { const m = (y % 8 < 1 || (x + ((y / 8) | 0) * 9) % 18 < 1) ? 60 : 0; rgb.set([150 - m + n * 50, 100 - m + n * 40, 70 - m + n * 30], i * 3); label[i] = 1; } else { rgb.set([205 + n * 6, 208 + n * 6, 214 + n * 6], i * 3); label[i] = 2; }
      if (x >= 85 && x < 155 && y >= 45 && y < 125) { rgb.set([250, 240, 60], i * 3); label[i] = 9; }
      if (x >= 75 && x < 165 && y >= 35 && y < 135) mask[i] = 1;
    }
    const wk = new Worker(new URL('js/fillworker.js', location.href).href);
    const out = await new Promise((res, rej) => { wk.onmessage = (e) => e.data.error ? rej(new Error(e.data.error)) : res(e.data.rgb); wk.postMessage({ id: 1, w, h, rgb, mask, label }); });
    wk.terminate();
    let wrong = 0, n = 0, yellow = 0;
    for (let y = 38; y < 132; y++) for (let x = 78; x < 162; x++) {
      const d = (y - 30 - x * 0.45) / Math.hypot(1, 0.45); if (Math.abs(d) < 4) continue;          // a few pixels either side of the line are free
      let a = 0; for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const q = ((y + dy) * w + x + dx) * 3; a += out[q + 2] - out[q] ; } a /= 9;      // sky is bluish, wall reddish
      n++; if ((a < -20) !== wall(x, y)) wrong++;
      const i = (y * w + x) * 3; if (out[i] > 230 && out[i + 2] < 120) yellow++;
    }
    return { wrong: wrong / n, yellow };
  });
  assert(r.yellow === 0 && r.wrong < 0.05, 'sky and wall must each keep to their side of the carried line: ' + JSON.stringify(r));
  return `${(r.wrong * 100).toFixed(1)}% of the filled area on the wrong side of the line`;
});

test('fisheye correction: same on both renderers, points map there and back; Adobe RGB soft proof', async () => {
  const r = await page(async () => {
    const P = PJ.Pipeline, E = PJ.Engine, Cat = PJ.Catalog, p = Cat.state.photos.find(x => x.name === 'building.jpg');
    await E.ensureSource(p, 'best');
    const s = P.defaultSettings(); s.lens.fisheye = 70;
    const c = await E.render(p, s, 'proxy', {}, 0), g = E.renderGPU(p, s, {});
    let sum = 0, n = 0;
    if (g && g.width === c.width) { const gd = g.canvas.getContext('2d').getImageData(0, 0, g.width, g.height, { colorSpace: 'srgb' }).data; for (let i = 0; i < gd.length; i += 4) { sum += Math.abs(gd[i] - c.data[i]) + Math.abs(gd[i + 1] - c.data[i + 1]) + Math.abs(gd[i + 2] - c.data[i + 2]); n += 3; } }
    const geo = P.buildGeometry(P.normalizeSettings(s), c.levelWidth, c.levelHeight), q = geo.toOutput(c.levelWidth * 0.2, c.levelHeight * 0.8), back = geo.toSource(q[0], q[1], [0, 0]);
    const plain = P.buildGeometry(P.normalizeSettings(P.defaultSettings()), c.levelWidth, c.levelHeight).toOutput(c.levelWidth * 0.2, c.levelHeight * 0.8);
    // soft proof for Adobe RGB: a moderate green that Adobe RGB holds is left alone, a P3 red it cannot hold is marked
    const src = new Uint8ClampedArray(2 * 4); src.set([90, 170, 110, 255], 0); src.set([255, 20, 20, 255], 4);
    const proof = P.render({ src: { data: src, width: 2, height: 1 }, settings: P.defaultSettings(), fullLongEdge: 2, seed: 1, opts: { srcInput: { space: 'p3' }, wide: true, outSpace: 'p3', gamutWarn: 'adobe' } });
    return { gpu: n ? sum / n : -1, trip: Math.hypot(back[0] - c.levelWidth * 0.2, back[1] - c.levelHeight * 0.8), moved: Math.hypot(q[0] - plain[0], q[1] - plain[1]), green: Array.from(proof.data.slice(0, 3)), red: Array.from(proof.data.slice(4, 7)), space: proof.space };
  });
  assert(r.gpu >= 0 && r.gpu < 1.5, `GPU and CPU differ by ${r.gpu}`);
  assert(r.trip < 0.05 && r.moved > 5, JSON.stringify(r));
  assert(r.space === 'p3' && r.green.join() === '90,170,110' && r.red.join() === '255,0,255', 'Adobe RGB proof: ' + JSON.stringify(r));
});

test('HDR merge can keep the full range: linear data with headroom and a preview', async () => {
  const r = await page(async () => {
    const w = 320, h = 200, shot = (e) => { const rgb = new Uint8Array(w * h * 3); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const L = (x < 160 ? 0.04 : 2.5) * (0.6 + 0.4 * (((x >> 3) + (y >> 3)) & 1)); for (let c = 0; c < 3; c++) rgb[(y * w + x) * 3 + c] = Math.max(0, Math.min(255, 255 * Math.pow(L * e, 1 / 2.2))); } return { w, h, rgb }; };
    const wk = new Worker(new URL('js/mergeworker.js', location.href).href);
    const out = await new Promise((res, rej) => {
      wk.onmessage = (e) => { if (e.data.progress != null) return; e.data.error ? rej(new Error(e.data.error)) : res(e.data); };
      wk.postMessage({ op: 'reset' }); for (const e of [0.2, 1, 5]) { const im = shot(e); wk.postMessage({ op: 'image', w, h, rgb: im.rgb }); }
      wk.postMessage({ op: 'hdr', id: 1, linear: true });
    });
    wk.terminate();
    const at = (x, y) => out.rgb16[(y * w + x) * 3 + 1], H = out.stats.headroom;
    // the bright half is blown in the middle frame (2.5 > 1) but must come out near 2.5 and 1.5 in the merged light, in units of the middle frame's white
    const light = (x, y) => at(x, y) / 65535 * H;
    return { headroom: H, gains: out.stats.gains, brightA: light(244, 100), brightB: light(252, 100), dark: light(40, 100), preview: out.preview && [out.preview.w, out.preview.h, out.preview.rgb.length] };
  });
  assert(r.headroom > 3 && r.headroom < 8, 'headroom ' + r.headroom);
  const hi = Math.max(r.brightA, r.brightB), lo = Math.min(r.brightA, r.brightB);
  assert(hi > 1.6 && hi < 3.4 && lo > 1 && hi / lo > 1.3, `the blown area did not come back with its detail: ${r.brightA.toFixed(2)}, ${r.brightB.toFixed(2)}`);
  assert(r.dark > 0.01 && r.dark < 0.08 && r.preview && r.preview[2] === r.preview[0] * r.preview[1] * 3, JSON.stringify(r));
  return `highlights at ${hi.toFixed(1)}× and ${lo.toFixed(1)}× the middle frame's white are kept (headroom ${r.headroom.toFixed(1)}×)`;
});

test('files are renamed with the catalog following; catalog backups are made and listed', async () => {
  const r = await page(async () => {
    const A = PJ.API, Cat = PJ.Catalog;
    if (!A.moveFile) return { skipped: true };
    const p = Cat.state.photos.find(x => x.name === 'gradient.jpg'), other = Cat.state.photos.find(x => x.name === 'building.jpg'), from = p.path;
    const m = await A.moveFile(from, '', 'gradient-renamed.jpg');
    const there = await A.stat(m.path), gone = await A.stat(from).catch(() => null);
    let refused = '', badExt = '';
    try { await A.moveFile(m.path, '', other.name); } catch (e) { refused = e.message; }
    try { await A.moveFile(m.path, '', 'gradient.png'); } catch (e) { badExt = e.message; }
    const back = await A.moveFile(m.path, '', 'gradient.jpg');              // as it was, for the tests that follow
    const n0 = (await A.listBackups()).length; await Cat.save(); const b = await A.backupNow(); const list = await A.listBackups();
    return { moved: m.moved, name: m.name, there: !!there, gone: !gone || !(gone.size > 0), refused, badExt, back: back.path === from, n0, n1: list.length, made: b.name, newest: list[0].name };
  });
  if (r.skipped) return 'skipped';
  assert(r.moved && r.name === 'gradient-renamed.jpg' && r.there && r.gone && r.back, JSON.stringify(r));
  assert(/already exists/.test(r.refused) && /extension/.test(r.badExt), 'a rename onto an existing file or to another extension must be refused: ' + r.refused + ' / ' + r.badExt);
  assert(r.n1 === r.n0 + 1 && r.newest === r.made && /^catalog-manual-/.test(r.made), JSON.stringify(r));
});

test('printer soft proof: working colours reach Lab correctly; a file that is not a profile is refused', async () => {
  const r = await page(() => {
    const T = PJ.Proof._test, w = T.toLab('srgb', 1, 1, 1), k = T.toLab('srgb', 0, 0, 0), red = T.toLab('srgb', 1, 0, 0), p3red = T.toLab('p3', 1, 0, 0);
    let refused = '';
    try { PJ.Proof.parse(new Uint8Array(400)); } catch (e) { refused = e.message; }
    // the cube in a render: a made-up printer that cannot hold strong reds
    const n = 5, cube = new Float32Array(n * n * n); for (let b = 0; b < n; b++) for (let g = 0; g < n; g++) for (let rr = 0; rr < n; rr++) cube[(b * n + g) * n + rr] = rr >= 3 && g <= 1 && b <= 1 ? 1 : 0;
    const src = new Uint8ClampedArray(8); src.set([250, 20, 20, 255], 0); src.set([120, 130, 110, 255], 4);
    const res = PJ.Pipeline.render({ src: { data: src, width: 2, height: 1 }, settings: PJ.Pipeline.defaultSettings(), fullLongEdge: 2, seed: 1, opts: { gamutCube: { n, srgb: cube, p3: cube } } });
    return { w: w.map(v => +v.toFixed(1)), k: k.map(v => +v.toFixed(1)), red: red.map(v => Math.round(v)), p3redChroma: Math.round(Math.hypot(p3red[1], p3red[2])), redChroma: Math.round(Math.hypot(red[1], red[2])), refused, px: Array.from(res.data.slice(0, 3)).join() + ' | ' + Array.from(res.data.slice(4, 7)).join(), out: res.clip.out };
  });
  assert(Math.abs(r.w[0] - 100) < 0.2 && Math.abs(r.w[1]) < 0.3 && Math.abs(r.w[2]) < 0.3 && r.k[0] === 0, 'white and black: ' + JSON.stringify(r));
  assert(Math.abs(r.red[0] - 54) <= 1 && Math.abs(r.red[1] - 81) <= 2 && Math.abs(r.red[2] - 70) <= 2 && r.p3redChroma > r.redChroma, 'red: ' + JSON.stringify(r));
  assert(/not a colour profile/.test(r.refused) && r.px === '255,0,255 | 120,130,110' && r.out === 1, JSON.stringify(r));
});

test('printer soft proof: a version 4 profile is read, and paper and ink are shown', async () => {
  const r = await page(() => {
    // a made-up version 4 printer profile: holds the middle 80 % of each Lab axis, on paper that is not quite white
    const be32 = (v) => [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255], s15 = (v) => be32((Math.round(v * 65536)) >>> 0), str = (s) => [...s].map(c => c.charCodeAt(0));
    const para1 = [...str('para'), 0, 0, 0, 0, 0, 0, 0, 0, ...s15(1)], curv0 = [...str('curv'), 0, 0, 0, 0, ...be32(0)];
    const curvG = [...str('curv'), 0, 0, 0, 0, ...be32(1), 1, 0, 0, 0], curvT = [...str('curv'), 0, 0, 0, 0, ...be32(3), 0, 0, 0x80, 0, 0xff, 0xff, 0, 0];
    const mat = (k, o) => [...s15(k), ...s15(0), ...s15(0), ...s15(0), ...s15(k), ...s15(0), ...s15(0), ...s15(0), ...s15(k), ...s15(o), ...s15(o), ...s15(o)];
    const clut = () => { const g = new Array(16).fill(0); g[0] = g[1] = g[2] = 2; const d = []; for (let a = 0; a < 2; a++) for (let b = 0; b < 2; b++) for (let c = 0; c < 2; c++) for (const v of [a, b, c]) d.push(v ? 255 : 0, v ? 255 : 0); return [...g, 2, 0, 0, 0, ...d]; };
    const tag = (type, pieces) => {
      const head = [...str(type), 0, 0, 0, 0, 3, 3, 0, 0], body = [], offs = {}; let at = 32;
      for (const k of ['B', 'mat', 'M', 'clut', 'A']) { if (pieces[k]) { offs[k] = at; body.push(...pieces[k]); at += pieces[k].length; } else offs[k] = 0; }
      return [...head, ...be32(offs.B), ...be32(offs.mat), ...be32(offs.M), ...be32(offs.clut), ...be32(offs.A), ...body];
    };
    const three = (c) => [...c, ...c, ...c];
    const tags = [['B2A1', tag('mBA ', { B: three(para1), mat: mat(1.25, -0.125), M: three(curv0) })], ['A2B1', tag('mAB ', { A: three(curvT), clut: clut(), M: three(curvG), mat: mat(0.8, 0.1), B: three(curv0) })],
      ['wtpt', [...str('XYZ '), 0, 0, 0, 0, ...s15(0.85), ...s15(0.88), ...s15(0.70)]]];
    let at = 132 + tags.length * 12; const dir = [], data = [];
    for (const [name, b] of tags) { dir.push(...str(name), ...be32(at), ...be32(b.length)); data.push(...b); at += b.length; }
    const head = new Array(128).fill(0); head[8] = 4; head.splice(12, 4, ...str('prtr')); head.splice(16, 4, ...str('RGB ')); head.splice(20, 4, ...str('Lab ')); head.splice(36, 4, ...str('acsp'));
    const Pr = PJ.Proof, T = Pr._test, p = Pr.parse(new Uint8Array([...head, ...be32(tags.length), ...dir, ...data])), t = Pr.tables(p);
    const pr = (L, a, b) => T.printed(p, p.b2a, L, a, b).map(v => +v.toFixed(1));
    // a render with paper and ink shown, not marked: white comes out as the paper, a mid grey stays neutral
    const src = new Uint8ClampedArray(8); src.set([255, 255, 255, 255], 0); src.set([128, 128, 128, 255], 4);
    const res = PJ.Pipeline.render({ src: { data: src, width: 2, height: 1 }, settings: PJ.Pipeline.defaultSettings(), fullLongEdge: 2, seed: 1, opts: { gamutCube: { n: t.n, srgb: t.srgb, p3: t.p3, paper: t.paper, noMark: true } } });
    const marked = PJ.Pipeline.render({ src: { data: src, width: 2, height: 1 }, settings: PJ.Pipeline.defaultSettings(), fullLongEdge: 2, seed: 1, opts: { gamutCube: { n: t.n, srgb: t.srgb, p3: t.p3 } } });
    return { mid: pr(50, 10, -10), white: pr(100, 0, 0), outMid: T.outside(p, 50, 10, -10), outWhite: T.outside(p, 100, 0, 0), paper: Array.from(res.data.slice(0, 3)), grey: Array.from(res.data.slice(4, 7)), marked: Array.from(marked.data.slice(0, 3)).join(), threads: PJ.Raw.jxlThreads() };
  });
  assert(r.mid.join() === '50,10,-10' && r.white.join() === '90,0,0', 'the profile\'s tables: ' + JSON.stringify(r));
  assert(r.outMid < 0.5 && r.outWhite >= 0.5 && r.marked === '255,0,255', 'what is out of reach: ' + JSON.stringify(r));
  assert(r.paper[0] < 235 && r.paper[0] > 190 && r.paper[2] < r.paper[0] && Math.abs(r.grey[0] - r.grey[1]) < 8 && r.grey[0] < 140, 'paper and ink: ' + JSON.stringify(r));
  assert(r.threads >= 1 && r.threads <= 4, 'JPEG XL threads: ' + r.threads);
});

test('focus stack: sharp parts of two photos are merged into one', async () => {
  const r = await page(async () => {
    const w = 360, h = 240, N = w * h;
    let seed = 5; const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
    const scene = new Float32Array(N * 3);
    for (let i = 0; i < N * 3; i++) scene[i] = 110;
    for (let k = 0; k < 160; k++) { const bx = (rnd() * w) | 0, by = (rnd() * h) | 0, bw = 6 + rnd() * 30, bh = 6 + rnd() * 30, c = [rnd() * 255, rnd() * 255, rnd() * 255]; for (let y = by; y < Math.min(h, by + bh); y++) for (let x = bx; x < Math.min(w, bx + bw); x++) for (let q = 0; q < 3; q++) scene[(y * w + x) * 3 + q] = c[q]; }
    const soft = Float32Array.from(scene);
    for (let pass = 0; pass < 3; pass++) { const t = Float32Array.from(soft); for (let y = 2; y < h - 2; y++) for (let x = 2; x < w - 2; x++) for (let q = 0; q < 3; q++) { let s = 0; for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) s += t[((y + dy) * w + x + dx) * 3 + q]; soft[(y * w + x) * 3 + q] = s / 25; } }
    const frame = (left) => { const o = new Uint8Array(N * 3); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const src = (x < w / 2) === left ? scene : soft; for (let q = 0; q < 3; q++) o[(y * w + x) * 3 + q] = src[(y * w + x) * 3 + q] + 0.5; } return o; };
    const a = frame(true), b = frame(false);
    const rms = (get) => { let s = 0, n = 0; for (let y = 8; y < h - 8; y++) for (let x = 8; x < w - 8; x++) for (let q = 0; q < 3; q++) { const e = get((y * w + x) * 3 + q) - scene[(y * w + x) * 3 + q]; s += e * e; n++; } return Math.sqrt(s / n); };
    const before = [rms(i => a[i]), rms(i => b[i])];
    const wk = new Worker(new URL('js/mergeworker.js', location.href).href);
    const out = await new Promise((resolve, reject) => {
      wk.onmessage = (ev) => { const m = ev.data; if (m.progress != null) return; if (m.error) reject(new Error(m.error)); else resolve(m); };
      wk.onerror = (ev) => reject(new Error(ev.message || 'worker'));
      wk.postMessage({ op: 'reset' }); wk.postMessage({ op: 'image', w, h, rgb: a }, [a.buffer]); wk.postMessage({ op: 'image', w, h, rgb: b }, [b.buffer]); wk.postMessage({ op: 'stack', id: 1 });
    });
    wk.terminate();
    return { before: before.map(v => +v.toFixed(1)), after: +rms(i => out.rgb16[i] / 257).toFixed(1), size: out.w + 'x' + out.h, share: out.stats.share, command: typeof PJ.App.commands === 'object' ? 'mergeStack' in PJ.App.commands : null };
  });
  assert(r.size === '360x240' && r.after < Math.min(...r.before) * 0.45, 'the stack must be much closer to the sharp scene than either photo: ' + JSON.stringify(r));
  assert(r.share.length === 2 && r.share[0] > 0.3 && r.share[1] > 0.3, 'both photos must contribute: ' + JSON.stringify(r));
  return `error ${r.before.join(' / ')} → ${r.after}`;
});

test('100% view on the GPU: a window of the full-size photo matches the CPU, noise reduction included', async () => {
  const r = await page(async () => {
    const E = PJ.Engine, P = PJ.Pipeline, p = PJ.Catalog.state.photos.find(x => x.name === 'building.jpg');
    if (!E.gpuReady() || !E.renderGPUTile) return { skipped: 'no GPU' };
    const src = await E.ensureFull(p);
    const run = async (fn) => {
      const s = P.defaultSettings(); fn(s);
      const probe = await E.render(p, P.clone(s), 'full', {}, 0), fw = probe.width, fh = probe.height;
      const region = { x: Math.round(fw * 0.3), y: Math.round(fh * 0.35), w: Math.round(fw * 0.4), h: Math.round(fh * 0.3) };
      const space = E.P3_CANVAS ? 'p3' : 'srgb';
      const cpu = await E.render(p, P.clone(s), 'full', { region, outSpace: space }, 0), g = E.renderGPUTile(p, P.clone(s), { region, outSpace: space });
      if (!g) return { none: JSON.stringify(E.gpuInfo()) };
      const a = g.canvas.getContext('2d', E.P3_CANVAS ? { colorSpace: 'display-p3' } : undefined).getImageData(0, 0, g.width, g.height, { colorSpace: cpu.space === 'p3' ? 'display-p3' : 'srgb' }).data, b = cpu.data;
      let sum = 0, max = 0, n = 0;
      for (let i = 0; i < a.length; i += 4) for (let c = 0; c < 3; c++) { const d = Math.abs(a[i + c] - b[i + c]); sum += d; n++; if (d > max) max = d; }
      return { same: g.width === cpu.width && g.height === cpu.height && JSON.stringify(g.region) === JSON.stringify(cpu.region), mean: +(sum / n).toFixed(2), max };
    };
    const tone = await run(s => { s.exposure = 0.3; s.highlights = -40; s.shadows = 30; s.contrast = 15; });
    const noise = await run(s => { s.detail.nrLuma = 40; s.exposure = 0.3; });
    const turned = await run(s => { s.geo.rotate = 3; s.detail.nrLuma = 30; s.clarity = 15; });
    E.dropFull();
    return { size: src.fullW + 'x' + src.fullH, tone, noise, turned, info: E.gpuInfo() };
  });
  if (r.skipped) return 'skipped: ' + r.skipped;
  for (const k of ['tone', 'noise', 'turned']) {
    assert(!r[k].none, `${k}: the GPU did not draw the window (${r[k].none})`);
    assert(r[k].same, `${k}: the GPU window is not the part of the picture the CPU drew: ` + JSON.stringify(r[k]));
    assert(r[k].mean < 0.8 && r[k].max <= 6, `${k}: GPU and CPU differ: ` + JSON.stringify(r[k]));
  }
  assert(r.info.full && !r.info.fullOff, 'the GPU 100% view switched itself off: ' + JSON.stringify(r.info));
  return `mean difference ${r.tone.mean} (tone), ${r.noise.mean} (noise reduction), ${r.turned.mean} (rotated) of 255`;
});

test('export render on the GPU: the same picture as the CPU makes, sharpening and noise reduction included', async () => {
  const r = await page(async () => {
    const E = PJ.Engine, P = PJ.Pipeline, p = PJ.Catalog.state.photos.find(x => x.name === 'building.jpg');
    if (!E.gpuReady() || !E.renderGPUFull) return { skipped: 'no GPU' };
    const run = async (fn) => {
      const s = P.defaultSettings(); fn(s);
      const cpu = await E.renderFull(p, P.clone(s), null, { cpu: true }), g = await E.renderGPUFull(p, P.clone(s), {});
      if (!g) return { none: JSON.stringify(E.gpuInfo()) };
      if (g.width !== cpu.width || g.height !== cpu.height) return { size: `${g.width}x${g.height} / ${cpu.width}x${cpu.height}` };
      let sum = 0, max = 0, n = 0, big = 0; const a = g.data, b = cpu.data;
      for (let i = 0; i < a.length; i += 4) for (let c = 0; c < 3; c++) { const d = Math.abs(a[i + c] - b[i + c]); sum += d; n++; if (d > max) max = d; if (d > 4) big++; }
      return { mean: +(sum / n).toFixed(2), max, over4: +(100 * big / n).toFixed(3) };
    };
    const out = {
      colour: await run(s => { s.vibrance = 30; s.exposure = 0.3; s.saturation = 10; s.grading.midtones.h = 30; s.grading.midtones.s = 20; }),
      sharpen: await run(s => { s.detail.sharpen = 70; s.detail.radius = 1.6; s.detail.masking = 30; }),
      noise: await run(s => { s.detail.nrLuma = 40; s.detail.nrColor = 40; }),
      all: await run(s => { s.exposure = 0.3; s.contrast = 15; s.highlights = -40; s.shadows = 30; s.vibrance = 20; s.texture = 20; s.clarity = 15; s.detail.sharpen = 50; s.detail.nrLuma = 30; s.detail.nrColor = 25; s.geo.rotate = 2; }),
    };
    // the half-float packing behind the colour table: a value just under a power of two must round up to it, not to half of it
    const fast = await E.renderFull(p, P.defaultSettings(), null, {});
    E.dropFull();
    return Object.assign(out, { usedGpu: !!fast.gpu, info: E.gpuInfo() });
  });
  if (r.skipped) return 'skipped: ' + r.skipped;
  for (const k of ['colour', 'sharpen', 'noise', 'all']) {
    assert(!r[k].none && !r[k].size, `${k}: no GPU render of the right size: ` + JSON.stringify(r[k]));
    assert(r[k].mean < 0.6 && r[k].max <= 16 && r[k].over4 < 0.3, `${k}: GPU and CPU differ: ` + JSON.stringify(r[k]));
  }
  assert(r.colour.max <= 4, 'colour edits must agree closely (a rounding slip in the colour table once put green far off on a few colours): ' + JSON.stringify(r.colour));
  assert(r.usedGpu && r.info.full, 'a full-size render did not go to the GPU: ' + JSON.stringify(r.info));
  return `mean difference ${r.colour.mean} / ${r.sharpen.mean} / ${r.noise.mean} / ${r.all.mean} of 255 (colour / sharpening / noise reduction / everything)`;
});

test('Lytro light-field files: a made-up file is read, developed in colour, and refocused', async () => {
  const r = await page(async () => {
    // a small light-field "sensor": lenses 14.2857 pixels apart in a hexagonal grid, each showing one flat colour
    // (a scene in focus) — red on the left half, blue on the right — packed as the Illum packs it (10 bit)
    const w = 600, h = 520, p = 2e-5 / 1.4e-6, ax = p, bx = p / 2, by = p * Math.sqrt(3) / 2, ox = w / 2, oy = h / 2;
    const cfa = [1, 0, 2, 1], px = new Uint16Array(w * h);                       // GRBG: green, red / blue, green
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const dx = x - ox, dy = y - oy, j = Math.round(dy / by), i = Math.round((dx - j * bx) / ax);
      let best = 1e9, cx = 0, cy = 0;
      for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) { const lx = (i + di) * ax + (j + dj) * bx, ly = (j + dj) * by, d = (dx - lx) ** 2 + (dy - ly) ** 2; if (d < best) { best = d; cx = lx; cy = ly; } }
      const inside = best < 36 ? 1 : 0.25, left = cx + ox < w / 2, col = left ? [0.8, 0.15, 0.15] : [0.15, 0.15, 0.8];
      px[y * w + x] = 64 + Math.round(959 * inside * col[cfa[(y & 1) * 2 + (x & 1)]]);
    }
    const raw = new Uint8Array(w * h * 10 / 8);
    for (let o = 0, q = 0; o < w * h; o += 4, q += 5) { raw[q] = px[o] >> 2; raw[q + 1] = px[o + 1] >> 2; raw[q + 2] = px[o + 2] >> 2; raw[q + 3] = px[o + 3] >> 2; raw[q + 4] = (px[o] & 3) | ((px[o + 1] & 3) << 2) | ((px[o + 2] & 3) << 4) | ((px[o + 3] & 3) << 6); }
    const meta = { image: { width: w, height: h, pixelPacking: { bitsPerPixel: 10, endianness: 'little' }, pixelFormat: { black: { gr: 64 }, white: { gr: 1023 } }, mosaic: { tile: 'r,gr:gb,b', upperLeftPixel: 'gr' }, iso: 200, color: { whiteBalanceGain: { r: 1, b: 1 }, ccm: [1, 0, 0, 0, 1, 0, 0, 0, 1] } },
      camera: { make: 'Lytro, Inc.', model: 'ILLUM' }, devices: { clock: { zuluTime: '2014-06-02T01:58:06.885Z' }, sensor: { pixelPitch: 1.4e-6 }, mla: { lensPitch: 2e-5, rotation: 0, scaleFactor: { x: 1, y: 1 }, sensorOffset: { x: 0, y: 0 } }, lens: { fNumber: 2.0, focalLength: 0.0147 }, shutter: { frameExposureDuration: 0.01 } } };
    const parts = [new Uint8Array([0x89, 0x4c, 0x46, 0x50, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 1, 0, 0, 0, 0])];
    const section = (data) => { const head = new Uint8Array(96); head.set([0x89, 0x4c, 0x46, 0x43, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, (data.length >>> 24) & 255, (data.length >>> 16) & 255, (data.length >>> 8) & 255, data.length & 255]); head.set([...'sha1-test'].map(c => c.charCodeAt(0)), 16); parts.push(head, data, new Uint8Array((16 - (data.length % 16)) % 16)); };
    section(new TextEncoder().encode(JSON.stringify(meta))); section(raw);
    const file = new Uint8Array(parts.reduce((a, b) => a + b.length, 0)); { let o = 0; for (const q of parts) { file.set(q, o); o += q.length; } }
    const wk = new Worker(new URL('js/lytroworker.js', location.href).href);
    const ask = (m, tr) => new Promise((res) => { wk.onmessage = (e) => res(e.data); wk.postMessage(m, tr || []); });
    const first = await ask({ id: 1, op: 'render', key: 'k', focus: 0, aperture: 1, scale: 4 });           // not held yet: the bytes are asked for
    const sharp = await ask({ id: 2, op: 'render', key: 'k', focus: 0, aperture: 1, scale: 4, bytes: file });
    const soft = await ask({ id: 3, op: 'render', key: 'k', focus: 16, aperture: 1, scale: 4 });             // held now: no bytes needed
    // all in focus and the depth map (the worker reports progress while it works out the depth: those messages are passed over)
    const askDone = (m) => new Promise((res) => { wk.onmessage = (e) => { if (e.data.progress == null) res(e.data); }; wk.postMessage(m); });
    const allIn = await askDone({ id: 5, op: 'render', key: 'k', focus: 16, aperture: 1, scale: 4, mode: 1 });
    const depthMap = await askDone({ id: 6, op: 'render', key: 'k', focus: 0, aperture: 1, scale: 4, mode: 2 });
    // click to focus: the depth at the red-to-blue edge, which the made-up scene has in focus
    const spot = await askDone({ id: 7, op: 'depthAt', key: 'k', x: 0.5, y: 0.5 });
    const bad = await ask({ id: 4, op: 'render', key: 'other', focus: 0, aperture: 1, scale: 4, bytes: new Uint8Array(200) });
    wk.terminate();
    const at = (im, fx, fy) => { const i = (Math.round(im.height * fy) * im.width + Math.round(im.width * fx)) * 4; return [im.rgba[i], im.rgba[i + 1], im.rgba[i + 2]]; };
    // how many pixels the red-to-blue change takes along the middle row
    const edge = (im) => { const y = im.height >> 1; let a = -1, b = -1; for (let x = 0; x < im.width; x++) { const i = (y * im.width + x) * 4, d = im.rgba[i] - im.rgba[i + 2]; if (a < 0 && d < 100) a = x; if (d < -100) { b = x; break; } } return b - a; };
    return { need: !!first.need, size: sharp.width + 'x' + sharp.height, left: at(sharp, 0.25, 0.5), right: at(sharp, 0.75, 0.5), edgeSharp: edge(sharp), edgeSoft: edge(soft), edgeAll: allIn.error ? -99 : edge(allIn), allSize: allIn.width + 'x' + allIn.height, depthSize: depthMap.error || (depthMap.width + 'x' + depthMap.height), depthGrey: depthMap.rgba ? depthMap.rgba[0] === depthMap.rgba[1] && depthMap.rgba[1] === depthMap.rgba[2] : false, spot: spot.slope, info: sharp.info, bad: bad.error || '', app: !!(PJ.Lytro && PJ.Lytro.is('IMG_0001.LFR') && !PJ.Lytro.is('a.jpg')), raw: PJ.Decode.isRaw('x.lfr') };
  });
  assert(r.need && r.size === '168x146', 'the worker must ask for the file once, and size the picture by its lenses: ' + JSON.stringify(r));
  assert(r.left[0] > 190 && r.left[2] < 130 && r.right[2] > 190 && r.right[0] < 130, 'colours: ' + JSON.stringify(r));
  assert(r.edgeSharp >= 0 && r.edgeSoft > r.edgeSharp + 6, 'refocusing must blur what was in focus: ' + JSON.stringify(r));
  assert(r.allSize === r.size && r.edgeAll >= 0 && r.edgeAll < r.edgeSoft - 6, 'all in focus must find the scene\'s own depth, whatever the focus slider says: ' + JSON.stringify(r));
  assert(r.depthSize === r.size && r.depthGrey, 'the depth map: ' + JSON.stringify(r));
  assert(typeof r.spot === 'number' && Math.abs(r.spot) < 2.5, 'click to focus must find the in-focus edge near 0: ' + JSON.stringify(r));
  assert(r.info.model === 'ILLUM' && r.info.iso === 200 && r.info.captureTime === '2014-06-02T01:58:06' && /not a Lytro/.test(r.bad) && r.app && r.raw, JSON.stringify(r));
  return `edge ${r.edgeSharp} px in focus, ${r.edgeSoft} px refocused, ${r.edgeAll} px all in focus`;
});

test('the map: "Show in grid" narrows the grid, and says why it is empty; a mask that changes nothing yet is tinted', async () => {
  const r = await page(async () => {
    const App = PJ.App, Cat = PJ.Catalog, V = App.viewer, w = (ms) => new Promise(r => setTimeout(r, ms));
    App.runCommand('library'); App.library.setSource('all'); App.refresh();
    const n0 = App.visible().length, two = Cat.state.photos.filter(p => p.kind !== 'video').slice(0, 2), kept = two.map(p => p.exif && p.exif.gps);
    const had = Cat.state.photos.map(p => p.exif && p.exif.gps); Cat.state.photos.forEach(p => { if (p.exif) delete p.exif.gps; });
    App.setModule('map'); App.refresh(); await w(200);
    const emptyNote = !document.querySelector('.map-none').classList.contains('hidden');
    two.forEach((p, i) => { p.exif = p.exif || {}; p.exif.gps = { lat: 47.6 + i * 0.01, lon: -122.3 }; });
    App.refresh(); await w(200);
    const note = !document.querySelector('.map-none').classList.contains('hidden');
    App.library.setGeoFilter(two.map(p => p.id)); await w(300);
    const narrowed = App.visible().length, mode = App.library.view.mode;
    App.library.setGeoFilter(null); await w(200);
    const cleared = App.visible().length;
    Cat.state.photos.forEach((p, i) => { if (p.exif) { if (had[i]) p.exif.gps = had[i]; else delete p.exif.gps; } });
    App.refresh();
    // a mask whose sliders are all at 0 is tinted so that it can be seen
    const p = two[0]; App.selectIds([p.id]); App.setModule('develop'); await w(600);
    const before = PJ.Pipeline.clone(p.settings.masks || []);
    p.settings.masks = [{ id: 'mk_t', name: 'T', type: 'linear', x0: 0.5, y0: 0.2, x1: 0.5, y1: 0.6, adj: PJ.Pipeline.defaultLocalAdj() }];
    V.setTool('mask'); V.st.maskIdx = 0;
    const fresh = V.maskFresh(); p.settings.masks[0].adj.exposure = 1; const used = V.maskFresh();
    V.setTool('none'); p.settings.masks = before; V.update('commit'); App.runCommand('library');
    return { n0, emptyNote, note, narrowed, mode, cleared, fresh, used };
  });
  assert(r.emptyNote && !r.note && r.narrowed === 2 && r.mode === 'grid' && r.cleared === r.n0 && r.fresh === true && r.used === false, JSON.stringify(r));
});

test('export: the location can be left out of the camera data; a logo is laid over the picture', async () => {
  const r = await page(async (dir) => {
    const A = PJ.API, X = PJ.Exporter, Cat = PJ.Catalog, D = PJ.Decode, p = Cat.state.photos.find(x => x.name === 'gradient.jpg'), out = {};
    const exp = async (o) => (await X.exportPhotos([p], Object.assign({}, X.DEFAULTS, { dest: 'choose', folder: dir, reveal: false, conflict: 'overwrite', resize: 'long', long: 800 }, o)))[0];
    const had = p.gps; p.gps = { lat: 48.5, lon: -122.25 };
    try {
      for (const md of ['all', 'nogps', 'none']) {
        const e = await exp({ metadata: md, template: 'gps-' + md });
        const ex = D.parseExif(await A.readFile(e.path)) || {};
        out[md] = e.ok ? (ex.gps ? ex.gps.lat : null) : 'failed: ' + e.error;
      }
    } finally { if (had) p.gps = had; else delete p.gps; }
    const logo = Cat.state.photos.find(x => x !== p && x.kind !== 'video' && /\.(jpe?g|png)$/i.test(x.name));
    const corner = async (path) => { const bm = await createImageBitmap(new Blob([await A.readFile(path)])); const c = new OffscreenCanvas(bm.width, bm.height), g = c.getContext('2d', { willReadFrequently: true }); g.drawImage(bm, 0, 0); return g.getImageData(bm.width - 120, bm.height - 80, 80, 40).data; };
    const plain = await exp({ template: 'wm-plain' }), marked = await exp({ template: 'wm-logo', wm: true, wmKind: 'image', wmImage: logo.path, wmLogoSize: 30, wmOpacity: 100 });
    const gone = await exp({ template: 'wm-gone', wm: true, wmKind: 'image', wmImage: A.joinPath(dir, 'no-such-logo.png') });
    const a = await corner(plain.path), b = await corner(marked.path); let diff = 0; for (let i = 0; i < a.length; i++) diff += Math.abs(a[i] - b[i]);
    out.logoDiff = diff / a.length; out.goneOk = gone.ok; out.goneWarn = (gone.warnings || []).join(' ');
    return out;
  }, outDir);
  near(r.all, 48.5, 1e-3, 'location in a full export');
  assert(r.nogps === null && r.none === null, 'the location must be left out: ' + JSON.stringify(r));
  assert(r.logoDiff > 2, 'the logo was not drawn: ' + JSON.stringify(r));
  assert(r.goneOk && /logo could not be read/.test(r.goneWarn), 'a missing logo must be reported, not fail the export: ' + JSON.stringify(r));
});

test('the map: photos are placed by hand and from a GPX track log; a change of place can be undone', async () => {
  const r = await page(async () => {
    const App = PJ.App, Cat = PJ.Catalog, M = PJ.MapView, w = (ms) => new Promise(r => setTimeout(r, ms));
    const gpx = '<gpx><trk><trkseg><trkpt lat="47.60" lon="-122.30"><ele>5</ele><time>2024-05-01T10:00:00Z</time></trkpt><trkpt lat="47.70" lon="-122.20"><time>2024-05-01T10:10:00Z</time></trkpt><trkpt lat="1" lon="2"></trkpt></trkseg></trk></gpx>';
    const pts = M.parseGpx(gpx);
    // a camera set to UTC−7: 03:05 local is 10:05 UTC, half-way along the track; 09:00 local is hours off it
    const shots = [{ captureTime: '2024-05-01T03:05:00', exif: {} }, { captureTime: '2024-05-01T09:00:00', exif: {} }, { captureTime: '2024-05-01T03:02:00', exif: { gps: { lat: 10, lon: 10 } } }];
    const m = M.matchTrack(shots, pts, -420, 10, true), all = M.matchTrack(shots, pts, -420, 10, false);
    App.runCommand('library'); App.library.setSource('all'); App.setModule('map'); App.refresh(); await w(200);
    const p = Cat.state.photos.find(x => x.kind !== 'video'), had = p.gps, camera = p.exif && p.exif.gps;
    App.library.map.setPlace([p], { lat: 47.62, lon: -122.35 });
    const placed = Cat.gpsOf(p);
    App.library.map.setPlace([p], null);
    const off = Cat.gpsOf(p);
    const undo = document.querySelector('.map-tools button[title^="Undo"]'); undo.click(); const back = Cat.gpsOf(p); undo.click(); undo.click();
    const restored = JSON.stringify(p.gps || null) === JSON.stringify(had || null);
    App.runCommand('library');
    return { pts: pts.length, matched: m.length, lat: m[0] && m[0].lat, lon: m[0] && m[0].lon, all: all.length, placed, off, back, restored, camera: !!camera };
  });
  assert(r.pts === 2 && r.matched === 1 && r.all === 2, 'track matching: ' + JSON.stringify(r));
  near(r.lat, 47.65, 1e-6, 'latitude between two track points'); near(r.lon, -122.25, 1e-6, 'longitude between two track points');
  assert(r.placed && r.placed.lat === 47.62 && r.off === null && r.back && r.back.lat === 47.62 && r.restored, 'placing and undoing: ' + JSON.stringify(r));
});

test('time-lapse: photos become a video of the right size and length', async () => {
  const r = await page(async (dir) => {
    const Cat = PJ.Catalog, T = PJ.Timelapse;
    if (!PJ.VExport.hasWebCodecs()) return { skipped: true };
    const ps = Cat.state.photos.filter(p => p.kind !== 'video').slice(0, 3);
    const made = await T.make(ps, Object.assign({}, T.DEFAULTS, { folder: dir, size: '720', hold: 2, fps: 24, shape: '16:9' }), null, { cancelled: false });
    const m = await PJ.MP4.demux(await PJ.Video.reader(made.path));
    const stopped = await T.make(ps, Object.assign({}, T.DEFAULTS, { folder: dir, size: '720' }), null, { cancelled: true });
    return { n: ps.length, frames: m.video.frameCount, w: m.video.width, h: m.video.height, codec: m.video.codec, seconds: made.seconds, stopped: stopped === null, size: T.frameSize({ size: '1080', shape: '9:16' }, ps[0]) };
  }, outDir);
  if (r.skipped) return 'skipped (no video encoder)';
  assert(r.frames === r.n * 2 && r.w === 1280 && r.h === 720 && r.stopped, JSON.stringify(r));
  assert(r.size[0] === 1080 && r.size[1] === 1920, 'an upright frame: ' + JSON.stringify(r.size));
  return `${r.n} photos → ${r.frames} frames, ${r.w} × ${r.h}, ${r.codec.slice(0, 4)}`;
});

test('culling: a blurred copy of a photo scores as less sharp; focus peaking marks edges and nothing when off', async () => {
  const r = await page(async () => {
    const App = PJ.App, V = App.viewer, Cat = PJ.Catalog, E = PJ.Engine, w = (ms) => new Promise(r => setTimeout(r, ms));
    const ps = Cat.state.photos.filter(p => p.kind !== 'video');
    for (const p of ps) { delete p.sharp; await E.measureSharpness(p); }
    const best = ps.slice().sort((a, b) => b.sharp - a.sharp)[0];
    const px = (await E.ensureSource(best, 'any')).proxy, d = px.data, W = px.width, soft = new Uint8ClampedArray(d.length);
    for (let i = 0; i < d.length; i++) { const x = (i >> 2) % W; soft[i] = x > 3 && x < W - 4 && i > W * 16 && i < d.length - W * 16 ? (d[i - 12] + d[i - 8] + d[i - 4] + d[i] + d[i + 4] + d[i + 8] + d[i + 12] + d[i - W * 4] + d[i + W * 4] + d[i - W * 8] + d[i + W * 8]) / 11 : d[i]; }
    const sharp = E.sharpness(px), blurred = E.sharpness({ width: px.width, height: px.height, data: soft });
    App.setModule('develop'); App.selectIds([best.id]);
    for (let i = 0; i < 300; i++) { await w(50); const a = V.st.after; if (V.st.photo === best && a && a.level === 'proxy' && !V.st.busy) break; }
    const pk = document.querySelectorAll('#viewer canvas')[1];
    const marks = () => { const c = pk.getContext('2d').getImageData(0, 0, pk.width, pk.height).data; let n = 0; for (let i = 3; i < c.length; i += 4) if (c[i]) n++; return n; };
    V.togglePeaking(true); await w(150); const on = marks();
    V.togglePeaking(false); await w(100); const off = marks();
    App.runCommand('library');
    return { name: best.name, sharp, blurred, on, off, scored: ps.filter(p => p.sharp != null).length, n: ps.length };
  });
  assert(r.scored === r.n && r.sharp > 0 && r.blurred < r.sharp * 0.9, 'sharpness: ' + JSON.stringify(r));
  assert(r.on > 50 && r.off === 0, 'focus peaking: ' + JSON.stringify(r));
  return `${r.name}: ${r.sharp} sharp, ${r.blurred} blurred; ${r.on} pixels marked`;
});

test('AI noise reduction and AI upscaling: the models run here, tile by tile, in 8 and 16 bits', async () => {
  const r = await page(async () => {
    const En = PJ.Enhance;
    if (!En || !En.available()) return { skipped: 'not offered on this platform' };
    if ((await En.missing('denoise')).length || (await En.missing('upscale')).length) return { skipped: 'the model files are not installed' };
    // a soft colour ramp with a hard edge, and the same with grain on it (the tiles are made small enough to need several)
    const W = 176, H = 144, n = W * H, clean = new Uint8ClampedArray(n * 4), noisy = new Uint8ClampedArray(n * 4);
    let seed = 7; const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const q = (y * W + x) * 4, edge = x > W * 0.6 ? 60 : 0;
      const c = [70 + x * 0.5 + edge, 90 + y * 0.4, 150 - x * 0.3];
      for (let k = 0; k < 3; k++) { clean[q + k] = c[k]; noisy[q + k] = c[k] + (rnd() + rnd() + rnd() - 1.5) * 44; }
      clean[q + 3] = noisy[q + 3] = 255;
    }
    const rms = (a) => { let s = 0; for (let i = 0; i < a.length; i += 4) for (let k = 0; k < 3; k++) { const d = a[i + k] - clean[i + k]; s += d * d; } return Math.sqrt(s / (n * 3)); };
    const K = En.KINDS.denoise, tile = K.tile; K.tile = 96;
    let full, half, deep, up;
    try {
      full = await En.run('denoise', { width: W, height: H, data: noisy, channels: 4, max: 255 }, {});
      half = await En.run('denoise', { width: W, height: H, data: noisy, channels: 4, max: 255 }, { amount: 0.5 });
      const d16 = new Uint16Array(n * 3); for (let i = 0, k = 0; i < n * 4; i += 4, k += 3) { d16[k] = noisy[i] * 257; d16[k + 1] = noisy[i + 1] * 257; d16[k + 2] = noisy[i + 2] * 257; }
      deep = await En.run('denoise', { width: W, height: H, data: d16, channels: 3, max: 65535 }, {});
    } finally { K.tile = tile; }
    up = await En.run('upscale', { width: W, height: H, data: clean, channels: 4, max: 255 }, { out: 2 });
    const stopped = await En.run('upscale', { width: W, height: H, data: clean, channels: 4, max: 255 }, { out: 2, signal: { cancelled: true } });
    let deepDiff = 0; for (let i = 0, k = 0; i < n * 4; i += 4, k += 3) deepDiff = Math.max(deepDiff, Math.abs(deep.data[k] / 257 - full.data[i]));
    // the middle of the enlarged picture must still be the picture: its mean colour against the original's
    let mu = 0, mo = 0; for (let i = 0; i < up.data.length; i += 4) mu += up.data[i]; for (let i = 0; i < clean.length; i += 4) mo += clean[i];
    En.release();
    return { before: rms(noisy), after: rms(full.data), halfway: rms(half.data), backend: full.backend, adapter: full.adapter, deep: deep.data instanceof Uint16Array && deep.data.length === n * 3, deepDiff,
      up: [up.width, up.height], upMean: Math.abs(mu / (up.data.length / 4) - mo / n), stopped: stopped === null, ms: Math.round(full.ms) };
  });
  if (r.skipped) return 'skipped (' + r.skipped + ')';
  assert(r.after < r.before * 0.5, 'the grain must be more than halved: ' + JSON.stringify(r));
  assert(r.halfway > r.after && r.halfway < r.before, 'Amount 50% must lie between the two: ' + JSON.stringify(r));
  assert(r.deep && r.deepDiff < 3, '16-bit input must give the same picture in 16 bits: ' + JSON.stringify(r));
  assert(r.up[0] === 352 && r.up[1] === 288 && r.upMean < 4 && r.stopped, 'upscaling: ' + JSON.stringify(r));
  return `grain ${r.before.toFixed(1)} → ${r.after.toFixed(1)} levels on ${r.backend === 'webgpu' ? (r.adapter || 'the graphics card') : 'the processor'}; enlarged to ${r.up[0]} × ${r.up[1]}`;
});

test('layers: blend modes, opacity, masks and adjustments put a picture together; a composition is exported and kept in the catalog', async () => {
  const r = await page(async (dir) => {
    const App = PJ.App, Cat = PJ.Catalog, LY = PJ.Layers, L = App.layers, w = (ms) => new Promise(r => setTimeout(r, ms));
    // the compositor on its own: two colours, every way of laying one on the other
    const W = 40, H = 20, mk = (extra) => ({ w: W, h: H, bg: '#000000', layers: [
      { id: 'a', type: 'fill', color: '#ff0000', opacity: 100, x: W / 2, y: H / 2, w: W, h: H, scale: 1 },
      Object.assign({ id: 'b', type: 'fill', color: '#00ff00', opacity: 100, x: W / 2, y: H / 2, w: W, h: H, scale: 1 }, extra)] });
    const half = new OffscreenCanvas(W, H), hx = half.getContext('2d'); hx.fillStyle = '#fff'; hx.fillRect(W / 2, 0, W / 2, H);      // a mask: only the right half shows
    const px = (doc, mask, x) => { const c = new OffscreenCanvas(W, H); LY.compose(c, doc, 1, () => null, (l) => l.id === 'b' ? mask || null : null); return Array.from(c.getContext('2d').getImageData(x == null ? 5 : x, 10, 1, 1).data.slice(0, 3)); };
    const out = { normal: px(mk({})), multiply: px(mk({ blend: 'multiply' })), screen: px(mk({ blend: 'screen' })), half: px(mk({ opacity: 50 })), hidden: px(mk({ visible: false })),
      maskLeft: px(mk({}), half, 5), maskRight: px(mk({}), half, 35) };
    const grey = mk({}); grey.layers.push({ id: 'c', type: 'adjust', saturation: -100, opacity: 100, x: W / 2, y: H / 2, w: W, h: H, scale: 1 });
    out.grey = px(grey);
    const small = mk({ scale: 0.5 }); out.smallIn = px(small, null, 20); out.smallOut = px(small, null, 2);      // a layer at half size covers only the middle
    out.box = LY.toLayer({ x: 100, y: 50, w: 40, h: 20, scale: 2, rot: 90 }, 100, 90).map(v => Math.round(v));     // a turned layer: the point below its centre is at its right edge
    // through the tab: a composition from two photos, a text layer, undo, export, and the catalog keeps it
    const had = Cat.state.comps.length, ps = Cat.state.photos.filter(p => p.kind !== 'video').slice(0, 2);
    App.setModule('layers');
    const d = L.newFromPhotos(ps); await w(300);
    out.doc = [d.w, d.h, d.layers.length, d.layers[0].type]; out.first = [ps[0].width, ps[0].height];
    L.addText(); out.withText = d.layers.length; L.undo(); out.undone = d.layers.length; L.redo(); out.redone = d.layers.length;
    const e = await L.exportTo({ folder: dir, name: 'layers-suite', format: 'png', conflict: 'overwrite' });
    const bm = await createImageBitmap(new Blob([await PJ.API.readFile(e.path)]));
    out.file = [bm.width, bm.height];
    await Cat.save();
    const saved = await PJ.API.loadCatalog();
    out.saved = [saved.version, (saved.comps || []).length - had, saved.comps[saved.comps.length - 1].layers.length];
    Cat.state.comps.length = had; L.open(Cat.state.comps[0] || null); await Cat.save();
    const plain = await PJ.API.loadCatalog(); out.plain = [plain.version, (plain.comps || []).length - had];
    App.runCommand('library');
    return out;
  }, outDir);
  const is = (a, b, t) => a.every((v, i) => Math.abs(v - b[i]) <= (t || 2));
  assert(is(r.normal, [0, 255, 0]) && is(r.multiply, [0, 0, 0]) && is(r.screen, [255, 255, 0]) && is(r.half, [128, 128, 0], 3) && is(r.hidden, [255, 0, 0]), 'blend modes and opacity: ' + JSON.stringify(r));
  assert(is(r.maskLeft, [255, 0, 0]) && is(r.maskRight, [0, 255, 0]), 'a mask must hide its layer only where it says: ' + JSON.stringify(r));
  assert(Math.abs(r.grey[0] - r.grey[1]) <= 2 && Math.abs(r.grey[1] - r.grey[2]) <= 2 && r.grey[1] > 100, 'an adjustment layer must act on what lies below: ' + JSON.stringify(r.grey));
  assert(is(r.smallIn, [0, 255, 0]) && is(r.smallOut, [255, 0, 0]) && r.box[0] === 40 && r.box[1] === 10, 'placing a layer: ' + JSON.stringify(r));
  assert(r.doc[0] === r.first[0] && r.doc[1] === r.first[1] && r.doc[2] === 2 && r.doc[3] === 'photo', 'a composition takes its size from the first photo: ' + JSON.stringify(r));
  assert(r.withText === 3 && r.undone === 2 && r.redone === 3, 'undo and redo: ' + JSON.stringify(r));
  assert(r.file[0] === r.doc[0] && r.file[1] === r.doc[1], 'the export has the composition\'s size: ' + JSON.stringify(r));
  assert(r.saved[0] === 4 && r.saved[1] === 1 && r.saved[2] === 3 && r.plain[0] === 4 && r.plain[1] === 0, 'the catalog keeps compositions, and still saves once they are deleted: ' + JSON.stringify(r));
  return `${r.doc[0]} × ${r.doc[1]} composition exported`;
});

test('layers: painting, selections, fills, the magic wand, layer styles, flatten and history', async () => {
  const r = await page(async () => {
    const App = PJ.App, Cat = PJ.Catalog, L = App.layers, w = (ms) => new Promise(r => setTimeout(r, ms));
    const had = Cat.state.comps.length, out = {};
    App.setModule('layers');
    L.open(L.addDoc('Paint test', 400, 300, '#ffffff'));
    const px = (x, y) => { L.draw(); return Array.from(L.preview().getContext('2d', { willReadFrequently: true }).getImageData(x, y, 1, 1).data.slice(0, 3)); };
    L.addPaint(); L.setColors('#ff0000', '#ffffff'); L.brush.size = 40; L.brush.hard = 100; L.brush.opacity = 100;
    L.strokeThrough([[50, 150], [350, 150]], false);
    out.stroke = px(200, 150); out.beside = px(200, 60);
    L.brush.opacity = 50; L.strokeThrough([[50, 250], [350, 250]], false); out.halfStroke = px(200, 250); L.brush.opacity = 100;
    // a selection says where a fill goes; the eraser takes paint away again
    L.selectRect(0, 0, 200, 300); out.box = L.selectionBox();
    L.fillWith('#0000ff'); out.inside = px(100, 60); out.outside = px(300, 60);
    L.strokeThrough([[20, 60], [380, 60]], true); out.erasedIn = px(100, 60); out.erasedOut = px(300, 60);
    L.deselect(); out.noSel = L.selection() === null;
    // the magic wand finds the blue half below the erased line (the fill went over the red strokes there)
    L.opt.tol = 20; L.opt.contig = true; L.wandAt(100, 110); out.wand = L.selectionBox(); L.selectInverse(); out.inverse = L.selectionBox(); L.deselect();
    // an outline round the layer shows outside what is painted
    out.beforeStyle = px(215, 110);
    L.setStyle(L.sel(), { stroke: { color: '#00ff00', size: 10 } }); out.outline = px(206, 110); out.farFromIt = px(300, 20);
    L.addText(); out.text = L.sel().type;
    const n = L.doc.layers.length; await L.flatten(); out.flat = [n, L.doc.layers.length, L.doc.layers[0].type, L.pixOf(L.doc.layers[0]).width];
    out.afterFlat = px(206, 110);
    const hst = L.history(); out.labels = hst.labels; L.undo(); out.undone = L.doc.layers.length; L.goto(0); out.start = L.doc.layers.length; L.goto(hst.at); out.back = L.doc.layers.length;
    out.keys = L.storeKeys().filter(k => k.startsWith('lp_')).length;
    Cat.state.comps.length = had; L.open(Cat.state.comps[0] || null); await Cat.save(); App.runCommand('library');
    return out;
  });
  const is = (a, b, t) => a.every((v, i) => Math.abs(v - b[i]) <= (t || 3));
  assert(is(r.stroke, [255, 0, 0]) && is(r.beside, [255, 255, 255]) && is(r.halfStroke, [255, 128, 128], 6), 'the brush: ' + JSON.stringify(r));
  assert(is(r.box, [0, 0, 200, 300], 2) && is(r.inside, [0, 0, 255]) && is(r.outside, [255, 255, 255]), 'a fill stays inside the selection: ' + JSON.stringify(r));
  assert(is(r.erasedIn, [255, 255, 255]) && is(r.erasedOut, [255, 255, 255]) && r.noSel, 'the eraser: ' + JSON.stringify(r));
  assert(r.wand && r.wand[0] <= 2 && Math.abs(r.wand[2] - 200) <= 3 && r.wand[1] > 60 && r.wand[1] < 95 && r.wand[1] + r.wand[3] >= 298 && r.inverse && r.inverse[2] >= 398, 'the magic wand and the inverse: ' + JSON.stringify(r));
  assert(is(r.beforeStyle, [255, 255, 255]) && is(r.outline, [0, 255, 0], 8) && is(r.farFromIt, [255, 255, 255]), 'the outline style: ' + JSON.stringify(r));
  assert(r.flat[0] === 2 && r.flat[1] === 1 && r.flat[2] === 'paint' && r.flat[3] === 400 && is(r.afterFlat, [0, 255, 0], 8), 'flatten keeps the picture: ' + JSON.stringify(r));
  assert(r.labels.includes('Brush') && r.labels.includes('Fill') && r.labels.includes('Eraser') && r.labels.includes('Layer style') && r.labels[r.labels.length - 1] === 'Flatten image' && r.undone === 2 && r.start === 0 && r.back === 1 && r.keys > 0, 'history: ' + JSON.stringify(r));
  return `${r.labels.length} history steps`;
});

test('layers: the magic wand takes a grainy area whole and follows its edge; quick selection grows from the brush to the edges', async () => {
  const r = await page(async () => {
    const LY = PJ.Layers, App = PJ.App, Cat = PJ.Catalog, L = App.layers, out = {};
    // a blue disc on grey, with grain all over and white specks in it — what a photo's "one colour" area is really like
    const W = 220, H = 180, cx = 110, cy = 90, rad = 55, d = new Uint8ClampedArray(W * H * 4);
    let seed = 11; const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4, t = Math.max(0, Math.min(1, rad + 0.5 - Math.hypot(x - cx, y - cy))), n = (rnd() - 0.5) * 30;
      const c = [200 + (60 - 200) * t, 200 + (90 - 200) * t, 200 + (160 - 200) * t];
      for (let k = 0; k < 3; k++) d[i + k] = c[k] + n;
      d[i + 3] = 255;
    }
    for (let k = 0; k < 40; k++) { const a = rnd() * 6.283, q = rnd() * 40, x = Math.round(cx + Math.cos(a) * q), y = Math.round(cy + Math.sin(a) * q), i = (y * W + x) * 4; d[i] = d[i + 1] = d[i + 2] = 255; }
    const inside = (m, lim) => { let n = 0; for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (Math.hypot(x - cx, y - cy) < lim && m[y * W + x] < 128) n++; return n; };
    const outside = (m, lim) => { let n = 0; for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (Math.hypot(x - cx, y - cy) > lim && m[y * W + x] >= 128) n++; return n; };
    const area = (m) => { let n = 0; for (let i = 0; i < m.length; i++) n += m[i] / 255; return n; };
    out.oldHoles = inside(LY.flood(d, W, H, cx, cy, 32, false), rad - 6);            // the plain flood fill the wand used to be
    const P0 = LY.planes(d, W, H), s = cy * W + cx;
    let m = LY.region(P0, [s], [P0.r[s], P0.g[s], P0.b[s], P0.a[s]], 32, { contig: true, edge: 0.3 });
    out.holes = inside(m, rad - 6); LY.fillHoles(m, W, H, 90); out.filled = inside(m, rad - 6);
    m = LY.refineEdges(m, P0.lum, W, H, 3);
    out.area = area(m) / (Math.PI * rad * rad); out.spill = outside(m, rad + 4); out.missing = inside(m, rad - 4);
    let softRim = 0; for (let i = 0; i < m.length; i++) if (m[i] > 20 && m[i] < 235) softRim++; out.softRim = softRim;
    // the tools themselves, on a picture with a blue rectangle
    const had = Cat.state.comps.length;
    App.setModule('layers');
    L.open(L.addDoc('Select test', 400, 300, '#ffffff'));
    L.addPaint(); L.selectRect(100, 80, 200, 140); L.fillWith('#2050c0'); L.deselect();
    L.opt.tol = 32; L.opt.contig = true; L.opt.refine = true; L.opt.holes = true;
    L.wandAt(200, 150); out.wand = L.selectionBox(); L.deselect();
    L.quick.size = 40; L.quickStroke([[150, 150], [250, 150]], false); out.quick = L.selectionBox();
    L.quickStroke([[30, 30]], true); out.afterTakingAwayOutside = L.selectionBox();
    L.quickStroke([[150, 150], [250, 150]], true); out.afterTakingAway = L.selection() === null;
    L.onKey({ key: 'w' }); out.keyW = L.tool; L.onKey({ key: 'W', shiftKey: true }); out.keyShiftW = L.tool; L.setTool('move');
    Cat.state.comps.length = had; L.open(Cat.state.comps[0] || null); await Cat.save(); App.runCommand('library');
    return out;
  });
  const near4 = (b, want, t) => b && b.every((v, i) => Math.abs(v - want[i]) <= t);
  assert(r.oldHoles > 20 && r.holes < r.oldHoles / 4 && r.filled === 0, 'grain and specks must not leave holes: ' + JSON.stringify(r));
  assert(Math.abs(r.area - 1) < 0.05 && r.spill === 0 && r.missing === 0 && r.softRim > 40, 'the outline must sit on the edge, and be soft, not stepped: ' + JSON.stringify(r));
  assert(near4(r.wand, [100, 80, 200, 140], 4), 'the wand on a flat area: ' + JSON.stringify(r));
  assert(near4(r.quick, [100, 80, 200, 140], 5) && near4(r.afterTakingAwayOutside, [100, 80, 200, 140], 5) && r.afterTakingAway, 'quick selection: ' + JSON.stringify(r));
  assert(r.keyW === 'quick' && r.keyShiftW === 'wand', 'the keys: ' + JSON.stringify(r));
  return `holes ${r.oldHoles} → ${r.holes} → ${r.filled}, area ${(r.area * 100).toFixed(1)}% of the true one`;
});

test('layers: content-aware fill, clone stamp, copy and paste, changing the selection, an outline, turning the picture, right-click', async () => {
  const r = await page(async () => {
    const App = PJ.App, Cat = PJ.Catalog, L = App.layers, out = {}, had = Cat.state.comps.length;
    App.setModule('layers');
    L.open(L.addDoc('Tools test', 400, 300, '#ffffff'));
    const px = (x, y) => { L.draw(); return Array.from(L.preview().getContext('2d', { willReadFrequently: true }).getImageData(x, y, 1, 1).data.slice(0, 3)); };
    L.addPaint(); L.fillWith('#2050c0');
    L.selectRect(180, 130, 40, 40); L.fillWith('#ff0000'); L.deselect(); out.spot = px(200, 150);
    // a red square on blue: selected with a little room and filled from its surroundings, it is gone
    L.selectRect(170, 120, 60, 60); out.menu = L.contextItems().map(i => i === '-' ? '-' : i.label);
    await L.contentFill(); L.deselect(); out.filled = px(200, 150); out.around = px(120, 150);
    // the clone stamp carries a place of the picture to another
    L.selectRect(40, 40, 30, 30); L.fillWith('#ff0000'); L.deselect();
    L.brush.size = 24; L.brush.hard = 100; L.brush.opacity = 100;
    await L.stampStroke([55, 55], [[320, 230]]); out.stamped = px(320, 230); out.besideStamp = px(350, 230);
    // copy and paste: the selected part on a layer of its own
    L.selectRect(40, 40, 30, 30); await L.copySel(false); L.paste();
    const p = L.sel(); out.pasted = [p.type, Math.round(p.w), Math.round(p.h), Math.round(p.x), Math.round(p.y)]; p.x = 300; p.y = 60; L.commit('Move'); out.pastedAt = px(300, 60);
    // the selection made larger and smaller; a line along it
    L.selectRect(100, 100, 100, 100); L.modifySelection('expand', 10); out.expanded = L.selectionBox(); L.modifySelection('contract', 20); out.contracted = L.selectionBox();
    L.selectRect(100, 180, 100, 60); L.setColors('#00ff00', '#ffffff'); L.strokeSelection(8); L.deselect(); out.line = px(100, 210); out.inside = px(150, 210);
    // the whole picture turned a quarter clockwise: what was at (55, 55) is at (300 − 55, 55)
    out.before = px(55, 55); L.rotateCanvas(true); out.size = [L.doc.w, L.doc.h]; out.turned = px(245, 55);
    L.resizeImage(0.5); out.half = [L.doc.w, L.doc.h]; out.turnedHalf = px(122, 27);
    L.onKey({ key: 'j' }); out.keyJ = L.tool; L.onKey({ key: 's' }); out.keyS = L.tool; L.setTool('move');
    out.labels = L.history().labels;
    Cat.state.comps.length = had; L.open(Cat.state.comps[0] || null); await Cat.save(); App.runCommand('library');
    return out;
  });
  const is = (a, b, t) => a.every((v, i) => Math.abs(v - b[i]) <= (t || 6)), blue = [32, 80, 192], red = [255, 0, 0];
  assert(is(r.spot, red) && is(r.filled, blue, 14) && is(r.around, blue), 'content-aware fill must take the square away: ' + JSON.stringify(r));
  assert(r.menu.includes('Content-Aware Fill') && r.menu.includes('Deselect') && r.menu.includes('Expand…'), 'the right-click menu with a selection: ' + JSON.stringify(r.menu));
  assert(is(r.stamped, red) && is(r.besideStamp, blue), 'the clone stamp: ' + JSON.stringify(r));
  assert(r.pasted[0] === 'paint' && r.pasted[1] === 30 && r.pasted[2] === 30 && r.pasted[3] === 55 && r.pasted[4] === 55 && is(r.pastedAt, red), 'copy and paste: ' + JSON.stringify(r));
  const box = (b, w, t) => b && b.every((v, i) => Math.abs(v - w[i]) <= t);
  assert(box(r.expanded, [90, 90, 120, 120], 4) && box(r.contracted, [110, 110, 80, 80], 5), 'expand and contract: ' + JSON.stringify(r));
  assert(is(r.line, [0, 255, 0], 20) && is(r.inside, blue), 'a line along the selection: ' + JSON.stringify(r));
  assert(is(r.before, red) && r.size[0] === 300 && r.size[1] === 400 && is(r.turned, red) && r.half[0] === 150 && r.half[1] === 200 && is(r.turnedHalf, red, 12), 'turning and resizing the picture: ' + JSON.stringify(r));
  assert(r.keyJ === 'heal' && r.keyS === 'stamp' && ['Content-aware fill', 'Clone stamp', 'Paste', 'Stroke', 'Rotate 90° clockwise', 'Image size'].every(x => r.labels.includes(x)), 'keys and history: ' + JSON.stringify(r));
});

test('AI fill and the best-quality upscaler: the fill model takes a thing out of a layered picture; the larger network enlarges', async () => {
  const r = await page(async () => {
    const En = PJ.Enhance, App = PJ.App, Cat = PJ.Catalog, L = App.layers, out = {}, had = Cat.state.comps.length;
    if (!En || !En.available()) return { skipped: 'not offered on this platform' };
    if ((await En.missing('inpaint')).length || (await En.missing('upscaleHQ')).length) return { skipped: 'the model files are not installed' };
    App.setModule('layers');
    L.open(L.addDoc('AI fill test', 400, 300, '#ffffff'));
    const px = (x, y) => { L.draw(); return Array.from(L.preview().getContext('2d', { willReadFrequently: true }).getImageData(x, y, 1, 1).data.slice(0, 3)); };
    L.addPaint(); L.fillWith('#2050c0');
    L.selectRect(180, 130, 40, 40); L.fillWith('#ff0000'); L.deselect(); out.spot = px(200, 150);
    L.selectRect(165, 115, 70, 70); await L.contentFill(null, null, 'ai'); L.deselect();
    out.filled = px(200, 150); out.around = px(60, 60); out.layers = L.doc.layers.map(l => l.name); out.labels = L.history().labels;
    Cat.state.comps.length = had; L.open(Cat.state.comps[0] || null); await Cat.save(); App.runCommand('library');
    // the larger upscaler: twice the size, still the same picture
    const W = 96, H = 80, n = W * H, d = new Uint8ClampedArray(n * 4);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const q = (y * W + x) * 4; d[q] = 60 + x; d[q + 1] = 90 + y; d[q + 2] = x > 50 ? 200 : 120; d[q + 3] = 255; }
    const up = await En.run('upscaleHQ', { width: W, height: H, data: d, channels: 4, max: 255 }, { out: 2 });
    let mu = 0, mo = 0; for (let i = 0; i < up.data.length; i += 4) mu += up.data[i]; for (let i = 0; i < d.length; i += 4) mo += d[i];
    out.up = [up.width, up.height]; out.upMean = Math.abs(mu / (up.data.length / 4) - mo / n); out.backend = up.backend;
    En.release();
    return out;
  });
  if (r.skipped) return 'skipped (' + r.skipped + ')';
  const f = r.filled;
  assert(r.spot[0] > 240 && f[0] < 110 && f[2] > 130 && f[2] > f[0] + 60, 'the red square must be gone: ' + JSON.stringify(r));
  assert(Math.abs(r.around[0] - 32) < 6 && Math.abs(r.around[2] - 192) < 6, 'the rest of the picture must be left alone: ' + JSON.stringify(r));
  assert(r.layers.length === 1 && r.labels.includes('AI fill'), 'the fill goes into the painted layer, and into the history: ' + JSON.stringify(r));
  assert(r.up[0] === 192 && r.up[1] === 160 && r.upMean < 5, 'the best-quality upscaler: ' + JSON.stringify(r));
  return `filled to ${f.join(', ')}; enlarged to ${r.up[0]} × ${r.up[1]} on ${r.backend === 'webgpu' ? 'the graphics card' : 'the processor'}`;
});

test('layers: folders, clipping, the graphics-card compositor in 16 bits, curves, levels, hue/saturation and gradient fills', async () => {
  const r = await page(async () => {
    const App = PJ.App, Cat = PJ.Catalog, L = App.layers, LY = PJ.Layers, out = {}, had = Cat.state.comps.length;
    out.gl = PJ.LayerGL.available();
    if (!out.gl) return { skipped: 'the graphics card cannot put layers together here' };
    App.setModule('layers');
    L.open(L.addDoc('Folders test', 400, 300, '#ffffff'));
    const px = (x, y) => { L.draw(); return Array.from(L.preview().getContext('2d', { willReadFrequently: true }).getImageData(x, y, 1, 1).data.slice(0, 3)); };
    L.addPaint('Blue'); L.fillWith('#2050c0');
    const g = L.addGroup(false), red = L.addPaint('Red');
    out.inGroup = red.parent === g.id;
    L.selectRect(100, 100, 100, 100); L.fillWith('#ff0000'); L.deselect();
    out.order = L.doc.layers.map(l => l.name).join(',');
    out.red = px(150, 150); g.opacity = 50; out.half = px(150, 150); g.opacity = 100;
    g.visible = false; out.hidden = px(150, 150); g.visible = true;
    const green = L.addPaint('Green'); L.fillWith('#00ff00'); out.unclipped = px(50, 50);
    L.toggleClip(green); out.clipIn = px(150, 150); out.clipOut = px(50, 50);
    g.blend = 'multiply'; out.groupMultiply = px(150, 150); g.blend = 'pass';
    green.blend = 'linear-burn'; out.linearBurn = px(150, 150); green.blend = 'source-over';
    // the 2D canvas alone still draws the plain things
    const c2 = new OffscreenCanvas(400, 300); LY.compose(c2, L.doc, 1, (l) => L.pixOf(l), L.maskOf, { canvas2d: true });
    out.canvas2d = Array.from(c2.getContext('2d').getImageData(50, 50, 1, 1).data.slice(0, 3));
    L.commit('x'); L.select(g.id); await L.mergeDown();
    out.merged = L.doc.layers.map(l => l.type + ':' + l.name).join(','); out.afterMerge = [px(150, 150), px(50, 50)];
    // adjustments on a ramp from black to white
    L.open(L.addDoc('Adjust test', 512, 64, '#000000'));
    const ramp = L.addFill(true); ramp.grad.a = [0, 0.5]; ramp.grad.b = [1, 0.5]; ramp.grad.stops[0].color = '#000000'; ramp.grad.stops[1].color = '#ffffff';
    out.ramp = [px(0, 32)[0], px(128, 32)[0], px(256, 32)[0], px(511, 32)[0]];
    const cv = L.addAdjust(L.ADJUSTS.curves()); cv.curves.rgb = [[0, 0], [0.5, 0.25], [1, 1]]; out.curve = [px(256, 32)[0], px(511, 32)[0]];
    cv.curves.r = [[0, 1], [1, 1]]; out.curveRed = px(256, 32); cv.visible = false;
    const lv = L.addAdjust(L.ADJUSTS.levels()); lv.levels.rgb = { inB: 64, inW: 192, gamma: 1, outB: 0, outW: 255 }; out.levels = [px(128, 32)[0], px(256, 32)[0], px(384, 32)[0]];
    L.autoLevels(lv); out.auto = [lv.levels.rgb.inB, lv.levels.rgb.inW]; lv.visible = false;
    const fill = L.addFill(); fill.color = '#ff0000';
    const hs = L.addAdjust(L.ADJUSTS.huesat()); hs.hs.all = { h: 120, s: 0, l: 0 }; out.hue = px(100, 32);
    hs.hs.all = { h: 0, s: 0, l: 0 }; hs.hs.red = { h: 0, s: -100, l: 0 }; out.redsGrey = px(100, 32);
    hs.hs.red = { h: 0, s: 0, l: 0 }; hs.hs.blue = { h: 90, s: 0, l: 0 }; out.bluesOnly = px(100, 32);
    L.select(ramp.id); L.gradientFromTo([100, 10], [300, 10]); out.dragged = [ramp.grad.a[0], ramp.grad.b[0]].map(v => +v.toFixed(3));
    // 16 bits: a soft ramp over a wide picture keeps more steps than 8 bits can hold, and is written piece by piece
    L.open(L.addDoc('Deep', 6000, 300, '#000000'));
    const soft = L.addFill(true); soft.grad.a = [0, 0.5]; soft.grad.b = [1, 0.5]; soft.grad.stops[0].color = '#202020'; soft.grad.stops[1].color = '#505050';
    const deep = await L.rasterize(L.doc, null, null, null, undefined, true), seen = new Set();
    for (let x = 0; x < 6000; x++) seen.add(deep.data[(150 * 6000 + x) * 4]);
    out.deep = [deep.width, deep.height, seen.size, deep.data[(150 * 6000 + 10) * 4] < deep.data[(150 * 6000 + 5990) * 4]];
    const flat = await L.rasterize(L.doc, null), fd = flat.getContext('2d').getImageData(0, 150, 6000, 1).data, s8 = new Set();
    for (let x = 0; x < 6000; x++) s8.add(fd[x * 4]);
    out.flat = [flat.width, s8.size, fd[4090 * 4] <= fd[4100 * 4]];
    Cat.state.comps.length = had; L.open(Cat.state.comps[0] || null); await Cat.save(); App.runCommand('library');
    return out;
  });
  if (r.skipped) return 'skipped (' + r.skipped + ')';
  const is = (a, b, t) => a.every((v, i) => Math.abs(v - b[i]) <= (t || 3));
  assert(r.inGroup && r.order === 'Blue,Red,Group 1', 'a new layer goes into the selected folder, below its row: ' + JSON.stringify(r));
  assert(is(r.red, [255, 0, 0]) && is(r.half, [143, 40, 96]) && is(r.hidden, [32, 80, 192]), 'a folder\'s opacity and visibility act on what it holds: ' + JSON.stringify(r));
  assert(is(r.unclipped, [0, 255, 0]) && is(r.clipIn, [0, 255, 0]) && is(r.clipOut, [32, 80, 192]), 'a clipped layer shows only where the layer below it shows: ' + JSON.stringify(r));
  assert(is(r.groupMultiply, [0, 80, 0]) && is(r.linearBurn, [0, 0, 0]) && is(r.canvas2d, [0, 255, 0]), 'blend modes of a folder and a clipped layer; the 2D canvas alone: ' + JSON.stringify(r));
  assert(r.merged === 'paint:Blue,paint:Group 1' && is(r.afterMerge[0], [0, 255, 0]) && is(r.afterMerge[1], [32, 80, 192]), 'merging a folder: ' + JSON.stringify(r));
  assert(is(r.ramp, [0, 64, 128, 255]) && is([r.curve[0]], [64]) && r.curve[1] >= 253 && is(r.curveRed, [255, 64, 64]), 'curves: ' + JSON.stringify(r));
  assert(is(r.levels, [0, 127, 255], 4) && r.auto[0] === 0 && r.auto[1] === 255, 'levels: ' + JSON.stringify(r));
  assert(is(r.hue, [0, 255, 0], 6) && is(r.redsGrey, [128, 128, 128], 6) && is(r.bluesOnly, [255, 0, 0], 6), 'hue/saturation, for all colours and for one: ' + JSON.stringify(r));
  assert(Math.abs(r.dragged[0] - 0.195) < 0.01 && Math.abs(r.dragged[1] - 0.586) < 0.01, 'the gradient tool sets a gradient layer\'s ends: ' + JSON.stringify(r.dragged));
  assert(r.deep[0] === 6000 && r.deep[2] > 600 && r.deep[3] && r.flat[0] === 6000 && r.flat[1] < 60 && r.flat[2], '16 bits keep the steps 8 bits cannot: ' + JSON.stringify([r.deep, r.flat]));
  return `${r.deep[2]} levels across a soft ramp in 16 bits, ${r.flat[1]} in 8`;
});

test('layers: free transform, distort and warp; retouch brushes; the pen; guides and snapping; text boxes; brush tips and pen pressure', async () => {
  const r = await page(async () => {
    const App = PJ.App, Cat = PJ.Catalog, L = App.layers, LY = PJ.Layers, out = {}, had = Cat.state.comps.length;
    App.setModule('layers');
    L.open(L.addDoc('Tools 2', 400, 300, '#ffffff'));
    const px = (x, y) => { L.draw(); return Array.from(L.preview().getContext('2d', { willReadFrequently: true }).getImageData(x, y, 1, 1).data.slice(0, 3)); };
    const p = L.addPaint('Sq'); L.selectRect(100, 100, 100, 100); L.fillWith('#ff0000'); L.deselect();
    L.beginTransform(); p.stretch = 2; out.stretched = [px(20, 150), px(250, 150)];
    L.cancelTransform(); out.cancelled = [px(20, 150), px(150, 150)];
    L.beginTransform(); p.stretch = 2; await L.applyTransform(); out.applied = [px(20, 150), L.sel().type, L.history().labels.slice(-1)[0]]; L.undo();
    L.beginTransform(); L.transformMode('distort'); const t = L.transform(); t.quad[1] = [400, 100]; t.quad[2] = [400, 200]; await L.applyTransform();
    // the right edge pulled in to a third of its height: the square (a quarter to a half across) lands around x = 200…300, and is lower than it was tall
    out.distorted = [L.sel().type, px(257, 150), px(150, 150), px(257, 105), L.history().labels.slice(-1)[0]]; L.undo();
    L.beginTransform(); L.transformMode('warp'); const gr = L.transform().grid; for (let i = 0; i < 16; i++) gr[i] = [gr[i][0], gr[i][1] + 40 * Math.sin(i % 4 / 3 * Math.PI)]; await L.applyTransform();
    out.warped = [L.sel().type, px(150, 110), px(150, 220), L.history().labels.slice(-1)[0]]; L.undo();
    out.homography = LY.homography([[0, 0], [400, 100], [400, 200], [0, 300]])(1, 1).map(Math.round);
    // retouching
    L.select(p.id); L.brush.size = 60; L.brush.hard = 50; L.retouch.strength = 100;
    L.retouchStroke([[200, 110], [200, 190]], 'blur'); out.blurred = [px(197, 150), px(203, 150), px(150, 150)]; L.undo();
    L.retouch.strength = 80; L.smudgeStroke([[150, 150], [240, 150], [300, 150]]); out.smudged = [px(215, 150), px(350, 150)]; L.undo();
    const grey = L.addFill(); grey.color = '#808080'; L.retouch.strength = 100;
    L.dodgeStroke([[50, 50], [100, 50]], false); out.dodge = [L.sel().name, L.sel().blend, px(75, 50)[0], px(300, 250)[0]];
    L.dodgeStroke([[50, 250], [100, 250]], true); out.burn = [L.doc.layers.filter(l => l.db).length, px(75, 250)[0]];
    // the pen
    L.open(L.addDoc('Pen', 400, 300, '#ffffff')); L.addPaint('P'); L.setTool('pen');
    L.setPath({ closed: true, pts: [{ x: 100, y: 100 }, { x: 300, y: 100 }, { x: 300, y: 200 }, { x: 100, y: 200 }] });
    L.pathToSelection('new'); out.pathBox = L.selectionBox(); L.deselect();
    L.setPath({ closed: true, pts: [{ x: 200, y: 20, ix: 120, iy: 20, ox: 280, oy: 20 }, { x: 200, y: 90, ix: 280, iy: 90, ox: 120, oy: 90 }] });
    L.setColors('#0000ff', '#ffffff'); L.paintPath(true); out.curveFill = [px(200, 55), px(145, 55), px(100, 55)];
    L.brush.size = 6; L.setPath({ closed: false, pts: [{ x: 20, y: 250 }, { x: 380, y: 250 }] }); L.setColors('#00aa00', '#ffffff'); L.paintPath(false); out.pathStroke = [px(200, 250), px(200, 262)];
    L.setPath(null); L.setTool('move');
    // guides and snapping
    L.setViewOpt('snap', true); L.addGuide('x', 300); out.snap = [L.snapTo(303, 'x'), L.snapTo(350, 'x'), L.snapTo(398, 'x'), L.snapTo(2, 'y')]; out.guides = L.doc.guides.length; L.undo(); out.guidesUndone = L.doc.guides.length;
    // a text box wraps its lines
    const tx = L.addText([20, 20]); tx.text = 'The quick brown fox jumps over the lazy dog and keeps on running'; tx.size = 30;
    out.oneLine = LY.textLines(tx).length; tx.box = 300; const lines = LY.textLines(tx); out.wrapped = [lines.length, lines.every(x => x.s.length > 0), LY.textSize(tx)[0]];
    // tips and pressure
    L.select(L.doc.layers[0].id); L.setColors('#000000', '#ffffff'); L.brush.size = 40; L.brush.hard = 80; L.brush.opacity = 100;
    L.brush.tip = 'square'; L.strokeThrough([[40, 150], [360, 150]], false); out.square = [px(200, 168), px(200, 174)];
    L.undo(); L.brush.tip = 'round'; L.brush.pressure = 'size'; L.strokeThrough([[40, 150, 1], [360, 150, 0.1]], false); out.taper = [px(60, 166), px(340, 166), px(340, 150)];
    L.undo(); L.brush.pressure = 'opacity'; L.strokeThrough([[40, 150, 1], [360, 150, 0.1]], false); out.fade = [px(60, 150)[0], px(345, 150)[0]];
    L.brush.pressure = 'size'; out.pen = [L.pressureOf({ pointerType: 'pen', pressure: 0.3 }), L.pressureOf({ pointerType: 'mouse', pressure: 0.5 })];
    Cat.state.comps.length = had; L.open(Cat.state.comps[0] || null); await Cat.save(); App.runCommand('library');
    return out;
  });
  const is = (a, b, t) => a.every((v, i) => Math.abs(v - b[i]) <= (t || 6)), red = [255, 0, 0], white = [255, 255, 255];
  assert(is(r.stretched[0], red) && is(r.stretched[1], white) && is(r.cancelled[0], white) && is(r.cancelled[1], red) && is(r.applied[0], red) && r.applied[1] === 'paint' && r.applied[2] === 'Free transform', 'free transform: stretch, cancel, apply: ' + JSON.stringify(r));
  assert(r.distorted[0] === 'paint' && is(r.distorted[1], red) && is(r.distorted[2], white) && is(r.distorted[3], white) && r.distorted[4] === 'Distort' && r.homography[0] === 400 && r.homography[1] === 200, 'distort: ' + JSON.stringify(r));
  assert(r.warped[0] === 'paint' && is(r.warped[1], white) && is(r.warped[2], red) && r.warped[3] === 'Warp', 'warp: ' + JSON.stringify(r.warped));
  assert(r.blurred[0][1] > 30 && r.blurred[0][1] < 128 && r.blurred[1][1] > 128 && r.blurred[1][1] < 240 && is(r.blurred[2], red) && is(r.smudged[0], red, 40) && is(r.smudged[1], white), 'blur and smudge brushes: ' + JSON.stringify(r));
  assert(r.dodge[0] === 'Dodge & burn' && r.dodge[1] === 'soft-light' && r.dodge[2] > 140 && Math.abs(r.dodge[3] - 128) < 3 && r.burn[0] === 1 && r.burn[1] < 110, 'dodge and burn on a layer of their own: ' + JSON.stringify(r));
  assert(r.pathBox && is(r.pathBox, [100, 100, 200, 100], 2) && is(r.curveFill[0], [0, 0, 255]) && is(r.curveFill[1], [0, 0, 255]) && is(r.curveFill[2], white) && is(r.pathStroke[0], [0, 170, 0]) && is(r.pathStroke[1], white), 'pen paths: ' + JSON.stringify(r));
  assert(r.snap[0] === 300 && r.snap[1] === 350 && r.snap[2] === 400 && r.snap[3] === 0 && r.guides === 1 && r.guidesUndone === 0, 'guides and snapping: ' + JSON.stringify(r));
  assert(r.oneLine === 1 && r.wrapped[0] >= 3 && r.wrapped[1] && r.wrapped[2] === 300, 'a text box: ' + JSON.stringify(r));
  assert(is(r.square[0], [0, 0, 0]) && is(r.square[1], white) && r.taper[0][0] < 200 && is(r.taper[1], white) && is(r.taper[2], [0, 0, 0], 40) && r.fade[0] < 10 && r.fade[1] > 40 && r.pen[0] === 0.3 && r.pen[1] === 1, 'brush tips and pressure: ' + JSON.stringify(r));
});

test('layers: Photoshop files — written with layers, folders, masks and adjustments; read back the same', async () => {
  const r = await page(async (dir) => {
    const App = PJ.App, Cat = PJ.Catalog, L = App.layers, out = {}, had = Cat.state.comps.length;
    App.setModule('layers');
    L.open(L.addDoc('PSD test', 400, 300, '#ffffff'));
    const px = (x, y) => { L.draw(); return Array.from(L.preview().getContext('2d', { willReadFrequently: true }).getImageData(x, y, 1, 1).data.slice(0, 3)); };
    L.addPaint('Blue'); L.fillWith('#2050c0');
    const g = L.addGroup(false); g.name = 'Things'; g.opacity = 80;
    L.addPaint('Red square'); L.selectRect(100, 100, 100, 100); L.fillWith('#ff0000'); L.deselect();
    const grn = L.addPaint('Green half'); L.fillWith('#00c000'); L.selectRect(200, 0, 200, 300); L.addMask(grn, true); L.deselect(); grn.blend = 'multiply';
    const cv = L.addAdjust(L.ADJUSTS.curves()); cv.curves.rgb = [[0, 0], [0.5, 0.6], [1, 1]]; cv.curves.r = [[0, 0.1], [1, 1]];
    const lv = L.addAdjust(L.ADJUSTS.levels()); lv.levels.rgb = { inB: 10, inW: 240, gamma: 1.2, outB: 0, outW: 255 };
    const hs = L.addAdjust(L.ADJUSTS.huesat()); hs.hs.all = { h: 10, s: -20, l: 0 }; hs.hs.blue = { h: -30, s: 0, l: 0 };
    const top = L.addPaint('Dot'); L.selectRect(300, 220, 60, 40); L.fillWith('#ffff00'); L.deselect(); top.opacity = 50; L.toggleClip(top); L.commit('built');
    const sig = () => L.doc.layers.map(l => l.type[0] + ':' + l.name + (l.parent ? '<' : '') + (l.clip ? '*' : '') + (l.mask ? 'm' : '') + (l.blend && l.blend !== 'source-over' ? '(' + l.blend + ')' : '') + (l.opacity !== 100 ? l.opacity : ''));
    const spots = () => [px(150, 150), px(300, 150), px(50, 250), px(330, 240)];
    out.made = sig(); out.before = spots();
    const e = await L.exportTo({ folder: dir, name: 'layers-suite-psd', format: 'psd', conflict: 'overwrite' });
    const bytes = new Uint8Array(await PJ.API.readFile(e.path));
    out.head = String.fromCharCode(...bytes.slice(0, 4)); out.size = bytes.length;
    const parsed = await PJ.PSD.read(bytes);
    out.records = parsed.layers.map(x => x.kind + ':' + (x.name || '')).join(','); out.whole = [parsed.width, parsed.height, Array.from(parsed.composite.slice((150 * 400 + 150) * 4, (150 * 400 + 150) * 4 + 3))];
    const back = await L.importPsd(bytes, 'layers-suite-psd.psd'); L.doc.bg = '#ffffff';
    out.notes = back.notes; out.read = sig(); out.after = spots();
    const c2 = L.doc.layers.find(l => l.kind === 'curves'), l2 = L.doc.layers.find(l => l.kind === 'levels'), h2 = L.doc.layers.find(l => l.kind === 'huesat');
    out.kept = [c2 && c2.curves.rgb.length, c2 && +c2.curves.r[0][1].toFixed(2), l2 && l2.levels.rgb.inB, l2 && l2.levels.rgb.gamma, h2 && h2.hs.all.h, h2 && h2.hs.blue.h];
    // rows of every kind survive packing
    const rows = [new Uint8Array(300).fill(7), Uint8Array.from({ length: 300 }, (_, i) => i % 251), Uint8Array.from({ length: 300 }, (_, i) => (i >> 3) % 2 ? 9 : i % 256)];
    out.pack = rows.map(row => { const pk = PJ.PSD.packChannel(row, 0, 1, 300, 1), o = new Uint8Array(300); PJ.PSD._test.unpackRow(pk, 4, pk[2] << 8 | pk[3], o, 0, 300); return o.every((v, i) => v === row[i]) ? pk.length : -1; });
    Cat.state.comps.length = had; L.open(Cat.state.comps[0] || null); await Cat.save(); App.runCommand('library');
    return out;
  }, outDir);
  const is = (a, b, t) => a.every((v, i) => Math.abs(v - b[i]) <= (t || 2));
  assert(r.head === '8BPS' && r.size > 1000 && r.whole[0] === 400 && r.whole[1] === 300 && is(r.whole[2], r.before[0]), 'the file and the whole picture in it: ' + JSON.stringify(r));
  assert(r.records === 'layer:Blue,end:</Layer group>,layer:Red square,layer:Green half,adjust:Curves,adjust:Levels,adjust:Hue / Saturation,layer:Dot,group:Things', 'the layers as the file lists them: ' + r.records);
  assert(JSON.stringify(r.read) === JSON.stringify(r.made) && !r.notes.length, 'read back: the same layers, folders, masks, blend modes, opacity and clipping: ' + JSON.stringify([r.made, r.read, r.notes]));
  assert(r.before.every((c, i) => is(c, r.after[i])), 'read back: the same picture: ' + JSON.stringify([r.before, r.after]));
  assert(r.kept[0] === 3 && Math.abs(r.kept[1] - 0.1) < 0.01 && r.kept[2] === 10 && r.kept[3] === 1.2 && r.kept[4] === 10 && r.kept[5] === -30, 'adjustment layers keep their settings: ' + JSON.stringify(r.kept));
  assert(r.pack.every(n => n > 0) && r.pack[0] < 20, 'packing rows: ' + JSON.stringify(r.pack));
  return `${r.made.length} layers written and read back, ${(r.size / 1024).toFixed(0)} KB`;
});

test('layers: Select and Mask refines an edge; the large fill model and depth blur run here (when their files are installed)', async () => {
  const r = await page(async () => {
    const App = PJ.App, Cat = PJ.Catalog, L = App.layers, En = PJ.Enhance, out = {}, had = Cat.state.comps.length;
    App.setModule('layers');
    // a selection that stops three pixels short of an edge in the picture
    const W = 100, N = W * W, a = new Float32Array(N), I = new Float32Array(N);
    for (let y = 0; y < W; y++) for (let x = 0; x < W; x++) { a[y * W + x] = x < 47 ? 1 : 0; I[y * W + x] = x < 50 ? 0.2 : 0.8; }
    const at = (m, x) => +m[50 * W + x].toFixed(2), base = { shift: 0, smooth: 0, radius: 0, contrast: 0, feather: 0, brush: 20 };
    const rad = L.refineSelection(a, I, W, W, null, Object.assign({}, base, { radius: 6 })); out.radius = [at(rad, 30), at(rad, 48), at(rad, 52)];
    const sh = L.refineSelection(a, I, W, W, null, Object.assign({}, base, { shift: 5 })); out.shift = [at(sh, 49), at(sh, 58)];
    const fe = L.refineSelection(a, I, W, W, null, Object.assign({}, base, { feather: 6 })); out.feather = [at(fe, 40), at(fe, 47), at(fe, 54)];
    const same = L.refineSelection(a, I, W, W, null, base); out.untouched = same === a;
    if (!En || !En.available()) { out.skipped = 'not offered on this platform'; return out; }
    if ((await En.missing('inpaintHQ')).length || (await En.missing('depth')).length) { out.skipped = 'the model files are not installed'; return out; }
    L.open(L.addDoc('AI 2', 400, 300, '#ffffff'));
    const px = (x, y) => { L.draw(); return Array.from(L.preview().getContext('2d', { willReadFrequently: true }).getImageData(x, y, 1, 1).data.slice(0, 3)); };
    L.addPaint(); L.fillWith('#2050c0'); L.selectRect(180, 130, 40, 40); L.fillWith('#ff0000'); L.deselect(); out.spot = px(200, 150);
    L.selectRect(165, 115, 70, 70); await L.contentFill(null, null, 'lama'); L.deselect();
    out.filled = px(200, 150); out.around = px(60, 60); out.label = L.history().labels.slice(-1)[0];
    // depth: a made-up picture has no real depth, so only that an answer of the right shape comes back, and the blur draws
    const img = new Uint8ClampedArray(64 * 48 * 4); for (let i = 0; i < 64 * 48; i++) { img[i * 4] = i % 64 * 4; img[i * 4 + 1] = 120; img[i * 4 + 2] = 200 - (i / 64 | 0) * 3; img[i * 4 + 3] = 255; }
    const d = await En.depth({ width: 64, height: 48, data: img });
    let lo = 1, hi = 0; for (const v of d.data) { if (v < lo) lo = v; if (v > hi) hi = v; }
    out.depth = [d.w > 100, d.h > 100, lo, hi, d.backend];
    const D = new Float32Array(40 * 30); for (let i = 0; i < D.length; i++) D[i] = i % 40 < 20 ? 1 : 0;          // near on the left, far on the right
    const src = new OffscreenCanvas(400, 300), sx = src.getContext('2d'); for (let x = 0; x < 400; x += 8) { sx.fillStyle = x % 16 ? '#fff' : '#000'; sx.fillRect(x, 0, 8, 300); }
    const outc = new OffscreenCanvas(400, 300), ox = outc.getContext('2d', { willReadFrequently: true });
    L.drawDepthBlur(ox, src, 400, 300, D, 40, 30, { focus: 1, range: 0.1, amount: 12 });
    const g = (x) => ox.getImageData(x, 150, 1, 1).data[0];
    out.blur = [g(84), g(92), g(324), g(332)];           // stripes stay black and white where it is near, and run together where it is far
    En.release();
    Cat.state.comps.length = had; L.open(Cat.state.comps[0] || null); await Cat.save(); App.runCommand('library');
    return out;
  });
  assert(r.radius[0] === 1 && r.radius[1] > 0.3 && r.radius[2] < 0.1, 'Radius draws the edge to the picture\'s own: ' + JSON.stringify(r.radius));
  assert(r.shift[0] > 0.9 && r.shift[1] < 0.1 && r.feather[0] > 0.8 && r.feather[1] > 0.3 && r.feather[1] < 0.7 && r.feather[2] < 0.2 && r.untouched, 'Shift edge and Feather: ' + JSON.stringify(r));
  if (r.skipped) return 'the models: skipped (' + r.skipped + ')';
  const f = r.filled;
  assert(r.spot[0] > 240 && f[0] < 110 && f[2] > 130 && Math.abs(r.around[0] - 32) < 6 && r.label === 'AI fill', 'the large fill model takes the square away: ' + JSON.stringify(r));
  assert(r.depth[0] && r.depth[1] && r.depth[2] === 0 && r.depth[3] === 1, 'the depth model answers with a map from far to near: ' + JSON.stringify(r.depth));
  assert(Math.abs(r.blur[0] - r.blur[1]) > 200 && Math.abs(r.blur[2] - r.blur[3]) < 90, 'depth blur keeps what is near sharp and blurs what is far: ' + JSON.stringify(r.blur));
  return `filled to ${f.join(', ')}; depth on ${r.depth[4] === 'webgpu' ? 'the graphics card' : 'the processor'}`;
});

test('updates: a newer release is shown with what is new, downloaded and checked; a download that does not match is refused', async () => {
  const base = `http://127.0.0.1:${+port + 2}`, sha = createHash('sha256').update(fakeSetup).digest('hex');
  const here = await page(() => PJ.API.appVersion);
  release.manifest = { version: here, url: base + '/setup.bin', sha256: sha, notes: 'same' };
  const same = await page(async () => { const r = await PJ.Updates._ask(); return { r, chip: !!document.querySelector('.update-chip') }; });
  release.manifest = { version: '99.1.0', url: base + '/setup.bin', sha256: sha, notes: 'First line', changes: ['First line', 'Second line'] };
  const newer = await page(async () => {
    const seen = []; PJ.API.onUpdateProgress((p) => seen.push(p.frac));
    const r = await PJ.Updates._ask(), chip = document.querySelector('.update-chip');
    const d = await PJ.API.updateDownload();
    await new Promise(r2 => setTimeout(r2, 200));
    return { r, chip: chip && chip.textContent.trim(), d, progress: seen.length, last: seen[seen.length - 1] };
  });
  release.manifest = { version: '99.2.0', url: base + '/setup.bin', sha256: 'a'.repeat(64), notes: 'bad' };
  const bad = await page(async () => { await PJ.Updates._ask(); try { await PJ.API.updateDownload(); return 'downloaded'; } catch (e) { return String(e && e.message || e); } });
  release.manifest = { version: '99.3.0', url: 'http://example.com/setup.exe', sha256: sha, notes: 'elsewhere' };
  const far = await page(async () => { try { const r = await PJ.API.updateCheck(); return 'accepted ' + r.latest; } catch (e) { return String(e && e.message || e); } });
  release.manifest = { version: here, url: base + '/setup.bin', sha256: sha, notes: 'same' };
  const after = await page(async () => { await PJ.Updates._ask(); PJ.Catalog.setPref('update.checked', Date.now()); return !!document.querySelector('.update-chip'); });
  assert(same.r.supported && same.r.latest === '' && !same.chip, 'the same version is not an update: ' + JSON.stringify(same));
  assert(newer.r.latest === '99.1.0' && newer.r.changes.length === 2 && newer.r.how === (platform === 'macos' ? 'dmg' : 'setup') && /99\.1\.0/.test(newer.chip || ''), 'a newer release: ' + JSON.stringify(newer));
  assert(newer.d.ready && newer.d.version === '99.1.0' && newer.progress > 0 && newer.last === 1, 'the download: ' + JSON.stringify(newer));
  assert(/checksum/.test(bad), 'a file that does not match its checksum must be refused: ' + bad);
  assert(/not valid/.test(far), 'an update may only come over https (or from this computer, for this test): ' + far);
  assert(!after, 'the chip goes when there is nothing newer');
  return `${here} → 99.1.0 offered, downloaded in ${newer.progress} steps, checksum checked`;
});

test('stacks collapse and reopen', async () => {
  const r = await page(async () => {
    const App = PJ.App, Cat = PJ.Catalog, w = (ms) => new Promise(r => setTimeout(r, ms));
    App.setModule('library'); App.library.setSource('all'); for (const p of Cat.state.photos) delete p.stack; App.refresh();
    const n0 = App.visible().length, three = Cat.state.photos.filter(p => p.kind !== 'video').slice(0, 3);
    App.selectIds(three.map(p => p.id)); await w(700); App.runCommand('stack'); await w(300);
    const collapsed = App.visible().length; App.library.toggleStack(three[0].stack); await w(200); const open = App.visible().length;
    App.runCommand('unstack'); await w(700); const after = App.visible().length;
    return { n0, collapsed, open, after, left: Cat.state.photos.filter(p => p.stack).length };
  });
  assert(r.collapsed === r.n0 - 2 && r.open === r.n0 && r.after === r.n0 && r.left === 0, JSON.stringify(r));
});

test('RAW files develop on the GPU and the CPU alike (needs tests/fixtures/raw)', async () => {
  const r = await page(async () => {
    const A = PJ.API, Cat = PJ.Catalog, p = Cat.state.photos.find(x => x.isRaw && x.kind !== 'video' && PJ.Engine.needsDevelop(x));
    if (!p) return { skipped: true };
    const bytes = await A.readFile(p.path), preview = await PJ.Decode.decode(bytes, p.name).catch(() => null);
    Cat.setPref('raw.gpu', true); const g = await PJ.Raw.develop(p, bytes, preview), ge = PJ.Raw.lastEngine;
    Cat.setPref('raw.gpu', false); const c = await PJ.Raw.develop(p, bytes, preview); Cat.setPref('raw.gpu', true);
    const a = g.pixels.data, b = c.pixels.data; let max = 0, sum = 0;
    for (let i = 0; i < a.length; i += 4) for (let k = 0; k < 3; k++) { const d = Math.abs(a[i + k] - b[i + k]); sum += d; if (d > max) max = d; }
    return { name: p.name, engine: ge, max, mean: sum / (a.length * 0.75), size: g.width + 'x' + g.height };
  });
  if (r.skipped) return 'skipped (no RAW fixtures)';
  assert(r.max <= 6 && r.mean < 1, `GPU and CPU differ: max ${r.max}, mean ${r.mean.toFixed(2)}`);
  return `${r.name} ${r.size}, developed on the ${r.engine}, max difference ${r.max}`;
});

test('settings are saved', async () => {
  await page(async () => { const Cat = PJ.Catalog, p = Cat.state.photos.find(x => x.name === 'flat.png'); p.rating = 4; p.settings.exposure = 0.33; Cat.commit(p, 'For the restart test'); await Cat.save(); });
});

test('the catalog survives a restart', async () => {
  const r = await page(() => { const p = PJ.Catalog.state.photos.find(x => x.name === 'flat.png'); return p ? { rating: p.rating, exposure: p.settings.exposure, n: PJ.Catalog.state.photos.length, missing: PJ.Catalog.state.photos.filter(x => x.missing).length } : null; });
  assert(r, 'the photo is gone'); assert(r.rating === 4 && r.exposure === 0.33, JSON.stringify(r)); assert(r.missing === 0, `${r.missing} photos marked missing`);
  return `${r.n} photos`;
}, 'restart');

// ---- run ----
let failed = 0, ran = 0;
for (const t of tests) {
  if (t.when !== phase || (filter && !t.name.toLowerCase().includes(filter))) continue;
  ran++;
  const t0 = Date.now();
  try {
    await page(() => { window.__testErrors.length = 0; });
    const note = await t.fn();
    const errs = await page(() => window.__testErrors.slice());
    if (errs.length) throw new Error('the editor reported: ' + errs.join(' | '));
    console.log(`  PASS  ${t.name}${note ? ` — ${note}` : ''}  (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
  } catch (e) { failed++; console.log(`  FAIL  ${t.name}\n        ${String(e.message || e).split('\n')[0]}`); }
}
console.log(failed ? `\n${failed} of ${ran} failed` : ran ? `\nall ${ran} passed` : '\nno tests matched');
closePage();
process.exit(failed ? 1 : 0);
