/**
 * POST /api/fetch-url
 *
 * Fetches a remote image/video URL server-side and uploads it to R2.
 * Requires sign-in. Private network addresses are refused (also after
 * redirects), and the file must really be an image or video.
 * Body: { url: string }
 * Returns: { cdnUrl: string; mediaType: "image" | "video" }
 */
import { NextRequest, NextResponse } from "next/server";
import { uploadBuffer } from "@/lib/r2";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { GUEST_MODE } from "@/lib/guestMode";
import * as guestDb from "@/lib/guest/db";
import { requireUser } from "@/lib/requireUser";
import { NotMediaError, requireMedia } from "@/lib/mediaSniff";
import { UnsafeUrlError, safeFetchBuffer } from "@/lib/net/safeFetch";

export const maxDuration = 60;

const MAX_BYTES = 50 * 1024 * 1024; // 50 MB

export async function POST(req: NextRequest) {
  const auth = await requireUser(req);
  if (auth instanceof NextResponse) return auth;
  const userId = auth.userId;

  try {
    const { url } = await req.json() as { url?: string };
    if (!url || typeof url !== "string") {
      return NextResponse.json({ error: "Missing url" }, { status: 400 });
    }

    const { buf: buffer } = await safeFetchBuffer(url, {
      maxBytes: MAX_BYTES,
      headers: { "User-Agent": "Mozilla/5.0 (compatible; HeliosGen/1.0)" },
    });

    // The real type comes from the content, not the server's Content-Type.
    const { kind, mimeType } = requireMedia(buffer);
    if (kind !== "image" && kind !== "video") {
      return NextResponse.json({ error: "URL does not point to an image or video" }, { status: 415 });
    }
    const isImage = kind === "image";
    const isVideo = kind === "video";

    const folder = isVideo ? "references" : "uploads";
    const cdnUrl = await uploadBuffer(buffer, mimeType, folder);
    const mediaType: "image" | "video" = isImage ? "image" : "video";

    // Record in user_uploads so it appears in the gallery "uploaded" section
    if (GUEST_MODE) {
      guestDb.insertUpload({ user_id: userId, r2_url: cdnUrl, mime_type: mimeType, source: "user_upload" });
    } else {
      supabaseAdmin.from("user_uploads").insert({
        user_id:   userId,
        r2_url:    cdnUrl,
        mime_type: mimeType,
        source:    "user_upload",
      }).then(({ error }) => {
        if (error) console.error("[fetch-url] db insert error:", error.message);
      });
    }

    return NextResponse.json({ cdnUrl, mediaType });
  } catch (e: unknown) {
    if (e instanceof NotMediaError) return NextResponse.json({ error: "URL does not point to an image or video" }, { status: 415 });
    if (e instanceof UnsafeUrlError) return NextResponse.json({ error: e.message }, { status: 400 });
    const msg = e instanceof Error ? e.message : String(e);
    if (/larger than/.test(msg)) return NextResponse.json({ error: "File exceeds 50 MB limit" }, { status: 413 });
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
