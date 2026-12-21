/**
 * MCP tools. Each declares the API-key scope it needs; /api/mcp lists and runs
 * only the tools the presented key's scopes allow.
 *
 * Tools get a Supabase client acting as the key's owner, so row-level security
 * limits every query to that user's own data.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { IMAGE_MODELS, VIDEO_MODELS } from "@/lib/modelConfig";
import { NODE_TYPES } from "@/lib/workflowSchema";
import type { ApiKeyScope } from "@/lib/mcp/auth";
import { ADDABLE_TYPES, EditError, MAX_OPERATIONS, applyOperations, mediaUrlsIn, type StoredData } from "@/lib/mcp/editWorkflow";
import { listAssets, ownedAssetKinds } from "@/lib/mcp/media";

export interface ToolContext {
  db: SupabaseClient;
  userId: string;
}

export class ToolError extends Error {}

export interface ToolDef {
  name: string;
  title: string;
  description: string;
  scope: ApiKeyScope;
  inputSchema: Record<string, unknown>;
  readOnly: boolean;
  run: (ctx: ToolContext, args: Record<string, unknown>) => Promise<unknown>;
}

// ── Helpers ──────────────────────────────────────────────────────────────────

interface RawNode { id: string; type?: string; position?: { x: number; y: number }; parentId?: string; data?: Record<string, unknown> }
interface RawEdge { id: string; source: string; target: string; sourceHandle?: string | null; targetHandle?: string | null }

/** Node data fields that are UI state, transient, or too large to be useful to Claude. */
const HIDDEN_DATA_KEYS = new Set([
  "inputImage", "capturedFrameBlurUrl", "generationsMeta", "session", "hasError", "pendingGenerate",
  "pipelineQueued", "extractingFrame", "eagerStartFrameUrl", "eagerEndFrameUrl", "triggerTrimMaxDuration",
  "currentGenIdx", "imageNaturalRatio", "videoAspectRatio", "taskId",
]);
const MAX_STRING = 20_000;

function cleanValue(v: unknown): unknown {
  if (typeof v === "string") {
    // Local-only or inline data: meaningless (or huge) outside the user's browser.
    if (v.startsWith("blob:") || v.startsWith("data:")) return undefined;
    return v.length > MAX_STRING ? v.slice(0, MAX_STRING) + "…[truncated]" : v;
  }
  return v;
}

function summarizeGenerations(raw: unknown): { count: number; urls: string[]; errors: number } | undefined {
  if (!Array.isArray(raw)) return undefined;
  const urls: string[] = [];
  let errors = 0;
  for (const g of raw) {
    if (typeof g === "string" && !g.startsWith("blob:") && !g.startsWith("data:")) urls.push(g);
    else if (g && typeof g === "object" && "error" in g) errors++;
  }
  return { count: raw.length, urls: urls.slice(-10), errors };
}

function compactNode(n: RawNode) {
  const data = n.data ?? {};
  const settings: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data)) {
    if (HIDDEN_DATA_KEYS.has(k) || k === "label" || k === "generations") continue;
    const cv = cleanValue(v);
    if (cv !== undefined && cv !== null && cv !== "") settings[k] = cv;
  }
  const generations = summarizeGenerations(data.generations);
  return {
    id: n.id,
    type: n.type,
    label: typeof data.label === "string" ? data.label : undefined,
    position: n.position ? { x: Math.round(n.position.x), y: Math.round(n.position.y) } : undefined,
    ...(n.parentId ? { parentId: n.parentId } : {}),
    settings,
    ...(generations ? { generations } : {}),
  };
}

function compactEdge(e: RawEdge) {
  return {
    id: e.id,
    from: { node: e.source, handle: e.sourceHandle ?? null },
    to:   { node: e.target, handle: e.targetHandle ?? null },
  };
}

function requireString(args: Record<string, unknown>, key: string): string {
  const v = args[key];
  if (typeof v !== "string" || !v.trim()) throw new ToolError(`"${key}" is required`);
  return v.trim();
}

// ── Tools ────────────────────────────────────────────────────────────────────

