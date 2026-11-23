/**
 * SPIKE (phase 0 of docs/concept-snapshot-previews.md): the corpus page, `/spike/capture`.
 *
 * Runs every fixture of the corpus in a sandboxed frame, shows what the capture produced next to the
 * gate's figures, and can upload the result as a document so it can be read from another machine
 * (the point of the spike is a real iPad). `?auto=1` starts at once, `?only=a,b` picks fixtures,
 * `?n=5` sets the captures per fixture, `?draws=1` draws the picture a fixed number of times instead
 * of until it is stable.
 */
import { api, errorMessage } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { CORPUS } from "./corpus";
import { FRAME_H, FRAME_W, runFixture, type FixtureResult, type RunOptions } from "./run";

declare global {
  interface Window {
    /** Set by the Playwright harness: a screenshot (PNG data URL) of an area of the page. */
    __spikeShot?: RunOptions["shot"];
    /** Read by the Playwright harness. */
    __spike?: { done: boolean; results: FixtureResult[]; env: Record<string, unknown> };
  }
}

const MAX_KB = 300;
const MAX_MS = 800;

function environment() {
  return {
    userAgent: navigator.userAgent,
    dpr: window.devicePixelRatio,
    viewport: `${window.innerWidth}×${window.innerHeight}`,
    touch: navigator.maxTouchPoints,
    at: new Date().toISOString(),
  };
}

function esc(s: string) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function summary(results: FixtureResult[]) {
  const stored = results.filter((r) => r.outcome === "stored");
  const expectedStore = results.filter((r) => r.expect === "store");
  const withProbes = stored.filter((r) => r.probes.some((p) => p.state !== "outside"));
  const warm = stored.map((r) => r.warmP95).filter((v): v is number => v !== null);
  const first = stored.map((r) => r.first).filter((v): v is number => v !== null);
  return {
    fixtures: results.length,
    outcomeOk: results.filter((r) => r.outcomeOk && (r.outcome !== "stored" || (r.nonBlank && r.markShows)))
      .length,
    yield: `${stored.length}/${expectedStore.length}`,
    aligned: `${withProbes.filter((r) => (r.probeMax ?? 0) <= 3).length}/${withProbes.length}`,
    firstMax: first.length ? Math.max(...first) : null,
    warmP95Max: warm.length ? Math.max(...warm) : null,
    bytesMax: Math.max(0, ...stored.map((r) => r.bytes ?? 0)),
    maxSlice: Math.max(0, ...results.map((r) => r.report?.maxSlice ?? 0)),
    maxDraw: Math.max(0, ...results.flatMap((r) => r.runs.map((x) => x.timing?.draw ?? 0))),
  };
}

function flagsOf(r: FixtureResult): string {
  const parts: string[] = [];
  const rep = r.report;
  if (!rep) return "";
  if (rep.unsupported) parts.push(rep.unsupported);
  if (rep.fontsFellBack.length)
    parts.push(
      `font fallback${rep.fontFallbackUnderMark ? " under the mark" : ""}: ${rep.fontsFellBack.join(", ")}`,
    );
  if (rep.fontsEmbedded.length) parts.push(`fonts embedded: ${rep.fontsEmbedded.join(", ")}`);
  if (rep.missing.length)
    parts.push(
      `not reproduced: ${rep.missing.map((m) => m.kind + (m.underMark ? " (under the mark)" : "")).join(", ")} = ${Math.round(rep.share * 100)} % of the crop`,
    );
  const other = Object.entries(rep.flags).filter(([k]) => !rep.missing.some((m) => m.kind === k));
  if (other.length) parts.push(other.map(([k, n]) => `${k}×${n}`).join(", "));
  if (rep.lastError) parts.push(`error: ${rep.lastError}`);
  return parts.join("; ");
}

