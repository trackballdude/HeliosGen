/**
 * MCP API keys and the per-request user token.
 *
 * Keys ("hg_live_…") are accepted ONLY by /api/mcp. There, a valid key is
 * exchanged for a short-lived Supabase token for its owner, used server-side for
 * that one request so every query runs under the database's row-level security
 * (and `save_space`, which identifies the user from the token). That token is
 * never sent back to the caller, so what a key can do is exactly what the MCP
 * tools allowed by its scopes do.
 *
 * Server-only: uses the service-role client (key lookup) and SUPABASE_JWT_SECRET.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { supabaseAdmin } from "@/lib/supabase/admin";

export const API_KEY_PREFIX = "hg_live_";
export type ApiKeyScope = "read" | "edit";
export const ALL_SCOPES: ApiKeyScope[] = ["read", "edit"];

/** Lifetime of the per-request user token. Short: it only lives for one MCP request. */
const USER_TOKEN_TTL_SECONDS = 300;

export function hashApiKey(key: string): string {
  return createHash("sha256").update(key, "utf8").digest("hex");
}

/** A new random key, its hash (stored) and its display prefix (stored). */
export function generateApiKey(): { key: string; hash: string; prefix: string } {
  const key = API_KEY_PREFIX + randomBytes(32).toString("base64url");
  return { key, hash: hashApiKey(key), prefix: key.slice(0, API_KEY_PREFIX.length + 6) };
}

export interface VerifiedKey {
  keyId: string;
  userId: string;
  scopes: ApiKeyScope[];
}

/**
 * Look up a presented key. Returns null for unknown, revoked or expired keys.
 * Uses the service-role client because the caller isn't signed in yet; it reads
 * one row by hash and touches `last_used_at`, nothing else.
 */
export async function verifyApiKey(presented: string): Promise<VerifiedKey | null> {
  if (!presented.startsWith(API_KEY_PREFIX) || presented.length > 200) return null;
  const hash = hashApiKey(presented);

  const { data, error } = await supabaseAdmin
    .from("api_keys")
    .select("id, user_id, key_hash, scopes, expires_at, revoked_at, last_used_at")
    .eq("key_hash", hash)
    .maybeSingle();
  if (error || !data) return null;

  // Defence in depth: compare the stored hash in constant time.
  const a = Buffer.from(String(data.key_hash), "hex");
  const b = Buffer.from(hash, "hex");
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;

  if (data.revoked_at) return null;
  if (data.expires_at && Date.parse(data.expires_at) <= Date.now()) return null;

  // Record use at most once a minute (keeps writes down when Claude calls many tools).
  const last = data.last_used_at ? Date.parse(data.last_used_at) : 0;
  if (Date.now() - last > 60_000) {
    supabaseAdmin.from("api_keys").update({ last_used_at: new Date().toISOString() }).eq("id", data.id)
      .then(({ error: e }) => { if (e) console.error("[mcp] last_used_at update failed:", e.message); });
  }

  const scopes = (Array.isArray(data.scopes) ? data.scopes : []).filter(
    (s): s is ApiKeyScope => (ALL_SCOPES as string[]).includes(s),
  );
  return { keyId: data.id, userId: data.user_id, scopes };
}

function base64url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url");
}

/**
 * Sign a short-lived Supabase access token for `userId` (HS256 with the project's
 * JWT secret). Only used server-side inside /api/mcp.
 */
export function mintUserToken(userId: string, keyId: string): string {
  const secret = process.env.SUPABASE_JWT_SECRET;
  if (!secret) throw new Error("SUPABASE_JWT_SECRET is not set on the server");
  const now = Math.floor(Date.now() / 1000);
  const header  = base64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const payload = base64url(JSON.stringify({
    sub:  userId,
    role: "authenticated",
    aud:  "authenticated",
    iat:  now,
    exp:  now + USER_TOKEN_TTL_SECONDS,
    // Marks tokens made for MCP requests (useful in logs / future policies).
    app_metadata: { via: "mcp", api_key_id: keyId },
  }));
  const signature = createHmac("sha256", secret).update(`${header}.${payload}`).digest("base64url");
  return `${header}.${payload}.${signature}`;
}

/** A Supabase client that acts as the given user (row-level security applies). */
export function userClient(accessToken: string): SupabaseClient {
  return createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, {
    global: { headers: { Authorization: `Bearer ${accessToken}` } },
    auth:   { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
}
