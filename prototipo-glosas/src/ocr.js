// OCR stage: scanned records arrive as PNG images (no text layer).
// Uses Tesseract (WASM build) with the Spanish model; runs on CPU, no GPU needed.
import { createWorker } from 'tesseract.js';

let worker;

export async function initOcr() {
  worker = await createWorker('spa');
  return worker;
}

export async function ocrImage(buffer) {
  const { data } = await worker.recognize(buffer);
  return { text: data.text, confidence: data.confidence };
}

export async function closeOcr() {
  if (worker) await worker.terminate();
}
