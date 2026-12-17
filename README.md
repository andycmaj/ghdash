# ghdash

A terminal UI that shows an interactive status dashboard for **the current git
worktree's open PR** on GitHub — the PR feed (comments + reviews + review
threads), Actions/workflow status (with annotations), and merge blockers.

Built with [`@opentui/solid`](https://github.com/anomalyco/opentui).

<img width="2558" height="1444" alt="CAP 2026-10-12 at 16 39 05@2x" src="https://github.com/user-attachments/assets/1103cf11-ccea-4def-91a1-fff9a7063288" />

## Requirements

- [bun](https://bun.sh)
- A GitHub token: `GITHUB_TOKEN`/`GH_TOKEN`, or an authenticated `gh` CLI
  (the app falls back to `gh auth token`). Scopes: `repo`, `read:org`, `workflow`.

## Installing

Releases are GitHub release assets, installed with [mise](https://mise.jdx.dev):

```
mise use -g github:<owner>/<repo>          # latest release
mise use -g github:<owner>/<repo>@pr-123   # beta build for PR #123
```

- **Beta:** every PR touching ghdash (or the shared packages) gets a
  `pr-<number>` prerelease, rebuilt on each push and deleted when the PR closes
  (`.github/workflows/ghdash-beta.yml`).
- **Release:** run the "ghdash Release" workflow from `main` (Actions →
  Run workflow), picking patch/minor/major or an explicit version. It bumps
  `package.json`, tags `vX.Y.Z`, moves `latest`, builds, and publishes
  (`.github/workflows/ghdash-release.yml`, `script/version.ts`).

## Running

```
bun install
cd /path/to/a/repo/with/an/open/pr/on/the/current/branch
bun run --conditions=browser --preload @opentui/solid/preload /path/to/ghdash/src/index.tsx
```

Or, from inside this project during development, `bun dev` (resolves the PR from
the current working directory's git repo + branch).

### Targeting a specific PR

By default the app shows the PR for the current worktree's branch — open,
merged, or closed. Merged/closed PRs are labeled in the header and the
Mergeability view; a PR in the repository merge queue shows its queue state and
position. Pass a PR explicitly as the first argument:

```
ghdash 14354                                       # PR #14354 in the current repo
ghdash octocat/hello-world#14354                   # fully qualified — no git repo needed
ghdash https://github.com/octocat/hello-world/pull/14354
ghdash https://github.com/octocat/hello-world/pull/14354#pullrequestreview-2468
```

A bare number still uses the current worktree's `origin` to resolve owner/repo;
the `owner/repo#number` and URL forms work from anywhere. A review's link opens
the Feed on that review: its card selected and unfolded (a review that is only
inline comments lands on its first thread), with keys on the content pane.

### Flags

- `--poll <ms>` — poll interval (default 15000, or `pollIntervalMs` from config).
- `--review <id>` — open the Feed on this review, as a review link does (its
  database id, or the `#pullrequestreview-<id>` link itself).
- `--queue-poll <ms>` — poll interval while the PR sits in the merge queue
  (default 60000, or `queuedPollIntervalMs` from config). Never faster than
  `--poll`; an `UNMERGEABLE` queue entry keeps the normal rate, and polling
  returns to it once the PR leaves the queue. `r` still refreshes at once.

### Polling and the rate limit

The poll interval is a minimum. ghdash waits longer in two cases:

- The dashboard did not change for 4 polls. Each further unchanged poll
  doubles the wait, up to 2 minutes. A change or `r` restores the full rate.
- The GraphQL budget runs low. The budget is per user, so `gh`, agents and
  other ghdash windows share it. ghdash spreads what is left above a 25%
  reserve evenly until the hourly reset. If only the reserve is left, ghdash
  waits for the reset.

ghdash exits when nobody can see it any more: on SIGHUP, when stdin closes,
when its parent process exits, and when its working directory is deleted.

## Compiling a binary

Compile a standalone binary for the current platform:

```
bun run build:binary:single
# → ./dist/ghdash-<os>-<arch>/bin/ghdash
```

`bun run build:binary` cross-compiles for all supported targets
(linux/darwin × arm64/x64). Set `GHDASH_TUI_BUILD_VERSION` to override the
embedded version without bumping `package.json`.

## Keys

- `Tab` switch pane · `j/k` `g/G` navigate · `Enter` select section
- `o` open PR in browser · `r` refresh · `:` command palette · `?` help
- `Ctrl+E` toggle sidebar · `q` / `Ctrl+C` quit

## Configuration

Loads user settings from `~/.config/ghdash/config.json`:

```json
{
  "theme": "default",
  "pollIntervalMs": 15000,
  "queuedPollIntervalMs": 60000,
  "githubToken": "ghp_…"
}
```

Themes: `default`, `terminal`, `mono`, `tokyo-night`.

`l` opens the PR's preview-environment logs (namespace `dev-<number>`) in
Grafana Explore. Set `GHDASH_LOKI_URL` to your Grafana Explore URL (e.g.
`https://grafana.example.com/explore`) to enable it.

## Merging

**Merge PR** in the command palette (`ctrl+p`) picks its mode from the
**Mergeability** view, and names it in the palette, the confirm dialog and the
result toast:

- **add to merge queue** — every requirement is met and the base branch has a
  merge queue. Adds the PR to the queue.
- **merge now** — every requirement is met and the base branch has no merge
  queue. Merges the PR right away with the repo's default merge method.
- **merge when ready** — something is still pending (checks running, review
  required, ...). Turns on GitHub auto-merge with the repo's default merge
  method, so the PR merges (or enqueues, on merge-queue repos) once it is ready.
  The Mergeability view then shows "Auto-merge on".

Neither is offered for drafts, PRs already queued, or PRs with auto-merge on.

## Limitations (v1)

- Read-only (no inline replies / approve / merge yet).
- Same-repo PRs only — cross-fork PRs (where the head branch lives in a fork)
  are not yet resolved.
