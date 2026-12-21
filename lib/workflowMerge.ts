/**
 * Three-way merge of a workflow ("space") edited in two places at once.
 *
 *   base   — the version this tab last loaded or saved
 *   mine   — this tab's current version (with its unsaved edits)
 *   theirs — the version now on the server (saved by another tab, device or MCP)
 *
 * Nodes and edges are matched by id. A change made on only one side is kept;
 * the same node changed differently on both sides is a conflict, unless the
 * changes touch different fields (e.g. one side moved it, the other edited its
 * prompt), which merge cleanly.
 *
 * Nodes with a task in progress on this tab (generation running or queued, frame
 * extraction, an upload still on a blob: URL) always keep this tab's version: the
 * task's progress and result live in that node's data, and replacing it would
 * stop the task's polling or resurrect a stale status.
 */
import type { Edge, Node } from "@xyflow/react";
import type { NodeData, Space } from "./store";

type FlowNode = Node<NodeData>;

export interface MergeConflict {
  kind: "name" | "node" | "edge";
  id: string;
  /** Human-readable label for the conflict dialog. */
  label: string;
  reason: "both-changed" | "deleted-here-changed-there" | "changed-here-deleted-there";
}

export interface MergeResult {
  merged: Space;
  conflicts: MergeConflict[];
}

/* ── Running tasks ──────────────────────────────────────────────────────────── */

const BUSY_STATUSES = new Set(["running", "pending"]);

/** True when this node has a task in progress whose state lives in its data. */
export function isNodeBusy(node: FlowNode | undefined): boolean {
  if (!node) return false;
  const d = (node.data ?? {}) as Record<string, unknown>;
  if (typeof d.status === "string" && BUSY_STATUSES.has(d.status)) return true;
  if (d.taskId) return true;
  if (d.pendingGenerate || d.pipelineQueued || d.extractingFrame) return true;
  for (const key of ["videoUrl", "imageUrl", "inputImage"]) {
    const v = d[key];
    if (typeof v === "string" && v.startsWith("blob:")) return true; // upload in progress
  }
  return false;
}

export function hasBusyNodes(space: Space): boolean {
  return space.nodes.some((n) => isNodeBusy(n));
}

/* ── Equality ───────────────────────────────────────────────────────────────── */

// React Flow UI state that isn't part of the workflow's content.
const NODE_UI_KEYS = new Set(["selected", "dragging", "resizing", "measured", "positionAbsolute"]);
const EDGE_UI_KEYS = new Set(["selected"]);

/** JSON with sorted keys and undefined dropped, so equal content compares equal. */
function stable(value: unknown): string {
  return JSON.stringify(value, (_key, v) => {
    if (v && typeof v === "object" && !Array.isArray(v)) {
      return Object.fromEntries(
        Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => [k, v[k]]),
      );
    }
    return v;
  });
}

function withoutKeys<T extends object>(obj: T, keys: Set<string>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(obj).filter(([k]) => !keys.has(k)));
}

const nodeContent = (n: FlowNode) => withoutKeys(n, NODE_UI_KEYS);
const edgeContent = (e: Edge) => withoutKeys(e, EDGE_UI_KEYS);
const same = (a: unknown, b: unknown) => stable(a) === stable(b);

/* ── Field-level merge for one node changed on both sides ───────────────────── */

/**
 * Merge two edited versions of one object field by field. Returns null if any
 * field was changed differently on both sides.
 */
function mergeFields(
  base: Record<string, unknown>,
  mine: Record<string, unknown>,
  theirs: Record<string, unknown>,
): Record<string, unknown> | null {
  const out: Record<string, unknown> = {};
  const keys = new Set([...Object.keys(base), ...Object.keys(mine), ...Object.keys(theirs)]);
  for (const k of keys) {
    const b = base[k], m = mine[k], t = theirs[k];
    if (same(m, t)) out[k] = m;
    else if (same(m, b)) out[k] = t;
    else if (same(t, b)) out[k] = m;
    else return null;
  }
  // Drop keys that ended up undefined (deleted on one side).
  for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
  return out;
}

function mergeNode(base: FlowNode, mine: FlowNode, theirs: FlowNode): FlowNode | null {
  const { data: bd, ...bRest } = nodeContent(base) as FlowNode;
  const { data: md, ...mRest } = nodeContent(mine) as FlowNode;
  const { data: td, ...tRest } = nodeContent(theirs) as FlowNode;
  const rest = mergeFields(bRest, mRest, tRest);
  const data = mergeFields(
    (bd ?? {}) as Record<string, unknown>,
    (md ?? {}) as Record<string, unknown>,
    (td ?? {}) as Record<string, unknown>,
  );
  if (!rest || !data) return null;
  return { ...rest, data } as FlowNode;
}

/* ── Merge ──────────────────────────────────────────────────────────────────── */

function nodeLabel(n: FlowNode | undefined, id: string): string {
  const label = (n?.data as Record<string, unknown> | undefined)?.label;
  return typeof label === "string" && label ? label : id;
}

