/* =====================================================================
 * photos.jpeg — updates: what is new, shown inside the app.
 *
 * The app shell (Windows, Mac, Android) knows how to ask GitHub for the
 * newest release, download it and check it against its published SHA-256;
 * this is the part the user sees: a quiet check once a day at start, a chip
 * in the title bar when there is a newer version, and a dialog with what is
 * new, the download's progress, and how it gets installed:
 *   Windows   the Setup program runs by itself — now (the app closes and
 *             reopens) or when the app is closed next
 *   Mac       the disk image is opened; the app is dragged across as usual
 *   Android   the system's installer asks
 * A copy from the Microsoft Store never checks: the Store updates it.
 * ===================================================================== */
(function (global) {
  'use strict';
  const UI = PJ.UI, Cat = PJ.Catalog, API = PJ.API;
  const { h, icon } = UI;
  const DAY = 20 * 3600 * 1000;
  let latest = null, chip = null, busy = false, downloaded = '';

  const supported = () => !!API.updateCheck;
  /** Ask the shell. Resolves to { supported, current, latest ('' = up to date), notes, changes[], how, canInstall, reason }. */
  async function ask() {
    const r = await API.updateCheck();
    Cat.setPref('update.checked', Date.now());
    latest = r && r.supported && r.latest ? r : null;
    showChip();
    return r || { supported: false };
  }
  function showChip() {
    const want = latest && latest.latest !== Cat.pref('update.skip', '');
    if (!want) { if (chip) { chip.remove(); chip = null; } return; }
    if (!chip) {
      chip = h('button', { class: 'btn sm chip update-chip no-drag', title: 'A newer version of photos.jpeg is available — click to see what is new' });
      chip.addEventListener('click', () => dialog(latest));
      const bar = document.getElementById('topbar'), nav = bar && bar.querySelector('.modules');
      if (bar) bar.insertBefore(chip, nav || null);
    }
    chip.replaceChildren(icon('circle-up'), ` Update ${latest.latest}`);
  }

  /** The once-a-day check at start: says nothing unless there is a newer version that was not skipped. */
  async function auto() {
    if (!supported() || !Cat.pref('update.auto', true)) return;
    if (Date.now() - (+Cat.pref('update.checked', 0) || 0) < DAY) return;
    try {
      const r = await ask();
      if (r.supported && r.latest && r.latest !== Cat.pref('update.skip', '')) UI.toast(`photos.jpeg ${r.latest} is available — click “Update” at the top`, 'circle-up');
    } catch (e) { console.warn('update check', e && e.message || e); }
  }

  /** Help → Check for Updates: always answers. */
  async function check() {
    if (!supported()) return UI.toast('This version of the app has no updater', 'circle-info');
    if (busy) return;
    UI.activity('Checking for updates…', null);
    let r;
    try { r = await ask(); }
    catch (e) { UI.activity(''); return UI.modal({ title: 'Updates', icon: 'circle-up', body: h('div', { style: { lineHeight: 1.6 } }, h('p', null, 'The check for updates did not get an answer.'), h('p', { class: 'muted' }, String(e && e.message || e))) }); }
    UI.activity('');
    if (!r.supported) {
      const why = r.reason === 'store' ? 'This copy came from the Microsoft Store, which keeps it up to date.' : 'This build has no update address set, so it cannot look for newer versions.';
      return UI.modal({ title: 'Updates', icon: 'circle-up', body: h('div', { style: { lineHeight: 1.6 } }, h('p', null, `This is photos.jpeg ${r.current || API.appVersion || ''}.`), h('p', { class: 'muted' }, why)) });
    }
    if (!r.latest) return UI.modal({ title: 'Updates', icon: 'circle-check', body: h('div', { style: { lineHeight: 1.6 } }, h('p', null, `photos.jpeg ${r.current} is the latest version.`), autoBox()) });
    dialog(r);
  }
  const autoBox = () => UI.checkbox('Look for updates when the app starts (once a day)', Cat.pref('update.auto', true), (v) => Cat.setPref('update.auto', v)).el;

  function dialog(r) {
    if (!r || busy) return;
    const list = (r.changes && r.changes.length ? r.changes : r.notes ? [r.notes] : []).slice(0, 40);
    const bar = h('i', { style: { width: '0%' } }), prog = h('div', { class: 'progress hidden', style: { margin: '10px 0 4px' } }, bar), status = h('div', { class: 'muted', style: { minHeight: '18px' } });
    const how = r.how || 'setup';
    const way = r.canInstall === false ? (r.why || 'This copy cannot install the update by itself.')
      : how === 'dmg' ? 'The disk image is downloaded and opened: drag photos.jpeg onto Applications, replacing the old one, and open it again.'
        : how === 'apk' ? 'The new version is downloaded and handed to Android, which asks before installing it.'
          : 'The new version is downloaded, checked against its published checksum, and installed. Your catalog and photos are not touched.';
    const body = h('div', { style: { lineHeight: 1.55, maxWidth: '560px' } },
      h('p', { style: { marginTop: 0 } }, `You have ${r.current}. `, h('b', null, `Version ${r.latest}`), ' is available.'),
      list.length ? h('div', { class: 'update-notes' }, h('div', { class: 'sub', style: { marginTop: 0 } }, 'What is new'), h('ul', null, list.map(t => h('li', null, t)))) : null,
      h('p', { class: 'muted' }, way), prog, status, autoBox());
    let m = null;
    const btn = (label, primary, fn, ic) => { const b = h('button', { class: 'btn' + (primary ? ' primary' : '') }, ic ? icon(ic) : null, label); b.addEventListener('click', fn); return b; };
    const foot = (...bs) => { m.footer.replaceChildren(...bs.filter(Boolean)); };
    const fail = (e) => { busy = false; prog.classList.add('hidden'); status.textContent = 'The update could not be downloaded: ' + (e && e.message || e); first(); };
    const install = async (when) => {
      try {
        await API.updateInstall(when);
        if (when === 'onClose') { status.textContent = `Version ${r.latest} will be installed when you close photos.jpeg.`; foot(btn('Close', true, () => m.close())); if (chip) chip.replaceChildren(icon('circle-up'), ` ${r.latest} installs on close`); }
        else if (how === 'setup') { status.textContent = 'Installing — photos.jpeg closes and opens again in a moment.'; foot(); }
        else { status.textContent = how === 'dmg' ? 'The disk image is open. Drag photos.jpeg onto Applications, then open it again.' : 'Android’s installer has the new version.'; foot(btn('Close', true, () => m.close())); }
      } catch (e) { status.textContent = 'The update could not be installed: ' + (e && e.message || e); ready(); }
    };
    const ready = () => {
      busy = false; prog.classList.add('hidden');
      if (how === 'setup') { status.textContent = 'Downloaded and checked.'; foot(btn('Install when I close the app', false, () => install('onClose')), btn('Install now', true, () => install('now'), 'circle-up')); }
      else install('now');
    };
    const download = async () => {
      if (busy) return;
      busy = true; prog.classList.remove('hidden'); bar.style.width = '0%'; status.textContent = 'Downloading…';
      foot(btn('Hide', false, () => m.close()));
      dialog.onProgress = (f) => { bar.style.width = Math.round(f * 100) + '%'; status.textContent = `Downloading… ${Math.round(f * 100)}%`; };
      try { const d = await API.updateDownload(); downloaded = (d && d.version) || r.latest; ready(); } catch (e) { fail(e); }
    };
    const first = () => {
      if (r.canInstall === false) return foot(btn('Close', true, () => m.close()));
      foot(btn('Skip this version', false, () => { Cat.setPref('update.skip', r.latest); showChip(); m.close(); }), btn('Later', false, () => m.close()),
        downloaded === r.latest && how === 'setup' ? btn('Install…', true, ready, 'circle-up') : btn(how === 'setup' ? 'Download and install' : 'Download', true, download, 'download'));
    };
    m = UI.modal({ title: `photos.jpeg ${r.latest} is available`, icon: 'circle-up', wide: true, body, buttons: [{ label: 'Later' }] });
    first();
  }
  if (API.onUpdateProgress) API.onUpdateProgress((p) => { if (dialog.onProgress) dialog.onProgress(p && p.frac || 0); });

  global.PJ.Updates = { check, auto, supported, _ask: ask, _state: () => ({ latest, busy, downloaded }) };
})(window);
