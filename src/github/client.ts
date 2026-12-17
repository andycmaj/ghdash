// GitHub data client. Fetches everything the dashboard needs for a PR —
// including check annotations — in a single GraphQL query (one request per
// poll), so it stays well within API rate limits.

import { $ } from "bun";
import { Octokit } from "octokit";
import {
  FeedItemKind,
  PRStatus,
  type Annotation,
  type Author,
  type CheckRun,
  type CheckStatus,
  type FeedItem,
  type Label,
  type Mergeable,
  type MergeMethod,
  type MergeQueueItem,
  type PRDashboard,
  type PrListItem,
  type PullRequest,
  type RepoContext,
  type ReviewDecision,
  type ReviewRequest,
  type ReviewState,
  type ReviewStatus,
  type ReviewThread,
  type WorkflowRunRef,
} from "./types";
import {
  droppedTeams,
  githubBlocks,
  requestedTeams,
  inferReviewStatus,
  type LatestReview,
} from "./review-status";
import {
  computeMergeBlockers,
  markSupersededRuns,
  normalizeCheckStatus,
  normalizeStatusContextState,
  prStatus,
} from "./status-utils";
import { rateBudgetFrom, type RateBudget } from "./poll-interval";
import { oneOf } from "@/utils/guards";

const MERGEABLE: readonly Mergeable[] = ["MERGEABLE", "CONFLICTING", "UNKNOWN"];
const MERGE_METHODS: readonly MergeMethod[] = ["MERGE", "SQUASH", "REBASE"];
const REVIEW_DECISIONS: readonly NonNullable<ReviewDecision>[] = [
  "APPROVED",
  "CHANGES_REQUESTED",
  "REVIEW_REQUIRED",
];
const REVIEW_STATES: readonly ReviewState[] = [
  "APPROVED",
  "CHANGES_REQUESTED",
  "COMMENTED",
  "DISMISSED",
  "PENDING",
];

export class GithubAuthError extends Error {}
export class PrNotFoundError extends Error {}

// Resolve a token from the environment, falling back to the `gh` CLI so an
// already-authenticated machine works with no extra setup.
export async function resolveToken(override?: string): Promise<string> {
  const fromEnv = override || process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (fromEnv) return fromEnv;

  const result = await $`gh auth token`.nothrow().quiet();
  if (result.exitCode === 0) {
    const token = result.stdout.toString().trim();
    if (token) return token;
  }

  throw new GithubAuthError(
    "No GitHub token found. Set GITHUB_TOKEN/GH_TOKEN or run `gh auth login`.",
  );
}

// Check runs + legacy statuses on a commit's rollup. Shared by the PR head
// commit and the merge-group commit of its merge-queue entry.
const CONTEXT_NODES = `
  pageInfo { hasNextPage endCursor }
  nodes {
    __typename
    ... on CheckRun {
      name
      status
      conclusion
      detailsUrl
      startedAt
      completedAt
      checkSuite {
        workflowRun {
          databaseId
          runNumber
          runAttempt
          event
          createdAt
          workflow { name }
        }
      }
      annotations(first: 20) {
        nodes {
          annotationLevel
          message
          title
          path
          location { start { line } }
        }
      }
    }
    ... on StatusContext {
      context
      state
      targetUrl
      createdAt
    }
  }
`;

// The commit id lets later pages be fetched by node id (see allContexts).
const CHECK_ROLLUP = `
  id
  statusCheckRollup {
    state
    contexts(first: 100) { ${CONTEXT_NODES} }
  }
`;

const MORE_CONTEXTS_QUERY = `
query MoreContexts($id: ID!, $after: String!) {
  node(id: $id) {
    ... on Commit {
      statusCheckRollup {
        contexts(first: 100, after: $after) { ${CONTEXT_NODES} }
      }
    }
  }
}`;

// A PR re-run a few times over can carry hundreds of contexts; stop well
// short of burning the rate limit on a pathological commit.
const MAX_CONTEXT_PAGES = 10;

// The queue is selected through the PR's own entry, so it resolves to null for
// PRs that aren't queued. Other entries only need a one-line rollup state.
const MERGE_QUEUE_ENTRY = `
  mergeQueueEntry {
    state
    position
    enqueuedAt
    estimatedTimeToMerge
    headCommit { ${CHECK_ROLLUP} }
    mergeQueue {
      entries(first: 50) {
        nodes {
          id
          state
          position
          enqueuedAt
          headCommit { statusCheckRollup { state } }
          pullRequest {
            number
            title
            url
            author { login __typename }
          }
        }
      }
    }
  }
`;

