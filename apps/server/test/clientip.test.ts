import { describe, expect, it } from "vitest";
import { clientAddress, parseTrustedProxies } from "../src/clientip.ts";
import { loadConfig } from "../src/config.ts";

const headers =
  (h: Record<string, string>) =>
  (name: string): string | undefined =>
    h[name];
const none = headers({});

describe("parseTrustedProxies", () => {
  it("is null when unset or empty", () => {
    expect(parseTrustedProxies(undefined)).toBeNull();
    expect(parseTrustedProxies(" , ")).toBeNull();
  });

  it("accepts IPs, CIDRs and shorthands", () => {
    const t = parseTrustedProxies("203.0.113.7, 198.51.100.0/24, 2001:db8::/32, loopback, PRIVATE");
    expect(t).not.toBeNull();
    for (const a of [
      "203.0.113.7",
      "198.51.100.9",
      "2001:db8::1",
      "127.0.0.1",
      "::1",
      "10.244.0.5",
      "172.31.1.1",
      "192.168.1.1",
      "fd00::1",
    ]) {
      expect(t!.has(a), a).toBe(true);
    }
    for (const a of ["203.0.113.8", "198.51.101.1", "8.8.8.8", "172.32.0.1", "2001:db9::1", "garbage"]) {
      expect(t!.has(a), a).toBe(false);
    }
  });

  it("rejects invalid entries", () => {
    for (const bad of ["nope", "10.0.0.0/33", "10.0.0.0/", "10.0.0.0/8/1", "::/129", "10.0.0.0/x", "*"]) {
      expect(() => parseTrustedProxies(bad), bad).toThrow(/TRUSTED_PROXIES/);
    }
  });

  it("is wired into loadConfig", () => {
    expect(loadConfig({}).trustedProxies).toBeNull();
    expect(loadConfig({ TRUSTED_PROXIES: "private" }).trustedProxies?.has("10.1.2.3")).toBe(true);
    expect(() => loadConfig({ TRUSTED_PROXIES: "bogus" })).toThrow(/TRUSTED_PROXIES/);
  });
});

describe("clientAddress", () => {
  const trusted = parseTrustedProxies("private");

  it("uses the socket peer without trusted proxies, ignoring headers", () => {
    const h = headers({ "x-forwarded-for": "1.1.1.1", "x-real-ip": "2.2.2.2" });
    expect(clientAddress("10.0.0.5", h, null)).toBe("10.0.0.5");
    expect(clientAddress("::ffff:10.0.0.5", none, null)).toBe("10.0.0.5");
    expect(clientAddress(undefined, none, null)).toBe("unknown");
  });

  it("ignores headers from untrusted peers", () => {
    const h = headers({ "x-forwarded-for": "1.1.1.1", "x-real-ip": "2.2.2.2" });
    expect(clientAddress("203.0.113.9", h, trusted)).toBe("203.0.113.9");
  });

  it("takes the rightmost X-Forwarded-For entry (set by ingress-nginx, Traefik, Caddy)", () => {
    // the client sends its own X-Forwarded-For; the ingress appends the address it saw
    const h = headers({ "x-forwarded-for": "1.1.1.1, 198.51.100.4" });
    expect(clientAddress("::ffff:10.244.0.12", h, trusted)).toBe("198.51.100.4");
  });

  it("never walks past the rightmost entry, even if it is in a trusted range", () => {
    // a load balancer rewrote the source to a node IP: the key is the node, not the spoofable 1.1.1.1
    const h = headers({ "x-forwarded-for": "1.1.1.1, 10.0.0.2" });
    expect(clientAddress("10.244.0.12", h, trusted)).toBe("10.0.0.2");
  });

  it("handles ports, brackets and IPv6", () => {
    const via = (xff: string) => clientAddress("10.0.0.1", headers({ "x-forwarded-for": xff }), trusted);
    expect(via("198.51.100.4:5123")).toBe("198.51.100.4");
    expect(via("[2001:db8::7]:443")).toBe("2001:db8::7");
    expect(via("::ffff:198.51.100.4")).toBe("198.51.100.4");
    expect(clientAddress("fd00::1", headers({ "x-forwarded-for": "2001:db8::7" }), trusted)).toBe(
      "2001:db8::7",
    );
  });

  it("falls back to the peer without a usable X-Forwarded-For, ignoring X-Real-IP", () => {
    expect(clientAddress("10.244.0.12", headers({ "x-forwarded-for": "1.1.1.1, junk" }), trusted)).toBe(
      "10.244.0.12",
    );
    expect(clientAddress("10.244.0.12", headers({ "x-real-ip": "198.51.100.4" }), trusted)).toBe(
      "10.244.0.12",
    );
    expect(clientAddress("10.244.0.12", none, trusted)).toBe("10.244.0.12");
  });
});
