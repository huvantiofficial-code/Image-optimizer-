/**
 * app.js — UI controller.
 *
 * All heavy lifting happens in worker.js; this file owns state, DOM and preview.
 */

import { drawWatermark, FORMATS, targetSize } from './engine.js';

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];

const MAX_FILES = 200;
const MAX_FILE_SIZE = 100 * 1024 * 1024;
const IMAGE_EXT = /\.(avif|bmp|gif|heic|heif|ico|jpe?g|jxl|png|svg|tiff?|webp)$/i;

/* ------------------------------------------------------------------ *
 * State
 * ------------------------------------------------------------------ */

const state = {
  files: [],
  logoFile: null,
  settings: {
    format: 'smart',
    quality: 80,
    effort: 'balanced',
    maxBytes: 0,
    resize: { mode: 'none', width: 0, height: 0, percent: 50 },
    watermark: {
      enabled: false,
      type: 'text',
      text: '© Your brand',
      font: 'sans',
      color: '#ffffff',
      bold: false,
      shadow: true,
      outline: false,
      outlineColor: '#000000',
      tile: false,
      position: 'bottom-right',
      size: 5,
      opacity: 85,
      rotation: 0,
      margin: 3,
    },
  },
};

/* ------------------------------------------------------------------ *
 * Worker pool — parallel encoding across CPU cores.
 * ------------------------------------------------------------------ */

class WorkerPool {
  constructor(size) {
    this.size = Math.max(1, size);
    this.workers = [];
    this.idle = [];
    this.queue = [];
    this.jobs = new Map();
    this.seq = 0;
  }

  spawn() {
    const worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
    worker.onmessage = (event) => this.handle(worker, event.data);
    worker.onerror = () => {
      // A hard worker failure rejects whatever it was running.
      const jobId = worker.__jobId;
      if (jobId && this.jobs.has(jobId)) {
        const job = this.jobs.get(jobId);
        this.jobs.delete(jobId);
        job.reject(new Error('The image processor crashed on this file.'));
      }
      this.release(worker);
    };
    this.workers.push(worker);
    return worker;
  }

  take() {
    if (this.idle.length) return this.idle.pop();
    if (this.workers.length < this.size) return this.spawn();
    return null;
  }

  release(worker) {
    worker.__jobId = null;
    const next = this.queue.shift();
    if (next) this.dispatch(worker, next);
    else this.idle.push(worker);
  }

  handle(worker, data) {
    const job = this.jobs.get(data.id);
    if (!job) return;
    if (data.type === 'progress') {
      job.onProgress?.(data.stage);
      return;
    }
    this.jobs.delete(data.id);
    if (data.type === 'done') job.resolve(data.result);
    else if (data.type === 'error') job.reject(new Error(data.message));
    else job.resolve(data);

    // Side-channel messages (e.g. the logo sync) can resolve while the worker
    // is still mid-encode, so only a real job may hand the worker back.
    if (job.occupies) this.release(worker);
  }

  dispatch(worker, job) {
    worker.__jobId = job.id;
    this.jobs.set(job.id, job);
    worker.postMessage({ id: job.id, type: job.type, payload: job.payload });
  }

  run(type, payload, onProgress) {
    return new Promise((resolve, reject) => {
      const job = { id: ++this.seq, type, payload, resolve, reject, onProgress, occupies: true };
      const worker = this.take();
      if (worker) this.dispatch(worker, job);
      else this.queue.push(job);
    });
  }

  /** Send a message to every live worker (used to sync the logo bitmap). */
  async broadcast(type, payload) {
    // Make sure the pool is fully spawned so every worker gets it.
    while (this.workers.length < this.size) this.idle.push(this.spawn());
    await Promise.all(this.workers.map((worker) => new Promise((resolve) => {
      const id = ++this.seq;
      this.jobs.set(id, { id, resolve, reject: resolve, occupies: false });
      worker.postMessage({ id, type, payload });
    })));
  }
}

