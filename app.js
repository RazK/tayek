/* Tayek: share a receipt photo, confirm, forget. */
'use strict';
const $ = (id) => document.getElementById(id);
const LS = {
  get(k, d) { try { const v = localStorage.getItem('tayek.' + k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem('tayek.' + k, JSON.stringify(v)); } catch (e) { /* storage may be unavailable */ } },
};
const STATUSES = ['Business', 'Home office (partial)', 'Check with Amir'];
const DEFAULT_CATS = ['Equipment & materials', 'Software & online', 'Transport', 'Other'];
const state = { dash: LS.get('dash', null), pending: [], current: null, leftReading: false };

/* ---------- small IndexedDB store (shared with the service worker) ---------- */
function db() {
  return new Promise((res, rej) => {
    const r = indexedDB.open('tayek', 1);
    r.onupgradeneeded = () => { r.result.createObjectStore('inbox', { keyPath: 'id', autoIncrement: true }); r.result.createObjectStore('thumbs'); };
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
}
async function idb(store, mode, fn) {
  const d = await db();
  return new Promise((res, rej) => {
    const tx = d.transaction(store, mode); const out = fn(tx.objectStore(store));
    tx.oncomplete = () => res(out && 'result' in out ? out.result : undefined); tx.onerror = () => rej(tx.error);
  });
}
const inboxAll = () => idb('inbox', 'readonly', (s) => s.getAll());
const inboxAdd = (blob) => idb('inbox', 'readwrite', (s) => s.add({ blob, ts: Date.now() }));
const inboxDel = (id) => idb('inbox', 'readwrite', (s) => s.delete(id));
const thumbPut = (fileId, url) => idb('thumbs', 'readwrite', (s) => s.put(url, fileId));
const thumbGet = (fileId) => idb('thumbs', 'readonly', (s) => s.get(fileId));
const thumbDel = (fileId) => idb('thumbs', 'readwrite', (s) => s.delete(fileId));

/* ---------- backend ---------- */
async function api(action, data) {
  const url = LS.get('url', '');
  if (!url) throw new Error('Not set up yet');
  const r = await fetch(url, { method: 'POST', body: JSON.stringify(Object.assign({ action, token: LS.get('token', '') }, data || {})) });
  const j = await r.json();
  if (!j.ok) throw new Error(j.error || 'Backend error');
  return j;
}

/* ---------- helpers ---------- */
const ils = (n, dec) => '₪' + Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: dec ? 2 : 0, maximumFractionDigits: dec ? 2 : 0 });
function show(id) {
  document.querySelectorAll('.screen').forEach((s) => s.classList.toggle('on', s.id === id));
  window.scrollTo(0, 0);
}
function el(tag, attrs, kids) {
  const e = document.createElement(tag);
  Object.entries(attrs || {}).forEach(([k, v]) => { if (k === 'text') e.textContent = v; else if (k === 'class') e.className = v; else if (k.startsWith('on')) e.addEventListener(k.slice(2), v); else e.setAttribute(k, v); });
  (kids || []).forEach((k) => e.appendChild(k));
  return e;
}
async function shrink(blob, max, q) {
  const bmp = await createImageBitmap(blob);
  const k = Math.min(1, max / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas'); c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
  c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
  return c.toDataURL('image/jpeg', q);
}

/* ---------- 1. dashboard ---------- */
function barRow(name, amount, max) {
  const pct = max > 0 ? Math.max(2, Math.round((amount / max) * 100)) : 0;
  const bar = el('div', { class: 'bar' }, [el('i', { style: 'width:' + pct + '%' })]);
  return el('div', { class: 'barrow' }, [el('div', { class: 'row between' }, [el('span', { text: name }), el('span', { class: 'num', text: ils(amount) })]), bar]);
}
function renderDash() {
  const d = state.dash;
  const n = (state.pending.length || (d && d.pending) || 0) + (state.inboxCount || 0);
  $('pending-chip').hidden = !n; $('pending-chip').textContent = n + ' pending';
  if (!d) return;
  $('d-total').textContent = ils(d.total); $('d-count').textContent = d.count + ' receipts';
  const fill = (id, rows) => { const box = $(id); box.replaceChildren(); const max = Math.max(0, ...rows.map((r) => r.amount)); rows.forEach((r) => box.appendChild(barRow(r.name, r.amount, max))); };
  fill('d-status', d.byStatus); fill('d-cat', d.byCategory.slice(0, 6));
  const m = $('d-months'); m.replaceChildren(); const mmax = Math.max(1, ...d.byMonth.map((x) => x.amount));
  d.byMonth.forEach((x) => m.appendChild(el('div', { title: x.month + ': ' + ils(x.amount) }, [el('i', { style: 'height:' + Math.round((x.amount / mmax) * 100) + '%' }), el('span', { text: x.month.slice(5) })])));
  const rec = $('d-recent'); rec.replaceChildren();
  d.recent.forEach((r) => rec.appendChild(el('div', {}, [el('div', { class: 'two' }, [el('b', { text: r.supplier }), el('span', { class: 'muted', text: r.date })]), el('span', { class: 'num', text: ils(r.amount, true) })])));
}
async function loadDash() {
  renderDash();
  if (!LS.get('token', '')) { show('s-setup'); return; }
  try {
    const j = await api('dashboard'); state.dash = j.dashboard; state.pending = j.pendingList || []; LS.set('dash', state.dash);
    $('dash-note').hidden = true;
  } catch (e) {
    $('dash-note').hidden = false; $('dash-note').textContent = 'Showing the last saved numbers. ' + (navigator.onLine ? e.message : 'No connection.');
  }
  state.inboxCount = (await inboxAll()).length;
  renderDash();
}

/* ---------- 2. reading: upload each inbox photo, let the backend read it ---------- */
let pumping = false;
async function pump(interactive) {
  if (pumping || !LS.get('token', '')) return;
  pumping = true; state.leftReading = !interactive;
  try {
    let items = await inboxAll(); let first = null;
    for (const it of items) {
      if (interactive && !state.leftReading) { $('r-photo').src = URL.createObjectURL(it.blob); $('r-msg').textContent = 'Uploading the photo.'; show('s-read'); }
      let data;
      try { data = await shrink(it.blob, 1800, 0.82); } catch (e) { await inboxDel(it.id); continue; }
      $('r-msg').textContent = 'Uploaded. Reading supplier, date and amount.';
      let j;
      try { j = await api('read', { image: data.split(',')[1] }); } catch (e) { break; }   // offline or backend down: keep it queued
      await thumbPut(j.item.fileId, await shrink(it.blob, 200, 0.7));
      await inboxDel(it.id);
      state.pending.unshift(j.item);
      if (!first) first = j.item;
    }
    state.inboxCount = (await inboxAll()).length;
    if (interactive && !state.leftReading) { if (first) openConfirm(first); else { await openPending(); } } else renderDash();
  } finally { pumping = false; }
}

/* ---------- 3. confirm ---------- */
function setStatus(s) { [...$('i-status').children].forEach((b) => b.setAttribute('aria-pressed', String(b.textContent === s))); }
const getStatus = () => ([...$('i-status').children].find((b) => b.getAttribute('aria-pressed') === 'true') || {}).textContent || STATUSES[0];
async function openConfirm(item) {
  state.current = item; const f = item.fields || {};
  const cats = [...new Set([...(state.dash ? state.dash.categories : []), ...DEFAULT_CATS, f.category].filter(Boolean))];
  $('i-cat').replaceChildren(...cats.map((c) => el('option', { text: c, value: c })));
  $('i-supplier').value = f.supplier || ''; $('i-date').value = f.date || ''; $('i-amount').value = f.amount != null ? f.amount : '';
  $('i-desc').value = f.description || ''; $('i-cat').value = f.category || 'Other'; $('i-paid').value = f.paidWith || ''; $('i-note').value = '';
  setStatus(STATUSES[0]);
  $('c-receipt').textContent = f.receiptNumber ? 'Receipt no. ' + f.receiptNumber : 'No receipt number read';
  const flags = { 'f-supplier': !f.supplier, 'f-date': !f.date, 'f-amount': f.amount == null };
  Object.entries(flags).forEach(([id, on]) => $(id).classList.toggle('flag', on));
  const notes = [];
  if (f.readError) notes.push('Could not read this receipt. Fill in the fields by hand.');
  else if (Object.values(flags).some(Boolean) || f.confidence === 'low') notes.push('Not sure about this read. Check the highlighted fields.');
  if (f.currency && f.currency !== 'ILS') notes.push('The receipt is in ' + f.currency + '. Enter the amount in shekels.');
  $('c-note').hidden = !notes.length; $('c-note').className = 'notice'; $('c-note').textContent = notes.join(' ');
  $('c-ok').textContent = 'Confirm'; $('c-ok').dataset.force = '';
  $('c-thumb').src = (await thumbGet(item.fileId)) || '';
  show('s-confirm');
}
async function confirmNow() {
  const it = state.current; if (!it) return;
  const fields = { supplier: $('i-supplier').value.trim(), date: $('i-date').value, amount: parseFloat($('i-amount').value), description: $('i-desc').value.trim(), category: $('i-cat').value, paidWith: $('i-paid').value.trim(), status: getStatus(), note: $('i-note').value.trim(), receiptNumber: (it.fields || {}).receiptNumber || '', vat: (it.fields || {}).vat };
  if (!fields.supplier || !fields.date || !(fields.amount > 0)) { $('c-note').hidden = false; $('c-note').className = 'notice err'; $('c-note').textContent = 'Supplier, date and amount are needed before filing.'; return; }
  $('c-ok').disabled = true;
  try {
    const j = await api('confirm', { fileId: it.fileId, fields, force: $('c-ok').dataset.force === '1' });
    if (j.duplicate) {
      $('c-note').hidden = false; $('c-note').className = 'notice'; $('c-note').textContent = 'This looks like a receipt already in the sheet (row ' + j.duplicate.row + '). Discard it, or tap again to file it anyway.';
      $('c-ok').textContent = 'File anyway'; $('c-ok').dataset.force = '1'; return;
    }
    state.pending = state.pending.filter((p) => p.fileId !== it.fileId); await thumbDel(it.fileId);
    $('f-line').textContent = fields.supplier + ', ' + ils(fields.amount, true);
    $('f-where').textContent = 'Saved to 3 - Expenses/' + j.month + ' and added to the Expenses tab, row ' + j.row + '.';
    $('f-link').href = j.url; show('s-filed');
  } catch (e) { $('c-note').hidden = false; $('c-note').className = 'notice err'; $('c-note').textContent = 'Not filed: ' + e.message; }
  finally { $('c-ok').disabled = false; }
}
async function discardNow() {
  const it = state.current; if (!it) return;
  $('c-discard').disabled = true;
  try { await api('discard', { fileId: it.fileId }); state.pending = state.pending.filter((p) => p.fileId !== it.fileId); await thumbDel(it.fileId); await loadDash(); show('s-dash'); }
  catch (e) { $('c-note').hidden = false; $('c-note').className = 'notice err'; $('c-note').textContent = 'Not discarded: ' + e.message; }
  finally { $('c-discard').disabled = false; }
}
async function zoom() {
  const it = state.current; if (!it) return;
  $('zoom-img').src = $('c-thumb').src; $('zoom').showModal();
  try { const j = await api('image', { fileId: it.fileId }); $('zoom-img').src = 'data:image/jpeg;base64,' + j.image; } catch (e) { /* keep the thumbnail */ }
}

/* ---------- 5. pending ---------- */
async function openPending() {
  const box = $('p-list'); box.replaceChildren();
  const inbox = await inboxAll();
  inbox.forEach(() => box.appendChild(el('div', { class: 'card', style: 'border-style: dashed; flex-direction: row; align-items: center' }, [el('div', { class: 'thumb sm' }), el('div', { class: 'two' }, [el('b', { text: 'Waiting for signal' }), el('span', { class: 'muted', text: 'Uploads when you are back online' })])])));
  for (const p of state.pending) {
    const f = p.fields || {}; const img = el('img', { class: 'thumb sm', alt: '' }); img.src = (await thumbGet(p.fileId)) || '';
    const title = f.readError ? 'Could not read' : (f.supplier || 'Unnamed receipt');
    const sub = f.readError ? 'Fill in by hand' : [f.date, f.confidence === 'low' ? 'check the read' : 'read OK'].filter(Boolean).join(', ');
    box.appendChild(el('button', { class: 'card', style: 'flex-direction: row; align-items: center; text-align: left', onclick: () => openConfirm(p) }, [img, el('div', { class: 'two grow' }, [el('b', { text: title }), el('span', { class: 'muted', text: sub })]), el('span', { class: 'num', text: f.amount != null ? ils(f.amount, true) : '' })]));
  }
  if (!inbox.length && !state.pending.length) box.appendChild(el('div', { class: 'muted', text: 'Nothing pending.' }));
  show('s-pending');
}

/* ---------- 6. setup ---------- */
function renderSetup(conn) {
  $('u-url').value = LS.get('url', '');
  const box = $('u-conn'); box.replaceChildren();
  const rows = conn || [{ name: 'Phone paired', ok: !!LS.get('token', '') }];
  rows.forEach((r) => box.appendChild(el('div', {}, [el('div', { class: 'two' }, [el('b', { text: r.name }), el('span', { class: 'muted', text: r.detail || '' })]), el('span', { class: 'num', text: r.ok ? 'OK' : 'Missing' })])));
  $('u-pair').textContent = LS.get('token', '') ? 'Check connection' : 'Pair this phone';
}
async function pairOrCheck() {
  // Workspace accounts get /a/macros/<domain>/s/...; the plain /macros/s/... form is the one that works without a Google sign-in
  const url = $('u-url').value.trim().replace(/^https:\/\/script\.google\.com\/a\/macros\/[^/]+\/s\//, 'https://script.google.com/macros/s/').replace(/\?.*$/, '');
  $('u-url').value = url; const msg = $('u-msg'); msg.hidden = false; msg.className = 'notice';
  if (!/^https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec$/.test(url)) { msg.className = 'notice err'; msg.textContent = 'That does not look like the backend address. It ends in /exec.'; return; }
  LS.set('url', url); $('u-pair').disabled = true;
  try {
    if (!LS.get('token', '')) { msg.textContent = 'Pairing.'; const j = await api('pair'); LS.set('token', j.token); }
    const j = await api('ping'); msg.textContent = 'Connected.'; renderSetup(j.connections);
  } catch (e) { msg.className = 'notice err'; msg.textContent = e.message; renderSetup(); }
  finally { $('u-pair').disabled = false; }
}

/* ---------- wiring ---------- */
$('pending-chip').onclick = openPending;
$('open-setup').onclick = () => { renderSetup(); $('u-msg').hidden = true; show('s-setup'); };
$('add').onclick = () => $('file').click();
$('file').onchange = async (e) => { for (const f of e.target.files) await inboxAdd(f); e.target.value = ''; pump(true); };
$('r-leave').onclick = () => { state.leftReading = true; show('s-dash'); };
$('c-back').onclick = openPending; $('c-ok').onclick = confirmNow; $('c-discard').onclick = discardNow; $('c-zoom').onclick = zoom;
[...$('i-status').children].forEach((b) => { b.onclick = () => setStatus(b.textContent); });
$('f-done').onclick = async () => { show('s-dash'); await loadDash(); };
$('p-back').onclick = async () => { show('s-dash'); await loadDash(); };
$('u-back').onclick = () => { if (LS.get('token', '')) { show('s-dash'); loadDash(); } };
$('u-pair').onclick = pairOrCheck;
window.addEventListener('online', () => pump(false));

(async function start() {
  if ('serviceWorker' in navigator) { try { await navigator.serviceWorker.register('sw.js'); } catch (e) { /* app still works without it */ } }
  const shared = new URLSearchParams(location.search).has('shared');
  if (shared) history.replaceState(null, '', location.pathname);
  if (!LS.get('token', '')) { renderSetup(); show('s-setup'); return; }
  show('s-dash'); renderDash();
  if (shared || (await inboxAll()).length) { await pump(shared); if (!shared) loadDash(); else loadDash(); } else loadDash();
})();
