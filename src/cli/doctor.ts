import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { type HubMode } from "../hub/bind.js";
import { type Interfaces, resolveBindHost } from "../hub/netif.js";
import { resolveTailscale, type ResolvedTailscale } from "../hub/tailscale.js";
import {
  checkPrivate,
  type HubConfig,
  type LinkConfig,
  loadHub,
  loadIdentity,
  loadLink,
  loadPeers,
  paths,
  relayHome,
  resolveEndpoint,
  type StoredPeer,
} from "../channel/config.js";
import { checkLaunch, findClaudeArgv, type ProcLookup } from "../channel/launch.js";
import { fingerprint } from "../protocol/card.js";
import { isReservedAlias, type Identity } from "../protocol/identity.js";
import type { Io } from "./io.js";
import { isNvmNode, parseNvmLaunch } from "./node-launch.js";
import { canConnect, probeHub, type ProbeOutcome, sntpOffset } from "./probe.js";
import { readMcp } from "./setup.js";
import { shellQuote } from "../shell-quote.js";

export type Status = "PASS" | "WARN" | "FAIL" | "SKIP";

export interface Check {
  status: Status;
  name: string;
  detail: string;
}

export interface DoctorDeps {
  ppid?: number;
  lookup?: ProcLookup;
  clockOffset?: () => Promise<number | null>;
  tailscale?: () => Promise<ResolvedTailscale>;
  probe?: (url: string, hubId: Uint8Array, self: Identity) => Promise<ProbeOutcome>;
  connectable?: (host: string, port: number, timeoutMs: number) => Promise<boolean>;
  interfaces?: Interfaces;
  fileExists?: (path: string) => boolean;
}

export const CLOCK_WARN_S = 5;
// Matches the hub's HELLO_SKEW_MS: past this, every hello is rejected.
export const CLOCK_FAIL_S = 60;
// Services a Tailscale grant scoped to the hub's port must not expose:
// ssh, smb, afp, Apple Remote Desktop, vnc, and a common dev server.
export const GRANT_PROBE_PORTS = [22, 445, 548, 3283, 5900, 8080] as const;
const GRANT_PROBE_TIMEOUT_MS = 1500;

const PROBE_DETAIL: Record<Exclude<ProbeOutcome, "ok" | "unreachable" | "timeout">, string> = {
  refused: "connection refused: is cc-relay hub running on the host?",
  unresolved: "the hub's host name doesn't resolve on this network",
  notfound: "the hub answered 404: the path is wrong, so re-add the host's current card",
  rejected: "the hub closed the connection: this machine isn't on its allowlist, the clocks differ by over 60 s, the host hasn't restarted cc-relay hub since adding you, or the Tailscale login doesn't match",
};

// Wi-Fi client isolation only applies to a lan link; a tailscale or loopback
// link's timeout has nothing to do with the Wi-Fi network, so mentioning it
// there would send the operator checking the wrong thing. A host probing its
// own hub has no link at all (hub and link are mutually exclusive), so it
// falls to the no-hint branch regardless of the hub's own mode -- a lan-mode
// host isn't reaching itself over Wi-Fi client isolation, so the hint would
// send it looking in the wrong place too.
function timeoutDetail(via: LinkConfig["via"] | HubMode | undefined): string {
  return via === "lan"
    ? "no answer: check the Wi-Fi allows device-to-device traffic (client isolation), the host's firewall, and that the host is awake"
    : "no answer: check the host's firewall, and that the host is awake";
}

const errMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));

