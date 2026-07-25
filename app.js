const $ = (selector) => document.querySelector(selector);
const MAX_FILES = 100, MAX_FILE_SIZE = 50 * 1024 * 1024;
const state = { files: [], resize: false, processing: false, rerun: false };
const fileInput = $('#fileInput'), dropZone = $('#dropZone'), fileList = $('#fileList');
const formatExt = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };

function bytes(n) { return n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`; }
function safeName(name) { return name.replace(/\.[^/.]+$/, '').replace(/[^a-z0-9 _.-]/gi, '_') || 'image'; }
function supported(file) { return file.type.startsWith('image/') || /\.(heic|heif)$/i.test(file.name); }

async function addFiles(files) {
  const available = Math.max(0, MAX_FILES - state.files.length);
  const valid = [...files].filter(supported).filter(file => file.size <= MAX_FILE_SIZE).slice(0, available);
  if (!valid.length) {
    if (files.length) alert(`Choose image files under ${MAX_FILE_SIZE / 1024 / 1024} MB (up to ${MAX_FILES} at once).`);
    return;
  }
  const additions = valid.map(file => ({ id: crypto.randomUUID(), file, name: safeName(file.name), preview: URL.createObjectURL(file), output: null, outputName: null, error: '' }));
  state.files.push(...additions);
  render();
  await processAll();
}
function render() {
  const has = state.files.length > 0;
  $('#queue').classList.toggle('empty', !has); $('#count').textContent = state.files.length;
  $('#clearAll').hidden = !has;
  $('#queueSubtext').textContent = has ? 'Output updates when settings change' : 'Add images to get started';
  fileList.innerHTML = state.files.map(item => {
    const result = item.output ? `<span class="saving">${percentSaved(item)} smaller</span><div class="file-meta">${bytes(item.file.size)} → ${bytes(item.output.size)}</div>` : `<div class="file-meta">${item.error || 'Optimizing…'}</div>`;
    return `<article class="file-item" data-id="${item.id}"><img class="thumb" src="${item.preview}" alt="" /><div class="file-info"><div class="name-line"><span class="file-name" title="${escapeHtml(item.name)}">${escapeHtml(item.name)}</span><button class="edit-name" aria-label="Rename ${escapeHtml(item.name)}">✎</button></div>${result}</div><div class="file-side"><button class="remove" aria-label="Remove image">×</button></div></article>`;
  }).join('');
  updateResults();
}
function percentSaved(item) { return item.output ? Math.max(0, Math.round((1 - item.output.size / item.file.size) * 100)) + '%' : '0%'; }
function escapeHtml(text) { const d = document.createElement('div'); d.textContent = text; return d.innerHTML; }
function targetMime(file) { const chosen = $('#outputFormat').value; return chosen === 'original' ? (['image/jpeg','image/png','image/webp'].includes(file.type) ? file.type : 'image/png') : chosen; }

async function processItem(item) {
  item.output = null; item.error = '';
  try {
    const bitmap = await createImageBitmap(item.file, { imageOrientation: 'from-image' });
    let w = bitmap.width, h = bitmap.height;
    if (state.resize) { const mw = +$('#maxWidth').value || w, mh = +$('#maxHeight').value || h; const scale = Math.min(1, mw / w, mh / h); w = Math.max(1, Math.round(w * scale)); h = Math.max(1, Math.round(h * scale)); }
    const canvas = document.createElement('canvas'); canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext('2d', { alpha: true }); ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bitmap, 0, 0, w, h); bitmap.close();
    const mime = targetMime(item.file), quality = +$('#quality').value / 100;
    const blob = await new Promise(resolve => canvas.toBlob(resolve, mime, quality));
    if (!blob) throw new Error('This format cannot be processed in this browser.');
    item.output = blob; item.outputName = `${item.name}.${formatExt[mime] || 'png'}`;
  } catch (error) { item.error = error.message || 'Could not optimize this image.'; }
}
async function processAll() {
  if (!state.files.length) return;
  // Settings can change while a large batch is encoding. Run one clean pass afterwards.
  if (state.processing) { state.rerun = true; return; }
  state.processing = true;
  do {
    state.rerun = false;
    render();
    for (const item of state.files) await processItem(item);
  } while (state.rerun);
  state.processing = false;
  render();
}
function updateResults() {
  const done = state.files.filter(x => x.output);
  const actions = $('#resultActions'); actions.hidden = !done.length || done.length !== state.files.length;
  if (done.length === state.files.length && done.length) {
    const before = state.files.reduce((n,x) => n+x.file.size, 0), after = done.reduce((n,x) => n+x.output.size, 0), saved = Math.max(0, Math.round((1-after/before)*100));
    $('#resultText').textContent = `${done.length} image${done.length > 1 ? 's' : ''} ready · ${saved}% smaller`;
  }
}
function download(blob, name) { const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; document.body.append(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 500); }

$('#browseButton').onclick = () => fileInput.click(); dropZone.onclick = e => { if (!e.target.closest('button')) fileInput.click(); };
dropZone.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInput.click(); } };
fileInput.onchange = e => { addFiles(e.target.files); e.target.value = ''; };
['dragenter','dragover'].forEach(type => dropZone.addEventListener(type, e => { e.preventDefault(); dropZone.classList.add('dragover'); }));
['dragleave','drop'].forEach(type => dropZone.addEventListener(type, e => { e.preventDefault(); dropZone.classList.remove('dragover'); }));
dropZone.addEventListener('drop', e => addFiles(e.dataTransfer.files));
document.addEventListener('paste', e => { if (e.target.matches('input, textarea')) return; const images = [...e.clipboardData.files].filter(supported); if (images.length) { e.preventDefault(); addFiles(images); } });

fileList.onclick = e => { const row = e.target.closest('.file-item'); if (!row) return; const item = state.files.find(x => x.id === row.dataset.id); if (e.target.closest('.remove')) { URL.revokeObjectURL(item.preview); state.files = state.files.filter(x => x !== item); render(); }
  if (e.target.closest('.edit-name')) { const span = row.querySelector('.file-name'); const input = document.createElement('input'); input.className = 'rename-input'; input.value = item.name; span.replaceWith(input); input.focus(); input.select(); const save = () => { item.name = safeName(input.value); if (item.output) item.outputName = `${item.name}.${formatExt[targetMime(item.file)] || 'png'}`; render(); }; input.onkeydown = ev => { if (ev.key === 'Enter') save(); if (ev.key === 'Escape') render(); }; input.onblur = save; }
};
$('#clearAll').onclick = () => { state.files.forEach(x => URL.revokeObjectURL(x.preview)); state.files=[]; render(); };
$('#quality').oninput = e => $('#qualityValue').textContent = `${e.target.value}%`;
$('#quality').onchange = processAll;
$('#outputFormat').onchange = processAll;
$('#resizeToggle').onclick = e => { state.resize = !state.resize; e.currentTarget.setAttribute('aria-checked', state.resize); $('#dimensions').classList.toggle('is-disabled', !state.resize); processAll(); };
$('#maxWidth').onchange = $('#maxHeight').onchange = processAll;
$('#downloadAll').onclick = () => state.files.filter(x=>x.output).forEach((x,i) => setTimeout(()=>download(x.output,x.outputName),i*180));
$('#downloadZip').onclick = async () => { const button = $('#downloadZip'); button.disabled = true; button.textContent = 'Creating zip…'; try { if (!window.JSZip) throw new Error('Zip library unavailable'); const zip = new JSZip(); state.files.filter(x=>x.output).forEach(x=>zip.file(x.outputName,x.output)); download(await zip.generateAsync({type:'blob',compression:'DEFLATE'}),'optimized-images.zip'); } finally { button.disabled = false; button.innerHTML = 'Download .zip <span>↓</span>'; } };
$('#urlButton').onclick = () => $('#urlDialog').showModal(); $('#helpButton').onclick = () => $('#helpDialog').showModal();
$('#fetchUrl').onclick = async () => { const url = $('#urlInput').value.trim(), error = $('#urlError'); error.textContent = ''; if (!url) return error.textContent = 'Enter an image URL.'; let parsed; try { parsed = new URL(url); } catch { error.textContent = 'Enter a valid image URL.'; return; } if (!['https:', 'http:'].includes(parsed.protocol)) { error.textContent = 'Use an http or https image URL.'; return; } const btn = $('#fetchUrl'); btn.textContent='Loading…'; btn.disabled=true; try { const response = await fetch(url, { credentials: 'omit', referrerPolicy: 'no-referrer' }); if (!response.ok) throw Error(); const contentLength = Number(response.headers.get('content-length')); if (contentLength > MAX_FILE_SIZE) throw new Error('Image is too large.'); const blob = await response.blob(); if (blob.size > MAX_FILE_SIZE) throw new Error('Image is too large.'); if (!supported(new File([blob], 'remote-image', {type:blob.type}))) throw Error(); const pathName = new URL(url).pathname.split('/').pop() || 'remote-image'; await addFiles([new File([blob], pathName, {type:blob.type})]); $('#urlDialog').close(); $('#urlInput').value=''; } catch (fetchError) { error.textContent = fetchError.message === 'Image is too large.' ? fetchError.message : 'Could not access that image. The site may block cross-origin downloads.'; } finally { btn.textContent='Add image'; btn.disabled=false; } };
$('#themeToggle').onclick = () => document.body.classList.toggle('dark');
