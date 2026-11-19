import { createHash, timingSafeEqual } from "node:crypto";
import { customAlphabet } from "nanoid";

const lowerAlnum = "0123456789abcdefghijklmnopqrstuvwxyz";
const alnum = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

/** 12-char lower-case alphanumeric id (docs, comments, webhooks, connections). */
export const newId = customAlphabet(lowerAlnum, 12);
const tokenBody = customAlphabet(alnum, 40);

export const DOC_ID_RE = /^[0-9a-z]{12}$/;

export function newEditToken(): string {
  return `sde_${tokenBody()}`;
}

export function sha256Hex(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

/** Constant-time string comparison (length leak only). */
export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) {
    // still burn comparable time
    timingSafeEqual(ab, ab);
    return false;
  }
  return timingSafeEqual(ab, bb);
}
