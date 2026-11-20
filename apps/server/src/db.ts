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
];

/** Idempotent schema setup; safe to run on every boot (serialised with an advisory lock). */
export async function migrate(sql: Sql): Promise<void> {
  await sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(474747)`;
    for (const stmt of MIGRATIONS) await tx.unsafe(stmt);
  });
}
