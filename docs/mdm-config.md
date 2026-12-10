# MDM Managed Configuration

Operator guide: [eud-remote-assist-app-deployment-guide.md](eud-remote-assist-app-deployment-guide.md). ATLAS (TAK-MDM): [atlas-integration.md](atlas-integration.md).

Push these app restrictions (managed configuration) to the EUD Remote Assist app
(`com.cfd2474.eudremoteassist`) with your EMM/MDM. The app declares them in
`res/xml/app_restrictions.xml`, so an EMM that reads the schema shows them by name.

## Keys

| Key | Type | Meaning |
|-----|------|---------|
| `tracking_server_url` | string | Device API base URL: `https://remote.<fqdn>:8448` |
| `enrollment_token` | string | An enrollment token from the portal (**Enrollment**, type MDM), or from ATLAS's `POST /api/s2s/v1/enrollment-token` |
| `atlas_device_id` | string | App 3.5.0+. Only for devices managed by ATLAS: ATLAS's id for the device, up to 200 characters. Lets ATLAS start Remote Assist for it |
| `tls_pin_hash` | string | Optional. Only for a server with a **self-signed or private-CA** certificate: the base64 SHA-256 of the certificate's public key, **without** a `sha256/` prefix. Leave it blank with a public CA certificate (infra-TAK, Let's Encrypt): a pin breaks the app when the certificate renews |
| `tracking_interval` | integer | Minutes between location and battery reports (default `15`) |
| `settings_password` | string | Optional PIN that protects the app's local settings |
| `agency` | string | Optional agency name sent at registration |
| `connection_secret` | string | Deprecated; don't set it. The app gets and stores its own secret when it registers |

## Registration flow

1. The MDM installs the app and pushes the keys above.
2. On first launch the app asks for its permissions, then calls `POST /api/v1/register` on the device port with the `enrollment_token`. The server returns a device-specific `connection_secret`, which the app keeps in encrypted storage.
3. The app uses that secret for telemetry, events and the device WebSocket. The enrollment token isn't needed again, but leave it in the configuration.
4. App 3.5.0+: when the MDM later changes `enrollment_token` or `atlas_device_id`, the app registers again on its own (proving it holds its secret), so the server learns the new values.

## Device API (HTTPS port 8448)

Android devices use the **same hostname** as the admin portal on dedicated port **8448** (avoids conflict with TAK Server admin on 8443 on infra-TAK hosts):

| Endpoint | URL |
|----------|-----|
| Register | `POST https://remote.tak-solutions.com:8448/api/v1/register` |
| Ping | `GET` or `POST https://remote.tak-solutions.com:8448/api/v1/ping` (pass `uid`) |
| Telemetry | `POST https://remote.tak-solutions.com:8448/api/v1/telemetry` |
| Events | `POST https://remote.tak-solutions.com:8448/api/v1/event` |
| Health | `GET https://remote.tak-solutions.com:8448/health` |
| Commands poll | `GET https://remote.tak-solutions.com:8448/api/v1/commands` |
| WebSocket | `wss://remote.tak-solutions.com:8448/ws/device` |

Set MDM `tracking_server_url` to `https://remote.tak-solutions.com:8448`.

Registration request (no auth required):

```json
{
  "uid": "<android_id>",
  "serial": "<serial>",
  "imei": "<imei>",
  "device_name": "Tech-Support-Tablet-01",
  "model": "Samsung SM-G991U",
  "phone_number": "+15551234567",
  "app_version": "1.0.0"
}
```

Registration response includes `connection_secret` — store it in MDM managed config.

## WebSocket endpoint

Devices connect to: `wss://remote.tak-solutions.com:8448/ws/device`

**Required for instant admin commands** (ping, locate, remote assist). Without WebSocket, commands are queued and delivered on the next telemetry POST or `GET /api/v1/commands` poll.

Auth message (first frame):

```json
{
  "type": "auth",
  "uid": "<android_id>",
  "connection_secret": "<secret>"
}
```
