/**
 * worker.js — runs the compression pipeline off the main thread.
 *
 * The UI stays responsive while wasm codecs churn. One image is handled at a
 * time inside each worker so wasm linear memory does not balloon on big batches.
 */

import { process, decode } from './engine.js';

let logoBitmap = null;

async function setLogo(blob) {
  logoBitmap?.close?.();
  logoBitmap = null;
  if (blob) {
    try {
      logoBitmap = await createImageBitmap(blob);
    } catch {
      logoBitmap = null;
    }
  }
}

self.onmessage = async (event) => {
  const { id, type, payload } = event.data;

  try {
    if (type === 'logo') {
      await setLogo(payload.blob);
      self.postMessage({ id, type: 'logo:done' });
      return;
    }

    if (type === 'process') {
      const { blob, settings, sourceMime, sourceSize } = payload;

      const imageData = await decode(blob);

      const result = await process(
        { imageData, sourceMime, sourceSize, settings, logo: logoBitmap },
        (stage) => self.postMessage({ id, type: 'progress', stage }),
      );

      // Transfer the encoded bytes instead of copying them.
      self.postMessage({ id, type: 'done', result }, [result.bytes.buffer]);
      return;
    }
  } catch (error) {
    self.postMessage({
      id,
      type: 'error',
      message: error?.message || 'This image could not be processed.',
    });
  }
};
