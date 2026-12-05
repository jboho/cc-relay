import { connect, createServer, type AddressInfo, type Server } from "node:net";
import { afterEach, describe, expect, test } from "vitest";
import {
  generatePath,
  pickPortAndBind,
  PORT_MAX,
  PORT_MIN,
  PortError,
  randomPort,
} from "../../src/hub/port.js";

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))));
});

function occupy(): Promise<number> {
  return new Promise((resolve) => {
    const server = createServer();
    servers.push(server);
    server.listen(0, "127.0.0.1", () => resolve(boundPort(server)!));
  });
}

function boundPort(server: Server): number | null {
  const addr = server.address();
  return typeof addr === "object" && addr !== null ? (addr as AddressInfo).port : null;
}

// A competing process trying to bind a port that pickPortAndBind returned must
// fail with EADDRINUSE: the port is held by our server, with no released
// window in which to grab it.
async function expectHeld(port: number): Promise<void> {
  await expect(
    new Promise<void>((resolve, reject) => {
      const server = createServer();
      servers.push(server);
      server.once("error", reject);
      server.listen({ host: "127.0.0.1", port }, () => {
        server.off("error", reject);
        resolve();
      });
    }),
  ).rejects.toMatchObject({ code: "EADDRINUSE" });
}

function reaches(port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const sock = connect(port, "127.0.0.1");
    sock.once("error", reject);
    sock.once("connect", () => {
      sock.destroy();
      resolve();
    });
  });
}

describe("ports", () => {
  test("randomPort stays in 20000-32767", () => {
    for (let i = 0; i < 1000; i++) {
      const p = randomPort();
      expect(p).toBeGreaterThanOrEqual(PORT_MIN);
      expect(p).toBeLessThanOrEqual(PORT_MAX);
    }
  });

  test("pickPortAndBind binds the server itself and returns the port it bound", async () => {
    const server = createServer();
    servers.push(server);
    const port = await pickPortAndBind(server, "127.0.0.1");
    expect(port).toBeGreaterThanOrEqual(PORT_MIN);
    expect(port).toBeLessThanOrEqual(PORT_MAX);
    expect(server.listening).toBe(true);
    expect(boundPort(server)).toBe(port);
    // The port is live: a connection reaches this server.
    await reaches(port);
  });

  test("picks and binds in one step: the port is held from the moment it is returned, so nothing can take it in between", async () => {
    const server = createServer();
    servers.push(server);
    const port = await pickPortAndBind(server, "127.0.0.1");
    // The old check-then-bind design released the probed port before binding
    // it for real, leaving a window in which another process could take it and
    // the hub then failed with EADDRINUSE. A one-step bind has no window: the
    // instant pickPortAndBind resolves, the port is exclusively ours.
    await expectHeld(port);
  });

  test("rolls past a taken port and still binds the server", async () => {
    const taken = await occupy();
    const server = createServer();
    servers.push(server);
    const sequence = [taken, taken, randomPort()];
    const port = await pickPortAndBind(server, "127.0.0.1", {
      candidate: () => sequence.shift()!,
    });
    expect(port).not.toBe(taken);
    expect(boundPort(server)).toBe(port);
    await reaches(port);
  });

  test("gives up after the attempt limit, leaving nothing bound", async () => {
    const taken = await occupy();
    let calls = 0;
    const server = createServer();
    servers.push(server);
    await expect(
      pickPortAndBind(server, "127.0.0.1", {
        attempts: 3,
        candidate: () => {
          calls++;
          return taken;
        },
      }),
    ).rejects.toThrow(PortError);
    expect(calls).toBe(3);
    expect(server.listening).toBe(false);
    expect(server.address()).toBeNull();
    expect(boundPort(server)).toBeNull();
  });

  test("surfaces a host that is not on this machine instead of rerolling", async () => {
    let calls = 0;
    const candidate = () => {
      calls++;
      return 25000;
    };
    const server = createServer();
    servers.push(server);
    const err: unknown = await pickPortAndBind(server, "192.0.2.1", { candidate }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PortError);
    expect((err as PortError).cause as NodeJS.ErrnoException).toMatchObject({ code: "EADDRNOTAVAIL" });
    expect(calls).toBe(1);
  });
});

describe("generatePath", () => {
  test("unique, unambiguous, url-safe", () => {
    const paths = new Set(Array.from({ length: 100 }, () => generatePath()));
    expect(paths.size).toBe(100);
    for (const p of paths) expect(p).toMatch(/^[A-Za-z0-9_-]{22}$/);
  });
});