// Shared field selection for a PR, used by both the by-branch and by-number
// queries below.
const PR_FIELDS = `
  id
  number
  title
  body
  url
  state
  isDraft
  labels(first: 20) {
    nodes { name color description }
  }
  createdAt
  updatedAt
  mergeable
  mergeStateStatus
  reviewDecision
  reviewRequests(first: 20) {
    nodes {
      asCodeOwner
      requestedReviewer {
        __typename
        ... on User { login }
        ... on Team { combinedSlug }
        ... on Mannequin { login }
      }
    }
  }
  latestOpinionatedReviews(first: 50, writersOnly: true) {
    nodes {
      state
      author { login }
      onBehalfOf(first: 10) { nodes { combinedSlug } }
    }
  }
  timelineItems(last: 100, itemTypes: [REVIEW_REQUESTED_EVENT, REVIEW_REQUEST_REMOVED_EVENT]) {
    nodes {
      __typename
      ... on ReviewRequestedEvent { requestedReviewer { ... on Team { combinedSlug } } }
      ... on ReviewRequestRemovedEvent { requestedReviewer { ... on Team { combinedSlug } } }
    }
  }
  baseRef {
    refUpdateRule { requiredApprovingReviewCount }
  }
  ${MERGE_QUEUE_ENTRY}
  isMergeQueueEnabled
  autoMergeRequest {
    enabledAt
    mergeMethod
    enabledBy { login }
  }
  repository { viewerDefaultMergeMethod }
  headRefName
  baseRefName
  author { login __typename }
  comments(first: 100) {
    nodes { id url body createdAt author { login __typename } }
  }
  reviews(first: 100) {
    nodes { id databaseId url body state createdAt author { login __typename } }
  }
  reviewThreads(first: 100) {
    nodes {
      id
      isResolved
      path
      line
      comments(first: 50) {
        nodes {
          id url body createdAt author { login __typename }
          pullRequestReview { databaseId }
        }
      }
    }
  }
  commits(last: 1) {
    nodes {
      commit { ${CHECK_ROLLUP} }
    }
  }
`;

const PR_BY_BRANCH_QUERY = `
query PRByBranch($owner: String!, $repo: String!, $branch: String!) {
  viewer { login }
  repository(owner: $owner, name: $repo) {
    pullRequests(headRefName: $branch, first: 5, orderBy: {field: UPDATED_AT, direction: DESC}) {
      nodes { ${PR_FIELDS} }
    }
  }
}`;

const PR_BY_NUMBER_QUERY = `
query PRByNumber($owner: String!, $repo: String!, $number: Int!) {
  viewer { login }
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) { ${PR_FIELDS} }
  }
}`;

// The current user's open PRs across all repos, most-recently-updated first.
// Uses search so it isn't scoped to the current worktree's repo.
const MY_OPEN_PRS_QUERY = `
query MyOpenPrs($q: String!, $first: Int!) {
  search(query: $q, type: ISSUE, first: $first) {
    nodes {
      ... on PullRequest {
        number
        title
        url
        isDraft
        updatedAt
        repository { name owner { login } }
      }
    }
  }
}`;

// Team membership moves slowly; refetching it every poll would just burn quota.
const TEAM_TTL_MS = 10 * 60 * 1000;

const ENQUEUE_MUTATION = `
mutation Enqueue($id: ID!) {
  enqueuePullRequest(input: { pullRequestId: $id }) {
    mergeQueueEntry { id state position }
  }
}`;

const MERGE_MUTATION = `
mutation Merge($id: ID!, $mergeMethod: PullRequestMergeMethod) {
  mergePullRequest(input: { pullRequestId: $id, mergeMethod: $mergeMethod }) {
    pullRequest { id state }
  }
}`;

// GitHub's "Merge when ready" for a PR whose requirements haven't passed yet.
// On repos with a merge queue it enqueues once ready instead of merging.
const ENABLE_AUTO_MERGE_MUTATION = `
mutation EnableAutoMerge($id: ID!, $mergeMethod: PullRequestMergeMethod) {
  enablePullRequestAutoMerge(input: { pullRequestId: $id, mergeMethod: $mergeMethod }) {
    pullRequest { id autoMergeRequest { enabledAt } }
  }
}`;

// Update a PR's title and/or body. Null fields are omitted by the caller so
// only the supplied fields change.
const UPDATE_PR_MUTATION = `
mutation UpdatePr($id: ID!, $title: String, $body: String) {
  updatePullRequest(input: { pullRequestId: $id, title: $title, body: $body }) {
    pullRequest { id title body }
  }
}`;

const MARK_READY_MUTATION = `
mutation MarkReady($id: ID!) {
  markPullRequestReadyForReview(input: { pullRequestId: $id }) {
    pullRequest { id isDraft }
  }
}`;

const CONVERT_TO_DRAFT_MUTATION = `
mutation ConvertToDraft($id: ID!) {
  convertPullRequestToDraft(input: { pullRequestId: $id }) {
    pullRequest { id isDraft }
  }
}`;

const REPLY_TO_THREAD_MUTATION = `
mutation ReplyToThread($threadId: ID!, $body: String!) {
  addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $threadId, body: $body }) {
    comment { id }
  }
}`;

const RESOLVE_THREAD_MUTATION = `
mutation ResolveThread($threadId: ID!) {
  resolveReviewThread(input: { threadId: $threadId }) {
    thread { id isResolved }
  }
}`;

const UNRESOLVE_THREAD_MUTATION = `
mutation UnresolveThread($threadId: ID!) {
  unresolveReviewThread(input: { threadId: $threadId }) {
    thread { id isResolved }
  }
}`;

