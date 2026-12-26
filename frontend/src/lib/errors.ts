// Errors the service layer raises with enough context to show and copy (plain data, so
// stores can keep them).

import { localWithOffset } from "./format";

export interface ApiErrorInfo {
  /** "github-auth" asks to reconnect; any other kind (a rate limit, a conflict, an archived repository…) is shown as it is. */
  kind: string;
  title: string;
  message: string;
  /** e.g. "GET api.github.com/user" */
  request: string;
  status: number;
  statusText: string;
  requestId: string;
  at: string; // ISO
  /** GitHub login the token belonged to (github-auth). */
  login?: string;
}

export class ApiError extends Error {
  constructor(readonly info: ApiErrorInfo) {
    super(info.message);
    this.name = "ApiError";
  }
}

/** Why the first call after sign-in (GET /auth/me) failed, when it wasn't a GitHub or OAuth failure: the server can't be reached, or it answered 5xx. */
export class SignInProblem extends Error {
  constructor(readonly kind: "unreachable" | "server", readonly requestId: string | null = null) {
    super(signInProblemText(kind, requestId));
    this.name = "SignInProblem";
  }
}

export const signInProblemText = (kind: "unreachable" | "server", requestId: string | null) =>
  kind === "unreachable"
    ? "Can't reach the CodeVision server. Check that it is running."
    : `The CodeVision server has a problem. Try again in a minute.${requestId ? ` (reference: ${requestId})` : ""}`;

/** A request id as the server makes them: safe to carry in a URL and to show. */
export const REQUEST_ID = /^[A-Za-z0-9:_-]{1,64}$/;

export const errorInfo = (e: unknown): ApiErrorInfo | null => (e instanceof ApiError ? e.info : null);

/** The detail block shown (and copied) under an error. */
export const errorDetails = (i: ApiErrorInfo) =>
  `${i.request} → ${i.status} ${i.statusText}\nrequest ${i.requestId} · ${localWithOffset(i.at)}`; // local, offset marked (to match server logs)
