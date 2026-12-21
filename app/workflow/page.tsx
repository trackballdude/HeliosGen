"use client";
import WorkflowDashboard from "@/components/WorkflowDashboard";
import WorkflowConflictDialog from "@/components/WorkflowConflictDialog";
import { useSpaceSync } from "@/lib/useSpaceSync";

export default function WorkflowPage() {
  const { conflicts, resolveConflict } = useSpaceSync();
  return (
    <>
      <WorkflowDashboard />
      <WorkflowConflictDialog conflicts={conflicts} onResolve={resolveConflict} />
    </>
  );
}