/** Order: mine's order, then items only in theirs, in theirs' order (keeps group parents first). */
function ordered<T extends { id: string }>(mine: T[], theirs: T[], keep: Map<string, T>): T[] {
  const out: T[] = [];
  const seen = new Set<string>();
  for (const item of [...mine, ...theirs]) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    const kept = keep.get(item.id);
    if (kept) out.push(kept);
  }
  return out;
}

export function mergeSpaces(base: Space, mine: Space, theirs: Space): MergeResult {
  const conflicts: MergeConflict[] = [];

  // Name
  let name = mine.name;
  if (mine.name !== theirs.name) {
    if (mine.name === base.name) name = theirs.name;
    else if (theirs.name !== base.name) {
      conflicts.push({ kind: "name", id: "name", label: `Name: "${mine.name}" vs "${theirs.name}"`, reason: "both-changed" });
    }
  }

  // Nodes
  const bN = new Map(base.nodes.map((n) => [n.id, n]));
  const mN = new Map(mine.nodes.map((n) => [n.id, n]));
  const tN = new Map(theirs.nodes.map((n) => [n.id, n]));
  const keepN = new Map<string, FlowNode>();
  for (const id of new Set([...bN.keys(), ...mN.keys(), ...tN.keys()])) {
    const b = bN.get(id), m = mN.get(id), t = tN.get(id);
    if (isNodeBusy(m)) { keepN.set(id, m!); continue; } // task in progress here: always mine
    if (!b) {
      // Added since base
      if (m && t && !same(nodeContent(m), nodeContent(t))) {
        conflicts.push({ kind: "node", id, label: nodeLabel(m, id), reason: "both-changed" });
        keepN.set(id, m);
      } else if (m ?? t) keepN.set(id, (m ?? t)!);
      continue;
    }
    const mChanged = !m || !same(nodeContent(m), nodeContent(b));
    const tChanged = !t || !same(nodeContent(t), nodeContent(b));
    if (!m && !t) continue;                                   // deleted on both sides
    if (!m) {                                                 // deleted here
      if (tChanged) {
        conflicts.push({ kind: "node", id, label: nodeLabel(t, id), reason: "deleted-here-changed-there" });
        keepN.set(id, t!);
      }
      continue;
    }
    if (!t) {                                                 // deleted there
      if (mChanged) {
        conflicts.push({ kind: "node", id, label: nodeLabel(m, id), reason: "changed-here-deleted-there" });
        keepN.set(id, m);
      }
      continue;
    }
    if (!mChanged) { keepN.set(id, t); continue; }
    if (!tChanged) { keepN.set(id, m); continue; }
    const fieldMerged = mergeNode(b, m, t);
    if (fieldMerged) keepN.set(id, fieldMerged);
    else {
      conflicts.push({ kind: "node", id, label: nodeLabel(m, id), reason: "both-changed" });
      keepN.set(id, m);
    }
  }
  const nodes = ordered(mine.nodes, theirs.nodes, keepN);

  // Edges (small objects: whole-edge comparison)
  const bE = new Map(base.edges.map((e) => [e.id, e]));
  const mE = new Map(mine.edges.map((e) => [e.id, e]));
  const tE = new Map(theirs.edges.map((e) => [e.id, e]));
  const keepE = new Map<string, Edge>();
  for (const id of new Set([...bE.keys(), ...mE.keys(), ...tE.keys()])) {
    const b = bE.get(id), m = mE.get(id), t = tE.get(id);
    if (!b) { if (m ?? t) keepE.set(id, (m ?? t)!); continue; }
    const mChanged = !m || !same(edgeContent(m), edgeContent(b));
    const tChanged = !t || !same(edgeContent(t), edgeContent(b));
    if (!mChanged) { if (t) keepE.set(id, t); continue; }
    if (!tChanged) { if (m) keepE.set(id, m); continue; }
    if (m && t && same(edgeContent(m), edgeContent(t))) { keepE.set(id, m); continue; }
    if (!m && !t) continue;
    conflicts.push({ kind: "edge", id, label: `Connection ${id}`, reason: !m ? "deleted-here-changed-there" : !t ? "changed-here-deleted-there" : "both-changed" });
    keepE.set(id, (m ?? t)!);
  }
  // Drop connections to nodes that no longer exist.
  const nodeIds = new Set(nodes.map((n) => n.id));
  const edges = ordered(mine.edges, theirs.edges, keepE).filter(
    (e) => nodeIds.has(e.source) && nodeIds.has(e.target),
  );

  // Counters only ever grow; take the larger per type so new ids never collide.
  const nodeCounters: Record<string, number> = { ...theirs.nodeCounters };
  for (const [k, v] of Object.entries(mine.nodeCounters ?? {})) {
    nodeCounters[k] = Math.max(v, nodeCounters[k] ?? 0);
  }

  return {
    merged: {
      ...theirs,
      name,
      nodes,
      edges,
      nodeCounters,
      viewport:  mine.viewport ?? theirs.viewport, // the view is per tab
      isPublic:  theirs.isPublic,                  // set server-side via publish
      createdAt: base.createdAt ?? theirs.createdAt,
      updatedAt: Math.max(mine.updatedAt ?? 0, theirs.updatedAt ?? 0, Date.now()),
    },
    conflicts,
  };
}
