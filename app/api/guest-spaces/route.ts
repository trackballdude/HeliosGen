/**
 * Guest-mode workflow storage. Enabled only when GUEST_MODE is on; the hosted
 * app uses the Supabase `spaces` table (and its `save_space` function) instead.
 *
 *   GET  → { spaces: (GuestSpace & { version })[] }
 *   PUT  { saves: { space, baseVersion }[], deletedIds?: string[] }
 *        → { results: SaveResult[] }
 *        Each save is applied only if the stored version still equals
 *        baseVersion (0 = new); otherwise its result is a conflict carrying the
 *        current copy. Workflows not mentioned are left untouched.
 */
import { NextRequest, NextResponse } from "next/server";
import { GUEST_MODE } from "@/lib/guestMode";
import { getSpaces, saveSpace, deleteSpaces, type GuestSpace } from "@/lib/guest/spaces";

export const runtime = "nodejs";

export async function GET() {
  if (!GUEST_MODE) return NextResponse.json({ error: "not found" }, { status: 404 });
  return NextResponse.json({ spaces: getSpaces() });
}

export async function PUT(req: NextRequest) {
  if (!GUEST_MODE) return NextResponse.json({ error: "not found" }, { status: 404 });

  let body: { saves?: { space?: GuestSpace; baseVersion?: number }[]; deletedIds?: string[] };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "invalid JSON" }, { status: 400 });
  }
  const saves = Array.isArray(body.saves) ? body.saves : [];
  if (saves.some((s) => !s?.space || typeof s.space.id !== "string")) {
    return NextResponse.json({ error: "each save needs a space with an id" }, { status: 400 });
  }
  const deletedIds = Array.isArray(body.deletedIds)
    ? body.deletedIds.filter((id): id is string => typeof id === "string")
    : [];

  const results = saves.map((s) => saveSpace(s.space!, Number(s.baseVersion ?? 0)));
  deleteSpaces(deletedIds);
  return NextResponse.json({ results });
}
