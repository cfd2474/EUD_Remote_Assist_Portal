# ATLAS integration (portal 3.5.0+, app 3.5.0+)

ATLAS (TAK-MDM) can start a Remote Assist session for **one** device, for an admin it has
already authorised. ATLAS asks the portal for a short-lived, single-use pass. The admin's browser
opens the portal's `/assist` page with it and sees that one device: no portal sign-in, no device
list, no other portal page. Portal admins (Authentik) are not affected.

The feature is **off** until `ATLAS_TENANTS` is set. When it is off, `/assist`,
`/api/assist/v1/*` and `/api/s2s/v1/*` all answer 404.

## 1. Turn it on (portal operator)

Add one tenant per ATLAS deployment to the portal's `.env`, then recreate the server container
(`docker compose up -d server`, then `docker compose restart nginx`):

```env
ATLAS_TENANTS=[{"id":"atlas","secret":"<at least 32 random characters>"}]
```

| Setting | Default | Meaning |
|---|---|---|
| `ATLAS_TENANTS` | blank (off) | JSON list of `{id, secret}`. `id`: lower-case letters, digits and `-` (not first), up to 63 characters. `secret`: 32+ characters, unique. A bad entry is skipped and logged by id only. |
| `ASSIST_PASS_TTL_SECONDS` | `60` | How long a pass can be exchanged. |
| `ASSIST_MAX_SESSION_MINUTES` | `60` | Hard limit for one ATLAS session. The page closes when it is reached. |
| `ASSIST_VIEWER_BASE_URL` | `CORS_ORIGIN` | Origin used in `viewer_url`: the admin site, e.g. `https://remote.<fqdn>`. |

Generate a secret with `openssl rand -hex 32`. Give it to ATLAS through a secure channel. The
portal never logs it. To rotate it, change the secret and recreate the server container. ATLAS
must then use the new value.

At startup the server log shows `ATLAS integration on: tenants atlas` or `ATLAS integration off (ATLAS_TENANTS not set)`.

## 2. Devices (MDM managed configuration)

ATLAS sends these app restrictions to the EUD Remote Assist app ([mdm-config.md](mdm-config.md)):

| Key | Value |
|---|---|
| `tracking_server_url` | `https://remote.<fqdn>:8448` |
| `enrollment_token` | The token from `POST /api/s2s/v1/enrollment-token` (below) |
| `atlas_device_id` | ATLAS's id for the device (`${device.id}`), up to 200 characters |

Leave `tls_pin_hash` blank on hosts with a public CA certificate (infra-TAK uses Let's Encrypt).
A pin on a certificate that renews would lock every device out at the next renewal.

The app sends `atlas_device_id` when it registers. When the MDM changes the id or the token later,
the app registers again on its own, so the values can be pushed at any time.

**Tenant rules:**
- A device that enrols with a tenant's token belongs to that tenant.
- A device that enrolled **without** a tenant (an ordinary portal token) moves into a tenant **once**, when it re-registers with that tenant's token. This is recorded as a `TENANT_CLAIMED` device event.
- A device never moves from one tenant to another: that registration gets `409 device_belongs_to_other_tenant`. A portal admin must delete the device first.
- Within a tenant, an `atlas_device_id` names one device. When a new device registers with an id already in use, the newest one keeps it and the older device's id is cleared.

## 3. Server-to-server API (ATLAS → portal)

Base: `https://remote.<fqdn>/api/s2s/v1` (the admin site on port 443). Every call needs
`Authorization: Bearer <tenant secret>`. Limit: 60 requests per minute per address.
A wrong or missing secret gets `401 {"error":"unauthorized"}`. Every answer covers the
calling tenant only. A device of another tenant is `404`, the same as a device that doesn't exist.

### `POST /enrollment-token`
Returns the tenant's MDM enrollment token (no expiry, no use limit). Idempotent: the same token
comes back until a portal admin revokes it.

```json
200 {"token": "…", "type": "mdm", "tenant": "atlas", "created": false}
```

### `GET /devices/{atlas_device_id}`
```json
200 {"atlas_device_id": "42", "registered": true, "online": true, "app_version": "3.5.0",
     "last_seen_at": "2026-12-10T02:15:33.754Z", "remote_session_active": false}
404 {"error": "device_not_found"}
```

### `POST /sessions`
Starts the flow for one device. ATLAS checks the admin's rights **before** it calls this.

```json
{"atlas_device_id": "42", "admin": {"id": "jdoe", "name": "Jane Doe"}}
```
`admin.id` is the Authentik username, `admin.name` the display name (both required, up to 200 characters).

```json
201 {"viewer_url": "https://remote.<fqdn>/assist#pass=…", "expires_at": "…", "session_id": "…"}
400 {"error": "invalid_request", "detail": "…"}
404 {"error": "device_not_found"}
409 {"error": "device_offline"}
```

Open `viewer_url` in the admin's browser **in a new tab or window**. The page refuses to be framed.
The pass works once, within `ASSIST_PASS_TTL_SECONDS`. Request a new session for every click.
Don't store or log `viewer_url`.

## 4. The `/assist` page (admin's browser)

1. The page reads the pass from the URL fragment and removes it from the address bar and history at once. A fragment is never sent to a server or in a `Referer`.
2. It exchanges the pass once (`POST /api/assist/v1/exchange`, 20 per minute per address). A used or expired pass gets `410 pass_invalid_or_used`, and the page tells the admin to start again from ATLAS.
3. It keeps the returned viewer token **in memory only**: not in localStorage, sessionStorage or cookies. Closing or reloading the tab ends the admin's access; ATLAS then issues a new pass.
4. It starts Remote Assist on the device and shows live video with touch and keyboard control, a PIN unlock and **End Remote Assist**.

The viewer token is bound to that one device. It is refused by the portal's admin API and by
every other device. It stops working when the session ends or reaches its time limit.

Headers on `/assist` (stack nginx): `Cache-Control: no-store`, `Referrer-Policy: no-referrer`,
`X-Content-Type-Options: nosniff`, and a CSP that allows scripts and connections from the portal
only, with `frame-ancestors 'none'`.

## 5. Audit

Every Remote Assist session is a row in the `remote_sessions` table: portal sessions (OIDC
identity) and ATLAS sessions (tenant, ATLAS device id, `admin.id`, `admin.name`). Each row has the
pass time, start, end and end reason: `stopped`, `last_viewer_left`, `pass_expired` or
`max_length`. Passes and viewer tokens are stored only as SHA-256 hashes.

## 6. Network paths (infra-TAK)

ATLAS calls `https://remote.<fqdn>/api/s2s/v1/*`, not the container's loopback. infra-TAK's
443 site forwards everything except `/api/v1/*`, `/ws/device`, `/health` and `/version` (which
belong to port 8448). So `/api/s2s/*`, `/api/assist/*`, `/assist` and `/ws/admin` reach the portal
with no Caddy change.
