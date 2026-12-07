/**
 * Regenerates the PDF fixtures: `node apps/server/test/fixtures/pdf/make.mjs` from the repository
 * root (needs the Chromium that apps/web's playwright-core uses, see apps/web/scripts/e2e.ts).
 */
import { readFileSync, writeFileSync } from "node:fs";
import { chromium } from "../../../../web/node_modules/playwright-core/index.mjs";
import * as mupdf from "../../../node_modules/mupdf/dist/mupdf.js";

const here = (name) => new URL(name, import.meta.url);
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
const page = await browser.newPage();
for (const name of ["report", "report-v2", "scanned", "selection", "selection-v2"]) {
  await page.setContent(readFileSync(here(`${name}.html`), "utf8"));
  await page.pdf({
    path: here(`${name}.pdf`).pathname,
    format: "A4",
    printBackground: true,
    margin: { top: "18mm", bottom: "18mm", left: "16mm", right: "16mm" },
  });
}
await browser.close();
const doc = mupdf.Document.openDocument(readFileSync(here("scanned.pdf")), "application/pdf");
const encrypted = doc.asPDF().saveToBuffer("encrypt=aes-128,user-password=secret,owner-password=owner");
writeFileSync(here("encrypted.pdf"), encrypted.asUint8Array());
