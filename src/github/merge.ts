// Which merge action the "Merge PR" command runs, and running it.

import { canMerge } from "./status-utils";
import { PRStatus, type MergeBlocker, type PullRequest } from "./types";
import type { GithubClient } from "./client";

export const MergeMode = {
  // Requirements all pass: add to the merge queue now.
  Enqueue: "enqueue",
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
  if (canMerge(pr, blockers)) return MergeMode.Enqueue;
  if (pr.autoMerge) return null;
  return MergeMode.WhenReady;
}

export function mergeModeLabel(mode: MergeMode): string {
  return mode === MergeMode.Enqueue ? "add to merge queue" : "merge when ready";
}

export function mergeResultMessage(mode: MergeMode): string {
  return mode === MergeMode.Enqueue
    ? "Added to merge queue"
    : "Auto-merge enabled — merges when ready";
}

export async function runMerge(
  client: Pick<GithubClient, "enqueuePr" | "enableAutoMerge">,
  pr: PullRequest,
  mode: MergeMode,
): Promise<void> {
  if (mode === MergeMode.Enqueue) {
    await client.enqueuePr(pr.nodeId);
  } else {
    await client.enableAutoMerge(pr.nodeId, pr.defaultMergeMethod);
  }
}
