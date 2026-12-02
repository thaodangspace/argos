/**
 * The `rex` handshake's revision gate (FR5, plan Phase 1 verification 5).
 *
 * Rex versions its wire shapes by `api_revision` and refuses a client it shares no revision with,
 * so the adapter refuses a server whose negotiated revision is outside the range it was built for
 * — at the handshake, before `argos serve` registers anything, never in the middle of a step.
 *
 * Every case is a real WebSocket handshake against a loopback `node:net` server that answers the
 * `hello` itself: no Rex install, no network beyond `127.0.0.1`.
 */

import { createHash } from "node:crypto";
import { createServer, type Server } from "node:net";
import type { Duplex } from "node:stream";

import { afterEach, describe, expect, it } from "vitest";

import { createRexClient, type RexClient } from "../../src/rex/client.js";
import {
  REX_API_REVISION_MAX,
  REX_API_REVISION_MIN,
  REX_PROTOCOL,
  RexUnavailableError,
  isRexUnavailableError,
  type RexHello,
} from "../../src/rex/port.js";

const WEBSOCKET_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

/** What the fake server answers the hello with. */
interface WelcomeOptions {
  /** The revision to advertise; `null` leaves the field out, as a server with no common one does. */
  readonly apiRevision?: number | null;
  readonly apiServerRevision?: number;
  readonly protocol?: string;
  /** Close the connection instead of sending a welcome (a real `1008` refusal). */
  readonly closeBeforeWelcome?: boolean;
  readonly maxMessageBytes?: number;
  readonly reconnectToken?: string;
}

/** Minimal WebSocket server side: upgrade, mask-aware client frames, unmasked server frames. */
class TestControlServer {
  readonly frames: Buffer[] = [];
  hello: Record<string, unknown> | undefined;
  upgradeHead = "";
  endpoint = "";
  #server: Server | undefined;
  #sockets = new Set<Duplex>();

