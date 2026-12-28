import test from "node:test";
import assert from "node:assert/strict";

process.env.GITHUB_CLEANER_NO_LISTEN = "1";
const { makeServer } = await import("../index.js");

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
    ...deps,
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  return { server, base: `http://127.0.0.1:${port}` };
}

async function post(base, body) {
  const res = await fetch(`${base}/api/clean`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, data: await res.json() };
}

const opts = { releases: 3 };

test("confirmed action matching fresh server selection is executed", async () => {
  const client = stubClient();
  const { server, base } = await startServer({ client });
  const { status, data } = await post(base, {
    actions: [{ kind: "release", repo: "u/repo", id: 1, tag: "t1", label: "v1" }],
    options: opts,
  });
  assert.equal(status, 200);
  assert.equal(data.deleted, 1);
  assert.ok(client.calls.includes("DELETE /repos/u/repo/releases/1"));
  assert.ok(client.calls.includes("DELETE /repos/u/repo/git/refs/tags/t1"));
  server.close();
});

test("action not confirmed by server re-check is skipped, not executed", async () => {
  const client = stubClient();
  const { server, base } = await startServer({ client });
  const { status, data } = await post(base, {
    actions: [
      { kind: "release", repo: "u/repo", id: 1, tag: "t1", label: "v1" },
      { kind: "release", repo: "u/repo", id: 2, tag: "t2", label: "v2" },
    ],
    options: opts,
  });
  assert.equal(status, 200);
  assert.equal(data.deleted, 1);
  assert.equal(data.rejected.length, 1);
  assert.equal(data.rejected[0].id, 2);
  assert.match(data.rejected[0].reason, /not confirmed by server re-check/);
  assert.ok(!client.calls.some((c) => c.includes("releases/2")));
  server.close();
});

test("unknown kind is rejected with 400", async () => {
  const { server, base } = await startServer();
  const { status } = await post(base, {
    actions: [{ kind: "branch", repo: "u/repo", id: 1 }],
    options: opts,
  });
  assert.equal(status, 400);
  server.close();
});

test("first-run cap blocks large batches unless lifted", async () => {
  const { server, base } = await startServer({ cap: 1 });
  const action = { kind: "release", repo: "u/repo", id: 1, tag: "t1", label: "v1" };
  const blocked = await post(base, { actions: [action, { ...action, id: 2 }], options: opts });
  assert.equal(blocked.status, 400);
  assert.match(blocked.data.error, /first-run safety cap/i);

  const client = stubClient();
  const { server: s2, base: b2 } = await startServer({ cap: 1, client });
  const allowed = await post(b2, {
    actions: [action, { ...action, id: 2 }],
    options: opts,
    liftCap: true,
  });
  assert.equal(allowed.status, 200);
  server.close();
  s2.close();
});
