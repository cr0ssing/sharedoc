const rtf = new Intl.RelativeTimeFormat("en", { numeric: "auto", style: "short" });

export function relativeTime(iso: string, now = Date.now()): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "";
  const s = Math.round((t - now) / 1000);
  const abs = Math.abs(s);
  if (abs < 45) return "just now";
  if (abs < 3600) return rtf.format(Math.round(s / 60), "minute");
  if (abs < 86400) return rtf.format(Math.round(s / 3600), "hour");
  if (abs < 86400 * 7) return rtf.format(Math.round(s / 86400), "day");
  return new Date(t).toLocaleDateString("en", {
    month: "short",
    day: "numeric",
    year: abs > 86400 * 300 ? "numeric" : undefined,
  });
}

export function absoluteTime(iso: string) {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? "" : new Date(t).toLocaleString("en", { dateStyle: "medium", timeStyle: "short" });
}

export function expiryLabel(iso: string | null): string {
  if (!iso) return "Never expires";
  const t = Date.parse(iso);
  if (t < Date.now()) return "Expired";
  return `Expires ${relativeTime(iso)}`;
}
