import { bundle, unbundle, seal, unseal } from './crypto.js';
import { describe, incomplete, rescue } from './files.js';
import { buzz, ease, holdBackdrop, motionBlur, prefersReducedMotion, rollDigits, tween } from './motion.js';
import { liquidSlider } from './slider.js';
import { resetSpeed, speedMeter } from './speed.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const TABS = ['send', 'receive'];
const PREVIEWABLE = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif', 'image/svg+xml', 'image/bmp']);
// Played in place from a Blob URL, never saved. Only formats browsers can decode.
const PLAYABLE = new Set([
  'video/mp4', 'video/webm', 'video/ogg', 'video/quicktime',
  'audio/mpeg', 'audio/mp4', 'audio/aac', 'audio/ogg', 'audio/wav', 'audio/x-wav', 'audio/webm', 'audio/flac',
]);

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

const card = $('#card');
const viewport = $('.viewport', card);
const views = Object.fromEntries($$('.view', viewport).map((view) => [view.dataset.view, view]));
const seg = $('.seg');
const thumb = $('.seg-thumb');
const tabs = $$('[role="tab"]', seg);
const note = $('#note');
const fileInput = $('#file-input');
const fileList = $('#files');
const sendBtn = $('#send-btn');
const composeHint = $('#compose-hint');
const burnToggle = $('#burn');
const ttlChips = $$('[data-ttl]');
const reels = $$('.reel');
const pin = $('#pin');
const pinInputs = $$('input', pin);
const pinMsg = $('#pin-msg');
const openBtn = $('#open-btn');

const state = {
  reading: 0,
  tab: 'send',
  view: { send: 'compose', receive: 'enter' },
  files: [], // { id, file, url }
  ttl: 3600,
  maxBytes: 1024 * 1024 * 1024,
  partBytes: 90 * 1024 * 1024,
  drop: null, // { code, expiresAt, burn, revokeToken }
  sending: false,
  receiving: false,
  resultUrls: [],
};

/* ───────────── helpers ───────────── */

function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value == null || value === false) continue;
    if (key === 'class') el.className = value;
    else if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
    else el.setAttribute(key, value === true ? '' : value);
  }
  el.append(...children.flat().filter((child) => child != null && child !== false));
  return el;
}

function icon(name) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'i');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(SVG_NS, 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.append(use);
  return svg;
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytes;
  let unit = -1;
  do {
    value /= 1024;
    unit++;
  } while (value >= 1024 && unit < units.length - 1);
  return `${value < 10 ? +value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

function formatDuration(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours) return `${hours}h ${String(minutes).padStart(2, '0')}m`;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

const extension = (name) => (name.match(/\.([a-z0-9]{1,4})$/i)?.[1] ?? 'file').toUpperCase();
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

async function api(path, options) {
  let res;
  try {
    res = await fetch(path, { cache: 'no-store', ...options });
  } catch {
    throw new Error('Network error. Check your connection.');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status}).`);
  return data;
}

async function copy(text, message) {
  try {
    await navigator.clipboard.writeText(text);
    toast(message);
  } catch {
    toast('Couldn’t copy. Select it and copy manually.', 'error');
  }
}

/* ───────────── view transitions ───────────── */

let running = null; // the in-flight transition, so a new one can cut it short

/**
 * Swaps the card's content: the glass stays put while views slide through it
 * with motion blur. Starting a new swap snaps any running one to its end, so
 * quick clicks never wait on an animation.
 */
function transition(next, axis = 'y', dir = 1) {
  running?.finish();
  const prev = $('.view.active', viewport);
  if (prev === next) return Promise.resolve();
  const startHeight = viewport.offsetHeight;
  prev?.classList.remove('active');
  next.classList.add('active');
  const endHeight = viewport.offsetHeight;
  const cardHeight = card.offsetHeight;
  if (!prev || prefersReducedMotion()) return Promise.resolve();

  prev.classList.add('leaving');
  prev.inert = true;
  card.classList.add('animating');
  card.dispatchEvent(new CustomEvent('4dots:resize', { detail: { height: cardHeight } }));
  const travel = axis === 'x' ? Math.min(viewport.clientWidth * 0.3, 140) : 22;
  const releaseBackdrop = holdBackdrop();
  const outBlur = motionBlur(prev, axis, { strength: 0.35, max: 12 });
  const inBlur = motionBlur(next, axis, { strength: 0.35, max: 12 });
  const place = (el, offset) => {
    el.style.transform = axis === 'x' ? `translate3d(${offset}px, 0, 0)` : `translate3d(0, ${offset}px, 0)`;
  };

  const control = { stopped: false };
  const handle = {
    finish() {
      if (control.stopped) return;
      control.stopped = true;
      outBlur.release();
      inBlur.release();
      releaseBackdrop();
      for (const el of [prev, next]) {
        el.style.removeProperty('transform');
        el.style.removeProperty('opacity');
      }
      prev.classList.remove('leaving');
      prev.inert = false;
      viewport.style.removeProperty('height');
      card.classList.remove('animating');
      if (running === handle) running = null;
    },
  };
  running = handle;

  return tween(axis === 'x' ? 280 : 320, (v) => {
    viewport.style.height = `${startHeight + (endHeight - startHeight) * v}px`;
    const out = -dir * travel * v;
    const into = dir * travel * (1 - v);
    place(prev, out);
    place(next, into);
    prev.style.opacity = String(Math.max(0, 1 - v * 2.5));
    next.style.opacity = String(Math.min(1, v * 2));
    outBlur.track(out);
    inBlur.track(into);
  }, ease.outQuart, control).then(() => {
    handle.finish();
  });
}

function go(tab, name, { axis = 'y', dir = 1 } = {}) {
  state.view[tab] = name;
  if (state.tab !== tab) return Promise.resolve();
  return transition(views[`${tab}-${name}`], axis, dir);
}

/* ───────────── tabs ───────────── */

