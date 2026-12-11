# sharedoc Helm chart

Deploys the sharedoc server (API, WebSocket rooms and the web app on one port) and, by default, a
bundled Postgres 17 and an S3-compatible store (RustFS), each as a single-instance StatefulSet.

```sh
helm install sharedoc ./charts/sharedoc -n sharedoc --create-namespace \
  --set ingress.host=sharedoc.example.com
```

The app always runs as **one replica** (`Recreate` strategy): realtime rooms live in server memory.

### Health probes

The readiness probe uses `GET /api/health`, which answers 200 only while Postgres and S3 respond and the
web app can be served (503 otherwise), so the pod leaves the Service during an outage of either. The
startup and liveness probes use `GET /api/health/live`, which only checks that the server answers, so
such an outage does not restart the pod. Chart 0.2.0 and later need an image published on 2026-11-20 or
later; older images have no `/api/health/live` and fail the liveness probe. Use chart 0.1.0 with those.

## Values

| Value                                         | Default                                                    | Purpose                                                                                                                          |
| --------------------------------------------- | ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `image.repository` / `image.tag`              | `ghcr.io/cr0ssing/sharedoc-server` / appVersion (`latest`) | App image. Pin a published tag such as `sha-af2c640` for reproducible deploys; every branch also publishes its name (`/` → `-`). |
| `imagePullSecrets`                            | `[]`                                                       | Pull secrets for a private registry (`[{ name: ghcr-pull }]`), used by every pod of the chart.                                   |
| `publicUrl`                                   | from `ingress.host` + TLS                                  | Public base URL of the share links. Required when the ingress is disabled.                                                       |
| `existingSecret`                              | `""`                                                       | Your own Secret instead of the generated one (see [Secrets](#secrets)).                                                          |
| `trustedProxies`                              | `private`                                                  | Peers whose `X-Forwarded-For` names the client (see [Client addresses](#client-addresses)).                                      |
| `imprint.name` / `.address` / `.email`        | `""`                                                       | Operator for the Impressum and privacy policy; required for a public deployment in Germany.                                      |
| `sourceUrl`                                   | `""` (upstream repository)                                 | Source code linked in the footer (AGPL §13); your fork if you run a modified image.                                              |
| `storageClass`                                | `""` (cluster default)                                     | Storage class of the bundled Postgres and S3 volumes.                                                                            |
| `ingress.enabled`                             | `true`                                                     |                                                                                                                                  |
| `ingress.className`                           | `""`                                                       | Ingress class; empty uses the cluster default.                                                                                   |
| `ingress.host`                                | `sharedoc.example.com`                                     |                                                                                                                                  |
| `ingress.annotations`                         | `{}`                                                       | Controller-specific settings, e.g. body size or a cert-manager issuer.                                                           |
| `ingress.tls.enabled` / `.secretName`         | `true` / `<fullname>-tls`                                  | TLS for the host; also makes the derived `publicUrl` `https`.                                                                    |
| `postgresql.enabled` / `.size`                | `true` / `8Gi`                                             | Bundled Postgres. `false` uses `externalDatabase`.                                                                               |
| `externalDatabase.url`                        | `""`                                                       | `postgres://user:password@host:5432/db`                                                                                          |
| `externalDatabase.existingSecret` / `Key`     | `""` / `database-url`                                      | Or read the URL from a Secret.                                                                                                   |
| `s3.enabled` / `.size`                        | `true` / `20Gi`                                            | Bundled RustFS. `false` uses `externalS3`.                                                                                       |
| `externalS3.endpoint`                         | `""` (AWS S3)                                              | Endpoint of R2, MinIO, ...                                                                                                       |
| `externalS3.region` / `.bucket`               | `us-east-1` / `sharedoc`                                   | The server creates the bucket if it is missing.                                                                                  |
| `externalS3.forcePathStyle`                   | `false`                                                    | Usually `true` for non-AWS stores.                                                                                               |
| `externalS3.accessKeyId` / `.secretAccessKey` | `""`                                                       | Credentials, or:                                                                                                                 |
| `externalS3.existingSecret`                   | `""`                                                       | Secret with the keys `access-key-id` and `secret-access-key`.                                                                    |
| `mcp.enabled`                                 | `true`                                                     | Remote MCP server for AI apps at `/mcp` (and `/mcp/account` with login); `false` turns it and its OAuth login off.               |
| `auth.providers`                              | `[]` (login off)                                           | Optional login providers (OIDC / OAuth2), see [Login](#login).                                                                   |
| `auth.sessionTtl`                             | `30d`                                                      | Lifetime of web sessions and CLI logins, sliding.                                                                                |
| `auth.requireLoginForUpload`                  | `false`                                                    | `true`: creating a doc needs a login.                                                                                            |

### Login

Login is off until `auth.providers` lists at least one provider. Register
`<publicUrl>/api/auth/callback/<name>` as the redirect URI of a confidential client at each provider.
Each entry becomes the `AUTH_<NAME>_*` variables described in the main README:

```yaml
auth:
  providers:
    - name: keycloak
      label: Company SSO
      issuer: https://sso.example.org/realms/main
      clientId: sharedoc
      existingSecret: sharedoc-keycloak # key `client-secret` (existingSecretKey)
    - name: authentik
      issuer: https://auth.example.org/application/o/sharedoc/
      clientId: "..."
      clientSecret: "..." # stored in the chart's Secret <fullname>-auth
      trustEmail: true
```

Keys per provider: `name` (`[a-z0-9-]+`), `clientId`, `clientSecret` or `existingSecret` /
`existingSecretKey`, and optionally `type` (`oidc` default, or `oauth2`), `label`, `issuer`, `scopes`,
`authorizationUrl` / `tokenUrl` / `userinfoUrl` (required for `oauth2`, overrides for `oidc`),
`claims.{sub,email,emailVerified,name,picture}` and `trustEmail`. Accounts with the same verified email
are merged across providers, so set `trustEmail` only for providers that really verify emails. The app
refuses to start with an incomplete provider. Identities are bound to the provider's issuer (`oauth2`: the
origin of `userinfoUrl`): pointing a provider `name` at another issuer or host makes its users new
identities (merged again by verified email). With an `https` `publicUrl` the session cookie is named
`__Host-sd_session`.

### Ingress

Uploads can be up to 28 MB (a 20 MB PDF in base64; other requests up to 6 MB), above the default body
limit of some controllers (ingress-nginx: 1 MB). A body above 6 MB is read only when a PDF conversion
ticket is free (`pdf.*` values: running + waiting conversions, 2 per address, the rate limit), else the
app answers `503` or `429` before reading it, and it must arrive within 60 s or the connection is
closed; a buffering proxy still receives the whole body first. The
realtime rooms use WebSockets on the same host (`/api/docs/<id>/ws`), which common controllers pass
through without extra settings. For ingress-nginx with cert-manager:

```yaml
ingress:
  className: nginx
  annotations:
    nginx.ingress.kubernetes.io/proxy-body-size: 30m
    cert-manager.io/cluster-issuer: letsencrypt
```

### Client addresses

Password attempts (10 per minute per client and document) and WebSocket connections (50 per client) are
limited per client address. Behind the ingress every request comes from the controller's pod, so the
app takes the client from the rightmost `X-Forwarded-For` entry, which ingress-nginx and Traefik set to
the address they saw, but only when the request comes from an address in `trustedProxies`. Entries
further left are client-controlled and never used.

- The default `private` (10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, fc00::/7) covers the controller's
  pod in most clusters. Other pods in those ranges that can reach the app's Service directly could
  also set the header; narrow it to the controller's pod CIDR, or add a NetworkPolicy, if that matters.
- The controller must see the real client: with a `LoadBalancer` Service in front of it, set
  `externalTrafficPolicy: Local` (or PROXY protocol). Otherwise it sees a node IP and all clients
  share that address again (no worse than without this setting).
- With another proxy or CDN in front of the controller, configure the controller to resolve the client
  from it (ingress-nginx: `use-forwarded-headers` and `proxy-real-ip-cidr`), or the CDN's address counts
  as the client.

### External Postgres and S3

```yaml
postgresql:
  enabled: false
externalDatabase:
  existingSecret: sharedoc-db # key `database-url`: postgres://sharedoc:...@db.example.com:5432/sharedoc
s3:
  enabled: false
externalS3:
  endpoint: https://<account>.r2.cloudflarestorage.com
  region: auto
  bucket: sharedoc
  forcePathStyle: true
  existingSecret: sharedoc-s3 # keys `access-key-id`, `secret-access-key`
```

The server runs its schema migrations on startup; the database user needs to create tables. Create the
S3 bucket yourself: the server's own `CreateBucket` call sends no region constraint, so it fails on AWS
outside `us-east-1`.

Switching between bundled and external backends on an existing release does not move any data.

### Storage

`storageClass`, `postgresql.size` and `s3.size` are used when the volumes are first created; Kubernetes
rejects changes to them in an existing StatefulSet. To grow a volume on a storage class that allows
expansion, edit the PVC (`kubectl edit pvc data-<fullname>-postgresql-0`). Changing the class needs a
data migration.

### Secrets

By default the chart creates `<fullname>` with random values for `session-secret`, `postgres-password`
and `s3-secret-access-key` (the last two are used by the bundled services). Upgrades reuse the stored values (via
`lookup`), and the Secret is kept on `helm uninstall` so a reinstall still matches the data volumes.

Tools that render without cluster access (`helm template`, Argo CD) cannot look the values up and would
generate new ones on every render. There, create the Secret yourself and set `existingSecret`:

```sh
kubectl -n sharedoc create secret generic sharedoc \
  --from-literal=session-secret="$(openssl rand -hex 32)" \
  --from-literal=postgres-password="$(openssl rand -hex 32)" \
  --from-literal=s3-secret-access-key="$(openssl rand -hex 32)"
```

The app reads Secrets at startup. After changing a value in a Secret you manage (including an external
database or S3 credential), run `kubectl rollout restart deployment/<fullname>`.

`postgres-password` is embedded in the database URL: use hex (or URL-safe) characters. Postgres only
reads it when it initializes an empty volume; changing it later needs `ALTER USER` as well.

## Uninstall

`helm uninstall` leaves the Postgres and S3 volumes (`data-<fullname>-postgresql-0`,
`data-<fullname>-s3-0`) and the generated Secret in place. Delete them to remove all data.