const ADD_COMMENT_MUTATION = `
mutation AddComment($subjectId: ID!, $body: String!) {
  addComment(input: { subjectId: $subjectId, body: $body }) {
    commentEdge { node { id } }
  }
}`;

interface GqlActor {
  login?: string;
  __typename?: string;
}

function toAuthor(actor: GqlActor | null | undefined): Author {
  return {
    login: actor?.login ?? "ghost",
    isBot: actor?.__typename === "Bot",
  };
}

// GitHub asks us to wait `retryAfter` seconds. Short waits are retried inline
// by the throttling plugin; longer ones fail fast so the poll loop can back off
// (and stay responsive to manual refresh) instead of hanging a request for up
// to an hour until the primary quota resets.
const MAX_INLINE_RETRY_SEC = 60;
const MAX_INLINE_RETRIES = 2;

export interface GithubClientOptions {
  tokenOverride?: string;
  // Called with the time requests may resume when GitHub throttles us, and
  // with null once a request succeeds again.
  onThrottleChange?: (until: Date | null) => void;
  fetch?: typeof fetch;
}

export class GithubClient {
  private octokit: Octokit | null = null;
  private readonly tokenOverride?: string;
  private readonly onThrottleChange?: (until: Date | null) => void;
  private readonly fetchImpl?: typeof fetch;
  private throttledUntilMs: number | null = null;
  private graphqlBudgetSeen: RateBudget | null = null;
  private teamCache = new Map<
    string,
    { members: string[] | null; at: number }
  >();

  constructor(options: GithubClientOptions = {}) {
    this.tokenOverride = options.tokenOverride;
    this.onThrottleChange = options.onThrottleChange;
    this.fetchImpl = options.fetch;
  }

  // When requests may resume, if GitHub is currently throttling us.
  get throttledUntil(): Date | null {
    if (this.throttledUntilMs == null || this.throttledUntilMs <= Date.now()) {
      return null;
    }
    return new Date(this.throttledUntilMs);
  }

  // The GraphQL rate limit as the latest response reported it. The budget is
  // per user, so it also counts what gh, agents and other ghdash use.
  get graphqlBudget(): RateBudget | null {
    return this.graphqlBudgetSeen;
  }

  private async getOctokit(): Promise<Octokit> {
    if (!this.octokit) {
      const auth = await resolveToken(this.tokenOverride);
      const onLimit = (
        retryAfter: number,
        _options: unknown,
        _octokit: unknown,
        retryCount: number,
      ): boolean => {
        this.setThrottledUntil(Date.now() + retryAfter * 1000);
        return (
          retryAfter <= MAX_INLINE_RETRY_SEC && retryCount < MAX_INLINE_RETRIES
        );
      };
      const octokit = new Octokit({
        auth,
        request: this.fetchImpl ? { fetch: this.fetchImpl } : undefined,
        throttle: {
          onRateLimit: onLimit,
          onSecondaryRateLimit: onLimit,
        },
      });
      octokit.hook.after("request", (response) => {
        this.setThrottledUntil(null);
        const budget = rateBudgetFrom(response.headers);
        if (budget) this.graphqlBudgetSeen = budget;
      });
      this.octokit = octokit;
    }
    return this.octokit;
  }

  private setThrottledUntil(ms: number | null): void {
    if (ms === this.throttledUntilMs) return;
    this.throttledUntilMs = ms;
    this.onThrottleChange?.(ms == null ? null : new Date(ms));
  }

  // Fetch the open PR for the current branch of a repo.
  async getDashboard(ctx: RepoContext): Promise<PRDashboard> {
    const octokit = await this.getOctokit();
    const data = await octokit.graphql<PRByBranchResult>(PR_BY_BRANCH_QUERY, {
      owner: ctx.owner,
      repo: ctx.repo,
      branch: ctx.branch,
    });

    // Prefer an open PR for the branch; otherwise fall back to the most
    // recently updated (e.g. a merged or closed PR).
    const nodes = data.repository?.pullRequests?.nodes ?? [];
    const node = nodes.find((n) => n.state === "OPEN") ?? nodes[0];
    if (!node) {
      throw new PrNotFoundError(
        `No PR found for branch "${ctx.branch}" in ${ctx.owner}/${ctx.repo}.`,
      );
    }

    return this.nodeToDashboard(octokit, node, data.viewer?.login ?? null);
  }

  // Fetch a specific PR by number (any state).
  async getDashboardByNumber(
    owner: string,
    repo: string,
    number: number,
  ): Promise<PRDashboard> {
    const octokit = await this.getOctokit();
    const data = await octokit.graphql<PRByNumberResult>(PR_BY_NUMBER_QUERY, {
      owner,
      repo,
      number,
    });

    const node = data.repository?.pullRequest;
    if (!node) {
      throw new PrNotFoundError(`PR #${number} not found in ${owner}/${repo}.`);
    }

    return this.nodeToDashboard(octokit, node, data.viewer?.login ?? null);
  }

