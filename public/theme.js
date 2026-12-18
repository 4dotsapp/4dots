/* Shared site behaviour: theme, backdrop codes, clear-glass lens tiers,
   headline motion, accordion motion and pointer sheen.
   Loaded as a classic same-origin script in <head> so the saved theme and
   the device tier are applied before first paint. */
(function () {
  'use strict';

  var root = document.documentElement;
  var doc = document;
  var THEME_KEY = '4dots_theme';
  var PERF_KEY = 'inpriv_perf_v2';
  var ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
  var reduce = matchMedia('(prefers-reduced-motion: reduce)');
  var lightQuery = matchMedia('(prefers-color-scheme: light)');
  var reducedTransparency = matchMedia('(prefers-reduced-transparency: reduce)');

  /* ---- theme: apply the stored choice before the page paints ---- */
  try {
    var storedTheme = localStorage.getItem(THEME_KEY);
    if (storedTheme === 'dark' || storedTheme === 'light') root.dataset.theme = storedTheme;
  } catch (e) {}

  /* ---- performance tiers -------------------------------------------------
     full   lens with a rainbow rim (three displacements); codes step 30x/s
     simple the same lens without the rim (one displacement); codes step 20x/s
     lite   no backdrop filters: clear glass stays clear and its codes still
            drift (15x/s), they only stop bending at the edge; frosted glass
            turns solid and still. Motion loses its blur. (html.lite)
     still  lite with the codes held and counters that don't turn (html.still)
     Device hints pick the starting tier; a frame check after load steps down
     one tier at a time and the result is kept for 7 days. */
  var lensTier = 'full';
  var liquid = root.classList.contains('liquid');
  var chromium = /Chrome\//.test(navigator.userAgent) && CSS.supports('backdrop-filter', 'url(#x)');
  var lensOn = liquid && chromium && !reducedTransparency.matches;

  function savePerf() {
    var v = {
      lite: root.classList.contains('lite'),
      still: root.classList.contains('still'),
      lens: lensTier,
      until: Date.now() + 7 * 864e5,
    };
    try { localStorage.setItem(PERF_KEY, JSON.stringify(v)); } catch (e) {}
  }

  function setLite(on) {
    root.classList.toggle('lite', !!on);
    if (!on) root.classList.remove('still');
    savePerf();
    window.dispatchEvent(new Event('4dots:lens-tier'));
  }

  function setStill() {
    root.classList.add('lite', 'still');
    savePerf();
    window.dispatchEvent(new Event('4dots:lens-tier'));
  }

  function setLensTier(tier) {
    if (tier === lensTier) return;
    lensTier = tier;
    root.classList.toggle('lens-simple', tier === 'simple');
    window.dispatchEvent(new Event('4dots:lens-tier'));
    savePerf();
  }

  function medianFrame(span, done) {
    var times = [];
    var last = 0;
    var end = 0;
    requestAnimationFrame(function tick(now) {
      if (last) times.push(now - last);
      last = now;
      if (!end) end = now + span;
      if (now < end && !doc.hidden) {
        requestAnimationFrame(tick);
        return;
      }
      if (times.length < 20) { done(null); return; }
      times.sort(function (a, b) { return a - b; });
      done(times[times.length >> 1]);
    });
  }

  function checkFrames(delay) {
    setTimeout(function () {
      if (doc.hidden) return;
      medianFrame(2000, function (m) {
        if (m === null) return;
        if (root.classList.contains('lite')) {
          if (m > 30) setStill();
          return;
        }
        if (lensOn && lensTier === 'full' && m > 18) {
          setLensTier('simple');
          checkFrames(1500);
          return;
        }
        if (m > 24) {
          setLite(true);
          if (liquid) checkFrames(1500);
          return;
        }
        savePerf();
      });
    }, delay);
  }

  function drawsInSoftware() {
    var ask = function (o) {
      try { return doc.createElement('canvas').getContext('webgl', o); } catch (e) { return null; }
    };
    var drop = function (g) {
      var x = g && g.getExtension('WEBGL_lose_context');
      if (x) x.loseContext();
    };
    var gl = ask({});
    if (!gl) return false;
    var info = gl.getExtension('WEBGL_debug_renderer_info');
    var name = String(gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER));
    drop(gl);
    if (/swiftshader|llvmpipe|softpipe|basic render|software/i.test(name)) return true;
    var fast = ask({ failIfMajorPerformanceCaveat: true });
    drop(fast);
    return !fast;
  }

  function detectTier() {
    if (/Firefox\//.test(navigator.userAgent)) root.classList.add('calm');
    var saved = null;
    try { saved = JSON.parse(localStorage.getItem(PERF_KEY) || 'null'); } catch (e) {}
    if (saved && saved.until > Date.now()) {
      root.classList.toggle('lite', !!saved.lite);
      root.classList.toggle('still', !!saved.still && liquid);
      lensTier = saved.lens === 'simple' ? 'simple' : 'full';
      root.classList.toggle('lens-simple', lensTier === 'simple');
      return;
    }
    var n = navigator;
    var c = n.connection || {};
    if ((n.deviceMemory && n.deviceMemory <= 2) || (n.hardwareConcurrency && n.hardwareConcurrency <= 2) || c.saveData === true) {
      setLite(true);
      if (liquid) checkFrames(2500);
      return;
    }
    if (liquid) {
      var checkSoftware = function () {
        setTimeout(function () { if (drawsInSoftware()) setStill(); }, 1200);
      };
      if (doc.readyState === 'complete') checkSoftware();
      else window.addEventListener('load', checkSoftware, { once: true });
    }
    if ((n.deviceMemory && n.deviceMemory <= 4) || (n.hardwareConcurrency && n.hardwareConcurrency <= 4)) {
      lensTier = 'simple';
      root.classList.add('lens-simple');
    }
    checkFrames(2500);
  }

  // Older builds left their own keys behind; they no longer decide anything.
  try {
    localStorage.removeItem('inpriv_perf');
    localStorage.removeItem('4dots:lite');
    sessionStorage.removeItem('4dots:lite-strikes');
  } catch (e) {}

  detectTier();

  /* ---- theme: system by default; the toggle stores an explicit choice ---- */
  function effectiveTheme() {
    return root.dataset.theme || (lightQuery.matches ? 'light' : 'dark');
  }

  function themeIcon(name) {
    return '<svg class="i" aria-hidden="true"><use href="#i-' + name + '"/></svg>';
  }

  function syncTheme() {
    var dark = effectiveTheme() === 'dark';
    var button = doc.getElementById('theme');
    if (button) {
      button.innerHTML = themeIcon(dark ? 'sun' : 'moon');
      var label = dark ? 'Switch to light theme' : 'Switch to dark theme';
      button.setAttribute('aria-label', label);
      button.title = label;
    }
    var colors = doc.querySelectorAll('meta[name="theme-color"]');
    for (var i = 0; i < colors.length; i++) {
      if (colors[i].getAttribute('media') === 'not all') continue;
      colors[i].setAttribute('content', dark ? '#0c0c0b' : '#ebe9e4');
    }
  }

  function setTheme(theme) {
    if (theme === 'light' || theme === 'dark') {
      root.dataset.theme = theme;
      try { localStorage.setItem(THEME_KEY, theme); } catch (e) {}
    } else {
      delete root.dataset.theme;
      try { localStorage.removeItem(THEME_KEY); } catch (e) {}
    }
    syncTheme();
    window.dispatchEvent(new CustomEvent('4dots:theme', { detail: effectiveTheme() }));
  }

  function spinTheme() {
    var button = doc.getElementById('theme');
    if (!button) return;
    button.classList.remove('swap');
    void button.offsetWidth;
    button.classList.add('swap');
  }

  var fadeTimer = 0;

  function changeTheme(next, from) {
    if (next === effectiveTheme() && root.dataset.theme) return;
    if (reduce.matches) {
      setTheme(next);
      return;
    }
    if (!doc.startViewTransition) {
      root.classList.add('theme-fade');
      clearTimeout(fadeTimer);
      fadeTimer = setTimeout(function () { root.classList.remove('theme-fade'); }, 700);
      setTheme(next);
      spinTheme();
      return;
    }
    var x = innerWidth / 2;
    var y = 0;
    if (from && from.getBoundingClientRect) {
      var r = from.getBoundingClientRect();
      if (r.width) {
        x = r.left + r.width / 2;
        y = r.top + r.height / 2;
      }
    }
    // Room for the address-bar area the Android snapshot also covers.
    var reach = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y)) + 160;
    root.style.setProperty('--vt-x', x + 'px');
    root.style.setProperty('--vt-yb', (innerHeight - y) + 'px');
    root.style.setProperty('--vt-reach', reach + 'px');
    root.classList.add('vt-theme');
    var ripple = doc.createElement('div');
    ripple.className = 'theme-ripple';
    ripple.setAttribute('aria-hidden', 'true');
    ripple.style.left = x + 'px';
    ripple.style.top = y + 'px';
    var done = function () {
      root.classList.remove('vt-theme');
      ripple.remove();
    };
    try {
      var tr = doc.startViewTransition(function () {
        setTheme(next);
        spinTheme();
        doc.body.appendChild(ripple);
      });
      tr.finished.then(done, done);
    } catch (e) {
      done();
      setTheme(next);
      spinTheme();
    }
  }

  function initTheme() {
    syncTheme();
    lightQuery.addEventListener?.('change', syncTheme);
    var button = doc.getElementById('theme');
    if (!button) return;
    button.addEventListener('click', function () {
      changeTheme(effectiveTheme() === 'dark' ? 'light' : 'dark', button);
    });
  }

  /* ---- backdrop: two rows of six random four-character codes ---- */
  function buildTicker() {
    var tracks = doc.querySelectorAll('.ticker .track');
    for (var t = 0; t < tracks.length; t++) {
      var codes = [];
      for (var i = 0; i < 6; i++) {
        var code = '';
        for (var j = 0; j < 4; j++) code += ALPHABET[Math.floor(Math.random() * ALPHABET.length)];
        codes.push(code);
      }
      var row = codes.join(' ');
      tracks[t].innerHTML = '<span>' + row + '</span><span>' + row + '</span>';
    }
  }

  /* Pause the backdrop while the visitor is entering text, so keystrokes on a
     slow phone are not competing with the glass filters for the GPU. */
  function initTypingPause() {
    var textEntry = function (el) {
      if (!el || el.tagName !== 'TEXTAREA' && el.tagName !== 'INPUT') return false;
      return el.tagName === 'TEXTAREA' || !/^(checkbox|radio|button|submit|reset|range|file|color)$/.test(el.type);
    };
    doc.addEventListener('focusin', function (event) {
      if (textEntry(event.target)) root.classList.add('is-typing');
    });
    doc.addEventListener('focusout', function () {
      requestAnimationFrame(function () {
        if (!textEntry(doc.activeElement)) root.classList.remove('is-typing');
      });
    });
  }

  /* ---- FAQ / collapsible rows: animate height and opacity with the Web Animations API ---- */
  function initAccordions() {
    var rows = doc.querySelectorAll('details.how, details.faq details, .faq details');
    var seen = [];
    for (var i = 0; i < rows.length; i++) {
      if (seen.indexOf(rows[i]) !== -1) continue;
      seen.push(rows[i]);
      (function (details) {
        var summary = details.querySelector('summary');
        var body = details.querySelector('.how-body, .faq-a');
        if (!summary || !body) return;
        var animation = null;

        summary.addEventListener('click', function (event) {
          if (reduce.matches) return;
          event.preventDefault();
          var opening = !details.open || details.classList.contains('closing');
          var from = details.open && !details.classList.contains('closing')
            ? body.offsetHeight
            : 0;
          if (animation) animation.cancel();
          details.classList.add('animating');
          details.classList.toggle('closing', !opening);
          details.open = true;
          var to = opening ? body.scrollHeight : 0;
          details.dispatchEvent(new CustomEvent('4dots:resize', {
            detail: { height: summary.offsetHeight + to },
          }));
          body.style.overflow = 'hidden';
          animation = body.animate(
            [
              { height: from + 'px', opacity: opening ? 0 : 1 },
              { height: to + 'px', opacity: opening ? 1 : 0 },
            ],
            { duration: 420, easing: 'cubic-bezier(.22,1,.36,1)' }
          );
          animation.onfinish = function () {
            animation = null;
            details.classList.remove('animating');
            body.style.removeProperty('overflow');
            body.style.removeProperty('height');
            body.style.removeProperty('opacity');
            if (!opening) {
              details.open = false;
              details.classList.remove('closing');
            } else {
              details.classList.remove('closing');
            }
          };
        });
      })(rows[i]);
    }
  }

  /* ---- a short tick under the finger on every control, where the phone allows it ---- */
  function initTicks() {
    if (!navigator.vibrate || !matchMedia('(pointer: coarse)').matches) return;
    doc.addEventListener('click', function (event) {
      if (reduce.matches || !event.target.closest) return;
      var control = event.target.closest('button, summary, a, .btn, [role="button"], input[type="checkbox"]');
      if (control) navigator.vibrate(10);
    }, true);
  }

  /* ---- pointer sheen on glass (mouse only, one update per frame) ---- */
  function initSheen() {
    if (!matchMedia('(hover: hover) and (pointer: fine)').matches) return;
    var px = 0, py = 0, target = null, lit = null, pending = false;
    window.addEventListener('pointermove', function (e) {
      if (e.pointerType !== 'mouse') return;
      px = e.clientX;
      py = e.clientY;
      target = e.target && e.target.closest ? e.target.closest('.glass') : null;
      if (pending) return;
      pending = true;
      requestAnimationFrame(function () {
        pending = false;
        var g = root.classList.contains('lite') ? null : target;
        if (lit && lit !== g) lit.style.setProperty('--sheen', '0');
        if (g) {
          var r = g.getBoundingClientRect();
          g.style.setProperty('--mx', (px - r.left) + 'px');
          g.style.setProperty('--my', (py - r.top) + 'px');
          if (lit !== g) g.style.setProperty('--sheen', '1');
        }
        lit = g;
      });
    }, { passive: true });
  }

  /* ---- headlines arrive word by word ---- */
  function words(h) {
    if (!h || h._words) return;
    if (reduce.matches || doc.hidden || !h.animate) return;
    h._words = true;
    (function split(node) {
      Array.from(node.childNodes).forEach(function (n) {
        if (n.nodeType === 1) { split(n); return; }
        if (n.nodeType !== 3) return;
        var parts = n.textContent.split(/(\s+)/).filter(Boolean).map(function (t) {
          if (/^\s/.test(t)) return t;
          var s = doc.createElement('span');
          s.className = 'word';
          s.textContent = t;
          return s;
        });
        n.replaceWith.apply(n, parts);
      });
    })(h);
    h.style.animation = 'none';
    var lite = root.classList.contains('lite');
    h.querySelectorAll('.word').forEach(function (w, i) {
      var from = { opacity: 0, transform: 'translateY(0.7em) rotate(5deg)' };
      var to = { opacity: 1, transform: 'none' };
      if (!lite) {
        from.filter = 'blur(8px)';
        to.filter = 'none';
      }
      w.animate([from, to], {
        duration: 720,
        delay: 80 + i * 65,
        easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
        fill: 'backwards',
      });
    });
  }

  function initWords() {
    doc.querySelectorAll('.hero h1').forEach(words);
  }

  function ready() {
    buildTicker();
    initTheme();
    initAccordions();
    initSheen();
    initTicks();
    initTypingPause();
    initWords();
  }

  if (doc.readyState === 'loading') {
    doc.addEventListener('DOMContentLoaded', ready, { once: true });
  } else {
    ready();
  }
})();
