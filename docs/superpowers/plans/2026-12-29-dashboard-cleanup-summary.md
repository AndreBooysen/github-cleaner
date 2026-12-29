# Dashboard Cleanup Summary Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a top-of-dashboard summary of the exact selected cleanup candidates and known artifact bytes.

**Architecture:** Add pure summary calculations beside the shared UI selection model, then render the resulting counts and simple CSS bars above the existing Clean panel. All calculations reuse the current marked view and action builder; no deletion logic changes.

**Tech Stack:** Node 24 ESM, vanilla browser JavaScript, CSS, built-in `node:test`.

**Spec:** `docs/superpowers/specs/2026-12-29-dashboard-cleanup-summary-design.md`

## Global Constraints

- No new runtime dependencies or historical snapshot storage.
- Candidate counts must derive from the same marked view as the Clean preview.
- Artifact bytes are only a known partial view of the shared 500 MB pool; private package sizes are unavailable.
- Cache bytes use a separate allowance; release assets do not count toward the shared pool.
- The summary is informational and must not initiate any GitHub mutation.

## Review Focus

- All categories unchecked → zero candidates and zero selected artifact bytes.
- Category keep-N changes → summary counts stay in sync with item markers and Clean action count.
- Missing/zero artifact sizes → bars remain valid and show zero rather than NaN.
- Long repository names and large byte values → bars/labels remain bounded and readable.
- Partial package listing → summary still indicates the scan warning and never implies package-size completeness.

---

### Task 1: Summary model and tests

**Files:**
- Modify: `public/selection.js`
- Create: `tests/dashboard-summary.test.js`

**Interfaces:**
- Consumes: `markData(data, settings)` and `buildActions(markedData, settings)`.
- Produces: `buildSummary(markedData, settings)` returning:
  `{ candidateCount, categories: [{key, count}], artifactBytesTotal, artifactBytesSelected, artifactBytesByRepo: [{repo, bytes}] (top 5), otherArtifactBytes, packageListingIncomplete }`.

- [x] **Step 1: Write failing tests** for all categories/count parity; selected artifact bytes and per-repo grouping; all-off settings; missing sizes; top-five repo ranking plus remainder; package listing errors setting `packageListingIncomplete`.
- [x] **Step 2: Run** `node --test tests/dashboard-summary.test.js`; expect failure because `buildSummary` is absent.
- [x] **Step 3: Implement** the pure `buildSummary` function using `markData` and `buildActions`, with zero-safe byte totals and descending repo-byte order.
- [x] **Step 4: Run** `node --test tests/dashboard-summary.test.js`; expect PASS.
- [x] **Step 5: Commit** as `feat: calculate cleanup dashboard summary`.

### Task 2: Dashboard summary UI

**Files:**
- Modify: `public/app.js`
- Modify: `public/index.html`
- Modify: `index.js` only if a new module route is needed.

**Interfaces:**
- Consumes: `buildSummary` output and existing marked view.
- Produces: top cards for candidate count and known artifact bytes; horizontal category bars; selected artifact bytes by top repositories plus remainder; explicit caveat text.

- [x] **Step 1: Render** the summary above the existing Clean panel using semantic HTML and bounded CSS-width bars; no chart library.
- [x] **Step 2: Verify** toggles and keep-N changes rerender both summary and item preview from the same `markData` result; add a static route only if the model is in a separate module.
- [x] **Step 3: Run** syntax checks and the full local suite: `node --test tests/*.test.js`; expect all tests PASS.
- [x] **Step 4: Commit** as `feat: show cleanup summary and artifact recovery bars`.
