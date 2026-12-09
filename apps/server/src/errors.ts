import type { ApiError, PolicyIssue } from "@sharedoc/shared";
import type { ZodError } from "zod";

/** Thrown anywhere in a request; rendered as `ApiError` JSON by the app's error handler. */
export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly issues: PolicyIssue[] | undefined;
  constructor(status: number, code: string, message: string, issues?: PolicyIssue[]) {
    super(message);
    this.status = status;
    this.code = code;
    this.issues = issues;
  }

  toJSON(): ApiError {
    const body: ApiError = { ok: false, status: this.status, error: this.code, message: this.message };
    if (this.issues) body.issues = this.issues;
    return body;
  }
}

export const notFound = (what = "Document") => new HttpError(404, "not-found", `${what} not found`);
export const locked = () =>
  new HttpError(401, "locked", "This document is password protected. Unlock it or send an access header.");
export const loginRequired = (message = "Log in to do this") => new HttpError(401, "login-required", message);
export const restricted = () =>
  new HttpError(
    403,
    "restricted",
    "This document is restricted to people it was shared with. Log in or request access.",
  );
export const forbidden = (message = "Not allowed") => new HttpError(403, "forbidden", message);
export const invalid = (message: string, issues?: PolicyIssue[]) =>
  new HttpError(400, "invalid-request", message, issues);

export function zodIssues(err: ZodError): PolicyIssue[] {
  return err.issues.map((i) => ({
    path: i.path.map(String).join("."),
    // a refinement's own code (e.g. `path-characters`) rather than zod's generic `custom`
    code: i.code === "custom" && typeof i.params?.code === "string" ? i.params.code : i.code,
    message: i.message,
  }));
}

export function fromZod(err: ZodError): HttpError {
  const issues = zodIssues(err);
  const first = issues[0];
  const msg = first
    ? `Invalid request: ${first.path ? `${first.path}: ` : ""}${first.message}`
    : "Invalid request";
  return invalid(msg, issues);
}
