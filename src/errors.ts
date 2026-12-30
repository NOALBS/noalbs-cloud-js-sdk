/** An error returned by an OAuth2 endpoint (`/api/oauth/*`) or the authorize redirect. */
export class NoalbsOAuthError extends Error {
  override name = "NoalbsOAuthError";

  constructor(
    /** The OAuth2 error code, e.g. `invalid_grant`. */
    readonly error: string,
    readonly description: string | undefined,
    /** HTTP status, or `undefined` for an error carried by the authorize redirect. */
    readonly status: number | undefined,
    /** Seconds to wait before retrying, from `Retry-After`. */
    readonly retryAfter?: number,
  ) {
    super(description ? `${error}: ${description}` : error);
  }
}

/**
 * The user has to authorize the app again: there are no stored tokens, or the
 * refresh token was revoked, expired or rejected.
 */
export class NoalbsSignedOutError extends Error {
  override name = "NoalbsSignedOutError";

  constructor(message = "Not signed in", options?: ErrorOptions) {
    super(message, options);
  }
}

export function retryAfterSeconds(response: Response): number | undefined {
  const value = Number(response.headers.get("retry-after"));
  return Number.isFinite(value) && value > 0 ? value : undefined;
}
