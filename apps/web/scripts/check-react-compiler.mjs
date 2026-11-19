// Compiles every app component with babel-plugin-react-compiler and reports any function the compiler bails out on.
import { transformAsync } from "@babel/core";
import reactCompiler from "babel-plugin-react-compiler";
import fs from "node:fs";
import path from "node:path";
const root = process.argv[2] ?? decodeURIComponent(new URL("..", import.meta.url).pathname);
const files = [];
(function walk(d) {
  for (const f of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, f.name);
    if (f.isDirectory()) walk(p);
    else if (/\.tsx?$/.test(f.name) && !p.includes("components/ui")) files.push(p);
  }
})(path.join(root, "src"));
let issues = 0,
  compiled = 0,
  skipped = 0;
await Promise.all(
  files.map(async (file) => {
    const code = fs.readFileSync(file, "utf8");
    await transformAsync(code, {
      filename: file,
      babelrc: false,
      configFile: false,
      parserOpts: { plugins: ["typescript", "jsx"] },
      plugins: [
        [
          reactCompiler,
          {
            logger: {
              logEvent(fn, ev) {
                if (ev.kind === "CompileSuccess") compiled++;
                else if (ev.kind === "CompileSkip") {
                  skipped++;
                  console.log(path.relative(root, fn), "skipped", ev.fnName ?? "", ev.reason ?? "");
                } else {
                  issues++;
                  console.log(
                    path.relative(root, fn),
                    ev.kind,
                    ev.fnName ?? "",
                    JSON.stringify(ev.detail?.reason ?? ev.detail?.options?.reason ?? ev.detail ?? "").slice(
                      0,
                      300,
                    ),
                  );
                }
              },
            },
          },
        ],
      ],
    });
  }),
);
console.log(`React Compiler: ${compiled} functions compiled, ${issues} bail-outs, ${skipped} skipped`);
process.exit(issues || skipped ? 1 : 0);
