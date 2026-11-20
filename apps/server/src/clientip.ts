/**
 * Client address behind a reverse proxy (ingress-nginx, Traefik, Caddy, ...), used as the key of the
 * per-address limits (password attempts, WebSocket connections).
 *
 * `X-Forwarded-For` is only read when the direct peer is a trusted proxy (TRUSTED_PROXIES), and only its
 * rightmost entry is used: the address that proxy itself saw (or resolved, e.g. ingress-nginx with
 * use-forwarded-headers). Entries further left come from the client or from hops we cannot vouch for,
 * so they are never used, not even when they look like proxies: behind a load balancer that rewrites
 * the source to a node IP, walking past it would hand the key to the client.
 */
import type { IncomingMessage } from "node:http";
import { BlockList, isIP } from "node:net";

const SHORTHANDS: Record<string, string[]> = {
  loopback: ["127.0.0.0/8", "::1/128"],
  // RFC 1918 + IPv6 unique local addresses: where ingress controller pods and Docker bridges live.
  private: ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "fc00::/7"],
};

export interface TrustedProxies {
  /** The configured entries, for logging. */
  readonly entries: string[];
  has(address: string): boolean;
}

/** Parses a comma-separated list of IPs, CIDRs and the shorthands `loopback` and `private`. */
export function parseTrustedProxies(raw: string | undefined): TrustedProxies | null {
  const entries = (raw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (entries.length === 0) return null;
  const list = new BlockList();
  for (const entry of entries) {
    for (const item of SHORTHANDS[entry.toLowerCase()] ?? [entry]) {
      const [addr = "", prefix, extra] = item.split("/");
      const family = isIP(addr);
      const max = family === 6 ? 128 : 32;
      const bits = prefix === undefined ? max : Number(prefix);
      if (
        family === 0 ||
        extra !== undefined ||
        (prefix !== undefined && !/^\d{1,3}$/.test(prefix)) ||
        bits > max
      ) {
        throw new Error(`TRUSTED_PROXIES: "${entry}" is not an IP address, CIDR, "loopback" or "private"`);
      }
      list.addSubnet(addr, bits, family === 6 ? "ipv6" : "ipv4");
    }
  }
  return {
    entries,
    has: (address) => {
      const family = isIP(address);
      return family !== 0 && list.check(address, family === 6 ? "ipv6" : "ipv4");
    },
  };
}

/** A bare IP address (IPv4-mapped IPv6 unwrapped), or null. */
function normalize(raw: string | undefined): string | null {
  if (!raw) return null;
  let s = raw.trim();
  if (s.startsWith("[") && s.includes("]"))
    s = s.slice(1, s.indexOf("]")); // [v6]:port
  else if (/^[\d.]+:\d+$/.test(s)) s = s.slice(0, s.indexOf(":")); // v4:port
  if (/^::ffff:[\d.]+$/i.test(s)) s = s.slice(7);
  return isIP(s) ? s : null;
}

export function clientAddress(
  remoteAddress: string | undefined,
  header: (name: string) => string | undefined,
  trusted: TrustedProxies | null,
): string {
  const peer = normalize(remoteAddress);
  if (!peer) return "unknown";
  if (!trusted?.has(peer)) return peer;
  const hops = (header("x-forwarded-for") ?? "").split(",").filter((s) => s.trim() !== "");
  return normalize(hops.at(-1)) ?? peer;
}

/** clientAddress for a raw Node request (WebSocket upgrades). */
export function requestClientAddress(req: IncomingMessage, trusted: TrustedProxies | null): string {
  return clientAddress(
    req.socket.remoteAddress,
    (name) => {
      const v = req.headers[name];
      return Array.isArray(v) ? v.join(", ") : v;
    },
    trusted,
  );
}
