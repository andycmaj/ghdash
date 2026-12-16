import { describe, expect, test } from "bun:test";
import {
  BUDGET_RESERVE,
  DEFAULT_POLL_MS,
  DEFAULT_QUEUED_POLL_MS,
  MAX_IDLE_POLL_MS,
  PollPacer,
  budgetPacedInterval,
  idlePollInterval,
  pollCost,
  pollIntervalFor,
  rateBudgetFrom,
  type RateBudget,
} from "./poll-interval";
import type { MergeQueueEntry } from "./types";

function queued(state: string): { mergeQueue: MergeQueueEntry } {
  return { mergeQueue: { state, position: 2 } };
}

describe("pollIntervalFor", () => {
  test("uses the normal rate before the first fetch", () => {
    expect(pollIntervalFor(null, {})).toBe(DEFAULT_POLL_MS);
  });

  test("uses the normal rate for a PR outside the merge queue", () => {
    expect(pollIntervalFor({ mergeQueue: null }, {})).toBe(DEFAULT_POLL_MS);
  });

  test("slows down while the PR waits in the merge queue", () => {
    for (const state of ["QUEUED", "AWAITING_CHECKS", "MERGEABLE", "LOCKED"]) {
      expect(pollIntervalFor(queued(state), {})).toBe(DEFAULT_QUEUED_POLL_MS);
    }
    expect(DEFAULT_QUEUED_POLL_MS).toBeGreaterThan(DEFAULT_POLL_MS);
  });

  test("keeps the normal rate when the queue entry needs attention", () => {
    expect(pollIntervalFor(queued("UNMERGEABLE"), {})).toBe(DEFAULT_POLL_MS);
  });

  test("returns to the normal rate once the PR leaves the queue", () => {
    const opts = { pollMs: 10_000, queuedPollMs: 90_000 };
    expect(pollIntervalFor(queued("QUEUED"), opts)).toBe(90_000);
    expect(pollIntervalFor({ mergeQueue: null }, opts)).toBe(10_000);
  });

  test("honours configured intervals", () => {
    expect(pollIntervalFor({ mergeQueue: null }, { pollMs: 5000 })).toBe(5000);
    expect(pollIntervalFor(queued("QUEUED"), { queuedPollMs: 120_000 })).toBe(
      120_000,
    );
  });

  test("never polls a queued PR faster than the normal rate", () => {
    expect(
      pollIntervalFor(queued("QUEUED"), {
        pollMs: 300_000,
        queuedPollMs: 60_000,
      }),
    ).toBe(300_000);
  });
});

const HOUR = 3_600_000;

function budget(remaining: number, resetInMs = HOUR, now = 0): RateBudget {
  return { limit: 5000, remaining, resetAt: now + resetInMs };
}

describe("rateBudgetFrom", () => {
  test("reads GitHub's GraphQL rate limit headers", () => {
    expect(
      rateBudgetFrom({
        "x-ratelimit-resource": "graphql",
        "x-ratelimit-limit": "5000",
        "x-ratelimit-remaining": "4321",
        "x-ratelimit-reset": "1797446193",
      }),
    ).toEqual({ limit: 5000, remaining: 4321, resetAt: 1797446193000 });
  });

  test("ignores other budgets and missing headers", () => {
    expect(
      rateBudgetFrom({
        "x-ratelimit-resource": "core",
        "x-ratelimit-limit": "5000",
        "x-ratelimit-remaining": "4321",
        "x-ratelimit-reset": "1797446193",
      }),
    ).toBeNull();
    expect(rateBudgetFrom({ "x-ratelimit-resource": "graphql" })).toBeNull();
    expect(rateBudgetFrom({})).toBeNull();
  });
});

