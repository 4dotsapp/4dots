// Polls /api/status and shows whether 4dots and its storage are reachable. The
// endpoint reports only up/down and latency, so nothing here can reveal a drop.
const STATES = {
  operational: 'Operational',
  degraded: 'Degraded',
  down: 'Down',
  unknown: 'Checking…',
};
const HEADLINE = {
  operational: 'All systems operational',
  degraded: 'Some systems degraded',
  down: 'Service disruption',
  unknown: 'Checking…',
};

const overall = document.querySelector('#overall');
const services = document.querySelector('#services');
const checked = document.querySelector('#checked');
const networkMeasured = document.querySelector('#network-measured');
const networkDownload = document.querySelector('#network-download');
const networkUpload = document.querySelector('#network-upload');
const networkDownloadRating = document.querySelector('#network-download-rating');
const networkUploadRating = document.querySelector('#network-upload-rating');
const networkEstimate = document.querySelector('#network-estimate');
const storageMeasured = document.querySelector('#storage-measured');
const storageMetrics = {
  ramRead: {
    value: document.querySelector('#ram-read'),
    rating: document.querySelector('#ram-read-rating'),
  },
  ramWrite: {
    value: document.querySelector('#ram-write'),
    rating: document.querySelector('#ram-write-rating'),
  },
  ssdRead: {
    value: document.querySelector('#ssd-read'),
    rating: document.querySelector('#ssd-read-rating'),
  },
  ssdWrite: {
    value: document.querySelector('#ssd-write'),
    rating: document.querySelector('#ssd-write-rating'),
  },
};

function worst(list) {
  if (list.some((s) => s.status === 'down')) return 'down';
  if (list.some((s) => s.status === 'degraded')) return 'degraded';
  if (list.every((s) => s.status === 'operational')) return 'operational';
  return 'unknown';
}

function row({ name, status, ms }) {
  const el = document.createElement('div');
  el.className = 'svc';
  el.dataset.status = status;
  const dot = document.createElement('span');
  dot.className = 'svc-dot';
  const label = document.createElement('span');
  label.className = 'svc-name';
  label.textContent = name;
  const state = document.createElement('span');
  state.className = 'svc-state';
  state.textContent = STATES[status] || status;
  if (status === 'operational' && Number.isFinite(ms)) state.textContent += ` · ${ms} ms`;
  el.append(dot, label, state);
  return el;
}

function render(data) {
  const list = data.services || [];
  const top = worst(list);
  overall.dataset.status = top;
  overall.querySelector('.label').textContent = HEADLINE[top];
  services.replaceChildren(...list.map(row));
  const when = new Date(data.updated);
  checked.textContent = Number.isNaN(when.getTime()) ? '' : `Last checked ${when.toLocaleTimeString()}`;
}

function setMetric(node, value, unit) {
  const suffix = document.createElement('span');
  suffix.textContent = unit;
  node.replaceChildren(document.createTextNode(`${value} `), suffix);
}

function renderRating(node, rate, verySlowBelow = 50, slowBelow = 200) {
  const [label, rating] = rate < verySlowBelow
    ? ['Very slow', 'very-slow']
    : rate < slowBelow
      ? ['Slow', 'slow']
      : ['Fast', 'fast'];
  node.textContent = label;
  node.dataset.rating = rating;
}

function renderNetworkSpeed(data) {
  const download = Number(data.downloadMbps);
  const upload = Number(data.uploadMbps);
  const measuredAt = new Date(data.measuredAt);
  if (
    !Number.isFinite(download) || download <= 0 ||
    !Number.isFinite(upload) || upload <= 0 ||
    Number.isNaN(measuredAt.getTime())
  ) return;

  setMetric(networkDownload, download.toFixed(1), 'Mb/s');
  setMetric(networkUpload, upload.toFixed(1), 'Mb/s');
  renderRating(networkDownloadRating, download);
  renderRating(networkUploadRating, upload);
  const seconds = Math.ceil(800 / upload); // 100 MB at the measured upload rate
  const minutes = Math.ceil(seconds / 60);
  const estimate = seconds < 60
    ? [`≈ ${seconds}`, seconds === 1 ? 'second' : 'seconds']
    : [`≈ ${minutes}`, minutes === 1 ? 'minute' : 'minutes'];
  setMetric(networkEstimate, estimate[0], estimate[1]);
  networkMeasured.textContent = `Measured ${measuredAt.toLocaleString()}`;

  for (const [key, metric] of Object.entries(storageMetrics)) {
    const rate = Number(data[`${key}MBps`]);
    if (Number.isFinite(rate) && rate > 0) {
      setMetric(metric.value, rate.toFixed(1), 'MB/s');
      renderRating(metric.rating, rate, 6.25, 25);
    } else {
      setMetric(metric.value, '—', 'MB/s');
      metric.rating.textContent = 'Unavailable';
      metric.rating.dataset.rating = 'unavailable';
    }
  }
  const storageDate = new Date(data.storageMeasuredAt);
  storageMeasured.textContent = Number.isNaN(storageDate.getTime())
    ? 'Storage measurement unavailable'
    : `Measured ${storageDate.toLocaleString()}`;
}

async function checkNetworkSpeed() {
  try {
    const res = await fetch(`/network-speed.json?v=${Date.now()}`, { cache: 'no-store' });
    if (!res.ok) return;
    renderNetworkSpeed(await res.json());
  } catch {
    // Keep showing the last measurement if the monitor is temporarily unavailable.
  }
}

async function check() {
  try {
    const res = await fetch('/api/status', { cache: 'no-store' });
    if (!res.ok) throw new Error();
    render(await res.json());
  } catch {
    // The page came from 4dots, but its API didn't answer — report the app as down.
    render({
      updated: new Date().toISOString(),
      services: [
        { id: 'app', name: '4dots', status: 'down' },
        { id: 'storage', name: 'Encrypted storage', status: 'unknown' },
      ],
    });
  }
}

check();
setInterval(check, 30_000);
checkNetworkSpeed();
setInterval(checkNetworkSpeed, 5 * 60_000);
