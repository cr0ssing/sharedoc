import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { isPrivateAddress, postPinned, resolveWebhookTarget } from "../src/webhooks.ts";

describe("webhook SSRF guard", () => {
  it("classifies private, reserved, mapped and public addresses", () => {
    for (const ip of [
      "127.0.0.1",
      "10.1.2.3",
      "172.16.0.1",
      "192.168.1.1",
      "169.254.169.254",
      "100.64.0.1",
      "0.0.0.0",
      "0.1.2.3",
      "224.0.0.1",
      "255.255.255.255",
      "::",
      "::1",
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "0:0:0:0:0:ffff:a9fe:a9fe",
      "::127.0.0.1",
      "64:ff9b::7f00:1",
      "2002:7f00:1::",
      "fc00::1",
      "fe80::1",
      "ff02::1",
      "not-an-ip",
    ]) {
      expect(isPrivateAddress(ip), ip).toBe(true);
    }
    for (const ip of ["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111"])
      expect(isPrivateAddress(ip), ip).toBe(false);
  });

  it("validates every resolved address and returns the one to pin", async () => {
    const resolver = (addrs: string[]) => async () =>
      addrs.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
    await expect(
      resolveWebhookTarget("https://hook.example/x", false, resolver(["8.8.8.8", "127.0.0.1"])),
    ).rejects.toThrow(/private/);
    await expect(
      resolveWebhookTarget("https://hook.example/x", false, resolver(["::ffff:10.0.0.1"])),
    ).rejects.toThrow(/private/);
    const ok = await resolveWebhookTarget("https://hook.example/x", false, resolver(["8.8.8.8", "1.1.1.1"]));
    expect(ok).toMatchObject({ address: "8.8.8.8", family: 4 });
    await expect(resolveWebhookTarget("http://localhost:1/x", false)).rejects.toThrow(/private/);
    await expect(resolveWebhookTarget("http://[::ffff:127.0.0.1]/x", false)).rejects.toThrow(/private/);
    await expect(resolveWebhookTarget("http://user:pw@8.8.8.8/x", false)).rejects.toThrow(/credentials/);
    await expect(resolveWebhookTarget("file:///etc/passwd", false)).rejects.toThrow(/http/);
    await expect(resolveWebhookTarget("http://127.0.0.1:1/x", true)).resolves.toMatchObject({
      address: "127.0.0.1",
    });
  });

  it("connects to the pinned address, keeps the hostname for Host, does not follow redirects", async () => {
    const seen: { host?: string | undefined; url?: string | undefined }[] = [];
    const server = createServer((req, res) => {
      seen.push({ host: req.headers.host, url: req.url });
      res.writeHead(302, { location: "http://169.254.169.254/" }).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      // "rebind.invalid" would never resolve: the request only works because it is pinned.
      const target = {
        url: new URL(`http://rebind.invalid:${port}/hook`),
        address: "127.0.0.1",
        family: 4 as const,
      };
      const status = await postPinned(target, { "content-type": "application/json" }, "{}", 2000);
      expect(status).toBe(302);
      expect(seen).toEqual([{ host: `rebind.invalid:${port}`, url: "/hook" }]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
