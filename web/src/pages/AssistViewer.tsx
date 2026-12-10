import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { RemoteViewer } from "../components/RemoteViewer";
import { useAdminWebSocket } from "../hooks/useAdminWebSocket";
import { useStreamLayout } from "../hooks/device/useStreamLayout";
import { isLayoutEvent } from "../utils/streamDimensions";
import { AssistApiError, assistBackend, assistFetch } from "../viewer/backend";
import { takePassFromLocation } from "../viewer/assistPass";

/**
 * /assist: remote view of ONE device for an ATLAS admin (ATLAS issue #10). ATLAS opens this
 * page with a single-use pass in the URL fragment. The page removes it from the address bar at
 * once, exchanges it for a viewer token kept in memory only, and shows that device. No portal
 * sign-in, no device list, nothing else.
 */

type Phase =
  | { kind: "loading" }
  | { kind: "ready" }
  | { kind: "error"; message: string }
  | { kind: "ended"; message: string };

interface AssistDevice {
  uid: string;
  name: string | null;
  model: string | null;
  online: boolean;
}

const API_BASE = import.meta.env.VITE_API_BASE ?? "";

function errorMessage(status: number, code: string): string {
  if (status === 404) return "Remote Assist for ATLAS isn't available on this server.";
  if (status === 410 || code === "pass_invalid_or_used") {
    return "This link has already been used or has expired. Start Remote Assist again from ATLAS.";
  }
  return "Remote Assist couldn't start. Start it again from ATLAS.";
}

