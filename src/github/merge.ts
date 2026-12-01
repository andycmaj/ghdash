// Which merge action the "Merge PR" command runs, and running it.

import { canMerge } from "./status-utils";
import { PRStatus, type MergeBlocker, type PullRequest } from "./types";
import type { GithubClient } from "./client";

export const MergeMode = {
  // Requirements all pass and the base branch has a merge queue: enqueue now.
  Enqueue: "enqueue",
  // Requirements all pass, no merge queue on the base branch: merge now.
  Merge: "merge",
  // Requirements still pending: GitHub's "Merge when ready" (auto-merge), so
  // the PR lands once checks/reviews finish instead of the merge being refused.
  WhenReady: "when-ready",
} as const;
export type MergeMode = (typeof MergeMode)[keyof typeof MergeMode];

// null when there is nothing to do: no open PR, already queued, or auto-merge
// already on. Drafts can't take auto-merge, so they get null too.
export function mergeMode(
  pr: PullRequest | null,
  blockers: MergeBlocker[],
): MergeMode | null {
  if (!pr || pr.status !== PRStatus.Open || pr.mergeQueue) return null;
  if (canMerge(pr, blockers)) {
    return pr.mergeQueueEnabled ? MergeMode.Enqueue : MergeMode.Merge;
  }
  if (pr.autoMerge) return null;
  return MergeMode.WhenReady;
}

const LABELS: Record<MergeMode, string> = {
  [MergeMode.Enqueue]: "add to merge queue",
  [MergeMode.Merge]: "merge now",
  [MergeMode.WhenReady]: "merge when ready",
};

const PROGRESS: Record<MergeMode, string> = {
  [MergeMode.Enqueue]: "Adding to merge queue…",
  [MergeMode.Merge]: "Merging…",
  [MergeMode.WhenReady]: "Enabling auto-merge…",
};

const RESULTS: Record<MergeMode, string> = {
  [MergeMode.Enqueue]: "Added to merge queue",
  [MergeMode.Merge]: "Merged",
  [MergeMode.WhenReady]: "Auto-merge enabled — merges when ready",
};

export function mergeModeLabel(mode: MergeMode): string {
  return LABELS[mode];
}

export function mergeProgressMessage(mode: MergeMode): string {
  return PROGRESS[mode];
}

export function mergeResultMessage(mode: MergeMode): string {
  return RESULTS[mode];
}

export async function runMerge(
  client: Pick<GithubClient, "enqueuePr" | "mergePr" | "enableAutoMerge">,
  pr: PullRequest,
  mode: MergeMode,
): Promise<void> {
  switch (mode) {
    case MergeMode.Enqueue:
      return client.enqueuePr(pr.nodeId);
    case MergeMode.Merge:
      return client.mergePr(pr.nodeId, pr.defaultMergeMethod);
    case MergeMode.WhenReady:
      return client.enableAutoMerge(pr.nodeId, pr.defaultMergeMethod);
  }
}