  constructor(readonly welcome: WelcomeOptions = {}) {}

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
          socket.write(
            "HTTP/1.1 101 Switching Protocols\r\n" +
              "Upgrade: websocket\r\nConnection: Upgrade\r\n" +
              `Sec-WebSocket-Accept: ${accept}\r\n` +
              `Sec-WebSocket-Protocol: ${REX_PROTOCOL}\r\n\r\n`,
          );
          upgraded = true;
        }
        for (;;) {
          if (raw.length < 2) return;
          const first = raw[0] ?? 0;
          const second = raw[1] ?? 0;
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
          if ((second & 0x80) === 0) throw new Error("the client did not mask its frame");
          if (raw.length < offset + 4 + length) return;
          const mask = raw.subarray(offset, offset + 4);
          const payload = Buffer.from(raw.subarray(offset + 4, offset + 4 + length));
          for (let index = 0; index < payload.length; index += 1) {
            payload[index] = (payload[index] ?? 0) ^ (mask[index % 4] ?? 0);
          }
          raw = raw.subarray(offset + 4 + length);
          this.frames.push(payload);
          if ((first & 0x0f) === 0x1) this.#onText(socket, payload.toString("utf8"));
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

  #onText(socket: Duplex, text: string): void {
    const message = JSON.parse(text) as Record<string, unknown>;
    if (message["type"] !== "hello") return;
    this.hello = message;
    if (this.welcome.closeBeforeWelcome === true) {
      // 1008 with no reason: "the client and the server share no API revision".
      const payload = Buffer.alloc(2);
      payload.writeUInt16BE(1008, 0);
      this.write(socket, 0x8, payload);
      socket.end();
      return;
    }
    const revision = this.welcome.apiRevision;
    const body: Record<string, unknown> = {
      type: "welcome",
      protocol: this.welcome.protocol ?? REX_PROTOCOL,
      limits: { max_message_bytes: this.welcome.maxMessageBytes ?? 1_048_576 },
      client: { id: "client:test", reconnect_token: this.welcome.reconnectToken ?? "tok_test" },
      api_server_revision: this.welcome.apiServerRevision ?? REX_API_REVISION_MAX,
    };
    if (revision !== null) body["api_revision"] = revision ?? REX_API_REVISION_MAX;
    this.write(socket, 0x1, Buffer.from(JSON.stringify(body), "utf8"));
  }

  /** Write one unmasked server frame (a server must never mask). */
  write(socket: Duplex, opcode: number, payload: Buffer, fin = true): void {
    let header: Buffer;
    if (payload.length < 126) {
      header = Buffer.from([(fin ? 0x80 : 0) | opcode, payload.length]);
    } else {
      header = Buffer.alloc(4);
      header[0] = (fin ? 0x80 : 0) | opcode;
      header[1] = 126;
      header.writeUInt16BE(payload.length, 2);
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

const servers: TestControlServer[] = [];
const clients: RexClient[] = [];

async function startServer(welcome: WelcomeOptions = {}): Promise<TestControlServer> {
  const server = new TestControlServer(welcome);
  await server.start();
  servers.push(server);
  return server;
}

function client(server: TestControlServer): RexClient {
  const created = createRexClient({ endpoint: server.endpoint, timeoutMs: 2_000 });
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

/** The quiet part of the spec: the refusal message names both sides' revisions. */
function expectRevisionRefusal(error: unknown, serverRevision: string): void {
  expect(isRexUnavailableError(error)).toBe(true);
  const unavailable = error as RexUnavailableError;
  expect(unavailable.argosCode).toBe("executor_unavailable");
  expect(unavailable.message).toContain(serverRevision);
  expect(unavailable.message).toContain(String(REX_API_REVISION_MIN));
  expect(unavailable.message).toContain(String(REX_API_REVISION_MAX));
}

describe("rex revision gate (FR5)", () => {
  it("sends hello with the built range and keeps the hello under the documented size", async () => {
    const server = await startServer();
    const rex = client(server);
    await rex.hello();

    expect(server.hello).toEqual({
      type: "hello",
      api_revision: REX_API_REVISION_MAX,
      api_min_revision: REX_API_REVISION_MIN,
    });
    expect(JSON.stringify(server.hello).length).toBeLessThan(512);
    expect(server.upgradeHead).toContain(`Sec-WebSocket-Protocol: ${REX_PROTOCOL}`);
  });

  it("accepts the oldest revision the adapter was built for", async () => {
    const server = await startServer({ apiRevision: REX_API_REVISION_MIN });
    const hello: RexHello = await client(server).hello();
    expect(hello.protocol).toBe(REX_PROTOCOL);
    expect(hello.api_revision).toBe(REX_API_REVISION_MIN);
    expect(hello.api_server_revision).toBe(REX_API_REVISION_MAX);
    expect(hello.limits.max_message_bytes).toBe(1_048_576);
  });

  it("accepts the newest revision the adapter was built for", async () => {
    const server = await startServer({ apiRevision: REX_API_REVISION_MAX });
    const hello = await client(server).hello();
    expect(hello.api_revision).toBe(REX_API_REVISION_MAX);
  });

  it("refuses a revision below the range with executor_unavailable naming both sides", async () => {
    const server = await startServer({ apiRevision: REX_API_REVISION_MIN - 1 });
    const error = await rejection(client(server).hello());
    expectRevisionRefusal(error, String(REX_API_REVISION_MIN - 1));
    expect((error as RexUnavailableError).serverRevision).toBe(REX_API_REVISION_MIN - 1);
  });

  it("refuses a revision above the range with executor_unavailable naming both sides", async () => {
    const server = await startServer({ apiRevision: REX_API_REVISION_MAX + 1 });
    const error = await rejection(client(server).hello());
    expectRevisionRefusal(error, String(REX_API_REVISION_MAX + 1));
    expect((error as RexUnavailableError).serverRevision).toBe(REX_API_REVISION_MAX + 1);
  });

  it("refuses a welcome with no api_revision at all (the no-common-revision answer)", async () => {
    // Rex leaves `api_revision` out when the two sides share no revision, and the doc reads an
    // absent field as 0 — so "absent" must be refused exactly like a below-range value.
    const server = await startServer({ apiRevision: null });
    const error = await rejection(client(server).hello());
    expectRevisionRefusal(error, "0");
    expect((error as RexUnavailableError).serverRevision).toBe(0);
  });

  it("refuses a server that closes the connection instead of welcoming", async () => {
    const server = await startServer({ closeBeforeWelcome: true });
    const error = await rejection(client(server).hello());
    expect(isRexUnavailableError(error)).toBe(true);
    expect((error as RexUnavailableError).argosCode).toBe("executor_unavailable");
    expect((error as RexUnavailableError).message).toContain("1008");
    expect((error as RexUnavailableError).message).toContain(String(REX_API_REVISION_MIN));
    expect((error as RexUnavailableError).message).toContain(String(REX_API_REVISION_MAX));
    expect((error as RexUnavailableError).serverRevision).toBeNull();
  });

  it("refuses another control protocol, naming what the server speaks", async () => {
    const server = await startServer({ protocol: "rex.control.v2" });
    const error = await rejection(client(server).hello());
    expect(isRexUnavailableError(error)).toBe(true);
    expect((error as RexUnavailableError).serverProtocol).toBe("rex.control.v2");
    expect((error as RexUnavailableError).message).toContain("rex.control.v2");
    expect((error as RexUnavailableError).argosCode).toBe("executor_unavailable");
  });

  it("returns the parsed welcome, without the reconnect token", async () => {
    const server = await startServer({ reconnectToken: "tok_secret_value" });
    const hello = await client(server).hello();
    expect(hello).toEqual({
      protocol: REX_PROTOCOL,
      api_revision: REX_API_REVISION_MAX,
      api_server_revision: REX_API_REVISION_MAX,
      limits: { max_message_bytes: 1_048_576 },
      client: { id: "client:test", resumed: false },
    });
    // The token is a credential: it is consumed for the handshake and never handed to a caller.
    expect(JSON.stringify(hello)).not.toContain("tok_secret_value");
  });

  it("handshakes once per connection, so hello() is cheap after the first call", async () => {
    const server = await startServer();
    const rex = client(server);
    await rex.hello();
    await rex.hello();
    expect(server.frames.length).toBe(1);
  });

  it("keeps the raw hello bytes small enough for the 512-byte rule", async () => {
    // The mask is 4 bytes and the JSON above is the whole frame body; a generous guard is enough to
    // catch an accidental field (a token, a version string) sneaking into the hello.
    const server = await startServer();
    await client(server).hello();
    const frame = server.frames[0];
    expect(frame).toBeDefined();
    expect((frame as Buffer).length).toBeLessThan(512);
  });
});
