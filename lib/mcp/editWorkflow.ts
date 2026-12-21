/**
 * Apply a batch of edit operations to a stored workflow (the `spaces.data` JSON).
 *
 * Pure: no database access, so it can be tested on its own. Every operation is
 * checked against the shared node schema and the canvas's connection rules
 * (lib/workflowSchema). The batch is all-or-nothing: the first invalid
 * operation throws an EditError naming it, and nothing is changed.
 *
 * Nodes with a generation in progress (lib/workflowMerge isNodeBusy) can't be
 * changed or deleted: the browser running the task owns them until it finishes.
 */
import { IMAGE_MODELS, VIDEO_MODELS } from "@/lib/modelConfig";
import { MODEL_GROUPS } from "@/lib/models";
import { edgeStyle } from "@/lib/edgeStyles";
import { isNodeBusy } from "@/lib/workflowMerge";
import { getNodeLabel, getNodeTypeSpec, isConnectionAllowed, type PortSpec } from "@/lib/workflowSchema";
import type { MediaKind } from "@/lib/mcp/media";

export class EditError extends Error {}

export interface StoredNode {
  id: string;
  type?: string;
  position: { x: number; y: number };
  style?: Record<string, unknown>;
  parentId?: string;
  data: Record<string, unknown>;
  [key: string]: unknown;
}
export interface StoredEdge {
  id: string;
  source: string;
  target: string;
  sourceHandle?: string | null;
  targetHandle?: string | null;
  [key: string]: unknown;
}
export interface StoredData {
  nodes?: StoredNode[];
  edges?: StoredEdge[];
  nodeCounters?: Record<string, number>;
  [key: string]: unknown;
}

export interface EditResult {
  name: string;
  data: StoredData;
  /** ref (from add_node) → the new node's id */
  created: Record<string, string>;
  summary: string[];
}

/**
 * Node types Claude can add. Image and video inputs are added empty: the user drops the file
 * into them in the editor (Claude can't upload). Groups are arranged in the editor.
 */
export const ADDABLE_TYPES = ["promptNode", "generateNode", "videoGeneratorNode", "assistantNode", "imageInputNode", "videoInputNode"];
const INPUT_TYPES = new Set(["imageInputNode", "videoInputNode"]);
export const MAX_OPERATIONS = 100;
const MAX_TEXT = 20_000;

const DEFAULT_IMAGE_MODEL = "nano-banana-2"; // GenerateNode's fallback
const DEFAULT_VIDEO_MODEL = "kling-3.0";    // VideoGeneratorNode's fallback

// Same sizes the editor uses for new nodes (lib/nodeTypes NODE_SIZE).
const NODE_SIZE: Record<string, { w: number; h: number }> = {
  assistantNode:      { w: 280, h: 200 },
  videoGeneratorNode: { w: 320, h: 220 },
  generateNode:       { w: 280, h: 280 },
  promptNode:         { w: 520, h: 250 },
  imageInputNode:     { w: 200, h: 160 },
  videoInputNode:     { w: 220, h: 180 },
};
const FALLBACK_SIZE = { w: 280, h: 280 };
const GAP = 40;

const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

// ── Small validators ─────────────────────────────────────────────────────────

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

function str(v: unknown, what: string, max = MAX_TEXT): string {
  if (typeof v !== "string") throw new EditError(`${what} must be a string`);
  if (v.length > max) throw new EditError(`${what} is too long (max ${max} characters)`);
  return v;
}

function position(v: unknown, what: string): { x: number; y: number } {
  if (!isObj(v) || typeof v.x !== "number" || typeof v.y !== "number" || !Number.isFinite(v.x) || !Number.isFinite(v.y)) {
    throw new EditError(`${what} must be {"x": number, "y": number}`);
  }
  return { x: Math.round(v.x), y: Math.round(v.y) };
}

function oneOf<T>(v: T, allowed: readonly T[], what: string): T {
  if (!allowed.includes(v)) throw new EditError(`${what} must be one of: ${allowed.join(", ")}`);
  return v;
}

// ── Settings ─────────────────────────────────────────────────────────────────

