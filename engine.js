/**
 * engine.js — the compression pipeline.
 *
 * Runs inside a module Web Worker (see worker.js) so encoding never blocks the UI.
 * Uses the vendored jSquash/Squoosh WebAssembly codecs (MozJPEG, libwebp, libavif,
 * OxiPNG, Lanczos resize) and falls back to the browser's own canvas encoders when
 * a codec is unavailable.
 */

const VENDOR = './vendor/jsquash';

/* ------------------------------------------------------------------ *
 * Lazy codec loading — a codec's wasm is only fetched when first used.
 * ------------------------------------------------------------------ */
const loaders = {};
function lazy(key, factory) {
  return () => (loaders[key] ??= factory().catch((error) => {
    loaders[key] = null; // allow a retry later
    throw error;
  }));
}

const loadJpeg = lazy('jpeg', async () => (await import(`${VENDOR}/jpeg/encode.js`)).default);
const loadWebp = lazy('webp', async () => (await import(`${VENDOR}/webp/encode.js`)).default);
const loadAvif = lazy('avif', async () => (await import(`${VENDOR}/avif/encode.js`)).default);
const loadOxipng = lazy('oxipng', async () => (await import(`${VENDOR}/oxipng/optimise.js`)).default);
const loadResize = lazy('resize', async () => (await import(`${VENDOR}/resize/index.js`)).default);

export const FORMATS = {
  'image/jpeg': { ext: 'jpg', label: 'JPG', lossy: true, alpha: false },
  'image/webp': { ext: 'webp', label: 'WebP', lossy: true, alpha: true },
  'image/avif': { ext: 'avif', label: 'AVIF', lossy: true, alpha: true },
  'image/png': { ext: 'png', label: 'PNG', lossy: false, alpha: true },
};

/* ------------------------------------------------------------------ *
 * Decoding
 * ------------------------------------------------------------------ */

/** Decode any browser-readable blob into ImageData. */
export async function decode(blob) {
  const bitmap = await createImageBitmap(blob, { imageOrientation: 'from-image' });
  try {
    return bitmapToImageData(bitmap);
  } finally {
    bitmap.close();
  }
}

function bitmapToImageData(bitmap, width = bitmap.width, height = bitmap.height) {
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d', { alpha: true, willReadFrequently: true });
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bitmap, 0, 0, width, height);
  return ctx.getImageData(0, 0, width, height);
}

/* ------------------------------------------------------------------ *
 * Analysis — drives automatic decisions.
 * ------------------------------------------------------------------ */

/**
 * Sample the image to learn what kind of content it is. Used to pick a codec
 * and to decide whether transparency must be preserved.
 */
export function analyse(imageData) {
  const { data, width, height } = imageData;
  const pixels = width * height;
  const step = Math.max(1, Math.floor(pixels / 40000));

  const unique = new Set();
  let hasAlpha = false;
  let sampled = 0;

  for (let i = 0; i < pixels; i += step) {
    const o = i * 4;
    if (data[o + 3] < 250) hasAlpha = true;
    if (unique.size <= 20000) {
      unique.add((data[o] << 16) | (data[o + 1] << 8) | data[o + 2]);
    }
    sampled++;
  }

  // Mean absolute luma delta between horizontal neighbours: high on photos and
  // detailed textures, near zero on flat vector-style art.
  let delta = 0;
  let samples = 0;
  const yStep = Math.max(1, Math.floor(height / 200));
  for (let y = 0; y < height; y += yStep) {
    for (let x = 1; x < width; x += 3) {
      const a = (y * width + x) * 4;
      const b = a - 4;
      const la = data[a] * 0.299 + data[a + 1] * 0.587 + data[a + 2] * 0.114;
      const lb = data[b] * 0.299 + data[b + 1] * 0.587 + data[b + 2] * 0.114;
      delta += Math.abs(la - lb);
      samples++;
    }
  }

  const uniqueRatio = unique.size / Math.max(1, sampled);
  return {
    hasAlpha,
    unique: unique.size,
    uniqueRatio,
    edginess: samples ? delta / samples : 0,
    // Flat art (logos, icons, UI screenshots) stays sharp and tiny as a
    // lossless palette PNG; photographs must not go down that path.
    flatArt: unique.size <= 4096 && uniqueRatio < 0.06,
  };
}