export function AssistViewer() {
  const [phase, setPhase] = useState<Phase>({ kind: "loading" });
  const [token, setToken] = useState<string | null>(null);
  const [expiresAt, setExpiresAt] = useState<number | null>(null);
  const [device, setDevice] = useState<AssistDevice | null>(null);
  const [iceServers, setIceServers] = useState<RTCIceServer[] | undefined>(undefined);
  const exchanged = useRef(false);

  // 1. Take the pass from the fragment (and out of the address bar) and exchange it, once.
  useEffect(() => {
    if (exchanged.current) return;
    exchanged.current = true;
    const pass = takePassFromLocation(window.location, window.history);
    if (!pass) {
      setPhase({ kind: "error", message: "This page opens only from ATLAS (Remote Assist)." });
      return;
    }
    void (async () => {
      const res = await fetch(`${API_BASE}/api/assist/v1/exchange`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pass }),
      }).catch(() => null);
      const body = res ? ((await res.json().catch(() => ({}))) as Record<string, unknown>) : {};
      if (!res || !res.ok) {
        setPhase({ kind: "error", message: errorMessage(res?.status ?? 0, String(body.error ?? "")) });
        return;
      }
      setToken(String(body.viewer_token));
      setExpiresAt(Date.parse(String(body.expires_at)));
    })();
  }, []);

  // 2. The device and the ICE servers, with the viewer token.
  useEffect(() => {
    if (!token) return;
    void (async () => {
      try {
        const [info, config] = await Promise.all([
          assistFetch<{ device: AssistDevice }>(token, "/device"),
          assistFetch<{ iceServers: RTCIceServer[] }>(token, "/client-config"),
        ]);
        setDevice(info.device);
        setIceServers(config.iceServers);
        setPhase({ kind: "ready" });
      } catch (err) {
        const e = err instanceof AssistApiError ? err : new AssistApiError(0, "");
        setPhase({ kind: "error", message: errorMessage(e.status, e.code) });
      }
    })();
  }, [token]);

  // 3. The session's time limit (the server closes it too).
  useEffect(() => {
    if (!expiresAt) return;
    const timer = setTimeout(
      () => setPhase({ kind: "ended", message: "The Remote Assist session reached its time limit." }),
      Math.max(0, expiresAt - Date.now())
    );
    return () => clearTimeout(timer);
  }, [expiresAt]);

  const backend = useMemo(() => (token ? assistBackend(token) : null), [token]);
  const live = phase.kind === "ready" ? backend : null;
  const { connected, deviceOnline, deviceReconnecting, lastEvent, signalingStatus, sendWebRtc, sendControl, setWebRtcHandler } =
    useAdminWebSocket(device?.uid, live);
  const layout = useStreamLayout();
  const { apply: applyLayout } = layout;

  const [sessionCount, setSessionCount] = useState(0);
  const [readyForSession, setReadyForSession] = useState(0);
  const [pin, setPin] = useState("");
  const [note, setNote] = useState<string | null>(null);
  const started = useRef(false);

  const start = useCallback(async () => {
    if (!token) return;
    try {
      await assistFetch(token, "/start", { method: "POST" });
      setSessionCount((n) => n + 1);
    } catch {
      setNote("The device didn't accept the request. Try again from ATLAS.");
    }
  }, [token]);

  // Start once the device and our link are up: the ATLAS admin already asked for Remote Assist.
  useEffect(() => {
    if (phase.kind === "ready" && connected && deviceOnline && !started.current) {
      started.current = true;
      void start();
    }
  }, [phase.kind, connected, deviceOnline, start]);

  useEffect(() => {
    if (lastEvent?.event === "WEBRTC_READY") setReadyForSession(sessionCount);
    if (isLayoutEvent(String(lastEvent?.event))) applyLayout(lastEvent?.payload);
    if (lastEvent?.event === "DEVICE_LOCKED") setNote("The device is locked. Enter its PIN to unlock it.");
    const payload = lastEvent?.payload as Record<string, unknown> | undefined;
    if (lastEvent?.event === "COMMAND_HANDLED" && payload?.command === "REMOTE_UNLOCK") setNote("Unlocked.");
    if (lastEvent?.event === "COMMAND_FAILED" && payload?.command === "REMOTE_UNLOCK") {
      setNote(typeof payload.error === "string" ? `Unlock failed: ${payload.error}` : "Unlock failed.");
    }
  }, [lastEvent, sessionCount, applyLayout]);

  const stop = async () => {
    if (token) await assistFetch(token, "/stop", { method: "POST" }).catch(() => undefined);
    setPhase({ kind: "ended", message: "Remote Assist ended. You can close this tab." });
  };

  const unlock = async () => {
    if (!token || !pin.trim()) return;
    try {
      await assistFetch(token, "/unlock", { method: "POST", body: JSON.stringify({ pin: pin.trim() }) });
      setNote("Unlock sent to the device.");
    } catch {
      setNote("Unlock couldn't be sent.");
    }
    setPin("");
  };

  if (phase.kind !== "ready" || !device || !backend) {
    const text =
      phase.kind === "loading" ? "Opening Remote Assist…" : phase.kind === "error" || phase.kind === "ended" ? phase.message : "";
    return (
      <div className="page assist-page">
        <div className="page-header">
          <h1>Remote Assist</h1>
          <p className={phase.kind === "error" ? "error" : "loading"}>{text}</p>
        </div>
      </div>
    );
  }

  const deviceStreamReady =
    sessionCount > 0 &&
    readyForSession === sessionCount &&
    (lastEvent?.event === "WEBRTC_READY" ||
      lastEvent?.event === "REMOTE_SESSION_STARTED" ||
      lastEvent?.event === "REMOTE_READY");

  return (
    <div className="page assist-page">
      <div className="page-header">
        <h1>Remote Assist: {device.name ?? device.uid}</h1>
        <p>
          {device.model ?? ""} · {deviceOnline ? "Online" : deviceReconnecting ? "Reconnecting…" : "Offline"}
        </p>
      </div>
      {note ? <p className="action-message">{note}</p> : null}
      <section className="panel">
        <div className="portal-config-actions">
          <button type="button" className="btn-disconnect" onClick={() => void stop()}>
            End Remote Assist
          </button>
          <input
            type="password"
            inputMode="numeric"
            autoComplete="off"
            placeholder="Device PIN"
            value={pin}
            onChange={(e) => setPin(e.target.value)}
          />
          <button type="button" onClick={() => void unlock()} disabled={!pin.trim()}>
            Unlock
          </button>
        </div>
        <RemoteViewer
          uid={device.uid}
          backend={backend}
          iceServers={iceServers}
          sendWebRtc={sendWebRtc}
          sendControl={sendControl}
          onSignaling={setWebRtcHandler}
          active={sessionCount > 0}
          deviceOnline={deviceOnline || deviceReconnecting}
          deviceReconnecting={deviceReconnecting}
          adminWsConnected={connected}
          deviceStreamReady={deviceStreamReady}
          serverAnswerReceived={signalingStatus?.answerReceived ?? false}
          streamLayoutHint={layout.hint}
          streamLayoutRevision={layout.revision}
          deviceOrientation={layout.orientation}
        />
      </section>
    </div>
  );
}
