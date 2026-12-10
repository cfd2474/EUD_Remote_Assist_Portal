import { createHash, timingSafeEqual } from "node:crypto";

/**
 * ATLAS deployments ("tenants") that may call the server-to-server API (ATLAS issue #10).
 * Configured by ATLAS_TENANTS: a JSON list of {"id": "<slug>", "secret": "<32+ chars>"}.
 * No valid tenant means the feature is off. Secrets are held in memory only and never logged.
 */

export interface AtlasTenant {
  id: string;
  /** SHA-256 of the secret: compared in constant time, so the secret itself is not kept. */
  secretDigest: Buffer;
}

const TENANT_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
const MIN_SECRET_LENGTH = 32;

const digest = (value: string) => createHash("sha256").update(value, "utf8").digest();

/** Parses ATLAS_TENANTS. A bad entry is skipped and logged by its id (or position), never its secret. */
export function parseAtlasTenants(
  raw: string | undefined,
  warn: (message: string) => void = (m) => console.warn(m)
): AtlasTenant[] {
  const text = raw?.trim();
  if (!text) return [];
  let list: unknown;
  try {
    list = JSON.parse(text);
  } catch {
    warn("ATLAS_TENANTS is not valid JSON; the ATLAS integration is off");
    return [];
  }
  if (!Array.isArray(list)) {
    warn("ATLAS_TENANTS must be a JSON list; the ATLAS integration is off");
    return [];
  }

  const tenants: AtlasTenant[] = [];
  const seenSecrets = new Set<string>();
  list.forEach((entry, index) => {
    const id = typeof entry?.id === "string" ? entry.id.trim() : "";
    const secret = typeof entry?.secret === "string" ? entry.secret.trim() : "";
    const label = id ? `"${id}"` : `#${index + 1}`;
    if (!TENANT_ID.test(id)) return warn(`ATLAS_TENANTS entry ${label}: id must match ${TENANT_ID}; skipped`);
    if (secret.length < MIN_SECRET_LENGTH) {
      return warn(`ATLAS_TENANTS entry ${label}: secret shorter than ${MIN_SECRET_LENGTH} characters; skipped`);
    }
    if (tenants.some((t) => t.id === id)) return warn(`ATLAS_TENANTS entry ${label}: duplicate id; skipped`);
    const hex = digest(secret).toString("hex");
    if (seenSecrets.has(hex)) return warn(`ATLAS_TENANTS entry ${label}: secret reused by another tenant; skipped`);
    seenSecrets.add(hex);
    tenants.push({ id, secretDigest: digest(secret) });
  });
  return tenants;
}

let tenants: AtlasTenant[] = parseAtlasTenants(process.env.ATLAS_TENANTS);

/** Re-reads the configuration (tests, and a future reload). */
export function loadAtlasTenants(raw: string | undefined): AtlasTenant[] {
  tenants = parseAtlasTenants(raw);
  return tenants;
}

export function atlasIntegrationEnabled(): boolean {
  return tenants.length > 0;
}

export function atlasTenantIds(): string[] {
  return tenants.map((t) => t.id);
}

/**
 * The tenant whose secret equals the presented one, or null. Every tenant is compared, in
 * constant time and without stopping early, so timing doesn't reveal which (if any) matched.
 */
export function authenticateTenant(presentedSecret: string | undefined): string | null {
  if (!presentedSecret || tenants.length === 0) return null;
  const presented = digest(presentedSecret.trim());
  let match: string | null = null;
  for (const tenant of tenants) {
    if (timingSafeEqual(presented, tenant.secretDigest) && match === null) match = tenant.id;
  }
  return match;
}