  // The current user's open PRs (as `author:@me`), across every repo they can
  // see, most-recently-updated first — the source list for the PR picker.
  async listMyOpenPrs(): Promise<PrListItem[]> {
    const octokit = await this.getOctokit();
    const data = await octokit.graphql<MyOpenPrsResult>(MY_OPEN_PRS_QUERY, {
      q: "is:open is:pr author:@me sort:updated-desc",
      first: 50,
    });
    const nodes = data.search?.nodes ?? [];
    const items: PrListItem[] = [];
    for (const n of nodes) {
      // Search can return non-PR issue nodes; the inline fragment leaves those
      // without a number, so skip anything that didn't resolve to a PR.
      if (!n || typeof n.number !== "number" || !n.repository) continue;
      items.push({
        number: n.number,
        title: n.title ?? "",
        url: n.url ?? "",
        isDraft: !!n.isDraft,
        updatedAt: n.updatedAt ?? "",
        owner: n.repository.owner?.login ?? "",
        repo: n.repository.name ?? "",
      });
    }
    return items;
  }

  // Add a PR to the repository's merge queue (what the GitHub UI's
  // "Merge when ready" button does). Throws with GitHub's message if the
  // repo/base branch has no merge queue or the PR isn't eligible.
  async enqueuePr(prNodeId: string): Promise<void> {
    const octokit = await this.getOctokit();
    await octokit.graphql(ENQUEUE_MUTATION, { id: prNodeId });
  }

  // Merge right away, for base branches without a merge queue (enqueueing
  // there fails with "No merge queue found for branch").
  async mergePr(
    prNodeId: string,
    mergeMethod: MergeMethod | null,
  ): Promise<void> {
    const octokit = await this.getOctokit();
    await octokit.graphql(MERGE_MUTATION, { id: prNodeId, mergeMethod });
  }

  // Turn on auto-merge. GitHub refuses this for a PR that is already
  // mergeable ("clean status"), which is why callers pick enqueue instead then.
  async enableAutoMerge(
    prNodeId: string,
    mergeMethod: MergeMethod | null,
  ): Promise<void> {
    const octokit = await this.getOctokit();
    await octokit.graphql(ENABLE_AUTO_MERGE_MUTATION, {
      id: prNodeId,
      mergeMethod,
    });
  }

  // Update a PR's title and/or body. Only the provided fields are sent.
  async updatePr(
    prNodeId: string,
    fields: { title?: string; body?: string },
  ): Promise<void> {
    const octokit = await this.getOctokit();
    await octokit.graphql(UPDATE_PR_MUTATION, {
      id: prNodeId,
      title: fields.title ?? null,
      body: fields.body ?? null,
    });
  }

  async setPrDraft(prNodeId: string, isDraft: boolean): Promise<void> {
    const octokit = await this.getOctokit();
    await octokit.graphql(
      isDraft ? CONVERT_TO_DRAFT_MUTATION : MARK_READY_MUTATION,
      { id: prNodeId },
    );
  }

  async replyToThread(threadId: string, body: string): Promise<void> {
    const octokit = await this.getOctokit();
    await octokit.graphql(REPLY_TO_THREAD_MUTATION, { threadId, body });
  }

  async setThreadResolved(threadId: string, resolved: boolean): Promise<void> {
    const octokit = await this.getOctokit();
    await octokit.graphql(
      resolved ? RESOLVE_THREAD_MUTATION : UNRESOLVE_THREAD_MUTATION,
      { threadId },
    );
  }

  async addComment(prNodeId: string, body: string): Promise<void> {
    const octokit = await this.getOctokit();
    await octokit.graphql(ADD_COMMENT_MUTATION, { subjectId: prNodeId, body });
  }

  // A job's plain-text log. GitHub answers with a redirect to a short-lived
  // download URL, which fetch follows.
  async getJobLog(owner: string, repo: string, jobId: number): Promise<string> {
    const octokit = await this.getOctokit();
    const { data } = await octokit.rest.actions.downloadJobLogsForWorkflowRun({
      owner,
      repo,
      job_id: jobId,
    });
    if (typeof data === "string") return data;
    if (data instanceof ArrayBuffer) return new TextDecoder().decode(data);
    return String(data);
  }

  // The repo's labels, offered when editing a PR's labels. REST keeps this a
  // single paginated call and returns names + colors directly.
  async getRepoLabels(owner: string, repo: string): Promise<Label[]> {
    const octokit = await this.getOctokit();
    const { data } = await octokit.rest.issues.listLabelsForRepo({
      owner,
      repo,
      per_page: 100,
    });
    return data.map((l) => ({
      name: l.name,
      color: l.color ?? "",
      description: l.description ?? undefined,
    }));
  }

  // Replace a PR's labels with exactly the given set (by name). setLabels is a
  // full replace, so it doubles as both add and remove.
  async setPrLabels(
    owner: string,
    repo: string,
    number: number,
    labels: string[],
  ): Promise<void> {
    const octokit = await this.getOctokit();
    await octokit.rest.issues.setLabels({
      owner,
      repo,
      issue_number: number,
      labels,
    });
  }

