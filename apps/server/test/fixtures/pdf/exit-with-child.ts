// Starts a conversion with the given child module, prints the child's pid, then exits normally while
// it runs: the converter's exit hook must take the child with it.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { PdfConverter } from "../../../src/pdf/convert.ts";

const c = new PdfConverter({ child: pathToFileURL(process.argv[2]!), timeoutMs: 60_000 });
void c.convert("a.pdf", readFileSync(new URL("./report.pdf", import.meta.url)), "a");
const poll = setInterval(() => {
  const [pid] = c.pids;
  if (pid === undefined) return;
  clearInterval(poll);
  console.log(`child ${pid}`);
  setTimeout(() => process.exit(0), 200);
}, 20);
