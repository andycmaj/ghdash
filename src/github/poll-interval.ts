// How long the poll loop waits between dashboard fetches, by PR state.

import type { PullRequest } from "./types";

export const DEFAULT_POLL_MS = 15_000;
// A queued PR's state moves on the scale of CI runs, and each fetch also pulls
// the whole queue and its merge-group checks, so a fast poll mostly burns quota.
export const DEFAULT_QUEUED_POLL_MS = 60_000;

export interface PollIntervals {
  pollMs?: number;
  queuedPollMs?: number;
}

export function pollIntervalFor(
  pr: Pick<PullRequest, "mergeQueue"> | null,
  intervals: PollIntervals,
): number {
  const normal = intervals.pollMs ?? DEFAULT_POLL_MS;
  const entry = pr?.mergeQueue;
  // UNMERGEABLE means GitHub is about to drop the PR from the queue: the owner
  // needs to see that promptly, so keep the normal rate.
  if (!entry || entry.state === "UNMERGEABLE") return normal;
  // A slow interval configured below the normal one shouldn't speed polling up.
  return Math.max(normal, intervals.queuedPollMs ?? DEFAULT_QUEUED_POLL_MS);
}

// The GraphQL budget is shared by everything the owner runs (gh, agents, other
// ghdash windows). Pacing leaves this share of it untouched each hour.
export const BUDGET_RESERVE = 0.25;

export interface RateBudget {
  limit: number;
  remaining: number;
  // Epoch ms when the budget refills.
  resetAt: number;
}

export function rateBudgetFrom(
  headers: Record<string, string | number | undefined>,
): RateBudget | null {
  if (headers["x-ratelimit-resource"] !== "graphql") return null;
  const limit = Number(headers["x-ratelimit-limit"]);
  const remaining = Number(headers["x-ratelimit-remaining"]);
  const reset = Number(headers["x-ratelimit-reset"]);
  if (![limit, remaining, reset].every(Number.isFinite) || limit <= 0) {
    return null;
  }
  return { limit, remaining, resetAt: reset * 1000 };
}

// The longest wait that still lets polling spend what is left above the
// reserve evenly until the reset, never polling faster than `base`. With no
// budget left above the reserve, wait for the reset.
export function budgetPacedInterval(
  base: number,
  budget: RateBudget | null,
  costPerPoll: number,
  now: number,
): number {
  if (!budget) return base;
  const untilReset = Math.max(0, budget.resetAt - now);
  const spendable = budget.remaining - budget.limit * BUDGET_RESERVE;
  if (spendable <= 0) return Math.max(base, untilReset);
  const polls = spendable / Math.max(1, costPerPoll);
  return Math.max(base, Math.ceil(untilReset / polls));
}

// What one poll cost, read from how far the budget fell since the previous
// one. The drop also counts what other clients spent meanwhile, which makes
// pacing more careful exactly when the budget is busy.
export function pollCost(
  previous: RateBudget | null,
  current: RateBudget | null,
  lastCost: number,
): number {
  if (!previous || !current) return lastCost;
  // A new window refilled the budget, so the drop says nothing.
  if (current.resetAt !== previous.resetAt) return lastCost;
  return Math.max(1, previous.remaining - current.remaining);
}

// Polls in a row that found the dashboard unchanged before polling slows.
export const IDLE_POLLS_BEFORE_BACKOFF = 4;
export const MAX_IDLE_POLL_MS = 120_000;

// A PR nobody is touching (waiting on review, say) is polled less often: the
// wait doubles per unchanged poll after the first few, up to
// MAX_IDLE_POLL_MS. Any change or a manual refresh resets it.
export function idlePollInterval(base: number, unchangedPolls: number): number {
  const doublings = unchangedPolls - IDLE_POLLS_BEFORE_BACKOFF + 1;
  if (doublings <= 0) return base;
  return Math.max(base, Math.min(base * 2 ** doublings, MAX_IDLE_POLL_MS));
}

// Picks each wait of the poll loop from the PR state, how long the dashboard
// has stayed the same, and the GraphQL budget left.
export class PollPacer {
  private unchangedPolls = 0;
  private lastFingerprint: string | null = null;
  private lastBudget: RateBudget | null = null;
  private costPerPoll = 1;

  constructor(private readonly intervals: PollIntervals) {}

  recordFetch(dashboard: unknown, budget: RateBudget | null): void {
    const fingerprint = JSON.stringify(dashboard);
    this.unchangedPolls =
      fingerprint === this.lastFingerprint ? this.unchangedPolls + 1 : 0;
    this.lastFingerprint = fingerprint;
    this.costPerPoll = pollCost(this.lastBudget, budget, this.costPerPoll);
    this.lastBudget = budget;
  }

  // The owner asked for fresh data, so they are watching: poll at full rate.
  wake(): void {
    this.unchangedPolls = 0;
  }

  nextInterval(
    pr: Pick<PullRequest, "mergeQueue"> | null,
    now: number = Date.now(),
  ): number {
    const base = pollIntervalFor(pr, this.intervals);
    return budgetPacedInterval(
      idlePollInterval(base, this.unchangedPolls),
      this.lastBudget,
      this.costPerPoll,
      now,
    );
  }
}
