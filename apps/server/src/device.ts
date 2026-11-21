/**
 * CLI device flow (docs/concept-accounts.md, "Login > CLI"): sharedoc's own, independent of the
 * provider. The CLI gets a secret device code (only its SHA-256 is stored) and a short user code; the
 * user approves the user code in a logged-in browser; the CLI polls and receives a `cli` token once.
 *
 * Status: pending → approved | denied → used (approved and collected). Codes live
 * `LIMITS.deviceCodeTtlSeconds`; the sweeper drops expired rows.
 */
import { randomBytes, randomInt } from "node:crypto";
import { LIMITS, USER_CODE_ALPHABET } from "@sharedoc/shared";
import type { Sql } from "./db.ts";
import { sha256Hex } from "./ids.ts";

export interface DeviceCodeRow {
  userCode: string;
  deviceName: string;
  clientIp: string;
  userId: string | null;
  status: "pending" | "approved" | "denied" | "used";
  createdAt: Date;
  lastPolledAt: Date | null;
  expiresAt: Date;
}

interface RawDeviceRow {
  user_code: string;
  device_name: string;
  client_ip: string;
  user_id: string | null;
  status: DeviceCodeRow["status"];
  created_at: Date;
  last_polled_at: Date | null;
  expires_at: Date;
}

function mapRow(r: RawDeviceRow): DeviceCodeRow {
  return {
    userCode: r.user_code,
    deviceName: r.device_name,
    clientIp: r.client_ip,
    userId: r.user_id,
    status: r.status,
    createdAt: r.created_at,
    lastPolledAt: r.last_polled_at,
    expiresAt: r.expires_at,
  };
}

/** `WDJB-MJHT`: 8 letters of a 20-letter alphabet (~34 bits), uniformly drawn. */
export function newUserCode(): string {
  let s = "";
  for (let i = 0; i < 8; i++) s += USER_CODE_ALPHABET[randomInt(USER_CODE_ALPHABET.length)];
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}

/** Device codes are 256-bit random secrets; the hash is the primary key. */
export function hashDeviceCode(deviceCode: string): string {
  return sha256Hex(`device|${deviceCode}`);
}

/** Starts a device login; retries on the (unlikely) user-code collision. */
export async function createDeviceCode(
  sql: Sql,
  deviceName: string,
  clientIp: string,
): Promise<{ deviceCode: string; userCode: string; expiresAt: Date }> {
  const deviceCode = randomBytes(32).toString("base64url");
  for (let attempt = 0; ; attempt++) {
    const userCode = newUserCode();
    const rows = await sql<{ expires_at: Date }[]>`
      INSERT INTO device_codes (device_code_hash, user_code, device_name, client_ip, expires_at)
      VALUES (${hashDeviceCode(deviceCode)}, ${userCode}, ${deviceName}, ${clientIp},
              now() + ${LIMITS.deviceCodeTtlSeconds} * interval '1 second')
      ON CONFLICT (user_code) DO NOTHING
      RETURNING expires_at`;
    if (rows[0]) return { deviceCode, userCode, expiresAt: rows[0].expires_at };
    if (attempt >= 5) throw new Error("could not allocate a device user code");
  }
}

export type PollResult<T> =
  | { status: "authorization-pending" | "slow-down" | "denied" | "expired" }
  | { status: "approved"; issued: T };

/**
 * One poll of the CLI. Enforces the polling interval per device code (a poll earlier than
 * `LIMITS.devicePollIntervalSeconds` after the previous one answers `slow-down`). An approved code is
 * redeemed by `issue` (which creates the CLI token) in the same transaction that marks it `used`: it can
 * be collected exactly once, and a failing `issue` rolls the redemption back, so the CLI's next poll
 * tries again instead of finding the approval consumed. `issue` returning null (the account is gone)
 * answers `expired`.
 */
export async function pollDeviceCode<T>(
  sql: Sql,
  deviceCode: string,
  issue: (tx: Sql, approved: { userId: string; deviceName: string }) => Promise<T | null>,
): Promise<PollResult<T>> {
  const hash = hashDeviceCode(deviceCode);
  return sql.begin(async (tx): Promise<PollResult<T>> => {
    const rows = await tx<RawDeviceRow[]>`
      SELECT * FROM device_codes WHERE device_code_hash = ${hash} AND expires_at > now() FOR UPDATE`;
    const row = rows[0] ? mapRow(rows[0]) : null;
    if (!row || row.status === "used") return { status: "expired" as const };
    // The interval is measured on the database clock, like the expiry.
    const early = await tx<{ early: boolean }[]>`
      SELECT (last_polled_at IS NOT NULL
              AND last_polled_at > now() - ${LIMITS.devicePollIntervalSeconds} * interval '1 second') AS early
      FROM device_codes WHERE device_code_hash = ${hash}`;
    await tx`UPDATE device_codes SET last_polled_at = now() WHERE device_code_hash = ${hash}`;
    if (early[0]?.early) return { status: "slow-down" as const };
    if (row.status === "pending") return { status: "authorization-pending" as const };
    if (row.status === "denied") return { status: "denied" as const };
    await tx`UPDATE device_codes SET status = 'used' WHERE device_code_hash = ${hash}`;
    const issued = await issue(tx as unknown as Sql, {
      userId: row.userId as string,
      deviceName: row.deviceName,
    });
    if (issued === null) return { status: "expired" as const };
    return { status: "approved" as const, issued };
  });
}

/** A pending, unexpired code by its user code (for the approval page); null otherwise. */
export async function getPendingDeviceCode(sql: Sql, userCode: string): Promise<DeviceCodeRow | null> {
  const rows = await sql<RawDeviceRow[]>`
    SELECT * FROM device_codes WHERE user_code = ${userCode} AND status = 'pending' AND expires_at > now()`;
  return rows[0] ? mapRow(rows[0]) : null;
}

/** Approves (for `userId`) or denies a pending code; false when it is unknown, decided or expired. */
export async function decideDeviceCode(
  sql: Sql,
  userCode: string,
  userId: string,
  decision: "approved" | "denied",
): Promise<boolean> {
  const rows = await sql`
    UPDATE device_codes SET status = ${decision}, user_id = ${userId}
    WHERE user_code = ${userCode} AND status = 'pending' AND expires_at > now()
    RETURNING user_code`;
  return rows.length > 0;
}
