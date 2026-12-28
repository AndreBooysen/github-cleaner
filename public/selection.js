function markByIndex(items, setting) {
  return items.map((item, index) => ({
    ...item,
    delete: Boolean(setting.on && index >= setting.n),
  }));
}

function workflowKey(run) {
  return run.workflowId ?? run.path ?? run.name ?? "unknown";
}

function markReleases(releases, setting) {
  const newestFirst = [...releases].sort(
    (a, b) =>
      new Date(b.publishedAt ?? b.createdAt ?? 0) -
      new Date(a.publishedAt ?? a.createdAt ?? 0),
  );
  return markByIndex(newestFirst, setting);
}

function markRuns(runs, setting) {
  const counts = new Map();
  return runs.map((run) => {
    const key = workflowKey(run);
    const index = counts.get(key) ?? 0;
    counts.set(key, index + 1);
    return {
      ...run,
      delete: Boolean(
        setting.on && index >= setting.n && !ACTIVE_RUN_STATUSES.has(run.status),
      ),
    };
  });
}

function markArtifacts(artifacts, setting) {
  const groups = [];
  const byRun = new Map();
  for (const artifact of artifacts) {
    const key = artifact.runId ?? `orphan-${artifact.id}`;
    if (!byRun.has(key)) {
      byRun.set(key, []);
      groups.push(key);
    }
    byRun.get(key).push(artifact);
  }
  const deleteRuns = new Set(setting.on ? groups.slice(setting.n) : []);
  return artifacts.map((artifact) => ({
    ...artifact,
    delete: deleteRuns.has(artifact.runId ?? `orphan-${artifact.id}`),
  }));
}

/** Create one immutable marked view model for both the preview and actions. */
export function markData(data, settings) {
  return {
    ...data,
    accounts: (data.accounts ?? []).map((account) => ({
      ...account,
      packages: (account.packages ?? []).map((pkg) => ({
        ...pkg,
        versions: markByIndex(pkg.versions ?? [], settings.packages),
      })),
      repos: (account.repos ?? []).map((repo) => ({
        ...repo,
        releases: markReleases(repo.releases ?? [], settings.releases),
        workflowRuns: markRuns(repo.workflowRuns ?? [], settings.runs),
        artifacts: markArtifacts(repo.artifacts ?? [], settings.artifacts),
        caches: (repo.caches ?? []).map((cache) => ({
          ...cache,
          delete: Boolean(settings.caches.on),
        })),
      })),
    })),
  };
}

/** Build the exact action list represented by the marked preview. */
export function buildActions(data, settings) {
  const actions = [];
  for (const account of data.accounts ?? []) {
    for (const pkg of account.packages ?? []) {
      for (const version of pkg.versions ?? []) {
        if (!version.delete) continue;
        actions.push({
          kind: "package",
          type: pkg.type,
          name: pkg.name,
          org: pkg.org ?? null,
          versionId: version.id,
          label: `${pkg.name}@${version.version ?? version.name ?? version.id}`,
          n: settings.packages.n,
        });
      }
    }

    for (const repo of account.repos ?? []) {
      const keptTags = new Set(
        (repo.releases ?? []).filter((release) => !release.delete).map((release) => release.tag),
      );
      for (const release of repo.releases ?? []) {
        if (!release.delete) continue;
        actions.push({
          kind: "release",
          repo: repo.fullName,
          id: release.id,
          tag: release.draft || keptTags.has(release.tag) ? null : release.tag,
          label: release.name || release.tag || String(release.id),
          n: settings.releases.n,
        });
      }
      for (const artifact of repo.artifacts ?? []) {
        if (!artifact.delete) continue;
        actions.push({
          kind: "artifact",
          repo: repo.fullName,
          id: artifact.id,
          label: artifact.name ?? String(artifact.id),
          n: settings.artifacts.n,
        });
      }
      for (const run of repo.workflowRuns ?? []) {
        if (!run.delete) continue;
        actions.push({
          kind: "run",
          repo: repo.fullName,
          id: run.id,
          label: `${run.name ?? "unknown"} #${run.id}`,
          n: settings.runs.n,
        });
      }
      for (const cache of repo.caches ?? []) {
        if (!cache.delete) continue;
        actions.push({
          kind: "cache",
          repo: repo.fullName,
          id: cache.id,
          label: cache.key ?? String(cache.id),
        });
      }
    }
  }
  return actions;
}
const ACTIVE_RUN_STATUSES = new Set([
  "queued",
  "in_progress",
  "waiting",
  "requested",
  "pending",
]);

