/**
 * A small fake login provider for tests and local development: OIDC (discovery, authorize, token,
 * JWKS, userinfo; RS256 ID tokens) or plain OAuth2 (authorize, token, userinfo with arbitrary claims).
 * It checks what a real provider checks (client authentication, redirect URI, single-use codes, PKCE)
 * and can be told to misbehave (bad nonce, signature, audience, issuer, expiry) to test validation.
 *
 * Tests: `startFakeIdp()` and drive `/authorize` with fetch (it redirects straight back).
 * Development: `pnpm --filter @sharedoc/server fake-idp` (see test/fake-idp.ts) shows a login form.
 */
import { createHash, createSign, generateKeyPairSync, randomBytes, type KeyObject } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export type Claims = Record<string, unknown>;

export interface FakeIdpOptions {
  /** Default 0 (random). */
  port?: number;
  host?: string;
  mode?: "oidc" | "oauth2";
  clientId?: string;
  clientSecret?: string;
  /**
   * Path of the issuer, e.g. `/realms/test` (Keycloak style, default) or `/application/o/sharedoc/`
   * (authentik style, trailing slash).
   */
  issuerPath?: string;
  /** Client authentication accepted at the token endpoint (default: both). */
  tokenAuth?: "client_secret_basic" | "client_secret_post" | "both";
  /** Claims of the next logins (OIDC: `sub` required). */
  claims?: Claims;
  /** Show an HTML login form at /authorize instead of redirecting straight back (development). */
  interactive?: boolean;
  /** Put the profile claims only in userinfo, not in the ID token (OIDC). */
  minimalIdToken?: boolean;
}

/** One-shot misbehaviour for the next token response. */
export interface Tamper {
  nonce?: string;
  audience?: string;
  issuer?: string;
  /** Seconds relative to now. */
  expiresIn?: number;
  /** Sign with a key that is not in the JWKS. */
  foreignKey?: boolean;
  /** Answer the token request with this OAuth error. */
  tokenError?: string;
}

export interface FakeIdp {
  /** `http://127.0.0.1:<port>` */
  url: string;
  /** OIDC issuer (`url` + issuerPath). */
  issuer: string;
  mode: "oidc" | "oauth2";
  clientId: string;
  clientSecret: string;
  authorizationUrl: string;
  tokenUrl: string;
  userinfoUrl: string;
  /** A tiny PNG and an SVG, for avatar tests. */
  pngUrl: string;
  svgUrl: string;
  /**
   * Claims of the next logins. `userinfo` (OIDC): what the userinfo endpoint answers instead (the ID
   * token keeps `claims`); null or omitted = the same claims.
   */
  setClaims(claims: Claims, userinfo?: Claims | null): void;
  /** The next /authorize answers with `?error=<error>`. */
  failNextAuthorize(error: string): void;
  tamperNext(t: Tamper): void;
  /** Requests received, by path (for assertions). */
  hits: Map<string, number>;
  /** The AUTH_* variables for a sharedoc instance at `publicUrl` using this provider as `name`. */
  env(name?: string): Record<string, string>;
  close(): Promise<void>;
}

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

function b64url(data: Buffer | string): string {
  return Buffer.from(data).toString("base64url");
}

function signJwt(payload: Claims, key: KeyObject, kid: string): string {
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT", kid }));
  const body = b64url(JSON.stringify(payload));
  const sig = createSign("RSA-SHA256").update(`${header}.${body}`).sign(key);
  return `${header}.${body}.${b64url(sig)}`;
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
}

interface PendingCode {
  claims: Claims;
  /** What userinfo answers instead of `claims` (OIDC tests of the ID token / userinfo merge). */
  userinfo: Claims | null;
  nonce: string | null;
  challenge: string | null;
  redirectUri: string;
  clientId: string;
}

