# Image Optimizer

A fast, private, browser-based tool to **compress, convert, resize and watermark** images.
Nothing is uploaded — every image is decoded, encoded and saved on your own device.

Real WebAssembly codecs (the same ones behind Google's Squoosh) do the compression,
so results are close to what you'd get from a server-side tool like TinyPNG.

## Highlights

- **Premium compression.** MozJPEG, libwebp, libavif and OxiPNG run locally via WebAssembly.
  On the bundled test corpus the default settings cut total weight by **~80%**.
- **Smart mode.** Tries several encoders per image and keeps whichever produces the
  smallest file, while respecting transparency and keeping flat art lossless.
- **Maximum file size.** Give it a budget (say 100 KB) and it binary-searches quality,
  then downscales if it must, until every file fits.
- **Never blocks the UI.** Encoding runs in a pool of Web Workers sized to your CPU.
- **Rebuilt watermarking.** Text or logo, nine positions, size, opacity, rotation,
  margin, bold/shadow/outline, tiling — with a live preview.
- **Responsive.** Rebuilt layout that works from 320 px phones up to wide desktops.

## Features

### Input
- Drop, paste, browse, or fetch from a direct URL
- JPG, PNG, WebP, AVIF, GIF, SVG, HEIC/HEIF, TIFF, BMP, ICO, JXL
  (source decoding depends on your browser)
- Up to 200 images at a time, 100 MB each

### Output
| Option | What it does |
| --- | --- |
| **Smart** | Picks the smallest format per image automatically |
| **WebP** | Great all-round support and size |
| **AVIF** | Smallest files, slower to encode |
| **JPG** | MozJPEG with trellis quantisation + progressive scans |
| **PNG** | Lossless, optimised with OxiPNG |
| **Original** | Keep the source format |

- **Quality** slider (30–100) with Tiny / Web / Balanced / High presets
- **Compression effort**: Fast, Balanced, or Maximum
- **Resize**: none, fit-within, exact dimensions, or scale % — with Lanczos3 resampling
- **Maximum file size** in KB or MB

### Watermark
- **Text**: content, font, colour (picker + swatches), bold, shadow, outline
- **Logo**: PNG / WebP / JPG / SVG, drag-and-drop
- **Placement**: 3×3 position grid, size, opacity, rotation, margin, and tiled repeat
- Live preview of the first queued image

### Export
- Download individually or all at once
- Download everything as a `.zip`

## Run locally

A dependency-free static site — no build step.

```bash
python3 -m http.server 8080
```

Then open <http://localhost:8080>.

> Serve it over HTTP rather than opening `index.html` directly:
> ES modules, Web Workers and WebAssembly all require an `http(s)://` origin.

## How it works

```
File → decode (browser) → analyse → resize (Lanczos3) → watermark → encode (wasm) → Blob
                                    └── all inside a Web Worker ──┘
```

`engine.js` inspects each image before choosing a strategy. It samples colours and
local contrast to tell flat art (logos, icons, UI screenshots) from photographs,
and checks for real transparency. Flat art stays lossless so edges don't band;
photographs go to a lossy codec. Images with an alpha channel are never sent to
JPEG unless you explicitly ask for it, in which case they're matted onto white.

For large images, Smart mode probes candidate formats on a small downscaled copy
first and only fully encodes the front-runners, which keeps it close to
single-format speed.

## Project layout

```
index.html   markup
styles.css   styling (flat, responsive)
app.js       UI state, events, worker pool, live preview
engine.js    analysis, resizing, watermarking, encoding
worker.js    runs engine.js off the main thread
vendor/      jSquash wasm codecs (MozJPEG, libwebp, libavif, OxiPNG, resize)
```

## Codecs

Vendored locally rather than pulled from a CDN — faster to load (same origin),
no third-party dependency at runtime, and a stricter Content-Security-Policy.

| Package | Used for |
| --- | --- |
| [`@jsquash/jpeg`](https://github.com/jamsinclair/jSquash) | MozJPEG encoder |
| [`@jsquash/webp`](https://github.com/jamsinclair/jSquash) | libwebp encoder (SIMD + scalar) |
| [`@jsquash/avif`](https://github.com/jamsinclair/jSquash) | libavif encoder |
| [`@jsquash/oxipng`](https://github.com/jamsinclair/jSquash) | OxiPNG lossless optimiser |
| [`@jsquash/resize`](https://github.com/jamsinclair/jSquash) | Lanczos3 resampling |

Only single-threaded encoder builds are shipped. The multi-threaded variants need
cross-origin isolation (COOP/COEP), which would break loading images from other
domains via "Add from URL".

Browser encoders (`canvas.convertToBlob`) remain as an automatic fallback if a
wasm codec can't load.

## Browser support

Needs a current browser with ES modules, module Web Workers, `OffscreenCanvas`
and WebAssembly: Chrome/Edge 91+, Firefox 113+, Safari 16.4+.
Which formats you can *decode* still depends on the browser and OS.
