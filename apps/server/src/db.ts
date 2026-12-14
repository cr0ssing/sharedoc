import postgres from "postgres";

export type Sql = postgres.Sql;

export function connect(databaseUrl: string): Sql {
  return postgres(databaseUrl, {
    max: 10,
    onnotice: () => {},
    // timestamps come back as JS Date; we serialise with toISOString()
  });
}

export interface DbProbe {
  /** `SELECT 1` on a dedicated connection; aborting drops that connection (a stuck one is retired). */
  ping(signal: AbortSignal): Promise<void>;
  close(): Promise<void>;
}

/**
 * Health probes get their own single connection, so a probe that hangs never holds a connection of the
 * API pool, and an aborted probe can close its connection without interrupting API queries.
 */
export function createDbProbe(databaseUrl: string): DbProbe {
  let client: Sql | null = null;
  const retire = (c: Sql) => {
    if (client === c) client = null;
    void c.end({ timeout: 0 }).catch(() => {});
  };
  return {
    async ping(signal) {
      const c = (client ??= postgres(databaseUrl, {
        max: 1,
        connect_timeout: 5,
        idle_timeout: 60,
        onnotice: () => {},
      }));
      const onAbort = () => retire(c);
      signal.addEventListener("abort", onAbort, { once: true });
      try {
        await c`SELECT 1`;
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
    },
    async close() {
      const c = client;
      client = null;
      await c?.end({ timeout: 1 });
    },
  };
}

const MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS docs (
    id text PRIMARY KEY,
    edit_token_hash text NOT NULL,
    password_hash text,
    title_override text,
    description text NOT NULL DEFAULT '',
    current_version integer NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz
  )`,
  `CREATE INDEX IF NOT EXISTS docs_expires_at_idx ON docs (expires_at) WHERE expires_at IS NOT NULL`,
  `CREATE TABLE IF NOT EXISTS doc_versions (
    doc_id text NOT NULL REFERENCES docs(id) ON DELETE CASCADE,
    version integer NOT NULL,
    content_hash text NOT NULL,
    total_bytes integer NOT NULL,
    entry text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (doc_id, version)
  )`,
  `CREATE TABLE IF NOT EXISTS doc_pages (
    doc_id text NOT NULL,
    version integer NOT NULL,
    path text NOT NULL,
    position integer NOT NULL,
    kind text NOT NULL,
    title text NOT NULL,
    bytes integer NOT NULL,
    PRIMARY KEY (doc_id, version, path),
    FOREIGN KEY (doc_id, version) REFERENCES doc_versions(doc_id, version) ON DELETE CASCADE
  )`,
  `CREATE TABLE IF NOT EXISTS comments (
    id text PRIMARY KEY,
    seq bigserial,
    doc_id text NOT NULL REFERENCES docs(id) ON DELETE CASCADE,
    parent_id text REFERENCES comments(id) ON DELETE CASCADE,
    body text NOT NULL,
    author_id text NOT NULL,
    author_name text NOT NULL,
    author_kind text NOT NULL,
    anchor jsonb,
    anchor_status text NOT NULL,
    resolved boolean NOT NULL DEFAULT false,
    resolved_by text,
    resolved_at timestamptz,
    version integer NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    edited boolean NOT NULL DEFAULT false
  )`,
  `CREATE INDEX IF NOT EXISTS comments_doc_idx ON comments (doc_id, seq)`,
  `CREATE INDEX IF NOT EXISTS comments_parent_idx ON comments (parent_id)`,
  `CREATE TABLE IF NOT EXISTS reactions (
    comment_id text NOT NULL REFERENCES comments(id) ON DELETE CASCADE,
    emoji text NOT NULL,
    author_id text NOT NULL,
    author_name text NOT NULL,
    seq bigserial,
    PRIMARY KEY (comment_id, emoji, author_id)
  )`,
  `CREATE TABLE IF NOT EXISTS webhooks (
    id text PRIMARY KEY,
    doc_id text NOT NULL REFERENCES docs(id) ON DELETE CASCADE,
    url text NOT NULL,
    events text[] NOT NULL,
    secret text,
    created_at timestamptz NOT NULL DEFAULT now(),
    last_status integer,
    last_delivery_at timestamptz
  )`,
  `CREATE INDEX IF NOT EXISTS webhooks_doc_idx ON webhooks (doc_id)`,
  // S3 prefixes of deleted docs whose objects are not (yet) gone; drained by the sweeper.
  `CREATE TABLE IF NOT EXISTS pending_deletions (
    prefix text PRIMARY KEY,
    created_at timestamptz NOT NULL DEFAULT now(),
    attempts integer NOT NULL DEFAULT 0
  )`,

  // ── Accounts (docs/concept-accounts.md). Additive: an instance can turn login on and off freely. ──
  `CREATE TABLE IF NOT EXISTS users (
    id text PRIMARY KEY,
    email text,
    email_verified boolean NOT NULL DEFAULT false,
    name text NOT NULL,
    avatar_key text,
    created_at timestamptz NOT NULL DEFAULT now(),
    last_login_at timestamptz
  )`,
  // One account per verified email (merge key); unverified emails may repeat.
  `CREATE UNIQUE INDEX IF NOT EXISTS users_verified_email_idx ON users (lower(email)) WHERE email_verified`,
  `CREATE TABLE IF NOT EXISTS user_identities (
    provider text NOT NULL,
    subject text NOT NULL,
    user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (provider, subject)
  )`,
  `CREATE INDEX IF NOT EXISTS user_identities_user_idx ON user_identities (user_id)`,
  // Sessions (sds_), CLI logins (sdu_) and personal access tokens (sdp_); only the SHA-256 is stored.
  `CREATE TABLE IF NOT EXISTS auth_tokens (
    id text PRIMARY KEY,
    token_hash text NOT NULL UNIQUE,
    user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind text NOT NULL,
    name text NOT NULL DEFAULT '',
    created_at timestamptz NOT NULL DEFAULT now(),
    last_used_at timestamptz,
    expires_at timestamptz
  )`,
  `CREATE INDEX IF NOT EXISTS auth_tokens_user_idx ON auth_tokens (user_id)`,
  `CREATE INDEX IF NOT EXISTS auth_tokens_expires_idx ON auth_tokens (expires_at) WHERE expires_at IS NOT NULL`,
  // CLI device flow; status: pending | approved | denied | used.
  `CREATE TABLE IF NOT EXISTS device_codes (
    device_code_hash text PRIMARY KEY,
    user_code text NOT NULL UNIQUE,
    device_name text NOT NULL,
    client_ip text NOT NULL,
    user_id text REFERENCES users(id) ON DELETE CASCADE,
    status text NOT NULL DEFAULT 'pending',
    created_at timestamptz NOT NULL DEFAULT now(),
    last_polled_at timestamptz,
    expires_at timestamptz NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS device_codes_expires_idx ON device_codes (expires_at)`,
  // role: owner | editor | viewer | token (the account proved it holds the edit token).
  `CREATE TABLE IF NOT EXISTS doc_members (
    doc_id text NOT NULL REFERENCES docs(id) ON DELETE CASCADE,
    user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role text NOT NULL,
    granted_by text REFERENCES users(id) ON DELETE SET NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (doc_id, user_id)
  )`,
  `CREATE INDEX IF NOT EXISTS doc_members_user_idx ON doc_members (user_id)`,
  // email is stored lower-cased.
  `CREATE TABLE IF NOT EXISTS doc_invites (
    doc_id text NOT NULL REFERENCES docs(id) ON DELETE CASCADE,
    email text NOT NULL,
    role text NOT NULL,
    granted_by text REFERENCES users(id) ON DELETE SET NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (doc_id, email)
  )`,
  `CREATE INDEX IF NOT EXISTS doc_invites_email_idx ON doc_invites (email)`,
  `CREATE TABLE IF NOT EXISTS access_requests (
    doc_id text NOT NULL REFERENCES docs(id) ON DELETE CASCADE,
    user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (doc_id, user_id)
  )`,
  `CREATE INDEX IF NOT EXISTS access_requests_user_idx ON access_requests (user_id)`,
  // Deleting a folder moves its content to the parent first (application logic); the cascade only
  // matters when the whole account goes.
  `CREATE TABLE IF NOT EXISTS folders (
    id text PRIMARY KEY,
    user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    parent_id text REFERENCES folders(id) ON DELETE CASCADE,
    name text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
  )`,
  // UNIQUE (user_id, parent_id, name) with top-level folders (parent_id NULL) included.
  `CREATE UNIQUE INDEX IF NOT EXISTS folders_sibling_name_idx ON folders (user_id, COALESCE(parent_id, ''), name)`,
  `CREATE INDEX IF NOT EXISTS folders_parent_idx ON folders (parent_id)`,
  // listed: mine | recent. pinned: in "mine" without a membership.
  `CREATE TABLE IF NOT EXISTS user_docs (
    user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    doc_id text NOT NULL REFERENCES docs(id) ON DELETE CASCADE,
    folder_id text REFERENCES folders(id) ON DELETE SET NULL,
    listed text NOT NULL DEFAULT 'recent',
    pinned boolean NOT NULL DEFAULT false,
    last_opened_at timestamptz,
    seen_version integer,
    seen_comment_seq bigint,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, doc_id)
  )`,
  `CREATE INDEX IF NOT EXISTS user_docs_list_idx ON user_docs (user_id, listed, last_opened_at DESC)`,
  `CREATE INDEX IF NOT EXISTS user_docs_doc_idx ON user_docs (doc_id)`,

  `ALTER TABLE docs ADD COLUMN IF NOT EXISTS link_mode text NOT NULL DEFAULT 'link'`,
  // Last activity: added without defaults, backfilled once, then defaulted for new rows (so the
  // backfill below only ever touches rows created before this migration).
  `ALTER TABLE docs ADD COLUMN IF NOT EXISTS last_activity_at timestamptz`,
  `ALTER TABLE docs ADD COLUMN IF NOT EXISTS last_activity_kind text`,
  `ALTER TABLE docs ADD COLUMN IF NOT EXISTS last_activity_by text`,
  `ALTER TABLE docs ADD COLUMN IF NOT EXISTS last_comment_seq bigint`,
  `UPDATE docs d SET
     last_activity_at = GREATEST(d.updated_at, COALESCE(c.created_at, d.updated_at)),
     last_activity_kind = CASE
       WHEN c.created_at IS NOT NULL AND c.created_at > d.updated_at
         THEN CASE WHEN c.parent_id IS NULL THEN 'comment' ELSE 'reply' END
       WHEN d.current_version > 1 THEN 'version'
       ELSE 'created' END,
     last_activity_by = CASE WHEN c.created_at IS NOT NULL AND c.created_at > d.updated_at
       THEN c.author_name END
   FROM docs d2
   LEFT JOIN LATERAL (
     SELECT created_at, parent_id, author_name FROM comments
     WHERE doc_id = d2.id ORDER BY seq DESC LIMIT 1
   ) c ON true
   WHERE d.id = d2.id AND d.last_activity_at IS NULL`,
  `UPDATE docs d SET last_comment_seq = COALESCE(
     (SELECT max(seq) FROM comments WHERE doc_id = d.id), 0)
   WHERE d.last_comment_seq IS NULL`,
  `ALTER TABLE docs ALTER COLUMN last_activity_at SET DEFAULT now()`,
  `ALTER TABLE docs ALTER COLUMN last_activity_kind SET DEFAULT 'created'`,
  `ALTER TABLE docs ALTER COLUMN last_comment_seq SET DEFAULT 0`,

  `ALTER TABLE comments ADD COLUMN IF NOT EXISTS author_user_id text REFERENCES users(id) ON DELETE SET NULL`,
  `CREATE INDEX IF NOT EXISTS comments_author_user_idx ON comments (author_user_id) WHERE author_user_id IS NOT NULL`,
  `ALTER TABLE reactions ADD COLUMN IF NOT EXISTS author_user_id text REFERENCES users(id) ON DELETE SET NULL`,
  // Webhooks of an account go with the account (CASCADE); anonymous creators hold a manage token.
  `ALTER TABLE webhooks ADD COLUMN IF NOT EXISTS created_by_user_id text REFERENCES users(id) ON DELETE CASCADE`,
  `ALTER TABLE webhooks ADD COLUMN IF NOT EXISTS manage_token_hash text`,
  // Every webhook created before accounts was created with the edit token, hence the default; inserts
  // by accounts or anonymous creators set it to false explicitly.
  `ALTER TABLE webhooks ADD COLUMN IF NOT EXISTS via_edit_token boolean NOT NULL DEFAULT true`,
  // Identities belong to a provider instance, not just a provider name: authority = the OIDC issuer or
  // the origin of an OAuth2 provider's userinfo endpoint (login.ts, providerAuthority). Identities
  // match only with their exact authority.
  `ALTER TABLE user_identities ADD COLUMN IF NOT EXISTS authority text NOT NULL DEFAULT ''`,
  `ALTER TABLE user_identities DROP CONSTRAINT IF EXISTS user_identities_pkey`,
  `CREATE UNIQUE INDEX IF NOT EXISTS user_identities_key_idx ON user_identities (provider, authority, subject)`,

  // ── Document authorization hardening ──
  // The password a doc had when the user last opened it (doclist.ts, passwordKey): a protected doc
  // without a grant lists only as a locked placeholder once its password changed.
  `ALTER TABLE user_docs ADD COLUMN IF NOT EXISTS password_key text`,
  // Comments and reactions written by an account stay the account's after it is deleted (author_user_id
  // becomes NULL): their client id must not make them editable by guests.
  `ALTER TABLE comments ADD COLUMN IF NOT EXISTS account_authored boolean NOT NULL DEFAULT false`,
  `UPDATE comments SET account_authored = true WHERE author_user_id IS NOT NULL AND NOT account_authored`,
  `ALTER TABLE reactions ADD COLUMN IF NOT EXISTS account_authored boolean NOT NULL DEFAULT false`,
  `UPDATE reactions SET account_authored = true WHERE author_user_id IS NOT NULL AND NOT account_authored`,
  // One reaction per emoji and account (signed in) or client id (guests), so two accounts sharing a
  // browser do not block each other.
  `ALTER TABLE reactions DROP CONSTRAINT IF EXISTS reactions_pkey`,
  `CREATE INDEX IF NOT EXISTS reactions_comment_idx ON reactions (comment_id)`,
  // Under the old key one account could hold the same reaction twice (from two browsers): keep the oldest.
  `DELETE FROM reactions r USING reactions o
     WHERE r.author_user_id IS NOT NULL AND o.author_user_id = r.author_user_id
       AND o.comment_id = r.comment_id AND o.emoji = r.emoji AND o.seq < r.seq`,
  `CREATE UNIQUE INDEX IF NOT EXISTS reactions_account_idx ON reactions (comment_id, emoji, author_user_id)
     WHERE author_user_id IS NOT NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS reactions_guest_idx ON reactions (comment_id, emoji, author_id)
     WHERE NOT account_authored`,
  // Webhooks are bound to the password under which they were created (delivered to non-members only
  // while it is unchanged). password_bound marks rows that went through the one-time backfill (rows
  // from before were valid under the doc's current password); new rows default to bound.
  `ALTER TABLE webhooks ADD COLUMN IF NOT EXISTS password_key text`,
  `ALTER TABLE webhooks ADD COLUMN IF NOT EXISTS password_bound boolean`,
  `UPDATE webhooks w SET password_bound = true,
     password_key = encode(sha256(convert_to(d.password_hash, 'UTF8')), 'hex')
   FROM docs d WHERE d.id = w.doc_id AND w.password_bound IS NULL`,
  `ALTER TABLE webhooks ALTER COLUMN password_bound SET DEFAULT true`,
  // Anonymous creators: keyed hash of the client address, for a quota that survives new webhook tokens.
  `ALTER TABLE webhooks ADD COLUMN IF NOT EXISTS creator_key text`,

  // ── Snapshot pictures of region / drawing comments (docs/concept-snapshot-previews.md) ──
  // state: none | present | declined. snapshot: the stored picture's metadata incl. its object key.
  `ALTER TABLE comments ADD COLUMN IF NOT EXISTS snapshot_state text NOT NULL DEFAULT 'none'`,
  `ALTER TABLE comments ADD COLUMN IF NOT EXISTS snapshot jsonb`,
  // Client-chosen key that makes a comment POST safe to retry.
  `ALTER TABLE comments ADD COLUMN IF NOT EXISTS request_id text`,
  `CREATE UNIQUE INDEX IF NOT EXISTS comments_request_idx ON comments (doc_id, request_id)
     WHERE request_id IS NOT NULL`,
  // Images attached to a comment by its author: [{id, key, bytes, width, height, createdAt}], in order.
  `ALTER TABLE comments ADD COLUMN IF NOT EXISTS images jsonb NOT NULL DEFAULT '[]'::jsonb`,
  // A picture object (snapshot or image) written but not (yet) named by a comment row. Recorded before
  // the bytes are written; a commit consumes it only while unexpired. The sweeper removes the objects of
  // expired records.
  `CREATE TABLE IF NOT EXISTS pending_uploads (
    key text PRIMARY KEY,
    doc_id text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS pending_uploads_expires_idx ON pending_uploads (expires_at)`,

  // ── PDF uploads ──
  // The uploaded file's name when it differs from the page path: a new version of a PDF keeps the
  // doc's page path (comments stay on it) whatever the file was called; downloads use this name.
  `ALTER TABLE doc_pages ADD COLUMN IF NOT EXISTS file_name text`,

  // ── MCP login (OAuth 2.1 with sharedoc as authorization server; oauth.ts) ──
  // MCP logins (auth_tokens.kind = 'mcp') remember the client they were issued to.
  `ALTER TABLE auth_tokens ADD COLUMN IF NOT EXISTS oauth_client_id text`,
  // … and the MCP endpoint (resource, RFC 8707) they were authorized for: the only one that takes them.
  `ALTER TABLE auth_tokens ADD COLUMN IF NOT EXISTS oauth_resource text`,
  `CREATE INDEX IF NOT EXISTS auth_tokens_oauth_client_idx ON auth_tokens (oauth_client_id)
     WHERE oauth_client_id IS NOT NULL`,
  // Dynamically registered clients (RFC 7591), public clients only. Clients identified by a metadata
  // document URL are not stored (fetched when they authorize).
  `CREATE TABLE IF NOT EXISTS oauth_clients (
    id text PRIMARY KEY,
    name text NOT NULL,
    redirect_uris text[] NOT NULL,
    client_ip text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    last_authorized_at timestamptz
  )`,
  `CREATE INDEX IF NOT EXISTS oauth_clients_created_idx ON oauth_clients (created_at)`,
  // Authorization requests waiting for the user's decision on the consent page. id_hash: SHA-256 of the
  // id in the consent page URL; browser_hash: SHA-256 of the cookie that binds it to the browser that
  // started it.
  `CREATE TABLE IF NOT EXISTS oauth_requests (
    id_hash text PRIMARY KEY,
    browser_hash text NOT NULL,
    client_id text NOT NULL,
    client_name text NOT NULL,
    client_kind text NOT NULL,
    redirect_uri text NOT NULL,
    code_challenge text NOT NULL,
    state text,
    resource text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS oauth_requests_expires_idx ON oauth_requests (expires_at)`,
  // Authorization codes (SHA-256 only), single use: token_id is set when redeemed; a second redemption
  // revokes that token.
  `CREATE TABLE IF NOT EXISTS oauth_codes (
    code_hash text PRIMARY KEY,
    user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    client_id text NOT NULL,
    client_name text NOT NULL,
    redirect_uri text NOT NULL,
    code_challenge text NOT NULL,
    resource text NOT NULL,
    token_id text,
    created_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS oauth_codes_expires_idx ON oauth_codes (expires_at)`,

  // ── Shared folders (folderSharing.ts) ──
  // Set when a folder is first shared (grant or invite); null = personal: its creator (folders.user_id)
  // is its implicit owner. Sharing records the creator as an owner grant; from then on only grants count.
  `ALTER TABLE folders ADD COLUMN IF NOT EXISTS shared_at timestamptz`,
  // Account grants on a folder; role: owner | editor | viewer, inherited by subfolders.
  `CREATE TABLE IF NOT EXISTS folder_members (
    folder_id text NOT NULL REFERENCES folders(id) ON DELETE CASCADE,
    user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role text NOT NULL,
    granted_by text REFERENCES users(id) ON DELETE SET NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (folder_id, user_id)
  )`,
  `CREATE INDEX IF NOT EXISTS folder_members_user_idx ON folder_members (user_id)`,
  // Pending grants by (lower-cased) email, applied at a login with that verified email.
  `CREATE TABLE IF NOT EXISTS folder_invites (
    folder_id text NOT NULL REFERENCES folders(id) ON DELETE CASCADE,
    email text NOT NULL,
    role text NOT NULL,
    granted_by text REFERENCES users(id) ON DELETE SET NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (folder_id, email)
  )`,
  `CREATE INDEX IF NOT EXISTS folder_invites_email_idx ON folder_invites (email)`,

  // ── Folder workspaces (folderContents.ts, folderLinks.ts) ──
  // Docs filed in a workspace folder (the folder or an ancestor is shared), common to all its members.
  // added_by: the contributor, whose own rights on the doc the placement passes on (never more). Null once
  // the contributor's account is gone without a successor (folderOps.ts, `handOverFolders`): the placement
  // stays, unavailable, until an owner of the folder removes it or someone files the doc again.
  `CREATE TABLE IF NOT EXISTS folder_docs (
    folder_id text NOT NULL REFERENCES folders(id) ON DELETE CASCADE,
    doc_id text NOT NULL REFERENCES docs(id) ON DELETE CASCADE,
    added_by text REFERENCES users(id) ON DELETE SET NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (folder_id, doc_id)
  )`,
  `ALTER TABLE folder_docs ALTER COLUMN added_by DROP NOT NULL`,
  `DO $$ BEGIN
     IF EXISTS (SELECT 1 FROM pg_constraint
                WHERE conname = 'folder_docs_added_by_fkey' AND confdeltype <> 'n') THEN
       ALTER TABLE folder_docs DROP CONSTRAINT folder_docs_added_by_fkey;
       ALTER TABLE folder_docs ADD CONSTRAINT folder_docs_added_by_fkey
         FOREIGN KEY (added_by) REFERENCES users(id) ON DELETE SET NULL;
     END IF;
   END $$`,
  `CREATE INDEX IF NOT EXISTS folder_docs_doc_idx ON folder_docs (doc_id)`,
  `CREATE INDEX IF NOT EXISTS folder_docs_added_by_idx ON folder_docs (added_by)`,
  // Folder links (viewer | editor). The token is not stored: it is an HMAC (SESSION_SECRET) over the id and
  // nonce, so owners can copy it again; a new nonce rotates it, deleting the row revokes it.
  `CREATE TABLE IF NOT EXISTS folder_links (
    id text PRIMARY KEY,
    folder_id text NOT NULL REFERENCES folders(id) ON DELETE CASCADE,
    role text NOT NULL,
    nonce text NOT NULL,
    created_by text REFERENCES users(id) ON DELETE SET NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (folder_id, role)
  )`,
  // Filings of accounts in folders that were shared before workspaces existed become placements of the
  // filing account (idempotent: afterwards no filing points into a workspace).
  `WITH RECURSIVE ws AS (
     SELECT id FROM folders WHERE shared_at IS NOT NULL
     UNION
     SELECT f.id FROM folders f JOIN ws ON f.parent_id = ws.id
   ), placed AS (
     INSERT INTO folder_docs (folder_id, doc_id, added_by)
     SELECT ud.folder_id, ud.doc_id, ud.user_id FROM user_docs ud JOIN ws ON ws.id = ud.folder_id
     ON CONFLICT DO NOTHING RETURNING doc_id
   )
   UPDATE user_docs SET folder_id = NULL WHERE folder_id IN (SELECT id FROM ws)`,
];

/** Idempotent schema setup; safe to run on every boot (serialised with an advisory lock). */
export async function migrate(sql: Sql): Promise<void> {
  await sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(474747)`;
    for (const stmt of MIGRATIONS) await tx.unsafe(stmt);
  });
}
