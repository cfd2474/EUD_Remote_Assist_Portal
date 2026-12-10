/**
 * WebSocket device isolation (3.4.3): a socket reaches only its own device. Real OIDC admin
 * sockets and fake devices over the real WebSocket handlers, against Postgres.
 * Runs only when TEST_DATABASE_URL is set (TRUNCATES tables; the database name must contain "test").
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocket, WebSocketServer } from "ws";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { TestIssuer } from "./helpers/testIssuer.js";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
if (TEST_DATABASE_URL && !/test/i.test(new URL(TEST_DATABASE_URL).pathname)) {
  throw new Error("TEST_DATABASE_URL must point at a database whose name contains 'test'");
}

const SDP = "v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\n";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

class Client {
  readonly messages: Record<string, unknown>[] = [];
  private constructor(readonly ws: WebSocket) {
    ws.on("message", (raw) => this.messages.push(JSON.parse(raw.toString())));
  }
  static async open(url: string): Promise<Client> {
    const ws = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    return new Client(ws);
  }
  send(message: Record<string, unknown>) {
    this.ws.send(JSON.stringify(message));
  }
  /** A relayed WebRTC description of this kind (not merely the word in a status message). */
  gotSdp(kind: "offer" | "answer") {
    return this.messages.some((m) => (m.sdp as { type?: string } | undefined)?.type === kind);
  }
  gotEvent(event: string) {
    return this.messages.some((m) => m.event === event);
  }
  async waitFor(predicate: (m: Record<string, unknown>) => boolean, ms = 3000) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const hit = this.messages.find(predicate);
      if (hit) return hit;
      await sleep(25);
    }
    throw new Error(`no matching message; got ${JSON.stringify(this.messages).slice(0, 300)}`);
  }
}

describe.skipIf(!TEST_DATABASE_URL)("WebSocket device isolation (Postgres)", () => {
  const issuer = new TestIssuer();
  let pool: typeof import("../src/db/pool.js").pool;
  let registerDevice: typeof import("../src/services/devices.js").registerDevice;
  let server: http.Server;
  let wsBase = "";
  let adminToken = "";
  const open: Client[] = [];

  beforeAll(async () => {
    await issuer.start();
    process.env.OIDC_JWKS_URI = issuer.jwksUri;
    ({ pool } = await import("../src/db/pool.js"));
    ({ registerDevice } = await import("../src/services/devices.js"));
    const { applyMigrations } = await import("../src/db/schema.js");
    await applyMigrations(pool);
    const { attachWebSocketHandlers } = await import("../src/ws/handlers.js");
    server = http.createServer();
    const deviceWss = new WebSocketServer({ noServer: true });
    const adminWss = new WebSocketServer({ noServer: true });
    attachWebSocketHandlers(deviceWss, "/ws/device");
    attachWebSocketHandlers(adminWss, "/ws/admin");
    server.on("upgrade", (req, socket, head) => {
      const wss = req.url?.startsWith("/ws/device") ? deviceWss : adminWss;
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
    });
    server.listen(0, "127.0.0.1");
    await new Promise<void>((r) => server.once("listening", () => r()));
    wsBase = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
    adminToken = await issuer.adminToken();
  });

  beforeEach(async () => {
    while (open.length) open.pop()!.ws.close();
    await sleep(50);
    await pool.query("TRUNCATE devices, enrollment_tokens CASCADE");
    await pool.query("INSERT INTO enrollment_tokens (token, type, description) VALUES ('iso-token', 'mdm', 'test')");
  });

  afterAll(async () => {
    while (open.length) open.pop()!.ws.close();
    await new Promise<void>((r) => server?.close(() => r()));
    issuer.stop();
    await pool?.end();
  });

  async function device(uid: string): Promise<Client> {
    const reg = await registerDevice({ uid, device_name: uid, enrollment_token: "iso-token" }, undefined);
    const c = await Client.open(`${wsBase}/ws/device`);
    open.push(c);
    c.send({ type: "auth", uid, connection_secret: reg.connection_secret });
    await c.waitFor((m) => m.type === "auth_ok");
    return c;
  }
  async function admin(watchUid: string): Promise<Client> {
    const c = await Client.open(`${wsBase}/ws/admin`);
    open.push(c);
    c.send({ type: "auth", role: "admin", token: adminToken, uid: watchUid });
    await c.waitFor((m) => m.type === "auth_ok");
    return c;
  }

  it("a device can't send signalling into another device's admin console (target_uid)", async () => {
    await device("uid-a");
    const deviceB = await device("uid-b");
    const adminA = await admin("uid-a");
    deviceB.send({ type: "webrtc", sdp: { type: "answer", sdp: SDP }, target_uid: "uid-a" });
    await sleep(400);
    expect(adminA.gotSdp("answer")).toBe(false);
  });

  it("a device can't post events about another device", async () => {
    await device("uid-a");
    const deviceB = await device("uid-b");
    const adminA = await admin("uid-a");
    deviceB.send({ type: "device_event", uid: "uid-a", event: "SPOOFED" });
    await sleep(400);
    expect(adminA.gotEvent("SPOOFED")).toBe(false);
  });

  it("an admin watching one device can't signal another (target_uid); its own device still works", async () => {
    const deviceA = await device("uid-a");
    const deviceB = await device("uid-b");
    const adminA = await admin("uid-a");
    adminA.send({ type: "webrtc", sdp: { type: "offer", sdp: SDP }, target_uid: "uid-b" });
    await deviceA.waitFor((m) => (m.sdp as { type?: string } | undefined)?.type === "offer");
    await sleep(300);
    expect(deviceB.gotSdp("offer")).toBe(false);
  });
});
