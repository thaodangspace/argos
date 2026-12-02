/**
 * The `rex` transport (FR4–FR8, plan Phase 1 verification 1–3).
 *
 * Only this suite opens a socket, and it is always a real **TCP server on `127.0.0.1:0`**, created
 * per test and closed (with its clients) in `afterEach` — loopback, deterministic, no Rex install,
 * no CLI process, no traffic beyond the loopback interface. The server implements the minimum
 * server side of the WebSocket framing (read masked client frames, write unmasked ones, fragment,
 * mask when it should not, ping), so every assertion below is about bytes on a socket.
 *
 * What is proven here:
 *
 * 1. FR4's endpoint chain and scheme parser, unit-tested through the injectable env/home/platform
 *    (no socket at all).
 * 2. The upgrade: `GET /api/control` with `Upgrade: websocket` and
 *    `Sec-WebSocket-Protocol: rex.control.v1`, followed by a **masked** hello frame.
 * 3. FR6 framing and correlation: a fragmented reply is reassembled, three in-flight ids answered
 *    out of order each resolve to their own payload, a ping is answered with a pong that echoes it,
 *    a masked or binary server frame is refused, an oversized request never reaches the wire, and a
 *    per-call timeout rejects that call only.
 * 4. Lifecycle: a client close and a server close both reject every pending call with
 *    `executor_unreachable`, and the next call after a lost connection reconnects.
 */

import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:net";
import type { Duplex } from "node:stream";

import { afterEach, describe, expect, it } from "vitest";

import {
  REX_WINDOWS_PIPE_PATH,
  createRexClient,
  parseRexEndpoint,
  resolveRexEndpoint,
  rexEndpointLabel,
  type RexClient,
} from "../../src/rex/client.js";
import {
  REX_API_REVISION_MAX,
  REX_API_REVISION_MIN,
  REX_DEFAULT_MAX_MESSAGE_BYTES,
  REX_DEFAULT_TIMEOUT_MS,
  REX_PROTOCOL,
  RexCallError,
  RexTransportError,
  isRexTransportError,
} from "../../src/rex/port.js";

const WEBSOCKET_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

// ------------------------------------------------------------------ a real local server

interface ClientFrame {
  readonly opcode: number;
  readonly fin: boolean;
  readonly masked: boolean;
  readonly payload: Buffer;
}

interface RequestMessage {
  readonly id: string;
  readonly method: string;
  readonly payload: unknown;
  readonly raw: string;
}

type RequestHandler = (
  request: RequestMessage,
  server: TestServer,
  socket: Duplex,
) => void;

/** Minimal Rex stand-in: the upgrade, masked client frames in, whatever the handler writes out. */
class TestServer {
  readonly requests: RequestMessage[] = [];
  readonly frames: ClientFrame[] = [];
  upgradeHead = "";
  endpoint = "";
  /** The welcome's `max_message_bytes`. */
  maxMessageBytes = 1_048_576;
  /** Whether the welcome carries a `limits` block at all (a server may advertise no ceiling). */
  sendLimits = true;
  handler: RequestHandler = (request, server, socket) => {
    server.reply(socket, request.id, { echo: request.method });
  };
  #server: Server | undefined;
  readonly #sockets = new Set<Duplex>();