const tabSlider = liquidSlider(seg, thumb, tabs, (i) => setTab(TABS[i]));

function setTab(tab, { instant = false } = {}) {
  if (tab === state.tab) return;
  const dir = TABS.indexOf(tab) > TABS.indexOf(state.tab) ? 1 : -1;
  state.tab = tab;
  for (const button of tabs) {
    const selected = button.dataset.tab === tab;
    button.setAttribute('aria-selected', String(selected));
    button.tabIndex = selected ? 0 : -1;
  }
  card.setAttribute('aria-labelledby', `tab-${tab}`);
  const target = views[`${tab}-${state.view[tab]}`];
  if (instant) {
    tabSlider.select(TABS.indexOf(tab), { instant: true });
    $('.view.active', viewport)?.classList.remove('active');
    target.classList.add('active');
    return;
  }
  tabSlider.select(TABS.indexOf(tab));
  transition(target, 'x', dir).then(() => {
    if (tab === 'receive' && state.view.receive === 'enter' && matchMedia('(pointer: fine)').matches) focusPin();
  });
}

for (const button of tabs) {
  button.addEventListener('click', () => setTab(button.dataset.tab));
  button.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    const next = TABS[(TABS.indexOf(state.tab) + 1) % TABS.length];
    setTab(next);
    tabs.find((t) => t.dataset.tab === next).focus();
  });
}

/* ───────────── compose ───────────── */

function autosize() {
  note.style.height = 'auto';
  note.style.height = `${Math.min(note.scrollHeight + 2, 320)}px`;
}

function composeSize() {
  return new TextEncoder().encode(note.value).length + state.files.reduce((sum, entry) => sum + entry.file.size, 0);
}

// Tells the shared page script (theme.js) to hold the moving backdrop while
// encryption, upload or download has the CPU and GPU busy.
function syncBusy() {
  document.documentElement.classList.toggle('is-busy', Boolean(state.sending || state.receiving));
}

function refreshCompose() {
  const bytes = composeSize();
  const empty = !note.value.trim() && !state.files.length;
  const tooBig = bytes > state.maxBytes;
  sendBtn.disabled = empty || tooBig || state.sending || state.reading > 0;
  syncBusy();
  composeHint.classList.toggle('warn', tooBig);
  composeHint.classList.toggle('idle', !tooBig && !state.files.length);
  if (state.reading) {
    composeHint.textContent = 'Reading the file…';
  } else if (tooBig) {
    composeHint.textContent = `That’s ${formatBytes(bytes)}. The limit is ${formatBytes(state.maxBytes)}.`;
  } else if (state.files.length) {
    composeHint.textContent = `${plural(state.files.length, 'file')} · ${formatBytes(bytes)} · encrypted before upload`;
  } else {
    composeHint.textContent = 'Nothing is uploaded until you tap the button.';
  }
}

function addFiles(list, hints = []) {
  const ready = [];
  [...list].forEach((file, i) => {
    if (incomplete(file)) addIncomplete(file, hints[i]);
    else ready.push(file);
  });
  addReady(ready);
}

/** A file with no size, type or proper name: read it first, then add it like any other. */
async function addIncomplete(file, hint) {
  state.reading++;
  refreshCompose();
  const whole = await rescue(file, hint).catch(() => null);
  state.reading--;
  if (whole) {
    buzz('tick');
    addReady([whole]);
  } else {
    refreshCompose();
    toast('That file arrived empty. Try again in a moment, or use Add files.', 'error');
  }
}

function addReady(list) {
  for (const file of list) {
    const duplicate = state.files.some(({ file: f }) => f.name === file.name && f.size === file.size && f.lastModified === file.lastModified);
    if (duplicate) continue;
    const entry = { id: crypto.randomUUID(), file, url: PREVIEWABLE.has(file.type) ? URL.createObjectURL(file) : null };
    state.files.push(entry);
    fileList.append(fileRow(entry));
  }
  refreshCompose();
}

function fileRow({ id, file, url }) {
  return h('li', { class: 'file', 'data-id': id },
    openFile({ name: file.name, type: file.type, blob: file }, url ? h('img', { class: 'thumb', src: url, alt: '' }) : null),
    h('button', { class: 'icon-btn', type: 'button', 'aria-label': `Remove ${file.name}`, onclick: () => removeFile(id) }, icon('x')),
  );
}

function removeFile(id) {
  const index = state.files.findIndex((entry) => entry.id === id);
  if (index < 0) return;
  const [entry] = state.files.splice(index, 1);
  const row = $(`[data-id="${id}"]`, fileList);
  const done = () => {
    row?.remove();
    if (entry.url) URL.revokeObjectURL(entry.url);
  };
  if (row && !prefersReducedMotion()) {
    row.classList.add('out');
    row.addEventListener('animationend', done, { once: true });
  } else {
    done();
  }
  refreshCompose();
}

function clearCompose() {
  for (const entry of state.files) if (entry.url) URL.revokeObjectURL(entry.url);
  state.files = [];
  fileList.replaceChildren();
  note.value = '';
  autosize();
  refreshCompose();
}

note.addEventListener('input', () => {
  autosize();
  refreshCompose();
});

const dropzone = $('#dropzone');
dropzone.addEventListener('click', () => fileInput.click());
dropzone.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    fileInput.click();
  }
});
fileInput.addEventListener('change', () => {
  addFiles(fileInput.files);
  fileInput.value = '';
});

const ttlSlider = liquidSlider($('.chips'), $('.chips-thumb'), ttlChips, (i) => selectTtl(ttlChips[i]),
  ttlChips.findIndex((chip) => chip.getAttribute('aria-checked') === 'true'));

function selectTtl(chip) {
  state.ttl = Number(chip.dataset.ttl);
  ttlSlider.select(ttlChips.indexOf(chip));
  for (const other of ttlChips) {
    const checked = other === chip;
    other.setAttribute('aria-checked', String(checked));
    other.tabIndex = checked ? 0 : -1;
  }
}