/* ------------------------------------------------------------------ *
 * Resizing
 * ------------------------------------------------------------------ */

/** Target dimensions for the requested resize mode. */
export function targetSize(width, height, resize) {
  if (!resize || resize.mode === 'none') return { width, height };

  let w = width;
  let h = height;

  if (resize.mode === 'percent') {
    const scale = Math.max(1, Math.min(100, resize.percent || 100)) / 100;
    w = width * scale;
    h = height * scale;
  } else if (resize.mode === 'fit') {
    const maxW = resize.width > 0 ? resize.width : Infinity;
    const maxH = resize.height > 0 ? resize.height : Infinity;
    if (maxW !== Infinity || maxH !== Infinity) {
      // Never upscale on "fit": it only adds bytes, never detail.
      const scale = Math.min(1, maxW / width, maxH / height);
      w = width * scale;
      h = height * scale;
    }
  } else if (resize.mode === 'exact') {
    if (resize.width > 0 && resize.height > 0) {
      w = resize.width;
      h = resize.height;
    } else if (resize.width > 0) {
      w = resize.width;
      h = height * (resize.width / width);
    } else if (resize.height > 0) {
      h = resize.height;
      w = width * (resize.height / height);
    }
  }

  return {
    width: Math.max(1, Math.round(w)),
    height: Math.max(1, Math.round(h)),
  };
}

/** High-quality Lanczos3 resample, falling back to canvas smoothing. */
export async function resample(imageData, width, height) {
  if (width === imageData.width && height === imageData.height) return imageData;
  try {
    const resize = await loadResize();
    return await resize(imageData, {
      width,
      height,
      method: 'lanczos3',
      fitMethod: 'stretch',
      premultiply: true,
      linearRGB: true,
    });
  } catch {
    const bitmap = await createImageBitmap(imageData);
    try {
      return bitmapToImageData(bitmap, width, height);
    } finally {
      bitmap.close();
    }
  }
}

/* ------------------------------------------------------------------ *
 * Watermarking
 * ------------------------------------------------------------------ */

const FONT_STACKS = {
  sans: '"Helvetica Neue", Helvetica, Arial, sans-serif',
  serif: 'Georgia, "Times New Roman", Times, serif',
  mono: '"SFMono-Regular", Consolas, "Liberation Mono", Menlo, monospace',
  rounded: '"Trebuchet MS", "Segoe UI", Verdana, sans-serif',
  condensed: '"Arial Narrow", "Helvetica Neue", Arial, sans-serif',
};

function anchorPoint(position, w, h, markW, markH, pad) {
  const [vertical, horizontal] = position.split('-');
  let x;
  let y;
  if (horizontal === 'left') x = pad;
  else if (horizontal === 'right') x = w - markW - pad;
  else x = (w - markW) / 2;
  if (vertical === 'top') y = pad;
  else if (vertical === 'bottom') y = h - markH - pad;
  else y = (h - markH) / 2;
  return [x, y];
}

/**
 * Composite a text or logo watermark. `logo` is an optional ImageBitmap.
 * Exported so the main thread can render an identical live preview.
 */
