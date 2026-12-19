import { afterEach, expect, test, vi } from "vitest";
import { generateIdentity, peerId } from "../../src/protocol/identity.js";
import type { AllowedPeer } from "../../src/hub/handshake.js";
import { generatePath } from "../../src/hub/port.js";
import { type RunningHub, startHub } from "../../src/hub/server.js";
import { helloFrame, Probe } from "./helpers.js";

// Tailscale mode binds only inside 100.64.0.0/10, which this machine may not
// have. The rule is pinned in bind.test.ts; here it is lifted so a
// tailscale-mode hub can run on loopback.
vi.mock("../../src/hub/bind.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/hub/bind.js")>();
  return { ...real, validateBind: () => {} };
});

const host = generateIdentity("host");
const alice = generateIdentity("alice");
const hubs: RunningHub[] = [];

afterEach(async () => {
  await Promise.all(hubs.splice(0).map((h) => h.close()));
});

test("copies of one hello on two connections start one whois", async () => {
  const releases: ((login: string | null) => void)[] = [];
  const whois = { loginFor: () => new Promise<string | null>((resolve) => releases.push(resolve)) };
  const peer: AllowedPeer = { id: peerId(alice.signPub), signPub: alice.signPub, tailscaleLogin: "alice@example.com" };
  const path = generatePath();
  const hub = await startHub({
    mode: "tailscale",
    host: "127.0.0.1",
    path,
    hubId: host.signPub,
    allow: new Map([[peer.id, peer]]),
    whois,
  });
  hubs.push(hub);
  const url = `ws://127.0.0.1:${hub.port}/${path}`;
  const captured = helloFrame(alice, host.signPub);

  const first = new Probe(url);
  await first.open();
  first.send(captured);
  await vi.waitFor(() => expect(releases).toHaveLength(1));

  // Each connection gets its own Handshake; only a set shared across the hub
  // lets the second connection see that the first one's whois is running.
  const second = new Probe(url);
  await second.open();
  second.send(captured);
  await second.closed;
  expect(releases).toHaveLength(1);

  releases[0]!("alice@example.com");
  expect((await first.next()).type).toBe("challenge");
});
