import { db } from "./sqlite";

/**
 * Guest-mode persistence for workflow "spaces" (node canvases). SQLite-backed
 * (see ./sqlite); the hosted app uses the Supabase `spaces` table instead.
 */
export interface GuestSpace {
  id: string;
  name: string;
  nodes: unknown[];
  edges: unknown[];
  nodeCounters: Record<string, number>;
  createdAt: number;
  updatedAt?: number;
  viewport?: { x: number; y: number; zoom: number };
  isPublic?: boolean;
}

/** A stored workflow plus its version (bumped on every save). */
export type VersionedGuestSpace = GuestSpace & { version: number };

export function getSpaces(): VersionedGuestSpace[] {
  const rows = db().prepare("SELECT data, version FROM spaces ORDER BY updated_at ASC").all() as {
    data: string;
    version: number;
  }[];
  return rows
    .map((r) => {
      try {
        return { ...(JSON.parse(r.data) as GuestSpace), version: Number(r.version) };
      } catch {
        return null;
      }
    })
    .filter((s): s is VersionedGuestSpace => s !== null);
}

export type SaveResult =
  | { id: string; status: "saved"; version: number }
  | { id: string; status: "conflict"; version: number; space: GuestSpace }
  | { id: string; status: "missing" };

/**
 * Save one workflow if it hasn't changed since `baseVersion` (0 = new). Same
 * contract as the Supabase `save_space` function: a stale save is refused and
 * the current copy returned, so the client can merge and retry.
 */
export function saveSpace(space: GuestSpace, baseVersion: number): SaveResult {
  const d = db();
  d.exec("BEGIN IMMEDIATE");
  try {
    const row = d.prepare("SELECT data, version FROM spaces WHERE id = ?").get(space.id) as
      | { data: string; version: number }
      | undefined;
    let result: SaveResult;
    const updatedAt = Number(space.updatedAt ?? space.createdAt ?? Date.now());
    if (!row) {
      if (baseVersion !== 0) {
        result = { id: space.id, status: "missing" };
      } else {
        d.prepare("INSERT INTO spaces (id, name, data, updated_at, version) VALUES (?, ?, ?, ?, 1)")
          .run(space.id, space.name ?? "Untitled", JSON.stringify(space), updatedAt);
        result = { id: space.id, status: "saved", version: 1 };
      }
    } else if (Number(row.version) !== baseVersion) {
      result = { id: space.id, status: "conflict", version: Number(row.version), space: JSON.parse(row.data) as GuestSpace };
    } else {
      const version = Number(row.version) + 1;
      d.prepare("UPDATE spaces SET name = ?, data = ?, updated_at = ?, version = ? WHERE id = ?")
        .run(space.name ?? "Untitled", JSON.stringify(space), updatedAt, version, space.id);
      result = { id: space.id, status: "saved", version };
    }
    d.exec("COMMIT");
    return result;
  } catch (err) {
    d.exec("ROLLBACK");
    throw err;
  }
}

export function deleteSpaces(ids: string[]): void {
  const del = db().prepare("DELETE FROM spaces WHERE id = ?");
  for (const id of ids) del.run(id);
}