export function drawWatermark(ctx, w, h, options, logo) {
  if (!options || !options.enabled) return;

  const pad = Math.round((Math.min(w, h) * (options.margin ?? 3)) / 100);
  const opacity = (options.opacity ?? 85) / 100;
  const rotation = ((options.rotation ?? 0) * Math.PI) / 180;

  ctx.save();
  ctx.globalAlpha = opacity;

  const place = (markW, markH, render) => {
    if (options.tile) {
      // Repeat across the whole image on a diagonal grid.
      const gapX = markW + Math.max(pad * 2, markW * 0.6);
      const gapY = markH + Math.max(pad * 2, markH * 1.6);
      const diagonal = Math.ceil(Math.hypot(w, h));
      ctx.save();
      ctx.translate(w / 2, h / 2);
      ctx.rotate(rotation || -Math.PI / 9);
      for (let y = -diagonal; y < diagonal; y += gapY) {
        for (let x = -diagonal; x < diagonal; x += gapX) {
          ctx.save();
          ctx.translate(x, y);
          render(0, 0, markW, markH);
          ctx.restore();
        }
      }
      ctx.restore();
      return;
    }
    const [x, y] = anchorPoint(options.position || 'bottom-right', w, h, markW, markH, pad);
    ctx.save();
    if (rotation) {
      ctx.translate(x + markW / 2, y + markH / 2);
      ctx.rotate(rotation);
      ctx.translate(-markW / 2, -markH / 2);
      render(0, 0, markW, markH);
    } else {
      ctx.translate(x, y);
      render(0, 0, markW, markH);
    }
    ctx.restore();
  };

  if (options.type === 'text') {
    const text = (options.text || '').trim();
    if (!text) {
      ctx.restore();
      return;
    }
    const fontSize = Math.max(8, Math.round((Math.min(w, h) * (options.size ?? 5)) / 100));
    const weight = options.bold ? 700 : 500;
    ctx.font = `${weight} ${fontSize}px ${FONT_STACKS[options.font] || FONT_STACKS.sans}`;
    ctx.textBaseline = 'alphabetic';
    ctx.textAlign = 'left';

    const metrics = ctx.measureText(text);
    const ascent = metrics.actualBoundingBoxAscent || fontSize * 0.8;
    const descent = metrics.actualBoundingBoxDescent || fontSize * 0.2;
    const markW = Math.ceil(metrics.width);
    const markH = Math.ceil(ascent + descent);

    place(markW, markH, () => {
      const baseline = ascent;
      if (options.shadow) {
        ctx.shadowColor = 'rgba(0,0,0,0.55)';
        ctx.shadowBlur = Math.max(2, fontSize * 0.12);
        ctx.shadowOffsetY = Math.max(1, fontSize * 0.05);
      }
      if (options.outline) {
        ctx.lineWidth = Math.max(1, fontSize * 0.08);
        ctx.strokeStyle = options.outlineColor || '#000000';
        ctx.lineJoin = 'round';
        ctx.strokeText(text, 0, baseline);
      }
      ctx.fillStyle = options.color || '#ffffff';
      ctx.fillText(text, 0, baseline);
      ctx.shadowColor = 'transparent';
      ctx.shadowBlur = 0;
      ctx.shadowOffsetY = 0;
    });
  } else if (logo) {
    const ratio = logo.width / logo.height;
    const markW = Math.max(1, Math.min((w * (options.size ?? 18)) / 100, w - pad * 2));
    const markH = Math.max(1, markW / ratio);
    place(markW, markH, (x, y, mw, mh) => ctx.drawImage(logo, x, y, mw, mh));
  }

  ctx.restore();
}

async function composite(imageData, watermark, logo, flatten) {
  const needsWatermark = watermark?.enabled && (watermark.type === 'text' ? !!watermark.text?.trim() : !!logo);
  if (!needsWatermark && !flatten) return imageData;

  const canvas = new OffscreenCanvas(imageData.width, imageData.height);
  const ctx = canvas.getContext('2d', { alpha: !flatten, willReadFrequently: true });

  if (flatten) {
    // JPEG has no alpha channel: matte onto white instead of letting
    // transparent pixels render as black.
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, imageData.width, imageData.height);
    const source = await createImageBitmap(imageData);
    ctx.drawImage(source, 0, 0);
    source.close();
  } else {
    ctx.putImageData(imageData, 0, 0);
  }

  if (needsWatermark) drawWatermark(ctx, imageData.width, imageData.height, watermark, logo);
  return ctx.getImageData(0, 0, imageData.width, imageData.height);
}

