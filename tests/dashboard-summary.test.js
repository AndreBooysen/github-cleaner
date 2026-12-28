import test from "node:test";
import assert from "node:assert/strict";
import { markData, buildActions, buildSummary } from "../public/selection.js";
import { renderSummary } from "../public/summary-view.js";

const settings = (overrides = {}) => ({
  releases: { on: true, n: 1 },
  packages: { on: true, n: 1 },
  artifacts: { on: true, n: 1 },
  runs: { on: true, n: 1 },
  caches: { on: true },
  ...overrides,
});

function fixture() {
  return {
    accounts: [{
      login: "u",
      org: false,
      errors: [],
      packages: [{
        name: "pkg",
        type: "npm",
        org: null,
        versions: [
          { id: 2, version: "2.0" },
          { id: 1, version: "1.0" },
        ],
      }],
      repos: [{
        fullName: "u/repo",
        releases: [
          { id: 2, name: "v2", tag: "v2" },
          { id: 1, name: "v1", tag: "v1" },
        ],
        workflowRuns: [
          { id: 20, name: "Build", workflowId: 7, path: ".github/workflows/build.yml" },
          { id: 19, name: "Build", workflowId: 7, path: ".github/workflows/build.yml" },
        ],
        artifacts: [
          { id: 30, runId: 20, runName: "new", name: "new.zip", sizeBytes: 100 },
          { id: 21, runId: 19, runName: "old", name: "old-a.zip", sizeBytes: 30 },
          { id: 22, runId: 19, runName: "old", name: "old-b.zip", sizeBytes: 20 },
        ],
        caches: [{ id: 8, key: "cache" }],
      }],
    }],
  };
}

test("summary category totals match the exact action list and artifact bytes", () => {
  const data = fixture();
  const marked = markData(data, settings());
  const summary = buildSummary(marked, settings());
  const actions = buildActions(marked, settings());

  assert.equal(summary.candidateCount, actions.length);
  assert.deepEqual(
    Object.fromEntries(summary.categories.map(({ key, count }) => [key, count])),
    { releases: 1, packages: 1, artifacts: 2, runs: 1, caches: 1 },
  );
  assert.equal(summary.artifactBytesTotal, 150);
  assert.equal(summary.artifactBytesSelected, 50);
  assert.deepEqual(summary.artifactBytesByRepo, [{ repo: "u/repo", bytes: 50 }]);
  assert.equal(summary.otherArtifactBytes, 0);
  assert.equal(summary.packageListingIncomplete, false);
  assert.equal(data.accounts[0].repos[0].releases[1].delete, undefined);
});

test("all categories off means no candidates or selected artifact bytes", () => {
  const data = fixture();
  const off = settings({
    releases: { on: false, n: 1 },
    packages: { on: false, n: 1 },
    artifacts: { on: false, n: 1 },
    runs: { on: false, n: 1 },
    caches: { on: false },
  });
  const marked = markData(data, off);
  const summary = buildSummary(marked, off);
  assert.equal(summary.candidateCount, 0);
  assert.equal(summary.artifactBytesSelected, 0);
  assert.equal(summary.artifactBytesTotal, 150);
  assert.ok(summary.categories.every((category) => category.count === 0));
});

test("missing and zero artifact sizes produce finite zero-safe totals", () => {
  const data = fixture();
  data.accounts[0].repos[0].artifacts = [
    { id: 1, runId: 2, sizeBytes: undefined },
    { id: 2, runId: 1, sizeBytes: 0 },
  ];
  const summary = buildSummary(markData(data, settings()), settings());
  assert.equal(summary.artifactBytesTotal, 0);
  assert.equal(summary.artifactBytesSelected, 0);
  assert.ok(summary.artifactBytesByRepo.every((row) => Number.isFinite(row.bytes)));
});

test("selected artifact bytes return five largest repos and aggregate the remainder", () => {
  const data = {
    accounts: [{
      login: "u", org: false, errors: [], packages: [],
      repos: Array.from({ length: 7 }, (_, index) => {
        const repo = `u/repo-${index + 1}`;
        const bytes = (index + 1) * 100;
        return {
          fullName: repo, releases: [], workflowRuns: [], caches: [],
          artifacts: [
            { id: index * 2 + 2, runId: `new-${index}`, sizeBytes: 1 },
            { id: index * 2 + 1, runId: `old-${index}`, sizeBytes: bytes },
          ],
        };
      }),
    }],
  };
  const opts = settings({
    releases: { on: false, n: 1 },
    packages: { on: false, n: 1 },
    artifacts: { on: true, n: 1 },
    runs: { on: false, n: 1 },
    caches: { on: false },
  });
  const summary = buildSummary(markData(data, opts), opts);
  assert.equal(summary.artifactBytesSelected, 2800);
  assert.deepEqual(
    summary.artifactBytesByRepo.map((row) => row.repo),
    ["u/repo-7", "u/repo-6", "u/repo-5", "u/repo-4", "u/repo-3"],
  );
  assert.equal(summary.otherArtifactBytes, 300);
});

test("reports incomplete package inventory when a package-type scan failed", () => {
  const data = fixture();
  data.accounts[0].errors.push({
    message: "Listing container packages failed: permission denied",
  });
  const opts = settings();
  assert.equal(buildSummary(markData(data, opts), opts).packageListingIncomplete, true);
});

test("summary markup escapes repo labels and bounds chart bar widths", () => {
  const markup = renderSummary({
    candidateCount: 6,
    categories: [
      { key: "releases", count: 6 },
      { key: "packages", count: 2 },
      { key: "artifacts", count: 0 },
      { key: "runs", count: 0 },
      { key: "caches", count: 0 },
    ],
    artifactBytesTotal: 1048576,
    artifactBytesSelected: 524288,
    artifactBytesByRepo: [{ repo: "<img src=x>", bytes: 524288 }],
    otherArtifactBytes: 0,
    packageListingIncomplete: true,
  });
  assert.match(markup, /&lt;img src=x&gt;/);
  assert.doesNotMatch(markup, /<img src=x>/);
  assert.match(markup, /width:100%/);
  assert.match(markup, /private package sizes/i);
  assert.match(markup, /package inventory is incomplete/i);
  assert.doesNotMatch(markup, /NaN|Infinity/);
});
