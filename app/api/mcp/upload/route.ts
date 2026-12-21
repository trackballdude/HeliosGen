/**
 * POST /api/mcp/upload — upload a media file for the Claude Desktop extension.
 *
 * Body: the raw file bytes. Header `Authorization: Bearer hg_live_…` (an MCP
 * API key with the "edit" scope). Only images and videos are accepted, judged
 * by the file's content, up to 100 MB (the editor's limit).
 *
 * The file is stored exactly like an editor upload (uploadBuffer: metadata
 * stripped, deduplicated) and recorded in the user's uploads, so it shows up in
 * their assets and can be put in a node with edit_workflow's set_media.
 *
 * Each user may upload DAILY_LIMIT files a day this way (a leaked key can't
 * fill storage without limit).
 *
 * Response: { url, kind, mimeType, bytes }
 */
import { NextRequest, NextResponse } from "next/server";
import { GUEST_MODE } from "@/lib/guestMode";
import { uploadBuffer } from "@/lib/r2";
import { API_KEY_PREFIX, mintUserToken, userClient, verifyApiKey } from "@/lib/mcp/auth";
import { MAX_UPLOAD_BYTES, sniffMedia } from "@/lib/mcp/media";

export const runtime = "nodejs";
export const maxDuration = 120;

const DAILY_LIMIT = 100;

const fail = (status: number, error: string) => NextResponse.json({ error }, { status });

export async function POST(req: NextRequest) {
  if (GUEST_MODE) return fail(404, "MCP isn't available in guest mode");

  const auth = req.headers.get("authorization") ?? "";
  const presented = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  if (!presented.startsWith(API_KEY_PREFIX)) return fail(401, "Unauthorized: an MCP API key is required");
  const key = await verifyApiKey(presented);
  if (!key) return fail(401, "Unauthorized: this API key is invalid, revoked or expired");
  if (!key.scopes.includes("edit")) {
    return fail(403, "Forbidden: this key can't upload. Create a key with \"Allow editing workflows\" in Settings → MCP");
  }

  // Acting as the user (row-level security) for everything below.
  const db = userClient(mintUserToken(key.userId, key.keyId));

  const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const { count, error: countError } = await db.from("user_uploads")
    .select("id", { count: "exact", head: true })
    .eq("source", "mcp_upload")
    .gte("created_at", since);
  if (countError) {
    console.error("[mcp/upload] counting uploads failed:", countError.message);
    return fail(500, "Upload failed on the server; try again shortly");
  }
  if ((count ?? 0) >= DAILY_LIMIT) {
    return fail(429, `Upload limit reached: ${DAILY_LIMIT} files in 24 hours through Claude. Try again later, or upload in the HeliosGen editor`);
  }

  const declared = Number(req.headers.get("content-length") ?? 0);
  if (declared > MAX_UPLOAD_BYTES) return fail(413, "File exceeds the 100 MB limit");

  let buffer: Buffer;
  try {
    buffer = Buffer.from(await req.arrayBuffer());
  } catch {
    return fail(400, "Couldn't read the upload");
  }
  if (buffer.byteLength === 0) return fail(400, "The file is empty");
  if (buffer.byteLength > MAX_UPLOAD_BYTES) return fail(413, "File exceeds the 100 MB limit");

  // Trust the content, not the name or the declared type.
  const media = sniffMedia(buffer.subarray(0, 64));
  if (!media) return fail(415, "Only image and video files can be uploaded");

  try {
    const url = await uploadBuffer(buffer, media.mimeType, media.kind === "video" ? "references" : "uploads");

    // Recorded as the user, so it appears in their uploads.
    const { error } = await db.from("user_uploads").insert({
      user_id: key.userId, r2_url: url, mime_type: media.mimeType, source: "mcp_upload",
    });
    if (error) {
      console.error("[mcp/upload] recording upload failed:", error.message);
      return fail(500, "The file was stored but couldn't be recorded; try again");
    }
    return NextResponse.json({ url, kind: media.kind, mimeType: media.mimeType, bytes: buffer.byteLength });
  } catch (e) {
    console.error("[mcp/upload] failed:", e);
    return fail(500, "Upload failed on the server; try again shortly");
  }
}