  // The review requirement with team requests credited to their members'
  // approvals. Failing to read membership degrades to GitHub's own
  // reviewDecision (null) rather than failing the whole dashboard.
  private async reviewStatus(
    octokit: Octokit,
    node: PRNode,
    pr: PullRequest,
    viewer: string | null,
  ): Promise<ReviewStatus | null> {
    if (pr.status !== PRStatus.Open && pr.status !== PRStatus.Draft) {
      return null;
    }
    try {
      const rule = node.baseRef?.refUpdateRule;
      const everRequested = mapTeamsEverRequested(node);
      // Dropped teams only matter (and only cost a membership lookup) while
      // GitHub still blocks.
      const teams = githubBlocks(pr.reviewDecision)
        ? [
            ...requestedTeams(pr.reviewRequests),
            ...droppedTeams(pr.reviewRequests, everRequested),
          ]
        : requestedTeams(pr.reviewRequests);
      return inferReviewStatus({
        author: pr.author.login,
        viewer,
        githubDecision: pr.reviewDecision,
        reviewRequests: pr.reviewRequests,
        latestReviews: mapLatestReviews(node),
        protection: rule
          ? { requiredApprovals: rule.requiredApprovingReviewCount ?? 0 }
          : null,
        teamMembers: await this.getTeamMembers(octokit, teams),
        teamsEverRequested: everRequested,
      });
    } catch (err) {
      console.warn("review inference failed; using GitHub's decision", err);
      return null;
    }
  }

  // Members of each "org/team-slug", fetched in one aliased query for the
  // teams not cached. A team we can't see (secret, or no read:org) maps to null.
  private async getTeamMembers(
    octokit: Octokit,
    slugs: string[],
  ): Promise<Map<string, string[] | null>> {
    const now = Date.now();
    const result = new Map<string, string[] | null>();
    const missing: { slug: string; org: string; team: string }[] = [];
    for (const slug of new Set(slugs)) {
      const cached = this.teamCache.get(slug);
      if (cached && now - cached.at < TEAM_TTL_MS) {
        result.set(slug, cached.members);
        continue;
      }
      const [org, team] = slug.split("/");
      if (org && team) missing.push({ slug, org, team });
      else result.set(slug, null);
    }
    if (missing.length === 0) return result;

    const vars: Record<string, string> = {};
    const params: string[] = [];
    const fields: string[] = [];
    missing.forEach(({ org, team }, i) => {
      vars[`o${i}`] = org;
      vars[`t${i}`] = team;
      params.push(`$o${i}: String!`, `$t${i}: String!`);
      fields.push(
        `t${i}: organization(login: $o${i}) { team(slug: $t${i}) { members(first: 100, membership: ALL) { nodes { login } } } }`,
      );
    });
    const query = `query Teams(${params.join(", ")}) { ${fields.join("\n")} }`;

    let data: Record<string, GqlTeamOrg | null | undefined> = {};
    try {
      data = await octokit.graphql<Record<string, GqlTeamOrg | null>>(
        query,
        vars,
      );
    } catch (err) {
      console.warn("team membership lookup failed", err);
    }
    missing.forEach(({ slug }, i) => {
      const nodes = data[`t${i}`]?.team?.members?.nodes;
      const members = nodes ? nodes.map((n) => n.login.toLowerCase()) : null;
      this.teamCache.set(slug, { members, at: now });
      result.set(slug, members);
    });
    return result;
  }

  // Every context on a commit's rollup: the first page came with the PR
  // query, the rest are paged by the commit's node id.
  private async allContexts(
    octokit: Octokit,
    commit: GqlRollupCommit | null | undefined,
  ): Promise<GqlCheckContext[]> {
    const first = commit?.statusCheckRollup?.contexts;
    const nodes = [...(first?.nodes ?? [])];
    const id = commit?.id;
    if (!id) return nodes;
    let cursor = first?.pageInfo?.hasNextPage ? first.pageInfo.endCursor : null;
    for (let pages = 1; cursor; pages++) {
      if (pages >= MAX_CONTEXT_PAGES) {
        console.warn(`check contexts truncated at ${nodes.length} on ${id}`);
        break;
      }
      const data = await octokit.graphql<MoreContextsResult>(
        MORE_CONTEXTS_QUERY,
        { id, after: cursor },
      );
      const more = data.node?.statusCheckRollup?.contexts;
      nodes.push(...(more?.nodes ?? []));
      cursor = more?.pageInfo?.hasNextPage ? more.pageInfo.endCursor : null;
    }
    return nodes;
  }

