/**
 * Export the signed-in user's own workflows as one JSON file (Settings → Export),
 * for importing into Gen Studio.
 *
 *   GET ?list=1            → { workflows: [{ id, name, updated_at }] }  (for the picker)
 *   POST { ids: string[] } → heliosgen-export-YYYY-MM-DD.json with just those workflows
 *   GET                    → the same file with all of them
 *
 * Ids that aren't the user's own are silently skipped.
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

const MAX_IDS = 1000;
const ID_CHUNK = 100;

type Listed = { id: string; name: string; updated_at: string | null };

/** All of the user's workflows (or just `ids`), oldest first. */
async function readWorkflows(
  req: NextRequest,
  ids: string[] | null,
  listOnly: boolean,
): Promise<NextResponse | { email: string | null; rows: SpaceRow[] }> {
  // Guest mode (desktop app / local installs): one local user, workflows in SQLite.
  if (GUEST_MODE) {
    const { getSpaces } = await import("@/lib/guest/spaces");
    const wanted = ids ? new Set(ids) : null;
    const rows = getSpaces()
      .filter((s) => !wanted || wanted.has(s.id))
      .map((s): SpaceRow => ({
        id: s.id,
        name: s.name,
        created_at: isoOrNull(s.createdAt),
        updated_at: isoOrNull(s.updatedAt ?? s.createdAt),
        data: { nodes: s.nodes, edges: s.edges, viewport: s.viewport ?? null },
      }));
    return { email: null, rows };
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
  const rows: SpaceRow[] = [];
  // Selected ids go in chunks so the query URL stays short.
  const groups: (string[] | null)[] = [];
  if (ids) for (let i = 0; i < ids.length; i += ID_CHUNK) groups.push(ids.slice(i, i + ID_CHUNK));
  else groups.push(null);
  for (const group of groups) {
    for (let from = 0; ; from += PAGE) {
      let q = db
        .from("spaces")
        .select(listOnly ? "id, name, updated_at" : "id, name, data, created_at, updated_at")
        .eq("user_id", user.id);
      if (group) q = q.in("id", group);
      const { data, error } = await q
        .order("created_at", { ascending: true })
        .order("id", { ascending: true })
        .range(from, from + PAGE - 1);
      if (error) {
        console.error("[export-workflows]", error.message);
        return NextResponse.json({ error: "Couldn't read your workflows. Try again." }, { status: 500 });
      }
      rows.push(...(data as unknown as SpaceRow[]));
      if (!data || data.length < PAGE) break;
    }
  }
  if (ids) rows.sort((a, b) => (a.created_at ?? "").localeCompare(b.created_at ?? "") || a.id.localeCompare(b.id));
  return { email: user.email ?? null, rows };
}

export async function GET(req: NextRequest) {
  const listOnly = req.nextUrl.searchParams.get("list") === "1";
  const result = await readWorkflows(req, null, listOnly);
  if (result instanceof NextResponse) return result;
  if (listOnly) {
    const workflows: Listed[] = result.rows.map((r) => ({ id: r.id, name: r.name, updated_at: r.updated_at }));
    return NextResponse.json({ workflows }, { headers: { "Cache-Control": "no-store" } });
  }
  return fileResponse(result.email, result.rows.map(toWorkflow));
}

export async function POST(req: NextRequest) {
  const body = (await req.json().catch(() => null)) as { ids?: unknown } | null;
  const raw = body?.ids;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_IDS || !raw.every((x) => typeof x === "string" && x.length > 0 && x.length <= 200)) {
    return NextResponse.json({ error: "Choose at least one workflow to export." }, { status: 400 });
  }
  const ids = [...new Set(raw as string[])];
  const result = await readWorkflows(req, ids, false);
  if (result instanceof NextResponse) return result;
  return fileResponse(result.email, result.rows.map(toWorkflow));
}
