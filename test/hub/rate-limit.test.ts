import { describe, expect, test } from "vitest";
import { ConnectionRateLimiter } from "../../src/hub/rate-limit.js";

const T = 1_790_000_000_000;

describe("ConnectionRateLimiter", () => {
  test("admits up to the limit from one address, then refuses", () => {
    const limiter = new ConnectionRateLimiter(3, 1000);
    expect([1, 2, 3, 4].map((i) => limiter.admit("10.0.0.1", T + i))).toEqual([true, true, true, false]);
  });

  test("counts each address on its own", () => {
    const limiter = new ConnectionRateLimiter(2, 1000);
    expect(limiter.admit("10.0.0.1", T)).toBe(true);
    expect(limiter.admit("10.0.0.1", T)).toBe(true);
    expect(limiter.admit("10.0.0.1", T)).toBe(false);
    expect(limiter.admit("10.0.0.2", T)).toBe(true);
    expect(limiter.admit("10.0.0.2", T)).toBe(true);
    expect(limiter.admit("10.0.0.2", T)).toBe(false);
  });

  test("the window slides: each arrival frees its place once it is windowMs old", () => {
    const limiter = new ConnectionRateLimiter(2, 1000);
    expect(limiter.admit("a", T)).toBe(true);
    expect(limiter.admit("a", T + 500)).toBe(true);
    expect(limiter.admit("a", T + 999)).toBe(false);
    // The first arrival is now exactly windowMs old and out; the second isn't.
    expect(limiter.admit("a", T + 1000)).toBe(true);
    expect(limiter.admit("a", T + 1000)).toBe(false);
  });

  test("refused attempts don't count, so a flooding address gets back in once its admitted ones age out", () => {
    const limiter = new ConnectionRateLimiter(1, 1000);
    expect(limiter.admit("a", T)).toBe(true);
    for (let i = 1; i < 1000; i += 10) expect(limiter.admit("a", T + i)).toBe(false);
    expect(limiter.admit("a", T + 1000)).toBe(true);
  });

  test("a clock that steps back doesn't lock an address out until it catches up", () => {
    const limiter = new ConnectionRateLimiter(2, 1000);
    expect(limiter.admit("a", T)).toBe(true);
    expect(limiter.admit("a", T)).toBe(true);
    expect(limiter.admit("a", T - 3_600_000)).toBe(true);
    // Back at the real time, the address gets its full limit again.
    expect(limiter.admit("a", T + 1)).toBe(true);
    expect(limiter.admit("a", T + 1)).toBe(true);
    expect(limiter.admit("a", T + 1)).toBe(false);
  });

  test("a non-finite clock refuses instead of throwing or letting everything through", () => {
    const limiter = new ConnectionRateLimiter(5, 1000);
    expect(limiter.admit("a", Number.NaN)).toBe(false);
    expect(limiter.admit("a", Number.POSITIVE_INFINITY)).toBe(false);
    expect(limiter.trackedAddresses).toBe(0);
  });

  test("past sweepAbove addresses, quiet ones are swept and ones inside the window kept", () => {
    const limiter = new ConnectionRateLimiter(1, 1000, 3);
    for (const a of ["q1", "q2", "q3"]) limiter.admit(a, T);
    limiter.admit("busy", T + 500);
    expect(limiter.trackedAddresses).toBe(4);
    // At T + 1200 the three quiet addresses are out of the window; "busy" is not.
    expect(limiter.admit("new", T + 1200)).toBe(true);
    expect(limiter.trackedAddresses).toBe(2);
    expect(limiter.admit("busy", T + 1200)).toBe(false);
  });

  test("the sweep runs at most once per window", () => {
    const limiter = new ConnectionRateLimiter(1, 1000, 1);
    limiter.admit("q1", T);
    limiter.admit("q2", T + 500);
    // Sweeps: q1 is out of the window, q2 is not.
    limiter.admit("s", T + 1000);
    expect(limiter.trackedAddresses).toBe(2);
    // q2 has now left the window too, but the last sweep was under a window ago.
    limiter.admit("t", T + 1600);
    expect(limiter.trackedAddresses).toBe(3);
    // A window after the last sweep: q2 and s go, t stays.
    limiter.admit("u", T + 2000);
    expect(limiter.trackedAddresses).toBe(2);
  });

  test("rejects a malformed limit or window", () => {
    for (const [max, win] of [
      [0, 1000],
      [-1, 1000],
      [1.5, 1000],
      [1, 0],
      [1, Number.NaN],
    ] as const) {
      expect(() => new ConnectionRateLimiter(max, win)).toThrow(RangeError);
    }
    expect(() => new ConnectionRateLimiter(1, 1000, Number.NaN)).toThrow(RangeError);
    expect(() => new ConnectionRateLimiter(1, 1000, -1)).toThrow(RangeError);
  });
});
