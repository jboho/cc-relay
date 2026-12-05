import { randomBytes, randomInt } from "node:crypto";
import type { Server } from "node:net";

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

// Binds `server` to a random port in one step: the port it rolls is the port
// the server actually binds, and the server is left listening there. A
// check-then-bind (probe a port, release it, bind it later) leaves a window in
// which another process can take the port, and the real bind then fails with
// EADDRINUSE; rolling and binding in a single listen call leaves none. If the
// rolled port is taken, another random port in the same range is tried.
export async function pickPortAndBind(
  server: Server,
  host: string,
  { attempts = 10, candidate = randomPort }: { attempts?: number; candidate?: () => number } = {},
): Promise<number> {
  for (let i = 0; i < attempts; i++) {
    const port = candidate();
    const outcome = await listenOnce(server, host, port);
    if (outcome === "bound") return port;
    if (outcome === "taken") continue;
    // Any other bind error (e.g. EADDRNOTAVAIL for a host not on this
    // machine) rejects, since rerolling can't fix it.
    throw new PortError(`cannot bind ${host}:${port}`, { cause: outcome });
  }
  throw new PortError(`no free port on ${host} after ${attempts} attempts`);
}

function listenOnce(server: Server, host: string, port: number): Promise<"bound" | "taken" | NodeJS.ErrnoException> {
  return new Promise((resolve) => {
    const onError = (err: NodeJS.ErrnoException) => {
      server.off("error", onError);
      // The failed listen left the server unbound; close it before the next
      // attempt (or the throw) reuses or abandons it.
      server.close();
      resolve(err.code === "EADDRINUSE" ? "taken" : err);
    };
    server.once("error", onError);
    server.listen({ host, port, exclusive: true }, () => {
      server.off("error", onError);
      resolve("bound");
    });
  });
}

// 16 random bytes → 22 base64url chars.
export function generatePath(): string {
  return randomBytes(16).toString("base64url");
}
