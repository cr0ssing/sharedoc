import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Plugin } from "vite";

const SW = "sw.js";

function files(dir: string, base = dir): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? files(full, base) : [path.relative(base, full)];
  });
}

/**
 * Writes dist/sw.js with a precache list of every emitted file. The version hashes their contents
 * and the worker template itself, so any change installs a fresh cache. A few lines instead of
 * vite-plugin-pwa/Workbox: one precache list and two fetch rules are all the app needs.
 */
export function serviceWorker(): Plugin {
  let outDir = "";
  return {
    name: "sharedoc:service-worker",
    apply: "build",
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir);
    },
    closeBundle() {
      const urls = files(outDir)
        .filter((file) => file !== SW && !file.endsWith(".map"))
        .map((file) => `/${file.split(path.sep).join("/")}`)
        .sort();
      const template = readFileSync(new URL(`./${SW}`, import.meta.url), "utf8");
      const hash = createHash("sha256").update(template);
      for (const url of urls) hash.update(url).update(readFileSync(path.join(outDir, url)));
      writeFileSync(
        path.join(outDir, SW),
        template
          .replace('"__PWA_VERSION__"', JSON.stringify(hash.digest("hex").slice(0, 12)))
          .replace('"__PWA_PRECACHE__"', JSON.stringify(urls)),
      );
    },
  };
}
