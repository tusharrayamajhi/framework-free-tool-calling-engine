// An HTTP failure from a provider. retryAfterMs comes from the Retry-After header when present.
export class HttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "HttpError";
  }
}
