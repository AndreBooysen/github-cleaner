import { pool } from "./github.js";

const DEFAULT_KEEP = 3;

/** Gather the full inventory of the authenticated user's account:
 *  personal repos and every organization the user belongs to —
 *  releases / workflow runs / artifacts / caches per repo, plus
 *  account-level packages and shared-storage billing usage. */
export async function scanAccount(client) {
  const { user, scopes } = await client.user();
  const out = {
    login: user.login,
    plan: user.plan?.name ?? null,
    scopes,
    scannedAt: new Date().toISOString(),
    accounts: [],
    billing: null,
    errors: [],
  };

  const accounts = [{ login: user.login, org: false }];
  try {
    const orgs = await client.list("/user/orgs");
    for (const o of orgs) accounts.push({ login: o.login, org: true });
  } catch (err) {
    out.errors.push({ message: `Listing organizations failed: ${err.message}` });
  }

  for (const acct of accounts) {
    const entry = {
      login: acct.login,
      org: acct.org,
      repos: [],
      packages: [],
      errors: [],
    };

    try {
      const repoPath = acct.org
        ? `/orgs/${acct.login}/repos`
        : "/user/repos?affiliation=owner&sort=full_name";
      const sep = repoPath.includes("?") ? "&" : "?";
      let repos = await client.list(`${repoPath}${sep}per_page=100`);
      if (acct.org) {
        const before = repos.length;
        repos = repos.filter((r) => r.permissions?.admin);
        if (repos.length < before)
          entry.errors.push({
            message: `${before - repos.length} repos skipped — you lack admin permission there, deletes would be rejected`,
          });
      }
      const scans = await pool(
        repos.map((r) => () => scanRepo(client, r, acct)),
        5,
      );
      for (let i = 0; i < scans.length; i++) {
        const s = scans[i];
        if (s.ok) entry.repos.push(s.value);
        else
          entry.errors.push({
            repo: repos[i].full_name,
            message: s.error.message,
          });
      }
      entry.repos.sort((a, b) => a.fullName.localeCompare(b.fullName));
    } catch (err) {
      entry.errors.push({ message: err.message });
    }

    try {
      let packages;
      if (acct.org) {
        // Org endpoint requires package_type; query each type and dedupe.
        const seen = new Set();
        packages = [];
        const lists = await pool(
          ["npm", "maven", "rubygems", "docker", "nuget", "container"].map(
            (type) => () =>
              client.list(
                `/orgs/${acct.login}/packages?package_type=${type}&per_page=100`,
              ),
          ),
          3,
        );
        for (const r of lists) {
          if (!r.ok) continue;
          for (const p of r.value) {
            if (!seen.has(p.id)) {
              seen.add(p.id);
              packages.push(p);
            }
          }
        }
      } else {
        packages = await client.list("/user/packages?per_page=100");
      }
      const scans = await pool(
        packages.map((p) => () => scanPackage(client, p, acct)),
        5,
      );
      for (let i = 0; i < scans.length; i++) {
        const s = scans[i];
        if (s.ok) entry.packages.push(s.value);
        else
          entry.errors.push({
            package: packages[i].name,
            message: s.error.message,
          });
      }
      entry.packages.sort((a, b) => a.name.localeCompare(b.name));
    } catch (err) {
      entry.errors.push({ message: err.message });
    }

    out.accounts.push(entry);
  }

  try {
    out.billing = await client.json(
      `/users/${user.login}/settings/billing/shared-storage`,
    );
  } catch (err) {
    // 404 is normal for free accounts with no billable usage — degrade quietly
    if (err.status !== 404)
      out.errors.push({ billing: true, message: err.message });
  }
  return out;
}

async function scanRepo(client, repo, acct) {
  const full = repo.full_name;
  const out = {
    name: repo.name,
    fullName: full,
    owner: acct.login,
    isOrg: acct.org,
    private: repo.private,
    archived: repo.archived,
    updatedAt: repo.updated_at,
    releases: [],
    workflowRuns: [],
    artifacts: [],
    caches: [],
    errors: [],
  };

  const settled = await Promise.allSettled([
    client.list(`/repos/${full}/releases`),
    client.list(`/repos/${full}/actions/runs`, "workflow_runs"),
    client.list(`/repos/${full}/actions/artifacts`, "artifacts"),
    client.list(`/repos/${full}/actions/caches`, "actions_caches"),
  ]);
  const [releases, runs, artifacts, caches] = settled.map((s) =>
    s.status === "fulfilled" ? s.value : null,
  );
  const labels = ["releases", "workflow runs", "artifacts", "caches"];
  settled.forEach((s, i) => {
    if (s.status === "rejected")
      out.errors.push({ kind: labels[i], message: s.reason.message });
  });

  out.releases = (releases ?? []).map((r) => ({
    id: r.id,
    name: r.name || r.tag_name,
    tag: r.tag_name,
    prerelease: r.prerelease,
    draft: r.draft,
    createdAt: r.created_at,
    publishedAt: r.published_at,
    assetCount: r.assets?.length ?? 0,
    assetBytes: (r.assets ?? []).reduce((n, a) => n + (a.size ?? 0), 0),
  }));
  out.workflowRuns = (runs ?? []).map((r) => ({
    id: r.id,
    name: r.name ?? r.display_title,
    path: r.path,
    headBranch: r.head_branch,
    event: r.event,
    conclusion: r.conclusion,
    createdAt: r.created_at,
  }));
  const runById = new Map(out.workflowRuns.map((r) => [r.id, r]));
  out.artifacts = (artifacts ?? []).map((a) => {
    const run = runById.get(a.workflow_run?.id);
    return {
      id: a.id,
      name: a.name,
      sizeBytes: a.size_in_bytes,
      expired: a.expired,
      createdAt: a.created_at,
      runId: a.workflow_run?.id ?? null,
      runName: run?.name ?? null,
      runBranch: run?.head_branch ?? null,
      runCreatedAt: run?.createdAt ?? a.created_at,
    };
  });
  out.artifacts.sort(
    (x, y) =>
      new Date(y.runCreatedAt) - new Date(x.runCreatedAt) || y.id - x.id,
  );
  out.caches = (caches ?? []).map((c) => ({
    id: c.id,
    key: c.key,
    sizeBytes: c.size_in_bytes,
    createdAt: c.created_at,
  }));

  sortByDateDesc(out.workflowRuns);
  sortByDateDesc(out.caches);
  out.releases.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  return out;
}

async function scanPackage(client, pkg, acct) {
  const base = acct.org
    ? `/orgs/${acct.login}/packages`
    : "/user/packages";
  const versions = await client.list(
    `${base}/${pkg.package_type}/${pkg.name}/versions`,
  );
  return {
    name: pkg.name,
    type: pkg.package_type,
    visibility: pkg.visibility,
    org: acct.org ? acct.login : null,
    versions: versions
      .map((v) => ({
        id: v.id,
        name: v.name,
        version: v.version,
        createdAt: v.created_at,
      }))
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)),
  };
}

function sortByDateDesc(items) {
  items.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
}

export { DEFAULT_KEEP };
