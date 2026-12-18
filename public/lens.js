// Clear-glass lens for Chromium. On pages with <html class="liquid"> every
// .glass gets its own SVG filter as backdrop-filter: a displacement map
// magnifies the middle slightly and pulls the backdrop inward along the
// rounded edge, so the codes behind bend like they would under a thick lens.
// At the full tier red, green and blue are displaced by slightly different
// amounts for a faint rainbow rim. Other engines keep the CSS fallback
// blur(2px) saturate(160%). Maps are drawn at half resolution and stretched,
// panels get a lens only once they come near the viewport, and while a panel
// resizes its map is stretched and redrawn once the size settles.

const SVG_NS = 'http://www.w3.org/2000/svg';
const rootEl = document.documentElement;
const LENS_RANGE = 120; // px covered by a map value of 0..255
const LENS_MAG = 0.07;  // centre magnification
const LENS_RES = 0.5;   // map resolution relative to the panel

const chromium = /Chrome\//.test(navigator.userAgent)
  && CSS.supports('backdrop-filter', 'url(#x)');

const lensMaps = new Map();
const lensEls = new Set();
const lensTimers = new WeakMap();
let lensSvg = null;
let lensSeq = 0;

function svgEl(name, attrs) {
  const el = document.createElementNS(SVG_NS, name);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  return el;
}

