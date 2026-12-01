import { HttpError } from "./errors.js";

export interface RetryOptions {
  /** Retries after the first attempt. retries: 4 means up to 5 attempts. */
  retries: number;
  baseDelayMs: number;
  maxDelayMs: number;
  isRetryable?: (error: unknown) => boolean;
  random?: () => number;
  sleep?: (ms: number) => Promise<void>;
  onRetry?: (info: { attempt: number; error: unknown; delayMs: number }) => void;
}

export const defaultRetry: RetryOptions = { retries: 4, baseDelayMs: 500, maxDelayMs: 8000 };

/** Rate limits (429), server errors (5xx), and network failures are retryable. Other 4xx are not. */
export function isRetryableError(error: unknown): boolean {
  if (error instanceof HttpError) return error.status === 429 || error.status >= 500;
  return error instanceof TypeError && error.message === "fetch failed";
}

/** Exponential backoff with full jitter: a random delay in [0, min(max, base * 2^attempt)). */
export function backoffDelay(attempt: number, baseMs: number, maxMs: number, random: () => number = Math.random): number {
  const ceiling = Math.min(maxMs, baseMs * 2 ** attempt);
  return Math.floor(random() * ceiling);
}

export async function withRetry<T>(fn: (attempt: number) => Promise<T>, opts: RetryOptions): Promise<T> {
  const isRetryable = opts.isRetryable ?? isRetryableError;
  const random = opts.random ?? Math.random;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  for (let attempt = 0; ; attempt++) {
    try {
      return await fn(attempt);
    } catch (error) {
      if (attempt >= opts.retries || !isRetryable(error)) throw error;
      // A server-provided Retry-After wins over computed backoff, capped at maxDelayMs.
      const hinted =
        error instanceof HttpError && error.retryAfterMs !== undefined
          ? Math.min(error.retryAfterMs, opts.maxDelayMs)
          : undefined;
      const delayMs = hinted ?? backoffDelay(attempt, opts.baseDelayMs, opts.maxDelayMs, random);
      opts.onRetry?.({ attempt: attempt + 1, error, delayMs });
      await sleep(delayMs);
    }
  }
}
