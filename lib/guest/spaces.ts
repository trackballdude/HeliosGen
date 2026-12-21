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

export function getSpaces(): GuestSpace[] {
  const rows = db().prepare("SELECT data FROM spaces ORDER BY updated_at ASC").all() as {
    data: string;
  }[];
  return rows
    .map((r) => {
      try {
        return JSON.parse(r.data) as GuestSpace;
      } catch {
        return null;
      }
    })
    .filter((s): s is GuestSpace => s !== null);
}

/**
 * Upsert the given spaces and delete the given ids. Spaces not mentioned are
 * left untouched: each save only carries the workflows that changed, so one
 * client can never overwrite or delete workflows it didn't edit.
 */
export function saveSpaces(spaces: GuestSpace[], deletedIds: string[] = []): void {
  const d = db();
  d.exec("BEGIN");
  try {
    const upsert = d.prepare(`
      INSERT INTO spaces (id, name, data, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET name = excluded.name, data = excluded.data, updated_at = excluded.updated_at
    `);
    for (const s of spaces) {
      upsert.run(s.id, s.name ?? "Untitled", JSON.stringify(s), Number(s.updatedAt ?? s.createdAt ?? Date.now()));
    }
    const del = d.prepare("DELETE FROM spaces WHERE id = ?");
    for (const id of deletedIds) del.run(id);
    d.exec("COMMIT");
  } catch (err) {
    d.exec("ROLLBACK");
    throw err;
  }
}