const cores = navigator.hardwareConcurrency || 4;
const pool = new WorkerPool(Math.max(1, Math.min(6, cores - 1)));

/* ------------------------------------------------------------------ *
 * Helpers
 * ------------------------------------------------------------------ */

function formatBytes(n) {
  if (!Number.isFinite(n)) return '—';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 2 : 1)} MB`;
}

function baseName(name) {
  return name.replace(/\.[^/.]+$/, '').replace(/[^\w \-.()]/g, '_').trim() || 'image';
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

function isImage(file) {
  return file.type.startsWith('image/') || IMAGE_EXT.test(file.name);
}

function debounce(fn, ms) {
  let timer;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  };
}

function toast(message) {
  let el = $('#toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'toast';
    el.setAttribute('role', 'status');
    Object.assign(el.style, {
      position: 'fixed', left: '50%', bottom: '96px', transform: 'translateX(-50%)',
      background: '#243d2b', color: '#fff', padding: '11px 18px', borderRadius: '10px',
      fontSize: '13.5px', fontWeight: '600', zIndex: '90', maxWidth: 'calc(100% - 32px)',
      textAlign: 'center', boxShadow: '0 8px 28px rgba(36,61,43,.3)', transition: 'opacity .2s',
    });
    document.body.append(el);
  }
  el.textContent = message;
  el.style.opacity = '1';
  clearTimeout(el.__timer);
  el.__timer = setTimeout(() => { el.style.opacity = '0'; }, 3200);
}

/* ------------------------------------------------------------------ *
 * File intake
 * ------------------------------------------------------------------ */

async function addFiles(fileList) {
  const incoming = [...fileList].filter(isImage);
  if (!incoming.length) {
    if (fileList.length) toast('Those files are not images.');
    return;
  }

  const room = MAX_FILES - state.files.length;
  if (room <= 0) {
    toast(`You can queue up to ${MAX_FILES} images at once.`);
    return;
  }

  const tooBig = incoming.filter((f) => f.size > MAX_FILE_SIZE).length;
  const accepted = incoming.filter((f) => f.size <= MAX_FILE_SIZE).slice(0, room);
  if (tooBig) toast(`${tooBig} file${tooBig > 1 ? 's are' : ' is'} over ${MAX_FILE_SIZE / 1024 / 1024} MB.`);
  if (!accepted.length) return;

  const additions = accepted.map((file) => ({
    id: crypto.randomUUID(),
    file,
    name: baseName(file.name),
    preview: URL.createObjectURL(file),
    status: 'queued',
    output: null,
    outputName: '',
    outputMime: '',
    width: 0,
    height: 0,
    error: '',
  }));

  state.files.push(...additions);
  render();
  updatePreview();
  processAll(additions);
}

/* ------------------------------------------------------------------ *
 * Processing
 * ------------------------------------------------------------------ */

let runToken = 0;

async function processAll(subset) {
  const targets = subset || state.files;
  if (!targets.length) return;

  const token = ++runToken;
  targets.forEach((item) => {
    item.status = 'working';
    item.error = '';
  });
  render();

  const settings = structuredClone(state.settings);

  await Promise.all(targets.map(async (item) => {
    try {
      const result = await pool.run('process', {
        blob: item.file,
        settings,
        sourceMime: item.file.type,
        sourceSize: item.file.size,
      });

      if (token !== runToken || !state.files.includes(item)) return;

      item.output = new Blob([result.bytes], { type: result.mime });
      item.outputMime = result.mime;
      item.outputName = `${item.name}.${FORMATS[result.mime]?.ext || 'bin'}`;
      item.width = result.width;
      item.height = result.height;
      item.quality = result.quality;
      item.missedTarget = result.missedTarget;
      item.status = 'done';
    } catch (error) {
      if (token !== runToken || !state.files.includes(item)) return;
      item.status = 'error';
      item.error = error.message || 'Could not process this image.';
    }
    if (token === runToken) render();
  }));

  if (token === runToken) render();
}

const reprocess = debounce(() => processAll(), 220);

/* ------------------------------------------------------------------ *
 * Rendering
 * ------------------------------------------------------------------ */

function render() {
  const has = state.files.length > 0;
  $('#queuePanel').classList.toggle('is-empty', !has);
  $('#count').textContent = state.files.length;
  $('#clearAll').hidden = !has;

  const done = state.files.filter((f) => f.status === 'done');
  const working = state.files.filter((f) => f.status === 'working' || f.status === 'queued');
  $('#queueSubtext').textContent = working.length
    ? `Optimizing ${working.length} of ${state.files.length}…`
    : has ? 'Results update automatically when you change a setting' : 'Nothing queued yet';

  $('#fileList').innerHTML = state.files.map(renderItem).join('');
  renderResultBar(done);
}

function renderItem(item) {
  const saved = item.output ? Math.round((1 - item.output.size / item.file.size) * 100) : 0;

  let body;
  if (item.status === 'error') {
    body = `<p class="file-error">${escapeHtml(item.error)}</p>`;
  } else if (item.status === 'done') {
    body = `
      <div class="file-meta">
        <span>${formatBytes(item.file.size)}</span>
        <span class="arrow">→</span>
        <span class="new-size">${formatBytes(item.output.size)}</span>
        <span class="tag">${FORMATS[item.outputMime]?.label || ''}</span>
        <span>${item.width}×${item.height}</span>
        ${item.missedTarget ? '<span class="tag warn">over target</span>' : ''}
      </div>`;
  } else {
    body = `
      <div class="file-meta"><span>${formatBytes(item.file.size)}</span><span>· optimizing…</span></div>
      <div class="progress-track"><div class="progress-fill"></div></div>`;
  }

  const badge = item.status === 'done'
    ? `<span class="saving-badge ${saved <= 0 ? 'is-negative' : ''}">${saved > 0 ? '−' : '+'}${Math.abs(saved)}%</span>`
    : '';

  return `
    <article class="file-item" data-id="${item.id}">
      <img class="file-thumb" src="${item.preview}" alt="" loading="lazy" decoding="async" />
      <div class="file-main">
        <div class="file-name-row">
          <span class="file-name" title="${escapeHtml(item.name)}">${escapeHtml(item.name)}</span>
          <button class="icon-button js-rename" type="button" aria-label="Rename ${escapeHtml(item.name)}">
            <svg viewBox="0 0 24 24"><path d="M4 20h4L19 9l-4-4L4 16z" /></svg>
          </button>
        </div>
        ${body}
      </div>
      <div class="file-side">
        ${badge}
        ${item.status === 'done' ? `<button class="icon-button js-download" type="button" aria-label="Download ${escapeHtml(item.outputName)}">
          <svg viewBox="0 0 24 24"><path d="M12 4v11m0 0l-4-4m4 4l4-4M5 19h14" /></svg>
        </button>` : ''}
        <button class="icon-button js-remove" type="button" aria-label="Remove ${escapeHtml(item.name)}">
          <svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18" /></svg>
        </button>
      </div>
    </article>`;
}

function renderResultBar(done) {
  const bar = $('#resultBar');
  if (!done.length) {
    bar.hidden = true;
    return;
  }
  bar.hidden = false;

  const before = done.reduce((n, x) => n + x.file.size, 0);
  const after = done.reduce((n, x) => n + x.output.size, 0);
  const saved = before ? Math.round((1 - after / before) * 100) : 0;
  const pending = state.files.length - done.length;

  $('#resultSaved').textContent = `${saved > 0 ? saved : 0}%`;
  $('#resultText').textContent = `${done.length} image${done.length > 1 ? 's' : ''} ready`;
  $('#resultSub').textContent =
    `${formatBytes(before)} → ${formatBytes(after)} · saved ${formatBytes(Math.max(0, before - after))}${pending ? ` · ${pending} still working` : ''}`;
}

/* ------------------------------------------------------------------ *
 * Live watermark preview
 * ------------------------------------------------------------------ */

let previewBitmap = null;
let previewSourceId = null;
let logoBitmap = null;

async function updatePreview() {
  const canvas = $('#previewCanvas');
  const empty = $('#previewEmpty');
  const first = state.files[0];

  if (!first) {
    previewBitmap?.close?.();
    previewBitmap = null;
    previewSourceId = null;
    canvas.classList.add('is-hidden');
    empty.hidden = false;
    return;
  }

  if (previewSourceId !== first.id) {
    previewBitmap?.close?.();
    previewBitmap = null;
    try {
      // A small bitmap is plenty for a preview and keeps redraws instant.
      const full = await createImageBitmap(first.file, { imageOrientation: 'from-image' });
      const scale = Math.min(1, 720 / Math.max(full.width, full.height));
      previewBitmap = scale < 1
        ? await createImageBitmap(full, { resizeWidth: Math.round(full.width * scale), resizeHeight: Math.round(full.height * scale), resizeQuality: 'high' })
        : full;
      if (previewBitmap !== full) full.close();
      previewSourceId = first.id;
    } catch {
      canvas.classList.add('is-hidden');
      empty.hidden = false;
      empty.textContent = 'This image cannot be previewed in your browser.';
      return;
    }
  }

  drawPreview();
}

function drawPreview() {
  const canvas = $('#previewCanvas');
  const empty = $('#previewEmpty');
  if (!previewBitmap) return;

  canvas.classList.remove('is-hidden');
  empty.hidden = true;

  const { width, height } = targetSize(previewBitmap.width, previewBitmap.height, state.settings.resize);
  const scale = Math.min(1, 720 / Math.max(width, height));
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));

  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(previewBitmap, 0, 0, canvas.width, canvas.height);

  drawWatermark(ctx, canvas.width, canvas.height, state.settings.watermark, logoBitmap);
}

/* ------------------------------------------------------------------ *
 * Download
 * ------------------------------------------------------------------ */

function saveBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  setTimeout(() => { URL.revokeObjectURL(url); link.remove(); }, 1000);
}

/** Make sure every download in a batch has a distinct filename. */
function uniqueNames(items) {
  const seen = new Map();
  return items.map((item) => {
    const base = item.outputName;
    const count = seen.get(base) || 0;
    seen.set(base, count + 1);
    if (!count) return { item, name: base };
    const dot = base.lastIndexOf('.');
    return { item, name: `${base.slice(0, dot)}-${count + 1}${base.slice(dot)}` };
  });
}

/* ------------------------------------------------------------------ *
 * Settings bindings
 * ------------------------------------------------------------------ */

function bindRadioGroup(container, attr, onPick) {
  container.addEventListener('click', (event) => {
    const button = event.target.closest(`[data-${attr}]`);
    if (!button) return;
    [...container.querySelectorAll(`[data-${attr}]`)].forEach((el) => {
      const active = el === button;
      el.classList.toggle('is-active', active);
      if (el.hasAttribute('role')) el.setAttribute('aria-checked', String(active));
    });
    onPick(button.dataset[attr], button);
  });
}

/* ---- format ---- */
bindRadioGroup($('#formatGrid'), 'format', (value) => {
  state.settings.format = value;
  // PNG is lossless, so the quality slider does nothing for it.
  const lossless = value === 'image/png';
  $('#qualityField').style.opacity = lossless ? '.45' : '';
  $('#qualityField').style.pointerEvents = lossless ? 'none' : '';
  reprocess();
});

/* ---- quality ---- */
const quality = $('#quality');
quality.addEventListener('input', () => {
  state.settings.quality = +quality.value;
  $('#qualityValue').textContent = quality.value;
  $$('.pill[data-quality]').forEach((p) => p.classList.toggle('is-active', +p.dataset.quality === +quality.value));
});
quality.addEventListener('change', reprocess);

$$('.pill[data-quality]').forEach((pill) => pill.addEventListener('click', () => {
  quality.value = pill.dataset.quality;
  quality.dispatchEvent(new Event('input'));
  reprocess();
}));

/* ---- effort ---- */
$('#effort').addEventListener('change', (event) => {
  state.settings.effort = event.target.value;
  reprocess();
});

/* ---- resize ---- */
function syncResizeUi() {
  const { mode, width, height, percent } = state.settings.resize;
  $('#resizeBody').hidden = mode === 'none';
  $('#dimensionRow').hidden = mode === 'percent';
  $('#percentRow').hidden = mode !== 'percent';
  $('#resizePresets').hidden = mode === 'percent';

  const summary = $('#resizeSummary');
  if (mode === 'none') summary.textContent = 'Original size';
  else if (mode === 'percent') summary.textContent = `${percent}% of original`;
  else if (mode === 'fit') summary.textContent = `Fit ${width || 'auto'} × ${height || 'auto'}`;
  else summary.textContent = `Exactly ${width || 'auto'} × ${height || 'auto'}`;

  drawPreview();
}

bindRadioGroup($('#resizeModes'), 'resize', (value) => {
  state.settings.resize.mode = value;
  if (value === 'fit' && !state.settings.resize.width && !state.settings.resize.height) {
    state.settings.resize.width = 1920;
    state.settings.resize.height = 1920;
    $('#resizeWidth').value = 1920;
    $('#resizeHeight').value = 1920;
  }
  syncResizeUi();
  reprocess();
});

['resizeWidth', 'resizeHeight'].forEach((id) => {
  const input = $(`#${id}`);
  input.addEventListener('input', () => {
    const key = id === 'resizeWidth' ? 'width' : 'height';
    state.settings.resize[key] = Math.max(0, Math.min(20000, +input.value || 0));
    syncResizeUi();
  });
  input.addEventListener('change', reprocess);
});

