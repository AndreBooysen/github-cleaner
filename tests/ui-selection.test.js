import test from "node:test";
import assert from "node:assert/strict";
import { markData, buildActions } from "../public/selection.js";
import { selectDeletions } from "../lib/clean.js";

const settings = {
  releases: { on: true, n: 1 },
  packages: { on: true, n: 1 },
  artifacts: { on: true, n: 1 },
  runs: { on: true, n: 1 },
  caches: { on: true },
};

test("preview marks and action builder select the same items without mutating scan data", () => {
  const data = {
    accounts: [{
      login: "u",
      org: false,
      packages: [{
        name: "pkg", type: "npm", org: null,
        versions: [{ id: 2, version: "2" }, { id: 1, version: "1" }],
      }],
      repos: [{
        fullName: "u/repo",
        releases: [
          { id: 2, tag: "v2", name: "v2" },
          { id: 1, tag: "v1", name: "v1" },
        ],
        workflowRuns: [
          { id: 22, name: "CI", workflowId: 7, path: ".github/workflows/ci.yml" },
          { id: 21, name: "CI", workflowId: 7, path: ".github/workflows/ci.yml" },
        ],
        artifacts: [
          { id: 102, runId: 2, runName: "new", name: "new.zip" },
          { id: 101, runId: 1, runName: "old", name: "old-a.zip" },
          { id: 100, runId: 1, runName: "old", name: "old-b.zip" },
        ],
        caches: [{ id: 9, key: "cache" }],
      }],
    }],
  };
  const view = markData(data, settings);
  const actions = buildActions(view, settings);

  assert.deepEqual(
    actions.map((a) => `${a.kind}:${a.id ?? a.versionId}`).sort(),
    [
      "artifact:100", "artifact:101", "cache:9",
      "package:1", "release:1", "run:21",
    ].sort(),
  );
  assert.equal(view.accounts[0].repos[0].artifacts[1].delete, true);
  assert.equal(view.accounts[0].repos[0].artifacts[2].delete, true);
  assert.equal(data.accounts[0].repos[0].releases[1].delete, undefined);
  const serverActions = selectDeletions(data, {
    releases: 1, packages: 1, artifacts: 1, runs: 1, caches: true,
  });
  const actionId = (action) =>
    `${action.kind}:${action.repo ?? action.org ?? ""}:${action.id ?? action.versionId}`;
  assert.deepEqual(
    actions.map(actionId).sort(),
    serverActions.map(actionId).sort(),
  );
});

test("distinct workflow files with the same display name each retain N runs", () => {
  const view = markData({
    accounts: [{
      login: "u", org: false, packages: [],
      repos: [{
        fullName: "u/repo", releases: [], artifacts: [], caches: [],
        workflowRuns: [
          { id: 4, name: "Build", workflowId: 10, path: ".github/workflows/a.yml" },
          { id: 3, name: "Build", workflowId: 10, path: ".github/workflows/a.yml" },
          { id: 2, name: "Build", workflowId: 20, path: ".github/workflows/b.yml" },
          { id: 1, name: "Build", workflowId: 20, path: ".github/workflows/b.yml" },
        ],
      }],
    }],
  }, { ...settings, runs: { on: true, n: 1 } });

  assert.deepEqual(
    view.accounts[0].repos[0].workflowRuns
      .filter((run) => run.delete)
      .map((run) => run.id),
    [3, 1],
  );
});

test("keeps an active workflow run even when it is older than N", () => {
  const view = markData({
    accounts: [{
      login: "u", org: false, packages: [],
      repos: [{
        fullName: "u/repo", releases: [], artifacts: [], caches: [],
        workflowRuns: [
          { id: 3, name: "CI", workflowId: 7, status: "completed" },
          { id: 2, name: "CI", workflowId: 7, status: "completed" },
          { id: 1, name: "CI", workflowId: 7, status: "in_progress" },
        ],
      }],
    }],
  }, { ...settings, runs: { on: true, n: 1 } });
  assert.equal(view.accounts[0].repos[0].workflowRuns[2].delete, false);
});
