import test from "node:test";
import assert from "node:assert/strict";
import { scanAccount } from "../lib/scan.js";

test("reports package types that could not be scanned", async () => {
  const client = {
    async user() {
      return { user: { login: "u" }, scopes: [] };
    },
    async list(path) {
      if (path === "/user/orgs" || path.startsWith("/user/repos")) return [];
      if (path.includes("package_type=container"))
        throw new Error("package permission denied");
      return [];
    },
    async json() {
      const error = new Error("Not found");
      error.status = 404;
      throw error;
    },
  };

  const scan = await scanAccount(client);
  assert.ok(
    scan.accounts[0].errors.some((error) =>
      error.message.includes("container packages"),
    ),
  );
});