for (const chip of ttlChips) {
  chip.addEventListener('click', () => selectTtl(chip));
  chip.addEventListener('keydown', (event) => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
    if (!step) return;
    event.preventDefault();
    const next = ttlChips[(ttlChips.indexOf(chip) + step + ttlChips.length) % ttlChips.length];
    selectTtl(next);
    next.focus();
  });
}

/* ───────────── progress ───────────── */

function setProgress(tab, { title, sub, pct } = {}) {
  const root = views[`${tab}-progress`];
  const titleEl = $('.progress-title', root);
  if (title !== undefined && titleEl.textContent !== title) {
    titleEl.textContent = title;
    if (!prefersReducedMotion()) {
      titleEl.animate(
        [{ opacity: 0, transform: 'translateY(6px)', filter: 'blur(6px)' }, { opacity: 1, transform: 'none', filter: 'blur(0)' }],
        { duration: 380, easing: 'cubic-bezier(.22,1,.36,1)' },
      );
    }
  }
  if (sub !== undefined) $('.progress-sub', root).textContent = sub || ' ';
  if (pct !== undefined) {
    const bar = $('.bar', root);
    bar.classList.toggle('indeterminate', pct === null);
    $('.progress-pct', root).textContent = pct === null ? '' : `${Math.round(pct * 100)}%`;
    if (pct === null) {
      bar.removeAttribute('aria-valuenow');
    } else {
      bar.style.setProperty('--p', String(pct));
      bar.setAttribute('aria-valuenow', String(Math.round(pct * 100)));
    }
  }
}

/* ───────────── send ───────────── */

/** Sends one part with upload progress. Network and server hiccups are marked retryable. */
function upload(url, blob, reservation, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', url);
    xhr.setRequestHeader('content-type', 'application/octet-stream');
    xhr.setRequestHeader('x-reservation', reservation);
    xhr.upload.addEventListener('progress', (event) => {
      if (event.lengthComputable) onProgress(event.loaded / event.total);
    });
    xhr.addEventListener('load', () => {
      let data = {};
      try {
        data = JSON.parse(xhr.responseText);
      } catch {
        // Non-JSON error page; fall through to the generic message.
      }
      if (xhr.status >= 200 && xhr.status < 300) return resolve(data);
      const err = new Error(data.error || `Upload failed (${xhr.status}).`);
      // A full store (507) won't clear by re-sending the part, so don't retry it.
      err.retryable = xhr.status >= 500 && xhr.status !== 507;
      reject(err);
    });
    xhr.addEventListener('error', () => reject(Object.assign(new Error('Network error. Check your connection.'), { retryable: true })));
    xhr.send(blob);
  });
}

/**
 * Uploads the sealed drop in parts (Cloudflare takes at most 100 MB per request),
 * retrying a failed part once. Returns how many parts were sent.
 */
async function uploadParts(code, sealed, reservation, partBytes, onProgress) {
  const count = Math.max(1, Math.ceil(sealed.size / partBytes));
  let sent = 0;
  for (let i = 0; i < count; i++) {
    const part = sealed.slice(i * partBytes, Math.min(sealed.size, (i + 1) * partBytes));
    for (let attempt = 1; ; attempt++) {
      try {
        await upload(`/api/drops/${code}/parts/${i}`, part, reservation, (p) => onProgress((sent + p * part.size) / sealed.size));
        break;
      } catch (err) {
        if (attempt >= 2 || !err.retryable) throw err;
      }
    }
    sent += part.size;
  }
  return count;
}

