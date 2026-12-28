import test from "node:test";
import assert from "node:assert/strict";
import {
  groupActionsIntoUnits,
  selectDeletions,
  validateActions,
} from "../lib/clean.js";

function mkScan({ releases = [], runs = [], artifacts = [], caches = [], packages = [] } = {}) {
  return {
    accounts: [
      {
        login: "u",
        org: false,
        repos: releases.length || runs.length || artifacts.length || caches.length
          ? [{ fullName: "u/repo", releases, workflowRuns: runs, artifacts, caches }]
          : [],
        packages,
      },
    ],
  };
}

test("keeps latest N releases, deletes older ones with their tags", () => {
  const scan = mkScan({
    releases: [
      { id: 5, tag: "t5", name: "v5" },
      { id: 4, tag: "t4", name: "v4" },
      { id: 3, tag: "t3", name: "v3" },
      { id: 2, tag: "t2", name: "v2" },
      { id: 1, tag: "t1", name: "v1" },
    ],
  });
  const actions = selectDeletions(scan, { releases: 3 });
  assert.deepEqual(
    actions.map((a) => [a.kind, a.id, a.tag, a.repo]),
    [
      ["release", 2, "t2", "u/repo"],
      ["release", 1, "t1", "u/repo"],
    ],
  );
});

test("never selects a tag referenced by a kept release", () => {
  const scan = mkScan({
    releases: [
      { id: 3, tag: "shared", name: "v3" },
      { id: 2, tag: "t2", name: "v2" },
      { id: 1, tag: "shared", name: "v1" },
    ],
  });
  const actions = selectDeletions(scan, { releases: 2 });
  assert.equal(actions.length, 1);
  assert.equal(actions[0].id, 1);
  assert.equal(actions[0].tag, null, "tag shared with kept release must not be deleted");
});

test("ranks published releases by published date, not old draft creation date", () => {
  const scan = mkScan({
    releases: [
      { id: 3, tag: "v3", createdAt: "2025-01-03T00:00:00Z", publishedAt: "2025-01-03T00:00:00Z" },
      { id: 2, tag: "v2", createdAt: "2025-01-02T00:00:00Z", publishedAt: "2025-12-01T00:00:00Z" },
      { id: 1, tag: "v1", createdAt: "2025-01-01T00:00:00Z", publishedAt: "2025-01-01T00:00:00Z" },
    ],
  });
  assert.deepEqual(selectDeletions(scan, { releases: 1 }).map((a) => a.id), [3, 1]);
});

test("keeps latest N workflow runs per workflow name", () => {
  const scan = mkScan({
    runs: [
      { id: 4, name: "CI" },
      { id: 3, name: "CI" },
      { id: 2, name: "CI" },
      { id: 1, name: "CI" },
      { id: 8, name: "Deploy" },
      { id: 7, name: "Deploy" },
      { id: 6, name: "Deploy" },
      { id: 5, name: "Deploy" },
    ],
  });
  const actions = selectDeletions(scan, { runs: 3 });
  assert.deepEqual(
    actions.map((a) => [a.kind, a.id]).sort(),
    [["run", 1], ["run", 5]],
  );
});

test("keeps N separately for workflows with duplicate display names", () => {
  const scan = mkScan({
    runs: [
      { id: 4, name: "Build", workflowId: 10, path: ".github/workflows/a.yml" },
      { id: 3, name: "Build", workflowId: 10, path: ".github/workflows/a.yml" },
      { id: 2, name: "Build", workflowId: 20, path: ".github/workflows/b.yml" },
      { id: 1, name: "Build", workflowId: 20, path: ".github/workflows/b.yml" },
    ],
  });
  assert.deepEqual(
    selectDeletions(scan, { runs: 1 }).map((a) => a.id).sort(),
    [1, 3],
  );
});

test("never selects an in-progress workflow run for deletion", () => {
  const scan = mkScan({
    runs: [
      { id: 4, name: "CI", workflowId: 7, status: "completed" },
      { id: 3, name: "CI", workflowId: 7, status: "completed" },
      { id: 2, name: "CI", workflowId: 7, status: "in_progress" },
      { id: 1, name: "CI", workflowId: 7, status: "completed" },
    ],
  });
  assert.deepEqual(
    selectDeletions(scan, { runs: 1 }).map((a) => a.id),
    [3, 1],
  );
});

test("deletes all caches when enabled, none when disabled", () => {
  const scan = mkScan({ caches: [{ id: 1 }, { id: 2 }] });
  assert.equal(selectDeletions(scan, { caches: true }).length, 2);
  assert.equal(selectDeletions(scan, { caches: false }).length, 0);
});