  private async nodeToDashboard(
    octokit: Octokit,
    node: PRNode,
    viewer: string | null,
  ): Promise<PRDashboard> {
    const pr: PullRequest = {
      number: node.number,
      nodeId: node.id,
      title: node.title,
      body: node.body ?? "",
      labels: (node.labels?.nodes ?? []).map((l) => ({
        name: l.name,
        color: l.color ?? "",
        description: l.description ?? undefined,
      })),
      url: node.url,
      status: prStatus({ state: node.state, isDraft: node.isDraft }),
      isDraft: node.isDraft,
      headRef: node.headRefName,
      baseRef: node.baseRefName,
      author: toAuthor(node.author),
      mergeable: oneOf(MERGEABLE, node.mergeable) ?? "UNKNOWN",
      mergeStateStatus: node.mergeStateStatus ?? "UNKNOWN",
      reviewDecision: oneOf(REVIEW_DECISIONS, node.reviewDecision) ?? null,
      reviewRequests: mapReviewRequests(node),
      mergeQueue: node.mergeQueueEntry
        ? {
            state: node.mergeQueueEntry.state,
            position: node.mergeQueueEntry.position ?? null,
            enqueuedAt: node.mergeQueueEntry.enqueuedAt ?? undefined,
            estimatedTimeToMerge:
              node.mergeQueueEntry.estimatedTimeToMerge ?? undefined,
          }
        : null,
      mergeQueueEnabled: node.isMergeQueueEnabled ?? false,
      autoMerge: node.autoMergeRequest
        ? {
            enabledAt: node.autoMergeRequest.enabledAt ?? undefined,
            enabledBy: node.autoMergeRequest.enabledBy?.login ?? undefined,
            mergeMethod:
              oneOf(MERGE_METHODS, node.autoMergeRequest.mergeMethod) ??
              undefined,
          }
        : null,
      defaultMergeMethod:
        oneOf(MERGE_METHODS, node.repository?.viewerDefaultMergeMethod) ?? null,
      createdAt: node.createdAt,
      updatedAt: node.updatedAt,
    };

    const reviewThreads = mapReviewThreads(node);
    const feed = buildFeed(node, reviewThreads);
    const headCommit = node.commits?.nodes?.[0]?.commit;
    const entry = node.mergeQueueEntry;
    const checks = markSupersededRuns(
      mapChecks(await this.allContexts(octokit, headCommit)),
    );
    const checksRollup = rollupStatus(headCommit);
    const review = await this.reviewStatus(octokit, node, pr, viewer);
    const mergeBlockers = computeMergeBlockers(
      pr,
      checks,
      reviewThreads,
      review,
      checksRollup,
    );
    const mergeQueueItems = mapMergeQueueItems(entry, node.number);
    const mergeQueueChecks = markSupersededRuns(
      mapChecks(await this.allContexts(octokit, entry?.headCommit)),
    );

    return {
      pr,
      feed,
      reviewThreads,
      checks,
      checksRollup,
      mergeBlockers,
      mergeQueueItems,
      mergeQueueChecks,
      mergeQueueChecksRollup: rollupStatus(entry?.headCommit),
    };
  }
}

// Annotations are fetched inline via the GraphQL query (CheckRun.annotations),
// so there are no per-check REST calls.
function mapChecks(contexts: GqlCheckContext[] = []): CheckRun[] {
  const checks: CheckRun[] = [];
  for (const c of contexts) {
    if (c.__typename === "CheckRun") {
      checks.push({
        id: c.name ?? "check",
        name: c.name ?? "check",
        workflowName: c.checkSuite?.workflowRun?.workflow?.name,
        run: mapRun(c.checkSuite?.workflowRun),
        status: normalizeCheckStatus(c.status, c.conclusion),
        conclusion: c.conclusion ?? undefined,
        url: c.detailsUrl ?? undefined,
        startedAt: c.startedAt ?? undefined,
        completedAt: c.completedAt ?? undefined,
        annotations: mapAnnotations(c.annotations?.nodes),
      });
    } else if (c.__typename === "StatusContext") {
      checks.push({
        id: c.context ?? "status",
        name: c.context ?? "status",
        status: normalizeStatusContextState(c.state ?? ""),
        url: c.targetUrl ?? undefined,
        startedAt: c.createdAt ?? undefined,
        annotations: [],
      });
    }
  }

  return checks;
}

function mapRun(
  run: GqlWorkflowRun | null | undefined,
): WorkflowRunRef | undefined {
  if (run?.databaseId == null) return undefined;
  return {
    id: run.databaseId,
    number: run.runNumber ?? 0,
    attempt: run.runAttempt ?? 1,
    event: run.event ?? undefined,
    createdAt: run.createdAt ?? undefined,
  };
}

function rollupStatus(
  commit: GqlRollupCommit | null | undefined,
): CheckStatus | null {
  const state = commit?.statusCheckRollup?.state;
  return state ? normalizeStatusContextState(state) : null;
}

function mapMergeQueueItems(
  entry: GqlMergeQueueEntry | null | undefined,
  currentNumber: number,
): MergeQueueItem[] {
  const nodes = entry?.mergeQueue?.entries?.nodes ?? [];
  const items: MergeQueueItem[] = [];
  for (const n of nodes) {
    if (!n?.pullRequest) continue;
    const rollup = n.headCommit?.statusCheckRollup?.state;
    items.push({
      id: n.id,
      position: n.position ?? null,
      state: n.state,
      number: n.pullRequest.number,
      title: n.pullRequest.title,
      url: n.pullRequest.url,
      author: toAuthor(n.pullRequest.author),
      enqueuedAt: n.enqueuedAt ?? undefined,
      checkStatus: rollup ? normalizeStatusContextState(rollup) : null,
      isCurrent: n.pullRequest.number === currentNumber,
    });
  }
  items.sort((a, b) => (a.position ?? Infinity) - (b.position ?? Infinity));
  return items;
}