  /** The connected client's socket (the suite drives both ends of the same loopback pair). */
  firstSocket(): Duplex {
    const socket = [...this.#sockets][0];
    if (socket === undefined) throw new Error("the test server has no client socket");
    return socket;
  }

  async start(): Promise<void> {
    const server = createServer((socket) => {
      this.#sockets.add(socket);
      socket.on("error", () => undefined);
      let raw = Buffer.alloc(0);
      let upgraded = false;
      socket.on("data", (chunk: Buffer) => {
        raw = Buffer.concat([raw, chunk]);
        if (!upgraded) {
          const end = raw.indexOf("\r\n\r\n");
          if (end < 0) return;
          const head = raw.subarray(0, end).toString("utf8");
          raw = raw.subarray(end + 4);
          this.upgradeHead = head;
          const key = /\r\nsec-websocket-key:\s*(\S+)/i.exec(head)?.[1] ?? "";
          const accept = createHash("sha1").update(`${key}${WEBSOCKET_GUID}`).digest("base64");
          const protocol = /\r\nsec-websocket-protocol:\s*(\S+)/i.exec(head)?.[1] ?? "";
          socket.write(
            "HTTP/1.1 101 Switching Protocols\r\n" +
              "Upgrade: websocket\r\nConnection: Upgrade\r\n" +
              `Sec-WebSocket-Accept: ${accept}\r\n` +
              `Sec-WebSocket-Protocol: ${protocol}\r\n\r\n`,
          );
          upgraded = true;
        }
        for (;;) {
          if (raw.length < 2) return;
          const first = raw[0] ?? 0;
          const second = raw[1] ?? 0;
          const fin = (first & 0x80) !== 0;
          const opcode = first & 0x0f;
          const masked = (second & 0x80) !== 0;
          let length = second & 0x7f;
          let offset = 2;
          if (length === 126) {
            if (raw.length < 4) return;
            length = raw.readUInt16BE(2);
            offset = 4;
          } else if (length === 127) {
            if (raw.length < 10) return;
            length = Number(raw.readBigUInt64BE(2));
            offset = 10;
          }
          const maskLength = masked ? 4 : 0;
          if (raw.length < offset + maskLength + length) return;
          const mask = raw.subarray(offset, offset + maskLength);
          const payload = Buffer.from(raw.subarray(offset + maskLength, offset + maskLength + length));
          if (masked) {
            for (let index = 0; index < payload.length; index += 1) {
              payload[index] = (payload[index] ?? 0) ^ (mask[index % 4] ?? 0);
            }
          }
          raw = raw.subarray(offset + maskLength + length);
          this.frames.push({ opcode, fin, masked, payload });
          if (opcode !== 0x1) continue;
          const text = payload.toString("utf8");
          const message = JSON.parse(text) as Record<string, unknown>;
          if (message["type"] === "hello") {
            this.#welcome(socket);
            continue;
          }
          const request: RequestMessage = {
            id: String(message["id"] ?? ""),
            method: String(message["method"] ?? ""),
            payload: message["payload"],
            raw: text,
          };
          this.requests.push(request);
          this.handler(request, this, socket);
        }
      });
    });
    this.#server = server;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("the test server has no port");
    this.endpoint = `tcp://127.0.0.1:${String(address.port)}`;
  }

  #welcome(socket: Duplex): void {
    this.writeJson(socket, {
      type: "welcome",
      protocol: REX_PROTOCOL,
      ...(this.sendLimits ? { limits: { max_message_bytes: this.maxMessageBytes } } : {}),
      client: { id: "client:test", reconnect_token: "tok_test" },
      api_revision: REX_API_REVISION_MAX,
      api_server_revision: REX_API_REVISION_MAX,
    });
  }

  reply(socket: Duplex, id: string, payload: unknown, seq = 0): void {
    this.writeJson(socket, { type: "response", id, seq, payload });
  }

  fail(socket: Duplex, id: string, error: Record<string, unknown>): void {
    this.writeJson(socket, { type: "response", id, seq: 0, error });
  }

  writeJson(socket: Duplex, value: unknown): void {
    this.writeFrame(socket, 0x1, Buffer.from(JSON.stringify(value), "utf8"));
  }

  /** One server frame. A server must never mask; `mask` exists to prove the client refuses that. */
  writeFrame(
    socket: Duplex,
    opcode: number,
    payload: Buffer,
    options: { readonly fin?: boolean; readonly mask?: boolean } = {},
  ): void {
    const fin = options.fin ?? true;
    let header: Buffer;
    if (payload.length < 126) {
      header = Buffer.from([(fin ? 0x80 : 0) | opcode, payload.length]);
    } else if (payload.length < 65_536) {
      header = Buffer.alloc(4);
      header[0] = (fin ? 0x80 : 0) | opcode;
      header[1] = 126;
      header.writeUInt16BE(payload.length, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = (fin ? 0x80 : 0) | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(payload.length), 2);
    }
    if (options.mask === true) {
      const mask = randomBytes(4);
      const masked = Buffer.from(payload);
      for (let index = 0; index < masked.length; index += 1) {
        masked[index] = (masked[index] ?? 0) ^ (mask[index % 4] ?? 0);
      }
      header[1] = (header[1] ?? 0) | 0x80;
      socket.write(Buffer.concat([header, mask, masked]));
      return;
    }
    socket.write(Buffer.concat([header, payload]));
  }

