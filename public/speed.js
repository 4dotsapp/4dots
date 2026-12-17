// Shows whose connection sets the pace of a transfer, as a glass pipe with the
// drop flowing through it: the slower side is narrow, and the dots squeeze.
// No extra traffic is made to find out. This device's rate is the transfer itself;
// the server's comes from /api/speed, its daily measurement plus whether it is busy.

import { prefersReducedMotion } from './motion.js';

const WINDOW_MS = 4000; // the rate shown covers the last few seconds
const WARMUP_MS = 1200; // the first moments only measure buffers filling up
const TICK_MS = 500;
const ASK_MS = 3000;
const MAX_MBPS = 2000;

const VERDICT = {
  you: 'The squeeze is on your side.',
  server: 'The squeeze is on our side: 4dots is busy.',
  even: 'No squeeze. Both sides keep up.',
};

export function formatRate(mbps) {
  if (mbps >= 1000) return [(mbps / 1000).toFixed(1), 'Gb/s'];
  return [mbps >= 10 ? String(Math.round(mbps)) : mbps.toFixed(1), 'Mb/s'];
}

/** 'you', 'server' or 'even'; null when the server's speed is not known. */
export function slowerSide(yours, server, busy) {
  if (!server) return null;
  // Near the server's full speed, the load it reports is this very transfer.
  if (yours >= server * 0.6) return 'even';
  return busy ? 'server' : 'you';
}

/* ───────────── the pipe ───────────── */

const HEIGHT = 112;
const DOT = 3.6;
const PITCH = 22; // distance between dots where the pipe is narrowest
const LANES = [0.08, 0.62, 0.32, 0.9, 0.48, 0.2, 0.76]; // neighbours never touch

const clamp = (value) => Math.min(1, Math.max(0, value));
const smooth = (value) => {
  const t = clamp(value);
  return t * t * t * (t * (t * 6 - 15) + 10);
};
// Connections differ by a thousand times, so widths are logarithmic.
const share = (mbps) => clamp(Math.log10(1 + mbps) / Math.log10(1 + MAX_MBPS));
const halfWidth = (mbps) => 7 + 46 * share(mbps) ** 1.7;

