const PASS = /(?:^#|&)pass=([A-Za-z0-9_-]{20,200})(?:&|$)/;

/**
 * Reads the single-use pass from the URL fragment and removes the fragment from the address bar
 * (and history) straight away, so it isn't left on screen or in history. The fragment never
 * reaches a server or a Referer. Returns null when there is no pass.
 */
export function takePassFromLocation(
  location: Pick<Location, "hash" | "pathname" | "search">,
  history: Pick<History, "replaceState">
): string | null {
  const match = PASS.exec(location.hash);
  if (location.hash) history.replaceState(null, "", `${location.pathname}${location.search}`);
  return match ? match[1] : null;
}
