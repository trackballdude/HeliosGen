import { NextRequest, NextResponse } from "next/server";
import { uploadDataUrl, mirrorToR2 } from "@/lib/r2";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { GUEST_MODE } from "@/lib/guestMode";
import * as guestDb from "@/lib/guest/db";
import { requireUser } from "@/lib/requireUser";
import { NotMediaError } from "@/lib/mediaSniff";
import { UnsafeUrlError } from "@/lib/net/safeFetch";

/**
 * POST { dataUrl: string, folder?: string, mimeType?: string }
 *   → uploads a base64 data URL or remote URL to R2
 *   → records the upload in the user's uploads
 *   → returns { cdnUrl: string }
 *
 * Requires sign-in. Only media is stored (checked by content); remote URLs are
 * fetched without access to private networks; `folder` is limited to the
 * app's own folders.
 */
export async function POST(req: NextRequest) {
  const auth = await requireUser(req);
  if (auth instanceof NextResponse) return auth;
  const userId = auth.userId;

  try {
    const { dataUrl, folder = "uploads", mimeType } = await req.json() as {
      dataUrl:   string;
      folder?:   string;
      mimeType?: string;
    };

    if (!dataUrl) {
      return NextResponse.json({ error: "dataUrl is required" }, { status: 400 });
    }

    let cdnUrl: string;
    if (dataUrl.startsWith("data:")) {
      cdnUrl = await uploadDataUrl(dataUrl, folder);
    } else if (/^https?:\/\//i.test(dataUrl)) {
      cdnUrl = await mirrorToR2(dataUrl, folder);
    } else {
      return NextResponse.json({ error: "dataUrl must be a data: or http: URL" }, { status: 400 });
    }

    if (GUEST_MODE) {
      guestDb.insertUpload({ user_id: userId, r2_url: cdnUrl, mime_type: mimeType ?? null, source: "user_upload" });
    } else {
      supabaseAdmin.from("user_uploads").insert({
        user_id:   userId,
        r2_url:    cdnUrl,
        mime_type: mimeType ?? null,
        source:    "user_upload",
      }).then(({ error }) => {
        if (error) console.error("[upload-to-r2] db insert error:", error.message);
      });
    }

    return NextResponse.json({ cdnUrl });
  } catch (e: unknown) {
    return failure(e, "upload-to-r2");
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

