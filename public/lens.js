// Liquid-glass refraction for Chromium. The backdrop bends along each rounded
// edge like a thick lens, with a faint RGB fringe and no frost. Other engines
// keep the CSS fallback: blur(2px) saturate(160%).

const SVG_NS = 'http://www.w3.org/2000/svg';
const rootEl = document.documentElement;

// Chromium bends its own backdrop with an SVG filter in backdrop-filter.
// Gecko has no SVG filters in backdrop-filter, but -moz-element() can paint a
// live copy of the fixed backdrop layer inside the glass, which the same SVG
// filter then bends (see html.lens-moz in styles.css).
const chromium = Boolean(navigator.userAgentData?.brands?.some((b) => b.brand === 'Chromium'))
  && CSS.supports('backdrop-filter', 'url(#x)');
const gecko = !chromium && CSS.supports('background-image', '-moz-element(#x)')
  && document.getElementById('backdrop');
const supported = Boolean(chromium || gecko)
  && !matchMedia('(prefers-reduced-transparency: reduce)').matches;

// Displacement-map generation is a few hundred thousand canvas writes per
// surface; on a weak phone that is visible jank right at first paint. Build
// each lens when the main thread is idle instead.
const idle = typeof requestIdleCallback === 'function'
  ? (fn) => requestIdleCallback(fn, { timeout: 800 })
  : (fn) => setTimeout(fn, 150);

const S = 120;
const cache = {};
const surfaces = [];
let serial = 0;
let layer = null;

// A surface taller than this covers most of the screen while it is scrolled,
// which would mean re-filtering the screen on every scroll frame. It keeps the
// plain CSS glass instead of the lens.
const isTall = (el) => el.offsetHeight > innerHeight * 1.25;

// A late "lean" verdict (theme.js) has to reach surfaces that were already built.
addEventListener('4dots:lean', () => {
  for (const el of surfaces) if (isTall(el)) el.classList.add('flat');
});

function svg(tag, attrs) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [name, value] of Object.entries(attrs)) el.setAttribute(name, value);
  return el;
}

function rootSvg() {
  if (layer) return layer;
  layer = document.createElementNS(SVG_NS, 'svg');
  layer.setAttribute('width', '0');
  layer.setAttribute('height', '0');
  layer.setAttribute('aria-hidden', 'true');
  layer.style.position = 'absolute';
  document.body.appendChild(layer);
  return layer;
}

// The displacement map is a smooth field, so it is generated at a fraction of
// the surface size and stretched by feImage. A 358x620 card drops from 222k
// texels to 23k: roughly six times less work and a far smaller PNG to decode.
const MAP_MAX = 200;

function lensMap(w, h, r) {
  const key = `${w}x${h}x${r}`;
  if (cache[key]) return cache[key];
  const scale = Math.min(1, MAP_MAX / Math.max(w, h));
  const mw = Math.max(2, Math.round(w * scale));
  const mh = Math.max(2, Math.round(h * scale));
  const canvas = document.createElement('canvas');
  canvas.width = mw;
  canvas.height = mh;
  const ctx = canvas.getContext('2d');
  const image = ctx.createImageData(mw, mh);
  const data = image.data;
  r = Math.min(r, w / 2, h / 2);
  const bezel = Math.min(44, Math.max(18, Math.min(w, h) * 0.32));
  const A = Math.min(30, bezel * 0.9);
  const MAG = 0.07;

  function sdf(px, py) {
    const qx = Math.abs(px) - (w / 2 - r);
    const qy = Math.abs(py) - (h / 2 - r);
    return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
  }

  for (let j = 0; j < mh; j++) {
    for (let i = 0; i < mw; i++) {
      // Map texel -> surface pixel, so the encoded offsets stay in CSS pixels.
      const px = (i + 0.5) / scale - w / 2;
      const py = (j + 0.5) / scale - h / 2;
      const s0 = sdf(px, py);
      const t = Math.min(1, Math.max(0, -s0 / bezel));
      let m = 1 - t;
      const k = (j * mw + i) * 4;
      m = m * m * (3 - 2 * m);
      m = m * m;
      let ox = -px * MAG;
      let oy = -py * MAG;
      if (m > 0) {
        const nx = sdf(px + 2, py) - sdf(px - 2, py);
        const ny = sdf(px, py + 2) - sdf(px, py - 2);
        const len = Math.hypot(nx, ny) || 1;
        ox -= (nx / len) * A * m;
        oy -= (ny / len) * A * m;
      }
      data[k] = Math.max(0, Math.min(255, 128 + (ox * 255) / S));
      data[k + 1] = Math.max(0, Math.min(255, 128 + (oy * 255) / S));
      data[k + 2] = 128;
      data[k + 3] = 255;
    }
  }
  ctx.putImageData(image, 0, 0);
  return (cache[key] = canvas.toDataURL());
}

const radiusOf = (el) => parseFloat(getComputedStyle(el).borderTopLeftRadius) || 20;

