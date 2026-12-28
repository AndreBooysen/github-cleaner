import test from "node:test";
import assert from "node:assert/strict";
import { executeClean, executeCleanUnits } from "../lib/execute.js";

const OPTS = { minDelay: 0, retryDelays: [0, 0] };

function err(status, msg = "") {
  const e = new Error(`GitHub ${status}: ${msg}`);
  e.status = status;
  return e;
}

function fakeClient(script = {}) {
  const calls = [];
  return {
    calls,
    async request(path, { method = "GET" } = {}) {
      const entry = `${method} ${path}`;
      calls.push(entry);
      const rule = script[path];
      if (rule) {
        const nth = calls.filter((c) => c === entry).length;
        const behavior = typeof rule === "function" ? rule(nth) : rule;
        if (behavior) throw err(behavior.status, behavior.msg);
      }
    },
  };
}

const rel = (id, tag) => ({ kind: "release", repo: "u/repo", id, tag, label: tag ?? String(id) });

test("release success is followed by deleting its tag ref", async () => {
  const c = fakeClient();
  const s = await executeClean(c, [rel(1, "v1")], OPTS);
  assert.deepEqual(c.calls, [
    "DELETE /repos/u/repo/releases/1",
    "DELETE /repos/u/repo/git/refs/tags/v1",
  ]);
  assert.equal(s.deleted, 1);
});

test("failed release deletes no tag and the run continues", async () => {
  const c = fakeClient({
    "/repos/u/repo/releases/1": { status: 422, msg: "boom" },
  });
  const s = await executeClean(c, [rel(1, "v1"), rel(2, "v2")], OPTS);
  assert.equal(s.deleted, 1);
  assert.equal(s.failed.length, 1);
  assert.ok(!c.calls.some((x) => x.includes("tags/v1")), "no tag for failed release");
  assert.ok(c.calls.some((x) => x.includes("tags/v2")), "tag of successful release still deleted");
});

test("draft release (no tag) triggers no tag call", async () => {
  const c = fakeClient();
  await executeClean(c, [rel(1, null)], OPTS);
  assert.ok(!c.calls.some((x) => x.includes("git/refs")));
});

test("package version GitHub refuses (>5000 downloads) is skipped, run continues", async () => {
  const c = fakeClient({
    "/user/packages/npm/pkg/versions/9": { status: 403, msg: "version has more than 5000 downloads" },
  });
  const pkg = { kind: "package", type: "npm", name: "pkg", org: null, versionId: 9, label: "pkg" };
  const s = await executeClean(c, [pkg, rel(2, "v2")], OPTS);
  assert.equal(s.skipped.length, 1);
  assert.equal(s.failed.length, 0);
  assert.ok(c.calls.some((x) => x.includes("releases/2")), "next action still ran");
});

test("429 is retried and then succeeds", async () => {
  const c = fakeClient({
    "/repos/u/repo/releases/1": (n) => (n === 1 ? { status: 429, msg: "rate limit" } : null),
  });
  const s = await executeClean(c, [rel(1, "v1")], OPTS);
  assert.equal(s.deleted, 1);
  assert.equal(s.failed.length, 0);
  assert.equal(c.calls.filter((x) => x.includes("releases/1")).length, 2);
});

test("duplicate tag refs are deleted only once", async () => {
  const c = fakeClient();
  await executeClean(c, [rel(1, "dup"), rel(2, "dup")], OPTS);
  assert.equal(c.calls.filter((x) => x.includes("tags/dup")).length, 1);
});

test("tag delete is retried on 429 and then succeeds", async () => {
  const c = fakeClient({
    "/repos/u/repo/git/refs/tags/v1": (n) => (n === 1 ? { status: 429, msg: "rate limit" } : null),
  });
  const s = await executeClean(c, [rel(1, "v1")], OPTS);
  assert.equal(s.deleted, 1);
  assert.equal(s.failed.length, 0);
  assert.equal(c.calls.filter((x) => x.includes("tags/v1")).length, 2);
});

test("log callback receives one audit entry per outcome", async () => {
  const c = fakeClient({
    "/repos/u/repo/releases/2": { status: 422, msg: "boom" },
  });
  const entries = [];
  await executeClean(c, [rel(1, "v1"), rel(2, "v2")], { ...OPTS, log: (e) => entries.push(e) });
  assert.deepEqual(entries.map((e) => e.status), [
    "starting", "deleted", "starting", "deleted", "starting", "failed",
  ]);
});

test("audit failure before a delete stops the clean before any GitHub call", async () => {
  const c = fakeClient();
  await assert.rejects(
    executeClean(c, [rel(1, "v1"), rel(2, "v2")], {
      ...OPTS,
      log() {
        throw new Error("disk full");
      },
    }),
    /audit log/i,
  );
  assert.equal(c.calls.length, 0);
});

test("audit failure after a delete stops later actions", async () => {
  const c = fakeClient();
  let logCalls = 0;
  await assert.rejects(
    executeClean(c, [rel(1, "v1"), rel(2, "v2")], {
      ...OPTS,
      log() {
        if (++logCalls === 2) throw new Error("disk full");
      },
    }),
    /audit log/i,
  );
  assert.deepEqual(c.calls, ["DELETE /repos/u/repo/releases/1"]);
});

