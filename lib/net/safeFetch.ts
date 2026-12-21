/**
 * Server-side download of a URL someone else supplied (a browser, a provider
 * callback), without letting it reach the server's own network.
 *
 * - http/https on the standard ports only; no credentials in the URL.
 * - The host's addresses are checked *during* the connection (custom DNS
 *   lookup), so a name can't pass the check and then resolve somewhere else.
 *   Private, loopback, link-local, metadata and other non-public ranges are
 *   refused, including IPv4 hidden inside IPv6 forms.
 * - Every redirect is checked the same way.
 * - Size and time limits, so a huge or never-ending response can't tie up the server.
 *
 * Node runtime only.
 */
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";

export class UnsafeUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsafeUrlError";
  }
}

const BLOCKED = new net.BlockList();
for (const [addr, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16],
  ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) BLOCKED.addSubnet(addr, prefix, "ipv4");
for (const [addr, prefix] of [
  ["::", 128], ["::1", 128], ["100::", 64], ["2001::", 23], ["2001:db8::", 32],
  ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8],
] as const) BLOCKED.addSubnet(addr, prefix, "ipv6");

/** The 16 bytes of an IPv6 address, or null if it isn't one. */
function ipv6Bytes(ip: string): number[] | null {
  if (net.isIPv6(ip) === false) return null;
  let s = ip;
  const tail: number[] = [];
  const dotted = s.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) {
    tail.push(...dotted[1].split(".").map(Number));
    s = s.slice(0, -dotted[1].length) + "0:0";
  }
  const [head, rest] = s.split("::");
  const h = head ? head.split(":") : [];
  const r = rest !== undefined && rest ? rest.split(":") : [];
  const groups = rest === undefined ? h : [...h, ...Array(8 - h.length - r.length).fill("0"), ...r];
  const bytes = groups.flatMap((g) => { const v = parseInt(g || "0", 16); return [v >> 8, v & 0xff]; });
  if (tail.length) bytes.splice(12, 4, ...tail);
  return bytes.length === 16 ? bytes : null;
}

/** True when `ip` is an ordinary public internet address. */
export function isPublicAddress(ipRaw: string): boolean {
  const ip = ipRaw.replace(/^\[|\]$/g, "").split("%")[0];
  const family = net.isIP(ip);
  if (family === 4) return !BLOCKED.check(ip, "ipv4");
  if (family !== 6) return false;

  const b = ipv6Bytes(ip);
  if (!b) return false;
  const v4 = (o: number) => b.slice(o, o + 4).join(".");
  const zeros = (from: number, to: number) => b.slice(from, to).every((x) => x === 0);
  // IPv4 carried inside IPv6: mapped (::ffff:a.b.c.d), compatible (::a.b.c.d),
  // NAT64 (64:ff9b::a.b.c.d) and 6to4 (2002:a.b.c.d::).
  if (zeros(0, 10) && b[10] === 0xff && b[11] === 0xff) return isPublicAddress(v4(12));
  if (zeros(0, 12)) return false;
  if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && zeros(4, 12)) return isPublicAddress(v4(12));
  if (b[0] === 0x20 && b[1] === 0x02) return isPublicAddress(v4(2));
  return !BLOCKED.check(ip, "ipv6");
}

type LookupCallback = (err: NodeJS.ErrnoException | null, address: string | dns.LookupAddress[], family?: number) => void;

/** DNS lookup that refuses a host if any of its addresses isn't public. */
function guardedLookup(hostname: string, options: dns.LookupOptions, callback: LookupCallback) {
  dns.lookup(hostname, { all: true, verbatim: true }, (err, addresses) => {
    if (err) return callback(err, "");
    const list = addresses as dns.LookupAddress[];
    if (list.length === 0) return callback(new UnsafeUrlError(`${hostname} has no address`), "");
    const bad = list.find((a) => !isPublicAddress(a.address));
    if (bad) return callback(new UnsafeUrlError(`${hostname} points to a private network address`), "");
    const usable = options.family ? list.filter((a) => a.family === options.family) : list;
    if (usable.length === 0) return callback(new UnsafeUrlError(`${hostname} has no usable address`), "");
    if (options.all) return callback(null, usable);
    callback(null, usable[0].address, usable[0].family);
  });
}

