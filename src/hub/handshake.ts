import nacl from "tweetnacl";
import { NONCE_BYTES, SIG_BYTES, verifyChallenge, verifyHello } from "../protocol/auth.js";
import { fromB64u, toB64u } from "../protocol/encoding.js";
import type { AuthFrame, HelloFrame } from "../protocol/frames.js";
import type { ReplayGuard } from "../protocol/replay.js";
import type { HubMode } from "./bind.js";
import type { Whois } from "./whois.js";

export interface AllowedPeer {
  id: string;
  signPub: Uint8Array;
  // Required in tailscale mode: the Tailscale login expected for this key.
  tailscaleLogin?: string;
}

export interface HandshakeDeps {
  mode: HubMode;
  hubId: Uint8Array;
  allow: ReadonlyMap<string, AllowedPeer>;
  helloNonces: ReplayGuard;
  // Shared by every connection of one hub: nonces of hellos between the
  // replay peek and the replay record (that is, while whois runs).
  helloInFlight: Set<string>;
  now: () => number;
  randomBytes: (n: number) => Uint8Array;
  whois?: Whois;
  remote: { address: string; port: number };
}

export const HELLO_SKEW_MS = 60_000;
// Same reasoning as SEEN_TTL_MS in receive.ts: a hello stays valid for up to
// 2 × HELLO_SKEW_MS after it's first seen.
export const HELLO_NONCE_TTL_MS = 2 * HELLO_SKEW_MS + 1000;

type State = "hello" | "checking" | "challenge" | "done" | "failed";

// Pure handshake logic, one instance per connection. Any failure moves to
// "failed" for good; the server drops the socket without replying.
export class Handshake {
  private state: State = "hello";
  private peer: AllowedPeer | undefined;
  private challenge: Uint8Array | undefined;

  constructor(private readonly deps: HandshakeDeps) {
    // A wrong-length hubId can only come from local wiring (identity file, config),
    // never from a peer, so it throws rather than failing every handshake silently.
    if (deps.hubId.length !== nacl.sign.publicKeyLength) {
      throw new RangeError("Handshake: deps.hubId must be a 32-byte sign public key");
    }
  }

  // A NaN or undefined clock silently disables both the skew check
  // (Math.abs(NaN - ts) > skew is false) and the replay guard (checkAndRemember
  // prunes every entry against a NaN "now"). Same reasoning as acceptInbound's
  // guard in receive.ts: a broken clock is a local wiring bug and must throw,
  // not fail open.
  private clock(): number {
    const now = this.deps.now();
    if (!Number.isFinite(now)) {
      throw new RangeError("Handshake: deps.now() must return a finite clock value");
    }
    return now;
  }

  async onHello(frame: HelloFrame): Promise<{ type: "challenge"; nonce: string } | null> {
    if (this.state !== "hello") return this.fail();
    this.state = "checking";
    const { deps } = this;

    const peer = deps.allow.get(frame.signPub);
    if (!peer) return this.fail();
    let nonce: Uint8Array;
    let sig: Uint8Array;
    try {
      nonce = fromB64u(frame.nonce, NONCE_BYTES);
      sig = fromB64u(frame.sig, SIG_BYTES);
    } catch {
      return this.fail();
    }
    if (!verifyHello(peer.signPub, deps.hubId, frame.ts, nonce, sig)) return this.fail();
    if (Math.abs(this.clock() - frame.ts) > HELLO_SKEW_MS) return this.fail();

    // Refuse a replayed nonce BEFORE whois, without recording it: each
    // tailscale whois is a process spawn, so a captured valid hello replayed
    // many times within its 60 s skew window must not be able to start one
    // per connection. Peeking changes nothing about what the cache records:
    // checkAndRemember() below stays the only recorder, so hellos that fail
    // whois still can't fill it. A replay sent while the first copy's whois
    // is still running isn't in the cache yet, so it's refused by the
    // in-flight set instead.
    const nonceKey = `${peer.id}:${frame.nonce}`;
    if (deps.helloInFlight.has(nonceKey) || deps.helloNonces.has(nonceKey, this.clock())) return this.fail();
    deps.helloInFlight.add(nonceKey);
    try {
      if (deps.mode === "tailscale") {
        if (!deps.whois || !peer.tailscaleLogin) return this.fail();
        let login: string | null;
        try {
          login = await deps.whois.loginFor(deps.remote.address, deps.remote.port);
        } catch {
          // whois is an availability dependency (process spawn, timeout), not a
          // security signal; a rejection fails closed the same as a null result
          // instead of escaping onHello as an unhandled rejection.
          login = null;
        }
        if (this.state !== "checking") return null;
        if (login !== peer.tailscaleLogin) return this.fail();
      }

      // Recorded last, so only fully valid hellos occupy the cache.
      if (!deps.helloNonces.checkAndRemember(nonceKey, this.clock())) return this.fail();
    } finally {
      deps.helloInFlight.delete(nonceKey);
    }

    const challenge = deps.randomBytes(NONCE_BYTES);
    if (challenge.length !== NONCE_BYTES) {
      throw new RangeError("Handshake: deps.randomBytes(32) must return 32 bytes");
    }
    this.peer = peer;
    this.challenge = challenge;
    this.state = "challenge";
    return { type: "challenge", nonce: toB64u(this.challenge) };
  }

  // Returns the authenticated peer ID, or null. The challenge is cleared either
  // way, so it can be answered at most once.
  onAuth(frame: AuthFrame): string | null {
    if (this.state !== "challenge" || !this.peer || !this.challenge) return this.fail();
    const challenge = this.challenge;
    this.challenge = undefined;
    let sig: Uint8Array;
    try {
      sig = fromB64u(frame.sig, SIG_BYTES);
    } catch {
      return this.fail();
    }
    if (!verifyChallenge(this.peer.signPub, this.deps.hubId, challenge, sig)) return this.fail();
    this.state = "done";
    return this.peer.id;
  }

  fail(): null {
    this.state = "failed";
    this.peer = undefined;
    this.challenge = undefined;
    return null;
  }
}
