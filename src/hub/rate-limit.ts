// Per-remote-address limit on how fast new connections arrive. The hub's
// pending cap bounds how many unauthenticated connections exist at once, not
// how fast they come: anyone holding a peer's card can open connections that
// name it with a bad signature as fast as the hub accepts them, and each costs
// a signature check (~3 ms on the hub's only thread). In tailscale mode a
// captured valid hello replayed within its skew window also costs a
// `tailscale whois` process spawn.
//
// Sliding window over arrival times. Only admitted arrivals are counted, so a
// flooding address gets back in as soon as its admitted ones age out, however
// long it keeps trying.
export class ConnectionRateLimiter {
  private readonly arrivals = new Map<string, number[]>();
  private lastSweep = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly maxPerWindow: number,
    private readonly windowMs: number,
    // Past this many tracked addresses, admit sweeps out the addresses with no
    // arrival left in the window, at most once per window so the scan doesn't
    // run on every connection. Addresses still inside the window are never
    // dropped, since forgetting one would reset its count, so the map holds at
    // most every address seen in the last two windows; the hub's networks
    // (loopback, one LAN, one tailnet) hold far fewer hosts than this.
    private readonly sweepAbove = 10_000,
  ) {
    if (!Number.isInteger(maxPerWindow) || maxPerWindow < 1) {
      throw new RangeError("ConnectionRateLimiter: maxPerWindow must be an integer >= 1");
    }
    if (!Number.isInteger(windowMs) || windowMs < 1) {
      throw new RangeError("ConnectionRateLimiter: windowMs must be an integer >= 1");
    }
    if (!Number.isInteger(sweepAbove) || sweepAbove < 0) {
      throw new RangeError("ConnectionRateLimiter: sweepAbove must be an integer >= 0");
    }
  }

  // Whether a new connection from `address` may proceed, recording it if so.
  admit(address: string, now: number): boolean {
    // A broken clock is a local wiring bug. Refusing fails closed without
    // throwing inside the hub's upgrade handler, where a throw would take the
    // whole hub down. startHub refuses a broken clock at startup; one that
    // breaks later shows up as a hub that turns every connection away.
    if (!Number.isFinite(now)) return false;
    if (this.arrivals.size > this.sweepAbove && !this.inWindow(this.lastSweep, now)) {
      this.lastSweep = now;
      for (const [a, times] of this.arrivals) {
        if (!times.some((t) => this.inWindow(t, now))) this.arrivals.delete(a);
      }
    }
    const recent = (this.arrivals.get(address) ?? []).filter((t) => this.inWindow(t, now));
    if (recent.length >= this.maxPerWindow) {
      this.arrivals.set(address, recent);
      return false;
    }
    recent.push(now);
    this.arrivals.set(address, recent);
    return true;
  }

  get trackedAddresses(): number {
    return this.arrivals.size;
  }

  // An arrival stamped later than now means the clock stepped back (VM
  // resume, a manual set); it counts as expired, so a clock step can't lock
  // an address out until the clock catches up. The cost: a clock that steps
  // back and forward again forgets the arrivals before the step, so each
  // address can get one extra window's worth of connections.
  private inWindow(t: number, now: number): boolean {
    return t <= now && now - t < this.windowMs;
  }
}
