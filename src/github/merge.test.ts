import { describe, expect, test } from "bun:test";
import { MergeMode, mergeMode, runMerge } from "./merge";
import {
  MergeBlockerKind,
  PRStatus,
  type MergeBlocker,
  type MergeMethod,
  type PullRequest,
} from "./types";

function makePR(overrides: Partial<PullRequest> = {}): PullRequest {
  return {
    number: 7,
    nodeId: "PR_7",
    title: "t",
    body: "",
    labels: [],
    url: "u",
    status: PRStatus.Open,
    isDraft: false,
    headRef: "feature",
    baseRef: "main",
    author: { login: "me", isBot: false },
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    reviewDecision: null,
    reviewRequests: [],
    mergeQueue: null,
    autoMerge: null,
    defaultMergeMethod: "SQUASH",
    createdAt: "",
    updatedAt: "",
    ...overrides,
  };
}

const blocker = (satisfied: boolean): MergeBlocker => ({
  kind: MergeBlockerKind.FailingCheck,
  description: satisfied ? "All checks passing" : "2 checks still running",
  satisfied,
});

function fakeClient() {
  const calls: string[] = [];
  return {
    calls,
    client: {
      enqueuePr: async (id: string) => {
        calls.push(`enqueue:${id}`);
      },
      enableAutoMerge: async (id: string, method: MergeMethod | null) => {
        calls.push(`auto:${id}:${method}`);
      },
    },
  };
}

describe("mergeMode", () => {
  test("mergeable PR merges now (enqueue)", () => {
    expect(mergeMode(makePR(), [blocker(true)])).toBe(MergeMode.Enqueue);
  });
  test("pending requirements switch to merge when ready", () => {
    expect(mergeMode(makePR(), [blocker(true), blocker(false)])).toBe(
      MergeMode.WhenReady,
    );
  });
  test("nothing to do once auto-merge is already on", () => {
    expect(
      mergeMode(makePR({ autoMerge: { enabledBy: "me" } }), [blocker(false)]),
    ).toBeNull();
  });
  test("nothing to do when queued, draft, or no PR", () => {
    const queued = makePR({ mergeQueue: { state: "QUEUED", position: 1 } });
    expect(mergeMode(queued, [blocker(false)])).toBeNull();
    const draft = makePR({ status: PRStatus.Draft, isDraft: true });
    expect(mergeMode(draft, [blocker(false)])).toBeNull();
    expect(mergeMode(null, [])).toBeNull();
  });
});

describe("runMerge", () => {
  test("enqueue path adds to the merge queue only", async () => {
    const { calls, client } = fakeClient();
    await runMerge(client, makePR(), MergeMode.Enqueue);
    expect(calls).toEqual(["enqueue:PR_7"]);
  });
  test("when-ready path enables auto-merge with the repo's method", async () => {
    const { calls, client } = fakeClient();
    await runMerge(client, makePR(), MergeMode.WhenReady);
    expect(calls).toEqual(["auto:PR_7:SQUASH"]);
  });
});
