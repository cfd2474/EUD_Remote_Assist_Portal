import { WebSocket } from "ws";
import type { ControlPacket } from "../types.js";
import {
  setDeviceOnline,
  setRemoteAdminActive,
} from "../services/devices.js";
import {
  normalizeSignaling,
  toWebRtcPayload,
  SIGNALING_HINT_PAYLOAD,
} from "../services/signalingNormalize.js";
import type { NormalizedSignaling } from "../services/signalingNormalize.js";
import {
  recordAdminToDevice,
  recordDeviceToAdmin,
  recordHintSent,
  getSignalingStatus,
  getSignalingReplay,
} from "../services/signalingSession.js";

type ClientRole = "device" | "admin";

/** Called whenever the number of admin viewers watching a device changes. */
export type ViewerCountListener = (uid: string, viewers: number) => void;

interface ConnectedClient {
  ws: WebSocket;
  role: ClientRole;
  uid?: string;
  adminSessionId?: string;
}

export class ConnectionHub {
  private devices = new Map<string, WebSocket>();
  private deviceSecrets = new Map<string, string>();
  private admins = new Map<string, Set<WebSocket>>();
  private clients = new WeakMap<WebSocket, ConnectedClient>();
  private offlineTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private viewerListeners: ViewerCountListener[] = [];

  private static readonly OFFLINE_GRACE_MS = 8_000;

  registerDevice(ws: WebSocket, uid: string, connectionSecret: string): void {
    const pendingOffline = this.offlineTimers.get(uid);
    if (pendingOffline) {
      clearTimeout(pendingOffline);
      this.offlineTimers.delete(uid);
    }

    const existing = this.devices.get(uid);
    const replacing = existing && existing !== ws;

    if (replacing) {
      console.log(`Device WebSocket replaced: uid=${uid} (keeping remote session)`);
      existing.close(4000, "Replaced by new connection");
    }

    this.devices.set(uid, ws);
    this.deviceSecrets.set(uid, connectionSecret);
    this.clients.set(ws, { ws, role: "device", uid });
    void setDeviceOnline(uid, true);

    this.broadcastToAdmins(uid, { type: "device_status", uid, online: true });
  }

