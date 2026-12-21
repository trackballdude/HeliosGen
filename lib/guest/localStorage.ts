import { writeFile, mkdir } from "fs/promises";
import { join } from "path";
import { randomUUID, createHash } from "crypto";
import { lookupAssetHash, storeAssetHash } from "./db";
import { stripMetadata } from "../mediaMetadata";
import { extensionFor, requireMedia, storageFolder } from "../mediaSniff";
import { safeFetchBuffer } from "../net/safeFetch";
import { MEDIA_DIR as GENERATED_DIR } from "./paths";

function hashBuffer(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

export async function uploadBuffer(buffer: Buffer, declaredType: string, folderIn: string): Promise<string> {
  // Same rules as R2: media only (type from content), and only the app's folders,
  // which also keeps the path inside GENERATED_DIR.
  void declaredType;
  const { mimeType: contentType } = requireMedia(buffer);
  const folder = storageFolder(folderIn);
  buffer = await stripMetadata(buffer, contentType);
  const hash   = hashBuffer(buffer);
  const cached = lookupAssetHash(hash);
  if (cached) return cached;

  await mkdir(join(GENERATED_DIR, folder), { recursive: true });
  const filename = `${randomUUID()}.${extensionFor(contentType)}`;
  await writeFile(join(GENERATED_DIR, folder, filename), buffer);
  const url = `/generated/${folder}/${filename}`;

  storeAssetHash(hash, url, contentType, buffer.byteLength);
  return url;
}

export async function mirrorToStorage(url: string, folder: string): Promise<string> {
  const { buf, contentType } = await safeFetchBuffer(url);
  return uploadBuffer(buf, contentType, folder);
}

export async function uploadDataUrl(dataUrl: string, folder: string): Promise<string> {
  const m = dataUrl.match(/^data:([^;]+);base64,([\s\S]+)$/);
  if (!m) throw new Error("Not a valid data URL");
  return uploadBuffer(Buffer.from(m[2], "base64"), m[1], folder);
}

/** Kie.ai fetches this over the internet, so a bare "/generated/..." path
 *  won't resolve — prefix with the public tunnel URL (e.g. ngrok) when set.
 *  Only used for outbound reference URLs, never for stored results (those
 *  must stay same-origin so the browser doesn't have to cross the tunnel). */
function toPublicUrl(path: string, base = process.env.CALLBACK_BASE_URL?.replace(/\/$/, "")): string {
  return base && path.startsWith("/") ? `${base}${path}` : path;
}

export async function ensureStorage(url: string, folder: string): Promise<string> {
  const base = process.env.CALLBACK_BASE_URL?.replace(/\/$/, "");
  if (base && url.startsWith(`${base}/generated/`)) return url; // already public

  const stored = url.startsWith("data:")
    ? await uploadDataUrl(url, folder)
    : url.startsWith("/generated/")
    ? url
    : await mirrorToStorage(url, folder);

  return toPublicUrl(stored, base);
}