$('#resizePercent').addEventListener('input', (event) => {
  state.settings.resize.percent = +event.target.value;
  $('#percentValue').textContent = `${event.target.value}%`;
  syncResizeUi();
});
$('#resizePercent').addEventListener('change', reprocess);

$$('#resizePresets .pill').forEach((pill) => pill.addEventListener('click', () => {
  const size = +pill.dataset.preset;
  state.settings.resize.width = size;
  state.settings.resize.height = size;
  $('#resizeWidth').value = size;
  $('#resizeHeight').value = size;
  $$('#resizePresets .pill').forEach((p) => p.classList.toggle('is-active', p === pill));
  syncResizeUi();
  reprocess();
}));

/* ---- max file size ---- */
function syncMaxSize() {
  const value = +$('#maxSize').value || 0;
  const unit = +$('#maxSizeUnit').value;
  state.settings.maxBytes = value > 0 ? value * unit : 0;
  $('#maxSizeState').textContent = value > 0 ? `≤ ${formatBytes(state.settings.maxBytes)}` : 'Off';
  $$('.pill[data-maxsize]').forEach((p) => {
    p.classList.toggle('is-active', state.settings.maxBytes === +p.dataset.maxsize * 1024);
  });
}

$('#maxSize').addEventListener('input', syncMaxSize);
$('#maxSize').addEventListener('change', reprocess);
$('#maxSizeUnit').addEventListener('change', () => { syncMaxSize(); reprocess(); });

