/**
 * SPIKE (phase 0 of docs/concept-snapshot-previews.md): `?debug=capture` on the viewer URL. While the
 * composer is open on a region or a sketch, the document frame is asked for a picture of that area;
 * the picture is shown with the app's own ink on top, as a thread card would show it, with the
 * figures of the capture. Nothing is stored or sent anywhere.
 */
import type { Anchor } from "@sharedoc/shared";
import { AppInk } from "@/viewer/anchor-tile";
import type { Shot } from "./use-capture-debug";

export function CaptureDiagnostics({ shot, anchor }: { shot: Shot | null; anchor: Anchor | null }) {
  if (!anchor || (anchor.type !== "region" && anchor.type !== "drawing")) return null;
  const d = shot?.data;
  const scale = d?.scale ?? 1;
  const w = d?.width ? d.width / scale : 0;
  const h = d?.height ? d.height / scale : 0;
  const fit = w > 0 ? Math.min(1, 360 / w) : 1;
  const rep = d?.report;
  return (
    <div
      className="absolute top-2 left-2 z-40 max-w-[380px] rounded-md bg-black/85 p-2 font-mono text-[10px] leading-tight text-white shadow-lg"
      data-testid="capture-diagnostics"
    >
      <div className="mb-1 font-semibold">capture (spike)</div>
      {!shot && <div>capturing…</div>}
      {shot && !shot.url && (
        <div data-testid="capture-refused">
          no picture: {d?.refused ?? d?.error ?? "?"}
          {rep?.unsupported ? ` (${rep.unsupported})` : ""}
        </div>
      )}
      {shot?.url && d?.base && (
        <div className="relative overflow-hidden bg-white" style={{ width: w * fit, height: h * fit }}>
          <div
            className="absolute top-0 left-0 origin-top-left"
            style={{ width: w, height: h, transform: `scale(${fit})` }}
          >
            <img
              alt=""
              src={shot.url}
              className="block"
              style={{ width: w, height: h }}
              data-testid="capture-picture"
            />
            <AppInk
              anchor={anchor}
              base={{ x: d.base.x / scale, y: d.base.y / scale, w: d.base.w / scale, h: d.base.h / scale }}
              viewport={{ w, h }}
            />
          </div>
        </div>
      )}
      {shot && d && (
        <div className="mt-1">
          {shot.ms} ms (bridge {d.timing?.total ?? "?"}: walk {d.timing?.walk ?? "?"}, draw{" "}
          {d.timing?.raster ?? "?"}×{d.timing?.draws ?? "?"}, encode {d.timing?.encode ?? "?"}) ·{" "}
          {d.bytes ? Math.round(d.bytes.byteLength / 1024) : 0} KB · {d.width}×{d.height} ·{" "}
          {d.timing?.scaling}
          <br />
          {rep ? `${rep.visited} visited, ${rep.emitted} boxes, longest slice ${rep.maxSlice} ms` : ""}
          {rep?.fontsFellBack.length ? ` · font fallback: ${rep.fontsFellBack.join(", ")}` : ""}
          {rep?.missing.length ? ` · not reproduced: ${rep.missing.map((m) => m.kind).join(", ")}` : ""}
          {rep && Object.keys(rep.flags).length ? ` · ${JSON.stringify(rep.flags)}` : ""}
        </div>
      )}
    </div>
  );
}
