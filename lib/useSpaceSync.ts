"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { useWorkflowStore, Space, type SyncMeta } from "./store";
import { createClient } from "./supabase/client";
import { SYNC_NOW_EVENT, requestWorkflowSync } from "./workflowSyncBus";
import { hasBusyNodes, isNodeBusy, mergeSpaces, type MergeConflict } from "./workflowMerge";

const DEBOUNCE_MS  = 1_500; // continuous edits (drag frames, typing): coalesce
const IMMEDIATE_MS = 250;   // discrete edits (add/delete/connect/resize-end): near-instant, still coalesces a burst
// `focus` and `visibilitychange` usually fire together; refresh at most once per burst.
const REFRESH_MIN_INTERVAL_MS = 2_000;
// While the tab is visible, check the server for changes made elsewhere this often.
const POLL_INTERVAL_MS = 15_000;
const GUEST = process.env.NEXT_PUBLIC_GUEST_MODE === "true";

// Baseline owner key for guest mode (single local user).
const GUEST_OWNER = "guest";

/** Nodes as stored: base64 `inputImage` previews are stripped (only durable URLs survive). */
function stripNodes(nodes: Space["nodes"]) {
  return nodes.map((n) => ({ ...n, data: { ...n.data, inputImage: undefined } }));
}

/** The row payload stored for a workflow (everything except id/user_id/version). */
function spacePayload(sp: Space) {
  return {
    name:      sp.name,
    is_public: sp.isPublic ?? false,
    data: {
      nodes:        stripNodes(sp.nodes),
      edges:        sp.edges,
      nodeCounters: sp.nodeCounters,
      viewport:     sp.viewport,
      createdAt:    sp.createdAt,
      updatedAt:    sp.updatedAt ?? sp.createdAt,
    },
  };
}

/** Comparable snapshot of a workflow's stored content. */
function serializeSpace(sp: Space): string {
  return JSON.stringify(spacePayload(sp));
}

interface SpaceRow {
  id: string;
  name: string;
  data: { nodes?: Space["nodes"]; edges?: Space["edges"]; nodeCounters?: Record<string, number>;
          viewport?: Space["viewport"]; createdAt?: number; updatedAt?: number } | null;
  is_public?: boolean | null;
  created_at?: string;
}

function rowToSpace(row: SpaceRow): Space {
  const created = row.created_at ? Date.parse(row.created_at) : Date.now();
  return {
    id:           row.id,
    name:         row.name,
    nodes:        row.data?.nodes        ?? [],
    edges:        row.data?.edges        ?? [],
    nodeCounters: row.data?.nodeCounters ?? {},
    viewport:     row.data?.viewport,
    createdAt:    row.data?.createdAt    ?? created,
    updatedAt:    row.data?.updatedAt    ?? row.data?.createdAt ?? created,
    isPublic:     row.is_public          ?? false,
  };
}

type Fetched = { owner: string; spaces: Space[]; versions: Map<string, number> };

function reportMissingMigration(message: string) {
  if (/version|save_space/i.test(message)) {
    console.error(
      "[SpaceSync] The database is missing workflow versions. Run supabase-space-versions.sql " +
      "in the Supabase SQL editor. Saving is paused until then; local edits are kept.",
    );
  }
}

/**
 * Fetch the current user's workflows and their versions from the server
 * (Supabase, or the local SQLite API in guest mode). Null when signed out or on error.
 */
async function fetchServerSpaces(): Promise<Fetched | null> {
  if (GUEST) {
    try {
      const res = await fetch("/api/guest-spaces", { cache: "no-store" });
      if (!res.ok) return null;
      const { spaces } = (await res.json()) as { spaces: (Space & { version: number })[] };
      const versions = new Map<string, number>();
      const clean = (spaces ?? []).map(({ version, ...sp }) => {
        versions.set(sp.id, Number(version ?? 1));
        return sp as Space;
      });
      return { owner: GUEST_OWNER, spaces: clean, versions };
    } catch {
      return null;
    }
  }

  const supabase = createClient();
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) return null;

  const { data, error } = await supabase
    .from("spaces")
    .select("id, name, data, is_public, created_at, version")
    .eq("user_id", session.user.id)
    .order("created_at", { ascending: true });

  if (error) {
    console.error("[SpaceSync] DB load failed:", error.message);
    reportMissingMigration(error.message);
    return null;
  }

  const versions = new Map<string, number>();
  const spaces = (data ?? []).map((row) => {
    versions.set(row.id, Number(row.version ?? 1));
    return rowToSpace(row as SpaceRow);
  });
  return { owner: session.user.id, spaces, versions };
}