/** Parse and check a URL before any connection is made. */
export function checkUrl(raw: string): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new UnsafeUrlError("Not a valid URL");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new UnsafeUrlError("Only http and https links can be fetched");
  if (u.username || u.password) throw new UnsafeUrlError("Links with a username or password can't be fetched");
  if (u.port && u.port !== "80" && u.port !== "443") throw new UnsafeUrlError("Only links on the standard ports can be fetched");
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(host) && !isPublicAddress(host)) throw new UnsafeUrlError("That address is on a private network");
  return u;
}

export interface SafeFetchOptions {
  /** Largest body accepted, in bytes. Default 100 MB. */
  maxBytes?: number;
  /** Time limit for the whole download, redirects included. Default 30 s. */
  timeoutMs?: number;
  maxRedirects?: number;
  headers?: Record<string, string>;
}

export interface SafeFetchResult {
  buf: Buffer;
  /** The type the remote server declared; don't trust it for storage. */
  contentType: string;
  finalUrl: string;
}

function tooLarge(maxBytes: number): string {
  const mb = maxBytes / 1048576;
  return mb >= 1 ? `File is larger than ${Math.round(mb)} MB` : `File is larger than ${Math.ceil(maxBytes / 1024)} KB`;
}

/** Download `url` into memory with the protections described above. */
export function safeFetchBuffer(url: string, opts: SafeFetchOptions = {}): Promise<SafeFetchResult> {
  const maxBytes = opts.maxBytes ?? 100 * 1024 * 1024;
  const deadline = Date.now() + (opts.timeoutMs ?? 30_000);
  let redirectsLeft = opts.maxRedirects ?? 5;

  const attempt = (current: string): Promise<SafeFetchResult> => new Promise((resolve, reject) => {
    let u: URL;
    try { u = checkUrl(current); } catch (e) { return reject(e); }
    const remaining = deadline - Date.now();
    if (remaining <= 0) return reject(new Error("Download timed out"));

    const mod = u.protocol === "https:" ? https : http;
    const req = mod.get(u, {
      lookup: guardedLookup as unknown as net.LookupFunction,
      agent: false,
      headers: { "User-Agent": "HeliosGen/1.0", ...opts.headers },
      timeout: remaining,
    }, (res) => {
      const status = res.statusCode ?? 0;
      if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
        res.resume();
        if (redirectsLeft-- <= 0) return reject(new Error("Too many redirects"));
        let next: string;
        try { next = new URL(res.headers.location, u).href; } catch { return reject(new UnsafeUrlError("Bad redirect")); }
        return attempt(next).then(resolve, reject);
      }
      if (status < 200 || status >= 300) {
        res.resume();
        return reject(new Error(`HTTP ${status} fetching ${u.origin}${u.pathname}`));
      }
      const declared = Number(res.headers["content-length"] ?? 0);
      if (declared > maxBytes) {
        res.destroy();
        return reject(new Error(tooLarge(maxBytes)));
      }
      const chunks: Buffer[] = [];
      let total = 0;
      const timer = setTimeout(() => res.destroy(new Error("Download timed out")), Math.max(1, deadline - Date.now()));
      res.on("data", (c: Buffer) => {
        total += c.length;
        if (total > maxBytes) res.destroy(new Error(tooLarge(maxBytes)));
        else chunks.push(c);
      });
      res.on("end", () => {
        clearTimeout(timer);
        resolve({ buf: Buffer.concat(chunks), contentType: String(res.headers["content-type"] ?? ""), finalUrl: u.href });
      });
      res.on("error", (e) => { clearTimeout(timer); reject(e); });
    });
    req.on("timeout", () => req.destroy(new Error("Download timed out")));
    req.on("error", reject);
  });

  return attempt(url);
}
