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

// Binds the server you pass to a free port in one step. Unlike pickPort (which
// probes a throwaway server, closes it, and returns a bare number that a second
// caller must then bind again), this binds the actual server directly: a taken
// candidate just costs one more pick, so no other process can take the port in
// the window between choosing it and binding it. Only EADDRINUSE is worth
// rerolling; a different bind error (e.g. EADDRNOTAVAIL for a host not on this
// machine) can't be fixed by another candidate, so it's surfaced as a PortError
// with its cause instead.
export async function pickAndBind(
  server: Server,
  host: string,
  { attempts = 10, candidate = randomPort }: { attempts?: number; candidate?: () => number } = {},
): Promise<number> {
  for (let i = 0; i < attempts; i++) {
    const port = candidate();
    try {
      // Both listeners are removed whichever fires: listen(opts, cb) would
      // leave its callback behind on each failed attempt.
      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error) => {
          server.off("listening", onListening);
          reject(err);
        };
        const onListening = () => {
          server.off("error", onError);
          resolve();
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen({ host, port, exclusive: true });
      });
      return port;
    } catch (err) {
      // The failed listen closed the server, so the next attempt can reuse it.
      if ((err as NodeJS.ErrnoException).code === "EADDRINUSE") continue;
      throw new PortError(`cannot bind ${host}:${port}`, { cause: err });
    }
  }
  throw new PortError(`no free port on ${host} after ${attempts} attempts`);
}

// 16 random bytes → 22 base64url chars.
export function generatePath(): string {
  return randomBytes(16).toString("base64url");
}
