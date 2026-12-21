import { NextResponse, type NextRequest } from "next/server";
import { resolveUserId } from "./guestMode";

/**
 * The signed-in user making this request, or a 401 response to return.
 * Guest mode (the desktop app and local installs) always counts as signed in.
 *
 *   const auth = await requireUser(req);
 *   if (auth instanceof NextResponse) return auth;
 *   auth.userId …
 */
export async function requireUser(req: NextRequest): Promise<{ userId: string } | NextResponse> {
  const userId = await resolveUserId(req).catch(() => null);
  if (!userId) return NextResponse.json({ error: "Sign in to continue" }, { status: 401 });
  return { userId };
}
