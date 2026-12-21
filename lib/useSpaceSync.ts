"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { useWorkflowStore, Space } from "./store";
import { createClient } from "./supabase/client";
import { SYNC_NOW_EVENT, requestWorkflowSync } from "./workflowSyncBus";

const DEBOUNCE_MS  = 1_500; // continuous edits (drag frames, typing): coalesce
const IMMEDIATE_MS = 250;   // discrete edits (add/delete/connect/resize-end): near-instant, still coalesces a burst
// `focus` and `visibilitychange` usually fire together; refresh at most once per burst.
const REFRESH_MIN_INTERVAL_MS = 2_000;
const GUEST = process.env.NEXT_PUBLIC_GUEST_MODE === "true";

// Baseline owner key for guest mode (single local user).
const GUEST_OWNER = "guest";

/** Nodes as stored: base64 `inputImage` previews are stripped (only durable URLs survive). */
function stripNodes(nodes: Space["nodes"]) {
  return nodes.map((n) => ({ ...n, data: { ...n.data, inputImage: undefined } }));
}

/** The row payload stored for a workflow (everything except id/user_id). */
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

/** Comparable snapshot of what the server holds for a workflow. */
function serializeSpace(sp: Space): string {
  return JSON.stringify(spacePayload(sp));
}

/**
 * Fetch the current user's workflows from the server (Supabase, or the local
 * SQLite API in guest mode). Returns null when signed out or on any error.
 */
async function fetchServerSpaces(): Promise<{ owner: string; spaces: Space[] } | null> {
  if (GUEST) {
    try {
      const res = await fetch("/api/guest-spaces", { cache: "no-store" });
      if (!res.ok) return null;
      const { spaces } = (await res.json()) as { spaces: Space[] };
      return { owner: GUEST_OWNER, spaces: spaces ?? [] };
    } catch {
      return null;
    }
  }

  const supabase = createClient();
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) return null;

  const { data, error } = await supabase
    .from("spaces")
    .select("id, name, data, is_public, created_at")
    .eq("user_id", session.user.id)
    .order("created_at", { ascending: true });

  if (error) {
    console.error("[SpaceSync] DB load failed:", error.message);
    return null;
  }

  const spaces: Space[] = (data ?? []).map((row) => ({
    id:           row.id,
    name:         row.name,
    nodes:        row.data?.nodes        ?? [],
    edges:        row.data?.edges        ?? [],
    nodeCounters: row.data?.nodeCounters ?? {},
    viewport:     row.data?.viewport,
    createdAt:    row.data?.createdAt    ?? Date.parse(row.created_at),
    updatedAt:    row.data?.updatedAt    ?? row.data?.createdAt ?? Date.parse(row.created_at),
    isPublic:     row.is_public          ?? false,
  }));
  return { owner: session.user.id, spaces };
}

export type SyncStatus = "idle" | "syncing" | "synced" | "error";

export { requestWorkflowSync };

