/**
 * PDFs made in code with MuPDF for tests that need odd pages: extreme sizes, hostile text / title /
 * links, images that inflate to far more than they weigh.
 */
import { Readable } from "node:stream";
import { createDeflate } from "node:zlib";
import * as mupdf from "mupdf";

export interface TestPage {
  /** Size in points. */
  w: number;
  h: number;
  /** Helvetica text (WinAnsi characters only), `y` = baseline from the top. */
  text?: { x: number; y: number; size?: number; s: string }[];
  links?: { x: number; y: number; w: number; h: number; uri: string }[];
  /** A Flate-compressed RGB image drawn over the whole page (see `deflatedZeros`). */
  image?: { width: number; height: number; data: Buffer };
}

const pdfString = (s: string) => `(${s.replace(/[\\()]/g, (c) => `\\${c}`)})`;

/** Zlib data that inflates to `bytes` zero bytes (black pixels), without holding them in memory. */
export async function deflatedZeros(bytes: number): Promise<Buffer> {
  const chunk = Buffer.alloc(Math.min(bytes, 8 * 1024 * 1024));
  async function* source() {
    for (let left = bytes; left > 0; left -= chunk.length)
      yield chunk.subarray(0, Math.min(left, chunk.length));
  }
  const out: Buffer[] = [];
  for await (const part of Readable.from(source()).pipe(createDeflate({ level: 9 })))
    out.push(part as Buffer);
  return Buffer.concat(out);
}

export function makePdf(pages: TestPage[], meta: { title?: string } = {}): Buffer {
  const doc = new mupdf.PDFDocument();
  const font = doc.addSimpleFont(new mupdf.Font("Helvetica"));
  pages.forEach((p, i) => {
    const resources = doc.newDictionary();
    const fonts = doc.newDictionary();
    fonts.put("F1", font);
    resources.put("Font", fonts);
    let content = "";
    if (p.image) {
      const dict = doc.newDictionary();
      dict.put("Type", doc.newName("XObject"));
      dict.put("Subtype", doc.newName("Image"));
      dict.put("Width", p.image.width);
      dict.put("Height", p.image.height);
      dict.put("BitsPerComponent", 8);
      dict.put("ColorSpace", doc.newName("DeviceRGB"));
      dict.put("Filter", doc.newName("FlateDecode"));
      const img = doc.addRawStream(p.image.data, dict);
      const xobjects = doc.newDictionary();
      xobjects.put("Im1", img);
      resources.put("XObject", xobjects);
      content += `q ${p.w} 0 0 ${p.h} 0 0 cm /Im1 Do Q\n`;
    }
    for (const t of p.text ?? [])
      content += `BT /F1 ${t.size ?? 12} Tf ${t.x} ${p.h - t.y} Td ${pdfString(t.s)} Tj ET\n`;
    doc.insertPage(-1, doc.addPage([0, 0, p.w, p.h], 0, resources, content));
    if (p.links?.length) {
      const page = doc.loadPage(i) as mupdf.PDFPage;
      for (const l of p.links) page.createLink([l.x, l.y, l.x + l.w, l.y + l.h], l.uri);
      page.update();
    }
  });
  if (meta.title !== undefined) doc.setMetaData(mupdf.Document.META_INFO_TITLE, meta.title);
  return Buffer.from(doc.saveToBuffer("").asUint8Array());
}
