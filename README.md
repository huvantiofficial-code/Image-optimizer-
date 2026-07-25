# Image Optimizer

A responsive, browser-based image optimization tool. Drop, paste, browse, or import image URLs; convert to WebP/JPG/PNG, optionally resize, rename outputs, and download files individually or as a ZIP.

## Run

This is a dependency-free static site (JSZip is loaded from a CDN for ZIP exports). Open `index.html` in a modern browser, or serve the folder:

```bash
python3 -m http.server 8080
```

Then visit `http://localhost:8080`.

Image processing happens locally in the browser. Browser codec support determines which source image formats can be decoded.
