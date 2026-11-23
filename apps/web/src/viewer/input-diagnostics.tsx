import type { BridgeMessage } from "@/bridge/protocol";

export type InputLogEntry = Extract<BridgeMessage, { type: "inputLog" }>["data"]["events"][number];

/**
 * The input diagnostics overlay (`?debug=input` on the viewer URL): the last input events the bridge
 * saw, newest first, so a screenshot from a device shows what its browser did. Drawn by the app,
 * over the document area; it takes no input.
 */
export function InputDiagnostics({ events }: { events: InputLogEntry[] }) {
  const rows = events.slice(-30).reverse();
  return (
    <div
      aria-hidden
      className="pointer-events-none absolute top-2 left-2 z-40 max-h-[70%] max-w-[calc(100%-16px)] overflow-hidden rounded-md bg-black/80 p-2 font-mono text-[10px] leading-tight text-white shadow-lg"
      data-testid="input-diagnostics"
    >
      <div className="mb-1 font-semibold">
        input · {navigator.userAgent.match(/(iPad|iPhone|Macintosh|Android|Linux|Windows)[^;)]*/)?.[0] ?? ""}
      </div>
      <table className="border-separate border-spacing-x-1.5">
        <thead className="text-white/60">
          <tr>
            <th className="text-left font-normal">ms</th>
            <th className="text-left font-normal">event</th>
            <th className="text-left font-normal">ptr</th>
            <th className="text-left font-normal">tt</th>
            <th className="text-left font-normal">#</th>
            <th className="text-left font-normal">canc?</th>
            <th className="text-left font-normal">cancelled</th>
            <th className="text-left font-normal">tool</th>
            <th className="text-left font-normal">scrollY</th>
            <th className="text-left font-normal">pane</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((e) => (
            <tr key={`${e.t}-${e.type}-${e.pointer}`} data-testid="input-row">
              <td>{e.t % 100_000}</td>
              <td>
                {e.type}
                {e.n > 1 ? ` ×${e.n}` : ""}
              </td>
              <td>{e.pointer}</td>
              <td>{e.touchType}</td>
              <td>{e.touches}</td>
              <td>{e.cancelable ? "y" : "n"}</td>
              <td className={e.cancelled ? "text-emerald-300" : "text-white/60"}>
                {e.cancelled ? "yes" : "no"}
              </td>
              <td>{e.tool}</td>
              <td className={e.sy0 !== e.sy1 ? "text-amber-300" : undefined}>
                {e.sy0}
                {e.sy0 !== e.sy1 ? `→${e.sy1}` : ""}
              </td>
              <td className={e.py0 !== e.py1 ? "text-amber-300" : undefined} data-testid="input-pane">
                {e.py0 === undefined ? "" : e.py0}
                {e.py0 !== undefined && e.py0 !== e.py1 ? `→${e.py1}` : ""}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