/** Draws the flow. `aim` holds where it is heading; the drawing eases towards it. */
function pipe(canvas, isShown) {
  const ctx = canvas.getContext('2d');
  const aim = { left: 26, right: 26, leftHot: 0, rightHot: 0, pace: 2 };
  const now = { ...aim };
  let width = 0;
  let flow = 12; // dots sent so far, so the pipe starts full
  let last = performance.now();
  let frame = 0;
  let ink = '';
  let accent = '';

  const colours = () => {
    const style = getComputedStyle(canvas);
    ink = style.color;
    accent = style.getPropertyValue('--accent').trim();
  };

  const fit = () => {
    const box = canvas.getBoundingClientRect();
    if (!canvas.offsetWidth) return false;
    // The page can be zoomed, so layout pixels are not screen pixels.
    const scale = Math.max(1, (box.width / canvas.offsetWidth) * devicePixelRatio);
    const w = Math.round(canvas.offsetWidth * scale);
    if (canvas.width !== w) {
      canvas.width = w;
      canvas.height = Math.round(HEIGHT * scale);
    }
    width = canvas.offsetWidth;
    ctx.setTransform(canvas.width / width, 0, 0, canvas.height / HEIGHT, 0, 0);
    return true;
  };

  const render = () => {
    if (!fit()) return;
    const mid = HEIGHT / 2;
    const half = (x) => now.left + (now.right - now.left) * smooth((x / width - 0.36) / 0.28);
    ctx.clearRect(0, 0, width, HEIGHT);

    // The room in the pipe up to each point. Dots are spaced evenly by room, so
    // they run in a quick single file where it is narrow and spread where it opens.
    const room = [0];
    for (let x = 1; x <= width; x++) room.push(room[x - 1] + half(x));
    const gap = Math.min(now.left, now.right) * PITCH;

    ctx.save();
    ctx.beginPath();
    for (let x = 0; x <= width; x += 2) ctx.lineTo(x, mid - half(x));
    for (let x = width; x >= 0; x -= 2) ctx.lineTo(x, mid + half(x));
    ctx.closePath();
    ctx.globalAlpha = 0.07;
    ctx.fillStyle = ink;
    ctx.fill();
    ctx.clip();
    for (const [hot, from] of [[now.leftHot, 0], [now.rightHot, width]]) {
      if (hot < 0.01) continue;
      const glow = ctx.createLinearGradient(from, 0, width * (from ? 0.45 : 0.55), 0);
      glow.addColorStop(0, accent);
      glow.addColorStop(1, 'transparent');
      ctx.globalAlpha = 0.22 * hot;
      ctx.fillStyle = glow;
      ctx.fillRect(0, 0, width, HEIGHT);
    }
    let x = 0;
    for (let dot = Math.floor(flow); ; dot--) {
      const at = (flow - dot) * gap;
      if (at >= room[width]) break;
      while (room[x + 1] < at) x++;
      const px = x + (at - room[x]) / (room[x + 1] - room[x]);
      const lane = LANES[((dot % LANES.length) + LANES.length) % LANES.length];
      const y = mid + (lane * 2 - 1) * Math.max(0, half(px) - DOT - 4);
      const side = smooth((px / width - 0.42) / 0.2);
      ctx.beginPath();
      ctx.arc(px, y, DOT, 0, Math.PI * 2);
      ctx.globalAlpha = 0.92;
      ctx.fillStyle = ink;
      ctx.fill();
      ctx.globalAlpha = now.leftHot * (1 - side) + now.rightHot * side;
      ctx.fillStyle = accent;
      ctx.fill();
    }
    ctx.restore();

    ctx.strokeStyle = ink;
    for (const edge of [-1, 1]) {
      ctx.globalAlpha = edge < 0 ? 0.42 : 0.16; // light falls from above
      ctx.beginPath();
      for (let i = 0; i <= width; i += 2) ctx.lineTo(i, mid + edge * (half(i) - 0.5));
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
  };

  const step = (time) => {
    frame = 0;
    if (!isShown()) return;
    const dt = Math.min(0.05, Math.max(0, (time - last) / 1000));
    last = time;
    const ease = 1 - Math.exp(-dt * 3.2);
    for (const key of Object.keys(aim)) now[key] += (aim[key] - now[key]) * ease;
    flow += now.pace * dt;
    render();
    frame = requestAnimationFrame(step);
  };

  return {
    aim(next) {
      Object.assign(aim, next);
      colours();
      if (prefersReducedMotion()) {
        Object.assign(now, aim);
        render();
      } else if (!frame) {
        last = performance.now();
        frame = requestAnimationFrame(step);
      }
    },
    end() {
      cancelAnimationFrame(frame);
      frame = 0;
    },
  };
}

/* ───────────── the meter ───────────── */

let current = null;
let hasApi = true;

/**
 * What the server can take in and hand out. Pages can be newer than the server
 * process, which only restarts when no drop in memory would be lost. Until then
 * this works the same figures out from the published measurement.
 */
async function serverSpeed() {
  if (hasApi) {
    const res = await fetch('/api/speed', { cache: 'no-store' });
    if (res.ok) return res.json();
    if (res.status !== 404) return null;
    hasApi = false;
  }
  const res = await fetch('/network-speed.json');
  if (!res.ok) return null;
  const { downloadMbps, uploadMbps, ramWriteMBps, ssdWriteMBps, ssdReadMBps } = await res.json();
  const slowest = (link, storage) => Math.min(link || Infinity, storage * 8 || Infinity);
  const known = (mbps) => (Number.isFinite(mbps) ? mbps : null);
  return {
    receiveMbps: { ram: known(slowest(downloadMbps, ramWriteMBps)), ssd: known(slowest(downloadMbps, ssdWriteMBps)) },
    sendMbps: known(slowest(uploadMbps, ssdReadMBps)),
  };
}

/** Puts a progress view back to its plain loader. */
export function resetSpeed(view) {
  current?.end();
  current = null;
  $progress(view).classList.remove('flowing');
}

const $progress = (view) => view.querySelector('.progress');

/**
 * Follows one transfer inside `view`. `direction` is 'receive' when the server
 * takes a drop in and 'send' when it hands one out. Call `moved(bytes)` with the
 * running total and `stop()` at the end.
 */
export function speedMeter(view, direction, tier) {
  const progress = $progress(view);
  const you = view.querySelector('[data-side="you"]');
  const server = view.querySelector('[data-side="server"]');
  const verdict = view.querySelector('.flow-verdict');
  const drawing = pipe(view.querySelector('canvas'), () => view.classList.contains('active'));
  const started = performance.now();
  const samples = [{ at: started, bytes: 0 }];
  let bytes = 0;
  let capacity = null;
  let busy = false;
  current = drawing;

  const ask = async () => {
    try {
      const data = await serverSpeed();
      if (!data) return;
      capacity = direction === 'receive' ? data.receiveMbps?.[tier] : data.sendMbps;
      busy = Boolean(data[`${direction}Busy`]);
    } catch { /* not worth interrupting a transfer for */ }
  };

  const label = (side, [value, unit], slow) => {
    side.querySelector('b').textContent = value;
    side.querySelector('small').textContent = unit;
    side.classList.toggle('slow', slow);
  };

  const open = () => {
    const from = progress.offsetHeight;
    progress.classList.add('flowing');
    if (prefersReducedMotion()) return;
    progress.animate(
      [{ height: `${from}px`, overflow: 'hidden' }, { height: `${progress.offsetHeight}px`, overflow: 'hidden' }],
      { duration: 520, easing: 'cubic-bezier(.22,1,.36,1)' },
    );
  };

  const tick = () => {
    const at = performance.now();
    samples.push({ at, bytes });
    while (samples.length > 2 && at - samples[1].at >= WINDOW_MS) samples.shift();
    if (at - started < WARMUP_MS || !bytes) return;
    const rate = Math.max(0, ((bytes - samples[0].bytes) * 8) / (at - samples[0].at) / 1000);
    const slow = slowerSide(rate, capacity, busy);

    label(you, formatRate(rate), slow === 'you');
    server.hidden = !capacity;
    if (capacity) label(server, slow === 'server' ? ['Busy', ''] : formatRate(capacity), slow === 'server');
    const text = VERDICT[slow] ?? '';
    if (verdict.textContent !== text) verdict.textContent = text;

    // With a busy server there is no telling how fast this side could go, only
    // that it has room to spare.
    const yours = halfWidth(slow === 'server' ? Math.max(rate * 8, 200) : rate);
    const theirs = capacity && slow !== 'server' ? halfWidth(capacity) : halfWidth(rate);
    const even = slow === 'even' ? Math.max(yours, theirs) : 0;
    const mine = { half: even || yours, hot: Number(slow === 'you') };
    const other = { half: even || theirs, hot: Number(slow === 'server') };
    const [left, right] = direction === 'receive' ? [mine, other] : [other, mine];
    if (!progress.classList.contains('flowing')) open();
    drawing.aim({
      left: left.half,
      right: right.half,
      leftHot: left.hot,
      rightHot: right.hot,
      pace: rate < 0.05 ? 0 : 1.4 + 4 * share(rate),
    });
  };

  ask();
  const timers = [setInterval(tick, TICK_MS), setInterval(ask, ASK_MS)];
  return {
    moved(total) { bytes = total; },
    stop() { timers.forEach(clearInterval); },
  };
}