function mapAnnotations(nodes: GqlAnnotation[] | undefined): Annotation[] {
  if (!nodes) return [];
  return nodes.map((a): Annotation => {
    const level = (a.annotationLevel ?? "").toUpperCase();
    return {
      level:
        level === "FAILURE"
          ? "failure"
          : level === "WARNING"
            ? "warning"
            : "notice",
      message: a.message ?? "",
      title: a.title ?? undefined,
      path: a.path ?? undefined,
      startLine: a.location?.start?.line ?? undefined,
    };
  });
}

// The reviewers a PR is still waiting on. Teams (typically CODEOWNERS) surface
// as "org/team-slug" via combinedSlug; individuals as "@login".
function mapReviewRequests(node: PRNode): ReviewRequest[] {
  const nodes = node.reviewRequests?.nodes ?? [];
  const requests: ReviewRequest[] = [];
  for (const n of nodes) {
    const reviewer = n.requestedReviewer;
    if (!reviewer) continue;
    const asCodeOwner = !!n.asCodeOwner;
    if (reviewer.__typename === "Team") {
      if (reviewer.combinedSlug) {
        requests.push({
          name: reviewer.combinedSlug,
          isTeam: true,
          asCodeOwner,
        });
      }
    } else if (reviewer.login) {
      requests.push({ name: `@${reviewer.login}`, isTeam: false, asCodeOwner });
    }
  }
  return requests;
}

// Teams requested at some point and not explicitly removed since. GitHub
// drops a team's request silently when a member reviews, with no removal
// event, so those stay in this list.
function mapTeamsEverRequested(node: PRNode): string[] {
  const teams = new Set<string>();
  for (const n of node.timelineItems?.nodes ?? []) {
    const slug = n.requestedReviewer?.combinedSlug?.toLowerCase();
    if (!slug) continue;
    if (n.__typename === "ReviewRequestedEvent") teams.add(slug);
    else if (n.__typename === "ReviewRequestRemovedEvent") teams.delete(slug);
  }
  return [...teams];
}

function mapLatestReviews(node: PRNode): LatestReview[] {
  const reviews: LatestReview[] = [];
  for (const r of node.latestOpinionatedReviews?.nodes ?? []) {
    const state = oneOf(REVIEW_STATES, r.state);
    const login = r.author?.login;
    if (!state || !login) continue;
    reviews.push({
      login,
      state,
      onBehalfOf: (r.onBehalfOf?.nodes ?? [])
        .map((t) => t.combinedSlug)
        .filter((slug): slug is string => !!slug),
    });
  }
  return reviews;
}

function mapReviewThreads(node: PRNode): ReviewThread[] {
  const threads = node.reviewThreads?.nodes ?? [];
  return threads.map((t): ReviewThread => {
    const comments = (t.comments?.nodes ?? []).map((c, i): FeedItem => ({
      id: c.id,
      kind: FeedItemKind.ThreadComment,
      author: toAuthor(c.author),
      body: c.body ?? "",
      createdAt: c.createdAt,
      url: c.url,
      threadId: t.id,
      threadPath: t.path ?? undefined,
      threadLine: t.line ?? null,
      threadResolved: t.isResolved,
      isReply: i > 0,
      reviewId: c.pullRequestReview?.databaseId ?? undefined,
    }));
    return {
      id: t.id,
      path: t.path ?? "",
      line: t.line ?? null,
      isResolved: t.isResolved,
      comments,
    };
  });
}

// Merge issue comments, review submissions and thread comments into one
// timeline sorted oldest-first.
function buildFeed(node: PRNode, reviewThreads: ReviewThread[]): FeedItem[] {
  const items: FeedItem[] = [];

  for (const c of node.comments?.nodes ?? []) {
    items.push({
      id: c.id,
      kind: FeedItemKind.Comment,
      author: toAuthor(c.author),
      body: c.body ?? "",
      createdAt: c.createdAt,
      url: c.url,
    });
  }

  for (const r of node.reviews?.nodes ?? []) {
    // A bodiless PENDING/COMMENTED review is just the wrapper GitHub creates
    // around inline thread comments, which already appear in the feed.
    const state = r.state ?? "";
    const isWrapper = state === "PENDING" || state === "COMMENTED";
    if (isWrapper && !(r.body ?? "").trim()) continue;
    items.push({
      id: r.id,
      kind: FeedItemKind.Review,
      author: toAuthor(r.author),
      body: r.body ?? "",
      createdAt: r.createdAt,
      url: r.url,
      reviewState: oneOf(REVIEW_STATES, r.state) ?? "COMMENTED",
      reviewId: r.databaseId ?? undefined,
    });
  }

  for (const thread of reviewThreads) {
    items.push(...thread.comments);
  }

  items.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  return items;
}

// --- GraphQL response shapes (only the fields we request) ---

interface GqlComment {
  id: string;
  url: string;
  body?: string;
  createdAt: string;
  author?: GqlActor | null;
}

