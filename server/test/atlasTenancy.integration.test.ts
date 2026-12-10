/**
 * ATLAS tenancy (issue #10) against a real Postgres: the registration rules and the s2s API
 * through Express. Runs only when TEST_DATABASE_URL is set; it TRUNCATES tables, so the
 * database name must contain "test" (see enrollment.integration.test.ts).
 */
import type http from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
if (TEST_DATABASE_URL && !/test/i.test(new URL(TEST_DATABASE_URL).pathname)) {
  throw new Error("TEST_DATABASE_URL must point at a database whose name contains 'test'");
}

const SECRET_A = "s".repeat(24) + "-tenant-a-secret";
const SECRET_B = "t".repeat(24) + "-tenant-b-secret";

describe.skipIf(!TEST_DATABASE_URL)("ATLAS tenancy (Postgres)", () => {
  let pool: typeof import("../src/db/pool.js").pool;
  let registerDevice: typeof import("../src/services/devices.js").registerDevice;
  let TenantConflictError: typeof import("../src/services/devices.js").TenantConflictError;
  let loadAtlasTenants: typeof import("../src/services/atlasTenants.js").loadAtlasTenants;
  let server: http.Server;
  let base = "";

  beforeAll(async () => {
    ({ pool } = await import("../src/db/pool.js"));
    ({ registerDevice, TenantConflictError } = await import("../src/services/devices.js"));
    ({ loadAtlasTenants } = await import("../src/services/atlasTenants.js"));
    const { applyMigrations } = await import("../src/db/schema.js");
    await applyMigrations(pool);
    const { s2sRouter } = await import("../src/routes/s2s.js");
    const app = express();
    app.use(express.json());
    app.use("/api/s2s/v1", s2sRouter);
    server = app.listen(0, "127.0.0.1");
    await new Promise<void>((r) => server.once("listening", () => r()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/s2s/v1`;
  });

  beforeEach(async () => {
    loadAtlasTenants(JSON.stringify([{ id: "tenant-a", secret: SECRET_A }, { id: "tenant-b", secret: SECRET_B }]));
    await pool.query("TRUNCATE devices, enrollment_tokens, remote_sessions CASCADE");
  });

  afterAll(async () => {
    loadAtlasTenants(undefined);
    await new Promise<void>((r) => server?.close(() => r()));
    await pool?.end();
  });

  const call = (path: string, secret: string | null, init: RequestInit = {}) =>
    fetch(`${base}${path}`, {
      ...init,
      headers: { ...(secret ? { Authorization: `Bearer ${secret}` } : {}), "Content-Type": "application/json" },
    });
  const tenantToken = async (secret: string) => (await (await call("/enrollment-token", secret, { method: "POST" })).json()).token as string;
  const portalToken = async () => {
    await pool.query("INSERT INTO enrollment_tokens (token, type, description) VALUES ('portal-token', 'mdm', 'portal')");
    return "portal-token";
  };
  const register = (uid: string, token: string, secret?: string, atlasId?: string) =>
    registerDevice({ uid, device_name: uid, enrollment_token: token, app_version: "3.5.0", atlas_device_id: atlasId }, secret);
  const deviceRow = async (uid: string) =>
    (await pool.query("SELECT tenant_id, atlas_device_id FROM devices WHERE uid = $1", [uid])).rows[0];

  describe("s2s API", () => {
    it("is 404 when ATLAS_TENANTS is off, 401 without a valid secret", async () => {
      loadAtlasTenants(undefined);
      expect((await call("/enrollment-token", SECRET_A, { method: "POST" })).status).toBe(404);
      loadAtlasTenants(JSON.stringify([{ id: "tenant-a", secret: SECRET_A }]));
      expect((await call("/enrollment-token", null, { method: "POST" })).status).toBe(401);
      const wrong = await call("/enrollment-token", "x".repeat(40), { method: "POST" });
      expect(wrong.status).toBe(401);
      expect(await wrong.json()).toEqual({ error: "unauthorized" });
    });

    it("gives each tenant its own enrollment token, the same one on every call", async () => {
      const first = await (await call("/enrollment-token", SECRET_A, { method: "POST" })).json();
      const again = await (await call("/enrollment-token", SECRET_A, { method: "POST" })).json();
      const other = await (await call("/enrollment-token", SECRET_B, { method: "POST" })).json();
      expect(first).toMatchObject({ type: "mdm", tenant: "tenant-a", created: true });
      expect(again).toMatchObject({ token: first.token, created: false });
      expect(other.tenant).toBe("tenant-b");
      expect(other.token).not.toBe(first.token);
    });

    it("shows a device only to its own tenant", async () => {
      await register("uid-1", await tenantToken(SECRET_A), undefined, "atlas-dev-1");
      const own = await call("/devices/atlas-dev-1", SECRET_A);
      expect(own.status).toBe(200);
      expect(await own.json()).toMatchObject({ atlas_device_id: "atlas-dev-1", registered: true, online: false, app_version: "3.5.0" });
      const otherTenant = await call("/devices/atlas-dev-1", SECRET_B);
      expect(otherTenant.status).toBe(404);
      expect(await otherTenant.json()).toEqual({ error: "device_not_found" });
      expect((await call("/devices/no-such-device", SECRET_A)).status).toBe(404);
    });
  });

  describe("registration tenant rules", () => {
    it("binds a new device to its token's tenant; the same tenant may re-register", async () => {
      const token = await tenantToken(SECRET_A);
      const first = await register("uid-1", token);
      expect(await deviceRow("uid-1")).toMatchObject({ tenant_id: "tenant-a" });
      await register("uid-1", token, first.connection_secret);
      expect(await deviceRow("uid-1")).toMatchObject({ tenant_id: "tenant-a" });
    });

    it("lets a portal device be claimed once by a tenant, and records it", async () => {
      const first = await register("uid-1", await portalToken());
      expect((await deviceRow("uid-1")).tenant_id).toBeNull();
      await register("uid-1", await tenantToken(SECRET_A), first.connection_secret);
      expect((await deviceRow("uid-1")).tenant_id).toBe("tenant-a");
      const events = await pool.query("SELECT payload FROM device_events WHERE uid = 'uid-1' AND event = 'TENANT_CLAIMED'");
      expect(events.rows[0].payload).toEqual({ from: null, to: "tenant-a" });
    });

    it("refuses to move a tenant's device to another tenant or back to the portal", async () => {
      const first = await register("uid-1", await tenantToken(SECRET_A));
      await expect(register("uid-1", await tenantToken(SECRET_B), first.connection_secret)).rejects.toBeInstanceOf(TenantConflictError);
      await expect(register("uid-1", await portalToken(), first.connection_secret)).rejects.toBeInstanceOf(TenantConflictError);
      expect((await deviceRow("uid-1")).tenant_id).toBe("tenant-a");
    });

    it("gives an ATLAS device id to the newest registration within a tenant only", async () => {
      const tokenA = await tenantToken(SECRET_A);
      await register("old-uid", tokenA, undefined, "atlas-dev-1");
      await register("new-uid", tokenA, undefined, "atlas-dev-1");
      expect((await deviceRow("old-uid")).atlas_device_id).toBeNull();
      expect((await deviceRow("new-uid")).atlas_device_id).toBe("atlas-dev-1");
      await register("b-uid", await tenantToken(SECRET_B), undefined, "atlas-dev-1");
      expect((await deviceRow("new-uid")).atlas_device_id).toBe("atlas-dev-1");
      expect((await deviceRow("b-uid")).atlas_device_id).toBe("atlas-dev-1");
    });
  });
});
