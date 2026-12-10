import { Router, type NextFunction, type Request, type Response } from "express";
import rateLimit from "express-rate-limit";
import { atlasIntegrationEnabled } from "../services/atlasTenants.js";
import {
  authenticateViewer,
  endOpenSessions,
  exchangePass,
  markSessionStarted,
  type ViewerSession,
} from "../services/assistSessions.js";
import { CommandRejectedError, sendDeviceCommand } from "../services/deviceCommands.js";
import { getDevice } from "../services/devices.js";
import { getIceServers } from "../services/portalSettings.js";
import { getSignalingReplay } from "../services/signalingSession.js";
import { toWebRtcPayload } from "../services/signalingNormalize.js";
import { hub } from "../ws/hub.js";
import type { ControlPacket } from "../types.js";

/**
 * The ATLAS viewer's API (issue #10), mounted at /api/assist/v1. A pass from
 * POST /api/s2s/v1/sessions is exchanged once for a viewer token; the token acts on its own
 * device only (no uid is ever taken from the request) and is refused by /api/admin.
 */
export const assistRouter = Router();

assistRouter.use((_req, res, next) => {
  if (!atlasIntegrationEnabled()) {
    res.status(404).json({ error: "not_found" });
    return;
  }
  next();
});

/** For the stack nginx `auth_request` on /assist: 204 when the feature is on (404 above when off). */
assistRouter.get("/enabled", (_req, res) => {
  res.status(204).end();
});

assistRouter.post(
  "/exchange",
  rateLimit({ windowMs: 60_000, max: 20, standardHeaders: true, legacyHeaders: false }),
  async (req, res) => {
    try {
      const exchanged = await exchangePass(req.body?.pass);
      if (!exchanged) {
        res.status(410).json({ error: "pass_invalid_or_used" });
        return;
      }
      const device = await getDevice(exchanged.deviceUid);
      console.log(`Assist pass exchanged: session=${exchanged.sessionId} uid=${exchanged.deviceUid}`);
      res.json({
        viewer_token: exchanged.viewerToken,
        expires_at: exchanged.expiresAt.toISOString(),
        device: { name: device?.device_name ?? null, model: device?.model ?? null },
      });
    } catch (err) {
      console.error("Assist exchange error:", err);
      res.status(500).json({ error: "internal_error" });
    }
  }
);

assistRouter.use(rateLimit({ windowMs: 60_000, max: 600, standardHeaders: true, legacyHeaders: false }));

async function requireViewer(req: Request, res: Response, next: NextFunction): Promise<void> {
  const match = /^Bearer\s+(\S+)\s*$/i.exec(req.get("authorization") ?? "");
  const viewer = await authenticateViewer(match?.[1]).catch(() => null);
  if (!viewer) {
    res.status(401).json({ error: "unauthorized" });
    return;
  }
  res.locals.viewer = viewer;
  next();
}

assistRouter.use(requireViewer);

const viewerOf = (res: Response) => res.locals.viewer as ViewerSession;

assistRouter.get("/device", async (_req, res) => {
  const viewer = viewerOf(res);
  const device = await getDevice(viewer.deviceUid);
  if (!device) {
    res.status(404).json({ error: "device_not_found" });
    return;
  }
  res.json({
    device: {
      uid: device.uid,
      name: device.device_name,
      model: device.model,
      app_version: device.app_version,
      online: hub.isDeviceOnline(device.uid),
      remote_admin_active: device.remote_admin_active,
    },
    expires_at: viewer.expiresAt.toISOString(),
  });
});

assistRouter.get("/client-config", (_req, res) => {
  res.json({ iceServers: getIceServers() });
});

/** The buffered offer/ICE for the viewer's own device (same as the admin replay). */
assistRouter.get("/signaling/replay", (_req, res) => {
  res.json({ messages: getSignalingReplay(viewerOf(res).deviceUid).map(toWebRtcPayload) });
});

async function command(
  res: Response,
  name: "START_REMOTE_ADMIN" | "STOP_REMOTE_ADMIN" | "REMOTE_UNLOCK",
  pin?: string
): Promise<void> {
  const viewer = viewerOf(res);
  try {
    const device = await getDevice(viewer.deviceUid);
    if (!device) {
      res.status(404).json({ error: "device_not_found" });
      return;
    }
    const delivery = await sendDeviceCommand(device, name, pin);
    if (name === "START_REMOTE_ADMIN") await markSessionStarted(viewer.sessionId);
    if (name === "STOP_REMOTE_ADMIN") await endOpenSessions(device.uid, "stopped");
    res.json({ ok: true, command: name, delivery });
  } catch (err) {
    if (err instanceof CommandRejectedError) {
      res.status(400).json({ error: "invalid_request", detail: err.message });
      return;
    }
    console.error(`Assist ${name} error:`, err);
    res.status(500).json({ error: "internal_error" });
  }
}

assistRouter.post("/start", (_req, res) => command(res, "START_REMOTE_ADMIN"));
assistRouter.post("/stop", (_req, res) => command(res, "STOP_REMOTE_ADMIN"));
assistRouter.post("/unlock", (req, res) =>
  command(res, "REMOTE_UNLOCK", typeof req.body?.pin === "string" ? req.body.pin.trim() || undefined : undefined)
);

assistRouter.post("/control", (req, res) => {
  const packet = req.body as ControlPacket;
  if (!packet?.action) {
    res.status(400).json({ error: "invalid_request", detail: "action is required" });
    return;
  }
  if (!hub.sendControl(viewerOf(res).deviceUid, packet)) {
    res.status(409).json({ error: "device_offline" });
    return;
  }
  res.json({ ok: true });
});
