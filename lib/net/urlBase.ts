/**
 * True when `url` is on the same origin as `base` and under its path.
 *
 * A plain `url.startsWith(base)` is not enough: "https://cdn.example.com" is a
 * prefix of "https://cdn.example.com.attacker.net/…" and of
 * "https://cdn.example.com@attacker.net/…". Works on the Edge runtime.
 */
export function isUnderBase(url: string, base: string): boolean {
  if (!base) return false;
  try {
    const u = new URL(url);
    const b = new URL(base);
    if (u.username || u.password) return false;
    if (u.origin !== b.origin) return false;
    const prefix = b.pathname.replace(/\/$/, "") + "/";
    return prefix === "/" || u.pathname.startsWith(prefix);
  } catch {
    return false;
  }
}