/** Cheap check: just ids + versions (Supabase only; guest mode reads locally anyway). */
async function fetchServerVersions(owner: string): Promise<Map<string, number> | null> {
  if (GUEST) return null;
  const supabase = createClient();
  const { data, error } = await supabase.from("spaces").select("id, version").eq("user_id", owner);
  if (error) return null;
  return new Map((data ?? []).map((r) => [r.id as string, Number(r.version ?? 1)]));
}

type SaveOutcome =
  | { status: "saved"; version: number }
  | { status: "conflict"; version: number; space: Space }
  | { status: "missing" };

/* ── Conflicts shown to the user ─────────────────────────────────────────────── */

export type SyncConflict =
  | { kind: "merge";    spaceId: string; name: string; conflicts: MergeConflict[]; theirs: Space; version: number }
  /** Unsaved edits from an earlier session, but the server copy changed since. */
  | { kind: "unsynced"; spaceId: string; name: string; theirs: Space; version: number }
  | { kind: "deleted";  spaceId: string; name: string };

export type ConflictChoice = "mine" | "theirs" | "copy";

/** `theirs`, but with this tab's in-progress task nodes kept (their state lives in node data). */
function keepBusyNodes(theirs: Space, mine: Space | undefined): Space {
  const busy = (mine?.nodes ?? []).filter((n) => isNodeBusy(n));
  if (busy.length === 0) return theirs;
  const busyIds = new Set(busy.map((n) => n.id));
  return { ...theirs, nodes: [...theirs.nodes.filter((n) => !busyIds.has(n.id)), ...busy] };
}

const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

export type SyncStatus = "idle" | "syncing" | "synced" | "error";

export { requestWorkflowSync };

