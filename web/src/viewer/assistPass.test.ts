import { describe, expect, it } from "vitest";
import { takePassFromLocation } from "./assistPass";
import { assistBackend } from "./backend";

const PASS = "A".repeat(43);

function fakeHistory() {
  const calls: string[] = [];
  return { calls, replaceState: (_d: unknown, _t: string, url?: string | URL | null) => calls.push(String(url)) };
}

describe("takePassFromLocation", () => {
  it("returns the pass and removes the fragment from the address bar", () => {
    const history = fakeHistory();
    expect(takePassFromLocation({ hash: `#pass=${PASS}`, pathname: "/assist", search: "" }, history)).toBe(PASS);
    expect(history.calls).toEqual(["/assist"]);
  });

  it("rejects a missing or malformed pass, and still clears any fragment", () => {
    const history = fakeHistory();
    expect(takePassFromLocation({ hash: "", pathname: "/assist", search: "" }, history)).toBeNull();
    expect(history.calls).toEqual([]);
    expect(takePassFromLocation({ hash: "#pass=short", pathname: "/assist", search: "" }, history)).toBeNull();
    expect(takePassFromLocation({ hash: "#pass=bad%20chars!!!!!!!!!!!!!!!!!", pathname: "/assist", search: "" }, history)).toBeNull();
    expect(history.calls).toEqual(["/assist", "/assist"]);
  });
});

describe("assistBackend", () => {
  it("authenticates the WebSocket as a viewer and never sends a uid", () => {
    const message = assistBackend("viewer-token").wsAuthMessage("some-uid");
    expect(message).toEqual({ type: "auth", role: "viewer", token: "viewer-token" });
  });
});
