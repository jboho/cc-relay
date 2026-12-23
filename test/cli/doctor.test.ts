import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { createServer, type Server } from "node:net";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { afterEach, describe, expect, test } from "vitest";
import { doctor, type DoctorDeps, GRANT_PROBE_PORTS, runChecks } from "../../src/cli/doctor.js";
import { canConnect, parseSntp, probeHub } from "../../src/cli/probe.js";
import { channel, hub } from "../../src/cli/run.js";
import { add, card, init, refresh } from "../../src/cli/setup.js";
import { loadHub, loadIdentity, loadLink, loadPeers, paths, saveHub, saveLink } from "../../src/channel/config.js";
import type { ProcLookup } from "../../src/channel/launch.js";
import { decodeCard, fingerprint } from "../../src/protocol/card.js";
import { toB64u } from "../../src/protocol/encoding.js";
import { generateIdentity } from "../../src/protocol/identity.js";
import { tempHomes } from "../channel/helpers.js";
import { fakeIo, fakeNvm } from "./helpers.js";

const nextHome = tempHomes("cli-doctor");

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function waitFor(check: () => boolean, ms = 3000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
}

function exchange(from: string, to: string): void {
  const io = fakeIo(from);
  card(io);
  const c = decodeCard(io.stdout[0] ?? "");
  expect(add(fakeIo(to), { card: io.stdout[0] ?? "", confirm: fingerprint(c.signPub, c.boxPub) })).toBe(0);
}

const launchedWith = (settings: string | null): ProcLookup => (pid) =>
  pid === 4242
    ? { ok: true, info: { ppid: 1, args: settings ? `claude --settings ${settings}` : "claude" } }
    : { ok: false, reason: `no process ${pid}` };

// Healthy defaults for everything outside the relay home. A lookup that
// succeeds but never finds claude, so the session check SKIPs rather than
// FAILs when a test doesn't care about it.
const healthy = (extra: DoctorDeps = {}): DoctorDeps => ({
  ppid: 4242,
  lookup: () => ({ ok: true, info: { ppid: 1, args: "zsh" } }),
  clockOffset: async () => 0.08,
  fileExists: () => true,
  ...extra,
});

async function pair({ startHub = true, guestAdded = true } = {}) {
  const hostHome = nextHome();
  const guestHome = nextHome();
  await init(fakeIo(hostHome), { alias: "alice", host: true, mode: "loopback" });
  await init(fakeIo(guestHome), { alias: "bob" });
  exchange(hostHome, guestHome);
  if (guestAdded) exchange(guestHome, hostHome);
  if (startHub) {
    const io = fakeIo(hostHome);
    const done = hub(io);
    cleanup.push(async () => {
      io.stop();
      await done;
    });
    await waitFor(() => io.stdout.length > 0);
  }
  return { hostHome, guestHome };
}

const byName = async (home: string, deps: DoctorDeps) =>
  Object.fromEntries((await runChecks(fakeIo(home), deps)).map((c) => [c.name, c]));

