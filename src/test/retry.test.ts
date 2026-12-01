import { test } from "node:test";
import assert from "node:assert/strict";
import { HttpError } from "../errors.js";
import { backoffDelay, isRetryableError, withRetry } from "../retry.js";

const opts = (overrides = {}) => ({
  retries: 3,
  baseDelayMs: 100,
  maxDelayMs: 1000,
  sleep: async () => {},
  random: () => 1,
  ...overrides,
});

test("retries injected 503s and then succeeds", async () => {
  let calls = 0;
  const retries: number[] = [];
  const result = await withRetry(async () => {
    calls++;
    if (calls <= 2) throw new HttpError(503, "overloaded");
    return "ok";
  }, opts({ onRetry: ({ attempt }: { attempt: number }) => retries.push(attempt) }));
  assert.equal(result, "ok");
  assert.equal(calls, 3);
  assert.deepEqual(retries, [1, 2]);
});

test("gives up after the retry budget is spent", async () => {
  let calls = 0;
  await assert.rejects(
    withRetry(async () => {
      calls++;
      throw new HttpError(429, "rate limited");
    }, opts({ retries: 2 })),
    /rate limited/,
  );
  assert.equal(calls, 3, "1 attempt + 2 retries");
});

test("does not retry non-retryable client errors", async () => {
  let calls = 0;
  await assert.rejects(
    withRetry(async () => {
      calls++;
      throw new HttpError(400, "bad request");
    }, opts()),
  );
  assert.equal(calls, 1);
});

test("honors Retry-After over computed backoff, capped at maxDelayMs", async () => {
  const delays: number[] = [];
  let calls = 0;
  await withRetry(async () => {
    calls++;
    if (calls === 1) throw new HttpError(429, "slow down", 5000);
    return "ok";
  }, opts({ maxDelayMs: 1000, onRetry: ({ delayMs }: { delayMs: number }) => delays.push(delayMs) }));
  assert.deepEqual(delays, [1000]);
});

test("backoff ceiling doubles per attempt and is capped", () => {
  const max = () => 0.999999;
  assert.equal(backoffDelay(0, 100, 1000, max), 99);
  assert.equal(backoffDelay(1, 100, 1000, max), 199);
  assert.equal(backoffDelay(5, 100, 1000, max), 999);
});

test("network failures are retryable, programmer errors are not", () => {
  assert.equal(isRetryableError(new TypeError("fetch failed")), true);
  assert.equal(isRetryableError(new TypeError("cannot read properties of undefined")), false);
  assert.equal(isRetryableError(new HttpError(500, "x")), true);
  assert.equal(isRetryableError(new HttpError(404, "x")), false);
});
