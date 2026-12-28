# GitHub Cleaner — Delete Phase Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add the clean phase — per-category rules, preview selection, one-press deletion with tag cleanup, audit log and failure reporting.

**Architecture:** Pure selection logic (`lib/clean.js`) turns the scan + per-category settings into an explicit action list; the UI shows the WYSIWYG preview and posts that exact list to `POST /api/clean`; the server executes actions sequentially against the GitHub API with throttling/retry and appends every outcome to a JSONL audit log.

**Tech Stack:** Node 24, zero runtime dependencies, `node:test` for tests.

**Spec:** `docs/superpowers/specs/2026-12-28-github-cleaner-design.md`

## Global Constraints

- Node 24 ESM, no new runtime dependencies; tests use the built-in `node:test`.
- Keep-latest N is configurable **per category** (releases, packages, artifacts, workflow runs); UI minimum N = 1.
- Workflow-run N applies **per workflow name**.
- Caches: delete all when the category is enabled.
- Deleting a release also deletes its git tag ref — except tags still referenced by a kept release. Draft releases create no tag ref, so their tag step is skipped (a 404 on tag delete is treated as success).
- Never the latest N of anything; per-category checkboxes all default ON.
- Server binds 127.0.0.1 only; every delete outcome is appended to `deleted-YYYY-MM-DD.jsonl` in the project root.

## Review Focus

- Tag shared between a deleted and a kept release → must not be deleted (Task 1 test).
- Two deleted releases sharing one tag → exactly one tag action (Task 1 test).
- Draft release → no tag action, and a 404 tag delete is tolerated (Task 2 test).
- Public package version with >5000 downloads → GitHub 403 must surface as *skipped*, not stop the run (Task 2 test).
- GitHub 403/429 secondary rate limit mid-burst → retry twice with backoff, then record and continue (Task 2 test).

---

### Task 1: Selection logic

**Files:**
- Create: `lib/clean.js` (selection half)
- Create: `tests/select.test.js`

**Interfaces:**
- Consumes: scan shape from `lib/scan.js` (`repos[].releases[].{id, tag, draft}`, `repos[].workflowRuns[].{id, name}`, `repos[].artifacts[].{id}`, `repos[].caches[].{id}`, `packages[].{name, type, versions[].{id}}`).
- Produces: `selectDeletions(scan, opts)` → ordered array of actions:
  - `{ kind: "release", repo: fullName, id, tag: tag|null, label }`
  - `{ kind: "run", repo, id, label }`
  - `{ kind: "artifact", repo, id, label }`
  - `{ kind: "cache", repo, id, label }`
  - `{ kind: "package", type, name, versionId, label }`
  - `opts = { releases: N, packages: N, artifacts: N, runs: N, caches: boolean }`; a zero/false value disables the category.

- [ ] **Step 1: Write the failing tests** in `tests/select.test.js` using `node:test` + `assert`:
  1. keeps latest 3 releases, deletes older (lists are date-sorted desc by scan)
  2. keeps latest 3 runs **per workflow name** (fixture repo with two workflows × 4 runs each → 2 deleted, 6 kept)
  3. deletes all caches when `caches: true`, none when `false`
  4. package versions: keeps latest N per package
  5. a tag referenced by a kept release is never selected for deletion
  6. two deleted releases sharing one tag produce exactly one tag-carrying release action pair resolved at execution (assert: tag appears on both release actions; executor dedupe covered in Task 2)

- [ ] **Step 2: Run `node --test tests/select.test.js`** — expect FAIL (module missing).

- [ ] **Step 3: Implement `selectDeletions`** — pure function; iterate categories in a fixed order (releases, packages, artifacts, runs, caches); runs grouped by `name` preserving scan order.

- [ ] **Step 4: Run tests** — expect PASS.

- [ ] **Step 5: Commit** — `feat: deletion selection logic with per-category keep-N`

### Task 2: Executor + audit log

**Files:**
- Create: `lib/execute.js`
- Create: `tests/execute.test.js`

**Interfaces:**
- Consumes: `GitHubClient` (`request(path, {method})`), actions from Task 1.
- Produces: `executeClean(client, actions, { onProgress, log })` → `{ deleted, failed: [{action, error}], skipped: [{action, reason}] }`. `onProgress(done, total, action)` per attempt; `log(entry)` receives one JSONL-ready object per outcome.

