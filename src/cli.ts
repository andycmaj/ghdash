import { defineCommand, runMain } from "citty";
import { APP_VERSION } from "./version";
import { parsePrSpec, parseReviewId, type PRSpec } from "./github/pr-spec";

export interface CLIConfig {
  /** Poll interval override in ms (from --poll), or undefined to use config/default. */
  pollMs?: number;
  /** Merge-queue poll interval override in ms (from --queue-poll). */
  queuedPollMs?: number;
  /** Explicit PR target (from the positional arg), or undefined for the current branch. */
  prSpec?: PRSpec;
  // A review to open the Feed on (from --review or a review link).
  reviewId?: number;
}

let config: CLIConfig | undefined = undefined;

const main = defineCommand({
  meta: {
    name: "ghdash",
    version: APP_VERSION,
    description: "A terminal UI dashboard for a GitHub PR",
  },
  args: {
    pr: {
      type: "positional",
      required: false,
      description:
        "PR to show: a number, OWNER/REPO#NUMBER, or a PR URL (defaults to the current branch's open PR)",
    },
    poll: {
      type: "string",
      description: "Poll interval in milliseconds",
    },
    review: {
      type: "string",
      description:
        "Open on this review, selected in the Feed (its id, as in a #pullrequestreview-ID link)",
    },
    "queue-poll": {
      type: "string",
      description:
        "Poll interval in milliseconds while the PR is in the merge queue",
    },
  },
  run({ args }) {
    const parsedPoll = parseInt(args.poll ?? "", 10);
    const parsedQueuePoll = parseInt(args["queue-poll"] ?? "", 10);
    const prArg = (args.pr ?? "").trim();
    const prSpec = prArg ? parsePrSpec(prArg) : null;

    if (prArg && !prSpec) {
      console.error(
        `Could not parse PR "${prArg}". Use a number, OWNER/REPO#NUMBER, or a PR URL.`,
      );
      process.exit(1);
    }

    const reviewArg = (args.review ?? "").trim();
    const reviewId = reviewArg ? parseReviewId(reviewArg) : undefined;
    if (reviewArg && reviewId === undefined) {
      console.error(
        `Could not parse review "${reviewArg}". Use its id or a #pullrequestreview-ID link.`,
      );
      process.exit(1);
    }

    config = {
      pollMs: Number.isNaN(parsedPoll) ? undefined : parsedPoll,
      queuedPollMs: Number.isNaN(parsedQueuePoll) ? undefined : parsedQueuePoll,
      prSpec: prSpec ?? undefined,
      reviewId: reviewId ?? prSpec?.reviewId,
    };
  },
});

export async function parseCLI(): Promise<CLIConfig> {
  await runMain(main);
  // citty handles --version/--help by printing and returning without invoking
  // run(), leaving config unset. Nothing to do in that case, so exit cleanly.
  if (!config) {
    process.exit(0);
  }
  return config;
}