$$('.pill[data-maxsize]').forEach((pill) => pill.addEventListener('click', () => {
  $('#maxSize').value = pill.dataset.maxsize;
  $('#maxSizeUnit').value = '1024';
  syncMaxSize();
  reprocess();
}));

$('#clearMaxSize').addEventListener('click', () => {
  $('#maxSize').value = '';
  syncMaxSize();
  reprocess();
});

/* ---- watermark ---- */
const wm = state.settings.watermark;

$('#watermarkToggle').addEventListener('click', (event) => {
  wm.enabled = !wm.enabled;
  event.currentTarget.setAttribute('aria-checked', String(wm.enabled));
  $('#watermarkBody').classList.toggle('is-locked', !wm.enabled);
  drawPreview();
  reprocess();
});

bindRadioGroup($('#watermarkTypes'), 'wm', (value) => {
  wm.type = value;
  $('#wmText').hidden = value !== 'text';
  $('#wmImage').hidden = value !== 'image';
  // Logo and text want very different default sizes.
  $('#wmSize').value = value === 'image' ? 18 : 5;
  wm.size = +$('#wmSize').value;
  $('#wmSizeValue').textContent = `${wm.size}%`;
  drawPreview();
  reprocess();
});

bindRadioGroup($('#wmPosition'), 'pos', (value) => {
  wm.position = value;
  drawPreview();
  reprocess();
});

