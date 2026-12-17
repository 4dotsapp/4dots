// Shows whose connection sets the pace of a transfer: this device's or 4dots'.
// No extra traffic is made to find out. This device's rate is the transfer itself;
// the server's comes from /api/speed, its daily measurement plus whether it is busy.

const WINDOW_MS = 4000; // the rate shown covers the last few seconds
const WARMUP_MS = 1200; // the first moments only measure buffers filling up
const TICK_MS = 500;
const ASK_MS = 3000;
const MAX_MBPS = 2000;

const VERDICT = {
  you: 'Your connection is the slower side.',
  server: '4dots is busy right now, so it’s the slower side.',
  even: 'Both sides are about as fast.',
};

export function formatRate(mbps) {
  if (mbps >= 1000) return `${(mbps / 1000).toFixed(1)} Gb/s`;
  return `${mbps >= 10 ? Math.round(mbps) : mbps.toFixed(1)} Mb/s`;
}

/** 'you', 'server' or 'even'; null when the server's speed is not known. */
export function slowerSide(yours, server, busy) {
  if (!server) return null;
  // Near the server's full speed, the load it reports is this very transfer.
  if (yours >= server * 0.6) return 'even';
  return busy ? 'server' : 'you';
}

// Connections differ by a thousand times, so the bars are logarithmic.
const share = (mbps) => Math.min(1, Math.max(0.04, Math.log10(1 + mbps) / Math.log10(1 + MAX_MBPS)));

/**
 * Follows one transfer inside `root`. `direction` is 'receive' when the server
 * takes a drop in and 'send' when it hands one out. Call `moved(bytes)` with the
 * running total and `stop()` at the end.
 */
export function speedMeter(root, direction, tier) {
  const row = (side) => {
    const el = root.querySelector(`[data-side="${side}"]`);
    return { el, rate: el.querySelector('.speed-rate') };
  };
  const you = row('you');
  const server = row('server');
  const verdict = root.querySelector('.speed-verdict');
  const started = performance.now();
  let samples = [{ at: started, bytes: 0 }];
  let bytes = 0;
  let capacity = null;
  let busy = false;

  const ask = async () => {
    try {
      const res = await fetch('/api/speed', { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json();
      capacity = direction === 'receive' ? data.receiveMbps?.[tier] : data.sendMbps;
      busy = Boolean(data[`${direction}Busy`]);
    } catch { /* not worth interrupting a transfer for */ }
  };

  const draw = () => {
    const now = performance.now();
    samples.push({ at: now, bytes });
    while (samples.length > 2 && now - samples[1].at >= WINDOW_MS) samples.shift();
    if (now - started < WARMUP_MS || !bytes) return;
    const rate = Math.max(0, ((bytes - samples[0].bytes) * 8) / (now - samples[0].at) / 1000);
    const slower = slowerSide(rate, capacity, busy);
    you.rate.textContent = formatRate(rate);
    you.el.style.setProperty('--p', share(rate));
    server.el.hidden = !capacity;
    if (capacity) {
      server.rate.textContent = slower === 'server' ? 'Busy' : formatRate(capacity);
      server.el.style.setProperty('--p', share(capacity));
    }
    you.el.classList.toggle('slower', slower === 'you');
    server.el.classList.toggle('slower', slower === 'server');
    const text = VERDICT[slower] ?? '';
    if (verdict.textContent !== text) verdict.textContent = text;
    root.classList.add('on');
  };

  root.classList.remove('on');
  ask();
  const timers = [setInterval(draw, TICK_MS), setInterval(ask, ASK_MS)];
  return {
    moved(total) { bytes = total; },
    stop() { timers.forEach(clearInterval); },
  };
}
