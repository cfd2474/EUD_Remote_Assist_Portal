/**
 * auth_ok tells a reconnecting device whether the server still has its remote session (3.5.1).
 * The app ends a local session the server doesn't have (after a server restart), and keeps it
 * after a dropped socket, where the server still has it.
 * Runs only when TEST_DATABASE_URL is set (TRUNCATES tables; the database name must contain "test").
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer } from "ws";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Client } from "./helpers/wsClient.js";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
if (TEST_DATABASE_URL && !/test/i.test(new URL(TEST_DATABASE_URL).pathname)) {
  throw new Error("TEST_DATABASE_URL must point at a database whose name contains 'test'");
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe.skipIf(!TEST_DATABASE_URL)("device auth_ok: remote_session_active (Postgres)", () => {
  let pool: typeof import("../src/db/pool.js").pool;
  let registerDevice: typeof import("../src/services/devices.js").registerDevice;
  let dispatchCommand: typeof import("../src/services/commandDispatch.js").dispatchCommand;
  let server: http.Server;
  let wsBase = "";
  const open: Client[] = [];
  let secret = "";

  beforeAll(async () => {
    ({ pool } = await import("../src/db/pool.js"));
    ({ registerDevice } = await import("../src/services/devices.js"));
    ({ dispatchCommand } = await import("../src/services/commandDispatch.js"));
    const { applyMigrations } = await import("../src/db/schema.js");
    await applyMigrations(pool);
    const { attachWebSocketHandlers } = await import("../src/ws/handlers.js");
    server = http.createServer();
    const deviceWss = new WebSocketServer({ noServer: true });
    attachWebSocketHandlers(deviceWss, "/ws/device");
    server.on("upgrade", (req, socket, head) => {
      deviceWss.handleUpgrade(req, socket, head, (ws) => deviceWss.emit("connection", ws, req));
    });
    server.listen(0, "127.0.0.1");
    await new Promise<void>((r) => server.once("listening", () => r()));
    wsBase = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  beforeEach(async () => {
    while (open.length) open.pop()!.ws.close();
    await sleep(50);
    await pool.query("TRUNCATE devices, enrollment_tokens CASCADE");
    await pool.query("INSERT INTO enrollment_tokens (token, type, description) VALUES ('resume-token', 'mdm', 'test')");
    const reg = await registerDevice({ uid: "uid-r", device_name: "uid-r", enrollment_token: "resume-token" }, undefined);
    secret = reg.connection_secret;
  });

  afterAll(async () => {
    while (open.length) open.pop()!.ws.close();
    await new Promise<void>((r) => server?.close(() => r()));
    await pool?.end();
  });

  async function connect(): Promise<Record<string, unknown>> {
    const c = await Client.open(`${wsBase}/ws/device`);
    open.push(c);
    c.send({ type: "auth", uid: "uid-r", connection_secret: secret });
    return c.waitFor((m) => m.type === "auth_ok");
  }
  async function drop(): Promise<void> {
    open.pop()!.ws.close();
    await sleep(100);
  }

  it("is false when the server has no session (as after a restart)", async () => {
    expect((await connect()).remote_session_active).toBe(false);
  });

  it("is true after a dropped socket during a session, and false once it was stopped", async () => {
    await connect();
    await dispatchCommand("uid-r", "START_REMOTE_ADMIN");
    await drop();
    expect((await connect()).remote_session_active).toBe(true);

    await dispatchCommand("uid-r", "STOP_REMOTE_ADMIN");
    await drop();
    expect((await connect()).remote_session_active).toBe(false);
  });

  it("is true when a START waits in the queue for the device", async () => {
    await dispatchCommand("uid-r", "START_REMOTE_ADMIN"); // device offline: queued
    expect((await connect()).remote_session_active).toBe(true);
    await dispatchCommand("uid-r", "STOP_REMOTE_ADMIN");
  });
});