/** The picture with the mark (red) and the base element (blue, dashed) outlined where the bridge says they are. */
function pictureHtml(r: FixtureResult, src: string | null, label: string) {
  if (!src || !r.width || !r.height || !r.scale) return "";
  const box = (rect: { x: number; y: number; w: number; h: number } | null, k: number, style: string) =>
    rect
      ? `<div style="position:absolute;left:${((rect.x * k) / r.width!) * 100}%;top:${((rect.y * k) / r.height!) * 100}%;width:${((rect.w * k) / r.width!) * 100}%;height:${((rect.h * k) / r.height!) * 100}%;${style}"></div>`
      : "";
  return (
    `<figure style="margin:0"><figcaption style="font-size:12px;color:#64748b;margin-bottom:4px">${esc(label)}</figcaption>` +
    `<div style="position:relative;display:inline-block;width:${r.width / r.scale}px;max-width:100%;overflow:hidden;border:1px solid #cbd5e1">` +
    `<img alt="" src="${src}" style="display:block;width:100%">` +
    box(r.base, 1, "outline:1px dashed #2563eb") +
    box(r.mark, r.scale, "outline:2px solid #e03131") +
    `</div></figure>`
  );
}

function variantsHtml(r: FixtureResult) {
  return r.modes
    .map((m) => pictureHtml(r, m.image, `Variant: scaled by ${m.scaling} (the capture: ${r.scaling ?? "?"})`))
    .join("");
}

/** The worst text / box offset of the capture with another way of scaling. */
function modesCell(r: FixtureResult) {
  const n = (v: number | null) => (v === null ? "–" : Number.isFinite(v) ? String(v) : "missing");
  return r.modes.length
    ? r.modes
        .map((m) => `${m.scaling}: ${m.ok ? `text ${n(m.textMax)}, box ${n(m.boxMax)}` : "no picture"}`)
        .join("<br>")
    : "–";
}

function rowHtml(r: FixtureResult) {
  const ok = (v: boolean | null) => (v === null ? "–" : v ? "✓" : "✗");
  const probe = r.probes.length
    ? r.probes.map((p) => `${p.kind} ${p.state}${p.err !== null ? ` ${p.err}` : ""}`).join("<br>")
    : "–";
  return (
    `<tr><td><b>${esc(r.name)}</b><br><small>${esc(r.klass)}</small></td><td>${r.expect}</td>` +
    `<td>${r.outcome}${r.reason ? `<br><small>${esc(r.reason)}</small>` : ""}</td><td>${ok(r.outcomeOk)}</td>` +
    `<td>${ok(r.outcome === "stored" ? r.nonBlank && r.markShows : null)}</td><td>${probe}</td>` +
    `<td>${r.first ?? "–"}</td><td>${r.warmP95 ?? "–"}</td><td>${r.report?.maxSlice ?? "–"}</td>` +
    `<td>${Math.max(0, ...r.runs.map((x) => x.timing?.draw ?? 0)) || "–"}</td>` +
    `<td>${r.outcome === "stored" && r.bytes ? Math.round(r.bytes / 1024) : "–"}</td>` +
    `<td>${r.diff ?? "–"}${r.diffMark !== null ? ` / ${r.diffMark}` : ""}</td><td><small>${modesCell(r)}</small></td><td><small>${esc(flagsOf(r))}</small></td></tr>`
  );
}

const TABLE_HEAD =
  "<tr><th>Fixture</th><th>Expected</th><th>Outcome</th><th>As expected</th><th>Shows content (picture and mark)</th><th>Reference points (CSS px)</th>" +
  "<th>First ms</th><th>Warm p95 ms</th><th>Longest walk slice ms</th><th>Draw ms</th><th>KB</th><th>Diff to screenshot (all / mark)</th><th>Other ways of scaling: worst offset (CSS px)</th><th>Notes from the bridge</th></tr>";

