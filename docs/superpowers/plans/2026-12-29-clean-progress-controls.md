# Clean Progress and Controls Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make long cleans observable and cooperatively controllable, with optional confirmation before each safe cleanup unit.

**Architecture:** Revalidate once on the server, group the resulting server-owned actions into safe units, then stream a single clean session. A same-origin control endpoint carries pause, resume, stop, confirm, and skip decisions; the browser renders phase/progress/results and never authorizes an unconfirmed unit.

**Tech Stack:** Node ESM built-ins, vanilla browser JavaScript/CSS, HTTP NDJSON, `node:test`.

**Spec:** `docs/superpowers/specs/2026-12-29-clean-progress-controls-design.md`

## Global Constraints

- The first-run cap stays at 25 actions unless the user explicitly lifts it.
- The server re-scans and reselects before executing any deletion.
- A release and its tag are one confirmation/control unit; releases sharing a deletable tag are grouped together.
- All artifacts from one workflow run are one confirmation/control unit.
- Packages, workflow runs, and caches are individual confirmation/control units.
- Pause and Stop never claim to cancel or undo an in-flight GitHub request.
- No live GitHub delete is run during implementation or tests.

## Review Focus

- Cap rejection: no stream session or GitHub mutation starts; the UI makes clear the rejected attempt did nothing. Test in Task 2.
- Stop during re-scan: no deletion starts after revalidation finishes. Test in Task 2.
- Pause/Stop during an active release/tag or artifact-set unit: finish the current unit before holding/stopping. Test in Tasks 1–2.
- Rejected, stale, duplicate, or cross-origin control messages: cannot authorize a unit or continue a clean. Test in Task 2.
- Partial failure within an artifact set: report each file result, do not claim rollback, and do not begin another unit before the current set is settled. Test in Tasks 1–2.
- Browser disconnect: request stop before any later unit begins. Test in Task 2.
- Long/hostile labels: progress and confirmation UI escapes text and clamps visual progress to 0–100%. Test in Task 3.

---

### Task 1: Safe units and unit-level execution

**Files:**
- Modify: `lib/clean.js`
- Modify: `lib/execute.js`
- Modify: `tests/select.test.js`
- Modify: `tests/execute.test.js`

**Interfaces:**
- Produces `groupActionsIntoUnits(actions)`, grouping server-revalidated action objects into ordered units `{ id, kind, repo, label, actions }`. `id` is a unit ordinal scoped to one job. Artifact actions include run identity so artifacts from the same repo/run group together; orphan artifacts each form their own unit.
- Produces `executeCleanUnits(client, units, { authorizeUnit, onProgress, log, minDelay, retryDelays })`. `authorizeUnit(unit)` resolves to `"confirm"`, `"skip"`, or `"stop"`; execution and progress settle one complete unit at a time.
- Preserves `executeClean` behavior for existing callers/tests unless it can be safely implemented as a thin adapter.

- [x] **Step 1: Write failing grouping tests**: a release with a tag is one unit; releases sharing a deletable tag are grouped together; artifacts from one repo/run are one unit; different runs/repos and orphan artifacts are separate; package/run/cache actions each form one unit.
- [x] **Step 2: Run** `node --test tests/select.test.js`; expect failure because unit grouping is absent.
- [x] **Step 3: Implement** server action metadata and `groupActionsIntoUnits` in `lib/clean.js`, grouping only from fresh server-selected actions.
- [x] **Step 4: Write failing executor tests**: skip makes no GitHub call; stop authorizes no later unit; confirmed release deletes the release then its tag before settling; a confirmed artifact-set unit attempts all its artifacts and reports per-file outcomes before progress advances.
- [x] **Step 5: Run** `node --test tests/execute.test.js`; expect the new cases to fail before implementation.
- [x] **Step 6: Implement** unit-level execution in `lib/execute.js`, preserving fail-closed audit logging, retry behavior, and existing per-operation results.
- [x] **Step 7: Run** `node --test tests/select.test.js tests/execute.test.js`; expect all tests PASS.
- [x] **Step 8: Commit** as `feat: execute cleanup in safe units`.

### Task 2: Streamed clean-session control API

**Files:**
- Modify: `index.js`
- Modify: `tests/api.test.js`

