import type { User } from "oidc-client-ts";
import { fetchSignalingReplay, sendControl } from "../api/client";
import type { ControlPacket } from "../types";

/**
 * What the remote viewer needs from the server, whoever the viewer is: a portal admin (OIDC)
 * or an ATLAS admin on /assist (a viewer token bound to one device). The viewer hooks depend
 * on this interface, not on the OIDC user.
 */
export interface ViewerBackend {
  /** Changes when the credential changes, so the WebSocket reconnects with the new one. */
  readonly key: string;
  /** The admin WebSocket's auth message. */
  wsAuthMessage(uid: string): Record<string, unknown>;
  /** Signalling the device sent that the WebSocket may have missed. */
  fetchSignalingReplay(uid: string): Promise<{ messages: Record<string, unknown>[] }>;
  /** HTTP fallback for a control packet when the WebSocket is down. */
  sendControl(uid: string, packet: ControlPacket): Promise<void>;
}

/** A signed-in portal admin. */
export function adminBackend(user: User): ViewerBackend {
  return {
    key: user.access_token,
    wsAuthMessage: (uid) => ({ type: "auth", role: "admin", uid, token: user.access_token }),
    fetchSignalingReplay: (uid) => fetchSignalingReplay(user, uid),
    sendControl: (uid, packet) => sendControl(user, uid, packet),
  };
}

const API_BASE = import.meta.env.VITE_API_BASE ?? "";

/** Calls the ATLAS viewer API (/api/assist/v1) with the viewer token. */
export async function assistFetch<T>(token: string, path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`${API_BASE}/api/assist/v1${path}`, {
    ...init,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, ...(init.headers ?? {}) },
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    throw new AssistApiError(res.status, String(body.error ?? res.statusText));
  }
  return body as T;
}

export class AssistApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string
  ) {
    super(`${status} ${code}`);
  }
}

/** An ATLAS admin on /assist: the token reaches one device only (the server ignores any uid). */
export function assistBackend(token: string): ViewerBackend {
  return {
    key: token,
    wsAuthMessage: () => ({ type: "auth", role: "viewer", token }),
    fetchSignalingReplay: () => assistFetch(token, "/signaling/replay"),
    sendControl: async (_uid, packet) => {
      await assistFetch(token, "/control", { method: "POST", body: JSON.stringify(packet) });
    },
  };
}
