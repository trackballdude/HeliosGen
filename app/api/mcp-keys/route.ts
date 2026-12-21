/**
 * Manage the signed-in user's MCP API keys (Settings → MCP).
 *
 *   GET                          → { keys: ApiKeyInfo[] }
 *   POST   { name, scopes? }     → { key, info }   (the key is returned once, never again)
 *   DELETE ?id=<key id>          → { ok: true }     (revokes; the row is kept for "last used")
 *
 * Requires the user's normal login (Authorization: Bearer <Supabase access token>).
 * MCP API keys are NOT accepted here: a key can't create or revoke keys.
 * All queries run as the user, so row-level security limits them to their own keys.
 */
import { NextRequest, NextResponse } from "next/server";
import { GUEST_MODE } from "@/lib/guestMode";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { ALL_SCOPES, API_KEY_PREFIX, generateApiKey, userClient, type ApiKeyScope } from "@/lib/mcp/auth";

const MAX_ACTIVE_KEYS = 20;
const INFO_COLUMNS = "id, name, key_prefix, scopes, last_used_at, expires_at, revoked_at, created_at";

async function authenticate(req: NextRequest) {
  const auth  = req.headers.get("authorization") ?? "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  if (!token || token.startsWith(API_KEY_PREFIX)) return null; // keys can't manage keys
  const { data } = await supabaseAdmin.auth.getUser(token);
  if (!data.user) return null;
  return { userId: data.user.id, db: userClient(token) };
}

function unavailable() {
  return NextResponse.json({ error: "MCP keys aren't available in guest mode yet" }, { status: 404 });
}

export async function GET(req: NextRequest) {
  if (GUEST_MODE) return unavailable();
  const session = await authenticate(req);
  if (!session) return NextResponse.json({ error: "Sign in required" }, { status: 401 });

  const { data, error } = await session.db
    .from("api_keys")
    .select(INFO_COLUMNS)
    .order("created_at", { ascending: false });
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ keys: data ?? [] });
}

export async function POST(req: NextRequest) {
  if (GUEST_MODE) return unavailable();
  const session = await authenticate(req);
  if (!session) return NextResponse.json({ error: "Sign in required" }, { status: 401 });

  let body: { name?: unknown; scopes?: unknown };
  try { body = await req.json(); } catch { body = {}; }
  const name = typeof body.name === "string" ? body.name.trim().slice(0, 100) : "";
  if (!name) return NextResponse.json({ error: "Give the key a name, e.g. the computer it's for" }, { status: 400 });

  const requested = Array.isArray(body.scopes) ? body.scopes : ["read"];
  const scopes = [...new Set(requested)].filter((s): s is ApiKeyScope => (ALL_SCOPES as unknown[]).includes(s));
  if (scopes.length === 0) return NextResponse.json({ error: "Choose at least one permission" }, { status: 400 });

  const { count } = await session.db
    .from("api_keys")
    .select("id", { count: "exact", head: true })
    .is("revoked_at", null);
  if ((count ?? 0) >= MAX_ACTIVE_KEYS) {
    return NextResponse.json({ error: `You can have at most ${MAX_ACTIVE_KEYS} active keys. Revoke one first.` }, { status: 400 });
  }

  const { key, hash, prefix } = generateApiKey();
  const { data, error } = await session.db
    .from("api_keys")
    .insert({ user_id: session.userId, name, key_prefix: prefix, key_hash: hash, scopes })
    .select(INFO_COLUMNS)
    .single();
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ key, info: data });
}

export async function DELETE(req: NextRequest) {
  if (GUEST_MODE) return unavailable();
  const session = await authenticate(req);
  if (!session) return NextResponse.json({ error: "Sign in required" }, { status: 401 });

  const id = req.nextUrl.searchParams.get("id");
  if (!id) return NextResponse.json({ error: "id required" }, { status: 400 });
  const { data, error } = await session.db
    .from("api_keys")
    .update({ revoked_at: new Date().toISOString() })
    .eq("id", id)
    .is("revoked_at", null)
    .select("id");
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  if (!data?.length) return NextResponse.json({ error: "Key not found" }, { status: 404 });
  return NextResponse.json({ ok: true });
}