function lensMap(w, h, r) {
  const key = `${w}x${h}x${r}`;
  if (lensMaps.has(key)) return lensMaps.get(key);
  r = Math.min(r, w / 2, h / 2);
  const band = Math.min(44, Math.max(18, Math.min(w, h) * 0.32));
  const bend = Math.min(30, band * 0.9);
  const hw = w / 2 - r;
  const hh = h / 2 - r;
  // signed distance to the rounded rectangle, negative inside
  function sd(x, y) {
    const qx = Math.abs(x) - hw;
    const qy = Math.abs(y) - hh;
    return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
  }
  const mw = Math.max(8, Math.ceil(w * LENS_RES));
  const mh = Math.max(8, Math.ceil(h * LENS_RES));
  const sx = w / mw;
  const sy = h / mh;
  const canvas = document.createElement('canvas');
  canvas.width = mw;
  canvas.height = mh;
  const ctx = canvas.getContext('2d');
  const img = ctx.createImageData(mw, mh);
  const d = img.data;
  const k = 255 / LENS_RANGE;
  for (let j = 0, i4 = 0; j < mh; j++) {
    const y = (j + 0.5) * sy - h / 2;
    for (let i = 0; i < mw; i++, i4 += 4) {
      const x = (i + 0.5) * sx - w / 2;
      let dx = -x * LENS_MAG;
      let dy = -y * LENS_MAG;
      let t = 1 - Math.min(1, Math.max(0, -sd(x, y) / band));
      if (t > 0) {
        t = t * t * (3 - 2 * t);
        t *= t;
        const nx = sd(x + 2, y) - sd(x - 2, y);
        const ny = sd(x, y + 2) - sd(x, y - 2);
        const nl = Math.hypot(nx, ny) || 1;
        dx -= (nx / nl) * bend * t;
        dy -= (ny / nl) * bend * t;
      }
      d[i4] = 128 + dx * k;
      d[i4 + 1] = 128 + dy * k;
      d[i4 + 2] = 128;
      d[i4 + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  if (lensMaps.size > 32) lensMaps.clear();
  const url = canvas.toDataURL();
  lensMaps.set(key, url);
  return url;
}

// Pills that change width (a button whose label changes, a counter) would show
// the swap from a stretched map to a fresh one: the bend jumps, and phones can
// leave part of the pill flat. Their map is made of two fixed round ends over a
// middle that is the same all along, so it fits every width and never swaps.
function isPill(w, h, r) {
  return r >= h / 2 && w >= h + 8 && h <= 80;
}

function pillMaps(h) {
  const key = `pill${h}`;
  if (lensMaps.has(key)) return lensMaps.get(key);
  const r = h / 2;
  const W = Math.ceil(r / 2 + 1);
  const H = Math.ceil(h / 2);
  const k = 255 / LENS_RANGE;
  const band = Math.min(44, Math.max(18, h * 0.32));
  const bend = Math.min(30, band * 0.9);
  const draw = (cols, side) => {
    const canvas = document.createElement('canvas');
    canvas.width = cols;
    canvas.height = H;
    const ctx = canvas.getContext('2d');
    const img = ctx.createImageData(cols, H);
    const d = img.data;
    for (let j = 0, p = 0; j < H; j++) {
      const y = ((j + 0.5) * h) / H - r;
      for (let i = 0; i < cols; i++, p += 4) {
        const x = side * Math.max(0, r - 2 * ((side < 0 ? i : cols - 1 - i) + 0.5));
        const len = Math.hypot(x, y) || 1;
        let t = 1 - Math.min(1, Math.max(0, r - len) / band);
        t = t * t * (3 - 2 * t);
        t *= t;
        d[p] = 128 - (x * LENS_MAG + (x / len) * bend * t) * k;
        d[p + 1] = 128 - (y * LENS_MAG + (y / len) * bend * t) * k;
        d[p + 2] = 128;
        d[p + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
    return canvas.toDataURL();
  };
  const maps = { cap: W * 2, left: draw(W, -1), middle: draw(2, 0), right: draw(W, 1) };
  lensMaps.set(key, maps);
  return maps;
}

function addMap(f, w, h, r) {
  const image = (href, x, width, result) => f.appendChild(svgEl('feImage', {
    href, x, y: 0, width, height: h, preserveAspectRatio: 'none', result,
  }));
  f._pill = null;
  if (!isPill(w, h, r)) {
    image(lensMap(w, h, r), 0, w, 'map');
    return;
  }
  const m = pillMaps(h);
  f._pill = { h, cap: m.cap, middle: image(m.middle, 0, w, 'middle') };
  image(m.left, 0, m.cap, 'left');
  f._pill.right = image(m.right, w - m.cap, m.cap, 'right');
  const merge = f.appendChild(svgEl('feMerge', { result: 'map' }));
  ['middle', 'left', 'right'].forEach((n) => merge.appendChild(svgEl('feMergeNode', { in: n })));
}

// full tier: R, G and B each displaced on their own, then put back together
const LENS_CHANNELS = [
  ['r', 1.03, '1 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 1 0'],
  ['g', 1, '0 0 0 0 0  0 1 0 0 0  0 0 0 0 0  0 0 0 1 0'],
  ['b', 0.97, '0 0 0 0 0  0 0 0 0 0  0 0 1 0 0  0 0 0 1 0'],
];

function ensureSvg() {
  if (lensSvg) return lensSvg;
  lensSvg = svgEl('svg', { width: 0, height: 0, 'aria-hidden': 'true' });
  lensSvg.style.position = 'absolute';
  document.body.appendChild(lensSvg);
  return lensSvg;
}

function drawLens(el) {
  if (!el._lensNear) {
    el._lensDirty = true;
    return;
  }
  el._lensDirty = false;
  if (rootEl.classList.contains('lite')) return;
  const w = Math.round(el.offsetWidth);
  const h = Math.round(el.offsetHeight);
  if (!w || !h) return;
  let f = el._lens;
  if (!f) {
    f = el._lens = svgEl('filter', {
      id: `lens-${++lensSeq}`,
      x: 0,
      y: 0,
      filterUnits: 'userSpaceOnUse',
      primitiveUnits: 'userSpaceOnUse',
      'color-interpolation-filters': 'sRGB',
    });
    ensureSvg().appendChild(f);
  }
  f.textContent = '';
  f.setAttribute('width', w);
  f.setAttribute('height', h);
  const r = parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0;
  addMap(f, w, h, r);
  if (!rootEl.classList.contains('lens-simple')) {
    LENS_CHANNELS.forEach((c) => {
      f.appendChild(svgEl('feDisplacementMap', {
        in: 'SourceGraphic', in2: 'map', scale: LENS_RANGE * c[1],
        xChannelSelector: 'R', yChannelSelector: 'G', result: `${c[0]}-moved`,
      }));
      f.appendChild(svgEl('feColorMatrix', {
        in: `${c[0]}-moved`, type: 'matrix', values: c[2], result: c[0],
      }));
    });
    f.appendChild(svgEl('feComposite', { in: 'r', in2: 'g', operator: 'arithmetic', k2: 1, k3: 1, result: 'rg' }));
    f.appendChild(svgEl('feComposite', { in: 'rg', in2: 'b', operator: 'arithmetic', k2: 1, k3: 1, result: 'rgb' }));
    // Alpha is left as it comes. Forcing it to 1 painted panels black while
    // something around them was fading in, when there is no backdrop to bend.
  } else {
    f.appendChild(svgEl('feDisplacementMap', {
      in: 'SourceGraphic', in2: 'map', scale: LENS_RANGE,
      xChannelSelector: 'R', yChannelSelector: 'G',
    }));
  }
  f.appendChild(svgEl('feColorMatrix', { type: 'saturate', values: 1.45 }));
  const css = `url(#${f.id})`;
  el.style.backdropFilter = css;
  el.style.webkitBackdropFilter = css;
}

// Maps are drawn a few at a time, ~8 ms per task, so a page full of panels
// never blocks a tap on a slow phone.
const lensQueue = [];
let lensFlushing = false;

function queueLens(el) {
  if (!lensQueue.includes(el)) lensQueue.push(el);
  if (!lensFlushing) {
    lensFlushing = true;
    setTimeout(flushLens, 0);
  }
}

function flushLens() {
  const end = performance.now() + 8;
  while (lensQueue.length && performance.now() < end) drawLens(lensQueue.shift());
  if (lensQueue.length) setTimeout(flushLens, 0);
  else lensFlushing = false;
}

function primeLens(el) {
  const rect = el.getBoundingClientRect();
  const margin = innerHeight / 2;
  if (!rect.width || rect.bottom < -margin || rect.top > innerHeight + margin) return;
  el._lensNear = true;
  const w = Math.round(el.offsetWidth);
  const h = Math.round(el.offsetHeight);
  const r = parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0;
  // small maps (a header pill is a few hundred map pixels) cost well under a millisecond
  if (lensMaps.has(`${w}x${h}x${r}`) || w * h * LENS_RES * LENS_RES < 20000) drawLens(el);
  else queueLens(el);
}

function redrawLenses() {
  lensEls.forEach((el) => {
    if (el._lens || el._lensDirty) queueLens(el);
  });
}

function stretchLens(el) {
  const f = el._lens;
  if (!f) {
    queueLens(el);
    return;
  }
  const w = Math.round(el.offsetWidth);
  const h = Math.round(el.offsetHeight);
  if (!w || !h) return;
  const pill = f._pill;
  if (pill && pill.h === h && isPill(w, h, h)) {
    f.setAttribute('width', w);
    pill.middle.setAttribute('width', w);
    pill.right.setAttribute('x', w - pill.cap);
    return;
  }
  f.setAttribute('width', w);
  f.setAttribute('height', h);
  const map = f.firstChild;
  if (map) {
    map.setAttribute('width', w);
    map.setAttribute('height', h);
  }
  clearTimeout(lensTimers.get(el));
  lensTimers.set(el, setTimeout(() => queueLens(el), 160));
}

addEventListener('4dots:lens-tier', () => {
  if (!rootEl.classList.contains('lite')) redrawLenses();
});

export function lens(el) {
  if (!el || el._lensBound) return;
  if (!rootEl.classList.contains('liquid') || !chromium) return;
  if (rootEl.classList.contains('lite')) return;
  if (matchMedia('(prefers-reduced-transparency: reduce)').matches) return;
  if (!window.ResizeObserver || !window.IntersectionObserver) return;
  el._lensBound = true;
  el._lensDirty = true;
  lensEls.add(el);

  const io = new IntersectionObserver((entries) => {
    entries.forEach((e) => {
      el._lensNear = e.isIntersecting;
      if (e.isIntersecting && el._lensDirty) queueLens(el);
    });
  }, { rootMargin: '50% 0px' });
  io.observe(el);

  new ResizeObserver(() => stretchLens(el)).observe(el);
  primeLens(el);
}
