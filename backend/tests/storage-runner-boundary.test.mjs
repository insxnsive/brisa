import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import test from "node:test";

import { createStorageExecutableRunner } from "../src/native-data-store.mjs";

const executable = process.execPath;

function withFakeRun(reply, run) {
  const original = childProcess.execFileSync;
  const calls = [];
  childProcess.execFileSync = (file, args, options) => {
    calls.push({ file, args, options });
    if (reply instanceof Error) throw reply;
    return reply;
  };
  syncBuiltinESMExports();
  try { return run(calls); }
  finally {
    childProcess.execFileSync = original;
    syncBuiltinESMExports();
  }
}

const request = { base: "C:\\fixture\\Brisa", allowConfig: false, configHash: null, failAfter: 4, failAfterDelete: 5 };

test("the packaged runner passes the scoped protocol and rejects a missing success token", () => {
  withFakeRun("", calls => {
    const runner = createStorageExecutableRunner(executable);
    assert.throws(() => runner(request), error => error.storageStatus === 1);
    assert.deepEqual(calls[0].args, ["--storage-run", "C:\\fixture\\Brisa", "0", "-"]);
    assert.equal(calls[0].options.timeout, 30_000);
    assert.equal(calls[0].options.stdio[0], "ignore");
  });
  withFakeRun("BRISA_STORAGE_OK\r\n", calls => {
    const runner = createStorageExecutableRunner(executable);
    assert.doesNotThrow(() => runner(request));
    assert.equal(calls.length, 1);
  });
});

test("the packaged runner maps conflict, refusal, timeout and launch failures to closed statuses", () => {
  const cases = [
    [Object.assign(new Error("conflict"), { status: 2 }), 2],
    [Object.assign(new Error("refused"), { status: 3 }), 3],
    [Object.assign(new Error("timed out"), { killed: true, signal: "SIGTERM" }), 1],
    [Object.assign(new Error("missing"), { code: "ENOENT" }), 1],
    [Object.assign(new Error("unknown"), { status: 9 }), 9],
  ];
  for (const [reply, status] of cases) {
    withFakeRun(reply, () => {
      const runner = createStorageExecutableRunner(executable);
      assert.throws(() => runner(request), error => error.storageStatus === status);
    });
  }
});

test("a config request passes the inspected hash and never uses fixture counters", () => {
  withFakeRun("BRISA_STORAGE_OK\r\n", calls => {
    const runner = createStorageExecutableRunner(executable);
    runner({ base: "C:\\fixture\\Brisa", allowConfig: true, configHash: "a".repeat(64), failAfter: 7, failAfterDelete: 8 });
    assert.deepEqual(calls[0].args, ["--storage-run", "C:\\fixture\\Brisa", "1", "a".repeat(64)]);
  });
});
