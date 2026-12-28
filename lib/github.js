const API = "https://api.github.com";

/** Minimal GitHub REST API client with token auth and pagination. */
export class GitHubClient {
  constructor(token) {
    this.token = token;
  }

  async request(path, { method = "GET" } = {}) {
    const res = await fetch(API + path, {
      method,
      headers: {
        Authorization: `Bearer ${this.token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "github-cleaner",
      },
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      const err = new Error(
        `GitHub ${res.status} on ${method} ${path}: ${body.slice(0, 300)}`,
      );
      err.status = res.status;
      throw err;
    }
    return res;
  }

  async json(path) {
    return this.request(path).then((r) => r.json());
  }

  /** Fetch a paginated list endpoint. Returns an array of *page objects*
   *  (each page's raw JSON body). Use flatMap with the collection key for
   *  endpoints whose pages are objects like {workflow_runs: [...]}. */
  async paginate(path) {
    const pages = [];
    let page = 1;
    for (;;) {
      const sep = path.includes("?") ? "&" : "?";
      const res = await this.request(`${path}${sep}per_page=100&page=${page}`);
      const items = await res.json();
      if (!Array.isArray(items) && typeof items !== "object") break;
      pages.push(items);
      const count = Array.isArray(items)
        ? items.length
        : (items.total_count ?? 0);
      if (count < 100 || page >= 100) break;
      page++;
    }
    return pages;
  }

  /** Fetch every item of a list endpoint as one flat array. */
  async list(path, key = null) {
    const pages = await this.paginate(path);
    if (key) return pages.flatMap((p) => p[key] ?? []);
    return pages.flat();
  }

  /** GET /user plus the OAuth scopes the token carries. */
  async user() {
    const res = await this.request("/user");
    return {
      user: await res.json(),
      scopes: (res.headers.get("x-oauth-scopes") ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    };
  }
}

/** Run async task factories with limited concurrency, preserving order. */
export async function pool(factories, limit = 5) {
  const results = new Array(factories.length);
  let next = 0;
  async function worker() {
    while (next < factories.length) {
      const i = next++;
      try {
        results[i] = { ok: true, value: await factories[i]() };
      } catch (err) {
        results[i] = { ok: false, error: err };
      }
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(limit, factories.length) }, worker),
  );
  return results;
}