export function useSpaceSync() {
  const spaces          = useWorkflowStore((s) => s.spaces);
  const loadSpacesFromDB = useWorkflowStore((s) => s.loadSpacesFromDB);

  const [status,       setStatus]       = useState<SyncStatus>("idle");
  const [lastSyncedAt, setLastSyncedAt] = useState<Date | null>(null);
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

  // ── Per-workflow change tracking ─────────────────────────────────────────────
  // Each save sends only the workflows that changed since they were last saved,
  // plus the ids the user explicitly deleted. Workflows this tab didn't touch are
  // never written, so another tab, device or the MCP endpoint can edit them safely.
  //
  // `savedRef` holds, per workflow id, the serialized payload the server is known
  // to have. `savedObjRef` remembers which store object that payload was computed
  // from: the store updates immutably, so an unchanged object skips serializing.
  const savedRef      = useRef<Map<string, string>>(new Map());
  const savedObjRef   = useRef<Map<string, Space>>(new Map());
  // Whose workflows the baseline above describes. Saving is blocked until the
  // first load succeeds, so a stale local copy can't overwrite newer server data.
  const loadedForRef  = useRef<string | null>(null);

  const seedBaseline = (owner: string, serverSpaces: Space[]) => {
    savedRef.current    = new Map(serverSpaces.map((sp) => [sp.id, serializeSpace(sp)]));
    savedObjRef.current = new Map();
    loadedForRef.current = owner;
  };

  // ── Load from the server; returns false if it couldn't be loaded ────────────
  const load = useCallback(async (): Promise<boolean> => {
    const fetched = await fetchServerSpaces();
    if (!fetched) return false;
    if (fetched.spaces.length) loadSpacesFromDB(fetched.spaces);
    seedBaseline(fetched.owner, fetched.spaces);
    const now = new Date();
    lastSyncedRef.current = now.getTime();
    setLastSyncedAt(now);
    setStatus("synced");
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
    const upserts: { space: Space; json: string }[] = [];
    for (const sp of current) {
      const known = savedRef.current.get(sp.id);
      // Empty workflows that were never saved are local placeholders: skip them.
      // Once saved, a workflow stays saved even if all its nodes are removed.
      if (known === undefined && sp.nodes.length === 0) continue;
      if (savedObjRef.current.get(sp.id) === sp) continue;
      const json = serializeSpace(sp);
      if (json === known) { savedObjRef.current.set(sp.id, sp); continue; }
      upserts.push({ space: sp, json });
    }
    return { upserts, deletes: [...deletedSpaceIds] };
  };

  const markSaved = (upserts: { space: Space; json: string }[], deletes: string[]) => {
    for (const { space, json } of upserts) {
      savedRef.current.set(space.id, json);
      savedObjRef.current.set(space.id, space);
    }
    for (const id of deletes) {
      savedRef.current.delete(id);
      savedObjRef.current.delete(id);
    }
    if (deletes.length) useWorkflowStore.getState().ackDeletedSpaces(deletes);
  };

  // ── Core save (no rate-limit checks) ────────────────────────────────────────
  // `keepalive` lets the request outlive the page during an unload/pagehide
  // flush (capped at ~64KB of body by the browser — usually fine now that only
  // changed workflows are sent; a normal fetch is used for the debounced path).
  const save = useCallback(async ({ keepalive = false }: { keepalive?: boolean } = {}) => {
    dirtyRef.current = false;
    immediateRef.current = false;

    let owner: string;
    let supabase: ReturnType<typeof createClient> | null = null;
    if (GUEST) {
      owner = GUEST_OWNER;
    } else {
      supabase = createClient();
      const { data: { session } } = await supabase.auth.getSession();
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
      if (GUEST) {
        const res = await fetch("/api/guest-spaces", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          keepalive,
          body: JSON.stringify({
            spaces: upserts.map(({ space }) => ({ ...space, nodes: stripNodes(space.nodes) })),
            deletedIds: deletes,
          }),
        });
        if (!res.ok) throw new Error(String(res.status));
      } else {
        if (upserts.length > 0) {
          const rows = upserts.map(({ space }) => ({ id: space.id, user_id: owner, ...spacePayload(space) }));
          const { error } = await supabase!.from("spaces").upsert(rows, { onConflict: "id" });
          if (error) throw error;
        }
        if (deletes.length > 0) {
          const { error } = await supabase!
            .from("spaces")
            .delete()
            .eq("user_id", owner)
            .in("id", deletes);
          if (error) throw error;
        }
      }

      markSaved(upserts, deletes);
      const now = new Date();
      lastSyncedRef.current = now.getTime();
      setLastSyncedAt(now);
      setStatus("synced");
    } catch {
      dirtyRef.current = true;
      setStatus("error");
    }
  }, [load]);

  // ── Pull changes made elsewhere (other tabs, devices, MCP) ───────────────────
  // Runs when the tab regains focus. Pending local edits are saved first, then
  // the server's workflows are compared with what this tab last saved/loaded:
  // anything that changed, appeared or disappeared on the server is applied —
  // except workflows with unsaved local edits, which are never overwritten.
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
        if (dirtyRef.current) return; // save failed: don't pull over unsaved work
      }

      const fetched = await fetchServerSpaces();
      if (!fetched) return;
      if (loadedForRef.current !== fetched.owner) {
        // Never loaded, or a different user is signed in now: do a full load.
        await load();
        return;
      }

      const localDirty = new Set(collectChanges().upserts.map((u) => u.space.id));
      const pendingDel = new Set(useWorkflowStore.getState().deletedSpaceIds);
      const serverIds  = new Set(fetched.spaces.map((sp) => sp.id));

      const upserts: { space: Space; json: string }[] = [];
      for (const sp of fetched.spaces) {
        if (localDirty.has(sp.id) || pendingDel.has(sp.id)) continue;
        const json = serializeSpace(sp);
        if (json !== savedRef.current.get(sp.id)) upserts.push({ space: sp, json });
      }
      const removedIds = [...savedRef.current.keys()].filter(
        (id) => !serverIds.has(id) && !localDirty.has(id),
      );
      if (upserts.length === 0 && removedIds.length === 0) return;

      useWorkflowStore.getState().applyRemoteSpaces({
        upserts: upserts.map((u) => u.space),
        removedIds,
      });
      // What the server holds is now what this tab holds for these workflows.
      for (const { space, json } of upserts) {
        savedRef.current.set(space.id, json);
        savedObjRef.current.set(space.id, space);
      }
      for (const id of removedIds) {
        savedRef.current.delete(id);
        savedObjRef.current.delete(id);
      }
    } finally {
      refreshingRef.current = false;
    }
  }, [load, save]);

  useEffect(() => {
    if (!hydrated) return;
    const onFocus = () => { void refresh(); };
    const onVisible = () => { if (document.visibilityState === "visible") void refresh(); };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [hydrated, refresh]);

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

  return { status, lastSyncedAt, syncNow };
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
