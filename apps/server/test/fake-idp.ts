/**
 * Runs the fake login provider for local development:
 *
 *   pnpm --filter @sharedoc/server fake-idp            # OIDC on :4800
 *   pnpm --filter @sharedoc/server fake-idp -- oauth2  # plain OAuth2
 *
 * and prints the AUTH_* variables to put into `.env` (then restart `pnpm dev`). The login page lets you
 * pick any name and email; the subject is derived from the email, so the same email is the same user.
 */
import { startFakeIdp } from "./helpers/fakeIdp.ts";

const mode = process.argv.includes("oauth2") ? "oauth2" : "oidc";
const port = Number(process.env.FAKE_IDP_PORT ?? 4800);
const idp = await startFakeIdp({ mode, port, interactive: true });

console.log(`Fake ${mode === "oidc" ? "OIDC" : "OAuth2"} provider on ${idp.url}\n`);
console.log("Add to .env (and restart the server):\n");
for (const [k, v] of Object.entries(idp.env("fake"))) console.log(`${k}=${v}`);
console.log(
  "\nThe callback is ${PUBLIC_URL}/api/auth/callback/fake (any redirect URI is accepted).\n" +
    "Avatars come from 127.0.0.1: set ALLOW_PRIVATE_WEBHOOKS=true to see them locally. Ctrl-C to stop.",
);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    void idp.close().then(() => process.exit(0));
  });
}
