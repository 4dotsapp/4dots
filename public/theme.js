/* Shared site behaviour: theme, backdrop codes, accordion motion and pointer sheen.
   Loaded as a classic same-origin script so the saved theme is applied before first paint. */
(function () {
  'use strict';

  var root = document.documentElement;
  var THEME_KEY = '4dots_theme';
  var LITE_KEY = '4dots:lite';
  var ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
  var reduce = matchMedia('(prefers-reduced-motion: reduce)');
  var lightQuery = matchMedia('(prefers-color-scheme: light)');

  /* ---- theme: apply the stored choice before the page paints ---- */
  try {
    var storedTheme = localStorage.getItem(THEME_KEY);
    if (storedTheme === 'dark' || storedTheme === 'light') root.dataset.theme = storedTheme;
  } catch (e) {}

  /* ---- weak devices: <=2 GB memory, <=2 cores or Data Saver; and Firefox ---- */
  try {
    var nav = navigator;
    var conn = nav.connection || nav.mozConnection || nav.webkitConnection;
    var slowNet = Boolean(conn && (conn.saveData
      || conn.effectiveType === 'slow-2g' || conn.effectiveType === '2g'));
    var small = (typeof nav.deviceMemory === 'number' && nav.deviceMemory <= 2)
      || (typeof nav.hardwareConcurrency === 'number' && nav.hardwareConcurrency <= 2)
      || slowNet;
    /* Firefox cannot bend a backdrop, and re-blurs every glass surface in full on
       each frame the codes behind it move. Solid surfaces are the version that
       runs smoothly there. (-moz-orient exists in Gecko only.) */
    var gecko = Boolean(window.CSS && CSS.supports('-moz-orient', 'inline'));
    if (small || gecko) root.classList.add('lite');

    /* Mid-range devices (roughly 4 GB of memory) keep the glass but get the
       cheaper variants of its most expensive parts; see the .lean rules. */
    if (!small && !gecko && typeof nav.deviceMemory === 'number' && nav.deviceMemory <= 4) {
      root.classList.add('lean');
    }

    /* Older builds could leave a capable machine on the lite surfaces for 30
       days after one janky second. That verdict is no longer trusted. */
    localStorage.removeItem(LITE_KEY);
  } catch (e) {}

  function effectiveTheme() {
    return root.dataset.theme || (lightQuery.matches ? 'light' : 'dark');
  }

  function themeIcon(name) {
    return '<svg class="i" aria-hidden="true"><use href="#i-' + name + '"/></svg>';
  }

  function syncTheme() {
    var dark = effectiveTheme() === 'dark';
    var button = document.getElementById('theme');
    if (button) button.innerHTML = themeIcon(dark ? 'sun' : 'moon');
    var colors = document.querySelectorAll('meta[name="theme-color"]');
    for (var i = 0; i < colors.length; i++) {
      if (colors[i].getAttribute('media') === 'not all') continue;
      colors[i].setAttribute('content', dark ? '#0c0c0b' : '#ebe9e4');
    }
  }

  function applyTheme(theme) {
    root.dataset.theme = theme;
    try { localStorage.setItem(THEME_KEY, theme); } catch (e) {}
    syncTheme();
    var button = document.getElementById('theme');
    if (button && !reduce.matches) {
      button.classList.remove('swap');
      void button.offsetWidth;
      button.classList.add('swap');
    }
  }

  function initTheme() {
    var button = document.getElementById('theme');
    syncTheme();
    lightQuery.addEventListener?.('change', syncTheme);
    if (!button) return;
    var fadeTimer = 0;
    button.addEventListener('click', function () {
      var next = effectiveTheme() === 'dark' ? 'light' : 'dark';
      if (reduce.matches) {
        applyTheme(next);
        return;
      }
      if (!document.startViewTransition) {
        root.classList.add('theme-fade');
        applyTheme(next);
        clearTimeout(fadeTimer);
        fadeTimer = setTimeout(function () { root.classList.remove('theme-fade'); }, 640);
        return;
      }
      var rect = button.getBoundingClientRect();
      var originX = rect.left + rect.width / 2;
      var originY = rect.top + rect.height / 2;
      var canAnimatePseudo = typeof KeyframeEffect !== 'undefined'
        && 'pseudoElement' in KeyframeEffect.prototype;

      // Fallback for browsers that support View Transitions but not pseudo-element
      // Web Animations: a CSS keyframe reads the origin from custom properties.
      var clear = function () { root.classList.remove('vt-theme', 'vt-run'); };
      if (!canAnimatePseudo) {
        root.style.setProperty('--vt-x', originX + 'px');
        root.style.setProperty('--vt-y', originY + 'px');
        root.classList.add('vt-theme');
      }
      // Freeze the backdrop ticker during the snapshot and reveal so the live glass
      // layers behind the transition are not re-filtered every frame.
      root.classList.add('vt-run');

      judgeReveal();
      var transition = document.startViewTransition(function () { applyTheme(next); });

      if (canAnimatePseudo) {
        transition.ready.then(function () {
          var at = ' at ' + originX + 'px ' + originY + 'px';
          var radius = Math.ceil(Math.hypot(
            Math.max(originX, window.innerWidth - originX),
            Math.max(originY, window.innerHeight - originY)
          ));
          var timing = { duration: 900, easing: 'cubic-bezier(0.5, 0, 0.2, 1)', fill: 'both' };
          // The new theme opens as a circle centred on the tapped button.
          root.animate(
            { clipPath: ['circle(0px' + at + ')', 'circle(' + radius + 'px' + at + ')'] },
            Object.assign({ pseudoElement: '::view-transition-new(root)' }, timing)
          );
          // The old page settles back towards the same point. Transform only: animating
          // a full-screen blur here drops frames on phones.
          root.animate(
            {
              transform: ['scale(1)', 'scale(0.97)'],
              transformOrigin: [originX + 'px ' + originY + 'px', originX + 'px ' + originY + 'px'],
            },
            Object.assign({ pseudoElement: '::view-transition-old(root)' }, timing)
          );
        }).catch(function () {
          root.classList.remove('vt-run');
        });
      }

      transition.finished.then(clear, clear);
    });
  }

  /* ---- backdrop: two rows of six random four-character codes ---- */
  function buildTicker() {
    var tracks = document.querySelectorAll('.ticker .track');
    if (!tracks.length) return;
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
    startTicker(tracks);
  }

  /* ---- ticker motion: driven here rather than by a CSS animation ----
     Every glass surface re-filters whatever is behind it whenever the backdrop
     moves. Updating the backdrop ~30 times a second instead of at the display
     rate halves that work on a 60 Hz screen and quarters it on a 120 Hz one,
     while a drift this slow looks identical. It also lets the drift pause while
     the visitor types, while a drop encrypts or downloads, and mid theme change. */
  function startTicker(tracks) {
    if (reduce.matches || root.classList.contains('lite')) return;
    root.classList.add('ticker-js');
    var DURATIONS = [150000, 190000];
    var FRAME_MS = root.classList.contains('lean') ? 50 : 33;
    var elapsed = 0;
    var prev = 0;
    var last = 0;
    var half = 1;

    var measure = function () {
      half = (tracks[0].getBoundingClientRect().width || 2) / 2;
    };
    measure();
    addEventListener('resize', measure);

    var still = function () {
      return root.classList.contains('vt-run') || root.classList.contains('is-busy')
        || root.classList.contains('is-typing') || root.classList.contains('hold-backdrop');
    };

    function frame(now) {
      if (reduce.matches || root.classList.contains('lite')) {
        for (var i = 0; i < tracks.length; i++) tracks[i].style.transform = '';
        return;
      }
      requestAnimationFrame(frame);
      elapsed += still() ? 0 : Math.min(now - prev, 100);
      prev = now;
      if (now - last < FRAME_MS) return;
      last = now;
      for (var t = 0; t < tracks.length; t++) {
        var progress = (elapsed / DURATIONS[t]) % 1;
        if (t % 2) progress = 1 - progress;
        tracks[t].style.transform = 'translate3d(' + (-half * progress).toFixed(2) + 'px, 0, 0)';
      }
    }
    requestAnimationFrame(frame);
  }

  /* Pause the backdrop while the visitor is entering text, so keystrokes on a
     slow phone are not competing with the glass filters for the GPU. */
  function initTypingPause() {
    var textEntry = function (el) {
      if (!el || el.tagName !== 'TEXTAREA' && el.tagName !== 'INPUT') return false;
      return el.tagName === 'TEXTAREA' || !/^(checkbox|radio|button|submit|reset|range|file|color)$/.test(el.type);
    };
    document.addEventListener('focusin', function (event) {
      if (textEntry(event.target)) root.classList.add('is-typing');
    });
    document.addEventListener('focusout', function () {
      requestAnimationFrame(function () {
        if (!textEntry(document.activeElement)) root.classList.remove('is-typing');
      });
    });
  }

  /* The theme reveal is the heaviest animation on the site. If it stutters
     twice in one session, the device is better off with the lean surfaces:
     the glass stays, its costliest layers go. */
  function judgeReveal() {
    var times = [];
    var started = 0;
    function tick(now) {
      if (!started) started = now;
      times.push(now);
      if (now - started < 850) requestAnimationFrame(tick);
      else finish();
    }
    function finish() {
      if (times.length < 8) return;
      var gaps = times.slice(1).map(function (t, i) { return t - times[i]; })
        .sort(function (a, b) { return a - b; });
      var strikes = 0;
      try { strikes = Number(sessionStorage.getItem('4dots:lite-strikes')) || 0; } catch (e) {}
      strikes = gaps[gaps.length >> 1] > 25 ? strikes + 1 : 0;
      try { sessionStorage.setItem('4dots:lite-strikes', String(strikes)); } catch (e) {}
      if (strikes >= 2) root.classList.add('lean');
    }
    requestAnimationFrame(tick);
  }

  /* ---- FAQ / collapsible rows: animate height and opacity with the Web Animations API ---- */
  function initAccordions() {
    var rows = document.querySelectorAll('details.how, details.faq details, .faq details');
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
    document.addEventListener('click', function (event) {
      if (reduce.matches || !event.target.closest) return;
      var control = event.target.closest('button, summary, a, .btn, [role="button"], input[type="checkbox"]');
      if (control) navigator.vibrate(10);
    }, true);
  }

  /* ---- pointer sheen on every glass surface ---- */
  function initSheen() {
    if (!matchMedia('(hover: hover)').matches || reduce.matches || root.classList.contains('lite')
        || root.classList.contains('lean')) return;
    var pointer = null;
    var frame = 0;

    function track() {
      frame = 0;
      var x = pointer ? pointer.clientX : -9999;
      var y = pointer ? pointer.clientY : -9999;
      var glasses = document.querySelectorAll('.glass');
      for (var i = 0; i < glasses.length; i++) {
        var el = glasses[i];
        var rect = el.getBoundingClientRect();
        var near = Boolean(pointer) && x > rect.left - 60 && x < rect.right + 60 && y > rect.top - 60 && y < rect.bottom + 60;
        if (!near && el.style.getPropertyValue('--sheen') !== '1') continue;
        if (near) {
          // Screen pixels to the element's own: the page is zoomed to fit the window.
          var scale = rect.width / el.offsetWidth || 1;
          el.style.setProperty('--mx', (x - rect.left) / scale + 'px');
          el.style.setProperty('--my', (y - rect.top) / scale + 'px');
        }
        el.style.setProperty('--sheen', near ? '1' : '0');
      }
    }

    window.addEventListener('pointermove', function (event) {
      if (event.pointerType && event.pointerType !== 'mouse') return;
      pointer = event;
      if (frame) return;
      frame = requestAnimationFrame(track);
    }, { passive: true });

    function clear() {
      pointer = null;
      if (frame) return;
      frame = requestAnimationFrame(track);
    }
    document.documentElement.addEventListener('pointerleave', clear);
    window.addEventListener('blur', clear);
  }

  /* One quiet measurement once the entrance has settled. A device that cannot
     hold about 40 fps while the page simply sits there gets the lean surfaces.
     Only hardware signals (<=2 GB, <=2 cores, Data Saver) may take a machine
     all the way to the solid lite surfaces: a single busy second on a capable
     desktop or phone must never do that. */
  function probeFrames() {
    if (root.classList.contains('lite') || root.classList.contains('lean')) return;
    var strong = typeof navigator.hardwareConcurrency === 'number'
      && navigator.hardwareConcurrency >= 8;
    var times = [];
    var started = 0;
    function tick(now) {
      if (!started) started = now;
      times.push(now);
      if (now - started < 1000) requestAnimationFrame(tick);
      else finish();
    }
    function finish() {
      if (times.length < 12) return;
      var gaps = times.slice(1).map(function (t, i) { return t - times[i]; })
        .sort(function (a, b) { return a - b; });
      var median = gaps[gaps.length >> 1];
      if (median > (strong ? 60 : 28)) root.classList.add('lean');
    }
    setTimeout(function () {
      if (document.hidden) return;
      requestAnimationFrame(tick);
    }, 2400);
  }

  function ready() {
    buildTicker();
    initTheme();
    initAccordions();
    initSheen();
    initTicks();
    initTypingPause();
    probeFrames();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', ready, { once: true });
  } else {
    ready();
  }
})();