export async function runChecks(io: Io, deps: DoctorDeps = {}): Promise<Check[]> {
  const checks: Check[] = [];
  const add = (status: Status, name: string, detail: string) => checks.push({ status, name, detail });
  const home = relayHome(io.env);
  const p = paths(home);
  const fileExists = deps.fileExists ?? existsSync;

  try {
    checkPrivate(home, "relay home");
    add("PASS", "home", `${home} is private`);
  } catch (err) {
    add("FAIL", "home", errMessage(err));
  }

  let self: Identity | undefined;
  try {
    self = loadIdentity(home);
    add("PASS", "identity", `${self.alias}  ${fingerprint(self.signPub, self.boxPub)}`);
  } catch (err) {
    add("FAIL", "identity", errMessage(err));
  }

  let peers: StoredPeer[] | undefined;
  if (self) {
    try {
      peers = loadPeers(home, self);
      if (peers.length === 0) add("WARN", "peers", "no peers yet: add a card with cc-relay add");
      else {
        // loadPeers still accepts a reserved alias so a file that predates the
        // rule keeps working, but a peer shown as "claude" or "user" in its
        // channel tag could pass as the assistant or the user, so warn here.
        const list = `${peers.length}: ${peers.map((x) => x.alias).join(", ")}`;
        const reserved = peers.filter((p) => isReservedAlias(p.alias)).map((p) => p.alias);
        if (reserved.length === 0) add("PASS", "peers", list);
        else {
          const one = reserved.length === 1;
          const label = one ? "reserved alias" : "reserved aliases";
          const removes = reserved.map((a) => `cc-relay remove ${a}`).join(", ");
          const them = one ? "that peer" : "those peers";
          add(
            "WARN",
            "peers",
            `${list}; ${label}: ${reserved.join(", ")}; run ${removes}, then add ${them} again from a new card with another alias`,
          );
        }
      }
    } catch (err) {
      add("FAIL", "peers", errMessage(err));
    }
  } else {
    add("SKIP", "peers", "needs a valid identity");
  }

  const settings = checkLaunch(["claude", "--settings", p.settings]);
  if (!settings.ok) {
    add("FAIL", "settings", settings.reason);
  } else {
    try {
      const parsed = JSON.parse(readFileSync(p.settings, "utf8"));
      if (parsed.permissions?.disableBypassPermissionsMode !== "disable") {
        add("WARN", "settings", `asks before every send, but ${p.settings} doesn't set permissions.disableBypassPermissionsMode to "disable"`);
      } else {
        add("PASS", "settings", "asks before every send, and bypass mode is disabled");
      }
    } catch (err) {
      add("FAIL", "settings", errMessage(err));
    }
  }

  checks.push(checkMcp(io, home, fileExists));

  const argv = findClaudeArgv(deps.ppid ?? process.ppid, deps.lookup);
  if (!argv.ok) {
    if (argv.kind === "no-ancestor") {
      add("SKIP", "session", "not run from a claude session; to check a relay session's launch flags, run `! cc-relay doctor` inside it");
    } else {
      add("FAIL", "session", argv.reason);
    }
  } else {
    const launch = checkLaunch(argv.argv);
    if (launch.ok) add("PASS", "session", `this session asks before every send (${launch.settings})`);
    else {
      add(
        "FAIL",
        "session",
        `${launch.reason}; send is blocked in this session. Restart it with the claude-relay alias from cc-relay init, or with claude --settings ${shellQuote(p.settings)} and no bypass flags`,
      );
    }
  }

  const offset = await (deps.clockOffset ?? sntpOffset)();
  if (offset === null) add("WARN", "clock", `couldn't reach a time server; the hub rejects clocks more than ${CLOCK_FAIL_S} s apart`);
  else if (Math.abs(offset) > CLOCK_FAIL_S) add("FAIL", "clock", `off by ${offset.toFixed(1)} s; the hub will reject this machine. Turn on Set time automatically`);
  else if (Math.abs(offset) > CLOCK_WARN_S) add("WARN", "clock", `off by ${offset.toFixed(1)} s; turn on Set time automatically`);
  else add("PASS", "clock", `off by ${offset.toFixed(3)} s`);

  let hub: HubConfig | undefined;
  let link: LinkConfig | undefined;
  try {
    hub = loadHub(home);
    link = loadLink(home);
  } catch (err) {
    add("FAIL", "hub", errMessage(err));
    return checks;
  }

  if (hub?.mode === "tailscale" || link?.via === "tailscale") {
    try {
      const ts = await (deps.tailscale ?? (() => resolveTailscale()))();
      add("PASS", "tailscale", `${ts.bin} (${ts.version})`);
    } catch (err) {
      add("FAIL", "tailscale", errMessage(err));
    }
  } else {
    add("SKIP", "tailscale", "this machine doesn't use Tailscale");
  }

  if (!self || !peers) {
    add("SKIP", "hub", "needs a valid identity and peers file");
    return checks;
  }
  let endpoint;
  try {
    endpoint = resolveEndpoint(home, self, peers, (mode, iface) =>
      resolveBindHost(mode, {
        ...(iface !== undefined ? { iface } : {}),
        ...(deps.interfaces ? { interfaces: deps.interfaces } : {}),
      }),
    );
  } catch (err) {
    add("FAIL", "hub", errMessage(err));
    return checks;
  }
  const outcome = await (deps.probe ?? probeHub)(endpoint.url, endpoint.hubId, self);
  if (outcome === "ok") add("PASS", "hub", `${endpoint.url.replace(/\/[^/]*$/, "/…")} accepted this machine's hello`);
  else if (outcome === "unreachable") {
    // No error text survives past probeHub's ProbeOutcome return type, so this stays
    // generic rather than carrying the raw socket error (EHOSTDOWN, EPERM, ...).
    // resolveEndpoint only ever builds a ws:// URL today, so wss support here
    // has no reachable call path to test; kept in sync anyway in case that
    // changes without this regex being revisited.
    const hostPort = /^wss?:\/\/([^/]+)\//.exec(endpoint.url)?.[1] ?? endpoint.url;
    add("FAIL", "hub", `could not reach ${hostPort} (network error): check Tailscale/LAN connectivity and the macOS Local Network permission`);
  } else if (outcome === "timeout") add("FAIL", "hub", timeoutDetail(link?.via));
  else add("FAIL", "hub", PROBE_DETAIL[outcome]);

  if (link?.via === "tailscale") {
    // canConnect returns false both for "closed" and for "never got there", so an
    // all-false scan can't tell a clean grant from an unreachable host. Gate on the
    // hub probe's outcome with an allowlist, not a denylist: only outcomes that prove
    // a TCP connection actually reached the host count as reached. Any other or future
    // outcome (unreachable, or one not yet invented) skips rather than risks a false PASS.
    const reached = outcome === "ok" || outcome === "refused" || outcome === "notfound" || outcome === "rejected";
    if (!reached) {
      add("SKIP", "grant", `could not reach ${link.host}; grant not verified`);
    } else {
      const connectable = deps.connectable ?? canConnect;
      const ports = GRANT_PROBE_PORTS.filter((port) => port !== link.port);
      const open: number[] = [];
      for (const port of ports) {
        if (await connectable(link.host, port, GRANT_PROBE_TIMEOUT_MS)) open.push(port);
      }
      if (open.length > 0) {
        add("FAIL", "grant", `${link.host} also accepts ports ${open.join(", ")} from this machine; ask the host to scope the Tailscale grant to tcp:${link.port}`);
      } else {
        add("PASS", "grant", `${link.host} exposes none of ${ports.join(", ")} to this machine`);
      }
    }
  }
  return checks;
}