test("skipping a safe unit makes no GitHub calls and records the skip", async () => {
  const c = fakeClient();
  const unit = {
    id: "unit-1",
    kind: "cache",
    repo: "u/repo",
    label: "cache-key",
    actions: [{ kind: "cache", repo: "u/repo", id: 8, label: "cache-key" }],
  };
  const summary = await executeCleanUnits(c, [unit], {
    ...OPTS,
    authorizeUnit: async () => "skip",
  });
  assert.deepEqual(c.calls, []);
  assert.equal(summary.skipped.length, 1);
  assert.equal(summary.unitResults[0].status, "skipped");
});

test("a unit whose only delete is already gone is summarized as skipped", async () => {
  const c = fakeClient({
    "/repos/u/repo/actions/caches/9": { status: 404, msg: "not found" },
  });
  const unit = {
    id: "unit-1",
    kind: "cache",
    repo: "u/repo",
    label: "cache-key",
    actions: [{ kind: "cache", repo: "u/repo", id: 9, label: "cache-key" }],
  };
  const summary = await executeCleanUnits(c, [unit], {
    ...OPTS,
    authorizeUnit: async () => "confirm",
  });
  assert.equal(summary.skipped.length, 1);
  assert.equal(summary.unitResults[0].status, "skipped");
});

test("stop authorization prevents all later units from starting", async () => {
  const c = fakeClient();
  let authorized = 0;
  const units = [1, 2, 3].map((id) => ({
    id: `unit-${id}`,
    kind: "cache",
    repo: "u/repo",
    label: `cache-${id}`,
    actions: [{ kind: "cache", repo: "u/repo", id, label: `cache-${id}` }],
  }));
  const summary = await executeCleanUnits(c, units, {
    ...OPTS,
    authorizeUnit: async () => (++authorized === 1 ? "confirm" : "stop"),
  });
  assert.deepEqual(c.calls, ["DELETE /repos/u/repo/actions/caches/1"]);
  assert.equal(authorized, 2);
  assert.equal(summary.stopped, true);
  assert.equal(summary.unitResults.length, 1);
});

test("release and tag both finish before the safe unit reports progress", async () => {
  const c = fakeClient();
  const progress = [];
  await executeCleanUnits(
    c,
    [{
      id: "unit-1",
      kind: "release",
      repo: "u/repo",
      label: "v1",
      actions: [rel(1, "v1")],
    }],
    {
      ...OPTS,
      authorizeUnit: async () => "confirm",
      onProgress: (done, total, unit, outcomes) =>
        progress.push({ done, total, unit, outcomes, calls: [...c.calls] }),
    },
  );
  assert.deepEqual(c.calls, [
    "DELETE /repos/u/repo/releases/1",
    "DELETE /repos/u/repo/git/refs/tags/v1",
  ]);
  assert.equal(progress.length, 1);
  assert.deepEqual(progress[0].calls, c.calls);
});

test("shared release tag is deleted only after every release in the unit succeeds", async () => {
  const c = fakeClient({
    "/repos/u/repo/releases/1": { status: 422, msg: "release remains" },
  });
  const summary = await executeCleanUnits(
    c,
    [{
      id: "unit-1",
      kind: "release-set",
      repo: "u/repo",
      label: "2 releases sharing tag shared",
      actions: [rel(2, "shared"), rel(1, "shared")],
    }],
    { ...OPTS, authorizeUnit: async () => "confirm" },
  );
  assert.deepEqual(c.calls, [
    "DELETE /repos/u/repo/releases/2",
    "DELETE /repos/u/repo/releases/1",
  ]);
  assert.equal(summary.failed.length, 1);
  assert.equal(summary.unitResults[0].status, "partial");
});

test("an artifact set reports all per-file outcomes before advancing progress", async () => {
  const c = fakeClient({
    "/repos/u/repo/actions/artifacts/71": { status: 500, msg: "temporary failure" },
  });
  let progressSnapshot;
  const summary = await executeCleanUnits(
    c,
    [{
      id: "unit-1",
      kind: "artifact-set",
      repo: "u/repo",
      label: "run #7 — 2 artifacts",
      actions: [
        { kind: "artifact", repo: "u/repo", id: 71, label: "logs.zip" },
        { kind: "artifact", repo: "u/repo", id: 72, label: "coverage.zip" },
      ],
    }],
    {
      ...OPTS,
      authorizeUnit: async () => "confirm",
      onProgress: (done, total, unit, outcomes) => {
        progressSnapshot = { done, total, unit, outcomes, calls: [...c.calls] };
      },
    },
  );
  assert.deepEqual(c.calls, [
    "DELETE /repos/u/repo/actions/artifacts/71",
    "DELETE /repos/u/repo/actions/artifacts/72",
  ]);
  assert.equal(summary.failed.length, 1);
  assert.deepEqual(
    progressSnapshot.outcomes.map((outcome) => outcome.status),
    ["failed", "deleted"],
  );
  assert.equal(progressSnapshot.calls.length, 2);
});
