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

  constructor(
    private readonly maxPerWindow: number,
    private readonly windowMs: number,
    // Past this many tracked addresses, every admit sweeps out the addresses
    // with no arrival left in the window. Addresses still inside it are never
    // dropped, since forgetting one would reset its count; the hub's networks
    // (loopback, one LAN, one tailnet) hold far fewer hosts than this.
    private readonly sweepAbove = 10_000,
  ) {
    if (!Number.isInteger(maxPerWindow) || maxPerWindow < 1) {
      throw new RangeError("startHub: opts.maxConnectionsPerWindow must be an integer >= 1");
    }
    if (!Number.isInteger(windowMs) || windowMs < 1) {
      throw new RangeError("startHub: opts.connectionWindowMs must be an integer >= 1");
    }
  }

  // Whether a new connection from `address` may proceed, recording it if so.
  admit(address: string, now: number): boolean {
    // A broken clock is a local wiring bug. Refusing fails closed without
    // throwing inside the hub's upgrade handler, where a throw would take the
    // whole hub down.
    if (!Number.isFinite(now)) return false;
    if (this.arrivals.size > this.sweepAbove) {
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
  // an address out until the clock catches up.
  private inWindow(t: number, now: number): boolean {
    return t <= now && now - t < this.windowMs;
  }
}