const NODE_START_TIMEOUT_MS = 10_000;

function checkMcp(io: Io, home: string, fileExists: (path: string) => boolean): Check {
  const { mcp: path, identity } = paths(home);
  // init --refresh refuses to run before init, so don't suggest it there.
  const remedy = existsSync(identity) ? "; to rewrite it, run cc-relay init --refresh" : "";
  const check = (status: Status, detail: string): Check => ({ status, name: "mcp", detail });
  const fail = (detail: string) => check("FAIL", `${path}: ${detail}${remedy}`);
  let entry: { command?: unknown; args?: unknown; env?: Record<string, unknown> } | undefined;
  try {
    entry = readMcp(path).servers["cc-relay"] as typeof entry;
  } catch (err) {
    // The same refusal init --refresh would give, which names its own fix.
    return check("FAIL", errMessage(err));
  }
  if (!entry) return fail('no "cc-relay" server');
  const command = entry.command;
  if (typeof command !== "string" || !fileExists(command)) {
    const removed = typeof command === "string" && isNvmNode(command);
    return fail(`command ${String(command)} doesn't exist${removed ? " (nvm removed that version)" : ""}`);
  }
  const all: unknown[] = Array.isArray(entry.args) ? entry.args : [];
  const nvm = parseNvmLaunch(command, all);
  if (!nvm && all[0] === "-c") return fail("its start script isn't the one this cc-relay writes (another version wrote it, or someone edited it)");
  const args = all.slice(nvm?.prefix.length ?? 0);
  if (typeof args[0] !== "string" || !fileExists(args[0])) return fail(`${String(args[0])} doesn't exist`);
  if (args[1] !== "channel" || args.length !== 2) return fail(`args must end with <cli>, "channel"`);
  if (entry.env?.CC_RELAY_HOME !== home) return fail(`env.CC_RELAY_HOME must be ${home}`);
  const launches = `launches ${args[0]} channel`;
  const starts = (detail: string) =>
    args[0] === io.cliPath ? check("PASS", detail) : check("WARN", `${detail}, not this install (${io.cliPath})${remedy}`);
  if (!nvm) {
    if (!isNvmNode(command)) return starts(launches);
    return check("WARN", `${launches}, but stops working when nvm removes ${command}${remedy}`);
  }
  if (!nvm.installed()) return fail(`nvm has no Node ${nvm.major} installed`);
  const run = spawnSync(command, [...nvm.prefix, "-p", "process.versions.node"], {
    encoding: "utf8",
    env: io.env,
    timeout: NODE_START_TIMEOUT_MS,
  });
  if (run.status !== 0) {
    const why = run.error?.message ?? (run.stderr.trim().replace(/\s*\n\s*/g, " ") || `exit ${run.status ?? run.signal}`);
    // No init --refresh here: it would pick the same broken node again.
    return check("FAIL", `nvm's newest Node ${nvm.major} doesn't start: ${why}; reinstall that version, or remove it with nvm uninstall`);
  }
  return starts(`${launches} with nvm's newest Node ${nvm.major} (${run.stdout.trim()})`);
}

export async function doctor(io: Io, deps: DoctorDeps = {}): Promise<number> {
  const checks = await runChecks(io, deps);
  for (const c of checks) io.out(`${c.status.padEnd(4)}  ${c.name}: ${c.detail}`);
  return checks.some((c) => c.status === "FAIL") ? 1 : 0;
}
