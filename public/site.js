// Give every glass surface its rounded lens in Chromium and Gecko (Firefox
// uses -moz-element; see lens.js). The module is not needed for first paint,
// and is never downloaded where it cannot run.
const root = document.documentElement;
const chromium = navigator.userAgentData?.brands?.some((brand) => brand.brand === 'Chromium')
  && CSS.supports('backdrop-filter', 'url(#x)');
const gecko = CSS.supports('background-image', '-moz-element(#x)')
  && document.getElementById('backdrop');

if (!root.classList.contains('lite') && (chromium || gecko)
    && !matchMedia('(prefers-reduced-transparency: reduce)').matches) {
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
