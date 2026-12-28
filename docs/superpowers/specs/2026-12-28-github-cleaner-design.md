# GitHub Cleaner — Design

Date: 2026-12-28
Status: Approved in conversation with Andre

## Intent

A local app that connects to Andre's GitHub personal account, shows the
state of everything that accumulates over time (releases, packages,
workflow runs, artifacts, caches), and cleans up clutter with a single
button. Motivation: Andre is on GitHub Free and wants to stay inside the
500 MB storage allowance without manually deleting old things in the web
UI.

## Goals

- One command to start; dashboard opens in the browser on localhost.
- Scan shows counts, sizes and ages for every category, per repo.
- Storage usage against the free-plan 500 MB allowance is visible.
- One rule drives what gets selected for deletion: keep the latest N per
  category (default 3), with N a configurable option per category,
  adjustable in the UI before every clean.
- No date-based rules at all.
- Always show a dry-run preview; nothing is deleted until Clean is
  pressed.
- Written audit log of everything deleted.

## Non-goals

- Personal account plus every GitHub organization the user belongs to.
  Org repos are only scanned where the user has admin permission (others
  are skipped with a note, since deletes would be rejected). Org packages
  are scanned per org. Org repos using SAML SSO require the token to be
  SSO-authorized for that org.
- No scheduled/automatic cleaning — the app only acts when Andre runs it
  and presses Clean.
- No repo deletion, branch cleanup, or other destructive operations
  beyond the five categories below.

## Anti-goals (what would make this a failure)

- Deleting anything without a visible preview first.
- Touching the latest release/version/run of anything, whatever N is.
- Silent failures: every delete that errors must be reported, not
  swallowed.

## What counts against the free quota (verified from GitHub docs)

| Item | Quota impact | Why clean it |
|---|---|---|
| Actions artifacts | Shared 500 MB pool with packages | Frees quota |
| Packages (private) | Same shared 500 MB pool | Frees quota |
| Actions caches | Separate 10 GB per-repo allowance | Housekeeping |
| Workflow runs (+ logs) | None | Clutter |
| Releases (+ assets) | None (free, ≤2 GiB/asset, ≤1000/release) | Tidiness |

## Categories and rules (keep latest N, N configurable, default 3)

| Category | Rule |
|---|---|
| Releases | Keep latest N, delete older; deleting a release also deletes its git tag ref (skipping tags still referenced by kept releases; drafts have no tag) |
| Packages | Keep latest N versions, delete older |
| Artifacts | Keep the artifacts of the latest N workflow runs, delete whole sets (a run's artifacts are one set and are never split) |
| Workflow runs | Keep latest N per workflow file/ID, delete older completed runs (logs go with them); never select active runs |
| Caches | Delete all — nothing to "keep", they are rebuildable |

Releases rank by publication date, falling back to creation date for drafts.
Workflow runs are grouped by workflow ID (falling back to workflow file path,
then display name), so similarly named workflows do not share a keep count.
Queued and active runs are never selected for deletion.
N is configurable per category in the UI (default 3); Andre sometimes
lowers it to 1 or 2 for a clean.

## Safety rails

- Dry-run preview is always the default state; deletions happen only on
  explicit Clean.
- Per-category checkboxes on the Clean panel, all on by default; a Clean
  press only touches the categories left ticked.
- The latest N items are locked/never selected; the UI shows them as
  kept. Tags referenced by kept releases are never deleted.
- Confirmation before executing (button is already the confirmation; no
  hidden auto-clean).
- Audit log file `deleted-YYYY-MM-DD.jsonl` records every item deleted
  and every error. An intent entry is written before each delete; if audit
  logging fails, no new delete starts and the clean halts.
- GitHub operation failures are recorded per item and do not stop the rest
  of the clean; audit failures do stop it.

## How it gets built (decisions)

- Node 24 (already installed), TypeScript not required — plain ESM
  JavaScript to keep it lean.
- GitHub REST API directly via fetch; no gh CLI dependency (gh is not
  installed). Paginate everything.
- Small local HTTP server serving a lightweight browser dashboard at
  localhost; no heavyweight frontend framework — server-rendered HTML
  with a sprinkle of vanilla JS is enough for lists, counts and buttons.
- Auth: user pastes a classic personal access token with `repo`,
  `read:packages`, `delete:packages` scopes (Packages API only accepts
  classic tokens). Token stored in a local config file (gitignored) or
  env var `GITHUB_CLEANER_TOKEN`.
- Lives in this repo: `/media/andre/work/clients/andre/github-cleaner`.
- Runs as `node index.js` (or `npm start`), binds 127.0.0.1 only.

## Left to the builder

- Exact port (with auto-pick if taken) and how the dashboard opens
  (auto-launch browser or print URL).
- Endpoints: list repos, list releases, list packages + versions,
  list workflow runs, list artifacts, list caches, storage/billing
  usage, and the delete counterparts.
- Handling GitHub rate limits (secondary rate limits on delete bursts —
  throttle deletes, retry on 403/429 with backoff).
- UI layout details, following the sketch agreed in conversation
  (categories with counts/sizes, rule control, preview list, Clean
  button, progress, summary).
- Package version ordering caveat: package versions have no guaranteed
  semantic ordering — use created dates from the API.
- Edge cases: repos with zero items, empty accounts, tokens lacking
  scopes (show a clear error telling the user which scope is missing),
  packages with >5000 public downloads that GitHub refuses to delete
  (report as skipped).