function build(el, id, filter, image, w, h) {
  const radius = radiusOf(el);
  for (const node of [filter, image]) {
    node.setAttribute('width', w);
    node.setAttribute('height', h);
  }
  image.setAttribute('href', lensMap(w, h, radius));
  filter.textContent = '';
  filter.appendChild(image);

  // Full quality bends red, green and blue separately for a faint rainbow
  // fringe at the rim. Lean devices take a single pass, which is a third of
  // the filtering work, and simply skip the fringe.
  const lean = rootEl.classList.contains('lean');
  const split = lean ? [
    [S, '1 0 0 0 0 0 1 0 0 0 0 0 1 0 0 0 0 0 1 0', 'rgb'],
  ] : [
    [S * 1.03, '1 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 1 0', 'r'],
    [S, '0 0 0 0 0 0 1 0 0 0 0 0 0 0 0 0 0 0 1 0', 'g'],
    [S * 0.97, '0 0 0 0 0 0 0 0 0 0 0 0 1 0 0 0 0 0 1 0', 'b'],
  ];
  split.forEach(([scale, matrix, result]) => {
    filter.appendChild(svg('feDisplacementMap', {
      in: 'SourceGraphic', in2: 'm', scale, xChannelSelector: 'R', yChannelSelector: 'G', result: `${result}d`,
    }));
    filter.appendChild(svg('feColorMatrix', { in: `${result}d`, type: 'matrix', values: matrix, result }));
  });
  if (!lean) {
    filter.appendChild(svg('feComposite', { in: 'r', in2: 'g', operator: 'arithmetic', k2: 1, k3: 1, result: 'rg' }));
    filter.appendChild(svg('feComposite', { in: 'rg', in2: 'b', operator: 'arithmetic', k2: 1, k3: 1, result: 'rgb' }));
  }
  filter.appendChild(svg('feColorMatrix', {
    in: 'rgb', type: 'matrix', values: '1 0 0 0 0 0 1 0 0 0 0 0 1 0 0 0 0 0 1 0',
  }));
  filter.appendChild(svg('feColorMatrix', { type: 'saturate', values: 1.45 }));
}

export function lens(el) {
  if (!supported || rootEl.classList.contains('lite')) return;
  if (gecko) rootEl.classList.add('lens-moz');
  surfaces.push(el);
  const id = `lens${serial++}`;
  let filter = null;
  let image = null;
  let width = 0;
  let height = 0;
  let timer = 0;

  const apply = () => {
    el.classList.add('lensed');
    if (gecko) {
      el.style.setProperty('--lens', `url(#${id})`);
      return;
    }
    el.style.setProperty('-webkit-backdrop-filter', `url(#${id})`);
    el.style.setProperty('backdrop-filter', `url(#${id})`);
  };

  const update = (stretchOnly) => {
    const w = Math.round(el.offsetWidth);
    const h = Math.round(el.offsetHeight);
    if (!w || !h) return;

    if (!filter) {
      filter = svg('filter', {
        id,
        x: 0,
        y: 0,
        filterUnits: 'userSpaceOnUse',
        primitiveUnits: 'userSpaceOnUse',
        'color-interpolation-filters': 'sRGB',
      });
      image = svg('feImage', {
        x: 0, y: 0, width: w, height: h, preserveAspectRatio: 'none', result: 'm',
      });
      filter.appendChild(image);
      rootSvg().appendChild(filter);
      width = w;
      height = h;
      build(el, id, filter, image, w, h);
      apply();
      return;
    }

    if (stretchOnly) {
      // Stretch the existing map while a transition or drag runs. Keep
      // width/height as the map's built size so the 160ms rebuild can detect
      // that a fresh map is still needed.
      for (const node of [filter, image]) {
        node.setAttribute('width', w);
        node.setAttribute('height', h);
      }
      return;
    }

    if (w === width && h === height) {
      apply();
      return;
    }
    width = w;
    height = h;
    build(el, id, filter, image, w, h);
    apply();
  };

  // Build when the surface is near the viewport and the main thread is idle.
  // Rows far down the page cost nothing until the reader scrolls towards them.
  let started = false;
  const start = () => idle(() => {
    if (isTall(el)) {
      el.classList.add('flat');
      return;
    }
    started = true;
    update(false);
  });
  if (typeof IntersectionObserver === 'function') {
    const io = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      io.disconnect();
      start();
    }, { rootMargin: '240px' });
    io.observe(el);
  } else {
    start();
  }

  // A panel about to change height says where it will end up. Fitting the map to
  // that size now and stretching it on the way there means it is exact when the
  // motion stops; the ease-out hides the stretch in the first few frames.
  el.addEventListener('4dots:resize', ({ detail }) => {
    if (!filter || rootEl.classList.contains('lean')) return;
    const w = Math.round(el.offsetWidth);
    const h = Math.round(detail.height);
    if (!w || !h || (w === width && h === height)) return;
    width = w;
    height = h;
    const href = lensMap(w, h, radiusOf(el));
    const show = () => {
      if (w === width && h === height) image.setAttribute('href', href);
    };
    // Decode first: a map that is still loading bends nothing for a frame.
    const ready = new Image();
    ready.src = href;
    ready.decode().then(show, show);
  });

  new ResizeObserver(() => {
    // ResizeObserver reports every observed element once on observe(); that
    // first notice must not bypass the idle, in-viewport start above.
    if (!started) return;
    const w = Math.round(el.offsetWidth);
    const h = Math.round(el.offsetHeight);
    if (!w || !h) return;
    if (!filter) {
      update(false);
      return;
    }
    // Always follow the element, so the last frame of a transition lands on the
    // exact size. Rebuild the map only if that size was not announced.
    update(true);
    clearTimeout(timer);
    if (w !== width || h !== height) {
      timer = setTimeout(() => update(false), 160);
    }
  }).observe(el);
}
