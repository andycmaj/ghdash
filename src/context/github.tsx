import {
  createContext,
  useContext,
  onMount,
  onCleanup,
  createSignal,
  type Accessor,
  type ParentProps,
  batch,
} from "solid-js";
import { createStore, produce } from "solid-js/store";
import {
  run,
  sleep,
  call,
  race,
  createSignal as createEffectionSignal,
  type Task,
  type Operation,
  type Signal,
} from "effection";
import { GithubClient } from "../github/client";
import { getRepoContext } from "../github/repo-context";
import { fixtureJobLog, loadFixture } from "../github/fixtures";
import { actionsJobId } from "../github/status-utils";
import { PollPacer } from "../github/poll-interval";
import { runMerge, type MergeMode } from "../github/merge";
import type { PRSpec } from "../github/pr-spec";
import {
  FeedItemKind,
  MergeBlockerKind,
  PRStatus,
  SectionKey,
  type CheckRun,
  type CheckStatus,
  type FeedItem,
  type Label,
  type MergeBlocker,
  type MergeQueueItem,
  type PRDashboard,
  type PrListItem,
  type PullRequest,
  type RepoContext,
  type ReviewThread,
} from "../github/types";
import type { ConnectionStatus } from "../theme/theme";

const ERROR_BACKOFF_MS = 5000;

interface GithubState {
  connectionStatus: ConnectionStatus;
  repo: RepoContext | null;
  pr: PullRequest | null;
  feed: FeedItem[];
  reviewThreads: ReviewThread[];
  checks: CheckRun[];
  checksRollup: CheckStatus | null;
  mergeBlockers: MergeBlocker[];
  mergeQueueItems: MergeQueueItem[];
  mergeQueueChecks: CheckRun[];
  mergeQueueChecksRollup: CheckStatus | null;
  selectedSection: SectionKey;
  lastFetchedAt: string | null;
  // When GitHub will let us make requests again, while we're being throttled.
  throttledUntil: string | null;
  error: string | null;
}

interface GithubContextValue {
  state: GithubState;
  client: GithubClient;
  selectSection: (section: SectionKey) => void;
  refresh: () => void;
  merging: Accessor<boolean>;
  mergePr: (mode: MergeMode) => Promise<void>;
  // PR editing
  updatePrTitle: (title: string) => Promise<void>;
  updatePrBody: (body: string) => Promise<void>;
  getRepoLabels: () => Promise<Label[]>;
  setPrLabels: (labels: Label[]) => Promise<void>;
  togglingDraft: Accessor<boolean>;
  togglePrDraft: () => Promise<boolean | undefined>;
  replyToThread: (item: FeedItem, body: string) => Promise<void>;
  addPrComment: (body: string) => Promise<void>;
  // Flip a review thread's resolved state. Resolves to the new state.
  toggleThreadResolved: (item: FeedItem) => Promise<boolean>;
  // Raw text log of an Actions job, by its details URL.
  getJobLog: (check: CheckRun) => Promise<string>;
  // PR switching
  listMyOpenPrs: () => Promise<PrListItem[]>;
  openPr: (item: PrListItem) => void;
  // The review the dashboard was opened on, until another PR is opened.
  openingReview: () => number | undefined;
}

// What the poll loop is currently fetching. Held in a mutable ref so `openPr`
// can re-point the dashboard at runtime and the next tick picks it up.
type FetchTarget =
  | { kind: "branch"; owner: string; repo: string; branch: string }
  | { kind: "number"; owner: string; repo: string; number: number };

const GithubContext = createContext<GithubContextValue>();

export interface GithubProviderProps {
  pollMs?: number;
  queuedPollMs?: number;
  tokenOverride?: string;
  prSpec?: PRSpec;
  reviewId?: number;
}

