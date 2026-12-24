/**
 * Export the signed-in user's own workflows as one JSON file (Settings → Export),
 * for importing into Gen Studio.
 *
 *   GET → heliosgen-export-YYYY-MM-DD.json
 *
 * Workflows are written as stored (React Flow nodes/edges, unchanged). No media is
 * downloaded or copied: media links inside nodes stay as they are and the importer
 * decides what to do with them. Generations, folders, settings, chats and API keys
 * are left out.
 *
 * Requires the user's normal login (Authorization: Bearer <Supabase access token>).
 * MCP API keys are not accepted. Queries run as the user (row-level security) AND
 * filter on user_id, because the "anyone read public spaces" policy would otherwise
 * also return other users' public workflows.
 */
import { NextRequest, NextResponse } from "next/server";
import { GUEST_MODE } from "@/lib/guestMode";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { API_KEY_PREFIX, userClient } from "@/lib/mcp/auth";

export const dynamic = "force-dynamic";

const PAGE = 500;

interface ExportedWorkflow {
  id: string;
  name: string;
  created_at: string | null;
  updated_at: string | null;
  nodes: unknown[];
  edges: unknown[];
  viewport: { x: number; y: number; zoom: number } | null;
}

interface SpaceRow {
  id: string;
  name: string;
  data: { nodes?: unknown[]; edges?: unknown[]; viewport?: ExportedWorkflow["viewport"] } | null;
  created_at: string | null;
  updated_at: string | null;
}

function toWorkflow(row: SpaceRow): ExportedWorkflow {
  const data = row.data ?? {};
  return {
    id: row.id,
    name: row.name,
    created_at: row.created_at,
    updated_at: row.updated_at,
    nodes: Array.isArray(data.nodes) ? data.nodes : [],
    edges: Array.isArray(data.edges) ? data.edges : [],
    viewport: data.viewport ?? null,
  };
}

function isoOrNull(ms: number | undefined): string | null {
  return typeof ms === "number" && Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function fileResponse(email: string | null, workflows: ExportedWorkflow[]) {
  const now = new Date();
  const body = {
    format: "heliosgen-export",
    version: 1,
    exported_at: now.toISOString(),
    user_email: email,
    workflows,
  };
  const filename = `heliosgen-export-${now.toISOString().slice(0, 10)}.json`;
  return new NextResponse(JSON.stringify(body, null, 2), {
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Disposition": `attachment; filename="${filename}"`,
      "Cache-Control": "no-store",
    },
  });
}

export async function GET(req: NextRequest) {
  // Guest mode (desktop app / local installs): one local user, workflows in SQLite.
  if (GUEST_MODE) {
    const { getSpaces } = await import("@/lib/guest/spaces");
    const workflows = getSpaces().map((s) => ({
      id: s.id,
      name: s.name,
      created_at: isoOrNull(s.createdAt),
      updated_at: isoOrNull(s.updatedAt ?? s.createdAt),
      nodes: Array.isArray(s.nodes) ? s.nodes : [],
      edges: Array.isArray(s.edges) ? s.edges : [],
      viewport: s.viewport ?? null,
    }));
    return fileResponse(null, workflows);
  }

  const auth  = req.headers.get("authorization") ?? "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  if (!token || token.startsWith(API_KEY_PREFIX)) {
    return NextResponse.json({ error: "Sign in to continue" }, { status: 401 });
  }
  const { data: userData } = await supabaseAdmin.auth.getUser(token);
  const user = userData.user;
  if (!user) return NextResponse.json({ error: "Sign in to continue" }, { status: 401 });

  const db = userClient(token);
  const workflows: ExportedWorkflow[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await db
      .from("spaces")
      .select("id, name, data, created_at, updated_at")
      .eq("user_id", user.id)
      .order("created_at", { ascending: true })
      .order("id", { ascending: true })
      .range(from, from + PAGE - 1);
    if (error) {
      console.error("[export-workflows]", error.message);
      return NextResponse.json({ error: "Couldn't read your workflows. Try again." }, { status: 500 });
    }
    workflows.push(...(data as SpaceRow[]).map(toWorkflow));
    if (!data || data.length < PAGE) break;
  }

  return fileResponse(user.email ?? null, workflows);
}
