"use client";
import React from "react";
import type { ConflictChoice, SyncConflict } from "@/lib/useSpaceSync";
import type { MergeConflict } from "@/lib/workflowMerge";

/**
 * Shown when a workflow was changed (or deleted) elsewhere in a way that can't be
 * merged automatically with this tab's edits. Clean merges never reach this
 * dialog. One conflict is shown at a time; that workflow isn't saved until the
 * user chooses. Nodes with a task running in this tab are kept whatever they pick.
 */
export default function WorkflowConflictDialog({
  conflicts,
  onResolve,
}: {
  conflicts: SyncConflict[];
  onResolve: (spaceId: string, choice: ConflictChoice) => void;
}) {
  const c = conflicts[0];
  if (!c) return null;

  const reasonText = (r: MergeConflict["reason"]) =>
    r === "both-changed" ? "changed here and elsewhere"
    : r === "deleted-here-changed-there" ? "deleted here, changed elsewhere"
    : "changed here, deleted elsewhere";

  const button = (label: string, choice: ConflictChoice, primary = false) => (
    <button
      key={choice}
      id={`workflow-conflict-${choice}`}
      onClick={() => onResolve(c.spaceId, choice)}
      style={{
        padding: "8px 14px", borderRadius: "8px", cursor: "pointer",
        fontSize: "12px", fontWeight: 500, whiteSpace: "nowrap",
        border: primary ? "none" : "1px solid rgba(255,255,255,0.12)",
        background: primary ? "rgba(255,255,255,0.14)" : "transparent",
        color: primary ? "rgba(255,255,255,0.92)" : "rgba(255,255,255,0.7)",
      }}
    >
      {label}
    </button>
  );

  return (
    <>
      <div style={{ position: "fixed", inset: 0, zIndex: 10001, background: "rgba(0,0,0,0.6)", backdropFilter: "blur(3px)" }} />
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="workflow-conflict-title"
        style={{
          position: "fixed", left: "50%", top: "50%", transform: "translate(-50%, -50%)", zIndex: 10002,
          width: "min(92vw, 460px)", padding: "22px", borderRadius: "16px",
          background: "rgba(10, 11, 14, 0.98)", border: "1px solid rgba(255,255,255,0.08)",
          boxShadow: "0 32px 80px rgba(0,0,0,0.8)", display: "flex", flexDirection: "column", gap: "14px",
        }}
      >
        <h2 id="workflow-conflict-title" style={{ margin: 0, fontSize: "15px", fontWeight: 600, color: "rgba(255,255,255,0.92)" }}>
          {c.kind === "merge" ? `“${c.name}” was changed elsewhere`
            : c.kind === "unsynced" ? `“${c.name}” has unsaved changes from earlier`
            : `“${c.name}” was deleted elsewhere`}
        </h2>

        {c.kind === "merge" ? (
          <>
            <p style={{ margin: 0, fontSize: "12px", lineHeight: 1.55, color: "rgba(255,255,255,0.5)" }}>
              Another tab, device or Claude changed this workflow while you were editing it. Changes that
              didn&apos;t overlap were combined; these ones did:
            </p>
            <ul style={{ margin: 0, padding: "10px 12px", listStyle: "none", borderRadius: "10px",
                         background: "rgba(255,255,255,0.03)", border: "1px solid rgba(255,255,255,0.06)",
                         display: "flex", flexDirection: "column", gap: "6px", maxHeight: "160px", overflowY: "auto" }}>
              {c.conflicts.map((x) => (
                <li key={`${x.kind}-${x.id}`} style={{ fontSize: "12px", color: "rgba(255,255,255,0.75)" }}>
                  {x.label}
                  <span style={{ color: "rgba(255,255,255,0.35)" }}> — {reasonText(x.reason)}</span>
                </li>
              ))}
            </ul>
          </>
        ) : c.kind === "unsynced" ? (
          <p style={{ margin: 0, fontSize: "12px", lineHeight: 1.55, color: "rgba(255,255,255,0.5)" }}>
            This browser has changes to this workflow that weren&apos;t saved last time, but it has been
            changed elsewhere since then (another tab, device or Claude). You&apos;re seeing your version.
          </p>
        ) : (
          <p style={{ margin: 0, fontSize: "12px", lineHeight: 1.55, color: "rgba(255,255,255,0.5)" }}>
            This workflow was deleted in another tab, on another device or by Claude, but this tab has
            unsaved changes to it or a generation still running in it. Keep it to save it again.
          </p>
        )}

        {c.kind !== "deleted" && (
          <p style={{ margin: 0, fontSize: "11px", color: "rgba(255,255,255,0.3)" }}>
            Generations running in this tab are kept whichever you choose.
          </p>
        )}

        <div style={{ display: "flex", gap: "8px", justifyContent: "flex-end", flexWrap: "wrap" }}>
          {c.kind !== "deleted"
            ? [button("Use theirs", "theirs"), button("Save mine as a copy", "copy"), button("Keep mine", "mine", true)]
            : [button("Delete it", "theirs"), button("Keep it", "mine", true)]}
        </div>

        {conflicts.length > 1 && (
          <p style={{ margin: 0, fontSize: "10px", color: "rgba(255,255,255,0.3)", textAlign: "right" }}>
            {conflicts.length - 1} more workflow{conflicts.length > 2 ? "s" : ""} to review
          </p>
        )}
      </div>
    </>
  );
}
