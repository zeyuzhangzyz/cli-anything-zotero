from __future__ import annotations

import shutil
import subprocess
from pathlib import Path

import pytest


NODE = shutil.which("node")


@pytest.mark.skipif(NODE is None, reason="Node.js is required for the plugin protocol harness")
def test_rpc_endpoint_rejects_untrusted_shapes_and_replays_mutations_once() -> None:
    bootstrap = Path(__file__).resolve().parents[1] / "plugin" / "zotero-cli-bridge" / "bootstrap.js"
    harness = r"""
const fs = require("fs");
const vm = require("vm");
const assert = require("assert");
const source = fs.readFileSync(process.argv[1], "utf8");
const context = {
  Map, Set, Date, JSON, Object, Array, String, Number, Boolean, Math, Error, Promise,
  Zotero: {
    version: "9.0.6-test",
    Utilities: { randomString: () => "PLAN1234567890123456789012345678" },
    Server: { Endpoints: {} },
    debug: () => {},
  },
};
vm.createContext(context);
vm.runInContext(source, context, { filename: "bootstrap.js" });
const token = "__CLI_ANYTHING_ZOTERO_BRIDGE_TOKEN__";

async function request(body, suppliedToken = token, extraHeaders = {}) {
  const response = await context._handleRPC({
    headers: Object.assign({ "x-zotero-cli-token": suppliedToken }, extraHeaders),
    data: typeof body === "string" ? body : JSON.stringify(body),
  });
  return { status: response[0], body: JSON.parse(response[2]) };
}

(async () => {
  let response = await request({ apiVersion: 1, requestId: "request-0001", op: "v1.system.ping", params: {} }, "wrong");
  assert.strictEqual(response.status, 401);
  response = await request("not json");
  assert.strictEqual(response.body.error.code, "INVALID_JSON");
  response = await request({ apiVersion: 1, requestId: "request-0002", op: "v1.missing", params: {} });
  assert.strictEqual(response.body.error.code, "UNKNOWN_OPERATION");
  response = await request({ apiVersion: 1, requestId: "request-0003", op: "v1.system.ping", params: {} }, token, { origin: "https://evil.example" });
  assert.strictEqual(response.status, 403);
  response = await request({ apiVersion: 1, requestId: "request-0004", op: "v1.system.ping", params: {}, extra: true });
  assert.strictEqual(response.body.error.code, "UNKNOWN_FIELD");

  let mutations = 0;
  context.RPC_OPS["v1.test.mutate"] = {
    level: "M",
    schema: { value: { type: "integer", required: true } },
    handler: async params => { mutations += 1; return { value: params.value, mutations }; },
  };
  const mutation = { apiVersion: 1, requestId: "request-1000", op: "v1.test.mutate", params: { value: 7 } };
  response = await request(mutation);
  assert.strictEqual(response.body.result.mutations, 1);
  response = await request(mutation);
  assert.strictEqual(response.body.replayed, true);
  assert.strictEqual(mutations, 1);
  response = await request({ ...mutation, params: { value: 8 } });
  assert.strictEqual(response.status, 409);
  assert.strictEqual(response.body.error.code, "REQUEST_ID_CONFLICT");
})().catch(error => { console.error(error); process.exit(1); });
"""
    result = subprocess.run(
        [NODE, "-e", harness, str(bootstrap)],
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )
    assert result.returncode == 0, result.stdout + result.stderr