function reportHtml(results: FixtureResult[], env: Record<string, unknown>, images: boolean) {
  const s = summary(results);
  const figures = results
    .map(
      (r) =>
        `<section style="margin:28px 0"><h2 style="font-size:17px;margin:0 0 4px">${esc(r.name)} — ${esc(r.klass)}</h2>` +
        `<p style="margin:0 0 4px;font-size:13px"><b>Must stay recognisable:</b> ${esc(r.must)}<br><b>Acceptable:</b> ${esc(r.accept)}</p>` +
        `<p style="margin:0 0 8px;font-size:13px">Expected: ${r.expect}. Outcome: ${r.outcome}${r.reason ? ` (${esc(r.reason)})` : ""}.${r.forced ? " The picture below was forced for the record; it would not be stored." : ""}</p>` +
        (images
          ? `<div style="display:flex;gap:16px;flex-wrap:wrap;align-items:flex-start">${pictureHtml(r, r.image, r.forced ? "Capture (forced, not stored)" : "Capture")}${pictureHtml(r, r.reference, "Screenshot of the page (reference)")}${variantsHtml(r)}</div>`
          : "") +
        `</section>`,
    )
    .join("");
  const json = JSON.stringify({
    env,
    summary: s,
    results: results.map((r) => ({
      ...r,
      image: null,
      reference: null,
      modes: r.modes.map((m) => ({ ...m, image: null })),
    })),
  });
  return (
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Capture spike results</title>` +
    `<style>body{font:14px/1.45 system-ui,sans-serif;margin:24px;color:#0f172a}table{border-collapse:collapse;font-size:12.5px}` +
    `th,td{border:1px solid #cbd5e1;padding:4px 7px;text-align:left;vertical-align:top}th{background:#f1f5f9}pre{white-space:pre-wrap;word-break:break-all;font-size:11px;color:#475569}</style></head><body>` +
    `<h1 style="font-size:22px">Capture spike results</h1><p>${esc(String(env.userAgent))}<br>DPR ${esc(String(env.dpr))}, viewport ${esc(String(env.viewport))}, ${esc(String(env.at))}</p>` +
    `<p><b>Outcome as expected (and not blank):</b> ${s.outcomeOk}/${s.fixtures} · <b>Stored of those expected to be stored:</b> ${s.yield} · ` +
    `<b>Reference points within 3 px:</b> ${s.aligned} · <b>Slowest first capture:</b> ${s.firstMax ?? "–"} ms · ` +
    `<b>Slowest warm p95:</b> ${s.warmP95Max ?? "–"} ms · <b>Largest file:</b> ${Math.round(s.bytesMax / 1024)} KB · ` +
    `<b>Longest walk slice:</b> ${s.maxSlice} ms · <b>Longest draw:</b> ${s.maxDraw} ms</p>` +
    `<table>${TABLE_HEAD}${results.map(rowHtml).join("")}</table>${figures}` +
    `<h2 style="font-size:17px">Raw data</h2><pre id="spike-json">${esc(json)}</pre></body></html>`
  );
}

export function CaptureSpike() {
  const stage = useRef<HTMLDivElement>(null);
  const [params] = useState(() => new URLSearchParams(location.search));
  const [results, setResults] = useState<FixtureResult[]>([]);
  const [running, setRunning] = useState<string | null>(null);
  const [upload, setUpload] = useState<{ state: "idle" | "busy" | "done" | "error"; text: string }>({
    state: "idle",
    text: "",
  });
  const [env] = useState(environment);
  const started = useRef(false);

  const run = async () => {
    const host = stage.current;
    if (!host || running) return;
    const only = params.get("only")?.split(",").filter(Boolean);
    const fixtures = only ? CORPUS.filter((f) => only.includes(f.name)) : CORPUS;
    const options: RunOptions = {
      repeats: Math.min(20, Math.max(1, Number(params.get("n")) || 5)),
      draws: Math.min(6, Math.max(0, Number(params.get("draws")) || 0)),
      modes: params.get("modes") !== "0",
      shot: window.__spikeShot,
    };
    const all: FixtureResult[] = [];
    setResults([]);
    setUpload({ state: "idle", text: "" });
    window.__spike = { done: false, results: all, env };
    for (const fixture of fixtures) {
      setRunning(`${fixture.name} (${all.length + 1}/${fixtures.length})`);
      all.push(await runFixture(fixture, host, options));
      setResults([...all]);
    }
    host.replaceChildren();
    setRunning(null);
    window.__spike = { done: true, results: all, env };
  };

  const autoStart = useEffectEvent(() => {
    if (started.current || params.get("auto") !== "1") return;
    started.current = true;
    void run();
  });
  useEffect(() => autoStart(), []);

  const send = async () => {
    setUpload({ state: "busy", text: "Uploading…" });
    try {
      let html = reportHtml(results, env, true);
      // a document may hold 4 MB: without the screenshots, then without pictures
      if (html.length > 3_600_000)
        html = reportHtml(
          results.map((r) => ({ ...r, reference: null })),
          env,
          true,
        );
      if (html.length > 3_600_000) html = reportHtml(results, env, false);
      const receipt = await api.createDoc({
        files: [{ path: "index.html", content: html }],
        title: `Capture spike results ${env.at.slice(0, 16)}`,
      });
      setUpload({ state: "done", text: receipt.url });
    } catch (err) {
      setUpload({ state: "error", text: errorMessage(err) });
    }
  };

  const s = summary(results);
  return (
    <div className="min-h-svh bg-white p-4 text-sm text-slate-900" data-testid="capture-spike">
      <div
        ref={stage}
        className="overflow-hidden border border-slate-300 bg-slate-50"
        style={{ width: FRAME_W, height: FRAME_H }}
        data-testid="spike-stage"
      />
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <Button onClick={() => void run()} disabled={!!running} data-testid="spike-run">
          {running ? `Running ${running}…` : results.length ? "Run again" : "Run the corpus"}
        </Button>
        <Button
          variant="outline"
          onClick={() => void send()}
          disabled={!!running || !results.length || upload.state === "busy"}
          data-testid="spike-upload"
        >
          Upload the results
        </Button>
        {upload.state === "done" ? (
          <span data-testid="spike-uploaded">
            Uploaded:{" "}
            <a className="underline" href={upload.text}>
              {upload.text}
            </a>
          </span>
        ) : (
          <span className={upload.state === "error" ? "text-red-700" : ""}>{upload.text}</span>
        )}
      </div>
      <p className="mt-2 text-xs text-slate-500">
        {env.userAgent} · DPR {env.dpr} · {env.viewport}
      </p>
      {results.length > 0 && (
        <>
          <p className="mt-3" data-testid="spike-summary">
            Outcome as expected: {s.outcomeOk}/{s.fixtures} · stored: {s.yield} · reference points within 3
            px: {s.aligned} · slowest first capture: {s.firstMax ?? "–"} ms · slowest warm p95:{" "}
            {s.warmP95Max ?? "–"} ms · largest file: {Math.round(s.bytesMax / 1024)} KB (limit {MAX_KB}) ·
            limit per capture: {MAX_MS} ms
          </p>
          <div
            className="mt-3 overflow-x-auto [&_table]:border-collapse [&_td]:border [&_td]:border-slate-300 [&_td]:px-1.5 [&_td]:py-1 [&_td]:align-top [&_th]:border [&_th]:border-slate-300 [&_th]:bg-slate-100 [&_th]:px-1.5 [&_th]:py-1 [&_th]:text-left"
            // the report's own markup, built from this page's fixtures and escaped figures
            dangerouslySetInnerHTML={{
              __html:
                `<table>${TABLE_HEAD}${results.map(rowHtml).join("")}</table>` +
                results
                  .map(
                    (r) =>
                      `<div data-fixture="${esc(r.name)}" style="margin:20px 0;padding:4px;background:#fff;width:fit-content"><b>${esc(r.name)}</b> — ${esc(r.must)}<div style="display:flex;gap:16px;flex-wrap:wrap;margin-top:6px">` +
                      pictureHtml(r, r.image, r.forced ? "Capture (forced, not stored)" : "Capture") +
                      pictureHtml(r, r.reference, "Screenshot (reference)") +
                      variantsHtml(r) +
                      `</div></div>`,
                  )
                  .join(""),
            }}
          />
        </>
      )}
    </div>
  );
}