/** Validate a settings patch for a node and return the node's new data. `null` removes a setting. */
function applySettings(type: string, data: Record<string, unknown>, patch: unknown, where: string): Record<string, unknown> {
  if (!isObj(patch)) throw new EditError(`${where}: "settings" must be an object`);
  const spec = getNodeTypeSpec(type);
  if (!spec) throw new EditError(`${where}: unknown node type "${type}"`);
  const editable = spec.settings.filter((s) => !s.readOnly);
  if (type === "groupNode") {
    // Membership and layout of groups are arranged in the editor.
    const idx = editable.findIndex((s) => s.key === "memberIds");
    if (idx >= 0) editable.splice(idx, 1);
  }
  const next = { ...data };

  // Model first, so ratio/duration/mode checks use the new model.
  const keys = Object.keys(patch).sort((a, b) =>
    Number(b === "model" || b === "videoModel") - Number(a === "model" || a === "videoModel"));

  for (const key of keys) {
    const value = patch[key];
    const s = editable.find((e) => e.key === key);
    if (!s) {
      const ro = spec.settings.find((e) => e.key === key);
      throw new EditError(ro
        ? `${where}: "${key}" is set by the app and can't be edited`
        : `${where}: ${type} has no setting "${key}". Editable: ${editable.map((e) => e.key).join(", ") || "none"}`);
    }
    if (value === null) { delete next[key]; continue; }

    const what = `${where}: "${key}"`;
    switch (s.type) {
      case "string":  str(value, what); break;
      case "boolean": if (typeof value !== "boolean") throw new EditError(`${what} must be true or false`); break;
      case "number":  if (typeof value !== "number" || !Number.isFinite(value)) throw new EditError(`${what} must be a number`); break;
      case "string[]":
        if (!Array.isArray(value) || value.some((x) => typeof x !== "string")) throw new EditError(`${what} must be a list of strings`);
        break;
    }

    // Domain checks
    if (type === "generateNode") {
      const model = IMAGE_MODELS.find((m) => m.id === ((key === "model" ? value : next.model) ?? DEFAULT_IMAGE_MODEL));
      if (key === "model" && !model) throw new EditError(`${what}: unknown image model "${value}" (see list_models)`);
      if (key === "aspectRatio" && model) oneOf(value as string, model.ratios, `${what} for ${model.name}`);
      if (key === "quality" && model) {
        if (!model.supportsQuality) throw new EditError(`${what}: ${model.name} has no quality setting`);
        oneOf(value as string, model.apiInput.qualityOptions ?? ["1k", "2k", "4k"], what);
      }
    }
    if (type === "videoGeneratorNode") {
      const model = VIDEO_MODELS.find((m) => m.id === ((key === "videoModel" ? value : next.videoModel) ?? DEFAULT_VIDEO_MODEL));
      if (key === "videoModel" && !model) throw new EditError(`${what}: unknown video model "${value}" (see list_models)`);
      if (model) {
        if (key === "aspectRatio") oneOf(value as string, model.ratios, `${what} for ${model.name}`);
        if (key === "duration" && model.durations.length) oneOf(value as number, model.durations, `${what} for ${model.name}`);
        if (key === "klingMode") {
          if (!model.modes?.length) throw new EditError(`${what}: ${model.name} has no modes`);
          oneOf(value as string, model.modes.map((m) => m.value), what);
        }
        if (key === "grokResolution") {
          if (!model.resolutions?.length) throw new EditError(`${what}: ${model.name} has no resolution setting`);
          oneOf(value as string, model.resolutions, what);
        }
        if (key === "sound" && value === true && !model.sound) throw new EditError(`${what}: ${model.name} can't generate sound`);
        if (key === "seed") {
          if (!model.supportsSeeds) throw new EditError(`${what}: ${model.name} doesn't take a seed`);
          if (!Number.isInteger(value)) throw new EditError(`${what} must be a whole number`);
        }
      }
      if (key === "veoMode") oneOf(value as string, ["frames", "references"], what);
    }
    if (type === "promptNode" && key === "textMode") oneOf(value as string, ["text", "json", "yaml"], what);
    if (type === "assistantNode" && key === "model") {
      oneOf(value as string, MODEL_GROUPS.flatMap((g) => g.models.map((m) => m.id)), what);
    }
    if ((key === "trimStart" || key === "trimEnd") && (value as number) < 0) throw new EditError(`${what} can't be negative`);

    next[key] = value;
  }
  return next;
}

// ── Connections ──────────────────────────────────────────────────────────────

function outputsOf(node: StoredNode): PortSpec[] {
  return getNodeTypeSpec(node.type)?.outputs ?? [];
}
function inputsOf(node: StoredNode): PortSpec[] {
  const spec = getNodeTypeSpec(node.type);
  if (!spec) return [];
  if (node.type === "videoGeneratorNode") {
    const model = VIDEO_MODELS.find((m) => m.id === ((node.data.videoModel as string | undefined) ?? DEFAULT_VIDEO_MODEL));
    return spec.inputs.filter((i) => model?.handles.includes(i.handle as never));
  }
  return spec.inputs;
}
const fmtHandles = (ports: PortSpec[]) => ports.map((p) => `${p.handle ?? "null"} (${p.dataType})`).join(", ") || "none";

