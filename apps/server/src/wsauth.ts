/**
 * WebSocket upgrade authorisation: the same role resolution as HTTP (roles.ts). The session cookie and
 * the access cookie only count when the browser's `Origin` is allowed (no cross-site WebSocket
 * hijacking); bearer tokens, `?access=` and the edit-token / password headers always count.
 *
 * The decision carries a `revalidate` step run right before joining the room: the resolution runs
 * again (the auth token included, so a logout or revoked token is noticed), and the hub repeats it
 * whenever the room was invalidated while it ran (realtime.ts, `authorizeUpgrade`). A password change,
 * a switch to restricted, a removed grant, a revoked token or a deletion that landed while a check was
 * running therefore cannot let a stale authorisation in.
 */
import type { IncomingMessage } from "node:http";
import { WS_CLOSE } from "@sharedoc/shared";
import { RateLimitedError, isAllowedOrigin, type AccessRequest } from "./access.ts";
import { resolveUpgradePrincipal, toAccountRef } from "./accounts.ts";
import { requestClientAddress } from "./clientip.ts";
import { getDoc } from "./docs.ts";
import { DOC_ID_RE } from "./ids.ts";
import { raceHook } from "./racehooks.ts";
import type { UpgradeDecision } from "./realtime.ts";
import { resolveDocAccess } from "./roles.ts";
import type { Services } from "./services.ts";

export function authorizer(services: Services) {
  return async (docId: string, req: IncomingMessage): Promise<UpgradeDecision> => {
    if (!DOC_ID_RE.test(docId)) return { ok: false, code: WS_CLOSE.notFound, reason: "not found" };
    const { config } = services;
    const url = new URL(req.url ?? "/", "http://localhost");
    const origin = req.headers.origin;
    const accessReq: AccessRequest = {
      header: (name) => {
        const v = req.headers[name.toLowerCase()];
        return Array.isArray(v) ? v[0] : v;
      },
      queryAccess: url.searchParams.get("access") ?? undefined,
      clientKey: requestClientAddress(req, config.trustedProxies),
      cookieAllowed: origin !== undefined && isAllowedOrigin(origin, config.publicUrl, config.allowedOrigins),
    };
    let checks = 0;

    const decide = async (): Promise<UpgradeDecision> => {
      // The token is looked up on every check: one revoked meanwhile no longer counts.
      const principal = await resolveUpgradePrincipal(services, req);
      const doc = await getDoc(services.sql, docId);
      if (!doc) return { ok: false, code: WS_CLOSE.notFound, reason: "not found" };
      await raceHook(`wsauth.afterDoc.${++checks}`);
      try {
        const access = await resolveDocAccess(services, doc, accessReq, principal);
        if (!access.role) {
          return access.denied === "restricted"
            ? { ok: false, code: WS_CLOSE.restricted, reason: "restricted" }
            : { ok: false, code: WS_CLOSE.locked, reason: "locked" };
        }
        return {
          ok: true,
          docId: doc.id,
          version: doc.currentVersion,
          identity: principal
            ? {
                userId: principal.user.id,
                account: toAccountRef(principal.user),
                session: principal.tokenKind === "session",
                tokenId: principal.tokenId,
              }
            : null,
          viaEditToken: access.editToken || access.editAccess,
          viaFolder: access.viaFolder,
        };
      } catch (err) {
        if (err instanceof RateLimitedError)
          return { ok: false, code: WS_CLOSE.locked, reason: "rate limited" };
        throw err;
      }
    };

    const first = await decide();
    return first.ok ? { ...first, revalidate: decide } : first;
  };
}