$('#wmTextInput').addEventListener('input', (event) => {
  wm.text = event.target.value;
  drawPreview();
});
$('#wmTextInput').addEventListener('change', reprocess);

$('#wmFont').addEventListener('change', (event) => {
  wm.font = event.target.value;
  drawPreview();
  reprocess();
});

$('#wmColor').addEventListener('input', (event) => {
  wm.color = event.target.value;
  $$('#wmSwatches button').forEach((b) => b.classList.toggle('is-active', b.dataset.colour === wm.color));
  drawPreview();
});
$('#wmColor').addEventListener('change', reprocess);

$('#wmSwatches').addEventListener('click', (event) => {
  const button = event.target.closest('button[data-colour]');
  if (!button) return;
  wm.color = button.dataset.colour;
  $('#wmColor').value = wm.color;
  $$('#wmSwatches button').forEach((b) => b.classList.toggle('is-active', b === button));
  drawPreview();
  reprocess();
});

[['wmBold', 'bold'], ['wmShadow', 'shadow'], ['wmOutline', 'outline'], ['wmTile', 'tile']].forEach(([id, key]) => {
  $(`#${id}`).addEventListener('click', (event) => {
    wm[key] = !wm[key];
    event.currentTarget.setAttribute('aria-pressed', String(wm[key]));
    drawPreview();
    reprocess();
  });
});