async function send() {
  if (state.sending || sendBtn.disabled) return;
  state.sending = true;
  refreshCompose();
  const text = note.value;
  const files = state.files.map((entry) => entry.file);
  const burn = burnToggle.checked;
  const { ttl } = state;

  resetSpeed(views['send-progress']);
  let meter;
  setProgress('send', { title: 'Reserving a code', sub: 'Picking a free four-digit slot', pct: null });
  go('send', 'progress');
  try {
    // The expiry is declared up front so the server can pick the storage tier
    // before the first byte arrives: RAM for 10 min / 1 hour, SSD for 24 hours.
    const { code, reservation, pepper, partBytes, tier } = await api('/api/drops', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ttl }),
    });
    setProgress('send', { title: 'Encrypting on your device', sub: 'AES-256-GCM, keyed by your code' });
    const sealed = await seal(code, pepper, bundle(text, files), (p) => {
      setProgress('send', { sub: `${Math.round(p * 100)}% · AES-256-GCM, keyed by your code`, pct: p });
    });
    setProgress('send', { title: 'Uploading', sub: '0% · only ciphertext leaves this device', pct: 0 });
    meter = speedMeter(views['send-progress'], 'receive', tier);
    const parts = await uploadParts(code, sealed, reservation, partBytes || state.partBytes, (p) => {
      meter.moved(p * sealed.size);
      setProgress('send', { sub: `${Math.round(p * 100)}% · only ciphertext leaves this device`, pct: p });
    });
    meter.stop();
    setProgress('send', { title: 'Sealing it away', sub: 'Storing the encrypted drop', pct: null });
    const drop = await api(`/api/drops/${code}/commit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-reservation': reservation },
      body: JSON.stringify({ ttl, burn, parts }),
    });
    state.drop = drop;
    clearCompose();
    showDone();
  } catch (err) {
    go('send', 'compose', { dir: -1 });
    toast(err.message, 'error');
  } finally {
    meter?.stop();
    state.sending = false;
    refreshCompose();
  }
}

sendBtn.addEventListener('click', send);
note.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) send();
});

function buildReels() {
  for (const reel of reels) {
    const strip = $('.strip', reel);
    strip.replaceChildren(...Array.from({ length: 30 }, (_, i) => h('span', {}, String(i % 10))));
  }
}

/* A still reel shows one plain digit. Left at its place on the strip, each digit
   rounds to the pixel grid on its own and the four end up slightly uneven. */
function restReels(code) {
  reels.forEach((reel, i) => {
    const strip = $('.strip', reel);
    strip.replaceChildren(h('span', {}, code[i]));
    strip.style.transform = 'none';
  });
}

function showDone() {
  const { drop } = state;
  const { code, burn } = drop;
  $('#send-burn').hidden = !burn;
  $('#send-clock').hidden = false;
  $('#send-opened').hidden = true;
  $('[data-action="revoke"]').hidden = false;
  $('.done .actions').hidden = false;
  buildReels();
  $('#code').setAttribute('aria-label', `Your code is ${code.split('').join(' ')}`);
  for (const reel of reels) $('.strip', reel).style.transform = 'translate3d(0, 0, 0)';
  startCountdown();
  watchDrop(drop);
  const visible = state.tab === 'send';
  go('send', 'done');
  // Start spinning as the view slides in so the digits arrive already in motion.
  if (visible) {
    rollDigits(reels, code).then(() => {
      if (state.drop === drop) restReels(code);
    });
  } else {
    restReels(code);
  }
  showCard();
}

/* Tells the sender when the drop has been opened, while this page is open. Only
   the page that made the drop holds the token the server asks for. */
const WATCH_MS = 5000;
let watching = 0;
function watchDrop(drop) {
  clearTimeout(watching);
  const again = () => { watching = setTimeout(check, WATCH_MS); };
  const report = (text, gone) => {
    $('span', $('#send-opened')).textContent = text;
    $('#send-opened').hidden = false;
    if (!gone) return;
    $('#send-burn').hidden = true;
    $('#send-clock').hidden = true;
    $('[data-action="revoke"]').hidden = true;
    $('.done .actions').hidden = true;
    clearInterval(countdown);
  };
  const check = async () => {
    if (state.drop !== drop || Date.now() >= drop.expiresAt) return;
    if (document.hidden) { again(); return; }
    let res;
    let data = {};
    try {
      res = await fetch(`/api/drops/${drop.code}/receipt`, {
        cache: 'no-store', headers: { 'x-revoke-token': drop.revokeToken },
      });
      if (res.ok) data = await res.json();
    } catch { /* offline for a moment: ask again */ }
    if (state.drop !== drop) return;
    if (data.opened) {
      report(drop.burn ? 'Opened and deleted' : 'Opened', drop.burn);
      toast('Your drop was opened');
      buzz('success');
    } else if (res?.status === 404 && Date.now() < drop.expiresAt) {
      report('No longer on the server', true);
    } else {
      again();
    }
  };
  again();
}

let countdown = 0;
function startCountdown() {
  clearInterval(countdown);
  const label = $('#send-expiry');
  const tick = () => {
    const left = state.drop ? state.drop.expiresAt - Date.now() : 0;
    label.textContent = left > 0 ? `Expires in ${formatDuration(left)}` : 'Expired';
    if (left <= 0) clearInterval(countdown);
  };
  tick();
  countdown = setInterval(tick, 1000);
}

let revokeArmed = 0;
async function revoke(button) {
  const label = $('span', button);
  if (!revokeArmed) {
    label.textContent = 'Tap again to delete';
    buzz('warn');
    revokeArmed = setTimeout(() => {
      revokeArmed = 0;
      label.textContent = 'Delete now';
    }, 3000);
    return;
  }
  clearTimeout(revokeArmed);
  revokeArmed = 0;
  label.textContent = 'Delete now';
  const { code, revokeToken } = state.drop;
  try {
    const res = await fetch(`/api/drops/${code}`, { method: 'DELETE', headers: { 'x-revoke-token': revokeToken } });
    if (!res.ok && res.status !== 404) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || 'Couldn’t delete the drop.');
    }
    toast(res.ok ? 'Drop deleted' : 'Already gone');
    newDrop();
  } catch (err) {
    toast(err.message, 'error');
  }
}

function newDrop() {
  state.drop = null;
  clearInterval(countdown);
  clearTimeout(watching);
  go('send', 'compose', { dir: -1 });
  showCard();
}

/** Brings the tabs and the card back when a long view makes way for a short one. */
function showCard() {
  if (seg.getBoundingClientRect().top >= 0) return;
  scrollTo({ top: 0, behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
}

/* ───────────── receive ───────────── */

const pinValue = () => pinInputs.map((input) => input.value).join('');

function setPin(digits) {
  pinInputs.forEach((input, i) => {
    input.value = digits[i] ?? '';
    input.classList.toggle('filled', Boolean(input.value));
  });
  refreshPin();
}

function refreshPin() {
  openBtn.disabled = pinValue().length !== 4 || state.receiving;
  syncBusy();
}

function focusPin(options) {
  (pinInputs.find((input) => !input.value) ?? pinInputs[3]).focus(options);
}

function clearPinError() {
  pin.classList.remove('error');
  pinMsg.textContent = '';
}

function pinError(message) {
  buzz('error');
  pin.classList.add('error');
  pinMsg.textContent = message;
  if (!prefersReducedMotion()) {
    pin.animate(
      [0, -12, 10, -7, 4, 0].map((x) => ({ transform: `translateX(${x}px)` })),
      { duration: 480, easing: 'cubic-bezier(.36,.07,.19,.97)' },
    );
  }
  setPin('');
  focusPin();
}

function popDigit(input) {
  if (prefersReducedMotion()) return;
  input.animate(
    [{ transform: 'translateY(-3px) scale(1.14)', filter: 'blur(3px)' }, { transform: 'translateY(-3px) scale(1)', filter: 'blur(0)' }],
    { duration: 380, easing: 'cubic-bezier(.34,1.56,.64,1)' },
  );
}

let autoSubmit = 0;
function maybeSubmit() {
  clearTimeout(autoSubmit);
  if (pinValue().length === 4) autoSubmit = setTimeout(submitPin, 220);
}

function submitPin() {
  const code = pinValue();
  if (code.length !== 4 || state.receiving) return;
  receive(code);
}

pinInputs.forEach((input, i) => {
  input.addEventListener('input', () => {
    const digits = input.value.replace(/\D/g, '');
    if (digits.length >= 4) {
      setPin(digits.slice(0, 4)); // autofill or paste into a single box
      pinInputs[3].focus();
    } else {
      input.value = digits.slice(-1);
      input.classList.toggle('filled', Boolean(input.value));
      if (input.value) {
        popDigit(input);
        buzz('tick');
        if (i < 3) pinInputs[i + 1].focus();
      }
    }
    clearPinError();
    refreshPin();
    maybeSubmit();
  });
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Backspace' && !input.value && i > 0) {
      event.preventDefault();
      const previous = pinInputs[i - 1];
      previous.value = '';
      previous.classList.remove('filled');
      previous.focus();
      refreshPin();
    } else if (event.key === 'ArrowLeft' && i > 0) {
      event.preventDefault();
      pinInputs[i - 1].focus();
    } else if (event.key === 'ArrowRight' && i < 3) {
      event.preventDefault();
      pinInputs[i + 1].focus();
    } else if (event.key === 'Enter') {
      submitPin();
    }
  });
  input.addEventListener('focus', () => input.select());
  input.addEventListener('paste', (event) => {
    const digits = (event.clipboardData?.getData('text') ?? '').replace(/\D/g, '');
    if (!digits) return;
    event.preventDefault();
    const merged = (pinValue().slice(0, i) + digits).slice(0, 4);
    setPin(merged);
    focusPin();
    clearPinError();
    maybeSubmit();
  });
});

openBtn.addEventListener('click', submitPin);

async function receive(code) {
  state.receiving = true;
  refreshPin();
  document.activeElement?.blur();
  resetSpeed(views['receive-progress']);
  let meter;
  setProgress('receive', { title: 'Finding your drop', sub: `Code ${code}`, pct: null });
  go('receive', 'progress');
  try {
    let res;
    try {
      res = await fetch(`/api/drops/${code}`, { cache: 'no-store' });
    } catch {
      throw new Error('Network error. Check your connection.');
    }
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || `Couldn’t open that code (${res.status}).`);
    }
    const pepper = res.headers.get('x-drop-pepper') ?? '';
    const burn = res.headers.get('x-drop-burn') === '1';
    const expiresAt = Number(res.headers.get('x-drop-expires-at')) || 0;

    // Decrypts as the download streams in, so big drops never sit in memory whole.
    const total = Number(res.headers.get('content-length')) || 0;
    setProgress('receive', { title: 'Downloading', sub: 'Decrypting on your device as it arrives', pct: total ? 0 : null });
    let shown = -1;
    let contents;
    try {
      meter = speedMeter(views['receive-progress'], 'send');
      const plain = await unseal(code, pepper, res.body, (bytes) => {
        meter.moved(bytes);
        const pct = Math.floor((bytes / total) * 100);
        if (!total || pct === shown) return;
        shown = pct;
        setProgress('receive', { sub: `${pct}% · decrypting on your device as it arrives`, pct: bytes / total });
      });
      meter.stop();
      contents = await unbundle(plain);
      // Drops can hold files whose type the sender's device did not know.
      contents.files = await Promise.all(contents.files.map(async (file) => (
        { ...file, ...await describe(file.name, file.type, file.blob) })));
    } catch (err) {
      if (err instanceof TypeError) throw new Error('The download was interrupted. Try again.');
      throw new Error('This drop couldn’t be decrypted.');
    }
    const pendingImages = renderResult(contents, { burn, expiresAt });
    setPin('');
    clearPinError();
    buzz('success');
    await go('receive', 'result');
    revealImages(pendingImages);
  } catch (err) {
    await go('receive', 'enter', { dir: -1 });
    pinError(err.message);
  } finally {
    meter?.stop();
    state.receiving = false;
    refreshPin();
  }
}

function objectUrl(blob) {
  const url = URL.createObjectURL(blob);
  state.resultUrls.push(url);
  return url;
}

function downloadLink(file, className) {
  // Served as opaque bytes so a shared HTML or SVG file can't run in this origin if opened.
  const url = objectUrl(new Blob([file.blob], { type: 'application/octet-stream' }));
  return h('a', { class: className, href: url, download: file.name, title: 'Download', 'aria-label': `Download ${file.name}` }, icon('download'));
}

function mediaFigure(file) {
  const video = file.type.startsWith('video/');
  // A Blob URL keeps playback in the page: nothing is written to the Downloads folder.
  const url = objectUrl(new Blob([file.blob], { type: file.type }));
  const player = h(video ? 'video' : 'audio', {
    class: 'player',
    src: url,
    controls: true,
    playsinline: video || null,
    preload: 'metadata',
  });
  return h('figure', { class: `clip${video ? ' video' : ' audio'}` },
    player,
    h('figcaption', {}, h('span', {}, file.name), downloadLink(file, 'icon-btn')));
}

/** Splits a message into text and links. Only http(s), and always shown in full. */
function linkify(text) {
  const out = [];
  let end = 0;
  for (const match of text.matchAll(/https?:\/\/[^\s<>"]+/gi)) {
    // Punctuation after a link belongs to the sentence, unless it closes a bracket
    // that the link itself opened.
    let link = match[0].replace(/[.,;:!?'”’»]+$/, '');
    while (link.endsWith(')') && link.split(')').length > link.split('(').length) {
      link = link.slice(0, -1).replace(/[.,;:!?]+$/, '');
    }
    if (!URL.canParse?.(link)) continue;
    out.push(text.slice(end, match.index),
      h('a', { href: link, target: '_blank', rel: 'noopener noreferrer nofollow' }, link));
    end = match.index + link.length;
  }
  out.push(text.slice(end));
  return out;
}

function renderResult({ text, files }, { burn = false, expiresAt = 0 } = {}) {
  for (const url of state.resultUrls) URL.revokeObjectURL(url);
  state.resultUrls = [];

  const blocks = [];
  const pendingImages = [];
  if (text) {
    blocks.push(h('section', { class: 'block' },
      h('div', { class: 'block-head' },
        h('span', {}, 'Message'),
        h('button', { class: 'text-btn small', type: 'button', onclick: () => copy(text, 'Message copied') }, icon('copy'), 'Copy')),
      h('p', { class: 'message' }, linkify(text))));
  }
  const images = files.filter((file) => PREVIEWABLE.has(file.type));
  const media = files.filter((file) => PLAYABLE.has(file.type));
  const others = files.filter((file) => !PREVIEWABLE.has(file.type) && !PLAYABLE.has(file.type));
  if (images.length) {
    const single = images.length === 1;
    blocks.push(h('section', { class: `block gallery${single ? ' single' : ''}` },
      images.map((file) => {
        const figure = h('figure', { class: 'shot pending' },
          h('span', { class: 'shot-shimmer', 'aria-hidden': 'true' }),
          h('figcaption', {}, h('span', {}, file.name), downloadLink(file, 'icon-btn')));
        pendingImages.push({ figure, file, single });
        return figure;
      })));
  }
  if (media.length) {
    blocks.push(h('section', { class: 'block media-block' }, media.map(mediaFigure)));
  }
  if (others.length) {
    blocks.push(h('section', { class: 'block' },
      h('ul', { class: 'files' }, others.map((file) => h('li', { class: 'file' },
        openFile(file),
        downloadLink(file, 'icon-btn'))))));
  }
  if (!blocks.length) blocks.push(h('section', { class: 'block' }, h('p', { class: 'message' }, 'This drop is empty.')));
  blocks.forEach((block, i) => block.style.setProperty('--i', String(i)));
  $('#result-body').replaceChildren(...blocks);
  $('#result-meta').textContent = burn
    ? 'Burned on opening. It’s gone from the server.'
    : `Still available for ${formatDuration(expiresAt - Date.now())}`;
  return pendingImages;
}

/* Decode each preview off-document, then reveal it in one frame. Chromium can
   paint a large JPEG in passes; an <img> that is already in the document shows
   those passes. A fully decoded bitmap cannot. */
const IMAGE_DECODE_TIMEOUT_MS = 4000;

function revealImages(items) {
  for (const item of items) revealImage(item).catch(() => {});
}

async function revealImage({ figure, file, single }) {
  const img = h('img', { alt: file.name, decoding: 'async' });
  const url = objectUrl(new Blob([file.blob], { type: file.type }));

  // Dimensions are known before decode finishes: match the placeholder's box to
  // the final one so revealing never shifts the page.
  let markSized;
  const sized = new Promise((resolve) => { markSized = resolve; });
  img.addEventListener('load', markSized, { once: true });
  img.addEventListener('error', markSized, { once: true });
  img.src = url;
  if (img.complete) markSized();

  sized.then(() => {
    if (!single || figure.classList.contains('revealed') || !img.naturalWidth || !img.naturalHeight) return;
    const width = figure.clientWidth;
    if (!width) return;
    const height = Math.min((width * img.naturalHeight) / img.naturalWidth, 420);
    figure.style.aspectRatio = `${width} / ${height}`;
  });

  const decoded = typeof img.decode === 'function' ? img.decode().catch(() => {}) : sized;
  await Promise.race([decoded, new Promise((resolve) => setTimeout(resolve, IMAGE_DECODE_TIMEOUT_MS))]);

  img.style.scale = '0.985';
  figure.classList.remove('pending');
  figure.classList.add('revealed');
  figure.querySelector('.shot-shimmer')?.remove();
  figure.prepend(h('button', {
    class: 'shot-open', type: 'button', 'aria-label': `View ${file.name}`, onclick: () => showFile(file),
  }, img));
  void img.offsetWidth;  // commit the starting scale so the lift is animated
  img.style.scale = '';
  if (single) requestAnimationFrame(() => { figure.style.aspectRatio = ''; });
}

/* ───────────── card actions ───────────── */

card.addEventListener('click', (event) => {
  const button = event.target.closest('[data-action]');
  if (!button) return;
  const code = state.drop?.code;
  const link = code && `${location.origin}/#${code}`;
  switch (button.dataset.action) {
    case 'copy-code':
      copy(code, 'Code copied');
      break;
    case 'copy-link':
      copy(link, 'Link copied');
      break;
    case 'share':
      navigator.share({ title: '4dots', text: `Your 4dots code is ${code}`, url: link }).catch(() => {});
      break;
    case 'qr':
      showQr(code, link);
      break;
    case 'revoke':
      revoke(button);
      break;
    case 'new-drop':
      newDrop();
      break;
    case 'receive-again':
      showCard();
      go('receive', 'enter', { dir: -1 }).then(() => {
        if (matchMedia('(pointer: fine)').matches) focusPin({ preventScroll: true });
      });
      break;
  }
});