export function GithubProvider(props: ParentProps<GithubProviderProps>) {
  const [state, setState] = createStore<GithubState>({
    connectionStatus: "connecting",
    repo: null,
    pr: null,
    feed: [],
    reviewThreads: [],
    checks: [],
    checksRollup: null,
    mergeBlockers: [],
    mergeQueueItems: [],
    mergeQueueChecks: [],
    mergeQueueChecksRollup: null,
    selectedSection: SectionKey.Feed,
    lastFetchedAt: null,
    throttledUntil: null,
    error: null,
  });

  const client = new GithubClient({
    tokenOverride: props.tokenOverride,
    onThrottleChange: (until) => {
      batch(() => {
        setState("throttledUntil", until?.toISOString() ?? null);
        if (until) {
          setState("connectionStatus", "throttled");
        } else if (state.connectionStatus === "throttled") {
          setState("connectionStatus", state.pr ? "connected" : "connecting");
        }
      });
    },
  });

  // Effection signal used to wake the poll loop early for a manual refresh.
  const refreshSignal: Signal<void, never> = createEffectionSignal();

  let mainTask: Task<void> | null = null;
  const pacer = new PollPacer({
    pollMs: props.pollMs,
    queuedPollMs: props.queuedPollMs,
  });

  // Mutable so openPr can switch which PR the poll loop fetches; the loop reads
  // it fresh each tick.
  let currentTarget: FetchTarget | null = null;

  function fetchForTarget(t: FetchTarget): () => Promise<PRDashboard> {
    if (t.kind === "number") {
      return () => client.getDashboardByNumber(t.owner, t.repo, t.number);
    }
    return () =>
      client.getDashboard({ owner: t.owner, repo: t.repo, branch: t.branch });
  }

  function applyDashboard(dashboard: PRDashboard) {
    setState(
      produce((s) => {
        s.connectionStatus = "connected";
        s.pr = dashboard.pr;
        s.feed = dashboard.feed;
        s.reviewThreads = dashboard.reviewThreads;
        s.checks = dashboard.checks;
        // `?? null` keeps JSON fixtures captured before rollups were kept loading.
        s.checksRollup = dashboard.checksRollup ?? null;
        s.mergeBlockers = dashboard.mergeBlockers;
        // `?? []` keeps JSON fixtures captured before the merge queue was added loading.
        s.mergeQueueItems = dashboard.mergeQueueItems ?? [];
        s.mergeQueueChecks = dashboard.mergeQueueChecks ?? [];
        s.mergeQueueChecksRollup = dashboard.mergeQueueChecksRollup ?? null;
        // The section disappears once the PR leaves the queue.
        if (
          s.selectedSection === SectionKey.MergeQueue &&
          !dashboard.pr.mergeQueue
        ) {
          s.selectedSection = SectionKey.Mergeability;
        }
        s.lastFetchedAt = new Date().toISOString();
        s.error = null;
        // Fill the real head branch once known (relevant when targeting a PR by number).
        if (s.repo) s.repo.branch = dashboard.pr.headRef;
      }),
    );
  }

  // Wait until the poll interval elapses OR a manual refresh is requested.
  function* waitNextTick(ms: number): Operation<void> {
    yield* race([sleep(ms), waitForRefresh()]);
  }

  function* waitForRefresh(): Operation<void> {
    const subscription = yield* refreshSignal;
    yield* subscription.next();
  }

  function* fixtureOperation(fixtureValue: string): Operation<void> {
    // Fixture mode: no network, no git. Load canned data once, then re-load on
    // each manual refresh so editing a `.json` fixture and pressing refresh
    // shows the change without a restart.
    while (true) {
      try {
        const fixture = yield* call(() => loadFixture(fixtureValue));
        setState("repo", fixture.repo);
        applyDashboard(fixture.dashboard);
      } catch (err) {
        batch(() => {
          setState("connectionStatus", "disconnected");
          setState("error", errorMessage(err));
        });
      }
      yield* waitForRefresh();
    }
  }

  function* mainOperation(): Operation<void> {
    const fixtureValue = process.env.GHDASH_FIXTURE;
    if (fixtureValue) {
      yield* fixtureOperation(fixtureValue);
      return;
    }

    // Resolve the initial fetch target at startup: either an explicit PR (by
    // number, optionally with owner/repo) or the current worktree branch.
    // openPr can later re-point currentTarget; the loop below reads it per tick.
    try {
      const spec = props.prSpec;
      if (spec?.number != null) {
        let owner = spec.owner;
        let repo = spec.repo;
        // A bare number needs the owner/repo from the current worktree.
        if (!owner || !repo) {
          const rc = yield* call(() => getRepoContext());
          owner = rc.owner;
          repo = rc.repo;
        }
        const number = spec.number;
        setState("repo", { owner, repo, branch: `#${number}` });
        currentTarget = { kind: "number", owner, repo, number };
      } else {
        const rc = yield* call(() => getRepoContext());
        setState("repo", rc);
        currentTarget = {
          kind: "branch",
          owner: rc.owner,
          repo: rc.repo,
          branch: rc.branch,
        };
      }
    } catch (err) {
      batch(() => {
        setState("connectionStatus", "disconnected");
        setState("error", errorMessage(err));
      });
      return;
    }

    while (true) {
      if (
        state.connectionStatus !== "connected" &&
        state.connectionStatus !== "throttled"
      ) {
        setState("connectionStatus", "connecting");
      }

      try {
        const dashboard = yield* call(fetchForTarget(currentTarget));
        applyDashboard(dashboard);
        pacer.recordFetch(dashboard, client.graphqlBudget);
      } catch (err) {
        // Polling again before the quota resets would only extend the limit, so
        // hold off until then. The last good data stays on screen meanwhile.
        const until = client.throttledUntil;
        if (until) {
          yield* waitNextTick(
            Math.max(until.getTime() - Date.now(), ERROR_BACKOFF_MS),
          );
          continue;
        }
        batch(() => {
          setState("connectionStatus", "disconnected");
          setState("error", errorMessage(err));
        });
        yield* sleep(ERROR_BACKOFF_MS);
        continue;
      }

      // Re-picked every tick, so the PR drops back to the normal rate as soon
      // as a fetch shows it left the queue or changed.
      yield* waitNextTick(pacer.nextInterval(state.pr));
    }
  }

  onMount(() => {
    mainTask = run(mainOperation);
  });

  onCleanup(() => {
    if (mainTask) {
      void mainTask.halt();
      mainTask = null;
    }
  });

  function selectSection(section: SectionKey) {
    setState("selectedSection", section);
  }

  function refresh() {
    pacer.wake();
    refreshSignal.send();
  }

  const [merging, setMerging] = createSignal(false);

  async function mergePr(mode: MergeMode) {
    const pr = state.pr;
    if (!pr || merging()) return;
    setMerging(true);
    try {
      await runMerge(client, pr, mode);
      refresh(); // pull the updated (queued / auto-merge) state
    } finally {
      setMerging(false);
    }
  }

  // Fixture mode has no network/git, so edits mutate the local store instead of
  // calling GitHub. This keeps the editing UI fully exercisable via GHDASH_FIXTURE.
  const fixtureMode = () => !!process.env.GHDASH_FIXTURE;

  async function updatePrTitle(title: string) {
    const pr = state.pr;
    if (!pr) return;
    if (fixtureMode()) {
      setState("pr", "title", title);
      return;
    }
    await client.updatePr(pr.nodeId, { title });
    refresh();
  }

  async function updatePrBody(body: string) {
    const pr = state.pr;
    if (!pr) return;
    if (fixtureMode()) {
      setState("pr", "body", body);
      return;
    }
    await client.updatePr(pr.nodeId, { body });
    refresh();
  }

  // Common repo labels used to seed the label picker in fixture mode.
  const FIXTURE_LABELS: Label[] = [
    { name: "enhancement", color: "a2eeef" },
    { name: "bug", color: "d73a4a" },
    { name: "dx", color: "5c9cf5" },
    { name: "documentation", color: "0075ca" },
    { name: "good first issue", color: "7057ff" },
  ];

  async function getRepoLabels(): Promise<Label[]> {
    const repo = state.repo;
    if (fixtureMode() || !repo) {
      // Union the PR's current labels with the canned set so everything the PR
      // already has is toggleable.
      const byName = new Map<string, Label>();
      for (const l of [...FIXTURE_LABELS, ...(state.pr?.labels ?? [])]) {
        byName.set(l.name, l);
      }
      return [...byName.values()];
    }
    return client.getRepoLabels(repo.owner, repo.repo);
  }

  async function setPrLabels(labels: Label[]) {
    const pr = state.pr;
    const repo = state.repo;
    if (!pr) return;
    if (fixtureMode() || !repo) {
      setState("pr", "labels", labels);
      return;
    }
    await client.setPrLabels(
      repo.owner,
      repo.repo,
      pr.number,
      labels.map((l) => l.name),
    );
    refresh();
  }

  const [togglingDraft, setTogglingDraft] = createSignal(false);

  // Flip the PR between draft and ready for review. Resolves to the new isDraft
  // value, or undefined when there was nothing to toggle.
  async function togglePrDraft(): Promise<boolean | undefined> {
    const pr = state.pr;
    if (!pr || togglingDraft()) return undefined;
    if (pr.status !== PRStatus.Open && pr.status !== PRStatus.Draft) {
      return undefined;
    }
    const isDraft = !pr.isDraft;
    if (fixtureMode()) {
      setState(
        produce((s) => {
          if (!s.pr) return;
          s.pr.isDraft = isDraft;
          s.pr.status = isDraft ? PRStatus.Draft : PRStatus.Open;
          const blocker = s.mergeBlockers.find(
            (b) => b.kind === MergeBlockerKind.Draft,
          );
          if (blocker) blocker.satisfied = !isDraft;
          else if (isDraft)
            s.mergeBlockers.unshift({
              kind: MergeBlockerKind.Draft,
              description: "PR is a draft",
              satisfied: false,
            });
        }),
      );
      return isDraft;
    }
    setTogglingDraft(true);
    try {
      await client.setPrDraft(pr.nodeId, isDraft);
      refresh();
      return isDraft;
    } finally {
      setTogglingDraft(false);
    }
  }

  async function replyToThread(item: FeedItem, body: string) {
    if (!item.threadId) throw new Error("Not a review-thread comment");
    if (fixtureMode()) {
      const reply: FeedItem = {
        ...item,
        id: `fixture-reply-${Date.now()}`,
        author: { login: "you", isBot: false },
        body,
        createdAt: new Date().toISOString(),
        isReply: true,
      };
      setState(
        produce((s) => {
          s.feed.push(reply);
          s.reviewThreads
            .find((t) => t.id === item.threadId)
            ?.comments.push(reply);
        }),
      );
      return;
    }
    await client.replyToThread(item.threadId, body);
    refresh();
  }

  async function toggleThreadResolved(item: FeedItem): Promise<boolean> {
    const threadId = item.threadId;
    if (!threadId) throw new Error("Not a review-thread comment");
    const resolved = !item.threadResolved;
    const apply = () =>
      setState(
        produce((s) => {
          for (const f of s.feed)
            if (f.threadId === threadId) f.threadResolved = resolved;
          const thread = s.reviewThreads.find((t) => t.id === threadId);
          if (!thread) return;
          thread.isResolved = resolved;
          for (const c of thread.comments) c.threadResolved = resolved;
        }),
      );
    if (fixtureMode()) {
      apply();
      return resolved;
    }
    await client.setThreadResolved(threadId, resolved);
    // Optimistic until the refresh lands, so the card and blockers update now.
    apply();
    refresh();
    return resolved;
  }

  async function addPrComment(body: string) {
    const pr = state.pr;
    if (!pr) throw new Error("No PR loaded");
    if (fixtureMode()) {
      setState("feed", (feed) => [
        ...feed,
        {
          id: `fixture-comment-${Date.now()}`,
          kind: FeedItemKind.Comment,
          author: { login: "you", isBot: false },
          body,
          createdAt: new Date().toISOString(),
          url: `${pr.url}#issuecomment-fixture`,
        },
      ]);
      return;
    }
    await client.addComment(pr.nodeId, body);
    refresh();
  }

  async function getJobLog(check: CheckRun): Promise<string> {
    if (fixtureMode()) return fixtureJobLog(check);
    const repo = state.repo;
    const jobId = check.url ? actionsJobId(check.url) : null;
    if (!repo || jobId == null) {
      throw new Error(`No Actions log for ${check.name}`);
    }
    return client.getJobLog(repo.owner, repo.repo, jobId);
  }

  // The current user's open PRs, offered by the PR picker. In fixture mode
  // there's no network, so surface the single canned PR as the only choice.
  async function listMyOpenPrs(): Promise<PrListItem[]> {
    if (fixtureMode()) {
      const pr = state.pr;
      const repo = state.repo;
      if (!pr || !repo) return [];
      return [
        {
          number: pr.number,
          title: pr.title,
          url: pr.url,
          isDraft: pr.isDraft,
          updatedAt: pr.updatedAt,
          owner: repo.owner,
          repo: repo.repo,
        },
      ];
    }
    return client.listMyOpenPrs();
  }

  // Re-point the dashboard at a different PR. Updates the poll target and wakes
  // the loop so the new PR loads immediately. No-op in fixture mode (no fetch).
  let openingReview = props.reviewId;

  function openPr(item: PrListItem) {
    if (fixtureMode()) return;
    openingReview = undefined;
    currentTarget = {
      kind: "number",
      owner: item.owner,
      repo: item.repo,
      number: item.number,
    };
    batch(() => {
      setState("repo", {
        owner: item.owner,
        repo: item.repo,
        branch: `#${item.number}`,
      });
      setState("pr", null);
      setState("connectionStatus", "connecting");
    });
    refresh();
  }

  const value: GithubContextValue = {
    state,
    client,
    selectSection,
    refresh,
    merging,
    mergePr,
    updatePrTitle,
    updatePrBody,
    getRepoLabels,
    setPrLabels,
    togglingDraft,
    togglePrDraft,
    replyToThread,
    addPrComment,
    toggleThreadResolved,
    getJobLog,
    listMyOpenPrs,
    openPr,
    openingReview: () => openingReview,
  };

  return (
    <GithubContext.Provider value={value}>
      {props.children}
    </GithubContext.Provider>
  );
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function useGithub() {
  const context = useContext(GithubContext);
  if (!context) {
    throw new Error("useGithub must be used within a GithubProvider");
  }
  return context;
}