- [ ] **Step 1: Write failing tests** with a fake client recording calls:
  1. release success → followed by `DELETE /repos/{o}/{r}/git/refs/tags/{tag}`
  2. release failure → no tag delete, recorded in `failed`, run continues
  3. draft release (tag `null`) → no tag call
  4. package version 403 → `skipped` with reason, next action still runs
  5. 403 then success on retry (fake client fails first call) → counted as deleted
  6. duplicate tag ref across two release actions → only one tag DELETE issued

- [ ] **Step 2: Run `node --test tests/execute.test.js`** — expect FAIL.

- [ ] **Step 3: Implement `executeClean`** — sequential execution, 250 ms delay between GitHub calls; endpoints: `DELETE /repos/{o}/{r}/releases/{id}`, `DELETE /repos/{o}/{r}/git/refs/tags/{encodeURIComponent(tag)}`, `DELETE /user/packages/{type}/{name}/versions/{versionId}`, `DELETE /repos/{o}/{r}/actions/artifacts/{id}`, `DELETE /repos/{o}/{r}/actions/runs/{id}`, `DELETE /repos/{o}/{r}/actions/caches/{id}`; retry up to 2 times on 403/429 with 5 s / 15 s backoff; 404 on tag delete counts as success; audit entries `{ts, kind, repo, id, label, status: "deleted"|"failed"|"skipped", error?}`.

- [ ] **Step 4: Run both test files** — expect PASS.

- [ ] **Step 5: Commit** — `feat: sequential delete executor with retry, tag cleanup and audit log`

### Task 3: `/api/clean` endpoint (double-key validation)

**Files:**
- Modify: `index.js`
- Create: `tests/api.test.js`

**Interfaces:**
- Consumes: `selectDeletions`, `executeClean`, token handling already in `index.js`.
- Produces: `POST /api/clean` body `{ actions: [...] }` → `{ summary }`.

- [ ] **Step 1: Write failing tests** — server on port 0 with a stubbed client: valid minimal action list returns 200 + summary; unknown `kind` returns 400; >2000 actions returns 400; an action NOT present in the server's fresh `selectDeletions(scan, same-options)` result is skipped, not executed (double-key rule).

- [ ] **Step 2: Run `node --test tests/api.test.js`** — expect FAIL.

- [ ] **Step 3: Implement** — validate shape; re-scan via `scanAccount` and re-run `selectDeletions` with the options implied by the action list (categories present + their N encoded per action); intersect client list with server list; execute only the intersection; report skipped items with reason "not confirmed by server re-check"; appendFileSync audit writer (`deleted-YYYY-MM-DD.jsonl` in project root); return summary.

- [ ] **Step 4: Run all tests** (`node --test tests/`) — expect PASS.

- [ ] **Step 5: Commit** — `feat: POST /api/clean with double-key validation and audit log`

### Task 4: Clean UI

**Files:**
- Modify: `public/app.js`, `public/index.html`

**Interfaces:**
- Consumes: scan data already rendered; `POST /api/clean`.
- Produces: per-category control state `{ releases, packages, artifacts, runs, caches }` (enabled + N), WYSIWYG re-marking, confirm-then-execute flow, progress line, summary + rescan.

- [ ] **Step 1: Implement** — add a Clean panel above the repo list: per-category checkbox + N input (min 1, default 3; caches checkbox only), "Apply" re-renders keep/delete markers using per-category N (runs grouped per workflow); selected counts update; `Clean` button → `confirm()` with totals → POST explicit action list built from the marked items → progress spinner → summary (`X deleted, Y skipped, Z failed` + failures listed) → offer Rescan.

- [ ] **Step 2: Verify in browser** — dashboard renders the panel; unchecking a category marks nothing in it; changing N re-marks; confirm dialog shows the same totals as the preview.

- [ ] **Step 3: Commit** — `feat: clean panel with per-category controls, confirmation and progress`

### Task 5: Live end-to-end test

- [ ] **Step 1: Run** `pnpm start`, connect the real token in the browser.
- [ ] **Step 2:** Scan a real account; verify counts/sizes against github.com.
- [ ] **Step 3:** On a low-risk repo, lower N to 1 and clean one category (releases) — verify release + tag gone on github.com, audit log written.
- [ ] **First-run cap:** the server refuses to execute more than 25 delete actions per Clean press while a config flag `firstRunCap` is true (default true; UI shows "first-run safety cap active — 25 of X selected"); a checkbox "I've verified the preview, lift the cap" disables it for subsequent runs. (Task 3 test: >25 actions with cap on → 400 with message.)
- [ ] **Step 4: Commit** any fixes — `fix: live-test corrections`
