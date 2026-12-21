import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";
import { randomUUID } from "crypto";
import { hashBuffer, lookupAssetHash, storeAssetHash } from "./assetCache";
import { GUEST_MODE } from "./guestMode";
import { stripMetadata } from "./mediaMetadata";
import { extensionFor, requireMedia, storageFolder } from "./mediaSniff";
import { safeFetchBuffer } from "./net/safeFetch";
import { isUnderBase } from "./net/urlBase";
import * as localStore from "./guest/localStorage";

let _s3: S3Client | null = null;

function getS3(): S3Client {
  if (!_s3) {
    _s3 = new S3Client({
      region: "auto",
      endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
      credentials: {
        accessKeyId:     process.env.R2_ACCESS_KEY_ID!,
        secretAccessKey: process.env.R2_SECRET_ACCESS_KEY!,
      },
    });
  }
  return _s3;
}

function cdnUrl(key: string): string {
  return `${process.env.R2_PUBLIC_URL!.replace(/\/$/, "")}/${key}`;
}

/**
 * Upload a Buffer to R2 (or local disk in guest mode) and return the public URL.
 *
 * Only images, videos and audio are stored, recognised by content; the stored
 * type comes from the content too, never from `declaredType`. `folder` is
 * limited to the app's own folders. Throws NotMediaError for anything else.
 */
export async function uploadBuffer(
  buffer: Buffer,
  declaredType: string,
  folderIn: string
): Promise<string> {
  void declaredType; // kept for callers; the content decides
  const { mimeType: contentType } = requireMedia(buffer);
  const folder = storageFolder(folderIn);
  if (GUEST_MODE) return localStore.uploadBuffer(buffer, contentType, folder);
  buffer = await stripMetadata(buffer, contentType);
  const hash = hashBuffer(buffer);
  const cached = await lookupAssetHash(hash);
  if (cached) return cached;

  const key = `${folder}/${randomUUID()}.${extensionFor(contentType)}`;
  const url = cdnUrl(key);

  await getS3().send(
    new PutObjectCommand({
      Bucket:      process.env.R2_BUCKET_NAME!,
      Key:         key,
      Body:        buffer,
      ContentType: contentType,
    })
  );

  // Store hash and wait for it
  try {
    await storeAssetHash(hash, url, contentType, buffer.byteLength);
  } catch (err) {
    console.error("[r2] Failed to store asset hash:", err);
  }

  return url;
}

/** Fetch a remote URL to a Buffer using Node.js core (immune to Next.js AbortSignal patching). */
/**
 * Fetch a remote URL and store it (R2, or local disk in guest mode); return the
 * stored URL. The download refuses private network addresses and is limited in
 * size and time (lib/net/safeFetch.ts).
 */
export async function mirrorToR2(sourceUrl: string, folder: string): Promise<string> {
  const { buf, contentType } = await safeFetchBuffer(sourceUrl);
  return uploadBuffer(buf, contentType, folder);
}

/** Store a base64 data URL (R2, or local disk in guest mode); return the stored URL. */
export async function uploadDataUrl(dataUrl: string, folder: string): Promise<string> {
  const m = dataUrl.match(/^data:([^;,]*)(?:;[^,]*)?;base64,([\s\S]+)$/);
  if (!m) throw new Error("uploadDataUrl: not a valid base64 data URL");
  return uploadBuffer(Buffer.from(m[2], "base64"), m[1], folder);
}

/** Resolve any URL to a stored URL (R2 or local disk in guest mode). */
export async function ensureR2(url: string, folder: string): Promise<string> {
  if (GUEST_MODE) return localStore.ensureStorage(url, folder);
  const cdnBase = process.env.R2_PUBLIC_URL ?? "";
  if (url.startsWith("data:"))        return uploadDataUrl(url, folder);
  if (isUnderBase(url, cdnBase)) return url;
  return mirrorToR2(url, folder);
}