describe("budgetPacedInterval", () => {
  test("keeps the base rate while the budget easily lasts the hour", () => {
    // 3750 points above the reserve at 12 a poll is 312 polls: one every 11.5s.
    expect(budgetPacedInterval(15_000, budget(5000), 12, 0)).toBe(15_000);
  });

  test("spreads what is left above the reserve until the reset", () => {
    // 1250 left above the reserve, 12 a poll: about 104 polls in an hour.
    const ms = budgetPacedInterval(15_000, budget(2500), 12, 0);
    expect(ms).toBe(Math.ceil(HOUR / (1250 / 12)));
    expect(ms).toBeGreaterThan(30_000);
  });

  test("waits for the reset once only the reserve is left", () => {
    const reserve = 5000 * BUDGET_RESERVE;
    expect(budgetPacedInterval(15_000, budget(reserve), 12, 0)).toBe(HOUR);
    expect(budgetPacedInterval(15_000, budget(0, 20 * 60_000), 12, 0)).toBe(
      20 * 60_000,
    );
  });

  test("never polls faster than the base rate", () => {
    expect(budgetPacedInterval(15_000, budget(0, 1000), 12, 0)).toBe(15_000);
  });

  test("uses the base rate with no budget known yet", () => {
    expect(budgetPacedInterval(15_000, null, 12, 0)).toBe(15_000);
  });

  test("three ghdash windows drain the budget no further than the reserve", () => {
    // The RIKER-0453 orphans: three processes, about 12 points a poll each.
    let remaining = 5000;
    let now = 0;
    const next = [0, 0, 0];
    const resetAt = HOUR;
    let lastRemaining = remaining;
    let cost = 12;
    while (now < resetAt) {
      for (let i = 0; i < next.length; i++) {
        if ((next[i] ?? 0) > now) continue;
        remaining -= 12;
        const b = { limit: 5000, remaining, resetAt };
        // Each sees the drop since its own last poll; use the worst case.
        cost = Math.max(12, lastRemaining - remaining);
        lastRemaining = remaining;
        next[i] = now + budgetPacedInterval(15_000, b, cost, now);
      }
      now += 1000;
    }
    expect(remaining).toBeGreaterThanOrEqual(5000 * BUDGET_RESERVE - 3 * 12);
  });
});

describe("pollCost", () => {
  test("is how far the budget fell since the last poll", () => {
    expect(pollCost(budget(4000), budget(3988), 1)).toBe(12);
  });

  test("keeps the last cost across a reset or without data", () => {
    expect(pollCost(budget(100), budget(4990, 2 * HOUR), 12)).toBe(12);
    expect(pollCost(null, budget(4000), 7)).toBe(7);
  });

  test("is at least one point", () => {
    expect(pollCost(budget(4000), budget(4000), 12)).toBe(1);
  });
});

describe("idlePollInterval", () => {
  test("slows down only after several unchanged polls", () => {
    const waits = [0, 1, 2, 3, 4, 5, 6, 7, 20].map((n) =>
      idlePollInterval(15_000, n),
    );
    expect(waits).toEqual([
      15_000, 15_000, 15_000, 15_000, 30_000, 60_000, 120_000, 120_000, 120_000,
    ]);
  });

  test("never drops below a base slower than the cap", () => {
    expect(idlePollInterval(300_000, 10)).toBe(300_000);
    expect(MAX_IDLE_POLL_MS).toBeLessThan(300_000);
  });
});

describe("PollPacer", () => {
  const dash = (title: string) => ({ pr: { title } });

  test("backs off while nothing changes, and resets on a change", () => {
    const pacer = new PollPacer({});
    for (let i = 0; i < 6; i++) pacer.recordFetch(dash("a"), null);
    expect(pacer.nextInterval(null)).toBe(60_000);
    pacer.recordFetch(dash("b"), null);
    expect(pacer.nextInterval(null)).toBe(DEFAULT_POLL_MS);
  });

  test("a manual refresh restores the full rate", () => {
    const pacer = new PollPacer({});
    for (let i = 0; i < 8; i++) pacer.recordFetch(dash("a"), null);
    expect(pacer.nextInterval(null)).toBe(MAX_IDLE_POLL_MS);
    pacer.wake();
    expect(pacer.nextInterval(null)).toBe(DEFAULT_POLL_MS);
  });

  test("paces by the budget the headers reported", () => {
    const pacer = new PollPacer({});
    pacer.recordFetch(dash("a"), budget(2512));
    pacer.recordFetch(dash("b"), budget(2500));
    expect(pacer.nextInterval(null, 0)).toBe(
      budgetPacedInterval(DEFAULT_POLL_MS, budget(2500), 12, 0),
    );
    pacer.recordFetch(dash("c"), budget(1000));
    expect(pacer.nextInterval(null, 0)).toBe(HOUR);
  });
});