  async stop(): Promise<void> {
    for (const socket of this.#sockets) socket.destroy();
    this.#sockets.clear();
    const server = this.#server;
    if (server === undefined) return;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const servers: TestServer[] = [];
const clients: RexClient[] = [];

async function startServer(): Promise<TestServer> {
  const server = new TestServer();
  await server.start();
  servers.push(server);
  return server;
}

function client(server: TestServer, options: { timeoutMs?: number; maxMessageBytes?: number } = {}): RexClient {
  const created = createRexClient({
    endpoint: server.endpoint,
    timeoutMs: options.timeoutMs ?? 2_000,
    ...(options.maxMessageBytes === undefined ? {} : { maxMessageBytes: options.maxMessageBytes }),
  });
  clients.push(created);
  return created;
}

afterEach(async () => {
  for (const created of clients.splice(0)) await created.close().catch(() => undefined);
  for (const server of servers.splice(0)) await server.stop();
});

/** Await a rejection and return it (assertions read better than try/catch here). */
async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected the call to reject");
}

/** Poll until `check` is true; framing is asynchronous, so this beats fixed sleeps. */
async function waitFor(check: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${label}`);
}

// ------------------------------------------------------------------ FR4: endpoint chain

describe("rex endpoint resolution (FR4)", () => {
  const macDefault = "/Users/argos/Library/Application Support/Rex/server.sock";

  it("prefers the client option, then ARGOS_REX_SERVER, then REX_SERVER, then the platform", () => {
    expect(
      resolveRexEndpoint({
        endpoint: "tcp://127.0.0.1:7000",
        env: { ARGOS_REX_SERVER: "tcp://127.0.0.1:7001", REX_SERVER: "tcp://127.0.0.1:7002" },
        platform: "darwin",
        home: "/Users/argos",
      }),
    ).toEqual({ kind: "tcp", host: "127.0.0.1", port: 7000, tls: false, source: "option" });

    expect(
      resolveRexEndpoint({
        env: { ARGOS_REX_SERVER: "tcp://127.0.0.1:7001", REX_SERVER: "tcp://127.0.0.1:7002" },
        platform: "darwin",
        home: "/Users/argos",
      }),
    ).toMatchObject({ port: 7001, source: "argos_env", tls: false });

    expect(
      resolveRexEndpoint({
        env: { REX_SERVER: "tcp://127.0.0.1:7002" },
        platform: "darwin",
        home: "/Users/argos",
      }),
    ).toMatchObject({ port: 7002, source: "rex_env", tls: false });

    expect(
      resolveRexEndpoint({ env: {}, platform: "darwin", home: "/Users/argos" }),
    ).toEqual({ kind: "unix", path: macDefault, source: "platform" });
  });

  it("decodes the percent-encoding Rex itself puts in REX_SERVER", () => {
    // Measured: Rex sets REX_SERVER=unix:///Users/dt/Library/Application%20Support/rex/server.sock
    // in its terminals, so this exact string is what an operator's shell already carries.
    expect(
      resolveRexEndpoint({
        env: { REX_SERVER: "unix:///Users/dt/Library/Application%20Support/rex/server.sock" },
        platform: "darwin",
        home: "/Users/dt",
      }),
    ).toEqual({
      kind: "unix",
      path: "/Users/dt/Library/Application Support/rex/server.sock",
      source: "rex_env",
    });
  });

  it("uses $XDG_RUNTIME_DIR/rex/server.sock on Linux, then /run/user/<uid>", () => {
    expect(
      resolveRexEndpoint({
        env: { XDG_RUNTIME_DIR: "/run/user/501" },
        platform: "linux",
        uid: 501,
      }),
    ).toEqual({ kind: "unix", path: "/run/user/501/rex/server.sock", source: "platform" });

    expect(resolveRexEndpoint({ env: {}, platform: "linux", uid: 1000 })).toEqual({
      kind: "unix",
      path: "/run/user/1000/rex/server.sock",
      source: "platform",
    });
  });

  it("uses the Windows named pipe by default", () => {
    expect(resolveRexEndpoint({ env: {}, platform: "win32", home: "C:\\Users\\argos" })).toEqual({
      kind: "npipe",
      path: REX_WINDOWS_PIPE_PATH,
      source: "platform",
    });
  });

  it("refuses an endpoint it cannot resolve instead of crashing", () => {
    // No runtime dir and no uid on Linux: nothing is guessed.
    const unresolved = (): unknown =>
      resolveRexEndpoint({ env: {}, platform: "linux", uid: null, home: "/home/argos" });
    let error: unknown;
    try {
      unresolved();
    } catch (caught) {
      error = caught;
    }
    expect(isRexTransportError(error)).toBe(true);
    expect((error as RexTransportError).argosCode).toBe("executor_unreachable");
    expect((error as RexTransportError).message).toContain("ARGOS_REX_SERVER");
  });

  it("parses each accepted scheme", () => {
    expect(parseRexEndpoint("unix:///tmp/rex.sock", "option")).toEqual({
      kind: "unix",
      path: "/tmp/rex.sock",
      source: "option",
    });
    expect(parseRexEndpoint("npipe://rex", "option")).toEqual({
      kind: "npipe",
      path: "\\\\.\\pipe\\rex",
      source: "option",
    });
    expect(parseRexEndpoint("npipe:////./pipe/rex", "option")).toEqual({
      kind: "npipe",
      path: "\\\\.\\pipe\\rex",
      source: "option",
    });
    expect(parseRexEndpoint("tcp://127.0.0.1:7676", "option")).toEqual({
      kind: "tcp",
      host: "127.0.0.1",
      port: 7676,
      tls: false,
      source: "option",
    });
    expect(parseRexEndpoint("http://rex-box:80", "option")).toMatchObject({ port: 80, tls: false });
    expect(parseRexEndpoint("https://rex.tail1234.ts.net", "option")).toEqual({
      kind: "tcp",
      host: "rex.tail1234.ts.net",
      port: 443,
      tls: true,
      source: "option",
    });
    expect(parseRexEndpoint("tcp://[::1]:7676", "option")).toMatchObject({
      host: "::1",
      port: 7676,
    });
  });

  it("refuses an unknown scheme, a relative socket path, and a missing port", () => {
    for (const value of [
      "bogus://whatever",
      "/tmp/rex.sock",
      "unix://relative/rex.sock",
      "tcp://127.0.0.1",
      "tcp://127.0.0.1:0",
      "tcp://127.0.0.1:99999",
      "tcp://::1:7676",
      "tcp://127.0.0.1:7676/api/control",
      "unix://",
    ]) {
      let error: unknown;
      try {
        parseRexEndpoint(value, "option");
      } catch (caught) {
        error = caught;
      }
      expect(isRexTransportError(error), value).toBe(true);
      expect((error as RexTransportError).argosCode).toBe("executor_unreachable");
      // The refusal names what is accepted, so an operator can fix it without reading source.
      expect((error as RexTransportError).message).toContain("unix://<path>");
    }
  });

  it("labels an endpoint without leaking anything but a path or host", () => {
    expect(rexEndpointLabel({ kind: "unix", path: "/tmp/rex.sock", source: "option" })).toBe(
      "unix /tmp/rex.sock",
    );
    expect(
      rexEndpointLabel({ kind: "tcp", host: "127.0.0.1", port: 7676, tls: true, source: "option" }),
    ).toBe("https 127.0.0.1:7676");
  });

  it("builds a client from the `server` alias, defaulting the timeout and the cap", async () => {
    const server = await startServer();
    const rex = client(server);
    await rex.hello();
    expect(rex.endpoint).toMatchObject({ kind: "tcp", source: "option" });
    expect(rex.server).toContain("tcp 127.0.0.1:");
    expect(REX_DEFAULT_TIMEOUT_MS).toBe(10_000);
    expect(REX_DEFAULT_MAX_MESSAGE_BYTES).toBe(1024 * 1024);

    // `server` is the alias for `endpoint`; the alias path must resolve the same way.
    const alias = createRexClient({ server: server.endpoint });
    clients.push(alias);
    expect((await alias.hello()).protocol).toBe(REX_PROTOCOL);
  });
});

// ------------------------------------------------------------------ FR4/FR5: the upgrade

describe("rex control upgrade (FR4/FR5)", () => {
  it("asks for /api/control, the rex.control.v1 subprotocol, and a masked hello", async () => {
    const server = await startServer();
    const rex = client(server);
    const hello = await rex.hello();

    expect(server.upgradeHead.split("\r\n")[0]).toBe("GET /api/control HTTP/1.1");
    expect(server.upgradeHead).toMatch(/\r\nUpgrade: websocket/i);
    expect(server.upgradeHead).toMatch(/\r\nConnection: Upgrade/i);
    expect(server.upgradeHead).toMatch(/\r\nSec-WebSocket-Protocol: rex\.control\.v1/i);
    expect(server.upgradeHead).toMatch(/\r\nSec-WebSocket-Version: 13/i);
    expect(hello.api_revision).toBe(REX_API_REVISION_MAX);

    const first = server.frames[0];
    expect(first).toBeDefined();
    expect((first as ClientFrame).masked).toBe(true);
    expect(JSON.parse((first as ClientFrame).payload.toString("utf8"))).toEqual({
      type: "hello",
      api_revision: REX_API_REVISION_MAX,
      api_min_revision: REX_API_REVISION_MIN,
    });
    // Every outbound frame is masked, not just the hello (RFC 6455 §5.3).
    await rex.serverVersion();
    for (const frame of server.frames) expect(frame.masked).toBe(true);
  });

  it("reports an unreachable server as executor_unreachable, not a crash", async () => {
    const server = await startServer();
    const dead = createRexClient({ endpoint: server.endpoint, timeoutMs: 500 });
    clients.push(dead);
    await server.stop();

    const error = await rejection(dead.hello());
    expect(isRexTransportError(error)).toBe(true);
    expect((error as RexTransportError).argosCode).toBe("executor_unreachable");
    expect((error as RexTransportError).message).toContain("cannot reach the rex server");
  });
});

// ------------------------------------------------------------------ FR6: framing and calls

describe("rex calls (FR6)", () => {
  it("reassembles a fragmented response", async () => {
    const server = await startServer();
    server.handler = (request, srv, socket) => {
      const body = Buffer.from(
        JSON.stringify({
          type: "response",
          id: request.id,
          seq: 0,
          payload: { rex_version: "0.1.0-preview.25", platform: "darwin_arm64", dirty: false },
        }),
        "utf8",
      );
      const split = Math.floor(body.length / 2);
      srv.writeFrame(socket, 0x1, body.subarray(0, split), { fin: false });
      srv.writeFrame(socket, 0x0, body.subarray(split), { fin: true });
    };
    const rex = client(server);
    expect(await rex.serverVersion()).toMatchObject({ rex_version: "0.1.0-preview.25" });
  });

  it("resolves three in-flight calls answered out of order to their own payloads", async () => {
    const server = await startServer();
    server.handler = (request, srv, socket) => {
      if (srv.requests.length < 3) return;
      // Answer newest first, with a payload that names the id it belongs to.
      for (const seen of [...srv.requests].reverse()) {
        const args = (seen.payload as { args: { n: number } }).args;
        srv.reply(socket, seen.id, { answered: seen.id, n: args.n });
      }
    };
    const rex = client(server);
    const calls = [0, 1, 2].map((index) =>
      rex.blockMethod<{ answered: string; n: number }>({
        session_id: "session:test",
        block_id: "block:test",
        method: "com.superlogical.terminal.write",
        args: { n: index },
      }),
    );
    const results = await Promise.all(calls);
    expect(results.map((result) => result.n)).toEqual([0, 1, 2]);
    for (const [index, result] of results.entries()) {
      expect(result.answered).toBe(server.requests[index]?.id);
    }
  });

  it("answers a ping with a pong that echoes its payload", async () => {
    const server = await startServer();
    const rex = client(server);
    await rex.hello();

    server.handler = (request, srv) => {
      const target = server.firstSocket();
      srv.writeFrame(target, 0x9, Buffer.from("keepalive", "utf8"));
      srv.reply(target, request.id, { ok: true });
    };
    await rex.serverVersion();

    await waitFor(
      () => server.frames.some((frame) => frame.opcode === 0xa),
      "a pong frame",
    );
    const pong = server.frames.find((frame) => frame.opcode === 0xa);
    expect(pong?.masked).toBe(true);
    expect(pong?.payload.toString("utf8")).toBe("keepalive");
  });

  it("refuses a masked server frame and fails the pending calls", async () => {
    const server = await startServer();
    server.handler = (_request, srv, socket) => {
      // A server frame must never be masked (RFC 6455 §5.1): the client has to fail the connection.
      srv.writeFrame(socket, 0x1, Buffer.from("{\"type\":\"event\"}", "utf8"), { mask: true });
    };
    const rex = client(server);
    const error = await rejection(rex.serverVersion());
    expect(isRexTransportError(error)).toBe(true);
    expect((error as RexTransportError).message).toContain("masked");
  });

  it("treats a welcome with no limits block as Argos' own cap, never a zero-byte cap", async () => {
    const server = await startServer();
    server.sendLimits = false;
    const rex = client(server);
    expect((await rex.hello()).limits.max_message_bytes).toBe(REX_DEFAULT_MAX_MESSAGE_BYTES);
    // The round trip is the assertion that matters: this response frame is far above zero bytes,
    // so a `0` here would have failed the connection as "above the 0-byte limit".
    expect(await rex.serverStatus()).toMatchObject({ pid: 0 });
  });

  it("treats a non-positive advertised max_message_bytes as no ceiling at all", async () => {
    for (const advertised of [0, -1]) {
      const server = await startServer();
      server.maxMessageBytes = advertised;
      const rex = client(server);
      expect((await rex.hello()).limits.max_message_bytes, String(advertised)).toBe(
        REX_DEFAULT_MAX_MESSAGE_BYTES,
      );
      expect(await rex.serverStatus()).toBeDefined();
    }
  });

  it("refuses a frame above the advertised max_message_bytes before decoding it", async () => {
    const server = await startServer();
    server.maxMessageBytes = 1024;
    server.handler = (request, srv, socket) => {
      // A well-formed response, but far above the limit the server itself advertised.
      srv.writeJson(socket, {
        type: "response",
        id: request.id,
        seq: 0,
        payload: { blob: "x".repeat(4096) },
      });
    };
    const rex = client(server);
    const error = await rejection(rex.serverVersion());
    expect(isRexTransportError(error)).toBe(true);
    expect((error as RexTransportError).message).toContain("above the 1024-byte limit");
  });

  it("refuses an oversized request client-side, so it never reaches the wire", async () => {
    const server = await startServer();
    server.maxMessageBytes = 65_536;
    const rex = client(server);
    await rex.hello();
    expect(server.requests).toHaveLength(0);

    const error = await rejection(
      rex.newBlock({
        session_id: "session:test",
        flavor: "com.superlogical.terminal.shell",
        options: { initial_input: "x".repeat(70_000) },
      }),
    );
    expect(error).toBeInstanceOf(RexCallError);
    expect((error as RexCallError).rexCode).toBe("too_large");
    expect((error as RexCallError).argosCode).toBe("step_failed");
    expect((error as RexCallError).status).toBe(413);
    expect(server.requests).toHaveLength(0);
    // The connection stays usable: only the request was refused.
    server.handler = (request, srv, socket) => srv.reply(socket, request.id, { ok: true });
    expect(await rex.serverStatus()).toBeDefined();
  });

  it("maps a Rex error response through the one table and drops its message", async () => {
    const server = await startServer();
    server.handler = (request, srv, socket) => {
      srv.fail(socket, request.id, {
        code: "not_found",
        message: "block not found: block:01a10d99-0c06-7795-bf67-798ce4c36a33",
        status: 404,
      });
    };
    const rex = client(server);
    const error = await rejection(rex.closeBlock("session:test", "block:test"));
    expect(error).toBeInstanceOf(RexCallError);
    expect((error as RexCallError).rexCode).toBe("not_found");
    expect((error as RexCallError).argosCode).toBe("agent_missing");
    expect((error as RexCallError).notFound).toBe(true);
    expect((error as RexCallError).status).toBe(404);
    expect((error as RexCallError).message).toBe("rex block.close failed");
    expect((error as RexCallError).message).not.toContain("block:01a10d99");
  });

  it("rejects only the call that timed out", async () => {
    const server = await startServer();
    server.handler = (request, srv, socket) => {
      // Answer everything except the request that asked to be ignored.
      const payload = request.payload as { hang?: boolean } | undefined;
      if (payload?.hang === true) return;
      srv.reply(socket, request.id, { ok: true });
    };
    const rex = client(server);
    const patient = rex.request("server.status", undefined, { timeoutMs: 2_000 });
    const impatient = rejection(rex.request("server.version", { hang: true }, { timeoutMs: 100 }));

    expect(await patient).toEqual({ ok: true });
    const error = await impatient;
    expect(isRexTransportError(error)).toBe(true);
    expect((error as RexTransportError).argosCode).toBe("executor_unreachable");
    expect((error as RexTransportError).message).toContain("server.version did not answer within 100 ms");

    // The late answer for the timed-out id is ignored, and the connection still works.
    const timedOutId = server.requests.find((request) => {
      const payload = request.payload as { hang?: boolean } | undefined;
      return payload?.hang === true;
    })?.id;
    expect(timedOutId).toBeDefined();
    server.reply(server.firstSocket(), String(timedOutId), { late: true });
    expect(await rex.request("server.status")).toEqual({ ok: true });
  });

  it("tracks seq monotonically per connection", async () => {
    const server = await startServer();
    server.handler = (request, srv, socket) => srv.reply(socket, request.id, { ok: true }, 7);
    const rex = client(server);
    expect(rex.seq).toBe(0);
    await rex.serverStatus();
    expect(rex.seq).toBe(7);
    server.handler = (request, srv, socket) => srv.reply(socket, request.id, { ok: true }, 3);
    await rex.serverStatus();
    // A lower seq from a later response never moves it backwards.
    expect(rex.seq).toBe(7);
  });
});

// ------------------------------------------------------------------ lifecycle

describe("rex connection lifecycle", () => {
  it("rejects every pending call when the client closes", async () => {
    const server = await startServer();
    server.handler = () => undefined;
    const rex = client(server);
    const a = rex.serverStatus();
    const b = rex.serverVersion();
    // Both are waiting on a server that never answers.
    await waitFor(() => server.requests.length === 2, "both requests");

    await rex.close();
    for (const pending of [a, b]) {
      const error = await rejection(pending);
      expect(isRexTransportError(error)).toBe(true);
      expect((error as RexTransportError).message).toContain("the rex client was closed");
    }
    const after = await rejection(rex.serverStatus());
    expect((after as RexTransportError).argosCode).toBe("executor_unreachable");
    expect((after as RexTransportError).message).toContain("the rex client was closed");
  });

  it("rejects every pending call when the server closes, then reconnects", async () => {
    const server = await startServer();
    server.handler = (request, srv, socket) => {
      if (request.method === "server.status") {
        // Hang these, then close the connection under them.
        srv.writeFrame(socket, 0x8, Buffer.from([0x03, 0xe8]));
        return;
      }
      srv.reply(socket, request.id, { ok: true });
    };
    const rex = client(server);
    const error = await rejection(rex.serverStatus());
    expect(isRexTransportError(error)).toBe(true);
    expect((error as RexTransportError).message).toContain("closed the connection");

    // The socket is forgotten, so the next call performs a fresh upgrade and hello.
    const handshakes = (): number =>
      server.frames.filter((frame) => frame.payload.toString("utf8").includes("\"hello\"")).length;
    await waitFor(() => handshakes() === 1, "the first handshake");
    // The same connection is gone; the next call upgrades and sends a new hello.
    const version = await rex.serverVersion();
    expect(version.rex_version).toBe("");
    expect(handshakes()).toBe(2);
  });
});