export function useSpaceSync() {
  const spaces          = useWorkflowStore((s) => s.spaces);

  const [status,       setStatus]       = useState<SyncStatus>("idle");
  const [lastSyncedAt, setLastSyncedAt] = useState<Date | null>(null);
  const [conflicts,    setConflicts]    = useState<SyncConflict[]>([]);
  // Block all Supabase writes until localStorage has fully rehydrated.
  // In Zustand v5, persist rehydration is async — if we save before it
  // completes, we'd write the default empty state and delete all real spaces.
  const [hydrated, setHydrated] = useState(
    () => typeof window !== "undefined" && (useWorkflowStore.persist?.hasHydrated() ?? false)
  );

  const timerRef       = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastSyncedRef  = useRef<number>(0); // epoch ms of last successful save
  // True when there's an edit that hasn't been flushed to the DB yet. The
  // debounce only writes 1.5s after the last change, so a quick reload / app
  // quit right after (e.g. a node resize) would otherwise lose it — the
  // pagehide/visibilitychange handler below flushes it immediately.
  const dirtyRef       = useRef(false);
  // Set by requestWorkflowSync(); makes the next debounce-arm use IMMEDIATE_MS.
  const immediateRef   = useRef(false);

  useEffect(() => {
    if (hydrated) return;
    // If hydration already finished before this effect ran (common in Next.js
    // where SSR renders hasHydrated()=false but client is already hydrated)
    if (useWorkflowStore.persist?.hasHydrated()) {
      setHydrated(true);
      return;
    }
    const unsub = useWorkflowStore.persist?.onFinishHydration(() => setHydrated(true));
    return unsub;
  }, [hydrated]);

  // ── What the server holds, per workflow ──────────────────────────────────────
  // `baseRef`: for each workflow the server has, the copy and version this tab
  // last loaded or saved. Saves send that version; the server refuses the save if
  // anyone else saved since (see supabase-space-versions.sql / lib/guest/spaces.ts),
  // and the copy is the common ancestor for merging.
  // `savedObjRef`: the store object last found equal to the base, so unchanged
  // workflows skip serializing (the store updates immutably).
  const baseRef       = useRef<Map<string, { json: string; space: Space; version: number }>>(new Map());
  const savedObjRef   = useRef<Map<string, Space>>(new Map());
  // Workflows waiting for the user to resolve a conflict: not saved meanwhile.
  const pausedRef     = useRef<Set<string>>(new Set());
  // Whose workflows the baseline describes. Saving is blocked until the first
  // load succeeds, so a stale local copy can't overwrite newer server data.
  const loadedForRef  = useRef<string | null>(null);

  const setBase = (space: Space, version: number) => {
    baseRef.current.set(space.id, { json: serializeSpace(space), space, version });
    savedObjRef.current.delete(space.id);
  };
  const dropBase = (id: string) => {
    baseRef.current.delete(id);
    savedObjRef.current.delete(id);
  };

  const markSynced = () => {
    const now = new Date();
    lastSyncedRef.current = now.getTime();
    setLastSyncedAt(now);
    setStatus("synced");
  };

  /** Ask for a save soon (after applying a merge that still needs to be written). */
  const scheduleSave = () => {
    dirtyRef.current = true;
    immediateRef.current = true;
  };

  /** True if this tab has edits to the workflow that aren't on the server yet. */
  const isLocallyChanged = (sp: Space) => {
    const base = baseRef.current.get(sp.id);
    if (!base) return true;
    if (savedObjRef.current.get(sp.id) === sp) return false;
    const changed = serializeSpace(sp) !== base.json;
    if (!changed) savedObjRef.current.set(sp.id, sp);
    return changed;
  };

  const addConflict = (c: SyncConflict) => {
    pausedRef.current.add(c.spaceId);
    setConflicts((list) => [...list.filter((x) => x.spaceId !== c.spaceId), c]);
  };

  /**
   * The server has a newer version of a workflow (seen on save, focus or poll).
   * Apply it, merge it with local edits, or raise a conflict.
   */
  const handleRemoteVersion = (theirs: Space, version: number) => {
    const store = useWorkflowStore.getState();
    if (store.deletedSpaceIds.includes(theirs.id)) return; // deleted here; the delete wins
    const mine = store.spaces.find((sp) => sp.id === theirs.id);

    if (!mine) {
      // New elsewhere: just show it.
      store.applyRemoteSpaces({ upserts: [theirs], removedIds: [] });
      setBase(theirs, version);
      savedObjRef.current.set(theirs.id, theirs);
      return;
    }

    const changedHere = isLocallyChanged(mine);
    if (!changedHere && !hasBusyNodes(mine)) {
      store.applyRemoteSpaces({ upserts: [theirs], removedIds: [] });
      setBase(theirs, version);
      savedObjRef.current.set(theirs.id, theirs);
      return;
    }

    // Local edits and/or running tasks: three-way merge against the last common copy.
    const base = baseRef.current.get(theirs.id)?.space ?? { ...theirs, nodes: [], edges: [] };
    const { merged, conflicts: found } = mergeSpaces(base, mine, theirs);
    if (found.length > 0) {
      addConflict({ kind: "merge", spaceId: theirs.id, name: mine.name, conflicts: found, theirs, version });
      return;
    }
    // Skip re-applying when nothing visible changes (avoids resetting undo history).
    const visible = (sp: Space) => JSON.stringify({ name: sp.name, nodes: sp.nodes, edges: sp.edges });
    if (visible(merged) !== visible(mine)) store.applyRemoteSpaces({ upserts: [merged], removedIds: [] });
    setBase(theirs, version);           // the server has `theirs`; `merged` is saved next
    if (serializeSpace(merged) !== serializeSpace(theirs)) scheduleSave();
    else savedObjRef.current.set(merged.id, merged);
    if (changedHere) {
      store.addToast(`Merged changes made elsewhere into “${merged.name}”.`, "info");
    }
  };

  /** The workflow was deleted on the server (elsewhere). */
  const handleRemoteDeletion = (id: string) => {
    const store = useWorkflowStore.getState();
    const mine = store.spaces.find((sp) => sp.id === id);
    if (!mine) { dropBase(id); return; }
    if (isLocallyChanged(mine) || hasBusyNodes(mine)) {
      addConflict({ kind: "deleted", spaceId: id, name: mine.name });
      return;
    }
    store.applyRemoteSpaces({ upserts: [], removedIds: [id] });
    dropBase(id);
  };

  // ── Keep the persisted sync record (store.syncMeta) in step ─────────────────
  // Per workflow: the version the base came from, and whether there are local
  // edits the server hasn't confirmed. Recomputed after every load/save/refresh.
  const refreshMeta = () => {
    const st = useWorkflowStore.getState();
    const updates: Record<string, SyncMeta | null> = {};
    const present = new Set(st.spaces.map((sp) => sp.id));
    for (const sp of st.spaces) {
      if (pausedRef.current.has(sp.id)) continue; // keeps its record until resolved
      const base = baseRef.current.get(sp.id);
      const next: SyncMeta = {
        version: base?.version ?? 0,
        dirty:   base ? isLocallyChanged(sp) : sp.nodes.length > 0,
      };
      const cur = st.syncMeta[sp.id];
      if (!cur || cur.version !== next.version || cur.dirty !== next.dirty) updates[sp.id] = next;
    }
    for (const id of Object.keys(st.syncMeta)) {
      if (!present.has(id) && !st.deletedSpaceIds.includes(id)) updates[id] = null;
    }
    if (Object.keys(updates).length) st.updateSyncMeta(updates);
  };

  // ── Load from the server; returns false if it couldn't be loaded ────────────
  // Reconciles this browser's cached workflows with the server using the
  // persisted sync record, not timestamps:
  //   • no unsaved edits here            → the server copy
  //   • unsaved edits, server unchanged  → keep them; they're saved normally
  //   • unsaved edits, server moved on   → keep them visible and ask (conflict)
  //   • was on the server, now gone      → deleted elsewhere: drop it (or ask, if
  //                                        it has unsaved edits / running tasks)
  //   • never on the server              → new here: keep and upload it
  // Caches from before the sync record existed have no entries; their copies of
  // server workflows are treated as having no unsaved edits.
  const load = useCallback(async (): Promise<boolean> => {
    const fetched = await fetchServerSpaces();
    if (!fetched) return false;

    const st = useWorkflowStore.getState();
    const pendingDel = new Set(st.deletedSpaceIds);
    const localById  = new Map(st.spaces.map((sp) => [sp.id, sp]));
    const serverIds  = new Set(fetched.spaces.map((sp) => sp.id));
    const result: Space[] = [];
    const raised: SyncConflict[] = [];

    baseRef.current = new Map();
    savedObjRef.current = new Map();
    pausedRef.current = new Set();

    for (const sp of fetched.spaces) {
      const version = fetched.versions.get(sp.id) ?? 1;
      setBase(sp, version);
      if (pendingDel.has(sp.id)) continue; // deleted here; the delete is sent next
      const local = localById.get(sp.id);
      const meta  = st.syncMeta[sp.id];
      if (!local || !meta?.dirty) {
        result.push(sp);
        savedObjRef.current.set(sp.id, sp);
        continue;
      }
      result.push(local); // unsaved edits from earlier: keep them
      if (meta.version !== version) {
        raised.push({ kind: "unsynced", spaceId: sp.id, name: local.name, theirs: sp, version });
      }
    }

    for (const local of st.spaces) {
      if (serverIds.has(local.id) || pendingDel.has(local.id)) continue;
      const meta = st.syncMeta[local.id];
      if (meta && meta.version > 0) {
        // It was on the server before, so it was deleted elsewhere.
        if (meta.dirty || hasBusyNodes(local)) {
          result.push(local);
          raised.push({ kind: "deleted", spaceId: local.id, name: local.name });
        }
        continue;
      }
      // Never saved: new here. Empty ones are placeholders, except the open one.
      if (local.nodes.length > 0 || local.id === st.activeSpaceId) result.push(local);
    }

    st.setSpacesFromSync(result);
    loadedForRef.current = fetched.owner;
    for (const c of raised) pausedRef.current.add(c.spaceId);
    setConflicts(raised);
    refreshMeta();
    markSynced();
    return true;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ── Load from DB on mount (after hydration) ──────────────────────────────────
  useEffect(() => {
    if (!hydrated) return;
    (async () => { await load(); })();
  }, [hydrated, load]); // run once after hydration (`load` is stable)

  // ── What changed since the last save ─────────────────────────────────────────
  const collectChanges = () => {
    const { spaces: current, deletedSpaceIds } = useWorkflowStore.getState();
    const upserts: { space: Space; baseVersion: number }[] = [];
    for (const sp of current) {
      if (pausedRef.current.has(sp.id)) continue;
      const base = baseRef.current.get(sp.id);
      // Empty workflows that were never saved are local placeholders: skip them.
      // Once saved, a workflow stays saved even if all its nodes are removed.
      if (!base && sp.nodes.length === 0) continue;
      if (!isLocallyChanged(sp)) continue;
      upserts.push({ space: sp, baseVersion: base?.version ?? 0 });
    }
    return { upserts, deletes: [...deletedSpaceIds] };
  };

  /** Send saves + deletes; returns per-workflow outcomes. Throws on transport errors. */
  const send = async (
    owner: string,
    upserts: { space: Space; baseVersion: number }[],
    deletes: string[],
    keepalive: boolean,
  ): Promise<Map<string, SaveOutcome>> => {
    const outcomes = new Map<string, SaveOutcome>();
    if (GUEST) {
      const res = await fetch("/api/guest-spaces", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        keepalive,
        body: JSON.stringify({
          saves: upserts.map(({ space, baseVersion }) => ({
            space: { ...space, nodes: stripNodes(space.nodes) },
            baseVersion,
          })),
          deletedIds: deletes,
        }),
      });
      if (!res.ok) throw new Error(String(res.status));
      const { results } = (await res.json()) as {
        results: ({ id: string; status: "saved"; version: number }
          | { id: string; status: "conflict"; version: number; space: Space }
          | { id: string; status: "missing" })[];
      };
      for (const r of results) {
        if (r.status === "conflict") {
          const sp = { ...(r.space as Space & { version?: number }) };
          delete sp.version;
          outcomes.set(r.id, { status: "conflict", version: r.version, space: sp });
        } else outcomes.set(r.id, r);
      }
      return outcomes;
    }

    const supabase = createClient();
    for (const { space, baseVersion } of upserts) {
      const payload = spacePayload(space);
      const { data, error } = await supabase.rpc("save_space", {
        p_id:           space.id,
        p_base_version: baseVersion,
        p_name:         payload.name,
        p_data:         payload.data,
        p_is_public:    payload.is_public,
      });
      if (error) { reportMissingMigration(error.message); throw error; }
      const r = data as { status: string; version?: number; name?: string; data?: SpaceRow["data"]; is_public?: boolean };
      if (r.status === "saved") outcomes.set(space.id, { status: "saved", version: Number(r.version) });
      else if (r.status === "conflict") {
        outcomes.set(space.id, {
          status: "conflict",
          version: Number(r.version),
          space: rowToSpace({ id: space.id, name: r.name ?? space.name, data: r.data ?? null, is_public: r.is_public }),
        });
      } else outcomes.set(space.id, { status: "missing" });
    }
    if (deletes.length > 0) {
      const { error } = await supabase.from("spaces").delete().eq("user_id", owner).in("id", deletes);
      if (error) throw error;
    }
    return outcomes;
  };

  // ── Core save (no rate-limit checks) ────────────────────────────────────────
  // `keepalive` lets the request outlive the page during an unload/pagehide
  // flush (guest mode; capped at ~64KB of body by the browser — usually fine
  // since only changed workflows are sent).
  const save = useCallback(async ({ keepalive = false }: { keepalive?: boolean } = {}) => {
    dirtyRef.current = false;
    immediateRef.current = false;

    let owner: string;
    if (GUEST) {
      owner = GUEST_OWNER;
    } else {
      const { data: { session } } = await createClient().auth.getSession();
      if (!session) return;
      owner = session.user.id;
    }

    // First save, or a different user signed in: load their workflows first.
    if (loadedForRef.current !== owner && !(await load())) {
      dirtyRef.current = true;
      setStatus("error");
      return;
    }

    const { upserts, deletes } = collectChanges();
    if (upserts.length === 0 && deletes.length === 0) {
      setStatus("synced");
      return;
    }

    setStatus("syncing");
    try {
      const outcomes = await send(owner, upserts, deletes, keepalive);
      for (const { space } of upserts) {
        const o = outcomes.get(space.id);
        if (!o) continue;
        if (o.status === "saved") {
          setBase(space, o.version);
          savedObjRef.current.set(space.id, space);
        } else if (o.status === "conflict") {
          handleRemoteVersion(o.space, o.version);
        } else {
          handleRemoteDeletion(space.id);
        }
      }
      for (const id of deletes) dropBase(id);
      if (deletes.length) useWorkflowStore.getState().ackDeletedSpaces(deletes);
      refreshMeta();
      markSynced();
    } catch {
      dirtyRef.current = true;
      setStatus("error");
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [load]);

  // ── Pull changes made elsewhere (other tabs, devices, MCP) ───────────────────
  // On focus and every POLL_INTERVAL_MS while visible. Pending local edits are
  // saved first; then anything that changed, appeared or disappeared on the
  // server is applied, merged with local edits, or raised as a conflict. Nodes
  // with a task running in this tab always keep their local version.
  const refreshingRef  = useRef(false);
  const lastRefreshRef = useRef(0);

  const refresh = useCallback(async () => {
    if (refreshingRef.current) return;
    if (Date.now() - lastRefreshRef.current < REFRESH_MIN_INTERVAL_MS) return;
    refreshingRef.current = true;
    lastRefreshRef.current = Date.now();
    try {
      if (dirtyRef.current) {
        if (timerRef.current) { clearTimeout(timerRef.current); timerRef.current = null; }
        await save();
        if (dirtyRef.current && loadedForRef.current === null) return; // never loaded: nothing to compare
      }

      const owner = loadedForRef.current;
      if (owner) {
        // Cheap version check first; only download workflows if something changed.
        const versions = await fetchServerVersions(owner);
        if (versions) {
          const known = baseRef.current;
          const unchanged =
            versions.size === known.size &&
            [...versions].every(([id, v]) => known.get(id)?.version === v);
          if (unchanged) return;
        }
      }

      const fetched = await fetchServerSpaces();
      if (!fetched) return;
      if (loadedForRef.current !== fetched.owner) {
        await load(); // never loaded, or a different user is signed in now
        return;
      }

      const serverIds = new Set(fetched.spaces.map((sp) => sp.id));
      for (const sp of fetched.spaces) {
        if (pausedRef.current.has(sp.id)) continue;
        const version = fetched.versions.get(sp.id) ?? 1;
        if (baseRef.current.get(sp.id)?.version === version) continue;
        handleRemoteVersion(sp, version);
      }
      for (const id of [...baseRef.current.keys()]) {
        if (!serverIds.has(id) && !pausedRef.current.has(id)) handleRemoteDeletion(id);
      }
      refreshMeta();
      if (dirtyRef.current && !timerRef.current) timerRef.current = setTimeout(save, IMMEDIATE_MS);
    } finally {
      refreshingRef.current = false;
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [load, save]);

  useEffect(() => {
    if (!hydrated) return;
    const onFocus = () => { void refresh(); };
    const onVisible = () => { if (document.visibilityState === "visible") void refresh(); };
    const poll = setInterval(() => {
      if (document.visibilityState === "visible") void refresh();
    }, POLL_INTERVAL_MS);
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(poll);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [hydrated, refresh]);

  // ── Conflict resolution (called from the conflict dialog) ────────────────────
  const resolveConflict = useCallback((spaceId: string, choice: ConflictChoice) => {
    const c = conflicts.find((x) => x.spaceId === spaceId);
    if (!c) return;
    const store = useWorkflowStore.getState();
    const mine = store.spaces.find((sp) => sp.id === spaceId);

    if (c.kind === "deleted") {
      if (choice === "theirs") {
        // Accept the deletion.
        store.applyRemoteSpaces({ upserts: [], removedIds: [spaceId] });
      }
      // "mine": keep it; with no base it is saved again as a new workflow.
      dropBase(spaceId);
    } else {
      if (choice === "mine") {
        // Overwrite: base becomes their version, so the next save replaces it with mine.
        setBase(c.theirs, c.version);
      } else {
        if (choice === "copy" && mine) {
          const copy: Space = {
            ...mine,
            id: uid(),
            name: `${mine.name} (my copy)`,
            createdAt: Date.now(),
            updatedAt: Date.now(),
            isPublic: false,
          };
          store.applyRemoteSpaces({ upserts: [copy], removedIds: [] });
        }
        // Take theirs, but keep nodes with a task running here.
        const next = keepBusyNodes(c.theirs, mine);
        store.applyRemoteSpaces({ upserts: [next], removedIds: [] });
        setBase(c.theirs, c.version);
      }
    }

    pausedRef.current.delete(spaceId);
    setConflicts((list) => list.filter((x) => x.spaceId !== spaceId));
    refreshMeta();
    dirtyRef.current = true;
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(save, IMMEDIATE_MS);
  // refreshMeta only reads refs and the store, so it can't go stale.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conflicts, save]);

  // ── Immediate sync (bypasses debounce + rate-limit) ──────────────────────────
  const syncNow = useCallback(() => {
    if (timerRef.current) clearTimeout(timerRef.current);
    save();
  }, [save]);

  // ── Debounced sync ─────────────────────────────────────────────────────────
  // IMMEDIATE_MS (~instant) after a discrete edit, else DEBOUNCE_MS.
  const syncDebounced = useCallback(() => {
    if (timerRef.current) clearTimeout(timerRef.current);
    // `immediateRef` stays sticky until `save` runs, so churn right after a
    // discrete edit (e.g. React Flow auto-measuring a just-added node) can't
    // bump the pending write back out to the full debounce.
    const delay = immediateRef.current ? IMMEDIATE_MS : DEBOUNCE_MS;
    timerRef.current = setTimeout(save, delay);
  }, [save]);

  // Record "has unsaved edits" the moment a workflow changes, so it survives the
  // tab closing before the save. Identity check only: cheap on every keystroke.
  // Cleared by refreshMeta() once a save confirms the server matches.
  useEffect(() => {
    if (!hydrated || !loadedForRef.current) return;
    const st = useWorkflowStore.getState();
    const updates: Record<string, SyncMeta> = {};
    for (const sp of spaces) {
      if (savedObjRef.current.get(sp.id) === sp) continue;
      const meta = st.syncMeta[sp.id];
      if (meta?.dirty) continue;
      const base = baseRef.current.get(sp.id);
      if (!base && sp.nodes.length === 0) continue; // empty placeholder
      updates[sp.id] = { version: meta?.version ?? base?.version ?? 0, dirty: true };
    }
    if (Object.keys(updates).length) st.updateSyncMeta(updates);
  }, [spaces, hydrated]);

  useEffect(() => {
    if (!hydrated) return;
    dirtyRef.current = true;
    syncDebounced();
    return () => { if (timerRef.current) clearTimeout(timerRef.current); };
  }, [spaces, syncDebounced, hydrated]);

  // ── Flush a pending edit early instead of waiting out the debounce ──────────
  //  • discrete edits (requestWorkflowSync): drop/delete a node, finish a
  //    resize, connect an edge — the next debounce-arm uses IMMEDIATE_MS
  //  • page teardown: resize/edit then immediately reload or quit the app —
  //    `pagehide` fires on reload, navigation and tab/app close; a hidden
  //    `visibilitychange` catches app backgrounding while the page is alive
  useEffect(() => {
    if (!hydrated) return;
    const flush = (keepalive: boolean) => {
      if (!dirtyRef.current) return;
      if (timerRef.current) { clearTimeout(timerRef.current); timerRef.current = null; }
      save({ keepalive });
    };
    // Fires synchronously right after a store mutation — before the [spaces]
    // effect re-arms the debounce — so just flag it; that effect then arms a
    // short timer. Also arm one here in case no [spaces] change follows.
    const onSyncNow = () => {
      immediateRef.current = true;
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(save, IMMEDIATE_MS);
    };
    const onPageHide = () => flush(true);
    const onVisibility = () => { if (document.visibilityState === "hidden") flush(false); };
    window.addEventListener(SYNC_NOW_EVENT, onSyncNow);
    window.addEventListener("pagehide", onPageHide);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener(SYNC_NOW_EVENT, onSyncNow);
      window.removeEventListener("pagehide", onPageHide);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [hydrated, save]);

  return { status, lastSyncedAt, syncNow, conflicts, resolveConflict };
}

// ── Time-ago helper ───────────────────────────────────────────────────────────

export function timeAgo(date: Date): string {
  const s = Math.floor((Date.now() - date.getTime()) / 1000);
  if (s < 10)  return "just now";
  if (s < 60)  return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60)  return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24)  return `${h}h ago`;
  const d = Math.floor(h / 24);
  return `${d}d ago`;
}