/* ───────────── QR code ───────────── */

const qrOverlay = $('#qr-overlay');
let qrOpener = null;

// The QR encoder is only needed after a drop is sent, so it is fetched then.
let qrLoader = null;
const loadQr = () => (qrLoader ??= import('./qr.js').then((module) => module.qrSvg));

function showQr(code, link) {
  const tile = $('#qr-tile');
  tile.replaceChildren();
  loadQr()
    .then((qrSvg) => {
      if (!qrOverlay.hidden) tile.replaceChildren(qrSvg(link, `QR code for ${link}`));
    })
    .catch(() => toast('The QR code could not be loaded.', 'error'));
  $('#qr-digits').textContent = code;
  $('#qr-host').textContent = location.host;
  qrOpener = document.activeElement;
  qrOverlay.classList.remove('closing');
  qrOverlay.hidden = false;
  $('[data-close]', qrOverlay).focus({ preventScroll: true });
}

function hideQr() {
  if (qrOverlay.hidden || qrOverlay.classList.contains('closing')) return;
  qrOverlay.classList.add('closing');
  setTimeout(() => {
    qrOverlay.hidden = true;
    qrOverlay.classList.remove('closing');
    qrOpener?.focus({ preventScroll: true });
  }, 160);
}

qrOverlay.addEventListener('click', (event) => {
  if (event.target === qrOverlay || event.target.closest('[data-close]')) hideQr();
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') hideQr();
});

