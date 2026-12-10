import { describe, expect, it } from "vitest";
import { authenticateTenant, loadAtlasTenants, parseAtlasTenants } from "../src/services/atlasTenants.js";

const SECRET_A = "a".repeat(40);
const SECRET_B = "b".repeat(40);

describe("parseAtlasTenants", () => {
  it("reads valid tenants and treats blank as off", () => {
    expect(parseAtlasTenants(undefined)).toEqual([]);
    expect(parseAtlasTenants("  ")).toEqual([]);
    const tenants = parseAtlasTenants(JSON.stringify([{ id: "atlas", secret: SECRET_A }, { id: "county-2", secret: SECRET_B }]));
    expect(tenants.map((t) => t.id)).toEqual(["atlas", "county-2"]);
  });

  it("skips bad entries and never puts a secret in a warning", () => {
    const warnings: string[] = [];
    const tenants = parseAtlasTenants(
      JSON.stringify([
        { id: "ok", secret: SECRET_A },
        { id: "short", secret: "too-short-secret" },
        { id: "Bad_Id", secret: SECRET_B },
        { id: "ok", secret: "c".repeat(40) },
        { id: "reuse", secret: SECRET_A },
        { secret: "d".repeat(40) },
      ]),
      (m) => warnings.push(m)
    );
    expect(tenants.map((t) => t.id)).toEqual(["ok"]);
    expect(warnings).toHaveLength(5);
    for (const w of warnings) {
      for (const secret of [SECRET_A, SECRET_B, "too-short-secret", "c".repeat(40), "d".repeat(40)]) {
        expect(w).not.toContain(secret);
      }
    }
  });

  it("turns the feature off on invalid JSON or a non-list", () => {
    const warnings: string[] = [];
    expect(parseAtlasTenants("{not json", (m) => warnings.push(m))).toEqual([]);
    expect(parseAtlasTenants(JSON.stringify({ id: "atlas" }), (m) => warnings.push(m))).toEqual([]);
    expect(warnings).toHaveLength(2);
  });
});

describe("authenticateTenant", () => {
  it("identifies the tenant by its secret, and nothing else", () => {
    loadAtlasTenants(JSON.stringify([{ id: "atlas", secret: SECRET_A }, { id: "county-2", secret: SECRET_B }]));
    expect(authenticateTenant(SECRET_A)).toBe("atlas");
    expect(authenticateTenant(SECRET_B)).toBe("county-2");
    expect(authenticateTenant("a".repeat(39))).toBeNull();
    expect(authenticateTenant("")).toBeNull();
    expect(authenticateTenant(undefined)).toBeNull();
    loadAtlasTenants(undefined);
    expect(authenticateTenant(SECRET_A)).toBeNull();
  });
});