export const TOOLS: ToolDef[] = [
  {
    name: "list_workflows",
    title: "List workflows",
    description: "List the user's HeliosGen workflows: id, name, version, node and connection counts, last updated.",
    scope: "read",
    readOnly: true,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    async run({ db }) {
      const { data, error } = await db
        .from("spaces")
        .select("id, name, version, updated_at, data")
        .order("updated_at", { ascending: false });
      if (error) throw new Error(error.message);
      return {
        workflows: (data ?? []).map((s) => {
          const d = (s.data ?? {}) as { nodes?: unknown[]; edges?: unknown[] };
          return {
            id: s.id,
            name: s.name,
            version: s.version,
            updatedAt: s.updated_at,
            nodeCount: Array.isArray(d.nodes) ? d.nodes.length : 0,
            connectionCount: Array.isArray(d.edges) ? d.edges.length : 0,
          };
        }),
      };
    },
  },
  {
    name: "get_workflow",
    title: "Get workflow",
    description:
      "Get one workflow: its nodes (type, label, position, settings, generated results) and connections " +
      "(from node/handle → to node/handle). Use list_node_types to interpret node types and handles.",
    scope: "read",
    readOnly: true,
    inputSchema: {
      type: "object",
      properties: { id: { type: "string", description: "Workflow id from list_workflows" } },
      required: ["id"],
      additionalProperties: false,
    },
    async run({ db }, args) {
      const id = requireString(args, "id");
      const { data, error } = await db
        .from("spaces")
        .select("id, name, version, updated_at, data")
        .eq("id", id)
        .maybeSingle();
      if (error) throw new Error(error.message);
      if (!data) throw new ToolError(`No workflow with id "${id}"`);
      const d = (data.data ?? {}) as { nodes?: RawNode[]; edges?: RawEdge[] };
      return {
        id: data.id,
        name: data.name,
        version: data.version,
        updatedAt: data.updated_at,
        nodes: (d.nodes ?? []).map(compactNode),
        connections: (d.edges ?? []).map(compactEdge),
      };
    },
  },
  {
    name: "list_node_types",
    title: "List node types",
    description:
      "Every node type available in workflows: its inputs and outputs (handle ids and data types: text, image, " +
      "video, audio; max connections) and its settings. A handle of null is the node's single unnamed output.",
    scope: "read",
    readOnly: true,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    async run() {
      return { nodeTypes: NODE_TYPES };
    },
  },
  {
    name: "list_models",
    title: "List models",
    description:
      "Image and video generation models, with what each accepts: aspect ratios, output durations (length of the " +
      "generated video, set with the node's duration setting), how many reference images/videos/audios can be " +
      "connected, and, for video models, which inputs (handles) the Video Generator node exposes with that model.",
    scope: "read",
    readOnly: true,
    inputSchema: {
      type: "object",
      properties: { kind: { type: "string", enum: ["image", "video"], description: "Only image or only video models" } },
      additionalProperties: false,
    },
    async run(_ctx, args) {
      const kind = args.kind;
      if (kind !== undefined && kind !== "image" && kind !== "video") throw new ToolError('"kind" must be "image" or "video"');
      const image = IMAGE_MODELS.map((m) => ({
        id: m.id,
        name: m.name,
        provider: m.provider,
        ratios: m.ratios,
        referenceImages: m.supportsImages ? { max: m.maxImages } : null,
        quality: m.supportsQuality ? (m.apiInput.qualityOptions ?? ["1k", "2k", "4k"]) : null,
        promptMaxLength: m.apiInput.promptMaxLength,
      }));
      const video = VIDEO_MODELS.map((m) => ({
        id: m.id,
        name: m.name,
        provider: m.provider,
        ratios: m.ratios,
        defaultRatio: m.defaultRatio,
        // Length of the generated video, in seconds (not a limit on reference clips).
        outputDurations: m.durations,
        defaultOutputDuration: m.defaultDuration,
        inputs: m.handles,
        requiredInputs: m.requiredHandles ?? [],
        promptOptional: m.promptOptional ?? false,
        sound: m.sound,
        seed: m.supportsSeeds ?? false,
        modes: m.modes?.map((x) => x.value) ?? null,
        resolutions: m.resolutions ?? null,
        motionControl: m.apiInput.useMotionControl === true,
        limits: {
          referenceImages: m.maxResources ?? 3,
          referenceVideos: m.maxReferenceVideos ?? 3,
          referenceAudios: m.maxReferenceAudios ?? 3,
        },
      }));
      if (kind === "image") return { image };
      if (kind === "video") return { video };
      return { image, video };
    },
  },
];