/* ───────────── file viewer ───────────── */

const viewer = $('#viewer');
const viewerBody = $('#viewer-body');
const TEXT_PREVIEW_BYTES = 256 * 1024;
let viewerOpener = null;
let viewerUrl = '';
let viewerRun = 0;

/** The clickable part of a file row: thumbnail, name and size. */
function openFile(file, thumb = null) {
  return h('button', { class: 'file-open', type: 'button', 'aria-label': `View ${file.name}`, onclick: () => showFile(file) },
    thumb ?? h('span', { class: 'thumb' }, extension(file.name)),
    h('span', { class: 'file-info' },
      h('span', { class: 'file-name', title: file.name }, file.name),
      h('span', { class: 'file-size' }, formatBytes(file.blob.size))));
}

/** The start of a file as text, or null if it is not a text file. */
async function readText(blob) {
  const bytes = new Uint8Array(await blob.slice(0, TEXT_PREVIEW_BYTES).arrayBuffer());
  if (bytes.includes(0)) return null;
  try {
    // "stream" forgives a character cut in half at the end of the preview.
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: blob.size > bytes.length });
  } catch {
    return null;
  }
}

async function viewFile({ name, type, blob }) {
  const note = (text) => h('p', { class: 'viewer-note' }, text);
  if (PREVIEWABLE.has(type) || PLAYABLE.has(type)) {
    // Shown through elements that never run scripts, so an SVG is only a picture.
    viewerUrl = URL.createObjectURL(new Blob([blob], { type }));
    if (PREVIEWABLE.has(type)) return [h('img', { src: viewerUrl, alt: name })];
    const video = type.startsWith('video/');
    return [h(video ? 'video' : 'audio', { src: viewerUrl, controls: true, playsinline: video || null, autoplay: true })];
  }
  if (!blob.size) return [note('This file is empty.')];
  const text = await readText(blob);
  if (text === null) return [note('There is no preview for this kind of file.')];
  return [
    h('pre', { tabindex: '0' }, text),
    blob.size > TEXT_PREVIEW_BYTES && note(`Showing the first ${formatBytes(TEXT_PREVIEW_BYTES)}.`),
  ].filter(Boolean);
}