interface GqlReview extends GqlComment {
  state?: string;
  databaseId?: number | null;
}

interface GqlThreadComment extends GqlComment {
  pullRequestReview?: { databaseId?: number | null } | null;
}

interface GqlReviewThread {
  id: string;
  isResolved: boolean;
  path?: string;
  line?: number | null;
  comments?: { nodes?: GqlThreadComment[] };
}

interface GqlAnnotation {
  annotationLevel?: string;
  message?: string;
  title?: string;
  path?: string;
  location?: { start?: { line?: number } };
}

interface GqlCheckContext {
  __typename: string;
  // CheckRun
  name?: string;
  status?: string;
  conclusion?: string;
  detailsUrl?: string;
  startedAt?: string;
  completedAt?: string;
  checkSuite?: { workflowRun?: GqlWorkflowRun | null } | null;
  annotations?: { nodes?: GqlAnnotation[] };
  // StatusContext
  context?: string;
  state?: string;
  targetUrl?: string;
  createdAt?: string;
}

interface GqlWorkflowRun {
  databaseId?: number | null;
  runNumber?: number | null;
  runAttempt?: number | null;
  event?: string | null;
  createdAt?: string | null;
  workflow?: { name?: string } | null;
}

interface GqlContextPage {
  pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
  nodes?: GqlCheckContext[];
}

interface GqlCheckRollup {
  state?: string;
  contexts?: GqlContextPage;
}

interface GqlRollupCommit {
  id?: string;
  statusCheckRollup?: GqlCheckRollup | null;
}

interface MoreContextsResult {
  node?: { statusCheckRollup?: { contexts?: GqlContextPage } | null } | null;
}

interface GqlMergeQueueEntry {
  id?: string;
  state: string;
  position?: number | null;
  enqueuedAt?: string | null;
  estimatedTimeToMerge?: number | null;
  headCommit?: GqlRollupCommit | null;
  mergeQueue?: {
    entries?: { nodes?: (GqlQueuedEntry | null)[] };
  } | null;
}

interface GqlQueuedEntry {
  id: string;
  state: string;
  position?: number | null;
  enqueuedAt?: string | null;
  headCommit?: { statusCheckRollup?: GqlCheckRollup | null } | null;
  pullRequest?: {
    number: number;
    title: string;
    url: string;
    author?: GqlActor | null;
  } | null;
}

interface GqlLabel {
  name: string;
  color?: string;
  description?: string | null;
}

interface GqlReviewRequest {
  asCodeOwner?: boolean;
  requestedReviewer?: {
    __typename?: string;
    // User / Mannequin
    login?: string;
    // Team
    combinedSlug?: string;
  } | null;
}

interface GqlLatestReview {
  state?: string;
  author?: { login?: string } | null;
  onBehalfOf?: { nodes?: { combinedSlug?: string }[] };
}

interface GqlReviewRequestEvent {
  __typename?: string;
  requestedReviewer?: { combinedSlug?: string } | null;
}

interface GqlTeamOrg {
  team?: { members?: { nodes?: { login: string }[] } } | null;
}

interface PRNode {
  id: string;
  number: number;
  title: string;
  body?: string;
  labels?: { nodes?: GqlLabel[] };
  url: string;
  state: string;
  isDraft: boolean;
  createdAt: string;
  updatedAt: string;
  mergeable?: string;
  mergeStateStatus?: string;
  reviewDecision?: string | null;
  reviewRequests?: { nodes?: GqlReviewRequest[] };
  latestOpinionatedReviews?: { nodes?: GqlLatestReview[] };
  timelineItems?: { nodes?: GqlReviewRequestEvent[] };
  baseRef?: {
    refUpdateRule?: { requiredApprovingReviewCount?: number | null } | null;
  } | null;
  mergeQueueEntry?: GqlMergeQueueEntry | null;
  isMergeQueueEnabled?: boolean | null;
  autoMergeRequest?: {
    enabledAt?: string | null;
    mergeMethod?: string | null;
    enabledBy?: { login: string } | null;
  } | null;
  repository?: { viewerDefaultMergeMethod?: string | null } | null;
  headRefName: string;
  baseRefName: string;
  author?: GqlActor | null;
  comments?: { nodes?: GqlComment[] };
  reviews?: { nodes?: GqlReview[] };
  reviewThreads?: { nodes?: GqlReviewThread[] };
  commits?: {
    nodes?: {
      commit?: GqlRollupCommit;
    }[];
  };
}

interface PRByBranchResult {
  viewer?: { login: string } | null;
  repository?: {
    pullRequests?: { nodes?: PRNode[] };
  } | null;
}

interface PRByNumberResult {
  viewer?: { login: string } | null;
  repository?: {
    pullRequest?: PRNode | null;
  } | null;
}

interface MyOpenPrNode {
  number?: number;
  title?: string;
  url?: string;
  isDraft?: boolean;
  updatedAt?: string;
  repository?: { name?: string; owner?: { login?: string } } | null;
}

interface MyOpenPrsResult {
  search?: {
    nodes?: (MyOpenPrNode | null)[];
  } | null;
}