**Interfaces:**
- `POST /api/clean` accepts the current `{ actions, liftCap }` plus optional boolean `confirmEach`, then streams NDJSON events:
  - `{ type: "phase", jobId, phase: "rechecking"|"ready"|"deleting", message, label?, totalUnits? }`
  - `{ type: "confirmation", jobId, unitId, index, total, kind, repo, label, itemLabels }`
  - `{ type: "progress", jobId, done, total, label, outcomes }`
  - `{ type: "paused"|"stopping", jobId, message }`
  - `{ type: "fatal", jobId, error }`
  - `{ type: "summary", jobId, completed, totalUnits, deleted, skipped, failed, rejected, unitResults, notStarted, stopped }`
- `POST /api/clean/control` accepts same-origin JSON `{ jobId, command, unitId? }`, where command is `pause`, `resume`, `stop`, `confirm`, or `skip`. It responds with JSON success/error and only controls the matching active session.
- The server creates a fresh unpredictable job ID, permits only one active clean, and never accepts client-provided replacement action objects through the control endpoint.
- A `confirm` or `skip` decision must match the one unit currently awaiting confirmation; duplicate, stale, or out-of-order decisions are rejected.

- [x] **Step 1: Write failing API tests** for the recheck phase arriving before scan completion; cap rejection yielding no progress/deletion; confirmed unit executing only after `confirm`; `skip` making no delete; `stop` during recheck preventing all deletes; pause/resume holding before the next unit; cross-origin and stale/wrong-unit controls being rejected; stream disconnect stopping later units.
- [x] **Step 2: Run** `node --test tests/api.test.js`; verify the new tests fail against the current endpoint.
- [x] **Step 3: Implement** an active clean-session state machine in `index.js`; send headers and a “Rechecking current GitHub state — no deletions yet” phase before the fresh scan; group only server-confirmed actions; await unit decisions and pause/resume; finish or stop with an explicit summary.
- [x] **Step 4: Preserve** the existing cap, same-origin JSON checks, action-shape validation, server revalidation, audit fail-closed behavior, and single-clean lock.
- [x] **Step 5: Run** `node --test tests/api.test.js tests/execute.test.js tests/select.test.js`; expect all tests PASS using fake scan/client dependencies only.
- [x] **Step 6: Commit** as `feat: add streamed clean session controls`.

### Task 3: Progress panel, confirmation option, and controls

**Files:**
- Create: `public/clean-progress.js`
- Modify: `public/app.js`
- Modify: `public/style.css`
- Modify: `tests/api.test.js`
- Create or modify: `tests/clean-progress.test.js`

**Interfaces:**
- `renderCleanProgress(state)` returns safe HTML for current phase, progress, unit confirmation, pause/resume/stop buttons, and final per-unit results.
- The dashboard sends `confirmEach` in the clean request. It posts control commands to `/api/clean/control` using the active `jobId` and `unitId`.
- Progress uses safe-unit counts and bounded percentages; labels are escaped.

- [x] **Step 1: Write failing renderer tests** for preflight copy that explicitly says no deletes yet; bounded progress; escaped labels; confirmation buttons with safe-unit details; paused/resume state; stopped and final summaries with per-unit failures.
- [x] **Step 2: Run** `node --test tests/clean-progress.test.js`; expect failure because the renderer is absent.
- [x] **Step 3: Implement** the pure renderer in `public/clean-progress.js`.
- [x] **Step 4: Write failing dashboard/API integration checks** for the opt-in “Confirm each cleanup unit” setting being sent, command buttons targeting the active session, and the module route being served.
- [x] **Step 5: Implement** event handling in `public/app.js` and responsive progress/confirmation styling in `public/style.css`. Keep per-unit confirmation unchecked by default and scoped to the current Clean attempt. On a cap rejection, show that no deletion occurred; checking the lift-cap checkbox should make the next step clear.
- [x] **Step 6: Run** syntax checks and the full local suite: `node --check index.js`, `node --check public/app.js`, `node --check public/clean-progress.js`, and `node --test tests/*.test.js`; expect all tests PASS.
- [x] **Step 7: Verify** `/clean-progress.js` is served and the active local server can serve the updated app assets. Do not start a live clean or call a real GitHub delete.
- [x] **Step 8: Commit** as `feat: show clean progress and per-unit controls`.
