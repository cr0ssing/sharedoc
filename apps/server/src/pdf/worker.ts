/**
 * Conversion worker: one per PDF, terminated when the conversion ends or times out (MuPDF's WASM
 * heap goes with it). Pages are produced one at a time on request (`next`), so the main thread's
 * image encoding sets the pace and at most a page or two of raw pixels are in flight.
 *
 *   main → worker: { type: "next" }                       (after `workerData` started the job)
 *   worker → main: { type: "open", pageCount, title } | { type: "page", page } | { type: "error", code, message }
 */
import { parentPort, workerData } from "node:worker_threads";
import * as mupdf from "mupdf";
import { extractPage, openPdf, type PdfOptions } from "./extract.ts";

export interface WorkerInput {
  bytes: Uint8Array;
  options: PdfOptions;
}

const port = parentPort;
if (!port) throw new Error("pdf worker started outside a worker thread");
const { bytes, options } = workerData as WorkerInput;
// MuPDF reports every oddity of a broken file; uploads are untrusted, so that is not log material
mupdf.setLog(() => {});

const opened = openPdf(bytes, options);
if (!opened.ok) {
  port.postMessage({ type: "error", code: opened.code, message: opened.message });
} else {
  port.postMessage({ type: "open", pageCount: opened.pageCount, title: opened.title });
  let index = 0;
  port.on("message", (msg: { type: string }) => {
    if (msg.type !== "next" || index >= opened.pageCount) return;
    try {
      const page = extractPage(opened.doc, index++, options);
      port.postMessage({ type: "page", page }, [page.pixels.buffer as ArrayBuffer]);
    } catch (err) {
      port.postMessage({
        type: "error",
        code: "pdf-invalid",
        message: `Page ${index} of the PDF could not be read`,
        detail: String((err as Error)?.message ?? err).slice(0, 200),
      });
    }
  });
}