/* ------------------------------------------------------------------ *
 * Encoding
 * ------------------------------------------------------------------ */

async function canvasEncode(imageData, mime, quality) {
  const canvas = new OffscreenCanvas(imageData.width, imageData.height);
  const ctx = canvas.getContext('2d', { alpha: mime !== 'image/jpeg' });
  ctx.putImageData(imageData, 0, 0);
  const blob = await canvas.convertToBlob({ type: mime, quality });
  if (!blob || (blob.type && blob.type !== mime)) {
    throw new Error(`${mime} is not supported by this browser.`);
  }
  return new Uint8Array(await blob.arrayBuffer());
}

/**
 * Encode ImageData to `mime` at `quality` (1-100).
 * Always returns a Uint8Array.
 */
export async function encode(imageData, mime, quality, opts = {}) {
  const q = Math.max(1, Math.min(100, Math.round(quality)));

  try {
    if (mime === 'image/jpeg') {
      const encodeJpeg = await loadJpeg();
      // Trellis quantisation + progressive scans: consistently 10-15% smaller
      // than a plain JPEG encoder at matching visual quality.
      return new Uint8Array(await encodeJpeg(imageData, {
        quality: q,
        baseline: false,
        progressive: true,
        optimize_coding: true,
        trellis_multipass: opts.effort !== 'fast',
        trellis_opt_zero: opts.effort !== 'fast',
        trellis_opt_table: opts.effort !== 'fast',
        trellis_loops: opts.effort === 'max' ? 3 : 1,
        auto_subsample: q < 90,
        chroma_subsample: 2,
        quant_table: 3,
        smoothing: 0,
      }));
    }

    if (mime === 'image/webp') {
      const encodeWebp = await loadWebp();
      return new Uint8Array(await encodeWebp(imageData, {
        quality: q,
        // Higher method = more search effort = smaller file.
        // Note: sharp YUV is deliberately off — it improves colour fidelity but
        // measurably *increases* size, which defeats "maximum compression".
        method: opts.effort === 'fast' ? 3 : opts.effort === 'max' ? 6 : 4,
        alpha_quality: 90,
        sns_strength: 50,
        filter_strength: 60,
        use_sharp_yuv: 0,
        lossless: 0,
      }));
    }

    if (mime === 'image/avif') {
      const encodeAvif = await loadAvif();
      // libavif quality runs on a different perceptual curve to JPEG: an
      // AVIF at ~q60 already matches a JPEG at ~q80.
      const avifQuality = Math.max(1, Math.min(100, Math.round(q * 0.78)));

      // AVIF encode time scales steeply with both pixel count and effort.
      // Measured on a 6 MP photo: speed 4 = 48s, 6 = 8.5s, 7 = 6.7s, 8 = 0.9s.
      // Speed 7 lands within ~4% of speed 6's size, so it is the sweet spot;
      // speed 8 falls off a cliff (+50% size). Large images step one notch
      // faster to keep the tool responsive.
      const megapixels = (imageData.width * imageData.height) / 1e6;
      let speed;
      if (opts.effort === 'fast') speed = 8;
      else if (opts.effort === 'max') speed = megapixels > 2 ? 6 : 5;
      else speed = megapixels > 8 ? 8 : 7;

      return new Uint8Array(await encodeAvif(imageData, {
        quality: avifQuality,
        qualityAlpha: -1,
        speed,
        subsample: q >= 90 ? 3 : 1,
        chromaDeltaQ: true,
        sharpness: 0,
        tune: 0,
        bitDepth: 8,
      }));
    }

    if (mime === 'image/png') {
      const optimise = await loadOxipng();
      // OxiPNG is lossless; it also finds the best palette/bit-depth on its own,
      // which is what keeps flat art sharp instead of banded.
      return new Uint8Array(await optimise(imageData, {
        level: opts.effort === 'fast' ? 2 : opts.effort === 'max' ? 5 : 3,
        interlace: false,
        optimiseAlpha: true,
      }));
    }
  } catch (error) {
    // Any wasm failure falls through to the browser's own encoder.
    if (mime === 'image/png') return canvasEncode(imageData, mime);
    return canvasEncode(imageData, mime, q / 100);
  }

  return canvasEncode(imageData, mime, q / 100);
}

