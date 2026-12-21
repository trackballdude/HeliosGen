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
      "Image and video generation models, with what each accepts: aspect ratios, durations, reference limits " +
      "and, for video models, which inputs (handles) the Video Generator node exposes with that model.",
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
        durations: m.durations,
        defaultDuration: m.defaultDuration,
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

export function toolsForScopes(scopes: ApiKeyScope[]): ToolDef[] {
  return TOOLS.filter((t) => scopes.includes(t.scope));
}
