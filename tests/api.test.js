import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after } from "node:test";

process.env.GITHUB_CLEANER_NO_LISTEN = "1";
const { makeServer } = await import("../index.js");
const TEST_AUDIT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "github-cleaner-api-test-"));
after(() => fs.rmSync(TEST_AUDIT_DIR, { recursive: true, force: true }));

function err(status, msg = "") {
  const e = new Error(`GitHub ${status}: ${msg}`);
  e.status = status;
  return e;
}

function stubClient() {
  const calls = [];
  return {
    calls,
    async request(path, { method = "GET" } = {}) {
      calls.push(`${method} ${path}`);
      if (method === "GET") throw err(404); // scan is stubbed; no GETs expected
    },
  };
}

const CANNED_SCAN = {
  accounts: [
    {
      login: "u",
      org: false,
      repos: [
        {
          fullName: "u/repo",
          releases: [
            { id: 4, tag: "t4", name: "v4" },
            { id: 3, tag: "t3", name: "v3" },
            { id: 2, tag: "t2", name: "v2" },
            { id: 1, tag: "t1", name: "v1" },
          ],
          workflowRuns: [],
          artifacts: [],
          caches: [],
        },
      ],
      packages: [],
    },
  ],
};

async function startServer(deps = {}) {
  const server = makeServer({
    getToken: () => "test-token",
    scan: async () => CANNED_SCAN,
    clientFactory: () => deps.client ?? stubClient(),
    auditDir: TEST_AUDIT_DIR,
    ...deps,
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  return { server, base: `http://127.0.0.1:${port}` };
}

/** Parse the ndjson progress stream; resolve the summary line. */
async function post(base, body) {
  const res = await fetch(`${base}/api/clean`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) return { status: res.status, data: await res.json() };
  const text = await res.text();
  let summary = null;
  let fatal = null;
  const progress = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.type === "summary") summary = msg;
    else if (msg.type === "progress") progress.push(msg);
    else if (msg.type === "fatal") fatal = msg.error;
  }
  return { status: 200, data: summary, progress, fatal };
}