[['wmSize', 'size', '%'], ['wmOpacity', 'opacity', '%'], ['wmRotation', 'rotation', '°'], ['wmMargin', 'margin', '%']].forEach(([id, key, unit]) => {
  const input = $(`#${id}`);
  input.addEventListener('input', () => {
    wm[key] = +input.value;
    $(`#${id}Value`).textContent = `${input.value}${unit}`;
    drawPreview();
  });
  input.addEventListener('change', reprocess);
});

/* ---- logo upload ---- */
async function setLogo(file) {
  state.logoFile = file;
  logoBitmap?.close?.();
  logoBitmap = null;

  if (file) {
    try {
      logoBitmap = await createImageBitmap(file);
    } catch {
      toast('That logo could not be read.');
      state.logoFile = null;
    }
  }

  $('#logoName').textContent = state.logoFile ? state.logoFile.name : 'Choose a PNG, WebP, JPG or SVG';
  $('#logoClear').hidden = !state.logoFile;

  await pool.broadcast('logo', { blob: state.logoFile });
  drawPreview();
  reprocess();
}

$('#logoDrop').addEventListener('click', () => $('#logoInput').click());
$('#logoDrop').addEventListener('keydown', (event) => {
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    $('#logoInput').click();
  }
});
$('#logoInput').addEventListener('change', (event) => {
  const file = event.target.files[0];
  event.target.value = '';
  if (!file) return;
  if (file.size > MAX_FILE_SIZE) return toast('That logo file is too large.');
  setLogo(file);
});
$('#logoClear').addEventListener('click', () => setLogo(null));

