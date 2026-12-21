/**
 * POST /api/upload-asset
 *
 * Unified raw-binary upload for images and videos.
 * Body  : raw file bytes
 * Headers:
 *   Content-Type  : MIME type of the file (image/jpeg, video/mp4, …)
 *   Authorization : Bearer <supabase-token>  (required, except in guest mode)
 *
 * Flow:
 *   1. Read body as Buffer
 *   2. Deduplication happens inside uploadBuffer (lib/r2.ts)
 *   3. Record in user_uploads
 *   4. Return CDN URL
 *
 * Only images, videos and audio are stored, recognised by content.
 */
import { NextRequest, NextResponse } from "next/server";
import { uploadBuffer } from "@/lib/r2";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { GUEST_MODE } from "@/lib/guestMode";
import * as guestDb from "@/lib/guest/db";
import { requireUser } from "@/lib/requireUser";
import { NotMediaError, requireMedia } from "@/lib/mediaSniff";
import { UnsafeUrlError } from "@/lib/net/safeFetch";

export const maxDuration = 60;

const MAX_BYTES = 100 * 1024 * 1024; // 100 MB

export async function POST(req: NextRequest) {
  const auth = await requireUser(req);
  if (auth instanceof NextResponse) return auth;
  const userId = auth.userId;

  try {
    const contentLength = Number(req.headers.get("content-length") ?? 0);
    if (contentLength > MAX_BYTES) {
      return NextResponse.json({ error: "File exceeds 100 MB limit" }, { status: 413 });
    }

    const bytes  = await req.arrayBuffer();
    const buffer = Buffer.from(bytes);

    if (buffer.byteLength > MAX_BYTES) {
      return NextResponse.json({ error: "File exceeds 100 MB limit" }, { status: 413 });
    }

    // The real type comes from the content, not the Content-Type header.
    const { kind, mimeType } = requireMedia(buffer);

    // ── Upload to R2 (Deduplication happens inside uploadBuffer) ──────────────
    const folder  = kind === "video" ? "references" : "uploads";
    const cdnUrl  = await uploadBuffer(buffer, mimeType, folder);

    if (GUEST_MODE) {
      guestDb.insertUpload({ user_id: userId, r2_url: cdnUrl, mime_type: mimeType, source: "user_upload" });
    } else {
      supabaseAdmin.from("user_uploads").insert({
        user_id:   userId,
        r2_url:    cdnUrl,
        mime_type: mimeType,
        source:    "user_upload",
      }).then(({ error }) => {
        if (error) console.error("[upload-asset] db insert error:", error.message);
      });
    }

    return NextResponse.json({ cdnUrl });
  } catch (e: unknown) {
    return failure(e, "upload-asset");
  }
}

/** Status and message for an upload failure. */
function failure(e: unknown, route: string) {
  if (e instanceof NotMediaError) return NextResponse.json({ error: e.message }, { status: 415 });
  if (e instanceof UnsafeUrlError) return NextResponse.json({ error: e.message }, { status: 400 });
  const msg = e instanceof Error ? e.message : String(e);
  console.error(`[${route}] error:`, msg);
  return NextResponse.json({ error: msg }, { status: 500 });
}