function rawRequest(base, path, { method = "POST", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(new URL(path, base), { method, headers }, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => resolve({ status: res.statusCode, body: data }));
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

const rel = (id, tag, n = 3) => ({
  kind: "release",
  repo: "u/repo",
  id,
  tag,
  label: `v${id}`,
  n,
});

test("confirmed action matching fresh server selection is executed", async () => {
  const client = stubClient();
  const { server, base } = await startServer({ client });
  const { status, data, progress } = await post(base, {
    actions: [rel(1, "t1")],
  });
  assert.equal(status, 200);
  assert.equal(data.deleted, 1);
  assert.ok(progress.length > 0, "progress events streamed");
  assert.ok(client.calls.includes("DELETE /repos/u/repo/releases/1"));
  assert.ok(client.calls.includes("DELETE /repos/u/repo/git/refs/tags/t1"));
  server.close()
  server.closeAllConnections?.();
});

test("stale client tag is never used — the server's fresh tag is", async () => {
  const client = stubClient();
  const { server, base } = await startServer({ client });
  const { status, data } = await post(base, { actions: [rel(1, "evil")] });
  assert.equal(status, 200);
  assert.equal(data.deleted, 1);
  assert.ok(!client.calls.some((c) => c.includes("tags/evil")), "client tag payload must never be executed");
  assert.ok(client.calls.some((c) => c.includes("tags/t1")), "fresh server tag is used");
  server.close()
  server.closeAllConnections?.();
});

test("action not confirmed by server re-check is skipped, not executed", async () => {
  const client = stubClient();
  const { server, base } = await startServer({ client });
  const { status, data } = await post(base, { actions: [rel(1, "t1"), rel(2, "t2")] });
  assert.equal(status, 200);
  assert.equal(data.deleted, 1);
  assert.equal(data.rejected.length, 1);
  assert.equal(data.rejected[0].id, 2);
  assert.match(data.rejected[0].reason, /not confirmed by server re-check/);
  assert.ok(!client.calls.some((c) => c.includes("releases/2")));
  server.close()
  server.closeAllConnections?.();
});

test("unknown kind is rejected with 400", async () => {
  const { server, base } = await startServer();
  const { status } = await post(base, {
    actions: [{ kind: "branch", repo: "u/repo", id: 1, n: 3 }],
  });
  assert.equal(status, 400);
  server.close()
  server.closeAllConnections?.();
});

test("inconsistent per-category keep-N is rejected with 400", async () => {
  const { server, base } = await startServer();
  const { status } = await post(base, {
    actions: [rel(1, "t1", 3), rel(2, "t2", 1)],
  });
  assert.equal(status, 400);
  server.close()
  server.closeAllConnections?.();
});

test("first-run cap blocks large batches unless lifted", async () => {
  const { server, base } = await startServer({ cap: 1 });
  const blocked = await post(base, { actions: [rel(1, "t1"), rel(2, "t2")] });
  assert.equal(blocked.status, 400);
  assert.match(blocked.data.error, /first-run safety cap/i);

  const client = stubClient();
  const { server: s2, base: b2 } = await startServer({ cap: 1, client });
  const allowed = await post(b2, {
    actions: [rel(1, "t1"), rel(2, "t2")],
    liftCap: true,
  });
  assert.equal(allowed.status, 200);
  server.close()
  server.closeAllConnections?.();
  s2.close()
  server.closeAllConnections?.();
});

test("clean rejects non-JSON content type (CSRF simple request)", async () => {
  const { server, base } = await startServer();
  const r = await rawRequest(base, "/api/clean", {
    headers: { "Content-Type": "text/plain" },
    body: JSON.stringify({ actions: [] }),
  });
  assert.equal(r.status, 403);
  server.close()
  server.closeAllConnections?.();
});

test("clean rejects cross-origin posts", async () => {
  const { server, base } = await startServer();
  const r = await rawRequest(base, "/api/clean", {
    headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
    body: JSON.stringify({ actions: [] }),
  });
  assert.equal(r.status, 403);
  server.close()
  server.closeAllConnections?.();
});

test("same-origin posts are accepted", async () => {
  const { server, base } = await startServer();
  const r = await rawRequest(base, "/api/clean", {
    headers: { "Content-Type": "application/json", Origin: base },
    body: JSON.stringify({ actions: [] }),
  });
  assert.notEqual(r.status, 403);
  server.close()
  server.closeAllConnections?.();
});

test("clean rejects a different localhost origin/port", async () => {
  const { server, base } = await startServer();
  try {
    const r = await rawRequest(base, "/api/clean", {
      headers: {
        "Content-Type": "application/json",
        Origin: "http://localhost:3000",
      },
      body: JSON.stringify({ actions: [] }),
    });
    assert.equal(r.status, 403);
  } finally {
    server.close();
    server.closeAllConnections?.();
  }
});

test("token endpoint rejects cross-origin posts before validating the token", async () => {
  const { server, base } = await startServer();
  try {
    const r = await rawRequest(base, "/api/token", {
      headers: {
        "Content-Type": "application/json",
        Origin: "https://evil.example",
      },
      body: JSON.stringify({ token: "not-a-real-token" }),
    });
    assert.equal(r.status, 403);
  } finally {
    server.close();
    server.closeAllConnections?.();
  }
});

test("concurrent cleans are blocked with 409", async () => {
  const slowClient = {
    calls: [],
    async request(path, { method = "GET" } = {}) {
      if (method === "DELETE") await new Promise((r) => setTimeout(r, 60));
      this.calls.push(`${method} ${path}`);
    },
  };
  const { server, base } = await startServer({ client: slowClient });
  const first = post(base, { actions: [rel(1, "t1")] });
  await new Promise((r) => setTimeout(r, 15));
  const second = await post(base, { actions: [] });
  assert.equal(second.status, 409);
  const done = await first;
  assert.equal(done.status, 200);
  server.close()
  server.closeAllConnections?.();
});

test("serves the shared selection module used by the dashboard", async () => {
  const { server, base } = await startServer();
  try {
    const response = await fetch(`${base}/selection.js`);
    assert.equal(response.status, 200);
    assert.match(await response.text(), /export function markData/);

    const summaryView = await fetch(`${base}/summary-view.js`);
    assert.equal(summaryView.status, 200);
    assert.match(await summaryView.text(), /export function renderSummary/);

    const stylesheet = await fetch(`${base}/style.css`);
    assert.equal(stylesheet.status, 200);
    assert.match(stylesheet.headers.get("content-type"), /text\/css/);
    assert.match(await stylesheet.text(), /\.cleanup-summary/);
  } finally {
    server.close();
    server.closeAllConnections?.();
  }
});

test("audit log failure is surfaced and prevents any GitHub delete", async () => {
  const client = stubClient();
  const { server, base } = await startServer({
    client,
    auditDir: path.join(TEST_AUDIT_DIR, "missing-directory"),
  });
  const result = await post(base, { actions: [rel(1, "t1")] });
  assert.match(result.fatal ?? "", /audit log failed/i);
  assert.equal(client.calls.length, 0);
  server.close();
  server.closeAllConnections?.();
});
