import { createHash, randomBytes, randomUUID } from "node:crypto";
import { config } from "../config.js";
import { pool } from "../db/pool.js";

/**
 * Remote sessions and their audit trail (ATLAS issue #10).
 * ATLAS sessions: a single-use pass (60 s) → a viewer token bound to one device, capped at
 * ASSIST_MAX_SESSION_MINUTES. Only SHA-256 hashes of passes and tokens are stored.
 * Portal sessions are audited here too, with the admin's OIDC identity.
 */

export type EndReason = "last_viewer_left" | "stopped" | "max_length" | "pass_expired";

export interface ViewerSession {
  sessionId: string;
  tenantId: string | null;
  deviceUid: string;
  adminId: string;
  expiresAt: Date;
}

const sha256 = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");
const newSecret = () => randomBytes(32).toString("base64url");

export interface IssuedPass {
  sessionId: string;
  pass: string;
  expiresAt: Date;
}

/** A pass for one device, for ATLAS to hand to the admin's browser. */
export async function issuePass(input: {
  tenantId: string;
  deviceUid: string;
  atlasDeviceId: string;
  adminId: string;
  adminName: string;
}): Promise<IssuedPass> {
  const sessionId = randomUUID();
  const pass = newSecret();
  const result = await pool.query<{ pass_expires_at: Date }>(
    `INSERT INTO remote_sessions
       (id, source, tenant_id, device_uid, atlas_device_id, admin_id, admin_name,
        pass_issued_at, pass_hash, pass_expires_at)
     VALUES ($1, 'atlas', $2, $3, $4, $5, $6, NOW(), $7, NOW() + make_interval(secs => $8))
     RETURNING pass_expires_at`,
    [
      sessionId,
      input.tenantId,
      input.deviceUid,
      input.atlasDeviceId,
      input.adminId,
      input.adminName,
      sha256(pass),
      config.assist.passTtlSeconds,
    ]
  );
  return { sessionId, pass, expiresAt: result.rows[0].pass_expires_at };
}

export interface ExchangedPass extends ViewerSession {
  viewerToken: string;
}

/** Trades an unused, unexpired pass for a viewer token, atomically. Anything else returns null. */
export async function exchangePass(pass: string): Promise<ExchangedPass | null> {
  if (typeof pass !== "string" || pass.length < 20 || pass.length > 200) return null;
  const viewerToken = newSecret();
  const result = await pool.query<{
    id: string;
    tenant_id: string | null;
    device_uid: string;
    admin_id: string;
    viewer_expires_at: Date;
  }>(
    `UPDATE remote_sessions
       SET pass_used_at = NOW(),
           viewer_token_hash = $2,
           viewer_expires_at = NOW() + make_interval(mins => $3)
     WHERE pass_hash = $1 AND pass_used_at IS NULL AND pass_expires_at > NOW() AND ended_at IS NULL
     RETURNING id, tenant_id, device_uid, admin_id, viewer_expires_at`,
    [sha256(pass), sha256(viewerToken), config.assist.maxSessionMinutes]
  );
  const row = result.rows[0];
  if (!row) return null;
  return {
    sessionId: row.id,
    tenantId: row.tenant_id,
    deviceUid: row.device_uid,
    adminId: row.admin_id,
    expiresAt: row.viewer_expires_at,
    viewerToken,
  };
}

/** The live viewer session for a token, or null (unknown, expired or ended). */
export async function authenticateViewer(token: string | undefined): Promise<ViewerSession | null> {
  if (!token || token.length < 20 || token.length > 200) return null;
  const result = await pool.query<{
    id: string;
    tenant_id: string | null;
    device_uid: string;
    admin_id: string;
    viewer_expires_at: Date;
  }>(
    `SELECT id, tenant_id, device_uid, admin_id, viewer_expires_at FROM remote_sessions
     WHERE viewer_token_hash = $1 AND viewer_expires_at > NOW() AND ended_at IS NULL`,
    [sha256(token)]
  );
  const row = result.rows[0];
  return row
    ? { sessionId: row.id, tenantId: row.tenant_id, deviceUid: row.device_uid, adminId: row.admin_id, expiresAt: row.viewer_expires_at }
    : null;
}

export async function markSessionStarted(sessionId: string): Promise<void> {
  await pool.query("UPDATE remote_sessions SET started_at = COALESCE(started_at, NOW()) WHERE id = $1", [sessionId]);
}

/** A portal admin pressed Connect (START_REMOTE_ADMIN from the admin API). */
export async function recordPortalSessionStart(deviceUid: string, adminId: string, adminName: string | null): Promise<void> {
  await pool.query(
    `INSERT INTO remote_sessions (id, source, device_uid, admin_id, admin_name, started_at)
     VALUES ($1, 'portal', $2, $3, $4, NOW())`,
    [randomUUID(), deviceUid, adminId, adminName]
  );
}

/** Ends every open session (portal and ATLAS) on a device; returns how many. */
export async function endOpenSessions(deviceUid: string, reason: EndReason): Promise<number> {
  const result = await pool.query(
    `UPDATE remote_sessions SET ended_at = NOW(), end_reason = $2
     WHERE device_uid = $1 AND ended_at IS NULL AND (started_at IS NOT NULL OR pass_used_at IS NOT NULL)`,
    [deviceUid, reason]
  );
  return result.rowCount ?? 0;
}

export async function endSession(sessionId: string, reason: EndReason): Promise<void> {
  await pool.query(
    "UPDATE remote_sessions SET ended_at = NOW(), end_reason = $2 WHERE id = $1 AND ended_at IS NULL",
    [sessionId, reason]
  );
}

/**
 * Housekeeping: passes never used in time end as pass_expired; viewer sessions past their cap
 * end as max_length. Returns the capped ones, for the caller to close sockets and stop devices.
 */
export async function sweepAssistSessions(): Promise<{ sessionId: string; deviceUid: string }[]> {
  await pool.query(
    `UPDATE remote_sessions SET ended_at = NOW(), end_reason = 'pass_expired'
     WHERE source = 'atlas' AND ended_at IS NULL AND pass_used_at IS NULL AND pass_expires_at <= NOW()`
  );
  const capped = await pool.query<{ id: string; device_uid: string }>(
    `UPDATE remote_sessions SET ended_at = NOW(), end_reason = 'max_length'
     WHERE ended_at IS NULL AND viewer_expires_at IS NOT NULL AND viewer_expires_at <= NOW()
     RETURNING id, device_uid`
  );
  return capped.rows.map((r) => ({ sessionId: r.id, deviceUid: r.device_uid }));
}