export async function startFakeIdp(opts: FakeIdpOptions = {}): Promise<FakeIdp> {
  const mode = opts.mode ?? "oidc";
  const clientId = opts.clientId ?? "sharedoc";
  const clientSecret = opts.clientSecret ?? "fake-secret";
  const tokenAuth = opts.tokenAuth ?? "both";
  const issuerPath = opts.issuerPath ?? "/realms/test";
  let claims: Claims =
    opts.claims ??
    (mode === "oidc"
      ? { sub: "alice", email: "alice@example.test", email_verified: true, name: "Alice Example" }
      : { id: 4711, login: "alice", email: "alice@example.test", full_name: "Alice Example" });
  let userinfoClaims: Claims | null = null;
  let failAuthorize: string | null = null;
  let tamper: Tamper | null = null;
  const hits = new Map<string, number>();

  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const foreign = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
  const kid = b64url(randomBytes(8));
  const codes = new Map<string, PendingCode>();
  const accessTokens = new Map<string, Claims>();

  let base = "";
  let issuer = "";
  // Endpoints live under the issuer path, like Keycloak's /realms/x/protocol/openid-connect/*.
  const ep = (name: string) => `${issuer.replace(/\/$/, "")}/${name}`;

  function issueCode(
    c: Claims,
    q: URLSearchParams,
    res: ServerResponse,
    userinfo: Claims | null = null,
  ): void {
    const redirectUri = q.get("redirect_uri") ?? "";
    const code = b64url(randomBytes(16));
    codes.set(code, {
      claims: c,
      userinfo,
      nonce: q.get("nonce"),
      challenge: q.get("code_challenge"),
      redirectUri,
      clientId: q.get("client_id") ?? "",
    });
    const back = new URL(redirectUri);
    back.searchParams.set("code", code);
    if (q.get("state")) back.searchParams.set("state", q.get("state") as string);
    // RFC 9207, as Keycloak and authentik send it.
    if (mode === "oidc") back.searchParams.set("iss", issuer);
    res.writeHead(302, { location: back.href });
    res.end();
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", base);
    const path = url.pathname;
    hits.set(path, (hits.get(path) ?? 0) + 1);

    if (path === "/avatar.png") {
      res.writeHead(200, { "content-type": "image/png" });
      return void res.end(PNG_1X1);
    }
    if (path === "/avatar.svg") {
      res.writeHead(200, { "content-type": "image/svg+xml" });
      return void res.end(`<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`);
    }

    if (mode === "oidc" && url.href === ep(".well-known/openid-configuration")) {
      return json(res, 200, {
        issuer,
        authorization_endpoint: ep("authorize"),
        token_endpoint: ep("token"),
        userinfo_endpoint: ep("userinfo"),
        jwks_uri: ep("jwks"),
        response_types_supported: ["code"],
        subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["RS256"],
        code_challenge_methods_supported: ["S256"],
        authorization_response_iss_parameter_supported: true,
        token_endpoint_auth_methods_supported:
          tokenAuth === "both" ? ["client_secret_basic", "client_secret_post"] : [tokenAuth],
      });
    }

    if (url.href.startsWith(ep("jwks"))) {
      return json(res, 200, {
        keys: [{ ...publicKey.export({ format: "jwk" }), kid, alg: "RS256", use: "sig" }],
      });
    }

    if (url.href.startsWith(ep("authorize"))) {
      if (req.method === "POST") {
        // Interactive form submit: the form carries the original query plus the chosen identity.
        const form = new URLSearchParams(await readBody(req));
        const email = form.get("email") ?? "";
        const chosen: Claims =
          mode === "oidc"
            ? {
                sub: `user-${createHash("sha256").update(email).digest("hex").slice(0, 12)}`,
                email,
                email_verified: form.get("email_verified") === "on",
                name: form.get("name") ?? "",
                ...(form.get("picture") ? { picture: form.get("picture") } : {}),
              }
            : {
                id: Number.parseInt(createHash("sha256").update(email).digest("hex").slice(0, 8), 16),
                email,
                full_name: form.get("name") ?? "",
              };
        return issueCode(chosen, form, res);
      }
      if (url.searchParams.get("client_id") !== clientId) return json(res, 400, { error: "invalid_client" });
      if (failAuthorize) {
        const back = new URL(url.searchParams.get("redirect_uri") ?? "");
        back.searchParams.set("error", failAuthorize);
        if (url.searchParams.get("state"))
          back.searchParams.set("state", url.searchParams.get("state") as string);
        failAuthorize = null;
        res.writeHead(302, { location: back.href });
        return void res.end();
      }
      if (opts.interactive) {
        const hidden = [...url.searchParams]
          .map(([k, v]) => `<input type="hidden" name="${escapeHtml(k)}" value="${escapeHtml(v)}">`)
          .join("");
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        return void res.end(`<!doctype html><meta charset="utf-8"><title>Fake IdP</title>
<style>body{font:16px system-ui;max-width:24rem;margin:4rem auto}label{display:block;margin:.6rem 0}input[type=text],input[type=email]{width:100%;padding:.4rem}</style>
<h1>Fake IdP login</h1><p>Any identity works. The subject is derived from the email.</p>
<form method="post">${hidden}
<label>Name <input type="text" name="name" value="Alice Example"></label>
<label>Email <input type="email" name="email" value="alice@example.test"></label>
<label><input type="checkbox" name="email_verified" checked> email verified</label>
<label>Picture URL <input type="text" name="picture" value="${escapeHtml(base)}/avatar.png"></label>
<button>Log in</button></form>`);
      }
      return issueCode(claims, url.searchParams, res, userinfoClaims);
    }

    if (url.href.startsWith(ep("token")) && req.method === "POST") {
      const form = new URLSearchParams(await readBody(req));
      let id: string | null = null;
      let secret: string | null = null;
      const basic = /^Basic (.+)$/i.exec(req.headers.authorization ?? "");
      if (basic) {
        if (tokenAuth === "client_secret_post") return json(res, 401, { error: "invalid_client" });
        const [u, p] = Buffer.from(basic[1] as string, "base64")
          .toString()
          .split(":");
        id = decodeURIComponent(u ?? "");
        secret = decodeURIComponent(p ?? "");
      } else if (form.has("client_secret")) {
        if (tokenAuth === "client_secret_basic") return json(res, 401, { error: "invalid_client" });
        id = form.get("client_id");
        secret = form.get("client_secret");
      }
      if (id !== clientId || secret !== clientSecret) return json(res, 401, { error: "invalid_client" });
      if (form.get("grant_type") !== "authorization_code")
        return json(res, 400, { error: "unsupported_grant_type" });
      const code = form.get("code") ?? "";
      const pending = codes.get(code);
      codes.delete(code);
      if (!pending || pending.clientId !== clientId || pending.redirectUri !== form.get("redirect_uri"))
        return json(res, 400, { error: "invalid_grant" });
      if (pending.challenge) {
        const verifier = form.get("code_verifier") ?? "";
        const expected = createHash("sha256").update(verifier).digest("base64url");
        if (expected !== pending.challenge)
          return json(res, 400, { error: "invalid_grant", error_description: "PKCE" });
      }
      const t = tamper ?? {};
      tamper = null;
      if (t.tokenError) return json(res, 400, { error: t.tokenError });
      const accessToken = b64url(randomBytes(24));
      accessTokens.set(accessToken, pending.userinfo ?? pending.claims);
      const body: Record<string, unknown> = {
        access_token: accessToken,
        token_type: "Bearer",
        expires_in: 300,
      };
      if (mode === "oidc") {
        const now = Math.floor(Date.now() / 1000);
        const profile = opts.minimalIdToken ? { sub: pending.claims.sub } : pending.claims;
        body.id_token = signJwt(
          {
            ...profile,
            iss: t.issuer ?? issuer,
            aud: t.audience ?? clientId,
            azp: clientId,
            iat: now,
            exp: now + (t.expiresIn ?? 300),
            ...(pending.nonce || t.nonce ? { nonce: t.nonce ?? pending.nonce } : {}),
          },
          t.foreignKey ? foreign : privateKey,
          kid,
        );
      }
      return json(res, 200, body);
    }

    if (url.href.startsWith(ep("userinfo"))) {
      const m = /^Bearer (.+)$/i.exec(req.headers.authorization ?? "");
      const c = m ? accessTokens.get(m[1] as string) : undefined;
      if (!c) {
        res.writeHead(401, { "www-authenticate": 'Bearer error="invalid_token"' });
        return void res.end();
      }
      return json(res, 200, c);
    }

    json(res, 404, { error: "not_found" });
  }

  const server: Server = createServer((req, res) => {
    handle(req, res).catch((err: Error) => json(res, 500, { error: "server_error", message: err.message }));
  });
  await new Promise<void>((resolve) => server.listen(opts.port ?? 0, opts.host ?? "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  base = `http://127.0.0.1:${port}`;
  // OAuth2 mode has no issuer; its endpoints live under /oauth (GitHub-like).
  issuer = mode === "oidc" ? `${base}${issuerPath}` : `${base}/oauth`;

  return {
    url: base,
    issuer,
    mode,
    clientId,
    clientSecret,
    authorizationUrl: ep("authorize"),
    tokenUrl: ep("token"),
    userinfoUrl: ep("userinfo"),
    pngUrl: `${base}/avatar.png`,
    svgUrl: `${base}/avatar.svg`,
    hits,
    setClaims(c, userinfo = null) {
      claims = c;
      userinfoClaims = userinfo;
    },
    failNextAuthorize(error) {
      failAuthorize = error;
    },
    tamperNext(t) {
      tamper = t;
    },
    env(name = "fake") {
      const P = `AUTH_${name.toUpperCase().replace(/-/g, "_")}_`;
      const common = {
        AUTH_PROVIDERS: name,
        [`${P}LABEL`]: "Fake IdP",
        [`${P}CLIENT_ID`]: clientId,
        [`${P}CLIENT_SECRET`]: clientSecret,
      };
      return mode === "oidc"
        ? { ...common, [`${P}ISSUER`]: issuer }
        : {
            ...common,
            [`${P}TYPE`]: "oauth2",
            [`${P}AUTHORIZATION_URL`]: ep("authorize"),
            [`${P}TOKEN_URL`]: ep("token"),
            [`${P}USERINFO_URL`]: ep("userinfo"),
            [`${P}SCOPES`]: "read:user",
            [`${P}CLAIM_SUB`]: "id",
            [`${P}CLAIM_NAME`]: "full_name",
            [`${P}CLAIM_PICTURE`]: "avatar_url",
            [`${P}TRUST_EMAIL`]: "true",
          };
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
