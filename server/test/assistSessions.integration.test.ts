/**
 * ATLAS-started sessions (issue #10, T2) against a real Postgres, through the real HTTP routes
 * and WebSockets: passes, viewer tokens, scope, the WS binding, the hub hardening and the cap.
 * Runs only when TEST_DATABASE_URL is set (TRUNCATES tables; the database name must contain "test").
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { WebSocket, WebSocketServer } from "ws";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
if (TEST_DATABASE_URL && !/test/i.test(new URL(TEST_DATABASE_URL).pathname)) {
  throw new Error("TEST_DATABASE_URL must point at a database whose name contains 'test'");
}

const SECRET_A = "a".repeat(24) + "-tenant-a-secret";
const SECRET_B = "b".repeat(24) + "-tenant-b-secret";
const SDP = "v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\n";

/** A WebSocket client that keeps every message it receives. */
class Client {
  readonly messages: Record<string, unknown>[] = [];
  closedWith: number | null = null;
  private constructor(readonly ws: WebSocket) {
    ws.on("message", (raw) => this.messages.push(JSON.parse(raw.toString())));
    ws.on("close", (code) => (this.closedWith = code));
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
  async waitFor(predicate: (m: Record<string, unknown>) => boolean, ms = 3000): Promise<Record<string, unknown>> {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const hit = this.messages.find(predicate);
      if (hit) return hit;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`no matching message; got ${JSON.stringify(this.messages).slice(0, 300)}`);
  }
  close() {
    this.ws.close();
  }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe.skipIf(!TEST_DATABASE_URL)("ATLAS sessions (Postgres, HTTP + WS)", () => {
  let pool: typeof import("../src/db/pool.js").pool;
  let registerDevice: typeof import("../src/services/devices.js").registerDevice;
  let loadAtlasTenants: typeof import("../src/services/atlasTenants.js").loadAtlasTenants;
  let sessions: typeof import("../src/services/assistSessions.js");
  let server: http.Server;
  let base = "";
  let wsBase = "";
  const open: Client[] = [];

  beforeAll(async () => {
    ({ pool } = await import("../src/db/pool.js"));
    ({ registerDevice } = await import("../src/services/devices.js"));
    ({ loadAtlasTenants } = await import("../src/services/atlasTenants.js"));
    sessions = await import("../src/services/assistSessions.js");
    const { applyMigrations } = await import("../src/db/schema.js");
    await applyMigrations(pool);
    const { s2sRouter } = await import("../src/routes/s2s.js");
    const { assistRouter } = await import("../src/routes/assist.js");
    const { adminApiRouter } = await import("../src/routes/adminApi.js");
    const { attachWebSocketHandlers } = await import("../src/ws/handlers.js");

    const app = express();
    app.use(express.json());
    app.use("/api/s2s/v1", s2sRouter);
    app.use("/api/assist/v1", assistRouter);
    app.use("/api/admin", adminApiRouter);
    server = http.createServer(app);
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
    const port = (server.address() as AddressInfo).port;
    base = `http://127.0.0.1:${port}`;
    wsBase = `ws://127.0.0.1:${port}`;
  });

  beforeEach(async () => {
    while (open.length) open.pop()!.close();
    await sleep(50);
    loadAtlasTenants(JSON.stringify([{ id: "tenant-a", secret: SECRET_A }, { id: "tenant-b", secret: SECRET_B }]));
    await pool.query("TRUNCATE devices, enrollment_tokens, remote_sessions CASCADE");
  });

  afterAll(async () => {
    while (open.length) open.pop()!.close();
    loadAtlasTenants(undefined);
    await new Promise<void>((r) => server?.close(() => r()));
    await pool?.end();
  });

  const http_ = (path: string, auth: string | null, init: RequestInit = {}) =>
    fetch(`${base}${path}`, {
      ...init,
      headers: { ...(auth ? { Authorization: `Bearer ${auth}` } : {}), "Content-Type": "application/json" },
    });
  const tenantToken = async (secret: string) =>
    (await (await http_("/api/s2s/v1/enrollment-token", secret, { method: "POST" })).json()).token as string;

  /** Registers a device in a tenant and connects it over the device WebSocket. */
  async function onlineDevice(uid: string, secret: string, atlasId: string): Promise<Client> {
    const reg = await registerDevice(
      { uid, device_name: `name-${uid}`, model: "Pixel", enrollment_token: await tenantToken(secret), atlas_device_id: atlasId },
      undefined
    );
    const device = await Client.open(`${wsBase}/ws/device`);
    open.push(device);
    device.send({ type: "auth", uid, connection_secret: reg.connection_secret });
    await device.waitFor((m) => m.type === "auth_ok");
    return device;
  }
  const newSession = (secret: string, atlasId: string, admin: unknown = { id: "jdoe", name: "Jane Doe" }) =>
    http_("/api/s2s/v1/sessions", secret, { method: "POST", body: JSON.stringify({ atlas_device_id: atlasId, admin }) });
  const passOf = (viewerUrl: string) => new URL(viewerUrl).hash.replace(/^#pass=/, "");
  async function viewerToken(secret: string, atlasId: string): Promise<{ token: string; sessionId: string }> {
    const body = await (await newSession(secret, atlasId)).json();
    const ex = await (await http_("/api/assist/v1/exchange", null, { method: "POST", body: JSON.stringify({ pass: passOf(body.viewer_url) }) })).json();
    return { token: ex.viewer_token, sessionId: body.session_id };
  }

  describe("POST /api/s2s/v1/sessions", () => {
    it("issues a pass in the URL fragment for an online device of the tenant, stored only as a hash", async () => {
      await onlineDevice("uid-a", SECRET_A, "atlas-1");
      const res = await newSession(SECRET_A, "atlas-1");
      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.viewer_url).toMatch(/\/assist#pass=[A-Za-z0-9_-]{43}$/);
      expect(new Date(body.expires_at).getTime()).toBeGreaterThan(Date.now());
      const row = (await pool.query("SELECT * FROM remote_sessions WHERE id = $1", [body.session_id])).rows[0];
      expect(row).toMatchObject({ source: "atlas", tenant_id: "tenant-a", device_uid: "uid-a", admin_id: "jdoe", admin_name: "Jane Doe" });
      expect(row.pass_hash).not.toBe(passOf(body.viewer_url));
      expect(row.pass_hash).toMatch(/^[0-9a-f]{64}$/);
    });

    it("answers 404 for another tenant's device, 409 offline, 400 without the admin", async () => {
      await onlineDevice("uid-a", SECRET_A, "atlas-1");
      expect((await newSession(SECRET_B, "atlas-1")).status).toBe(404);
      await registerDevice({ uid: "uid-off", device_name: "off", enrollment_token: await tenantToken(SECRET_A), atlas_device_id: "atlas-off" }, undefined);
      const offline = await newSession(SECRET_A, "atlas-off");
      expect(offline.status).toBe(409);
      expect(await offline.json()).toEqual({ error: "device_offline" });
      const bad = await newSession(SECRET_A, "atlas-1", { id: "jdoe" });
      expect(bad.status).toBe(400);
      expect((await bad.json()).error).toBe("invalid_request");
    });
  });

  describe("pass exchange", () => {
    it("works once; a reused or expired pass gets the same 410", async () => {
      await onlineDevice("uid-a", SECRET_A, "atlas-1");
      const pass = passOf((await (await newSession(SECRET_A, "atlas-1")).json()).viewer_url);
      const ok = await http_("/api/assist/v1/exchange", null, { method: "POST", body: JSON.stringify({ pass }) });
      expect(ok.status).toBe(200);
      expect(await ok.json()).toMatchObject({ viewer_token: expect.any(String), device: { name: "name-uid-a", model: "Pixel" } });
      const again = await http_("/api/assist/v1/exchange", null, { method: "POST", body: JSON.stringify({ pass }) });
      expect(again.status).toBe(410);
      expect(await again.json()).toEqual({ error: "pass_invalid_or_used" });

      const late = await (await newSession(SECRET_A, "atlas-1")).json();
      await pool.query("UPDATE remote_sessions SET pass_expires_at = NOW() - INTERVAL '1 second' WHERE id = $1", [late.session_id]);
      expect((await http_("/api/assist/v1/exchange", null, { method: "POST", body: JSON.stringify({ pass: passOf(late.viewer_url) }) })).status).toBe(410);
    });
  });

  describe("viewer token scope", () => {
    it("acts on its own device only and is refused by the admin API", async () => {
      const device = await onlineDevice("uid-a", SECRET_A, "atlas-1");
      const { token, sessionId } = await viewerToken(SECRET_A, "atlas-1");
      const info = await (await http_("/api/assist/v1/device", token)).json();
      expect(info.device).toMatchObject({ uid: "uid-a", online: true });

      const start = await http_("/api/assist/v1/start", token, { method: "POST" });
      expect(start.status).toBe(200);
      await device.waitFor((m) => m.command === "START_REMOTE_ADMIN");
      expect((await pool.query("SELECT started_at FROM remote_sessions WHERE id = $1", [sessionId])).rows[0].started_at).not.toBeNull();

      expect((await http_("/api/assist/v1/enabled", null)).status).toBe(204);
      const replay = await http_("/api/assist/v1/signaling/replay", token);
      expect(replay.status).toBe(200);
      expect(Array.isArray((await replay.json()).messages)).toBe(true);
      expect((await http_("/api/assist/v1/signaling/replay", null)).status).toBe(401);

      expect((await http_("/api/admin/devices", token)).status).toBe(401);
      expect((await http_("/api/assist/v1/device", "x".repeat(43))).status).toBe(401);
      expect((await http_("/api/assist/v1/device", null)).status).toBe(401);
    });

    it("binds the viewer WebSocket to its own device and ignores target_uid", async () => {
      const deviceA = await onlineDevice("uid-a", SECRET_A, "atlas-1");
      const deviceB = await onlineDevice("uid-b", SECRET_A, "atlas-2");
      const { token } = await viewerToken(SECRET_A, "atlas-1");
      const viewer = await Client.open(`${wsBase}/ws/admin`);
      open.push(viewer);
      viewer.send({ type: "auth", role: "viewer", token, uid: "uid-b" });
      expect((await viewer.waitFor((m) => m.type === "auth_ok")).uid).toBe("uid-a");

      viewer.send({ type: "webrtc", sdp: { type: "offer", sdp: SDP }, target_uid: "uid-b" });
      await deviceA.waitFor((m) => JSON.stringify(m).includes("offer"));
      await sleep(300);
      expect(deviceB.messages.some((m) => JSON.stringify(m).includes("offer"))).toBe(false);
    });

    it("drops device events a socket posts about another device", async () => {
      await onlineDevice("uid-a", SECRET_A, "atlas-1");
      const deviceB = await onlineDevice("uid-b", SECRET_A, "atlas-2");
      const { token } = await viewerToken(SECRET_A, "atlas-1");
      const viewer = await Client.open(`${wsBase}/ws/admin`);
      open.push(viewer);
      viewer.send({ type: "auth", role: "viewer", token });
      await viewer.waitFor((m) => m.type === "auth_ok");
      deviceB.send({ type: "device_event", uid: "uid-a", event: "SPOOFED" });
      await sleep(300);
      expect(viewer.messages.some((m) => m.event === "SPOOFED")).toBe(false);
    });

    it("refuses a viewer WebSocket with a bad token, or with the feature off", async () => {
      const bad = await Client.open(`${wsBase}/ws/admin`);
      open.push(bad);
      bad.send({ type: "auth", role: "viewer", token: "y".repeat(43) });
      await sleep(300);
      expect(bad.closedWith).toBe(4003);

      loadAtlasTenants(undefined);
      expect((await http_("/api/assist/v1/exchange", null, { method: "POST", body: "{}" })).status).toBe(404);
      expect((await http_("/api/assist/v1/enabled", null)).status).toBe(404);
    });
  });

  describe("session end and audit", () => {
    it("ends a session at its time limit and the token stops working", async () => {
      await onlineDevice("uid-a", SECRET_A, "atlas-1");
      const { token, sessionId } = await viewerToken(SECRET_A, "atlas-1");
      await pool.query("UPDATE remote_sessions SET viewer_expires_at = NOW() - INTERVAL '1 second' WHERE id = $1", [sessionId]);
      const capped = await sessions.sweepAssistSessions();
      expect(capped).toEqual([{ sessionId, deviceUid: "uid-a" }]);
      expect((await pool.query("SELECT end_reason FROM remote_sessions WHERE id = $1", [sessionId])).rows[0].end_reason).toBe("max_length");
      expect((await http_("/api/assist/v1/device", token)).status).toBe(401);
    });

    it("ends unused passes as pass_expired, and records portal sessions with their admin", async () => {
      await onlineDevice("uid-a", SECRET_A, "atlas-1");
      const unused = await (await newSession(SECRET_A, "atlas-1")).json();
      await pool.query("UPDATE remote_sessions SET pass_expires_at = NOW() - INTERVAL '1 second' WHERE id = $1", [unused.session_id]);
      await sessions.sweepAssistSessions();
      expect((await pool.query("SELECT end_reason FROM remote_sessions WHERE id = $1", [unused.session_id])).rows[0].end_reason).toBe("pass_expired");

      await sessions.recordPortalSessionStart("uid-a", "oidc-sub-1", "admin@example.test");
      expect(await sessions.endOpenSessions("uid-a", "last_viewer_left")).toBe(1);
      const portal = (await pool.query("SELECT * FROM remote_sessions WHERE source = 'portal'")).rows[0];
      expect(portal).toMatchObject({ admin_id: "oidc-sub-1", admin_name: "admin@example.test", end_reason: "last_viewer_left" });
    });
  });
});