test("keeps latest N package versions per package", () => {
  const scan = mkScan({
    packages: [
      {
        name: "pkg",
        type: "npm",
        org: null,
        versions: [
          { id: 4, version: "1.3" },
          { id: 3, version: "1.2" },
          { id: 2, version: "1.1" },
          { id: 1, version: "1.0" },
        ],
      },
    ],
  });
  const actions = selectDeletions(scan, { packages: 3 });
  assert.deepEqual(actions, [
    { kind: "package", type: "npm", name: "pkg", org: null, versionId: 1, label: "pkg@1.0" },
  ]);
});

test("keeps whole artifact sets of latest N runs, never splits a set", () => {
  const scan = mkScan({
    artifacts: [
      { id: 11, runId: 100, runName: "r3", name: "a11" },
      { id: 10, runId: 90, runName: "r2", name: "a10" },
      { id: 9, runId: 90, runName: "r2", name: "a9" },
      { id: 8, runId: 80, runName: "r1", name: "a8" },
      { id: 7, runId: 80, runName: "r1", name: "a7" },
      { id: 6, runId: 80, runName: "r1", name: "a6" },
    ],
  });
  const actions = selectDeletions(scan, { artifacts: 2 });
  assert.deepEqual(actions.map((a) => a.id), [8, 7, 6], "oldest run's whole set goes");
  assert.deepEqual(
    actions.map((action) => [action.runId, action.runName]),
    [[80, "r1"], [80, "r1"], [80, "r1"]],
  );
});

test("zero/false disables a category", () => {
  const scan = mkScan({
    releases: [{ id: 2, tag: "b" }, { id: 1, tag: "a" }],
    runs: [{ id: 1, name: "CI" }],
  });
  assert.equal(selectDeletions(scan, { releases: 0, runs: 0 }).length, 0);
});

test("two deleted releases sharing one tag both carry it (executor dedupes)", () => {
  const scan = mkScan({
    releases: [
      { id: 3, tag: "t3", name: "v3" },
      { id: 2, tag: "dup", name: "v2" },
      { id: 1, tag: "dup", name: "v1" },
    ],
  });
  const actions = selectDeletions(scan, { releases: 1 });
  assert.deepEqual(actions.map((a) => a.tag), ["dup", "dup"]);
});

test("duplicate client confirmations produce one server action", () => {
  const serverActions = [
    { kind: "release", repo: "u/repo", id: 1, tag: "v1", label: "v1" },
  ];
  const { ok, rejected } = validateActions(
    [serverActions[0], { ...serverActions[0], tag: "forged" }],
    serverActions,
  );
  assert.equal(ok.length, 1);
  assert.equal(ok[0].tag, "v1");
  assert.equal(rejected.length, 0);
});

test("groups cleanup actions into release, artifact-set, and single-item units", () => {
  const actions = [
    { kind: "release", repo: "u/repo", id: 8, tag: "v8", label: "v8" },
    { kind: "artifact", repo: "u/repo", id: 71, runId: 7, label: "logs.zip" },
    { kind: "artifact", repo: "u/repo", id: 72, runId: 7, label: "coverage.zip" },
    { kind: "artifact", repo: "u/repo", id: 61, runId: 6, label: "old.zip" },
    { kind: "artifact", repo: "u/repo", id: 50, runId: null, label: "orphan-a.zip" },
    { kind: "artifact", repo: "u/repo", id: 51, runId: null, label: "orphan-b.zip" },
    { kind: "package", org: null, type: "npm", name: "pkg", versionId: 2, label: "pkg@2" },
    { kind: "run", repo: "u/repo", id: 4, label: "CI #4" },
    { kind: "cache", repo: "u/repo", id: 3, label: "cache-key" },
  ];

  const units = groupActionsIntoUnits(actions);
  assert.deepEqual(
    units.map((unit) => [unit.kind, unit.actions.map((action) => action.id ?? action.versionId)]),
    [
      ["release", [8]],
      ["artifact-set", [71, 72]],
      ["artifact-set", [61]],
      ["artifact-set", [50]],
      ["artifact-set", [51]],
      ["package", [2]],
      ["run", [4]],
      ["cache", [3]],
    ],
  );
  assert.equal(units[0].actions[0].tag, "v8", "release carries its tag operation as one unit");
  assert.equal(units[1].repo, "u/repo");
  assert.match(units[1].label, /2 artifacts/i);
  assert.equal(new Set(units.map((unit) => unit.id)).size, units.length);
});

test("groups releases sharing one deletable tag into a single confirmation unit", () => {
  const units = groupActionsIntoUnits([
    { kind: "release", repo: "u/repo", id: 2, tag: "shared", label: "v2" },
    { kind: "release", repo: "u/repo", id: 1, tag: "shared", label: "v1" },
    { kind: "release", repo: "u/repo", id: 0, tag: "other", label: "v0" },
  ]);
  assert.deepEqual(
    units.map((unit) => [unit.kind, unit.actions.map((action) => action.id)]),
    [
      ["release-set", [2, 1]],
      ["release", [0]],
    ],
  );
  assert.match(units[0].label, /2 releases sharing tag shared/i);
});
