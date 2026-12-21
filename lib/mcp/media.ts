/**
 * Media for MCP: recognising uploaded files by their content, and finding the
 * user's own assets (their uploads and generated results).
 *
 * Asset queries take a Supabase client acting as the user, so row-level
 * security limits them to that user's rows.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

export type MediaKind = "image" | "video";

/** Upload limit, the same as the editor's. */
export const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;

/**
 * Identify an image or video from its first bytes. Returns null for anything
 * else, whatever its name or declared type says.
 */
export function sniffMedia(buf: Uint8Array): { kind: MediaKind; mimeType: string } | null {
  const at = (i: number, bytes: number[]) => bytes.every((b, j) => buf[i + j] === b);
  const ascii = (i: number, s: string) => at(i, [...s].map((c) => c.charCodeAt(0)));
  if (buf.length < 12) return null;

  if (at(0, [0xff, 0xd8, 0xff])) return { kind: "image", mimeType: "image/jpeg" };
  if (at(0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return { kind: "image", mimeType: "image/png" };
  if (ascii(0, "GIF87a") || ascii(0, "GIF89a")) return { kind: "image", mimeType: "image/gif" };
  if (ascii(0, "RIFF") && ascii(8, "WEBP")) return { kind: "image", mimeType: "image/webp" };
  if (at(0, [0x1a, 0x45, 0xdf, 0xa3])) return { kind: "video", mimeType: "video/webm" }; // WebM / Matroska
  if (ascii(4, "ftyp")) {
    const brand = String.fromCharCode(...buf.slice(8, 12));
    if (/^(avif|avis)$/.test(brand)) return { kind: "image", mimeType: "image/avif" };
    if (/^(heic|heix|mif1|msf1)$/.test(brand)) return { kind: "image", mimeType: "image/heic" };
    if (brand === "qt  ") return { kind: "video", mimeType: "video/quicktime" };
    return { kind: "video", mimeType: "video/mp4" }; // isom, mp41, mp42, M4V, …
  }
  return null;
}

function kindFromMime(mime: string | null | undefined, url: string): MediaKind | null {
  if (mime?.startsWith("video/")) return "video";
  if (mime?.startsWith("image/")) return "image";
  if (/\.(mp4|mov|webm|m4v|mkv)(\?|$)/i.test(url)) return "video";
  if (/\.(jpe?g|png|gif|webp|avif|heic)(\?|$)/i.test(url)) return "image";
  return null;
}

export interface Asset {
  url: string;
  kind: MediaKind;
  source: "upload" | "generation";
  createdAt: string;
  /** For generations: the prompt, shortened. */
  prompt?: string;
}

/** The user's recent uploads and generated results, newest first. */
export async function listAssets(db: SupabaseClient, kind: MediaKind | undefined, limit: number): Promise<Asset[]> {
  const [uploads, gens] = await Promise.all([
    db.from("user_uploads").select("r2_url, mime_type, created_at").order("created_at", { ascending: false }).limit(limit),
    db.from("generations")
      .select("generation_type, image_url, image_urls, video_url, prompt, created_at")
      .in("status", ["done", "completed", "success"])
      .order("created_at", { ascending: false })
      .limit(limit),
  ]);
  if (uploads.error) throw new Error(uploads.error.message);
  if (gens.error) throw new Error(gens.error.message);

  const out: Asset[] = [];
  const seen = new Set<string>();
  const push = (a: Asset) => {
    if (!a.url || seen.has(a.url) || (kind && a.kind !== kind)) return;
    seen.add(a.url);
    out.push(a);
  };
  for (const u of uploads.data ?? []) {
    const k = kindFromMime(u.mime_type, u.r2_url);
    if (k) push({ url: u.r2_url, kind: k, source: "upload", createdAt: u.created_at });
  }
  for (const g of gens.data ?? []) {
    const prompt = typeof g.prompt === "string" && g.prompt ? g.prompt.slice(0, 160) : undefined;
    const urls: string[] = [];
    if (g.video_url) urls.push(g.video_url);
    if (g.image_url) urls.push(g.image_url);
    if (Array.isArray(g.image_urls)) for (const u of g.image_urls) if (typeof u === "string") urls.push(u);
    for (const url of urls) {
      const k = url === g.video_url ? "video" : "image";
      push({ url, kind: k, source: "generation", createdAt: g.created_at, prompt });
    }
  }
  out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return out.slice(0, limit);
}

/**
 * Which of `urls` are the user's own assets, and of what kind. URLs that aren't
 * (someone else's, or not in HeliosGen at all) are left out of the result.
 */
export async function ownedAssetKinds(db: SupabaseClient, urls: string[]): Promise<Map<string, MediaKind>> {
  const found = new Map<string, MediaKind>();
  if (urls.length === 0) return found;

  const up = await db.from("user_uploads").select("r2_url, mime_type").in("r2_url", urls);
  if (up.error) throw new Error(up.error.message);
  for (const u of up.data ?? []) {
    const k = kindFromMime(u.mime_type, u.r2_url);
    if (k) found.set(u.r2_url, k);
  }

  const rest = urls.filter((u) => !found.has(u));
  if (rest.length) {
    const [vid, img] = await Promise.all([
      db.from("generations").select("video_url").in("video_url", rest),
      db.from("generations").select("image_url").in("image_url", rest),
    ]);
    if (vid.error) throw new Error(vid.error.message);
    if (img.error) throw new Error(img.error.message);
    for (const g of vid.data ?? []) found.set(g.video_url, "video");
    for (const g of img.data ?? []) found.set(g.image_url, "image");
  }

  // Multi-image generations keep extra results in image_urls (jsonb array).
  for (const u of urls.filter((x) => !found.has(x))) {
    const g = await db.from("generations").select("id").contains("image_urls", JSON.stringify([u])).limit(1);
    if (g.error) throw new Error(g.error.message);
    if (g.data?.length) found.set(u, "image");
  }
  return found;
}
