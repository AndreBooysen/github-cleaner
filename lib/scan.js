import { pool } from "./github.js";

const DEFAULT_KEEP = 3;

/** Gather the full inventory of the authenticated user's account:
 *  repos -> releases / workflow runs / artifacts / caches, plus
 *  account-level packages and shared-storage billing usage. */
export async function scanAccount(client) {
  const { user, scopes } = await client.user();
  const out = {
    login: user.login,
    plan: user.plan?.name ?? null,
    scopes,
    scannedAt: new Date().toISOString(),
    repos: [],
    packages: [],
    billing: null,
    errors: [],
  };

  const tasks = [
    async () => {
      const repos = await client.list(
        "/user/repos?affiliation=owner&sort=full_name",
      );
      const scans = await pool(
        repos.map((r) => () => scanRepo(client, r)),
        5,
      );
      for (let i = 0; i < scans.length; i++) {
        const s = scans[i];
        if (s.ok) out.repos.push(s.value);
        else
          out.errors.push({
            repo: repos[i].full_name,
            message: s.error.message,
          });
      }
      out.repos.sort((a, b) => a.full_name.localeCompare(b.full_name));
    },
    async () => {
      const packages = await client.list("/user/packages?per_page=100");
      const scans = await pool(
        packages.map((p) => () => scanPackage(client, p)),
        5,
      );
      for (let i = 0; i < scans.length; i++) {
        const s = scans[i];
        if (s.ok) out.packages.push(s.value);
        else
          out.errors.push({
            package: packages[i].name,
            message: s.error.message,
          });
      }
      out.packages.sort((a, b) => a.name.localeCompare(b.name));
    },
    async () => {
      try {
        out.billing = await client.json(
          `/users/${user.login}/settings/billing/shared-storage`,
        );
      } catch (err) {
        out.errors.push({ billing: true, message: err.message });
      }
    },
  ];

  const results = await pool(tasks, 3);
  for (const r of results) {
    if (!r.ok) out.errors.push({ message: r.error.message });
  }
  return out;
}

async function scanRepo(client, repo) {
  const full = repo.full_name;
  const out = {
    name: repo.name,
    fullName: full,
    private: repo.private,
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
  const labels = [
    "releases",
    "workflow runs",
    "artifacts",
    "caches",
  ];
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
    event: r.event,
    conclusion: r.conclusion,
    createdAt: r.created_at,
  }));
  out.artifacts = (artifacts ?? []).map((a) => ({
    id: a.id,
    name: a.name,
    sizeBytes: a.size_in_bytes,
    expired: a.expired,
    createdAt: a.created_at,
  }));
  out.caches = (caches ?? []).map((c) => ({
    id: c.id,
    key: c.key,
    sizeBytes: c.size_in_bytes,
    createdAt: c.created_at,
  }));

  sortByDateDesc(out.workflowRuns);
  sortByDateDesc(out.artifacts);
  sortByDateDesc(out.caches);
  out.releases.sort(
    (a, b) => new Date(b.createdAt) - new Date(a.createdAt),
  );
  return out;
}

async function scanPackage(client, pkg) {
  const versions = await client.list(
    `/user/packages/${pkg.package_type}/${pkg.name}/versions`,
  );
  return {
    name: pkg.name,
    type: pkg.package_type,
    visibility: pkg.visibility,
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