['dragenter', 'dragover'].forEach((type) => $('#logoDrop').addEventListener(type, (event) => {
  event.preventDefault();
  event.stopPropagation();
  $('#logoDrop').classList.add('is-dragover');
}));
['dragleave', 'drop'].forEach((type) => $('#logoDrop').addEventListener(type, (event) => {
  event.preventDefault();
  event.stopPropagation();
  $('#logoDrop').classList.remove('is-dragover');
}));
$('#logoDrop').addEventListener('drop', (event) => {
  const file = [...event.dataTransfer.files].find(isImage);
  if (file) setLogo(file);
});

/* ------------------------------------------------------------------ *
 * File intake events
 * ------------------------------------------------------------------ */

const dropZone = $('#dropZone');
const fileInput = $('#fileInput');

$('#browseButton').addEventListener('click', (event) => {
  event.stopPropagation();
  fileInput.click();
});
dropZone.addEventListener('click', (event) => {
  if (!event.target.closest('button')) fileInput.click();
});
dropZone.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    fileInput.click();
  }
});
fileInput.addEventListener('change', (event) => {
  addFiles(event.target.files);
  event.target.value = '';
});

['dragenter', 'dragover'].forEach((type) => dropZone.addEventListener(type, (event) => {
  event.preventDefault();
  dropZone.classList.add('is-dragover');
}));
['dragleave', 'drop'].forEach((type) => dropZone.addEventListener(type, (event) => {
  event.preventDefault();
  dropZone.classList.remove('is-dragover');
}));
dropZone.addEventListener('drop', (event) => {
  event.preventDefault();
  if (event.dataTransfer.files.length) addFiles(event.dataTransfer.files);
});

// Dropping anywhere on the page shouldn't make the browser navigate away.
window.addEventListener('dragover', (event) => event.preventDefault());
window.addEventListener('drop', (event) => event.preventDefault());

document.addEventListener('paste', (event) => {
  if (event.target.closest('input, textarea, select')) return;
  const images = [...(event.clipboardData?.files || [])].filter(isImage);
  if (images.length) {
    event.preventDefault();
    addFiles(images);
  }
});

/* ------------------------------------------------------------------ *
 * Queue interactions
 * ------------------------------------------------------------------ */

$('#fileList').addEventListener('click', (event) => {
  const row = event.target.closest('.file-item');
  if (!row) return;
  const item = state.files.find((f) => f.id === row.dataset.id);
  if (!item) return;

  if (event.target.closest('.js-remove')) {
    URL.revokeObjectURL(item.preview);
    state.files = state.files.filter((f) => f !== item);
    if (previewSourceId === item.id) {
      previewSourceId = null;
      updatePreview();
    }
    render();
    return;
  }

  if (event.target.closest('.js-download') && item.output) {
    saveBlob(item.output, item.outputName);
    return;
  }

  if (event.target.closest('.js-rename')) {
    const label = row.querySelector('.file-name');
    const input = document.createElement('input');
    input.className = 'rename-input';
    input.value = item.name;
    input.setAttribute('aria-label', 'File name');
    label.replaceWith(input);
    input.focus();
    input.select();

    let settled = false;
    const commit = () => {
      if (settled) return;
      settled = true;
      item.name = baseName(input.value);
      if (item.output) item.outputName = `${item.name}.${FORMATS[item.outputMime]?.ext || 'bin'}`;
      render();
    };
    input.addEventListener('keydown', (keyEvent) => {
      if (keyEvent.key === 'Enter') { keyEvent.preventDefault(); commit(); }
      if (keyEvent.key === 'Escape') { settled = true; render(); }
    });
    input.addEventListener('blur', commit);
  }
});