const MIN_QUALITY = 12;

/**
 * Find the highest quality whose encode still fits the budget.
 * Returns null when even MIN_QUALITY is too big.
 */
async function bestQualityWithin(imageData, mime, maxQuality, maxBytes, opts, onStep) {
  let lo = MIN_QUALITY;
  let hi = maxQuality;
  let best = null;
  let bestQuality = MIN_QUALITY;

  // Check the floor first: if that doesn't fit, no quality will.
  onStep?.();
  const floor = await encode(imageData, mime, MIN_QUALITY, opts);
  if (floor.byteLength > maxBytes) return { fits: null, floor };
  best = floor;

  while (hi - lo > 1) {
    const mid = Math.round((lo + hi) / 2);
    onStep?.();
    const candidate = await encode(imageData, mime, mid, opts);
    if (candidate.byteLength <= maxBytes) {
      best = candidate;
      bestQuality = mid;
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return { fits: { bytes: best, quality: bestQuality }, floor };
}

/**
 * Encode, then shrink until the result fits `maxBytes`.
 * Lowers quality first (binary search), then downscales — resampling from the
 * original pixels each time so repeated passes never compound softness.
 */
async function encodeWithinBudget(imageData, mime, quality, maxBytes, opts, onStep) {
  const first = await encode(imageData, mime, quality, opts);
  if (first.byteLength <= maxBytes) return { bytes: first, imageData, quality };

  const lossy = !!FORMATS[mime]?.lossy;

  if (lossy) {
    const search = await bestQualityWithin(imageData, mime, quality, maxBytes, opts, onStep);
    if (search.fits) {
      return { bytes: search.fits.bytes, imageData, quality: search.fits.quality };
    }
  }

  // Still too big at the lowest useful quality: reduce pixel dimensions.
  let fallback = lossy ? null : first;
  let fallbackData = imageData;
  let scale = 1;

  for (let step = 0; step < 12; step++) {
    scale *= 0.8;
    const w = Math.max(16, Math.round(imageData.width * scale));
    const h = Math.max(16, Math.round(imageData.height * scale));
    onStep?.();

    const scaled = await resample(imageData, w, h);

    if (lossy) {
      const search = await bestQualityWithin(scaled, mime, quality, maxBytes, opts, onStep);
      if (search.fits) {
        return { bytes: search.fits.bytes, imageData: scaled, quality: search.fits.quality };
      }
      fallback = search.floor;
    } else {
      const candidate = await encode(scaled, mime, quality, opts);
      if (candidate.byteLength <= maxBytes) {
        return { bytes: candidate, imageData: scaled, quality };
      }
      fallback = candidate;
    }
    fallbackData = scaled;

    if (w <= 16 || h <= 16) break;
  }

  return {
    bytes: fallback,
    imageData: fallbackData,
    quality: lossy ? MIN_QUALITY : quality,
    missedTarget: true,
  };
}

/* ------------------------------------------------------------------ *
 * The full job
 * ------------------------------------------------------------------ */

/**
 * Choose the output format when the user asked for "Smart".
 * Returns a list of candidate mime types to try, best guess first.
 */
function smartCandidates(info, sourceMime) {
  if (info.flatArt) {
    // Lossless PNG keeps flat art crisp; WebP often beats it, so try both.
    return info.hasAlpha ? ['image/png', 'image/webp'] : ['image/png', 'image/webp', 'image/avif'];
  }
  if (info.hasAlpha) return ['image/avif', 'image/webp'];
  if (sourceMime === 'image/gif') return ['image/webp', 'image/avif'];
  return ['image/avif', 'image/webp', 'image/jpeg'];
}

/**
 * Run one image end-to-end.
 *
 * @param {object} job
 * @param {ImageData} job.imageData  decoded source pixels
 * @param {string}    job.sourceMime original mime type
 * @param {number}    job.sourceSize original byte size
 * @param {object}    job.settings   output settings
 * @param {ImageBitmap} [job.logo]   logo watermark bitmap
 */
export async function process(job, onProgress) {
  const { imageData, sourceMime, sourceSize, settings } = job;
  const { width, height } = targetSize(imageData.width, imageData.height, settings.resize);

  onProgress?.('resize');
  let pixels = await resample(imageData, width, height);
  const info = analyse(pixels);

  // Work out which formats to try.
  let candidates;
  if (settings.format === 'smart') {
    candidates = smartCandidates(info, sourceMime);
  } else if (settings.format === 'original') {
    candidates = [FORMATS[sourceMime] ? sourceMime : info.hasAlpha ? 'image/png' : 'image/jpeg'];
  } else {
    candidates = [settings.format];
  }

  const budget = settings.maxBytes > 0 ? settings.maxBytes : 0;
  const effort = settings.effort || 'balanced';

  // Composite once per alpha-handling variant rather than once per candidate.
  const composites = new Map();
  const sourceFor = async (mime) => {
    const flatten = !FORMATS[mime]?.alpha && info.hasAlpha;
    if (!composites.has(flatten)) {
      try {
        composites.set(flatten, await composite(pixels, settings.watermark, job.logo, flatten));
      } catch {
        composites.set(flatten, pixels);
      }
    }
    return composites.get(flatten);
  };

  // On large images, encoding every candidate at full size is expensive, so
  // probe them on a downscaled copy first and only encode the front-runners.
  //
  // Deliberately skipped for small images (full encodes are already cheap and
  // the probe can mis-rank them) and for flat art, where resampling invents
  // intermediate colours and makes lossless PNG look artificially bad.
  const megapixels = (pixels.width * pixels.height) / 1e6;
  if (candidates.length > 1 && megapixels >= 1.5 && !info.flatArt) {
    const scale = Math.sqrt(0.25 / megapixels); // ~0.25 MP probe
    const probeW = Math.max(1, Math.round(pixels.width * scale));
    const probeH = Math.max(1, Math.round(pixels.height * scale));
    try {
      const probe = await resample(pixels, probeW, probeH);
      const scored = [];
      for (const mime of candidates) {
        onProgress?.(mime);
        try {
          const bytes = await encode(probe, mime, settings.quality, { effort: 'fast' });
          scored.push([mime, bytes.byteLength]);
        } catch { /* codec unsupported here; drop it */ }
      }
      if (scored.length) {
        scored.sort((a, b) => a[1] - b[1]);
        // Keep the winner plus anything within 15%: rankings can shift a little
        // between the probe and the full-size encode.
        const cutoff = scored[0][1] * 1.15;
        candidates = scored.filter(([, size]) => size <= cutoff).map(([mime]) => mime).slice(0, 2);
      }
    } catch { /* probing is best-effort */ }
  }

  let winner = null;
  let lastError = null;

  for (const mime of candidates) {
    onProgress?.(mime);
    const source = await sourceFor(mime);

    try {
      const result = budget
        ? await encodeWithinBudget(source, mime, settings.quality, budget, { effort }, () => onProgress?.(mime))
        : { bytes: await encode(source, mime, settings.quality, { effort }), imageData: source, quality: settings.quality };

      if (!winner || result.bytes.byteLength < winner.bytes.byteLength) {
        winner = { ...result, mime };
      }
    } catch (error) {
      lastError = error;
    }
  }

  if (!winner) throw lastError || new Error('This image could not be encoded in the selected format.');

  return {
    bytes: winner.bytes,
    mime: winner.mime,
    width: winner.imageData.width,
    height: winner.imageData.height,
    quality: winner.quality,
    info,
    missedTarget: !!winner.missedTarget,
    sourceSize,
  };
}