  registerAdmin(ws: WebSocket, sessionId: string, watchUid?: string): void {
    this.clients.set(ws, { ws, role: "admin", adminSessionId: sessionId, uid: watchUid });

    if (watchUid) {
      if (!this.admins.has(watchUid)) {
        this.admins.set(watchUid, new Set());
      }
      this.admins.get(watchUid)!.add(ws);
      this.notifyViewerCount(watchUid);

      const online = this.isDeviceOnline(watchUid);
      ws.send(JSON.stringify({ type: "device_status", uid: watchUid, online }));
      this.sendSignalingStatus(watchUid);

      for (const message of getSignalingReplay(watchUid)) {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify(toWebRtcPayload(message)));
        }
      }
    }
  }

  unregister(ws: WebSocket): void {
    const client = this.clients.get(ws);
    if (!client) return;

    if (client.role === "device" && client.uid) {
      const uid = client.uid;
      const current = this.devices.get(uid);
      if (current === ws) {
        this.devices.delete(uid);
        this.deviceSecrets.delete(uid);

        const existing = this.offlineTimers.get(uid);
        if (existing) clearTimeout(existing);

        this.offlineTimers.set(
          uid,
          setTimeout(() => {
            this.offlineTimers.delete(uid);
            if (this.isDeviceOnline(uid)) return;

            console.log(`Device WebSocket offline: uid=${uid} (grace elapsed)`);
            void setDeviceOnline(uid, false);

            const session = getSignalingStatus(uid);
            if (!session.remoteActive) {
              void setRemoteAdminActive(uid, false);
            }

            this.broadcastToAdmins(uid, {
              type: "device_status",
              uid,
              online: false,
            });
          }, ConnectionHub.OFFLINE_GRACE_MS)
        );
      }
    }

    if (client.role === "admin" && client.uid) {
      const set = this.admins.get(client.uid);
      const removed = set?.delete(ws) ?? false;
      if (set?.size === 0) {
        this.admins.delete(client.uid);
      }
      if (removed) {
        this.notifyViewerCount(client.uid);
      }
    }

    this.clients.delete(ws);
  }

  /** Transport only: what a command means for session state lives in services/commandDispatch.ts. */
  sendToDevice(uid: string, payload: object): boolean {
    const ws = this.devices.get(uid);
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    ws.send(JSON.stringify(payload));
    return true;
  }

  sendSignalingHint(uid: string): void {
    const ws = this.devices.get(uid);
    if (!ws || ws.readyState !== WebSocket.OPEN) return;

    ws.send(JSON.stringify(SIGNALING_HINT_PAYLOAD));
    recordHintSent(uid);
    this.sendSignalingStatus(uid);
    console.log(`Signaling hint sent: uid=${uid}`);
  }

  sendControl(uid: string, packet: ControlPacket): boolean {
    const ws = this.devices.get(uid);
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return false;
    }

    ws.send(JSON.stringify({ type: "control", ...packet }));
    if (packet.action === "KEY") {
      console.log(`Control KEY uid=${uid} key=${packet.key ?? "?"}`);
    }
    return true;
  }

  ingestDeviceSignaling(uid: string, message: NormalizedSignaling): void {
    recordDeviceToAdmin(uid, message, "http");
    const payload = toWebRtcPayload(message);
    this.broadcastToAdmins(uid, payload);

    const kind = message.sdp?.type ?? "ice";
    console.log(`WebRTC ingest device→admin uid=${uid} kind=${kind} channel=http`);

    this.sendSignalingStatus(uid);
  }

  relaySignaling(from: WebSocket, message: Record<string, unknown>): void {
    const client = this.clients.get(from);
    if (!client?.uid) return;

    const normalized = normalizeSignaling(message);
    if (!normalized) return;

    // Always the socket's own device. (A target_uid in the message used to override this, which
    // let one socket signal another device; nothing legitimate sent it. Removed in T2, #10.)
    const uid = client.uid;
    const payload = toWebRtcPayload(normalized);
    const kind = normalized.sdp?.type ?? "ice";

    if (client.role === "admin") {
      const deviceWs = this.devices.get(uid);
      const wsDelivered = deviceWs?.readyState === WebSocket.OPEN;

      recordAdminToDevice(uid, normalized, "websocket", {
        queueForPoll: !wsDelivered,
      });

      if (wsDelivered) {
        const devicePayload = toWebRtcPayload(normalized);
        deviceWs!.send(JSON.stringify(devicePayload));
        console.log(`WebRTC relay admin→device uid=${uid} kind=${kind}`);
      } else {
        console.log(
          `WebRTC relay dropped: device uid=${uid} not connected (queued for GET /api/v1/signaling)`
        );
      }
      this.sendSignalingStatus(uid);
      return;
    }

    if (client.role === "device") {
      recordDeviceToAdmin(uid, normalized, "websocket");

      const adminSet = this.admins.get(uid);
      if (!adminSet?.size) {
        console.log(`WebRTC relay dropped: no admin watching uid=${uid}`);
      }
      adminSet?.forEach((adminWs) => {
        if (adminWs.readyState === WebSocket.OPEN) {
          adminWs.send(JSON.stringify(payload));
          console.log(`WebRTC relay device→admin uid=${uid} kind=${kind}`);
        }
      });
      this.sendSignalingStatus(uid);
    }
  }

  relayDeviceEvent(uid: string, event: Record<string, unknown>): void {
    this.broadcastToAdmins(uid, { type: "device_event", uid, ...event });
  }

  sendSignalingStatus(uid: string): void {
    this.broadcastToAdmins(uid, {
      type: "signaling_status",
      ...getSignalingStatus(uid),
      deviceWsConnected: this.isDeviceOnline(uid),
    });
  }

  private broadcastToAdmins(uid: string, payload: Record<string, unknown>): void {
    const set = this.admins.get(uid);
    const message = JSON.stringify(payload);
    set?.forEach((ws) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(message);
      }
    });
  }

  onViewerCountChange(listener: ViewerCountListener): void {
    this.viewerListeners.push(listener);
  }

  viewerCount(uid: string): number {
    return this.admins.get(uid)?.size ?? 0;
  }

  private notifyViewerCount(uid: string): void {
    const viewers = this.viewerCount(uid);
    for (const listener of this.viewerListeners) {
      listener(uid, viewers);
    }
  }

  /** Closes every admin socket of one session (an ATLAS viewer at its time limit); returns the uids they watched. */
  closeAdminSession(sessionId: string, code: number, reason: string): string[] {
    const uids = new Set<string>();
    for (const [uid, sockets] of this.admins) {
      for (const ws of sockets) {
        if (this.clients.get(ws)?.adminSessionId === sessionId) {
          uids.add(uid);
          ws.close(code, reason);
        }
      }
    }
    return [...uids];
  }

  isDeviceOnline(uid: string): boolean {
    const ws = this.devices.get(uid);
    return !!ws && ws.readyState === WebSocket.OPEN;
  }

  getClientUid(ws: WebSocket): string | undefined {
    return this.clients.get(ws)?.uid;
  }

  getDeviceSecret(uid: string): string | undefined {
    return this.deviceSecrets.get(uid);
  }

  disconnectDevice(uid: string): void {
    const ws = this.devices.get(uid);
    if (ws) {
      ws.close(4001, "Device removed from portal");
    }
    this.broadcastToAdmins(uid, { type: "device_removed", uid });
    this.admins.delete(uid);
  }
}

export const hub = new ConnectionHub();