$('#clearAll').addEventListener('click', () => {
  state.files.forEach((f) => URL.revokeObjectURL(f.preview));
  state.files = [];
  runToken++;
  previewSourceId = null;
  render();
  updatePreview();
});

/* ------------------------------------------------------------------ *
 * Downloads
 * ------------------------------------------------------------------ */

$('#downloadAll').addEventListener('click', () => {
  const ready = uniqueNames(state.files.filter((f) => f.output));
  if (!ready.length) return;
  // Stagger slightly: browsers throttle simultaneous downloads.
  ready.forEach(({ item, name }, index) => setTimeout(() => saveBlob(item.output, name), index * 220));
});

$('#downloadZip').addEventListener('click', async () => {
  const button = $('#downloadZip');
  const ready = uniqueNames(state.files.filter((f) => f.output));
  if (!ready.length) return;

  const original = button.textContent;
  button.disabled = true;
  button.textContent = 'Zipping…';
  try {
    if (!window.JSZip) throw new Error('The zip library could not be loaded.');
    const zip = new JSZip();
    ready.forEach(({ item, name }) => zip.file(name, item.output));
    // Images are already compressed; STORE is much faster than DEFLATE here.
    const blob = await zip.generateAsync({ type: 'blob', compression: 'STORE' });
    saveBlob(blob, 'optimized-images.zip');
  } catch (error) {
    toast(error.message || 'Could not create the zip file.');
  } finally {
    button.disabled = false;
    button.textContent = original;
  }
});

/* ------------------------------------------------------------------ *
 * Dialogs
 * ------------------------------------------------------------------ */

$('#helpButton').addEventListener('click', () => $('#helpDialog').showModal());
$('#urlButton').addEventListener('click', (event) => {
  event.stopPropagation();
  $('#urlError').textContent = '';
  $('#urlDialog').showModal();
});

$('#urlInput').addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault();
    $('#fetchUrl').click();
  }
});

$('#fetchUrl').addEventListener('click', async () => {
  const input = $('#urlInput');
  const error = $('#urlError');
  const button = $('#fetchUrl');
  const raw = input.value.trim();
  error.textContent = '';

  if (!raw) { error.textContent = 'Paste an image URL first.'; return; }

  let url;
  try {
    url = new URL(raw);
  } catch {
    error.textContent = 'That does not look like a valid URL.';
    return;
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    error.textContent = 'Only http and https links are supported.';
    return;
  }

  button.disabled = true;
  button.textContent = 'Loading…';
  try {
    const response = await fetch(url, { credentials: 'omit', referrerPolicy: 'no-referrer' });
    if (!response.ok) throw new Error(`The server replied ${response.status}.`);

    const blob = await response.blob();
    if (blob.size > MAX_FILE_SIZE) throw new Error('That image is too large.');

    const name = decodeURIComponent(url.pathname.split('/').pop() || '') || 'remote-image';
    const file = new File([blob], name, { type: blob.type || 'image/jpeg' });
    if (!isImage(file)) throw new Error('That link is not an image.');

    await addFiles([file]);
    input.value = '';
    $('#urlDialog').close();
  } catch (fetchError) {
    error.textContent = /Failed to fetch|NetworkError/i.test(fetchError.message)
      ? 'Could not load that image — the site may block cross-origin downloads.'
      : fetchError.message;
  } finally {
    button.disabled = false;
    button.textContent = 'Add image';
  }
});

/* ------------------------------------------------------------------ *
 * Init
 * ------------------------------------------------------------------ */

syncResizeUi();
syncMaxSize();
$$('#wmSwatches button').forEach((b) => b.classList.toggle('is-active', b.dataset.colour === wm.color));
render();

window.addEventListener('beforeunload', (event) => {
  if (state.files.some((f) => f.status === 'working')) {
    event.preventDefault();
    event.returnValue = '';
  }
});
