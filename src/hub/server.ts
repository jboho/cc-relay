import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import nacl from "tweetnacl";
import { type WebSocket, WebSocketServer } from "ws";
import { HUB_PATH_RE } from "../protocol/card.js";
import { parseClientFrame } from "../protocol/frames.js";
import { peerId } from "../protocol/identity.js";
import { ReplayGuard } from "../protocol/replay.js";
import { type HubMode, validateBind } from "./bind.js";
import { type AllowedPeer, Handshake, HELLO_NONCE_TTL_MS } from "./handshake.js";
import { pickAndBind } from "./port.js";
import { type Conn, Router } from "./router.js";
import type { Whois } from "./whois.js";

export const MAX_PAYLOAD_BYTES = 128 * 1024;

export interface HubOptions {
  mode: HubMode;
  host: string;
  path: string;
  hubId: Uint8Array;
  allow: ReadonlyMap<string, AllowedPeer>;
  port?: number;
  whois?: Whois;
  now?: () => number;
  authTimeoutMs?: number;
  maxPending?: number;
  maxConnectionsPerWindow?: number;
  connectionWindowMs?: number;
  pingIntervalMs?: number;
}

export interface RunningHub {
  port: number;
  close(): Promise<void>;
}

const RAW_404 = "HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n";

export async function startHub(opts: HubOptions): Promise<RunningHub> {
  validateBind(opts.mode, opts.host);
  // Wiring bugs must fail loudly here, before any allocation or bind attempt.
  // Handshake is only constructed per connection, so a bad hubId would
  // otherwise surface as an uncaught throw on the first connection instead of
  // at startup; a broken clock has the same problem. A missing whois in
  // tailscale mode is worse: it wouldn't throw at all, it would just silently
  // reject every hello, so it must be checked before any bind too.
  if (opts.hubId.length !== nacl.sign.publicKeyLength) {
    throw new RangeError("startHub: opts.hubId must be a 32-byte sign public key");
  }
  if (!HUB_PATH_RE.test(opts.path)) {
    throw new RangeError("startHub: opts.path must match HUB_PATH_RE");
  }
  if (opts.port !== undefined && (!Number.isInteger(opts.port) || opts.port < 1 || opts.port > 65535)) {
    throw new RangeError("startHub: opts.port must be an integer in 1-65535");
  }
  const now = opts.now ?? Date.now;
  if (!Number.isFinite(now())) {
    throw new RangeError("startHub: opts.now() must return a finite clock value");
  }
  if (opts.mode === "tailscale" && !opts.whois) {
    throw new RangeError("startHub: opts.whois is required in tailscale mode");
  }
  if (
    opts.maxConnectionsPerWindow !== undefined &&
    (!Number.isInteger(opts.maxConnectionsPerWindow) || opts.maxConnectionsPerWindow < 1)
  ) {
    throw new RangeError("startHub: opts.maxConnectionsPerWindow must be an integer >= 1");
  }
  if (
    opts.connectionWindowMs !== undefined &&
    (!Number.isInteger(opts.connectionWindowMs) || opts.connectionWindowMs < 1)
  ) {
    throw new RangeError("startHub: opts.connectionWindowMs must be an integer >= 1");
  }
  // The allowlist is trusted config, but it's still hand-assembled by our own
  // callers, and Handshake/Router each only look at part of it: Handshake
  // looks a peer up by the map key and authenticates as peer.id; Router's
  // allow set comes from the map's keys. A key/id mismatch lets one peer
  // authenticate while its messages get stamped and delivered as someone
  // else's identity. A malformed signPub, or (in tailscale mode) a missing
  // tailscaleLogin, wouldn't throw at all — it would just silently reject
  // that one peer on every connection attempt, forever. All of this is our
  // own config, never peer-controlled, so it must fail loudly here rather
  // than fail closed per-connection.
  for (const [key, peer] of opts.allow) {
    if (peer.signPub.length !== nacl.sign.publicKeyLength) {
      throw new RangeError("startHub: opts.allow has a peer with a malformed signPub");
    }
    if (peer.id !== peerId(peer.signPub)) {
      throw new RangeError("startHub: opts.allow has a peer whose id does not match its signPub");
    }
    if (key !== peer.id) {
      throw new RangeError("startHub: opts.allow has a key that does not match its peer's id");
    }
    if (opts.mode === "tailscale" && !peer.tailscaleLogin) {
      throw new RangeError("startHub: opts.allow has a peer missing tailscaleLogin in tailscale mode");
    }
  }
  const authTimeoutMs = opts.authTimeoutMs ?? 5000;
  const maxPending = opts.maxPending ?? 8;
  const maxConnectionsPerWindow = opts.maxConnectionsPerWindow ?? 10;
  const connectionWindowMs = opts.connectionWindowMs ?? 10_000;
  const pingIntervalMs = opts.pingIntervalMs ?? 30_000;
  const expectedUrl = `/${opts.path}`;

  const helloNonces = new ReplayGuard(HELLO_NONCE_TTL_MS);
  // Derived from the validated peer values, not the map's keys directly:
  // the loop above already proved key === peer.id for every entry, but the
  // router's notion of "who can receive" should trace back to the identity
  // Handshake actually authenticates (peer.id), not an unchecked map key.
  const router = new Router(new Set(Array.from(opts.allow.values(), (peer) => peer.id)), now);
  const authed = new Map<WebSocket, { alive: boolean }>();
  let pending = 0;

  // Per-remote-address connection rate limit. maxPending alone bounds how
  // many unauthenticated connections EXIST at once, not how fast they
  // arrive: an attacker who knows a peer's card can open connections that
  // name it with a bad signature as fast as the hub accepts them, and each
  // one costs a signature check (~3 ms of CPU on the hub's only thread) —
  // and in tailscale mode a captured valid hello replayed within its 60 s
  // skew window costs a whole `tailscale whois` process spawn. Sliding
  // window: 10 connections per 10 s from one address bounds a forger to
  // about one signature check per second, while an honest peer's reconnect
  // bursts (retry backoff, a network blip, a channel that bounces) sit far
  // below that. Refused before handleUpgrade, like the pending cap, so the
  // extra connections never even become WebSockets.
  const recentConnections = new Map<string, number[]>();

  // Plain HTTP and wrong paths get the same bare 404 as any closed service:
  // no Server or Date header, nothing that identifies the hub.
  const http = createServer((_req: IncomingMessage, res: ServerResponse) => {
    res.sendDate = false;
    res.writeHead(404, { Connection: "close", "Content-Length": "0" });
    res.end();
  });
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD_BYTES });
  // A malformed upgrade (bad method, bad Upgrade/Sec-WebSocket-Key/Version,
  // an unacceptable protocol/extensions header) makes ws abort the handshake
  // itself. Left to its default, that's a 400 Bad Request with a text/html
  // body — a fingerprint distinguishing this hub from a closed port. Answer
  // with the same bare 404 as everything else instead. This socket already
  // has the error listener attached below (it's added before handleUpgrade
  // is ever called), so an RST here can't crash the process either.
  // Node's http sockets have allowHalfOpen set, so end() alone only sends our
  // FIN; the socket (and its 'close', which is what releases the pending
  // slot below) stays open until the peer sends its own — a peer that never
  // does holds the slot forever. Destroy once the response is flushed, the
  // same way ws's own abortHandshake does.
  wss.on("wsClientError", (_err, socket) => socket.end(RAW_404, () => socket.destroy()));

  http.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    // Node removes its own listener for the raw socket's 'error' event before
    // emitting 'upgrade', so a client that resets the connection right after
    // an upgrade (wrong path, over the pending cap, or any ws-level abort
    // below) would otherwise throw an uncaught EPIPE/ECONNRESET and crash the
    // whole process. Attach a listener first, before anything that could
    // write to or close this socket. ws attaches its own once handleUpgrade
    // runs; this one stays as a backstop for the branches that return first.
    socket.on("error", () => socket.destroy());

    if (req.url !== expectedUrl) {
      // Same half-open hazard as the wsClientError branch above: without the
      // destroy, a peer that never sends its own FIN leaks the fd (no pending
      // slot was taken yet on this branch, but the socket itself never closes).
      socket.end(RAW_404, () => socket.destroy());
      return;
    }
    // Over the per-address rate limit, drop before the upgrade — earlier
    // than the pending cap because it needs no shared state bookkeeping,
    // and so a single address can't burn pending slots other peers need.
    const address = req.socket.remoteAddress ?? "unknown";
    const at = now();
    // Bound the map itself: an attacker with many source addresses could
    // otherwise grow it without limit. 10_000 one-entry arrays is a few
    // hundred KB; once past it, drop every address whose window has fully
    // expired before considering the new one.
    if (recentConnections.size > 10_000) {
      for (const [a, times] of recentConnections) {
        if (times.every((t) => at - t >= connectionWindowMs)) recentConnections.delete(a);
      }
    }
    // Sliding window per address: arrival times within the window. Entries
    // for other addresses are pruned lazily, when their own next connection
    // comes in, so the map only holds addresses active inside the window.
    const arrivals = (recentConnections.get(address) ?? []).filter((t) => at - t < connectionWindowMs);
    if (arrivals.length >= maxConnectionsPerWindow) {
      socket.destroy();
      return;
    }
    arrivals.push(at);
    recentConnections.set(address, arrivals);
    // Over the cap, drop before the upgrade so the client never sees an open.
    if (pending >= maxPending) {
      socket.destroy();
      return;
    }
    pending++;
    let released = false;
    // ws aborts a malformed upgrade (bad method/headers/key/version/protocol,
    // a half-closed socket, or its own 503-after-close()) without ever
    // invoking the handleUpgrade callback below, so releasing only from
    // onConnection would leak this slot forever on those paths. The raw
    // socket's own close fires on every path, successful handshake included,
    // so tie the release to that instead; the auth-time release below reuses
    // this same function, and the flag makes either caller safe first.
    const release = () => {
      if (!released) {
        released = true;
        pending--;
      }
    };
    socket.once("close", release);
    wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws, req, release));
  });

  function onConnection(ws: WebSocket, req: IncomingMessage, release: () => void): void {
    const handshake = new Handshake({
      mode: opts.mode,
      hubId: opts.hubId,
      allow: opts.allow,
      helloNonces,
      now,
      randomBytes: nacl.randomBytes,
      ...(opts.whois ? { whois: opts.whois } : {}),
      remote: { address: req.socket.remoteAddress ?? "", port: req.socket.remotePort ?? 0 },
    });
    let busy = false;
    let conn: Conn | undefined;

    // terminate() drops the TCP socket without a close frame: the client sees
    // 1006 and learns nothing about why.
    const kill = () => {
      handshake.fail();
      ws.terminate();
    };
    const authTimer = setTimeout(kill, authTimeoutMs);

    ws.on("error", kill);
    ws.on("close", () => {
      clearTimeout(authTimer);
      release();
      authed.delete(ws);
      if (conn) router.detach(conn);
    });
    ws.on("pong", () => {
      const state = authed.get(ws);
      if (state) state.alive = true;
    });

    ws.on("message", async (data, isBinary) => {
      try {
        // Any frame while a hello is still being checked is out of protocol.
        if (busy || isBinary) return kill();
        const frame = parseClientFrame(data.toString("utf8"));
        if (!frame) return kill();

        if (conn) {
          if (frame.type !== "msg") return kill();
          return router.route(conn, frame);
        }

        if (frame.type === "hello") {
          busy = true;
          const reply = await handshake.onHello(frame);
          busy = false;
          if (ws.readyState !== ws.OPEN) return;
          if (!reply) return kill();
          return ws.send(JSON.stringify(reply));
        }
        if (frame.type === "auth") {
          const id = handshake.onAuth(frame);
          if (!id) return kill();
          clearTimeout(authTimer);
          release();
          conn = {
            id,
            // "ack" means the frame was handed to the target's ws socket, not
            // that it was end-to-end delivered: ws silently drops a send on a
            // closing/closed socket, and a half-open TCP peer won't surface
            // that until the next ping sweep catches it. The design's own
            // `send` result for this is "sent", not "delivered".
            send: (f) => ws.send(JSON.stringify(f)),
            close: (code, reason) => ws.close(code, reason),
          };
          authed.set(ws, { alive: true });
          router.attach(conn);
          return ws.send(JSON.stringify({ type: "ready" }));
        }
        return kill();
      } catch (err) {
        // handshake.onHello/onAuth and router.route throw a RangeError only on
        // a local wiring bug (e.g. a clock that turns non-finite after the
        // startup validation above). That must not become a silent peer
        // rejection or an unhandled rejection with the connection left
        // half-open: fail closed toward the peer (kill, silent) and loud
        // toward the operator (rethrow).
        kill();
        throw err;
      }
    });
  }

  // With no port given, bind the hub's own server to a free one in a single
  // step, so no other process can take the port between choosing and binding.
  let port: number;
  if (opts.port === undefined) port = await pickAndBind(http, opts.host);
  else {
    port = opts.port;
    await new Promise<void>((resolve, reject) => {
      http.once("error", reject);
      http.listen({ host: opts.host, port, exclusive: true }, () => {
        http.off("error", reject);
        resolve();
      });
    });
  }

  // Only started once listen has succeeded: starting it earlier would leak
  // the interval on a failed listen (e.g. EADDRINUSE), since close() would
  // then never be called to clear it. Only authenticated connections are
  // pinged; pre-auth ones are bounded by the auth timeout instead.
  const pingTimer = setInterval(() => {
    for (const [ws, state] of authed) {
      if (!state.alive) {
        ws.terminate();
        continue;
      }
      state.alive = false;
      ws.ping();
    }
  }, pingIntervalMs);

  return {
    port,
    close: async () => {
      clearInterval(pingTimer);
      for (const ws of wss.clients) ws.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      http.closeAllConnections();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    },
  };
}