async function showFile(file) {
  const run = ++viewerRun;
  viewerOpener = document.activeElement;
  $('#viewer-name').textContent = file.name;
  $('#viewer-size').textContent = formatBytes(file.blob.size);
  viewerBody.replaceChildren();
  viewer.classList.remove('closing');
  viewer.hidden = false;
  // The back button closes the viewer instead of leaving the page and the drop.
  if (!history.state?.viewer) history.pushState({ viewer: true }, '');
  $('[data-close]', viewer).focus({ preventScroll: true });
  const content = await viewFile(file).catch(() => [h('p', { class: 'viewer-note' }, 'This file could not be shown.')]);
  if (run === viewerRun && !viewer.hidden) viewerBody.replaceChildren(...content);
}

function closeViewer() {
  if (viewer.hidden || viewer.classList.contains('closing')) return;
  const run = ++viewerRun;
  if (history.state?.viewer) history.back();
  for (const media of $$('video, audio', viewerBody)) media.pause();
  viewer.classList.add('closing');
  setTimeout(() => {
    if (run !== viewerRun) return;
    viewer.hidden = true;
    viewer.classList.remove('closing');
    viewerBody.replaceChildren();
    if (viewerUrl) URL.revokeObjectURL(viewerUrl);
    viewerUrl = '';
    viewerOpener?.focus({ preventScroll: true });
  }, 160);
}

addEventListener('popstate', closeViewer);
viewer.addEventListener('click', (event) => {
  if (event.target === viewer || event.target.closest('[data-close]')) closeViewer();
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') closeViewer();
});

/* ───────────── drag, drop, paste, keys ───────────── */

const overlay = $('#drag-overlay');
let dragDepth = 0;
const carriesFiles = (event) => [...(event.dataTransfer?.types ?? [])].includes('Files');

window.addEventListener('dragenter', (event) => {
  if (!carriesFiles(event)) return;
  event.preventDefault();
  dragDepth++;
  overlay.hidden = false;
});
window.addEventListener('dragover', (event) => {
  if (carriesFiles(event)) event.preventDefault();
});
window.addEventListener('dragleave', (event) => {
  if (!carriesFiles(event)) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) overlay.hidden = true;
});
window.addEventListener('drop', (event) => {
  if (!carriesFiles(event)) return;
  event.preventDefault();
  dragDepth = 0;
  overlay.hidden = true;
  if (state.sending) return;
  closeViewer();
  // The drag data is only readable during this event. The item list knows a type
  // even for files that do not (pictures dragged between apps on a phone).
  const { items, files } = event.dataTransfer;
  const hints = [...(items ?? [])].filter((item) => item.kind === 'file').map((item) => item.type);
  const dropped = [...files];
  setTab('send');
  if (state.view.send !== 'compose') newDrop();
  addFiles(dropped, hints.length === dropped.length ? hints : []);
});

document.addEventListener('paste', (event) => {
  if (state.tab !== 'send' || state.view.send !== 'compose' || state.sending) return;
  const files = [...(event.clipboardData?.files ?? [])];
  if (!files.length) return;
  event.preventDefault();
  addFiles(files);
  toast(`${plural(files.length, 'file')} added`);
});

