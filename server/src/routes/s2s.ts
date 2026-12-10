import { randomBytes } from "node:crypto";
import { Router, type NextFunction, type Request, type Response } from "express";
import rateLimit from "express-rate-limit";
import { pool } from "../db/pool.js";
import { config } from "../config.js";
import { atlasIntegrationEnabled, authenticateTenant } from "../services/atlasTenants.js";
import { issuePass } from "../services/assistSessions.js";
import { hub } from "../ws/hub.js";

/**
 * Server-to-server API for ATLAS (issue #10), mounted at /api/s2s/v1. Each call authenticates
 * with its tenant secret (Authorization: Bearer) and sees only that tenant's token and devices.
 * Off (404) unless ATLAS_TENANTS holds a valid tenant. See docs/atlas-integration.md.
 */
export const s2sRouter = Router();

const NOT_FOUND = { error: "not_found" };

s2sRouter.use((_req, res, next) => {
  if (!atlasIntegrationEnabled()) {
    res.status(404).json(NOT_FOUND);
    return;
  }
  next();
});

s2sRouter.use(
  rateLimit({ windowMs: 60_000, max: 60, standardHeaders: true, legacyHeaders: false })
);

function requireTenant(req: Request, res: Response, next: NextFunction): void {
  const header = req.get("authorization") ?? "";
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  const tenantId = authenticateTenant(match?.[1]);
  if (!tenantId) {
    console.log(`S2S ${req.method} ${req.path} 401 ip=${req.ip}`);
    res.status(401).json({ error: "unauthorized" });
    return;
  }
  res.locals.tenantId = tenantId;
  next();
}

s2sRouter.use(requireTenant);

/** The calling tenant's MDM enrollment token: created on the first call, the same one after. */
s2sRouter.post("/enrollment-token", async (_req, res) => {
  const tenantId = res.locals.tenantId as string;
  try {
    const existing = await pool.query<{ token: string }>(
      `SELECT token FROM enrollment_tokens
       WHERE tenant_id = $1 AND type = 'mdm' AND is_active = TRUE
       ORDER BY created_at LIMIT 1`,
      [tenantId]
    );
    if (existing.rows[0]) {
      res.json({ token: existing.rows[0].token, type: "mdm", tenant: tenantId, created: false });
      return;
    }
    // The partial unique index keeps one active MDM token per tenant, even under concurrent calls.
    const inserted = await pool.query<{ token: string }>(
      `INSERT INTO enrollment_tokens (token, type, max_uses, expires_at, description, tenant_id, is_active)
       VALUES ($1, 'mdm', NULL, NULL, $2, $3, TRUE)
       ON CONFLICT DO NOTHING RETURNING token`,
      [randomBytes(24).toString("hex"), `ATLAS tenant ${tenantId}`, tenantId]
    );
    const token =
      inserted.rows[0]?.token ??
      (
        await pool.query<{ token: string }>(
          `SELECT token FROM enrollment_tokens
           WHERE tenant_id = $1 AND type = 'mdm' AND is_active = TRUE LIMIT 1`,
          [tenantId]
        )
      ).rows[0]?.token;
    console.log(`S2S enrollment token ${inserted.rows[0] ? "created" : "returned"}: tenant=${tenantId}`);
    res.json({ token, type: "mdm", tenant: tenantId, created: Boolean(inserted.rows[0]) });
  } catch (err) {
    console.error("S2S enrollment token error:", err);
    res.status(500).json({ error: "internal_error" });
  }
});

/** A device of the calling tenant, by ATLAS's id. Another tenant's device looks like a missing one. */
s2sRouter.get("/devices/:atlasDeviceId", async (req, res) => {
  const tenantId = res.locals.tenantId as string;
  try {
    const result = await pool.query<{
      atlas_device_id: string;
      is_online: boolean;
      app_version: string | null;
      last_seen_at: Date | null;
      remote_admin_active: boolean;
    }>(
      `SELECT atlas_device_id, is_online, app_version, last_seen_at, remote_admin_active
       FROM devices WHERE tenant_id = $1 AND atlas_device_id = $2`,
      [tenantId, req.params.atlasDeviceId]
    );
    const device = result.rows[0];
    if (!device) {
      res.status(404).json({ error: "device_not_found" });
      return;
    }
    res.json({
      atlas_device_id: device.atlas_device_id,
      registered: true,
      online: device.is_online,
      app_version: device.app_version,
      last_seen_at: device.last_seen_at ? device.last_seen_at.toISOString() : null,
      remote_session_active: device.remote_admin_active,
    });
  } catch (err) {
    console.error("S2S device lookup error:", err);
    res.status(500).json({ error: "internal_error" });
  }
});

const boundedString = (value: unknown, max = 200): string | null =>
  typeof value === "string" && value.trim() && value.trim().length <= max ? value.trim() : null;

/**
 * A pass for one device of the calling tenant: ATLAS opens viewer_url in the admin's browser.
 * The pass is single use and expires after ASSIST_PASS_TTL_SECONDS; the device must be online.
 */
s2sRouter.post("/sessions", async (req, res) => {
  const tenantId = res.locals.tenantId as string;
  const atlasDeviceId = boundedString(req.body?.atlas_device_id);
  const adminId = boundedString(req.body?.admin?.id);
  const adminName = boundedString(req.body?.admin?.name);
  if (!atlasDeviceId || !adminId || !adminName) {
    res.status(400).json({
      error: "invalid_request",
      detail: "atlas_device_id, admin.id and admin.name are required strings of at most 200 characters",
    });
    return;
  }
  try {
    const result = await pool.query<{ uid: string }>(
      "SELECT uid FROM devices WHERE tenant_id = $1 AND atlas_device_id = $2",
      [tenantId, atlasDeviceId]
    );
    const uid = result.rows[0]?.uid;
    if (!uid) {
      res.status(404).json({ error: "device_not_found" });
      return;
    }
    if (!hub.isDeviceOnline(uid)) {
      res.status(409).json({ error: "device_offline" });
      return;
    }
    const issued = await issuePass({ tenantId, deviceUid: uid, atlasDeviceId, adminId, adminName });
    console.log(`S2S session pass issued: tenant=${tenantId} uid=${uid} admin=${adminId} session=${issued.sessionId}`);
    res.status(201).json({
      // The pass rides in the fragment: browsers don't send it to servers or in Referer.
      viewer_url: `${config.assist.viewerBaseUrl}/assist#pass=${issued.pass}`,
      expires_at: issued.expiresAt.toISOString(),
      session_id: issued.sessionId,
    });
  } catch (err) {
    console.error("S2S session error:", err);
    res.status(500).json({ error: "internal_error" });
  }
});
