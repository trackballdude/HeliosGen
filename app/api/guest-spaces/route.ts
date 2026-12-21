/**
 * Guest-mode workflow storage. Enabled only when GUEST_MODE is on; the hosted
 * app uses the Supabase `spaces` table via lib/useSpaceSync instead.
 *
 *   GET  → { spaces: GuestSpace[] }
 *   PUT  { spaces: GuestSpace[], deletedIds?: string[] } → { ok: true }
 *        upserts only the spaces sent and deletes only the ids listed
 */
import { NextRequest, NextResponse } from "next/server";
import { GUEST_MODE } from "@/lib/guestMode";
import { getSpaces, saveSpaces, type GuestSpace } from "@/lib/guest/spaces";

export const runtime = "nodejs";

export async function GET() {
  if (!GUEST_MODE) return NextResponse.json({ error: "not found" }, { status: 404 });
  return NextResponse.json({ spaces: getSpaces() });
}

export async function PUT(req: NextRequest) {
  if (!GUEST_MODE) return NextResponse.json({ error: "not found" }, { status: 404 });

  let body: { spaces?: GuestSpace[]; deletedIds?: string[] };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "invalid JSON" }, { status: 400 });
  }
  if (!Array.isArray(body.spaces)) {
    return NextResponse.json({ error: "spaces[] required" }, { status: 400 });
  }

  const deletedIds = Array.isArray(body.deletedIds)
    ? body.deletedIds.filter((id): id is string => typeof id === "string")
    : [];
  saveSpaces(body.spaces, deletedIds);
  return NextResponse.json({ ok: true });
}