// Typing digits anywhere on the receive screen goes straight into the code.
document.addEventListener('keydown', (event) => {
  if (state.tab !== 'receive' || state.view.receive !== 'enter') return;
  if (!/^\d$/.test(event.key) || event.metaKey || event.ctrlKey || event.altKey) return;
  if (event.target.closest('input, textarea, [contenteditable]')) return;
  event.preventDefault();
  const target = pinInputs.find((input) => !input.value) ?? pinInputs[3];
  target.focus();
  target.value = event.key;
  target.dispatchEvent(new Event('input', { bubbles: true }));
});

/* ───────────── toast ───────────── */

const toastEl = $('#toast');
let toastTimer = 0;
let toastRun = 0;

function toast(message, tone = 'ok') {
  if (tone === 'error') buzz('error');
  const run = ++toastRun;
  toastEl.replaceChildren(icon(tone === 'error' ? 'alert' : 'check'), h('span', {}, message));
  toastEl.className = `toast glass ${tone}`;
  toastEl.hidden = false;
  toastEl.animate([
    { opacity: 0, transform: 'translate(-50%, 18px) scale(0.94)' },
    { opacity: 1, transform: 'translate(-50%, 0) scale(1)' },
  ], { duration: 460, easing: 'cubic-bezier(.34,1.56,.64,1)' });
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastEl.animate([
      { opacity: 1, transform: 'translate(-50%, 0) scale(1)' },
      { opacity: 0, transform: 'translate(-50%, 12px) scale(0.96)' },
    ], { duration: 280, easing: 'ease-in', fill: 'forwards' }).finished.then((animation) => {
      if (run !== toastRun) return;
      toastEl.hidden = true;
      animation.cancel();
    });
  }, tone === 'error' ? 4500 : 3000);
}

/* ───────────── shared to the app ───────────── */

// Installed as an app, 4dots is a share target. The service worker (sw.js) parks
// what was shared on this device; it lands here as a new drop, ready to encrypt.
const SHARE_CACHE = '4dots-share';

async function takeShared() {
  const cache = await caches.open(SHARE_CACHE);
  const meta = await cache.match('/share/meta').then((res) => res?.json()).catch(() => null);
  if (!meta) {
    toast('Sharing to 4dots is ready now. Please share that again.');
    return;
  }
  const files = [];
  for (const [i, info] of (meta.files ?? []).entries()) {
    const saved = await cache.match(info.key || `/share/file/${i}`);
    if (!saved) continue;
    const blob = await saved.blob();
    if (!blob.size) continue;
    files.push(new File([blob], info.name || `file-${i + 1}`, {
      type: info.type || blob.type,
      lastModified: info.lastModified || Date.now(),
    }));
  }
  await caches.delete(SHARE_CACHE);
  if (!meta.text && !files.length) {
    toast('Nothing came through from the share sheet. Choose the file here instead.', 'error');
    return;
  }
  if (meta.text) {
    note.value = note.value ? `${note.value}\n${meta.text}` : meta.text;
    note.dispatchEvent(new Event('input'));
  }
  if (files.length) {
    addFiles(files);
    toast(`${plural(files.length, 'file')} added`);
  }
}

/* ───────────── start ───────────── */

// The SVG lens only exists in Chromium and is never needed for first paint:
// load it once the page is idle, and not at all where it cannot run.
function startLens() {
  const root = document.documentElement;
  const chromium = navigator.userAgentData?.brands?.some((brand) => brand.brand === 'Chromium')
    && CSS.supports('backdrop-filter', 'url(#x)');
  if (root.classList.contains('lite') || !chromium
      || matchMedia('(prefers-reduced-transparency: reduce)').matches) return;
  const whenIdle = (fn) => (window.requestIdleCallback
    ? window.requestIdleCallback(fn, { timeout: 1500 })
    : setTimeout(fn, 200));
  whenIdle(() => {
    import('./lens.js')
      .then(({ lens }) => {
        if (root.classList.contains('lite')) return;
        document.querySelectorAll('.glass').forEach((el) => lens(el));
      })
      .catch(() => {});
  });
}

buildReels();
startLens();
if (navigator.share) $('[data-action="share"]').hidden = false;
refreshCompose();
// A versioned script URL gets past caches that keep sw.js for hours; the new
// worker still controls the whole scope because the script lives at the root.
navigator.serviceWorker?.register('/sw.js?v=20261218', { updateViaCache: 'none' }).catch(() => {});

const params = new URLSearchParams(location.search);
if (params.has('share')) {
  history.replaceState(null, '', '/');
  takeShared().catch(() => toast('Couldn’t pick up what was shared.', 'error'));
} else if (params.get('tab') === 'receive') {
  // Launcher shortcut: open straight on the code entry view.
  params.delete('tab');
  const rest = params.toString();
  history.replaceState(null, '', location.pathname + (rest ? `?${rest}` : '') + location.hash);
  setTab('receive', { instant: true });
  showCard();
}

api('/api/config')
  .then((config) => {
    state.maxBytes = config.maxBytes;
    state.partBytes = config.partBytes || state.partBytes;
    for (const el of $$('[data-limit]')) el.textContent = formatBytes(config.maxBytes);
    refreshCompose();
  })
  .catch(() => {});

// Links look like https://host/#1234. Clear the hash right away so a refresh
// doesn't try to reopen a burned drop. Following a link while 4dots is already
// open in the tab only changes the hash, so listen for that as well.
function openLinked() {
  const linked = location.hash.match(/^#(\d{4})$/);
  if (!linked) return;
  history.replaceState(null, '', location.pathname + location.search);
  if (state.receiving) {
    toast('Still opening another drop. Try the link again in a moment.', 'error');
    return;
  }
  clearTimeout(autoSubmit);
  setTab('receive', { instant: true });
  setPin(linked[1]);
  clearPinError();
  showCard();
  receive(linked[1]);
}
addEventListener('hashchange', openLinked);
openLinked();