describe("doctor", () => {
  test("a healthy guest passes everything that applies, and prints one line per check", async () => {
    const { guestHome } = await pair();
    const io = fakeIo(guestHome);
    expect(await doctor(io, healthy({ lookup: launchedWith(paths(guestHome).settings) }))).toBe(0);
    expect(io.stdout.map((l) => l.split(":")[0])).toEqual([
      "PASS  home",
      "PASS  identity",
      "PASS  peers",
      "PASS  settings",
      "PASS  mcp",
      "PASS  session",
      "PASS  clock",
      "SKIP  tailscale",
      "PASS  hub",
    ]);
  });

  test("the hub probe doesn't disturb a live relay session with the same identity", async () => {
    const { guestHome } = await pair();
    const io = fakeIo(guestHome);
    const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
    const done = channel(io, { transport: serverSide, ppid: 4242, lookup: launchedWith(paths(guestHome).settings) });
    const client = new Client({ name: "t", version: "0" });
    await client.connect(clientSide);
    cleanup.push(async () => {
      io.stop();
      await done;
    });
    await waitFor(() => io.stderr.includes("cc-relay: connected to hub"));
    expect((await byName(guestHome, healthy())).hub?.status).toBe("PASS");
    const r = (await client.callTool({ name: "peers", arguments: {} })) as { content: { text: string }[] };
    expect(r.content[0]?.text).toContain("hub: ready");
  });

  test("hub failures say what to check", async () => {
    const stopped = await pair({ startHub: false });
    expect((await byName(stopped.guestHome, healthy())).hub).toMatchObject({ status: "FAIL", detail: expect.stringContaining("is cc-relay hub running") });

    const unknown = await pair({ guestAdded: false });
    expect((await byName(unknown.guestHome, healthy())).hub).toMatchObject({ status: "FAIL", detail: expect.stringContaining("allowlist") });

    const moved = await pair();
    const link = loadLink(moved.guestHome);
    if (!link) throw new Error("expected a link");
    saveLink(moved.guestHome, { ...link, path: "Z".repeat(22) });
    expect((await byName(moved.guestHome, healthy())).hub).toMatchObject({ status: "FAIL", detail: expect.stringContaining("404") });

    expect((await byName(stopped.guestHome, healthy({ probe: async () => "timeout" }))).hub).toMatchObject({
      status: "FAIL",
      detail: expect.stringContaining("client isolation"),
    });

    const unreachable = (await byName(stopped.guestHome, healthy({ probe: async () => "unreachable" }))).hub;
    expect(unreachable).toMatchObject({ status: "FAIL" });
    expect(unreachable?.detail).not.toMatch(/allowlist/i);
    expect(unreachable?.detail).not.toMatch(/clock/i);

    expect((await byName(stopped.guestHome, healthy({ probe: async () => "rejected" }))).hub).toMatchObject({
      status: "FAIL",
      detail: expect.stringContaining("hasn't restarted cc-relay hub"),
    });
  });

  test("a loopback-mode host's own timeout doesn't mention Wi-Fi client isolation", async () => {
    const { hostHome } = await pair();
    expect((await byName(hostHome, healthy({ probe: async () => "timeout" }))).hub).toMatchObject({
      status: "FAIL",
      detail: expect.stringContaining("firewall"),
    });
    const detail = (await byName(hostHome, healthy({ probe: async () => "timeout" }))).hub?.detail;
    expect(detail).not.toMatch(/client isolation/);
  });

  test("a lan-mode host's own timeout doesn't mention Wi-Fi client isolation either", async () => {
    // The host has no link.json at all (hub and link are mutually exclusive),
    // so the isolation hint must not ride in on the hub's own mode either --
    // a lan-mode host timing out on itself isn't a Wi-Fi client-isolation
    // problem, since it never left the machine over Wi-Fi to begin with.
    const { hostHome } = await pair();
    const existing = loadHub(hostHome);
    if (!existing) throw new Error("expected a hub config");
    saveHub(hostHome, { ...existing, mode: "lan" });
    const interfaces = {
      en0: [{ address: "192.168.1.25", netmask: "255.255.255.0", family: "IPv4" as const, mac: "00:00:00:00:00:00", internal: false, cidr: null }],
    };
    const detail = (await byName(hostHome, healthy({ probe: async () => "timeout", interfaces }))).hub?.detail;
    expect(detail).toContain("firewall");
    expect(detail).not.toMatch(/client isolation/);
  });

  test("the host probes its own hub", async () => {
    const { hostHome } = await pair();
    expect((await byName(hostHome, healthy())).hub?.status).toBe("PASS");
  });

  test("the session check fails a relay session launched without the settings, and skips outside claude", async () => {
    const { guestHome } = await pair({ startHub: false });
    expect((await byName(guestHome, healthy({ lookup: launchedWith(null) }))).session).toMatchObject({
      status: "FAIL",
      detail: expect.stringContaining("without --settings"),
    });
    expect((await byName(guestHome, healthy())).session?.status).toBe("SKIP");
  });

  test("the session check's FAIL detail gives a restart remedy naming the real settings path, for a bypass-flag reason", async () => {
    const { guestHome } = await pair({ startHub: false });
    const lookup: ProcLookup = (pid) =>
      pid === 4242 ? { ok: true, info: { ppid: 1, args: "claude --dangerously-skip-permissions" } } : { ok: false, reason: `no process ${pid}` };
    const detail = (await byName(guestHome, healthy({ lookup }))).session?.detail;
    expect(detail).toContain("claude was launched with --dangerously-skip-permissions");
    expect(detail).toContain(`claude --settings ${paths(guestHome).settings} and no bypass flags`);
    expect(detail).toContain("claude-relay alias from cc-relay init");
  });

  test("the session check's FAIL detail gives the same remedy for a missing ask rule, not just a missing --settings", async () => {
    const { guestHome } = await pair({ startHub: false });
    const p = paths(guestHome).settings;
    writeFileSync(p, JSON.stringify({ permissions: { allow: ["mcp__cc-relay__send"] } }));
    const detail = (await byName(guestHome, healthy({ lookup: launchedWith(p) }))).session?.detail;
    expect(detail).toContain("lacks permissions.ask");
    expect(detail).toContain(`claude --settings ${p} and no bypass flags`);
  });

  test("a process-lookup failure fails the session check, distinct from being outside claude", async () => {
    const { guestHome } = await pair({ startHub: false });
    expect((await byName(guestHome, healthy({ lookup: () => ({ ok: false, reason: "ps timed out" }) }))).session).toMatchObject({
      status: "FAIL",
      detail: "could not inspect process 4242: ps timed out",
    });
  });

  test("settings without the ask rule fail; without the bypass lock they warn", async () => {
    const { guestHome } = await pair({ startHub: false });
    const p = paths(guestHome).settings;
    writeFileSync(p, JSON.stringify({ permissions: { ask: ["mcp__cc-relay__send"] } }));
    expect((await byName(guestHome, healthy())).settings?.status).toBe("WARN");
    writeFileSync(p, JSON.stringify({ permissions: { allow: ["mcp__cc-relay__send"] } }));
    expect((await byName(guestHome, healthy())).settings).toMatchObject({ status: "FAIL", detail: expect.stringContaining("permissions.ask") });
  });

  test("an mcp config pointing at a missing cli fails", async () => {
    const { guestHome } = await pair({ startHub: false });
    const cli = JSON.parse(readFileSync(paths(guestHome).mcp, "utf8")).mcpServers["cc-relay"].args[0];
    const checks = await byName(guestHome, healthy({ fileExists: (f) => f !== cli }));
    expect(checks.mcp).toMatchObject({ status: "FAIL", detail: expect.stringContaining("run cc-relay init --refresh") });
  });

  test("a missing node from an nvm version folder says nvm removed it", async () => {
    const { guestHome } = await pair({ startHub: false });
    const gone = "/Users/you/.nvm/versions/node/v22.13.1/bin/node";
    const p = paths(guestHome).mcp;
    const mcp = JSON.parse(readFileSync(p, "utf8"));
    mcp.mcpServers["cc-relay"].command = gone;
    writeFileSync(p, JSON.stringify(mcp));
    const checks = await byName(guestHome, healthy({ fileExists: (f) => f !== gone }));
    expect(checks.mcp).toMatchObject({ status: "FAIL", detail: expect.stringMatching(/nvm removed that version.*cc-relay init --refresh/) });
  });

  test("a node path nvm can remove later is a warning", async () => {
    const { guestHome } = await pair({ startHub: false });
    const [node] = fakeNvm(`${guestHome}-nvm`, ["v22.23.3"]);
    const p = paths(guestHome).mcp;
    const mcp = JSON.parse(readFileSync(p, "utf8"));
    mcp.mcpServers["cc-relay"].command = node;
    writeFileSync(p, JSON.stringify(mcp));
    expect((await byName(guestHome, healthy())).mcp).toMatchObject({
      status: "WARN",
      detail: expect.stringMatching(/stops working when nvm removes .*cc-relay init --refresh/),
    });
  });

  test("an mcp config that starts another copy of cc-relay is a warning", async () => {
    const { guestHome } = await pair({ startHub: false });
    const p = paths(guestHome).mcp;
    const mcp = JSON.parse(readFileSync(p, "utf8"));
    mcp.mcpServers["cc-relay"].args[0] = "/old/clone/dist/cli.js";
    writeFileSync(p, JSON.stringify(mcp));
    expect((await byName(guestHome, healthy())).mcp).toMatchObject({
      status: "WARN",
      detail: expect.stringMatching(/launches \/old\/clone\/dist\/cli\.js channel, not this install \(\/opt\/cc-relay\/dist\/cli\.js\); .*cc-relay init --refresh/),
    });
  });

  test("before init, the mcp line doesn't suggest init --refresh, which would refuse", async () => {
    const mcp = (await byName(nextHome(), healthy())).mcp;
    expect(mcp?.status).toBe("FAIL");
    expect(mcp?.detail).not.toContain("--refresh");
  });

  test.each(["{", "[]", "null", '{"mcpServers":[]}', '{"mcpServers":"x"}'])("an mcp config init --refresh won't overwrite says to move it aside: %s", async (content) => {
    const { guestHome } = await pair({ startHub: false });
    writeFileSync(paths(guestHome).mcp, content);
    expect((await byName(guestHome, healthy())).mcp).toMatchObject({
      status: "FAIL",
      detail: expect.stringContaining("move it aside, then run cc-relay init --refresh"),
    });
  });

  describe("an mcp config that starts nvm's newest node", () => {
    const CLI = "/opt/cc-relay/dist/cli.js";
    type Entry = { command: string; args: string[]; env: Record<string, string> };
    const mcpCheck = async (change: (e: Entry, nvm: string) => void = () => {}) => {
      const { guestHome } = await pair({ startHub: false });
      const nvm = `${guestHome}-nvm`;
      const [node] = fakeNvm(nvm, ["v22.9.0", "v22.23.3", "v24.15.0"]);
      expect(refresh({ ...fakeIo(guestHome), nodePath: node ?? "" })).toBe(0);
      const p = paths(guestHome).mcp;
      const mcp = JSON.parse(readFileSync(p, "utf8"));
      change(mcp.mcpServers["cc-relay"], nvm);
      writeFileSync(p, JSON.stringify(mcp));
      return (await byName(guestHome, healthy())).mcp;
    };

    test("passes as init --refresh writes it, and names the node that starts", async () => {
      expect(await mcpCheck()).toMatchObject({ status: "PASS", detail: `launches ${CLI} channel with nvm's newest Node 22 (22.23.3)` });
    });

    test("warns when it starts another copy of cc-relay", async () => {
      const mcp = await mcpCheck((e) => (e.args[4] = "/old/clone/dist/cli.js"));
      expect(mcp).toMatchObject({ status: "WARN", detail: expect.stringMatching(/not this install .*cc-relay init --refresh/) });
    });

    test.each<[string, (e: Entry, nvm: string) => void, RegExp]>([
      ["a major nvm doesn't have", (e, nvm) => (e.args[3] = `${nvm}/versions/node/v20.`), /nvm has no Node 20 installed; .*cc-relay init --refresh/],
      ["a node that won't run", (_, nvm) => writeFileSync(`${nvm}/versions/node/v22.23.3/bin/node`, "#!/bin/sh\necho one >&2\necho two >&2\nexit 1\n"), /newest Node 22 doesn't start: one two; reinstall that version, or remove it with nvm uninstall$/],
      ["an edited script", (e) => (e.args[1] = "exec node"), /start script isn't the one this cc-relay writes.*cc-relay init --refresh/],
      ["an extra argument", (e) => e.args.push("--x"), /args must end with <cli>, "channel"/],
    ])("fails with %s", async (_, change, detail) => {
      expect(await mcpCheck(change)).toMatchObject({ status: "FAIL", detail: expect.stringMatching(detail) });
    });
  });

  test.each([
    [0.5, "PASS"],
    [-12, "WARN"],
    [95, "FAIL"],
    [null, "WARN"],
  ] as const)("a clock offset of %s s is %s", async (offset, status) => {
    const { guestHome } = await pair({ startHub: false });
    expect((await byName(guestHome, healthy({ clockOffset: async () => offset }))).clock?.status).toBe(status);
  });

  test("a reserved alias left in peers.json by hand warns by name with the fix, and the file still loads", async () => {
    const { guestHome } = await pair({ startHub: false });
    const p = paths(guestHome).peers;
    const raw = JSON.parse(readFileSync(p, "utf8"));
    raw.peers[0].alias = "claude";
    writeFileSync(p, JSON.stringify(raw));
    // Loading must be unchanged: the file still parses and resolves.
    expect(loadPeers(guestHome, loadIdentity(guestHome))).toHaveLength(1);
    const checks = await byName(guestHome, healthy({ probe: async () => "ok" }));
    expect(checks.peers).toMatchObject({
      status: "WARN",
      detail:
        "1: claude; reserved alias: claude; run cc-relay remove claude, then add that peer again from a new card with another alias",
    });
    expect(checks.hub?.status).toBe("PASS");
  });

  test("every reserved alias is named, and only those, when several are in the file", async () => {
    const { guestHome } = await pair({ startHub: false });
    const a = generateIdentity("x");
    const b = generateIdentity("y");
    const p = paths(guestHome).peers;
    const raw = JSON.parse(readFileSync(p, "utf8"));
    raw.peers.push(
      { alias: "user", signPub: toB64u(a.signPub), boxPub: toB64u(a.boxPub) },
      { alias: "claude", signPub: toB64u(b.signPub), boxPub: toB64u(b.boxPub) },
    );
    writeFileSync(p, JSON.stringify(raw));
    const checks = await byName(guestHome, healthy());
    expect(checks.peers).toMatchObject({
      status: "WARN",
      detail:
        "3: alice, user, claude; reserved aliases: user, claude; run cc-relay remove user, cc-relay remove claude, then add those peers again from a new card with another alias",
    });
  });

  test("a readable home or a missing identity fails, and later checks skip instead of crashing", async () => {
    const { guestHome } = await pair({ startHub: false });
    chmodSync(guestHome, 0o755);
    expect((await byName(guestHome, healthy())).home?.status).toBe("FAIL");
    chmodSync(guestHome, 0o700);

    const empty = nextHome();
    const io = fakeIo(empty);
    expect(await doctor(io, healthy())).toBe(1);
    const checks = await byName(empty, healthy());
    expect(checks.identity?.status).toBe("FAIL");
    expect(checks.peers?.status).toBe("SKIP");
    expect(checks.hub?.status).toBe("SKIP");
  });

  describe("a guest linked over tailscale", () => {
    async function tailscaleGuest() {
      const { guestHome } = await pair({ startHub: false });
      const link = loadLink(guestHome);
      if (!link) throw new Error("expected a link");
      saveLink(guestHome, { ...link, via: "tailscale", host: "100.64.0.7" });
      return guestHome;
    }
    const ok = { tailscale: async () => ({ bin: "/opt/homebrew/bin/tailscale", version: "1.90.0" }), probe: async () => "ok" as const };

    test("passes when only the hub port is reachable", async () => {
      const home = await tailscaleGuest();
      const tried: number[] = [];
      const checks = await byName(home, healthy({ ...ok, connectable: async (_h, port) => (tried.push(port), false) }));
      expect(tried).toEqual([...GRANT_PROBE_PORTS]);
      expect(checks.tailscale?.status).toBe("PASS");
      expect(checks.grant?.status).toBe("PASS");
    });

    test("fails when the grant also exposes other services", async () => {
      const home = await tailscaleGuest();
      const checks = await byName(home, healthy({ ...ok, connectable: async (_h, port) => port === 22 || port === 5900 }));
      expect(checks.grant).toMatchObject({ status: "FAIL", detail: expect.stringContaining("22, 5900") });
    });

    test("fails when the tailscale binary can't be found", async () => {
      const home = await tailscaleGuest();
      const checks = await byName(home, healthy({ ...ok, connectable: async () => false, tailscale: async () => { throw new Error("no tailscale binary"); } }));
      expect(checks.tailscale).toMatchObject({ status: "FAIL", detail: "no tailscale binary" });
    });

    test("skips rather than PASS when the host can't be reached at all", async () => {
      const home = await tailscaleGuest();
      const tried: number[] = [];
      const checks = await byName(
        home,
        healthy({ ...ok, probe: async () => "timeout" as const, connectable: async (_h, port) => (tried.push(port), false) }),
      );
      expect(checks.grant).toMatchObject({ status: "SKIP", detail: expect.stringContaining("could not reach") });
      expect(tried).toEqual([]);
    });

    test("skips rather than PASS on an unmapped socket error too", async () => {
      const home = await tailscaleGuest();
      const tried: number[] = [];
      const checks = await byName(
        home,
        healthy({ ...ok, probe: async () => "unreachable" as const, connectable: async (_h, port) => (tried.push(port), false) }),
      );
      expect(checks.grant).toMatchObject({ status: "SKIP", detail: expect.stringContaining("could not reach") });
      expect(tried).toEqual([]);
    });

    test("a timeout over tailscale mentions the firewall but not Wi-Fi client isolation", async () => {
      const home = await tailscaleGuest();
      const checks = await byName(home, healthy({ ...ok, probe: async () => "timeout" as const, connectable: async () => false }));
      expect(checks.hub).toMatchObject({ status: "FAIL", detail: expect.stringContaining("firewall") });
      expect(checks.hub?.detail).not.toMatch(/client isolation/);
    });

    test("excludes the hub's own port from the grant probe", async () => {
      const home = await tailscaleGuest();
      const link = loadLink(home);
      if (!link) throw new Error("expected a link");
      saveLink(home, { ...link, port: 8080 });
      const tried: number[] = [];
      const checks = await byName(home, healthy({ ...ok, connectable: async (_h, port) => (tried.push(port), false) }));
      expect(tried).not.toContain(8080);
      expect(checks.grant?.status).toBe("PASS");
    });
  });
});

describe("probe helpers", () => {
  test("parseSntp reads the offset from sntp's first line", () => {
    expect(parseSntp("+0.077707 +/- 0.037125 time.apple.com 17.253.4.45\n")).toBeCloseTo(0.077707);
    expect(parseSntp("-61.5 +/- 0.1 time.apple.com 17.253.4.45")).toBe(-61.5);
    expect(parseSntp("sntp: Exchange failed: DNS lookup failure\n")).toBeNull();
  });

  test("probeHub times out against a socket that never answers, and closes its connection", async () => {
    let closed = false;
    // resume() so the server reads, and so sees the probe's FIN.
    const silent: Server = createServer((s) => s.resume().on("close", () => (closed = true)));
    await new Promise<void>((r) => silent.listen(0, "127.0.0.1", r));
    cleanup.push(() => new Promise((r) => silent.close(r)));
    const port = (silent.address() as { port: number }).port;
    const self = generateIdentity("x");
    expect(await probeHub(`ws://127.0.0.1:${port}/${"P".repeat(22)}`, self.signPub, self, 200)).toBe("timeout");
    await waitFor(() => closed);
  });

  test("probeHub reports an unresolvable host", async () => {
    const self = generateIdentity("x");
    expect(await probeHub(`ws://cc-relay-test.invalid:1/${"P".repeat(22)}`, self.signPub, self, 3000)).toBe("unresolved");
  });

  test("probeHub reports a real protocol rejection as \"rejected\", not \"unreachable\"", async () => {
    // A plain net.Server that destroys the socket races between an 'error' and a
    // 'close' event; an HTTP 500 on the upgrade request is a deterministic way to
    // exercise the same "the host answered, but not with a challenge" path.
    const rejecting: HttpServer = createHttpServer((_req, res) => {
      res.writeHead(500);
      res.end();
    });
    await new Promise<void>((r) => rejecting.listen(0, "127.0.0.1", r));
    cleanup.push(() => new Promise((r) => rejecting.close(r)));
    const port = (rejecting.address() as { port: number }).port;
    const self = generateIdentity("x");
    expect(await probeHub(`ws://127.0.0.1:${port}/${"P".repeat(22)}`, self.signPub, self, 3000)).toBe("rejected");
  });

  // Port 0 gives EADDRNOTAVAIL on macOS (cc-relay's platform); Linux refuses
  // instead (ECONNREFUSED), which probeHub correctly reports as "refused".
  test.skipIf(process.platform !== "darwin")("probeHub reports an unmapped socket error as unreachable, not rejected", async () => {
    const self = generateIdentity("x");
    expect(await probeHub(`ws://127.0.0.1:0/${"P".repeat(22)}`, self.signPub, self, 1000)).toBe("unreachable");
  });

  test("canConnect tells an open port from a closed one", async () => {
    const open: Server = createServer((s) => s.destroy());
    await new Promise<void>((r) => open.listen(0, "127.0.0.1", r));
    const port = (open.address() as { port: number }).port;
    expect(await canConnect("127.0.0.1", port, 500)).toBe(true);
    await new Promise((r) => open.close(r));
    expect(await canConnect("127.0.0.1", port, 500)).toBe(false);
  });
});