TOOLS.push({
  name: "list_assets",
  title: "List files",
  description:
    "The user's own HeliosGen files, newest first: uploads and generated results, with URL, kind (image or video) " +
    "and, for generations, the prompt. Use a URL with edit_workflow's set_media to put a file in an Image or Video node.",
  scope: "read",
  readOnly: true,
  inputSchema: {
    type: "object",
    properties: {
      kind:  { type: "string", enum: ["image", "video"], description: "Only images or only videos" },
      limit: { type: "integer", minimum: 1, maximum: 100, description: "How many (default 30)" },
    },
    additionalProperties: false,
  },
  async run({ db }, args) {
    const kind = args.kind;
    if (kind !== undefined && kind !== "image" && kind !== "video") throw new ToolError('"kind" must be "image" or "video"');
    const limit = args.limit === undefined ? 30 : Number(args.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new ToolError('"limit" must be 1–100');
    return { assets: await listAssets(db, kind, limit) };
  },
});

// ── Edit tools (scope: edit) ─────────────────────────────────────────────────

interface SaveResult { status: "saved" | "conflict" | "missing"; version?: number }

async function saveSpace(db: SupabaseClient, id: string, baseVersion: number, name: string, data: StoredData): Promise<SaveResult> {
  const { data: res, error } = await db.rpc("save_space", {
    p_id: id, p_base_version: baseVersion, p_name: name, p_data: data, p_is_public: null,
  });
  if (error) throw new Error(error.message);
  return res as SaveResult;
}

const staleMessage = (current: number | undefined, base: number) =>
  `The workflow changed since version ${base} (it's now version ${current ?? "newer"}), ` +
  `probably edited in the browser. Call get_workflow again and redo the edit on the current version.`;

const OPERATION_HELP =
  "Operations, applied in order, all or nothing:\n" +
  `- {"op":"add_node","type":one of ${ADDABLE_TYPES.join("|")},"ref"?:"name to use for it later in this call","label"?,"position"?:{"x","y"},"settings"?:{...}} ` +
  "(imageInputNode and videoInputNode are added empty; tell the user to drop the file into them in the editor)\n" +
  '- {"op":"update_node","node":id or ref,"settings"?:{...; null removes a setting},"label"?,"position"?}\n' +
  '- {"op":"delete_node","node":id or ref} (also removes its connections)\n' +
  '- {"op":"connect","from":{"node","handle"},"to":{"node","handle"}} (handle null/omitted = the single unnamed output)\n' +
  '- {"op":"disconnect","connection":id} or {"op":"disconnect","from":{"node"},"to":{"node","handle"?}}\n' +
  '- {"op":"set_media","node":id or ref of an Image or Video node,"url":a URL from list_assets or upload_file}\n' +
  '- {"op":"rename_workflow","name"}\n' +
  "Handles, data types and editable settings: list_node_types. Models and their options: list_models. " +
  "Nodes with a generation in progress can't be changed or deleted.";

TOOLS.push(
  {
    name: "edit_workflow",
    title: "Edit workflow",
    description:
      "Change a workflow: add, update and delete nodes, connect and disconnect them, rename it. " +
      "Pass baseVersion = the version from get_workflow; if the workflow changed since, nothing is saved and " +
      "you should read it again. Open HeliosGen tabs pick the change up within seconds.\n" + OPERATION_HELP,
    scope: "edit",
    readOnly: false,
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Workflow id" },
        baseVersion: { type: "integer", description: "The version you read with get_workflow" },
        operations: {
          type: "array", minItems: 1, maxItems: MAX_OPERATIONS,
          items: { type: "object", properties: { op: { type: "string" } }, required: ["op"] },
        },
      },
      required: ["id", "baseVersion", "operations"],
      additionalProperties: false,
    },
    async run({ db }, args) {
      const id = requireString(args, "id");
      const base = args.baseVersion;
      if (typeof base !== "number" || !Number.isInteger(base) || base < 1) throw new ToolError('"baseVersion" must be the version from get_workflow');

      const { data: row, error } = await db.from("spaces").select("id, name, version, data").eq("id", id).maybeSingle();
      if (error) throw new Error(error.message);
      if (!row) throw new ToolError(`No workflow with id "${id}"`);
      if (Number(row.version) !== base) throw new ToolError(staleMessage(Number(row.version), base));

      const urls = mediaUrlsIn(args.operations);
      if (urls.length > 20) throw new ToolError("At most 20 set_media operations per call");
      const owned = await ownedAssetKinds(db, urls);

      let result;
      try {
        result = applyOperations(row.name, (row.data ?? {}) as StoredData, args.operations, owned);
      } catch (e) {
        if (e instanceof EditError) throw new ToolError(`Nothing was changed. ${e.message}`);
        throw e;
      }

      const saved = await saveSpace(db, id, base, result.name, result.data);
      if (saved.status === "conflict") throw new ToolError(staleMessage(saved.version, base));
      if (saved.status !== "saved") throw new ToolError(`No workflow with id "${id}"`);
      return {
        id,
        version: saved.version,
        name: result.name,
        changes: result.summary,
        ...(Object.keys(result.created).length ? { createdNodes: result.created } : {}),
      };
    },
  },
  {
    name: "create_workflow",
    title: "Create workflow",
    description: "Create a new, empty workflow. Returns its id and version, for edit_workflow.",
    scope: "edit",
    readOnly: false,
    inputSchema: {
      type: "object",
      properties: { name: { type: "string", description: "Workflow name" } },
      required: ["name"],
      additionalProperties: false,
    },
    async run({ db }, args) {
      const name = requireString(args, "name").slice(0, 200);
      const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      const now = Date.now();
      const saved = await saveSpace(db, id, 0, name, { nodes: [], edges: [], nodeCounters: {}, createdAt: now, updatedAt: now });
      if (saved.status !== "saved") throw new Error(`create_workflow: unexpected save result ${saved.status}`);
      return { id, name, version: saved.version };
    },
  },
);

export function toolsForScopes(scopes: ApiKeyScope[]): ToolDef[] {
  return TOOLS.filter((t) => scopes.includes(t.scope));
}
