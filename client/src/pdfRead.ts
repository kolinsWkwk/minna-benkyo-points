// Renders the first pages of a PDF file to JPEG images so the server
// can read them with the vision model (used for mock-exam reports).
// Loaded on demand only, so pdf.js stays out of the initial bundle path.

import { GlobalWorkerOptions, getDocument } from "pdfjs-dist";
import workerCode from "pdfjs-dist/build/pdf.worker.min.mjs" with { type: "text" };

let workerReady = false;

function ensureWorker() {
  if (workerReady) return;
  const blob = new Blob([workerCode], { type: "text/javascript" });
  GlobalWorkerOptions.workerSrc = URL.createObjectURL(blob);
  workerReady = true;
}

export async function pdfFileToImages(
  file: File,
  maxPages = 3,
): Promise<{ dataBase64: string; mimeType: string }[]> {
  ensureWorker();
  const data = new Uint8Array(await file.arrayBuffer());
  const pdf = await getDocument({ data }).promise;
  const images: { dataBase64: string; mimeType: string }[] = [];
  const pages = Math.min(pdf.numPages, maxPages);
  for (let p = 1; p <= pages; p++) {
    const page = await pdf.getPage(p);
    const viewport = page.getViewport({ scale: 2 });
    const canvas = document.createElement("canvas");
    canvas.width = Math.floor(viewport.width);
    canvas.height = Math.floor(viewport.height);
    const cx = canvas.getContext("2d");
    if (!cx) continue;
    await page.render({ canvas, canvasContext: cx, viewport }).promise;
    const dataUrl = canvas.toDataURL("image/jpeg", 0.85);
    const dataBase64 = dataUrl.split(",")[1];
    if (dataBase64) images.push({ dataBase64, mimeType: "image/jpeg" });
  }
  return images;
}
