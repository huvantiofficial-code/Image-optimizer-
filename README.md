# Image Optimizer

A responsive browser-based image tool for optimizing, converting, resizing, and watermarking images.

## Features

- Add images by drop, paste, file picker, or direct URL
- Accepts common image files including JPG, PNG, WebP, AVIF, GIF, SVG, HEIC/HEIF, TIFF, BMP, ICO, and JXL (source decoding depends on the browser)
- Convert to WebP, JPG, PNG, or AVIF where the browser supports the selected encoder
- Resize with high-quality image smoothing and choose export quality
- Add a text watermark with color, size, opacity, and five placement options
- Upload a PNG, WebP, JPG, or SVG logo watermark
- Download individually or as a ZIP archive

## Run

This is a dependency-free static site. JSZip is loaded from a CDN only for ZIP exports.

```bash
python3 -m http.server 8080
```

Open `http://localhost:8080` in a current browser. Image decoding and encoding capabilities vary by browser and operating system.
