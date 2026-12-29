import test from "node:test";
import assert from "node:assert/strict";
import {
  renderCleanProgress,
  unitResultStatus,
} from "../public/clean-progress.js";

test("recheck phase explicitly says no deletes have happened yet", () => {
  const html = renderCleanProgress({
    running: true,
    phase: "rechecking",
    message: "Rechecking current GitHub state — no deletions yet.",
    done: 0,
    total: 0,
  });
  assert.match(html, /Rechecking current GitHub state/);
  assert.match(html, /no deletions yet/i);
  assert.match(html, /clean-progress__indeterminate/);
  assert.match(html, /role="progressbar"/);
});

test("progress percent is clamped between zero and one hundred", () => {
  const complete = renderCleanProgress({
    running: true,
    phase: "running",
    message: "Cleaning units",
    done: 9,
    total: 4,
  });
  assert.match(complete, /width:100%/);

  const empty = renderCleanProgress({
    running: true,
    phase: "running",
    message: "Cleaning units",
    done: -3,
    total: 4,
  });
  assert.match(empty, /width:0%/);
});

test("confirmation prompt escapes labels and exposes confirm, skip, and stop", () => {
  const html = renderCleanProgress({
    running: true,
    phase: "running",
    message: "Waiting for your decision",
    done: 0,
    total: 2,
    waitingUnit: {
      unitId: "unit-1",
      kind: "artifact-set",
      repo: "u/repo",
      label: '<img src=x onerror="bad()">',
      itemLabels: ["<script>bad()</script>", "coverage.zip"],
    },
  });
  assert.match(html, /&lt;img src=x onerror=&quot;bad\(\)&quot;&gt;/);
  assert.match(html, /&lt;script&gt;bad\(\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<img src=x|<script>bad/);
  assert.match(html, /data-clean-command="confirm"/);
  assert.match(html, /data-clean-command="skip"/);
  assert.match(html, /data-clean-command="stop"/);
  assert.match(html, /workflow artifact set/);
});

test("paused progress offers resume while retaining stop control", () => {
  const html = renderCleanProgress({
    running: true,
    phase: "paused",
    message: "Paused before the next cleanup unit.",
    paused: true,
    done: 1,
    total: 3,
  });
  assert.match(html, /Paused before the next cleanup unit/);
  assert.match(html, /data-clean-command="resume"/);
  assert.match(html, /data-clean-command="stop"/);
  assert.doesNotMatch(html, /data-clean-command="pause"/);
});

test("stopped summary distinguishes completed work, failures, and not-started units", () => {
  const html = renderCleanProgress({
    running: false,
    phase: "finished",
    summary: {
      stopped: true,
      completed: 1,
      totalUnits: 3,
      deleted: 1,
      skipped: [],
      failed: [{ action: { label: "pkg@2" }, error: "permission denied" }],
      rejected: [],
      notStarted: [{ unitId: "unit-3", label: "cache-key" }],
      unitResults: [{
        unitId: "unit-1",
        kind: "release",
        label: "v1",
        status: "partial",
        outcomes: [
          { kind: "release", label: "v1", status: "deleted" },
          { kind: "tag", label: "tag v1", status: "failed", error: "permission denied" },
        ],
      }],
    },
  });
  assert.match(html, /Stopped safely/);
  assert.match(html, /1 deleted/);
  assert.match(html, /permission denied/);
  assert.match(html, /not started/i);
  assert.match(html, /cache-key/);
});

test("fatal state warns when the current safe unit may have partially completed", () => {
  const html = renderCleanProgress({
    running: false,
    phase: "finished",
    error: "Audit log failed",
    mayHavePartialUnit: true,
    message: "The current safe unit may be incomplete; check GitHub state before trying again.",
    done: 0,
    total: 2,
  });
  assert.match(html, /Audit log failed/);
  assert.match(html, /current unit may be partially complete/i);
  assert.match(html, /cannot be undone/i);
});

test("live unit status reflects skipped and not-attempted outcomes", () => {
  assert.equal(
    unitResultStatus([
      { status: "skipped" },
      { status: "not-attempted" },
    ]),
    "skipped",
  );
  assert.equal(
    unitResultStatus([
      { status: "deleted" },
      { status: "skipped" },
    ]),
    "partial",
  );
  assert.equal(
    unitResultStatus([
      { status: "deleted" },
      { status: "not-attempted" },
    ]),
    "partial",
  );
  assert.equal(unitResultStatus([{ status: "failed" }]), "failed");
  assert.equal(
    unitResultStatus([
      { status: "deleted" },
      { status: "failed" },
    ]),
    "partial",
  );
  assert.equal(
    unitResultStatus([
      { status: "deleted" },
      { status: "deleted" },
    ]),
    "deleted",
  );
});
