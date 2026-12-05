import { randomBytes, randomInt } from "node:crypto";
import { createServer, type Server } from "node:net";

// Below the macOS (49152+) and Linux (32768+) ephemeral ranges, so an outgoing
// connection can't happen to be holding the hub's port.
export const PORT_MIN = 20000;
export const PORT_MAX = 32767;

export class PortError extends Error {
  override name = "PortError";
}

export function randomPort(): number {
  return randomInt(PORT_MIN, PORT_MAX + 1);
}

export function isPortFree(host: string, port: number): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    // Only EADDRINUSE means "try another port"; any other bind error (e.g. EADDRNOTAVAIL
    // for a host not on this machine) rejects instead, since rerolling can't fix it.
    probe.once("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "EADDRINUSE") resolve(false);
      else reject(err);
    });
    probe.listen({ host, port, exclusive: true }, () => probe.close(() => resolve(true)));
  });
}

export async function pickPort(
  host: string,
  { attempts = 10, candidate = randomPort }: { attempts?: number; candidate?: () => number } = {},
): Promise<number> {
  for (let i = 0; i < attempts; i++) {
    const port = candidate();
    let free: boolean;
    try {
      free = await isPortFree(host, port);
    } catch (err) {
      throw new PortError(`cannot bind ${host}:${port}`, { cause: err });
    }
    if (free) return port;
  }
  throw new PortError(`no free port on ${host} after ${attempts} attempts`);
}

// Binds `server` to `host:port` and resolves with the bound port once it is
// actually listening. EADDRINUSE rejects with a PortError so callers can
// reroll; any other error (e.g. EADDRNOTAVAIL for a host not on this machine)
// rejects as-is, since rerolling can't fix it. Unlike probe-then-release
// (pickPort/isPortFree), the socket is never let go between choosing the
// port and using it, so nothing can take the port in between.
function listenOnce(server: Server, host: string, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const fail = (err: NodeJS.ErrnoException) => {
      server.off("listening", ok);
      if (err.code === "EADDRINUSE") reject(new PortError(`cannot bind ${host}:${port}`));
      else reject(err);
    };
    const ok = () => {
      server.off("error", fail);
      resolve(port);
    };
    server.once("error", fail);
    server.once("listening", ok);
    server.listen({ host, port, exclusive: true });
  });
}

// The hub's port pick: choose a random port in the range and bind it in one
// step, retrying with another candidate if that one is taken. With an explicit
// `port` there is no rerolling — a taken port is the operator's problem to see.
export async function listenOnFreePort(
  server: Server,
  host: string,
  {
    port,
    attempts = 10,
    candidate = randomPort,
  }: { port?: number; attempts?: number; candidate?: () => number } = {},
): Promise<number> {
  if (port !== undefined) return listenOnce(server, host, port);
  for (let i = 0; i < attempts; i++) {
    try {
      return await listenOnce(server, host, candidate());
    } catch (err) {
      if (!(err instanceof PortError)) throw err;
    }
  }
  throw new PortError(`no free port on ${host} after ${attempts} attempts`);
}

// 16 random bytes → 22 base64url chars.
export function generatePath(): string {
  return randomBytes(16).toString("base64url");
}
