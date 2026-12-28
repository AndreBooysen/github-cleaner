const PACKAGE_KIND = "package";
const ACTIVE_RUN_STATUSES = new Set([
  "queued",
  "in_progress",
  "waiting",
  "requested",
  "pending",
]);

/** Turn a scan + per-category options into an explicit list of delete
 *  actions. Options: { releases: N, packages: N, artifacts: N, runs: N,
 *  caches: boolean } — 0/false disables a category. Returns actions of
 *  shape { kind, repo?, id, tag?, type?, name?, org?, versionId?, label }. */
export function selectDeletions(scan, opts = {}) {
  const actions = [];

  for (const acct of scan.accounts ?? []) {
    if (opts.packages) {
      for (const pkg of acct.packages ?? []) {
        for (const v of pkg.versions.slice(opts.packages)) {
          actions.push({
            kind: PACKAGE_KIND,
            type: pkg.type,
            name: pkg.name,
            org: pkg.org ?? null,
            versionId: v.id,
            label: `${pkg.name}@${v.version ?? v.name ?? v.id}`,
          });
        }
      }
    }

    for (const repo of acct.repos ?? []) {
      if (opts.releases) {
        const releases = [...repo.releases].sort(
          (a, b) =>
            new Date(b.publishedAt ?? b.createdAt ?? 0) -
            new Date(a.publishedAt ?? a.createdAt ?? 0),
        );
        const keptTags = new Set(
          releases.slice(0, opts.releases).map((r) => r.tag),
        );
        for (const r of releases.slice(opts.releases)) {
          actions.push({
            kind: "release",
            repo: repo.fullName,
            id: r.id,
            // Drafts have no published tag ref; tags shared with a kept
            // release must survive.
            tag: r.draft || keptTags.has(r.tag) ? null : r.tag,
            label: r.name || r.tag || String(r.id),
          });
        }
      }

      if (opts.artifacts) {
        // Artifacts of one workflow run form a set; keep or delete whole sets.
        const byRun = new Map();
        for (const a of repo.artifacts) {
          const key = a.runId ?? `orphan-${a.id}`;
          if (!byRun.has(key)) byRun.set(key, []);
          byRun.get(key).push(a);
        }
        const runOrder = [...byRun.keys()]; // artifacts are date-sorted desc
        for (const key of runOrder.slice(opts.artifacts)) {
          for (const a of byRun.get(key)) {
            actions.push({
              kind: "artifact",
              repo: repo.fullName,
              id: a.id,
              runId: a.runId ?? null,
              runName: a.runName ?? null,
              label: a.name ?? String(a.id),
            });
          }
        }
      }

      if (opts.runs) {
        // Keep latest N runs per workflow name (scan order is date desc).
        const byName = new Map();
        for (const r of repo.workflowRuns) {
          const identity = r.workflowId ?? r.path ?? r.name ?? "unknown";
          if (!byName.has(identity)) byName.set(identity, []);
          byName.get(identity).push(r);
        }
        for (const runs of byName.values()) {
          for (const r of runs.slice(opts.runs)) {
            if (ACTIVE_RUN_STATUSES.has(r.status)) continue;
            actions.push({
              kind: "run",
              repo: repo.fullName,
              id: r.id,
              label: `${r.name ?? "unknown"} #${r.id}`,
            });
          }
        }
      }

      if (opts.caches) {
        for (const c of repo.caches) {
          actions.push({
            kind: "cache",
            repo: repo.fullName,
            id: c.id,
            label: c.key ?? String(c.id),
          });
        }
      }
    }
  }

  return actions;
}

/** Group fresh server-selected actions into units with safe control boundaries. */
export function groupActionsIntoUnits(actions) {
  const units = [];
  const artifactUnits = new Map();
  const releaseTagCounts = new Map();
  const releaseTagUnits = new Map();

  for (const action of actions) {
    if (action.kind !== "release" || !action.tag) continue;
    const key = `${action.repo}:${action.tag}`;
    releaseTagCounts.set(key, (releaseTagCounts.get(key) ?? 0) + 1);
  }

  for (const action of actions) {
    if (
      action.kind === "release" &&
      action.tag &&
      releaseTagCounts.get(`${action.repo}:${action.tag}`) > 1
    ) {
      const key = `${action.repo}:${action.tag}`;
      let unit = releaseTagUnits.get(key);
      if (!unit) {
        unit = {
          id: `unit-${units.length + 1}`,
          kind: "release-set",
          repo: action.repo,
          tag: action.tag,
          label: "",
          actions: [],
        };
        releaseTagUnits.set(key, unit);
        units.push(unit);
      }
      unit.actions.push(action);
      unit.label = `${unit.actions.length} releases sharing tag ${unit.tag}`;
      continue;
    }

    if (action.kind === "artifact") {
      const repo = action.repo ?? null;
      const groupKey =
        action.runId == null
          ? `orphan:${repo}:${action.id}`
          : `run:${repo}:${action.runId}`;
      let unit = artifactUnits.get(groupKey);
      if (!unit) {
        unit = {
          id: `unit-${units.length + 1}`,
          kind: "artifact-set",
          repo,
          runId: action.runId ?? null,
          runName: action.runName ?? null,
          label: "",
          actions: [],
        };
        artifactUnits.set(groupKey, unit);
        units.push(unit);
      }
      unit.actions.push(action);
      const runLabel = unit.runName || (unit.runId == null ? "orphan artifacts" : `run #${unit.runId}`);
      unit.label = `${runLabel} — ${unit.actions.length} artifact${unit.actions.length === 1 ? "" : "s"}`;
      continue;
    }

    units.push({
      id: `unit-${units.length + 1}`,
      kind: action.kind,
      repo: action.repo ?? action.org ?? null,
      label: action.label ?? String(action.id ?? action.versionId),
      actions: [action],
    });
  }

  return units;
}

/** Stable identity of an action, used to intersect the client's confirmed
 *  list with the server's fresh re-selection (double-key rule). */
export function actionKey(a) {
  if (a.kind === PACKAGE_KIND)
    return `package:${a.org ?? ""}:${a.type}:${a.name}:${a.versionId}`;
  return `${a.kind}:${a.repo}:${a.id}`;
}

/** Split client-supplied actions against the server's fresh selection.
 *  Returns the SERVER's action objects for everything the client list
 *  also confirms — the client's payload (especially the tag field) is
 *  never executed; rejected holds the client actions that didn't match. */
export function validateActions(clientActions, serverActions) {
  const byKey = new Map(serverActions.map((a) => [actionKey(a), a]));
  const ok = [];
  const rejected = [];
  const seen = new Set();
  for (const a of clientActions) {
    const key = actionKey(a);
    if (seen.has(key)) continue;
    seen.add(key);
    const server = byKey.get(key);
    if (server) ok.push(server);
    else rejected.push(a);
  }
  return { ok, rejected };
}