/** xyflow's addEdge id format, so edges look the same as ones drawn in the editor. */
function edgeId(source: string, sourceHandle: string | null, target: string, targetHandle: string | null) {
  return `xy-edge__${source}${sourceHandle ?? ""}-${target}${targetHandle ?? ""}`;
}

// ── Apply ────────────────────────────────────────────────────────────────────

/** The URLs of every set_media operation in a batch, so the caller can check they're the user's own. */
export function mediaUrlsIn(operations: unknown): string[] {
  if (!Array.isArray(operations)) return [];
  return [...new Set(operations
    .filter((o) => isObj(o) && o.op === "set_media" && typeof o.url === "string")
    .map((o) => (o as { url: string }).url))];
}

/**
 * @param ownedMedia the user's own assets among this batch's set_media URLs, with their kind
 *   (checked by the caller against the database; anything missing is refused).
 */
export function applyOperations(
  name: string,
  input: StoredData,
  operations: unknown,
  ownedMedia: Map<string, MediaKind> = new Map(),
): EditResult {
  if (!Array.isArray(operations) || operations.length === 0) throw new EditError('"operations" must be a non-empty list');
  if (operations.length > MAX_OPERATIONS) throw new EditError(`At most ${MAX_OPERATIONS} operations per call`);

  // Work on copies; the input is never modified.
  const nodes: StoredNode[] = structuredClone(input.nodes ?? []);
  let edges: StoredEdge[] = structuredClone(input.edges ?? []);
  const nodeCounters: Record<string, number> = { ...(input.nodeCounters ?? {}) };
  let newName = name;
  const created: Record<string, string> = {};
  const summary: string[] = [];
  let place: { x: number; y: number } | null = null; // next free slot in this batch's column

  const byId = (id: string) => nodes.find((n) => n.id === id);
  const resolve = (ref: unknown, where: string): StoredNode => {
    const key = str(ref, `${where}: node`, 200);
    const node = byId(created[key] ?? key);
    if (!node) throw new EditError(`${where}: no node "${key}" in this workflow`);
    return node;
  };
  const notBusy = (node: StoredNode, where: string) => {
    if (isNodeBusy(node as never)) {
      throw new EditError(`${where}: node "${node.id}" has a generation in progress; wait for it to finish`);
    }
  };
  const nameOf = (n: StoredNode) => `"${(n.data.label as string) || n.id}"`;

  operations.forEach((raw, i) => {
    const where = `Operation ${i + 1}`;
    if (!isObj(raw) || typeof raw.op !== "string") throw new EditError(`${where}: missing "op"`);

    switch (raw.op) {
      case "add_node": {
        const type = str(raw.type, `${where}: "type"`, 50);
        if (!ADDABLE_TYPES.includes(type)) {
          throw new EditError(`${where}: can't add "${type}" nodes. Addable: ${ADDABLE_TYPES.join(", ")}`);
        }
        const ref = raw.ref === undefined ? undefined : str(raw.ref, `${where}: "ref"`, 100);
        if (ref && (created[ref] || byId(ref))) throw new EditError(`${where}: ref "${ref}" is already used`);

        const size = NODE_SIZE[type] ?? FALLBACK_SIZE;
        let pos: { x: number; y: number };
        if (raw.position !== undefined) pos = position(raw.position, `${where}: "position"`);
        else {
          // One new column to the right of everything; this batch's nodes stack downwards in it.
          if (!place) {
            const right = nodes.reduce((m, n) => Math.max(m, n.position.x + (NODE_SIZE[n.type ?? ""] ?? FALLBACK_SIZE).w), 0);
            const top = nodes.length ? Math.min(...nodes.map((n) => n.position.y)) : 0;
            place = { x: nodes.length ? Math.round(right + GAP * 2) : 0, y: Math.round(top) };
          }
          pos = { ...place };
          place.y += size.h + GAP;
        }

        const count = (nodeCounters[type] ?? 0) + 1;
        nodeCounters[type] = count;
        // Like the editor: carry over the settings of the last node of this type.
        const last = [...nodes].reverse().find((n) => n.type === type);
        const inherited: Record<string, unknown> = {};
        if (last) {
          const keys = type === "generateNode" ? ["model", "aspectRatio", "quality"]
            : type === "videoGeneratorNode" ? ["videoModel", "aspectRatio", "duration", "klingMode", "grokResolution", "sound", "veoMode"]
            : type === "assistantNode" ? ["model"] : [];
          for (const k of keys) if (last.data[k] !== undefined) inherited[k] = last.data[k];
        }
        let data: Record<string, unknown> = { ...inherited, label: getNodeLabel(type, count), status: "idle" };
        if (raw.label !== undefined) data.label = str(raw.label, `${where}: "label"`, 100);
        if (raw.settings !== undefined) data = applySettings(type, data, raw.settings, where);

        const id = `${type}-${uid()}`;
        // Like the editor: input nodes size their height to the media.
        const style = INPUT_TYPES.has(type) ? { width: size.w } : { width: size.w, height: size.h };
        nodes.push({ id, type, position: pos, style, data });
        if (ref) created[ref] = id;
        summary.push(`Added ${data.label} (${id})` +
          (INPUT_TYPES.has(type) ? " — empty until a file is set (set_media) or dropped in by the user" : ""));
        break;
      }

      case "update_node": {
        const node = resolve(raw.node, where);
        notBusy(node, where);
        if (raw.settings === undefined && raw.label === undefined && raw.position === undefined) {
          throw new EditError(`${where}: nothing to update (give settings, label or position)`);
        }
        if (raw.settings !== undefined) node.data = applySettings(node.type ?? "", node.data, raw.settings, where);
        if (raw.label !== undefined) node.data = { ...node.data, label: str(raw.label, `${where}: "label"`, 100) };
        if (raw.position !== undefined) node.position = position(raw.position, `${where}: "position"`);
        summary.push(`Updated ${nameOf(node)}`);
        break;
      }

      case "delete_node": {
        const node = resolve(raw.node, where);
        notBusy(node, where);
        if (node.type === "groupNode" && (Array.isArray(node.data.memberIds) ? node.data.memberIds.length : 0) > 0) {
          throw new EditError(`${where}: group ${nameOf(node)} still has nodes in it; ungroup it in the editor first`);
        }
        if (nodes.some((n) => n.parentId === node.id)) {
          throw new EditError(`${where}: other nodes are placed inside ${nameOf(node)}; move them out in the editor first`);
        }
        const removedEdges = edges.filter((e) => e.source === node.id || e.target === node.id).length;
        nodes.splice(nodes.indexOf(node), 1);
        edges = edges.filter((e) => e.source !== node.id && e.target !== node.id);
        for (const g of nodes) {
          if (g.type === "groupNode" && Array.isArray(g.data.memberIds) && g.data.memberIds.includes(node.id)) {
            g.data = { ...g.data, memberIds: (g.data.memberIds as string[]).filter((m) => m !== node.id) };
          }
        }
        for (const [ref, id] of Object.entries(created)) if (id === node.id) delete created[ref];
        summary.push(`Deleted ${nameOf(node)}${removedEdges ? ` and its ${removedEdges} connection(s)` : ""}`);
        break;
      }

      case "connect": {
        if (!isObj(raw.from) || !isObj(raw.to)) throw new EditError(`${where}: give "from": {node, handle} and "to": {node, handle}`);
        const src = resolve(raw.from.node, `${where} (from)`);
        const tgt = resolve(raw.to.node, `${where} (to)`);
        const sh = raw.from.handle === undefined || raw.from.handle === null ? null : str(raw.from.handle, `${where}: from.handle`, 50);
        const th = raw.to.handle === undefined || raw.to.handle === null ? null : str(raw.to.handle, `${where}: to.handle`, 50);

        const outs = outputsOf(src);
        const out = outs.find((o) => o.handle === sh) ?? (sh === null && outs.length === 1 ? outs[0] : undefined);
        if (!out) throw new EditError(`${where}: ${nameOf(src)} (${src.type}) has no output "${sh}". Outputs: ${fmtHandles(outs)}`);
        const ins = inputsOf(tgt);
        const inp = ins.find((x) => x.handle === th);
        if (!inp) {
          const model = tgt.type === "videoGeneratorNode" ? ` with model ${(tgt.data.videoModel as string) ?? DEFAULT_VIDEO_MODEL}` : "";
          throw new EditError(`${where}: ${nameOf(tgt)} (${tgt.type}${model}) has no input "${th}". Inputs: ${fmtHandles(ins)}`);
        }
        if (out.dataType !== inp.dataType) {
          throw new EditError(`${where}: output "${out.handle}" gives ${out.dataType}, but input "${inp.handle}" takes ${inp.dataType}`);
        }
        const conn = { source: src.id, target: tgt.id, sourceHandle: out.handle, targetHandle: inp.handle };
        if (edges.some((e) => e.source === conn.source && e.target === conn.target
          && (e.sourceHandle ?? null) === conn.sourceHandle && (e.targetHandle ?? null) === conn.targetHandle)) {
          throw new EditError(`${where}: that connection already exists`);
        }
        if (!isConnectionAllowed(conn, nodes, edges)) {
          throw new EditError(`${where}: the editor doesn't allow this connection (input "${inp.handle}" on ${nameOf(tgt)}` +
            `${inp.max ? ` takes at most ${inp.max}` : ""}, and each source can connect to it once)`);
        }
        const motion = inp.handle === "startFrame"
          && VIDEO_MODELS.find((m) => m.id === tgt.data.videoModel)?.apiInput.useMotionControl;
        edges.push({
          id: edgeId(conn.source, conn.sourceHandle, conn.target, conn.targetHandle),
          ...conn,
          animated: false,
          style: edgeStyle(conn.targetHandle) as Record<string, unknown>,
          ...(motion ? { data: { colorKey: "character" } } : {}),
        });
        summary.push(`Connected ${nameOf(src)} → ${nameOf(tgt)} (${inp.handle})`);
        break;
      }

      case "disconnect": {
        let matches: StoredEdge[];
        if (raw.connection !== undefined) {
          const id = str(raw.connection, `${where}: "connection"`, 300);
          matches = edges.filter((e) => e.id === id);
        } else if (isObj(raw.from) && isObj(raw.to)) {
          const src = resolve(raw.from.node, `${where} (from)`);
          const tgt = resolve(raw.to.node, `${where} (to)`);
          const th = raw.to.handle; // omitted = every connection between the two nodes
          matches = edges.filter((e) =>
            e.source === src.id && e.target === tgt.id &&
            (th === undefined || (e.targetHandle ?? null) === (th ?? null)));
        } else throw new EditError(`${where}: give "connection" (id from get_workflow) or "from" and "to"`);
        if (matches.length === 0) throw new EditError(`${where}: no such connection`);
        for (const m of matches) {
          const t = byId(m.target);
          if (t) notBusy(t, where);
        }
        edges = edges.filter((e) => !matches.includes(e));
        summary.push(`Removed ${matches.length} connection(s)`);
        break;
      }

      case "set_media": {
        const node = resolve(raw.node, where);
        notBusy(node, where);
        if (!INPUT_TYPES.has(node.type ?? "")) {
          throw new EditError(`${where}: set_media works on Image and Video nodes; ${nameOf(node)} is a ${node.type}`);
        }
        const url = str(raw.url, `${where}: "url"`, 2000);
        const kind = ownedMedia.get(url);
        if (!kind) {
          throw new EditError(`${where}: "${url}" isn't one of the user's HeliosGen files. ` +
            "Use a URL from list_assets, or upload a file first with upload_file");
        }
        const wanted: MediaKind = node.type === "videoInputNode" ? "video" : "image";
        if (kind !== wanted) throw new EditError(`${where}: that file is a ${kind}, but ${nameOf(node)} takes a ${wanted}`);

        const d = { ...node.data };
        // Drop everything derived from the previous file; the editor recomputes it.
        for (const k of ["uploadError", "hasError", "imageNaturalRatio", "videoAspectRatio", "trimStart", "trimEnd",
          "capturedFrameUrl", "capturedFrameBlurUrl", "eagerStartFrameUrl", "eagerEndFrameUrl"]) delete d[k];
        if (kind === "image") { d.inputImage = url; d.r2Url = url; }
        else d.videoUrl = url;
        node.data = d;
        summary.push(`Set the ${kind} of ${nameOf(node)}`);
        break;
      }

      case "rename_workflow": {
        const n = str(raw.name, `${where}: "name"`, 200).trim();
        if (!n) throw new EditError(`${where}: name can't be empty`);
        newName = n;
        summary.push(`Renamed the workflow to "${n}"`);
        break;
      }

      default:
        throw new EditError(`${where}: unknown op "${raw.op}". Use add_node, update_node, delete_node, connect, disconnect, set_media or rename_workflow`);
    }
  });

  // A model change can remove inputs that are still connected.
  for (const e of edges) {
    const t = byId(e.target);
    if (t?.type !== "videoGeneratorNode" || !e.targetHandle) continue;
    if (!inputsOf(t).some((x) => x.handle === e.targetHandle)) {
      throw new EditError(`${nameOf(t)}'s model ${(t.data.videoModel as string) ?? DEFAULT_VIDEO_MODEL} has no "${e.targetHandle}" ` +
        `input, but something is connected to it. Disconnect it in the same call (connection "${e.id}")`);
    }
  }

  return {
    name: newName,
    data: { ...input, nodes, edges, nodeCounters, updatedAt: Date.now() },
    created,
    summary,
  };
}
