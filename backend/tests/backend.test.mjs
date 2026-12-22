import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { mock, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

import { WireSockSetupError, wireSockSetupFailure } from "../src/wiresock-setup.mjs";
import { sanitizeWireGuardConfig, validateWireGuardConfig } from "../src/network/vpn-types.ts";
import { normalizeProtonCertificateFailure } from "../src/network/proton-certificate.ts";
import { createDiagnostics } from "../src/diagnostics.mjs";
import { WireSockStartError } from "../src/wiresock-start-result.mjs";

import { createBackend, validateCommandPayload } from "../src/backend.mjs";
import { DiscordCompatibilityError, createDiscordSelectionGuard } from "../src/discord-compatibility.mjs";

const protonEntry = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "network", "proton.ts");
const bundledProton = await build({
  entryPoints: [protonEntry],
  bundle: true,
  format: "esm",
  platform: "node",
  write: false,
  logLevel: "silent",
  define: { "import.meta.url": JSON.stringify(pathToFileURL(protonEntry).href) },
});
const { classifyProtonError, generateOptimalProtonConfig, getRoutePings, loginProton } = await import(
  `data:text/javascript;base64,${Buffer.from(bundledProton.outputFiles[0].text).toString("base64")}`
);

const goodConfig = `[Interface]\nPrivateKey = ${"A".repeat(43)}=\nAddress = 10.0.0.2/32\n[Peer]\nPublicKey = ${"B".repeat(43)}=\nAllowedIPs = 0.0.0.0/0\nEndpoint = vpn.example:51820\n`;

function harness(overrides = {}) {
  const calls = [];
  const files = new Map([["C:\\picked\\route.conf", goodConfig]]);
  let inspection = { active: false, owned: false, reliable: true, reason: null };
  const deps = {
    inspect: async () => inspection,
    getSavedSessionUsername: async () => "own-user",
    getPlan: async () => ({ success: false, status: "unknown" }),
    login: async (_dir, username, _password, _twoFactor, _token, operation, method) => {
      calls.push(["login", username, method, operation.signal]);
      return { success: true, username };
    },
    generate: async (_dir, options) => {
      calls.push(["generate", options]);
      return { success: true, server: "NL#1", country: "NL", pingMs: 34, confFile: "generated.conf" };
    },
    start: async (configPath, raw, apps) => { calls.push(["start", configPath, raw, apps]); return { configPath }; },
    stop: async configPath => { calls.push(["stop", configPath]); inspection = { active: false, owned: false, reliable: true }; return { stopped: true }; },
    validateConfig: raw => raw === goodConfig ? { valid: true } : { valid: false, error: "invalid profile" },
    sanitizeConfig: (raw, allowed) => `${raw}#@ws:AllowedApps = ${allowed}`,
    discoverDiscord: async () => ["C:\\Discord\\Discord.exe"],
    stopDiscord: async apps => { calls.push(["close-discord", apps]); },
    launchDiscord: async apps => { calls.push(["launch", apps]); },
    discordRunning: async () => true,
    verifyRoute: async () => ({ verified: true, reason: "verified" }),
    helperAvailable: () => true,
    sleep: async () => {},
    // Fixed presence so the snapshot contract never depends on this machine's SDK.
    probeSdk: async () => ({ parsed: true, candidates: [{}] }),
    files: {
      readExplicit: async p => {
        if (!files.has(p)) throw new Error("missing");
        return files.get(p);
      },
      readOwned: async p => files.get(p) ?? "",
      writeOwned: async (p, value) => { files.set(p, value); calls.push(["write", p]); },
      removeOwned: async p => { files.delete(p); calls.push(["remove", p]); },
      existsOwned: async p => files.has(p),
    },
    ...overrides,
  };
  const backend = createBackend(deps, {
    dataDir: "C:\\native-data",
    statePath: "C:\\native-data\\state.json",
    sessionPath: "C:\\native-data\\proton-session.json",
    ownedConfigPath: "C:\\native-data\\native-wiresock.conf",
    importedProfilePath: "C:\\native-data\\imported.conf",
    generatedProfilePath: "C:\\native-data\\wireguard.conf",
  });
  return { backend, calls, files, setInspection(value) { inspection = value; } };
}

test("an expired Proton session clears signedIn and keeps INVALID_SESSION", async () => {
  let reads = 0;
  let current = "own-user";
  const { backend, files } = harness({
    getSavedSessionUsername: async () => { reads++; return current; },
    generate: async () => ({ success: false, code: "INVALID_SESSION" }),
  });
  files.set(String.raw`C:\native-data\wireguard.conf`, goodConfig);
  assert.equal((await backend.execute("snapshot", {})).signedIn, true);

  const result = await backend.execute("optimize", {});
  assert.equal(result.success, false);
  assert.equal(result.code, "INVALID_SESSION");

  current = "";
  const after = await backend.execute("snapshot", {});
  assert.equal(after.signedIn, false);
  assert.equal(after.username, "");
  assert.equal(reads >= 2, true);
});

test("an empty username from a helper hiccup expires after fifteen seconds", async () => {
  let time = 100, reads = 0;
  const { backend } = harness({ now: () => time, getSavedSessionUsername: async () => ++reads === 1 ? "" : "recovered-user" });
  assert.equal((await backend.execute("snapshot", {})).username, "");
  time += 14_999;
  assert.equal((await backend.execute("snapshot", {})).username, "");
  assert.equal(reads, 1);
  time++;
  assert.equal((await backend.execute("snapshot", {})).username, "recovered-user");
  assert.equal(reads, 2);
  time += 59_999;
  assert.equal((await backend.execute("snapshot", {})).username, "recovered-user");
  assert.equal(reads, 2, "recovered non-empty usernames retain the normal sixty-second TTL");
});

test("username snapshots share a cached read until its bounded TTL expires", async () => {
  let time = 100, reads = 0;
  const { backend } = harness({ now: () => time, getSavedSessionUsername: async () => { reads++; return " cached-user "; } });
  assert.equal((await backend.execute("snapshot", {})).username, "cached-user");
  await Promise.all([backend.execute("snapshot", {}), backend.execute("snapshot", {})]);
  assert.equal(reads, 1);
  time += 60_000 - 1;
  await backend.execute("snapshot", {});
  assert.equal(reads, 1);
  time++;
  await backend.execute("snapshot", {});
  assert.equal(reads, 2);
});

for (const [command, payload] of [
  ["login", { username: "new-user", password: "synthetic" }],
  ["logout", {}],
]) test(`${command} invalidates the username cache`, async () => {
  let reads = 0, current = "old-user";
  const { backend } = harness({ getSavedSessionUsername: async () => { reads++; return current; } });
  await backend.execute("snapshot", {});
  current = "new-user";
  await backend.execute(command, payload);
  const before = reads;
  assert.equal((await backend.execute("snapshot", {})).username, "new-user");
  assert.equal(reads, before + 1);
});

test("a username read from before logout cannot repopulate the cache", async () => {
  let finish, entered;
  const ready = new Promise(resolve => { entered = resolve; });
  let reads = 0;
  const { backend } = harness({ getSavedSessionUsername: () => {
    reads++;
    if (reads === 1) { entered(); return new Promise(resolve => { finish = resolve; }); }
    return Promise.resolve("");
  } });
  const pending = backend.execute("snapshot", {});
  await ready;
  await backend.execute("logout", {});
  finish("old-user");
  assert.equal((await pending).username, "");
  assert.equal((await backend.execute("snapshot", {})).username, "");
  assert.equal(reads, 2);
});

test("missing Discord gives update guidance before profile generation or any process change", async () => {
  const { backend, calls } = harness({ discoverDiscord: async () => [] });
  const result = await backend.execute("connect", {});
  assert.equal(result.success, false);
  assert.equal(result.code, "DISCORD_UNAVAILABLE");
  assert.match(result.message, /install or update Discord/i);
  assert.match(result.message, /open it once/i);
  assert.deepEqual(calls, []);
});

test("Discord changing after profile read is reported before stopping any process", async () => {
  const { backend, calls, files } = harness({
    validateDiscordApps: async () => { throw new DiscordCompatibilityError("DISCORD_CHANGED"); },
  });
  files.set("C:\\native-data\\wireguard.conf", goodConfig);
  const result = await backend.execute("connect", {});
  assert.equal(result.success, false);
  assert.equal(result.code, "DISCORD_CHANGED");
  assert.match(result.message, /Finish updating Discord/i);
  assert.deepEqual(calls, []);
});

test("a compatibility failure at the process boundary retains actionable update guidance", async () => {
  const { backend, calls, files } = harness({
    stopDiscord: async () => { throw new DiscordCompatibilityError("DISCORD_CHANGED"); },
  });
  files.set("C:\\native-data\\wireguard.conf", goodConfig);
  const result = await backend.execute("connect", {});
  assert.equal(result.success, false);
  assert.equal(result.code, "DISCORD_CHANGED");
  assert.match(result.message, /Finish updating Discord/i);
  assert.equal(calls.some(c => c[0] === "start"), false);
});

test("Discord discovery errors do not leak paths and do not start anything", async () => {
  const { backend, calls } = harness({ discoverDiscord: async () => { throw new Error("C:\\private\\synthetic-user\\token"); } });
  const result = await backend.execute("connect", {});
  assert.equal(result.code, "DISCORD_CHECK_FAILED");
  assert.match(result.message, /restart Discord/i);
  assert.doesNotMatch(JSON.stringify(result), /private|synthetic-user|token/);
  assert.deepEqual(calls, []);
});

test("missing Discord during import returns guidance without saving a profile", async () => {
  const { backend, calls } = harness({ discoverDiscord: async () => [] });
  const result = await backend.execute("importConfig", { path: "C:\\picked\\route.conf" });
  assert.equal(result.code, "DISCORD_UNAVAILABLE");
  assert.deepEqual(calls, []);
});

test("a version change during optimization is rediscovered rather than pinned", async () => {
  let current = "C:\\Discord\\app-1.0.9259\\Discord.exe";
  const old = "C:\\Discord\\app-1.0.9258\\Discord.exe";
  const { backend, calls, files, setInspection } = harness({
    discoverDiscord: async () => [current],
    // Production start returns only after the service is up, so the proof sees it active.
    start: async (...args) => { calls.push(["start", ...args]); setInspection({ active: true, owned: true, reliable: true }); },
    generate: async () => {
      current = old;
      files.set("C:\\native-data\\wireguard.conf", goodConfig);
      return { success: true };
    },
  });
  assert.equal((await backend.execute("connect", {})).success, true);
  assert.deepEqual(calls.find(c => c[0] === "start")[3], [old]);
  assert.deepEqual(calls.find(c => c[0] === "launch")[1], [old]);
});

test("update-race guidance never claims restoration when cleanup fails", async () => {
  const { backend, calls, files } = harness({
    stopDiscord: async () => { throw new DiscordCompatibilityError("DISCORD_CHANGED"); },
    launchDiscord: async () => { throw new DiscordCompatibilityError("DISCORD_CHANGED"); },
  });
  files.set("C:\\native-data\\wireguard.conf", goodConfig);
  const result = await backend.execute("connect", {});
  assert.equal(result.code, "DISCORD_CHANGED");
  assert.match(result.message, /could not confirm tunnel cleanup/i);
  assert.equal(calls.some(c => c[0] === "start"), false);
});

for (const timing of ["startup", "connected"]) {
  test(`Discord updating while ${timing} cannot block owned-tunnel removal`, async () => {
    const old = "C:\\Discord\\app-1.0.9258\\Discord.exe";
    const updated = "C:\\Discord\\app-1.0.9259\\Discord.exe";
    let current = [old];
    const guard = createDiscordSelectionGuard(() => current);
    const { backend, calls, files, setInspection } = harness({
      discoverDiscord: async () => current,
      validateDiscordApps: guard.assertCurrent,
      stopDiscord: async (apps, _signal, { cleanup = false } = {}) => {
        (cleanup ? guard.assertCleanup : guard.assertCurrent)(apps);
        calls.push(["close-discord", apps]);
      },
      launchDiscord: async apps => guard.assertCurrent(apps),
      start: async () => {
        setInspection({ active: true, owned: true, reliable: true });
        if (timing === "startup") current = [updated];
      },
    });
    files.set("C:\\native-data\\wireguard.conf", goodConfig);
    const result = await backend.execute("connect", {});
    assert.equal(result.success, true);
    current = [updated];
    await backend.execute("disconnect", {});
    assert.equal(calls.filter(call => call[0] === "stop").length, 1, "the verified owned tunnel must be removed");
    assert.equal((await backend.execute("snapshot", {})).tunnelActive, false);
  });
}

test("connect closes old Discord before changing the route and confirms its relaunch", async () => {
  const { backend, calls, files, setInspection } = harness({
    start: async (...args) => { calls.push(["start", ...args]); setInspection({ active: true, owned: true, reliable: true }); },
  });
  files.set("C:\\native-data\\wireguard.conf", goodConfig);
  assert.equal((await backend.execute("connect", {})).success, true);
  assert.deepEqual(calls.filter(c => ["close-discord", "start", "launch"].includes(c[0])).map(c => c[0]),
    ["close-discord", "start", "launch"]);
});

test("connect rediscovers Discord after start and retains that version for disconnect", async () => {
  const old = String.raw`C:\Discord\app-1.0.9258\Discord.exe`;
  const updated = String.raw`C:\Discord\app-1.0.9259\Discord.exe`;
  let current = old;
  const { backend, calls, files, setInspection } = harness({
    discoverDiscord: async () => [current],
    start: async (_config, _raw, apps) => {
      assert.deepEqual(apps, [old]);
      current = updated;
      setInspection({ active: true, owned: true, reliable: true });
    },
  });
  files.set(String.raw`C:\native-data\wireguard.conf`, goodConfig);
  assert.equal((await backend.execute("connect", {})).success, true);
  assert.deepEqual(calls.find(c => c[0] === "launch")[1], [updated]);
  current = String.raw`C:\Other\Discord.exe`;
  assert.equal((await backend.execute("disconnect", {})).success, true);
  assert.deepEqual(calls.filter(c => c[0] === "close-discord").map(c => c[1]), [[old], [updated]]);
});

test("a Squirrel Discord update is followed by snapshot and disconnect", async () => {
  const old = String.raw`C:\Discord\app-1.0.9258\Discord.exe`;
  const updated = String.raw`C:\Discord\app-1.0.9259\Discord.exe`;
  let current = old;
  const { backend, calls, files, setInspection } = harness({
    discoverDiscord: async () => [current],
    start: async () => setInspection({ active: true, owned: true, reliable: true }),
    discordRunning: async apps => apps.includes(current),
  });
  files.set(String.raw`C:\native-data\wireguard.conf`, goodConfig);
  assert.equal((await backend.execute("connect", {})).success, true);
  assert.equal((await backend.execute("snapshot", {})).discordRunning, true);

  current = updated;
  assert.equal((await backend.execute("snapshot", {})).discordRunning, true);

  const result = await backend.execute("disconnect", {});
  assert.equal(result.success, true);
  assert.deepEqual(calls.filter(call => call[0] === "launch").at(-1)[1], [updated]);
});

test("a staged Discord update does not hide the old running client", async () => {
  const old = String.raw`C:\Discord\app-1.0.9258\Discord.exe`;
  const staged = String.raw`C:\Discord\app-1.0.9259\Discord.exe`;
  let discovered = old;
  const { backend, files, setInspection } = harness({
    discoverDiscord: async () => [discovered],
    start: async () => setInspection({ active: true, owned: true, reliable: true }),
    discordRunning: async apps => apps.every(app => app === old),
  });
  files.set(String.raw`C:\native-data\wireguard.conf`, goodConfig);
  assert.equal((await backend.execute("connect", {})).success, true);
  assert.equal((await backend.execute("snapshot", {})).discordRunning, true);

  discovered = staged;
  const snapshot = await backend.execute("snapshot", {});
  assert.equal(snapshot.discordRunning, true);
  assert.equal(snapshot.connected, true);
});

for (const [name, first, second, followed] of [
  ["a Phoenix update", "phoenix-2.0.101652", "phoenix-2.0.101989", true],
  ["a switch from Phoenix to the other build", "phoenix-2.0.101989", "app-1.0.9275", false],
  ["a switch to Phoenix", "app-1.0.9275", "phoenix-2.0.101989", false],
]) {
  test(`${name} during a session is closed and reopened by disconnect`, async () => {
    const [before, after] = [first, second].map(build => `C:\\Discord\\${build}\\Discord.exe`);
    let current = before;
    const { backend, calls, files, setInspection } = harness({
      discoverDiscord: async () => [current],
      start: async () => setInspection({ active: true, owned: true, reliable: true }),
      discordRunning: async apps => apps.includes(current),
    });
    files.set(String.raw`C:\native-data\wireguard.conf`, goodConfig);
    assert.equal((await backend.execute("connect", {})).success, true);
    current = after;
    // A switched client was not selected for this tunnel, so its status must not read as connected.
    assert.equal((await backend.execute("snapshot", {})).discordRunning, followed);
    assert.equal((await backend.execute("disconnect", {})).success, true);
    assert.deepEqual(calls.filter(call => call[0] === "close-discord").at(-1)[1], [after]);
    assert.deepEqual(calls.filter(call => call[0] === "launch").at(-1)[1], [after]);
  });
}

for (const rollback of [false, true]) {
  test(`the closed client is reopened even when the other build is configured (rollback: ${rollback})`, async () => {
    const open = String.raw`C:\Discord\app-1.0.9275\Discord.exe`;
    const configured = String.raw`C:\Discord\phoenix-2.0.101989\Discord.exe`;
    let closed = false;
    const { backend, calls, files, setInspection } = harness({
      // Discovery reports the open client, or the configured build once nothing is open.
      discoverDiscord: async () => [closed ? configured : open],
      stopDiscord: async () => { closed = true; },
      launchDiscord: async apps => { calls.push(["launch", apps]); closed = false; },
      start: async () => {
        if (rollback) throw new Error("synthetic startup failure");
        setInspection({ active: true, owned: true, reliable: true });
      },
    });
    files.set(String.raw`C:\native-data\wireguard.conf`, goodConfig);
    assert.equal((await backend.execute("connect", {})).success, !rollback);
    if (!rollback) assert.equal((await backend.execute("disconnect", {})).success, true);
    assert.deepEqual(calls.filter(call => call[0] === "launch").map(call => call[1]), rollback ? [[open]] : [[open], [open]]);
  });
}

test("rollback rediscovers Discord when startup throws without an active tunnel", async () => {
  const old = String.raw`C:\Discord\app-1.0.9258\Discord.exe`;
  const updated = String.raw`C:\Discord\app-1.0.9259\Discord.exe`;
  let current = old;
  const { backend, calls, files } = harness({
    discoverDiscord: async () => [current],
    start: async () => { current = updated; throw new Error("synthetic startup failure"); },
  });
  files.set(String.raw`C:\native-data\wireguard.conf`, goodConfig);
  const result = await backend.execute("connect", {});
  assert.equal(result.success, false);
  assert.equal(result.code, "START_FAILED_UNCLASSIFIED");
  assert.deepEqual(calls.find(c => c[0] === "launch")[1], [updated]);
  assert.equal(calls.some(c => c[0] === "stop"), false);
});

test("rollback forces a fresh inspection instead of reusing a cooling-down read", async () => {
  let phase = "guard";
  let forced = 0;
  const { backend, calls, files } = harness({
    inspect: async (_path, options) => {
      if (!options?.force) return { active: false, owned: false, reliable: false };
      forced += 1;
      if (phase === "guard") return { active: false, owned: false, reliable: true };
      return forced === 2
        ? { active: true, owned: true, reliable: true }
        : { active: false, owned: false, reliable: true };
    },
    start: async () => { phase = "rollback"; throw new Error("synthetic startup failure"); },
  });
  files.set(String.raw`C:\native-data\wireguard.conf`, goodConfig);
  assert.equal((await backend.execute("connect", {})).success, false);
  assert.equal(forced, 3);
  assert.equal(calls.filter(call => call[0] === "stop").length, 1);
  assert.equal(calls.filter(call => call[0] === "launch").length, 1);
});

for (const rollback of [false, true]) {
  for (const hasUpdatedPtb of [false, true]) {
    test(`rediscovery retains the selected Discord flavour (rollback: ${rollback}, updated PTB: ${hasUpdatedPtb})`, async () => {
      const ptb = String.raw`C:\DiscordPTB\app-1.0.1\DiscordPTB.exe`;
      const updatedPtb = String.raw`C:\DiscordPTB\app-1.0.2\DiscordPTB.exe`;
      const stable = String.raw`C:\Discord\app-1.0.2\Discord.exe`;
      const expected = hasUpdatedPtb ? updatedPtb : ptb;
      let started = false;
      const { backend, calls, files, setInspection } = harness({
        discoverDiscord: async () => started ? (hasUpdatedPtb ? [stable, updatedPtb] : [stable]) : [ptb],
        start: async () => {
          started = true;
          if (rollback) throw new Error("synthetic startup failure");
          setInspection({ active: true, owned: true, reliable: true });
        },
      });
      files.set(String.raw`C:\native-data\wireguard.conf`, goodConfig);
      assert.equal((await backend.execute("connect", {})).success, !rollback);
      assert.deepEqual(calls.find(c => c[0] === "launch")[1], [expected]);
      if (!rollback) {
        assert.equal((await backend.execute("disconnect", {})).success, true);
        assert.deepEqual(calls.filter(c => c[0] === "close-discord").map(c => c[1]), [[ptb], [expected]]);
      } else {
        assert.equal(calls.some(c => c[0] === "stop"), false);
      }
    });
  }
}

for (const rollback of [false, true]) {
  test(`rediscovery preserves every selected client when only stable is found (rollback: ${rollback})`, async () => {
    const stable = String.raw`C:\Discord\app-1.0.1\Discord.exe`;
    const ptb = String.raw`C:\DiscordPTB\app-1.0.1\DiscordPTB.exe`;
    const selected = [stable, ptb];
    let started = false;
    const { backend, calls, files, setInspection } = harness({
      discoverDiscord: async () => started ? [stable] : selected,
      start: async () => {
        started = true;
        if (rollback) throw new Error("synthetic startup failure");
        setInspection({ active: true, owned: true, reliable: true });
      },
    });
    files.set(String.raw`C:\native-data\wireguard.conf`, goodConfig);
    assert.equal((await backend.execute("connect", {})).success, !rollback);
    assert.deepEqual(calls.find(c => c[0] === "launch")[1], selected);
    if (!rollback) {
      assert.equal((await backend.execute("disconnect", {})).success, true);
      assert.deepEqual(calls.filter(c => c[0] === "close-discord").map(c => c[1]), [selected, selected]);
    } else {
      assert.equal(calls.some(c => c[0] === "stop"), false);
    }
  });
}

for (const rollback of [false, true]) {
  test(`rediscovery does not substitute another installation of the same flavour (rollback: ${rollback})`, async () => {
    const selected = String.raw`C:\Program Files\Discord\app-1.0.1\Discord.exe`;
    const other = String.raw`C:\Users\fixture\AppData\Local\Discord\app-1.0.2\Discord.exe`;
    let started = false;
    const { backend, calls, files, setInspection } = harness({
      discoverDiscord: async () => [started ? other : selected],
      start: async () => {
        started = true;
        if (rollback) throw new Error("synthetic startup failure");
        setInspection({ active: true, owned: true, reliable: true });
      },
    });
    files.set(String.raw`C:\native-data\wireguard.conf`, goodConfig);
    assert.equal((await backend.execute("connect", {})).success, !rollback);
    assert.deepEqual(calls.find(c => c[0] === "launch")[1], [selected]);
    if (!rollback) {
      assert.equal((await backend.execute("disconnect", {})).success, true);
      assert.deepEqual(calls.filter(c => c[0] === "close-discord").map(c => c[1]), [[selected], [selected]]);
    } else {
      assert.equal(calls.some(c => c[0] === "stop"), false);
    }
  });
}

test("cancellation during post-start rediscovery restores Discord only after tunnel cleanup", async () => {
  let started = false, cancelled = false;
  const { backend, calls, files, setInspection } = harness({
    discoverDiscord: async () => {
      if (started && !cancelled) {
        cancelled = true;
        await backend.execute("cancel", {});
      }
      return [String.raw`C:\Discord\Discord.exe`];
    },
    start: async () => { started = true; setInspection({ active: true, owned: true, reliable: true }); },
    launchDiscord: async (_apps, signal) => {
      assert.equal(signal, undefined, "only rollback may launch after cancellation");
      assert.equal(calls.some(c => c[0] === "stop"), true);
      calls.push(["launch"]);
    },
  });
  files.set(String.raw`C:\native-data\wireguard.conf`, goodConfig);
  const result = await backend.execute("connect", {});
  assert.equal(result.success, false);
  assert.equal(result.code, "CAPTCHA_CANCELLED");
  assert.deepEqual(calls.filter(c => c[0] === "stop" || c[0] === "launch").map(c => c[0]), ["stop", "launch"]);
});

for (const failsStart of [false, true]) {
  test(`relaunch retains the selected Discord list when rediscovery throws (rollback: ${failsStart})`, async () => {
    let started = false;
    const { backend, calls, files, setInspection } = harness({
      discoverDiscord: async () => { if (started) throw new Error("synthetic discovery failure"); return [String.raw`C:\Discord\Discord.exe`]; },
      start: async () => {
        started = true;
        if (failsStart) throw new Error("synthetic startup failure");
        setInspection({ active: true, owned: true, reliable: true });
      },
    });
    files.set(String.raw`C:\native-data\wireguard.conf`, goodConfig);
    assert.equal((await backend.execute("connect", {})).success, !failsStart);
    assert.deepEqual(calls.find(c => c[0] === "launch")[1], [String.raw`C:\Discord\Discord.exe`]);
  });
}

test("Discord launch failure rolls back only the owned tunnel and is not swallowed", async () => {
  const { backend, calls, files, setInspection } = harness({
    start: async () => { calls.push(["start"]); setInspection({ active: true, owned: true, reliable: true }); },
    launchDiscord: async () => { throw new Error("synthetic spawn failure"); },
  });
  files.set("C:\\native-data\\wireguard.conf", goodConfig);
  const result = await backend.execute("connect", {});
  assert.equal(result.success, false);
  assert.ok(calls.some(c => c[0] === "stop"));
  assert.equal((await backend.execute("snapshot", {})).connected, false);
});

test("failed tunneled relaunch restores Discord only after verified tunnel removal", async () => {
  let launches = 0;
  const { backend, files, setInspection, calls } = harness({
    start: async () => setInspection({ active: true, owned: true, reliable: true }),
    launchDiscord: async () => {
      if (++launches === 1) throw new Error("synthetic first launch failure");
      assert.equal((await backend.execute("snapshot", {})).tunnelActive, false);
      calls.push(["restored"]);
    },
  });
  files.set("C:\\native-data\\wireguard.conf", goodConfig);
  assert.equal((await backend.execute("connect", {})).success, false);
  assert.equal(launches, 2);
  assert.deepEqual(calls.filter(c => ["stop", "restored"].includes(c[0])).map(c => c[0]), ["stop", "restored"]);
});

test("unverified route returns an explicit warning while keeping Disconnect available", async () => {
  const { backend, files, setInspection } = harness({
    start: async () => setInspection({ active: true, owned: true, reliable: true }),
    verifyRoute: async () => ({ verified: false, reason: "same_as_direct" }),
  });
  files.set("C:\\native-data\\wireguard.conf", goodConfig);
  const result = await backend.execute("connect", {});
  assert.equal(result.success, false);
  assert.equal(result.code, "ROUTE_UNVERIFIED");
  const snapshot = await backend.execute("snapshot", {});
  assert.equal(snapshot.connected, false);
  assert.equal(snapshot.tunnelActive, true);
});

test("a transient first proof is retried and connects", async () => {
  let probes = 0;
  const sleeps = [];
  const diag = createDiagnostics();
  const { backend, calls, files, setInspection } = harness({
    start: async () => setInspection({ active: true, owned: true, reliable: true }),
    verifyRoute: async () => {
      probes += 1;
      return probes === 1 ? { verified: false, reason: "discord_failed" } : { verified: true, reason: "verified" };
    },
    sleep: async ms => { sleeps.push(ms); },
    diag,
  });
  files.set("C:\\native-data\\wireguard.conf", goodConfig);
  const result = await backend.execute("connect", {});
  assert.equal(result.success, true);
  assert.equal(probes, 2);
  assert.deepEqual(sleeps, [2_000]);
  assert.equal(diag.recent().filter(line => line.includes("ROUTE_PROOF_RETRY")).length, 1);
  assert.ok(!calls.some(call => call[0] === "stop"), "a retried success must not roll back the tunnel");
});

test("three failed proofs report unverified with three attempts and bounded sleeps", async () => {
  let time = 1_000_000;
  const sleeps = [];
  const diag = createDiagnostics();
  const { backend, files, setInspection } = harness({
    now: () => time,
    start: async () => setInspection({ active: true, owned: true, reliable: true }),
    verifyRoute: async () => ({ verified: false, reason: "discord_failed" }),
    sleep: async ms => { sleeps.push(ms); time += ms; },
    diag,
  });
  files.set("C:\\native-data\\wireguard.conf", goodConfig);
  const result = await backend.execute("connect", {});
  assert.equal(result.code, "ROUTE_UNVERIFIED");
  assert.equal((await backend.execute("snapshot", {})).tunnelActive, true);
  assert.match(diag.recent().find(line => line.includes("ROUTE_UNVERIFIED")), /attempts=3/);
  assert.deepEqual(sleeps, [2_000, 4_000]);
  assert.ok(sleeps.reduce((total, value) => total + value, 0) <= 20_000);
});

test("a deterministic probe_unavailable is not retried", async () => {
  let probes = 0;
  let sleeps = 0;
  const { backend, files, setInspection } = harness({
    start: async () => setInspection({ active: true, owned: true, reliable: true }),
    verifyRoute: async () => { probes += 1; return { verified: false, reason: "probe_unavailable" }; },
    sleep: async () => { sleeps += 1; },
  });
  files.set("C:\\native-data\\wireguard.conf", goodConfig);
  const result = await backend.execute("connect", {});
  assert.equal(result.code, "ROUTE_UNVERIFIED");
  assert.equal(probes, 1);
  assert.equal(sleeps, 0);
});

test("a cancel during the retry sleep rolls back without another proof", async () => {
  let probes = 0;
  let sleepStarted;
  let releaseSleep;
  const started = new Promise(resolve => { sleepStarted = resolve; });
  const parked = new Promise(resolve => { releaseSleep = resolve; });
  const { backend, calls, files, setInspection } = harness({
    start: async () => setInspection({ active: true, owned: true, reliable: true }),
    verifyRoute: async () => { probes += 1; return { verified: false, reason: "discord_failed" }; },
    // Deliberately ignores the signal: only the explicit operation.isCurrent() check
    // after the wait can stop the loop, so a removed check calls verifyRoute again.
    sleep: () => { sleepStarted(); return parked; },
  });
  files.set("C:\\native-data\\wireguard.conf", goodConfig);
  const connecting = backend.execute("connect", {});
  await started;
  await backend.execute("cancel", {});
  releaseSleep();
  const result = await connecting;
  assert.equal(result.success, false);
  assert.equal(result.code, "CAPTCHA_CANCELLED");
  assert.equal(probes, 1, "no proof runs after the cancel wakes the sleep");
  assert.ok(calls.some(call => call[0] === "stop"), "the tunnel is rolled back");
});

test("the settle window blocks a third attempt at the 14-second boundary", async () => {
  let time = 1_000_000;
  let probes = 0;
  const sleeps = [];
  const { backend, files, setInspection } = harness({
    now: () => time,
    start: async () => setInspection({ active: true, owned: true, reliable: true }),
    verifyRoute: async () => {
      probes += 1;
      if (probes === 1) time += 12_000;
      return { verified: false, reason: "discord_failed" };
    },
    sleep: async ms => { sleeps.push(ms); time += ms; },
  });
  files.set("C:\\native-data\\wireguard.conf", goodConfig);
  const result = await backend.execute("connect", {});
  assert.equal(result.code, "ROUTE_UNVERIFIED");
  assert.equal(probes, 2, "a third attempt must not start with 2 s left after its delay");
  assert.deepEqual(sleeps, [2_000]);
});

test("a hanging retry probe is cut off at the settle deadline", async () => {
  let time = 2_000_000;
  let probes = 0;
  let probe2Signal = null;
  let releaseProbe2 = null;
  const probe2Pending = new Promise(resolve => { releaseProbe2 = resolve; });
  const diag = createDiagnostics();
  const { backend, files, setInspection } = harness({
    now: () => time,
    start: async () => setInspection({ active: true, owned: true, reliable: true }),
    verifyRoute: async signal => {
      probes += 1;
      if (probes === 1) {
        time += 12_950;
        return { verified: false, reason: "discord_failed" };
      }
      probe2Signal = signal;
      return probe2Pending;
    },
    sleep: async ms => { time += ms; },
    diag,
  });
  files.set("C:\\native-data\\wireguard.conf", goodConfig);
  const startedAt = Date.now();
  const result = await Promise.race([
    backend.execute("connect", {}),
    new Promise((_, reject) => setTimeout(() => reject(new Error("connect exceeded the settle window")), 7_500)),
  ]);
  const elapsed = Date.now() - startedAt;
  assert.equal(result.code, "ROUTE_UNVERIFIED");
  assert.ok(elapsed < 6_000, `connect returned after ${elapsed} ms`);
  assert.ok(probe2Signal?.aborted, "the retry probe is aborted at the deadline");
  const line = diag.recent().find(entry => entry.includes("ROUTE_UNVERIFIED"));
  assert.match(line, /reason=DISCORD_FAILED/);
  assert.match(line, /attempts=2/);
  assert.equal((await backend.execute("snapshot", {})).tunnelActive, true);
  // A late verdict from the abandoned probe must not revive the tunnel.
  releaseProbe2({ verified: true, reason: "verified" });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal((await backend.execute("snapshot", {})).connected, false,
    "a late verdict from the timed-out probe is discarded");
});

test("a budget that expires during the tunnel check discards the late verdict", async () => {
  let time = 3_000_000;
  let probes = 0;
  let tunnelStarted = false;
  let released = false;
  let parkedOnce = false;
  let releaseInspect;
  const parked = new Promise(resolve => { releaseInspect = resolve; });
  const { backend, files } = harness({
    now: () => time,
    inspect: async () => {
      if (!tunnelStarted) return { active: false, owned: false, reliable: true };
      if (probes >= 2 && !released && !parkedOnce) {
        parkedOnce = true;
        await parked;
      }
      return { active: true, owned: true, reliable: true };
    },
    start: async () => { tunnelStarted = true; },
    verifyRoute: async () => {
      probes += 1;
      if (probes === 1) {
        time += 12_950;
        return { verified: false, reason: "discord_failed" };
      }
      return { verified: true, reason: "verified" };
    },
    sleep: async ms => { time += ms; },
  });
  files.set("C:\\native-data\\wireguard.conf", goodConfig);
  // checkRouteBounded's deadline timer is unref'd, so the test needs its own handle.
  const keepalive = setTimeout(() => {}, 7_000);
  let result;
  try {
    result = await backend.execute("connect", {});
  } finally {
    clearTimeout(keepalive);
  }
  assert.equal(result.code, "ROUTE_UNVERIFIED");
  assert.equal((await backend.execute("snapshot", {})).connected, false);
  released = true;
  releaseInspect();
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(probes, 2);
  assert.equal((await backend.execute("snapshot", {})).connected, false,
    "a verdict from an expired budget must not publish connected");
});

test("status rechecks route health without keeping a stale verified badge", async () => {
  let now = 1_000, healthy = true, probes = 0;
  const pending = [];
  const { backend, files, setInspection } = harness({
    now: () => now,
    start: async () => setInspection({ active: true, owned: true, reliable: true }),
    verifyRoute: async () => {
      probes++;
      if (probes === 1) return { verified: healthy, reason: healthy ? "verified" : "probe_failed" };
      return new Promise(resolve => pending.push(() => resolve({ verified: healthy, reason: healthy ? "verified" : "probe_failed" })));
    },
  });
  files.set("C:\\native-data\\wireguard.conf", goodConfig);
  await backend.execute("connect", {});
  assert.equal((await backend.execute("snapshot", {})).connected, true);
  healthy = false; now += 31_000;
  // Item 1A: the re-check runs in the background, so the first stale snapshot keeps the
  // previous verdict and the next one reports the new one.
  const stale = await backend.execute("snapshot", {});
  assert.equal(stale.connected, true);
  assert.equal(stale.routeRechecking, true);
  pending.forEach(release => release());
  await flush();
  assert.equal((await backend.execute("snapshot", {})).connected, false);
  assert.equal(probes, 2);
  assert.equal((await backend.execute("snapshot", {})).tunnelActive, true);
});

const flush = () => new Promise(resolve => setImmediate(resolve));
const gate = () => { let release; const promise = new Promise(resolve => { release = resolve; }); return { promise, release }; };

function routeHarness(overrides = {}) {
  const state = { now: 1_000, calls: 0, signals: [], gates: [] };
  const { backend, files, setInspection } = harness({
    now: () => state.now,
    start: async () => setInspection({ active: true, owned: true, reliable: true }),
    verifyRoute: async signal => {
      state.calls++; state.signals.push(signal);
      if (state.calls === 1) return { verified: true, reason: "verified" };
      const pending = gate();
      state.gates.push(pending);
      return pending.promise;
    },
    ...overrides,
  });
  files.set("C:\\native-data\\wireguard.conf", goodConfig);
  return { backend, files, setInspection, state };
}

test("snapshot never blocks on a slow route re-check", async () => {
  const { backend, state } = routeHarness();
  assert.equal((await backend.execute("connect", {})).success, true);
  state.now += 31_000;
  const result = await Promise.race([backend.execute("snapshot", {}),
    new Promise(resolve => setTimeout(() => resolve("blocked"), 500))]);
  assert.notEqual(result, "blocked");
  assert.equal(result.connected, true);
  assert.equal(result.routeRechecking, true);
  assert.ok(result.routeCheckedAgeMs >= 31_000);
  state.gates.forEach(g => g.release({ verified: true, reason: "verified" }));
  await flush();
});

test("concurrent snapshots share a single route re-check", async () => {
  const { backend, state } = routeHarness();
  await backend.execute("connect", {});
  state.now += 31_000;
  await Promise.all([backend.execute("snapshot", {}), backend.execute("snapshot", {})]);
  assert.equal(state.calls, 2, "one connect probe plus one shared re-check");
  state.gates.forEach(g => g.release({ verified: true, reason: "verified" }));
  await flush();
});

test("a fresh re-check completion replaces the stored verdict", async () => {
  const { backend, state } = routeHarness();
  await backend.execute("connect", {});
  state.now += 31_000;
  const stale = await backend.execute("snapshot", {});
  assert.equal(stale.routeRechecking, true);
  state.gates.forEach(g => g.release({ verified: false, reason: "probe_failed" }));
  await flush();
  const fresh = await backend.execute("snapshot", {});
  assert.equal(fresh.connected, false);
  assert.equal(fresh.routeRechecking, false);
  assert.match((await backend.execute("diagnostics", {})).text, /Route check: probe_failed/);
});

test("a re-check that finishes after disconnect never marks the tunnel verified", async () => {
  const { backend, state } = routeHarness();
  await backend.execute("connect", {});
  state.now += 31_000;
  assert.equal((await backend.execute("snapshot", {})).routeRechecking, true);
  await backend.execute("disconnect", {});
  state.gates.forEach(g => g.release({ verified: true, reason: "verified" }));
  await flush();
  assert.match((await backend.execute("diagnostics", {})).text, /Route check: not_checked/);
  assert.equal((await backend.execute("snapshot", {})).connected, false);
});

test("a tunnel that disappears without a Brisa command aborts its re-check", async () => {
  const { backend, state, setInspection } = routeHarness();
  await backend.execute("connect", {});
  state.now += 31_000;
  await backend.execute("snapshot", {});
  const pendingSignal = state.signals.at(-1);
  setInspection({ active: false, owned: false, reliable: true });
  await backend.execute("snapshot", {});
  assert.equal(pendingSignal.aborted, true, "the orphaned probes are aborted, not left to time out");
  state.gates.forEach(g => g.release({ verified: true, reason: "verified" }));
  await flush();
  setInspection({ active: true, owned: true, reliable: true });
  assert.equal((await backend.execute("snapshot", {})).connected, false);
  assert.match((await backend.execute("diagnostics", {})).text, /Route check: not_checked/);
});

test("a replaced owned tunnel in the same generation drops the old verdict", async () => {
  const { backend, state, setInspection } = routeHarness({
    start: async () => setInspection({ active: true, owned: true, reliable: true, processIds: [10], services: [] }),
  });
  await backend.execute("connect", {});
  state.now += 31_000;
  await backend.execute("snapshot", {});
  setInspection({ active: true, owned: true, reliable: true, processIds: [11], services: [] });
  await backend.execute("snapshot", {});
  // Release only the superseded re-check; the replacement tunnel's own check is still pending.
  state.gates[0].release({ verified: true, reason: "verified" });
  await flush();
  assert.match((await backend.execute("diagnostics", {})).text, /Route check: not_checked/);
  assert.equal((await backend.execute("snapshot", {})).connected, false);
  state.gates.forEach(g => g.release({ verified: true, reason: "verified" }));
  await flush();
});

test("cancel discards an in-flight re-check but keeps a healthy verdict", async () => {
  const { backend, state } = routeHarness();
  await backend.execute("connect", {});
  state.now += 31_000;
  await backend.execute("snapshot", {});
  await backend.execute("cancel", {});
  state.gates.forEach(g => g.release({ verified: true, reason: "verified" }));
  await flush();
  assert.match((await backend.execute("diagnostics", {})).text, /Route check: verified/);
  await backend.execute("snapshot", {});
  assert.equal(state.calls, 3, "the discarded completion starts a fresh re-check");
  state.gates.forEach(g => g.release({ verified: true, reason: "verified" }));
  await flush();
});

test("cancel aborts the in-flight background probes", async () => {
  const { backend, state } = routeHarness();
  await backend.execute("connect", {});
  state.now += 31_000;
  await backend.execute("snapshot", {});
  const pendingSignal = state.signals.at(-1);
  await backend.execute("cancel", {});
  assert.equal(pendingSignal.aborted, true, "the probe process is stopped, not left to time out");
  state.gates.forEach(g => g.release({ verified: true, reason: "verified" }));
  await flush();
});

test("connect still awaits the initial route proof", async () => {
  const proof = gate();
  const { backend, files, setInspection } = harness({
    start: async () => setInspection({ active: true, owned: true, reliable: true }),
    verifyRoute: async () => proof.promise,
  });
  files.set("C:\\native-data\\wireguard.conf", goodConfig);
  let settled = false;
  const connecting = backend.execute("connect", {}).then(value => { settled = true; return value; });
  await flush();
  assert.equal(settled, false);
  assert.equal((await backend.execute("snapshot", {})).connected, false);
  proof.release({ verified: true, reason: "verified" });
  assert.equal((await connecting).success, true);
  assert.equal((await backend.execute("snapshot", {})).connected, true);
});

test("cancelling during the initial proof cleans up and discards the late verdict", async () => {
  const proof = gate();
  const { backend, calls, files, setInspection } = harness({
    start: async () => setInspection({ active: true, owned: true, reliable: true }),
    verifyRoute: async () => proof.promise,
  });
  files.set("C:\\native-data\\wireguard.conf", goodConfig);
  const connecting = backend.execute("connect", {});
  await flush();
  await backend.execute("cancel", {});
  proof.release({ verified: true, reason: "verified" });
  const result = await connecting;
  assert.equal(result.success, false);
  assert.ok(calls.some(c => c[0] === "stop"), "the owned tunnel is cleaned up");
  assert.ok(calls.some(c => c[0] === "launch"), "Discord is restored");
  await flush();
  assert.match((await backend.execute("diagnostics", {})).text, /Route check: not_checked/);
});

test("a verdict older than the cap never counts as connected", async () => {
  const { backend, state } = routeHarness();
  await backend.execute("connect", {});
  state.now += 31_000;
  await backend.execute("snapshot", {});
  state.now += 100_000;
  const stale = await backend.execute("snapshot", {});
  assert.equal(stale.connected, false);
  assert.equal(stale.readiness, "unverified");
  state.gates.forEach(g => g.release({ verified: true, reason: "verified" }));
  await flush();
});

test("a reconnect keeps the proof it just earned", async () => {
  let now = 1_000, pids = 0, proofs = 0;
  const { backend, files, setInspection } = harness({
    now: () => now,
    start: async () => { pids += 1; setInspection({ active: true, owned: true, reliable: true, processIds: [pids], services: [] }); },
    verifyRoute: async () => { proofs += 1; return { verified: true, reason: "verified" }; },
  });
  files.set("C:\\native-data\\wireguard.conf", goodConfig);
  assert.equal((await backend.execute("connect", {})).success, true);
  assert.equal((await backend.execute("snapshot", {})).connected, true);
  await backend.execute("disconnect", {});
  now += 1_000;
  assert.equal((await backend.execute("connect", {})).success, true);
  // No snapshot and no poll during the second connect: the new tunnel's identity must not
  // be mistaken for a replacement of the first one.
  const after = await backend.execute("snapshot", {});
  assert.equal(after.connected, true, "the fresh proof survives the first snapshot");
  assert.equal(proofs, 2);
});

test("a re-check that finishes after the tunnel died, with no snapshot in between, is discarded", async () => {
  const { backend, state, setInspection } = routeHarness();
  await backend.execute("connect", {});
  state.now += 31_000;
  await backend.execute("snapshot", {});
  // The tunnel dies with no snapshot to observe it: only the completion inspection can tell.
  setInspection({ active: false, owned: false, reliable: true });
  state.gates.forEach(g => g.release({ verified: true, reason: "verified" }));
  await flush();
  assert.match((await backend.execute("diagnostics", {})).text, /Route check: not_checked/);
});

test("a replaced tunnel with no snapshot in between cannot inherit the old proof", async () => {
  const { backend, state, setInspection } = routeHarness({
    start: async () => setInspection({ active: true, owned: true, reliable: true, processIds: [10], services: [] }),
  });
  await backend.execute("connect", {});
  state.now += 31_000;
  await backend.execute("snapshot", {});
  setInspection({ active: true, owned: true, reliable: true, processIds: [11], services: [] });
  state.gates.forEach(g => g.release({ verified: true, reason: "verified" }));
  await flush();
  assert.match((await backend.execute("diagnostics", {})).text, /Route check: not_checked/);
});

test("connect fails instead of reporting success when the tunnel dies before its proof lands", async () => {
  const proof = gate();
  const { backend, files, setInspection } = harness({
    start: async () => setInspection({ active: true, owned: true, reliable: true }),
    verifyRoute: async () => proof.promise,
  });
  files.set("C:\\native-data\\wireguard.conf", goodConfig);
  const connecting = backend.execute("connect", {});
  await flush();
  setInspection({ active: false, owned: false, reliable: true });
  proof.release({ verified: true, reason: "verified" });
  const result = await connecting;
  assert.equal(result.success, false);
  assert.match(result.message, /could not be started/i);
  await flush();
  assert.match((await backend.execute("diagnostics", {})).text, /Route check: not_checked/);
});

test("waitForIdle joins cancelled work instead of acknowledging early", async () => {
  let release, began;
  const blocked = new Promise(r => release = r), started = new Promise(r => began = r);
  const { backend } = harness({ login: async () => { began(); await blocked; return { success: true }; } });
  const pending = backend.execute("login", { username: "fixture", password: "synthetic" });
  await started; await backend.execute("cancel", {});
  let joined = false;
  const idle = backend.execute("waitForIdle", {}).then(() => { joined = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(joined, false);
  release(); await pending; await idle;
  assert.equal(joined, true);
});

test("cancellation keeps the mutation lock until owned cleanup has finished", async () => {
  let releaseStart, startBegan, releaseStop, stopBegan;
  const starting = new Promise(r => startBegan = r), blockedStart = new Promise(r => releaseStart = r);
  const stopping = new Promise(r => stopBegan = r), blockedStop = new Promise(r => releaseStop = r);
  const { backend, files, setInspection } = harness({
    start: async () => { startBegan(); await blockedStart; setInspection({ active: true, owned: true, reliable: true }); },
    stop: async () => { stopBegan(); await blockedStop; return { stopped: true }; },
  });
  files.set("C:\\native-data\\wireguard.conf", goodConfig);
  const pending = backend.execute("connect", {});
  await starting; await backend.execute("cancel", {}); releaseStart(); await stopping;
  const overlap = backend.execute("disconnect", {});
  await new Promise(resolve => setImmediate(resolve));
  releaseStop(); await pending;
  const concurrent = await overlap;
  assert.equal(concurrent.success, false);
  assert.match(concurrent.message, /still running/);
});

test("disconnect closes Discord before removing the filter then confirms the normal relaunch", async () => {
  const { backend, calls, setInspection } = harness();
  setInspection({ active: true, owned: true, reliable: true });
  assert.equal((await backend.execute("disconnect", {})).success, true);
  assert.deepEqual(calls.filter(c => ["close-discord", "stop", "launch"].includes(c[0])).map(c => c[0]),
    ["close-discord", "stop", "launch"]);
});

test("a surviving owned WireSock process alone is never reported connected", async () => {
  const { backend, setInspection } = harness();
  setInspection({ active: true, owned: true, reliable: true });
  const snapshot = await backend.execute("snapshot", {});
  assert.equal(snapshot.connected, false);
  assert.equal(snapshot.tunnelActive, true);
  assert.equal(snapshot.readiness, "unverified");
  const result = await backend.execute("connect", {});
  assert.equal(result.success, false, "an orphan process cannot short-circuit activation as a success");
});

test("snapshot exposes the exact contract and obtains username from the owned-session helper", async () => {
  const { backend } = harness();
  assert.deepEqual(await backend.execute("snapshot", {}), {
    connected: false,
    tunnelActive: false,
    readiness: "inactive",
    discordRunning: false,
    stage: "idle",
    externalTunnel: false,
    reliable: true,
    installerUnknown: false,
    sdkMissing: false,
    inspectionReliable: true,
    signedIn: true,
    username: "own-user",
    route: null,
    mode: "proton",
    routeCheckedAgeMs: null,
    routeRechecking: false,
    hasOwnedTunnel: false,
    requiresElevation: false,
  });
});

test("a proved absence is reported only after the probe answers", async () => {
  let resolveProbe;
  const probe = new Promise(resolve => { resolveProbe = resolve; });
  const { backend } = harness({ probeSdk: () => probe });
  const pending = await backend.execute("snapshot", {});
  assert.equal(pending.sdkMissing, false, "no answer before the probe resolves");
  resolveProbe({ parsed: true, candidates: [] });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await backend.execute("snapshot", {})).sdkMissing, true);
});

test("a probe that finishes after a successful start cannot report the SDK missing", async () => {
  let resolveProbe;
  const probe = new Promise(resolve => { resolveProbe = resolve; });
  const { backend, files, setInspection } = harness({
    probeSdk: () => probe,
    start: async () => { setInspection({ active: true, owned: true, reliable: true }); return {}; },
  });
  files.set("C:\\native-data\\wireguard.conf", goodConfig);
  assert.equal((await backend.execute("snapshot", {})).sdkMissing, false);
  assert.equal((await backend.execute("connect", {})).success, true);
  resolveProbe({ parsed: true, candidates: [] });
  await new Promise(resolve => setImmediate(resolve));
  const after = await backend.execute("snapshot", {});
  assert.equal(after.sdkMissing, false, "the start proved the SDK is present");
});

test("mutations are gated by their actual effects, not by a blanket WireSock check", async () => {
  const external = { active: true, owned: false, reliable: true, reason: "GUI active" };
  const unreliable = { active: false, owned: false, reliable: false, reason: "unknown" };
  // Tunnel control stays fail-closed in both states.
  for (const blocked of [external, unreliable]) {
    for (const command of ["connect", "disconnect"]) {
      const { backend, calls, setInspection } = harness();
      setInspection(blocked);
      const result = await backend.execute(command, {});
      assert.equal(result.success, false, `${command} must stay closed`);
      assert.deepEqual(calls.filter(c => ["close-discord", "start", "stop", "launch"].includes(c[0])), []);
    }
  }
  // Sign-in and import touch no WireSock resource, so a foreign or unreadable tunnel must
  // not block them. This is what made an unelevated autostart useless.
  for (const allowed of [external, unreliable]) {
    const signingIn = harness();
    signingIn.setInspection(allowed);
    assert.equal((await signingIn.backend.execute("login", { username: "u", password: "p" })).success, true, "login");
    const importing = harness();
    importing.setInspection(allowed);
    assert.equal((await importing.backend.execute("importConfig", { path: String.raw`C:\picked\route.conf` })).success, true, "importConfig");
    // An invalid file is still refused on its own merits.
    importing.files.set("C:\\picked\\bad.conf", "not a wireguard profile");
    assert.equal((await importing.backend.execute("importConfig", { path: "C:\\picked\\bad.conf" })).success, false, "invalid import");
  }
  // A fresh, idle profile operation is allowed even when the state is unreadable.
  const idle = harness();
  idle.setInspection(unreliable);
  assert.equal((await idle.backend.execute("optimize", {})).success, true, "optimize");
  // Known native presence still blocks profile operations.
  const owned = harness();
  owned.setInspection({ active: true, owned: true, reliable: true });
  assert.equal((await owned.backend.execute("optimize", {})).success, false);
  assert.equal((await owned.backend.execute("logout", {})).success, false);
});

test("login propagates the selected human-verification method without persisting secrets", async () => {
  const { backend, calls, files } = harness();
  const result = await backend.execute("login", {
    username: "alice", password: "private", humanVerificationToken: "opaque", humanVerificationMethod: "ownership-email",
  });
  assert.equal(result.success, true);
  assert.equal(calls[0][2], "ownership-email");
  assert.equal([...files.values()].some(value => String(value).includes("private") || String(value).includes("opaque")), false);
});

test("cancel aborts an in-flight login and prevents stale success", async () => {
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  let staged;
  const started = new Promise(resolve => { staged = resolve; });
  const { backend } = harness({
    login: async (_d, _u, _p, _t, _h, operation) => {
      staged();
      await pending;
      return operation.isCurrent() ? { success: true } : { success: false, code: "CAPTCHA_CANCELLED", message: "cancelled" };
    },
  });
  const login = backend.execute("login", { username: "u", password: "p" });
  await started;
  assert.deepEqual(await backend.execute("cancel", {}), { success: true });
  release();
  assert.deepEqual(await login, { success: false, code: "CAPTCHA_CANCELLED", message: "Operation cancelled." });
});

test("mutating commands are serialized while cancel remains independently accepted", async () => {
  let release;
  let staged;
  const pending = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { staged = resolve; });
  const { backend } = harness({
    login: async () => { staged(); await pending; return { success: true }; },
  });
  const login = backend.execute("login", { username: "u", password: "p" });
  await started;
  assert.deepEqual(await backend.execute("optimize", {}), { success: false, code: "MUTATION_BUSY", message: "Another native backend operation is still running." });
  assert.deepEqual(await backend.execute("cancel", {}), { success: true });
  release();
  assert.equal((await login).success, false);
});

test("a cancel during the optimize guard stops before the scan begins", async () => {
  let release;
  let staged;
  const pending = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { staged = resolve; });
  const { backend, calls } = harness({
    inspect: async () => { staged(); await pending; return { active: false, owned: false, reliable: true }; },
  });
  const optimize = backend.execute("optimize", {});
  await started;
  assert.deepEqual(await backend.execute("cancel", {}), { success: true });
  release();
  assert.deepEqual(await optimize, { success: false, code: "CAPTCHA_CANCELLED", message: "Operation cancelled." });
  assert.equal(calls.some(call => call[0] === "generate"), false, "a cancelled guard never starts the scan");
  // The slot must be free right away: the user's next command is not answered MUTATION_BUSY.
  const after = await backend.execute("connect", {});
  assert.notEqual(after.code, "MUTATION_BUSY");
});

test("optimization uses own helper identity and leaves freeOnly unset until a plan is known", async () => {
  const { backend, calls } = harness();
  const result = await backend.execute("optimize", { country: "nl" });
  assert.equal(result.success, true);
  const options = calls.find(call => call[0] === "generate")[1];
  assert.equal(options.username, "own-user");
  assert.equal(options.countries, "NL");
  assert.equal(options.freeOnly, undefined);
  assert.equal(options.allowFreeFallback, true);
});

test("a known free plan still requests only free servers", async () => {
  const { backend, calls } = harness({ getPlan: async () => ({ success: true, status: "free" }) });
  assert.equal((await backend.execute("optimize", {})).success, true);
  assert.equal(calls.find(call => call[0] === "generate")[1].freeOnly, true);
  assert.equal(calls.find(call => call[0] === "generate")[1].allowFreeFallback, false);
});

test("the helper gets a paid-first free fallback only when the tier is unknown", async () => {
  const fallbackCalls = [];
  await withMockedProtonHelper(
    { code: 1, stdout: JSON.stringify({ success: false, code: "COUNTRY_UNAVAILABLE" }) + "\n" },
    installDir => generateOptimalProtonConfig(installDir, { username: "u", allowFreeFallback: true }),
    fallbackCalls,
  );
  assert.equal(fallbackCalls[0][1].includes("-allow-free-fallback"), true);
  assert.equal(fallbackCalls[0][1].includes("-free-only"), false);

  const freeCalls = [];
  await withMockedProtonHelper(
    { code: 1, stdout: JSON.stringify({ success: false, code: "COUNTRY_UNAVAILABLE" }) + "\n" },
    installDir => generateOptimalProtonConfig(installDir, { username: "u", freeOnly: true, allowFreeFallback: true }),
    freeCalls,
  );
  assert.equal(freeCalls[0][1].includes("-free-only"), true);
  assert.equal(freeCalls[0][1].includes("-allow-free-fallback"), false);

  const previewCalls = [];
  await withMockedProtonHelper(
    { code: 0, stdout: "[]\n" },
    installDir => getRoutePings(installDir, { username: "u", countries: ["IS"], allowFreeFallback: true }),
    previewCalls,
  );
  assert.equal(previewCalls[0][1].includes("-allow-free-fallback"), true);
});

test("import validates an explicit absolute .conf and writes only sanitized native-owned data", async () => {
  const { backend, calls, files } = harness();
  const result = await backend.execute("importConfig", { path: "C:\\picked\\route.conf" });
  assert.deepEqual(result, { success: true });
  assert.match(files.get("C:\\native-data\\imported.conf"), /AllowedApps = C:\\Discord\\Discord\.exe/);
  assert.equal(calls.some(call => call[0] === "start" || call[0] === "stop"), false);
  assert.deepEqual(await backend.execute("importConfig", { path: "relative.conf" }), { success: false, code: "PROFILE_PATH_NOT_ABSOLUTE", message: "Select an absolute WireGuard .conf file." });
});

test("disconnect mutates only when exact native-owned config is active", async () => {
  const { backend, calls, setInspection } = harness();
  setInspection({ active: true, owned: true, reliable: true, reason: null });
  assert.deepEqual(await backend.execute("disconnect", {}), { success: true });
  assert.deepEqual(calls.find(call => call[0] === "stop"), ["stop", "C:\\native-data\\native-wiresock.conf"]);
});

test("cancel while generated state is being saved never continues to discovery or start", async () => {
  let releaseWrite;
  let writeStarted;
  const pendingWrite = new Promise(resolve => { releaseWrite = resolve; });
  const beganWrite = new Promise(resolve => { writeStarted = resolve; });
  const { backend, calls, files } = harness({
    generate: async (_dir, options) => {
      calls.push(["generate", options]);
      files.set("C:\\native-data\\wireguard.conf", goodConfig);
      return { success: true, server: "NL#1", country: "NL", pingMs: 34 };
    },
    files: {
      readExplicit: async p => files.get(p) ?? "",
      readOwned: async p => files.get(p) ?? "",
      writeOwned: async (p, value) => {
        calls.push(["write", p]);
        if (p.endsWith("state.json")) { writeStarted(); await pendingWrite; }
        files.set(p, value);
      },
      removeOwned: async p => files.delete(p),
      existsOwned: async p => files.has(p),
    },
  });
  const connect = backend.execute("connect", {});
  await beganWrite;
  assert.deepEqual(await backend.execute("cancel", {}), { success: true });
  releaseWrite();
  assert.equal((await connect).success, false);
  assert.equal(calls.some(call => call[0] === "start" || call[0] === "launch"), false);
  assert.equal(JSON.parse(files.get("C:\\native-data\\state.json")).route, null);
});

test("cancel during Discord discovery prevents profile read and start", async () => {
  let release;
  let began;
  const pending = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { began = resolve; });
  const { backend, calls, files } = harness({
    discoverDiscord: async () => { began(); await pending; return ["C:\\Discord\\Discord.exe"]; },
  });
  files.set("C:\\native-data\\wireguard.conf", goodConfig);
  const connect = backend.execute("connect", {});
  await started;
  await backend.execute("cancel", {});
  release();
  assert.equal((await connect).success, false);
  assert.equal(calls.some(call => call[0] === "start"), false);
});

test("cancel during owned profile read prevents start", async () => {
  let release;
  let began;
  const pending = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { began = resolve; });
  const { backend, calls, files } = harness({
    files: {
      readExplicit: async p => files.get(p) ?? "",
      readOwned: async p => {
        if (p.endsWith("wireguard.conf")) { began(); await pending; }
        return files.get(p) ?? "";
      },
      writeOwned: async (p, value) => files.set(p, value),
      removeOwned: async p => files.delete(p),
      existsOwned: async p => files.has(p),
    },
  });
  files.set("C:\\native-data\\wireguard.conf", goodConfig);
  const connect = backend.execute("connect", {});
  await started;
  await backend.execute("cancel", {});
  release();
  assert.equal((await connect).success, false);
  assert.equal(calls.some(call => call[0] === "start"), false);
});

test("cancel during start restores Discord only after exact owned tunnel cleanup", async () => {
  let releaseStart;
  let startBegan;
  const pendingStart = new Promise(resolve => { releaseStart = resolve; });
  const beganStart = new Promise(resolve => { startBegan = resolve; });
  let inspection = { active: false, owned: false, reliable: true };
  const { backend, calls, files } = harness({
    inspect: async () => inspection,
    start: async () => { calls.push(["start"]); startBegan(); await pendingStart; inspection = { active: true, owned: true, reliable: true }; },
    stop: async p => { calls.push(["stop", p]); inspection = { active: false, owned: false, reliable: true }; return { stopped: true }; },
    launchDiscord: async () => { assert.equal(inspection.active, false); calls.push(["launch"]); },
  });
  files.set("C:\\native-data\\wireguard.conf", goodConfig);
  const connect = backend.execute("connect", {});
  await beganStart;
  await backend.execute("cancel", {});
  releaseStart();
  assert.equal((await connect).success, false);
  assert.deepEqual(calls.filter(call => call[0] === "stop"), [["stop", "C:\\native-data\\native-wiresock.conf"]]);
  assert.equal(calls.some(call => call[0] === "launch"), true);
});

test("logout removes Proton credentials and generated runtime profiles but preserves imported custom profile", async () => {
  const { backend, calls, files } = harness();
  files.set("C:\\native-data\\proton-session.json", "session");
  files.set("C:\\native-data\\proton-session.json.lock", "lock");
  files.set("C:\\native-data\\wireguard.conf", goodConfig);
  files.set("C:\\native-data\\native-wiresock.conf", goodConfig);
  files.set("C:\\native-data\\imported.conf", goodConfig);
  files.set("C:\\native-data\\state.json", JSON.stringify({ version: 1, mode: "proton", route: { server: "NL#1", country: "NL" } }));
  assert.deepEqual(await backend.execute("logout", {}), { success: true });
  assert.equal(files.has("C:\\native-data\\proton-session.json"), false);
  assert.equal(files.has("C:\\native-data\\wireguard.conf"), false);
  assert.equal(files.has("C:\\native-data\\native-wiresock.conf"), false);
  assert.equal(files.has("C:\\native-data\\imported.conf"), true);
  assert.equal(JSON.parse(files.get("C:\\native-data\\state.json")).route, null);
  assert.equal(calls.some(call => call[0] === "start"), false);
});

test("signed-out Proton mode cannot reuse a stale generated profile", async () => {
  const { backend, calls, files } = harness({ getSavedSessionUsername: async () => "" });
  files.set("C:\\native-data\\wireguard.conf", goodConfig);
  const result = await backend.execute("connect", {});
  assert.equal(result.success, false);
  assert.match(result.message, /Sign in/i);
  assert.equal(calls.some(call => call[0] === "start"), false);
});

test("helper messages cannot expose arbitrary account, secret, URL query, path, or key material", async () => {
  const username = "person@example.test";
  const password = "fixture-password-293";
  const key = "K".repeat(44);
  const hostile = `helper failed for ${username} ${password} at C:\\private\\person.conf https://vpn-api.proton.me/core/v4/captcha?Token=fixture-query-937 PrivateKey = ${key}`;
  const { backend } = harness({ login: async () => ({ success: false, code: "NETWORK_ERROR", message: hostile, error: hostile,
    route: { server: "fixture-secret-725", country: "NL" },
    captchaUrl: "https://verify.proton.me/?token=fixture-query-938" }) });
  const result = await backend.execute("login", { username, password });
  assert.equal(result.code, "NETWORK_ERROR");
  assert.equal(result.success, false);
  for (const sensitive of [username, password, "fixture-query-937", "fixture-query-938", "person.conf", key, "fixture-secret-725"]) {
    assert.equal(JSON.stringify(result).includes(sensitive), false, sensitive);
  }
  assert.match(result.message, /network|connection|Proton/i);
});

test("thrown helper errors and invalid-profile details stay out of backend responses", async () => {
  const hostile = "C:\\private\\person.conf person@example.test https://proton.me/captcha?Token=fixture-query-937 PrivateKey=fixture-key-482";
  const optimize = harness({ generate: async () => { throw new Error(hostile); } });
  const optimization = await optimize.backend.execute("optimize", {});
  assert.equal(optimization.success, false);
  assert.equal(JSON.stringify(optimization).includes("fixture-query-937"), false);
  const imported = harness({ validateConfig: () => ({ valid: false, error: hostile }) });
  const validation = await imported.backend.execute("importConfig", { path: "C:\\picked\\route.conf" });
  assert.equal(validation.success, false);
  assert.equal(JSON.stringify(validation).includes("person.conf"), false);
});

test("security challenge retains its explicit Proton URL and safe action text", async () => {
  const challenge = "https://verify.proton.me/?token=fixture-challenge&methods=ownership-email&embed=1&vpn=1";
  const { backend } = harness({ login: async () => ({ success: false, code: "CAPTCHA_REQUIRED",
    error: "unexpected account detail person@example.test", captchaUrl: challenge }) });
  const result = await backend.execute("login", { username: "person@example.test", password: "fixture-password-293" });
  assert.equal(result.code, "CAPTCHA_REQUIRED");
  assert.equal(result.captchaUrl, challenge);
  assert.match(result.message, /security check/i);
  assert.equal(result.message.includes("person@example.test"), false);
});

for (const restored of [true, false]) {
  test(`WireSock setup guidance reaches the connect response (cleanup=${restored})`, async () => {
    const error = new WireSockSetupError(false, [String.raw`D:\Programas\Wiresock`]);
    error.message = "synthetic-private-path-and-token";
    const { backend, files } = harness({
      start: async () => { throw error; },
      launchDiscord: async () => { if (!restored) throw new Error("fixture restoration failed"); },
    });
    files.set("C:\\native-data\\wireguard.conf", goodConfig);
    const result = await backend.execute("connect", {});
    assert.equal(result.success, false);
    assert.equal(result.code, "WIRESOCK_SETUP_REQUIRED");
    assert.match(result.message, /WireSock Secure Connect SDK/);
    assert.match(result.message, /https:\/\/wiresock.net\/wiresock-sdk/);
    assert.match(result.message, /standalone.*GUI/);
    // The searched folders carry the user name; the message must not repeat them.
    assert.equal(result.message.includes(String.raw`D:\Programas\Wiresock`), false);
    assert.match(result.message, /terms.*Windows.*prompt/);
    assert.doesNotMatch(result.message, /synthetic-private/);
    assert.equal(result.message.includes("could not confirm"), !restored);
  });
}

test("WireSock setup cancellation keeps guidance and does not disclose vendor errors", () => {
  const result = wireSockSetupFailure(new WireSockSetupError(true));
  assert.match(result.message, /cancelled/);
  assert.match(result.message, /WireSock Secure Connect SDK/);
});

// Verbatim shape of the Proton confgen template, including its metadata header comments.
const protonShaped = `# ProtonVPN WireGuard Configuration
# Generated: 2026-01-01T00:00:00Z
# Device: Brisa
#
# Server Information:
# - Name: NL#1
# - Country: NL
# - Tier: Free
# Physical Server:
# - Entry IP: 192.0.2.1
#
[Interface]
PrivateKey = ${"A".repeat(43)}=
Address = 10.2.0.2/32, 2a07:b944::2:2/128
DNS = 10.2.0.1, 2a07:b944::2:1

[Peer]
PublicKey = ${"B".repeat(43)}=
AllowedIPs = 0.0.0.0/0, ::/0
Endpoint = 192.0.2.1:51820
PersistentKeepalive = 10
`;

test("a real Proton-shaped profile still connects end to end", async () => {
  const { backend, calls, files, setInspection } = harness({
    validateConfig: validateWireGuardConfig,
    sanitizeConfig: sanitizeWireGuardConfig,
    start: async (...args) => { calls.push(["start", ...args]); setInspection({ active: true, owned: true, reliable: true }); },
  });
  files.set("C:\\native-data\\wireguard.conf", protonShaped);
  const result = await backend.execute("connect", {});
  assert.equal(result.success, true);
  assert.deepEqual(calls.filter(c => ["close-discord", "start", "launch"].includes(c[0])).map(c => c[0]),
    ["close-discord", "start", "launch"]);
  const started = calls.find(c => c[0] === "start")[2];
  assert.equal(validateWireGuardConfig(started).valid, true, "the raw profile handed to the elevated client is valid");
});

test("importing a profile with a PostUp hook is rejected before anything is written or closed", async () => {
  const { backend, calls, files } = harness({
    validateConfig: validateWireGuardConfig,
    sanitizeConfig: sanitizeWireGuardConfig,
  });
  files.set("C:\\picked\\hooked.conf", protonShaped.replace("[Peer]", "[Peer]\nPostUp = calc.exe"));
  const result = await backend.execute("importConfig", { path: "C:\\picked\\hooked.conf" });
  assert.equal(result.success, false);
  assert.equal(result.code, "PROFILE_HOOKS");
  assert.match(result.message, /PreUp or PostUp/);
  assert.doesNotMatch(result.message, /calc\.exe/);
  assert.deepEqual(calls.filter(c => ["write", "close-discord", "start", "stop"].includes(c[0])), []);
});

test("a legacy saved profile with a hook is rejected at connect before Discord is touched", async () => {
  const { backend, calls, files } = harness({
    validateConfig: validateWireGuardConfig,
    sanitizeConfig: sanitizeWireGuardConfig,
  });
  files.set("C:\\native-data\\state.json", JSON.stringify({ version: 1, mode: "custom", route: null }));
  files.set("C:\\native-data\\imported.conf", protonShaped.replace("[Peer]", "[Peer]\nPostUp = calc.exe"));
  const result = await backend.execute("connect", {});
  assert.equal(result.success, false);
  assert.equal(result.code, "PROFILE_HOOKS");
  assert.match(result.message, /import it again/i);
  assert.deepEqual(calls.filter(c => ["close-discord", "start", "stop", "launch"].includes(c[0])), []);
});

test("a refused start reports its own reason and records it", async () => {
  const diag = createDiagnostics();
  const { backend, calls, files } = harness({
    diag,
    start: async () => { throw new WireSockStartError("START_EXTERNAL_SERVICE"); },
  });
  files.set(String.raw`C:\native-data\wireguard.conf`, goodConfig);
  const result = await backend.execute("connect", {});
  assert.equal(result.success, false);
  assert.equal(result.code, "START_EXTERNAL_SERVICE");
  assert.match(result.message, /Another app's WireSock service/);
  assert.doesNotMatch(result.message, /could not confirm tunnel cleanup/);
  assert.ok(calls.some(c => c[0] === "launch"), "the normal route is restored");
  assert.ok(diag.recent().some(line => line.includes("START_EXTERNAL_SERVICE")));
});

test("a coded start failure keeps its code when cleanup could not be confirmed", async () => {
  const diag = createDiagnostics();
  const { backend, files, setInspection } = harness({
    diag,
    start: async () => { setInspection({ active: true, owned: true, reliable: true }); throw new WireSockStartError("START_CLIENT_EXITED", { exitCode: 1 }); },
    stop: async () => ({ stopped: false }),
  });
  files.set(String.raw`C:\native-data\wireguard.conf`, goodConfig);
  const result = await backend.execute("connect", {});
  assert.equal(result.code, "START_CLIENT_EXITED");
  assert.match(result.message, /could not confirm tunnel cleanup/);
  assert.doesNotMatch(result.message, /restored the normal connection/);
  assert.ok(diag.recent().some(line => line.includes("STOP_NOT_CONFIRMED")));
  assert.ok(diag.recent().some(line => line.includes("START_CLIENT_EXITED exitCode=1")));
});

for (const command of ["connect", "optimize"]) {
  for (const throws of [false, true]) {
    test(`${command} profile generation failures carry UNKNOWN (throws=${throws})`, async () => {
      const { backend } = harness({ generate: async () => {
        if (throws) throw new Error("synthetic generation failure");
        return { success: false };
      } });
      const result = await backend.execute(command, {});
      assert.equal(result.success, false);
      assert.equal(result.code, "UNKNOWN", `${command}, throws=${throws}`);
      assert.doesNotMatch(JSON.stringify(result), /synthetic generation failure/);
    });
  }
}

test("an unclassified start error keeps the generic message", async () => {
  const diag = createDiagnostics();
  const { backend, files } = harness({ diag, start: async () => { throw new Error("synthetic failure"); } });
  files.set(String.raw`C:\native-data\wireguard.conf`, goodConfig);
  const result = await backend.execute("connect", {});
  assert.equal(result.success, false);
  assert.equal(result.code, "START_FAILED_UNCLASSIFIED");
  assert.match(result.message, /The Brisa tunnel could not be started/);
  assert.ok(diag.recent().some(line => line.includes("START_FAILED_UNCLASSIFIED")));
  assert.doesNotMatch(JSON.stringify(diag.recent()), /synthetic failure/);
});

test("the diagnostics command appends recent events only when there are any", async () => {
  const diag = createDiagnostics();
  const { backend } = harness({ diag });
  const clean = (await backend.execute("diagnostics", {})).text;
  assert.match(clean, /^Brisa log\. Generated \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z\. Contains no account names, passwords, file paths or IP addresses\./);
  assert.match(clean, /^Events \(this session\): none recorded$/m);
  assert.doesNotMatch(clean, /Events \(this session\): [^n]/);
  diag.record("startup", "NOT_ELEVATED");
  const withEvents = (await backend.execute("diagnostics", {})).text;
  assert.match(withEvents, /Events \(this session\):\n/);
  assert.match(withEvents, /NOT_ELEVATED/);
  // Without a diagnostics dependency the seven original lines are all there is.
  const plain = (await harness().backend.execute("diagnostics", {})).text;
  assert.doesNotMatch(plain, /Events \(this session\):\n/);
});

test("a plan lookup failure is recorded without restricting paid accounts", async () => {
  const diag = createDiagnostics();
  const { backend, calls } = harness({ diag, getPlan: async () => { throw new Error("synthetic network failure"); } });
  const result = await backend.execute("optimize", {});
  assert.equal(result.success, true);
  assert.equal(calls.find(c => c[0] === "generate")[1].freeOnly, undefined);
  assert.equal(calls.find(c => c[0] === "generate")[1].allowFreeFallback, true);
  assert.ok(diag.recent().some(line => line.includes("PLAN_LOOKUP_FAILED")));
  assert.doesNotMatch(JSON.stringify(diag.recent()), /synthetic network failure/);
});

test("a confirmed free plan survives a later plan lookup failure", async () => {
  let lookups = 0;
  const { backend, calls } = harness({
    getPlan: async () => {
      lookups += 1;
      if (lookups === 1) return { success: true, status: "free" };
      throw new Error("synthetic outage");
    },
  });
  assert.equal((await backend.execute("optimize", {})).success, true);
  assert.equal(calls.filter(c => c[0] === "generate")[0][1].freeOnly, true);
  assert.equal(calls.filter(c => c[0] === "generate")[0][1].allowFreeFallback, false);
  assert.equal((await backend.execute("optimize", {})).success, true);
  assert.equal(calls.filter(c => c[0] === "generate")[1][1].freeOnly, true);
  assert.equal(calls.filter(c => c[0] === "generate")[1][1].allowFreeFallback, false);
});

test("a confirmed premium plan stays paid-only during a later lookup failure", async () => {
  let lookups = 0;
  const { backend, calls } = harness({
    getPlan: async () => {
      lookups += 1;
      if (lookups === 1) return { success: true, status: "premium" };
      return { success: false, status: "unknown" };
    },
  });
  assert.equal((await backend.execute("optimize", {})).success, true);
  assert.equal(calls.filter(c => c[0] === "generate")[0][1].freeOnly, false);
  assert.equal((await backend.execute("optimize", {})).success, true);
  assert.equal(calls.filter(c => c[0] === "generate")[1][1].freeOnly, false);
});

test("route previews reuse the confirmed free tier during a lookup failure", async () => {
  let lookups = 0;
  const seen = [];
  const { backend } = harness({
    getPlan: async () => {
      lookups += 1;
      return lookups === 1 ? { success: true, status: "free" } : { success: false, status: "unknown" };
    },
    routePings: async (_dir, _countries, freeOnly, _username, _signal, allowFreeFallback) => {
      seen.push([freeOnly, allowFreeFallback]);
      return { pings: {}, unavailable: [] };
    },
  });
  assert.equal((await backend.execute("routePings", { countries: ["IS"] })).success, true);
  assert.equal((await backend.execute("routePings", { countries: ["IS"] })).success, true);
  assert.deepEqual(seen, [[true, false], [true, false]]);
});

test("a cold plan failure asks route previews for a paid first free fallback", async () => {
  let allowFreeFallback;
  const { backend } = harness({
    getPlan: async () => ({ success: false, status: "unknown" }),
    routePings: async (_dir, _countries, _freeOnly, _username, _signal, allow) => {
      allowFreeFallback = allow;
      return { pings: {}, unavailable: [] };
    },
  });
  assert.equal((await backend.execute("routePings", { countries: ["IS"] })).success, true);
  assert.equal(allowFreeFallback, true);
});

test("a rejected profile is recorded with its own code", async () => {
  const diag = createDiagnostics();
  const { backend, files } = harness({ diag, validateConfig: validateWireGuardConfig, sanitizeConfig: sanitizeWireGuardConfig });
  files.set(String.raw`C:\picked\hooked.conf`, protonShaped.replace("[Peer]", "[Peer]\nPostUp = calc.exe"));
  const result = await backend.execute("importConfig", { path: String.raw`C:\picked\hooked.conf` });
  assert.equal(result.code, "PROFILE_HOOKS");
  assert.ok(diag.recent().some(line => line.includes("preparing-profile PROFILE_HOOKS")));
});

test("a mixed snapshot reports owned presence without ever reporting connected", async () => {
  let probes = 0, useOther = false;
  const { backend, calls, files, setInspection } = harness({
    start: async (...args) => { calls.push(["start", ...args]); setInspection({ active: true, owned: true, reliable: true, processIds: [10], services: [] }); },
    verifyRoute: async () => { probes += 1; return { verified: true, reason: "verified" }; },
    discoverDiscord: async () => [useOther ? String.raw`C:\Other\Discord.exe` : String.raw`C:\Session\Discord.exe`],
  });
  files.set(String.raw`C:\native-data\wireguard.conf`, goodConfig);
  assert.equal((await backend.execute("connect", {})).success, true);
  assert.equal(probes, 1);
  useOther = true;
  setInspection({ active: true, owned: false, reliable: true, reason: "mixed", services: ["wiresock-client-service", "other"], processIds: [10, 99], ownServices: ["wiresock-client-service"], ownProcessIds: [10] });
  const mixed = await backend.execute("snapshot", {});
  assert.equal(mixed.tunnelActive, false);
  assert.equal(mixed.connected, false);
  assert.equal(mixed.hasOwnedTunnel, true);
  assert.equal(mixed.externalTunnel, true);
  assert.equal(probes, 1, "no route proof while ownership is mixed");
  // Mixed disconnect is refused before Discord is touched.
  const touchedBefore = calls.filter(c => ["close-discord", "stop"].includes(c[0])).length;
  const refused = await backend.execute("disconnect", {});
  assert.equal(refused.success, false);
  assert.match(refused.message, /still running alongside another WireSock tunnel/);
  assert.equal(calls.filter(c => ["close-discord", "stop"].includes(c[0])).length, touchedBefore);
  // Once the other tunnel is gone, the retained session apps are used for the real disconnect.
  setInspection({ active: true, owned: true, reliable: true, processIds: [10], services: [] });
  assert.equal((await backend.execute("disconnect", {})).success, true);
  assert.deepEqual(calls.find(c => c[0] === "close-discord")[1], [String.raw`C:\Session\Discord.exe`]);
});

test("unreliable inspection with a positively identified native process still reports presence", async () => {
  const { backend, setInspection } = harness();
  setInspection({ active: false, owned: false, reliable: false, ownProcessIds: [10] });
  const snapshot = await backend.execute("snapshot", {});
  assert.equal(snapshot.hasOwnedTunnel, true);
  assert.equal(snapshot.tunnelActive, false);
  assert.equal(snapshot.connected, false);
});

test("signing out without reliable ownership keeps the native profile and says so", async () => {
  const { backend, files, setInspection } = harness();
  files.set(String.raw`C:\native-data\native-wiresock.conf`, "sentinel");
  setInspection({ active: false, owned: false, reliable: false });
  const result = await backend.execute("logout", {});
  assert.equal(result.success, true);
  assert.match(result.message, /kept its native tunnel profile/);
  assert.equal(files.get(String.raw`C:\native-data\native-wiresock.conf`), "sentinel");
  // A later reliably inactive sign-out finishes clearing it.
  setInspection({ active: false, owned: false, reliable: true });
  const again = await backend.execute("logout", {});
  assert.equal(again.success, true);
  assert.equal(again.message, undefined);
  assert.equal(files.has(String.raw`C:\native-data\native-wiresock.conf`), false);
});

test("the start reports installing-wiresock before starting-tunnel", async () => {
  let backend;
  const seen = [];
  let capturedStage = null;
  const h = harness({
    start: async (configPath, raw, apps, signal, options) => {
      capturedStage = options?.onStage;
      options?.onStage?.("installing-wiresock");
      seen.push((await backend.execute("progress", {})).stage);
      options?.onStage?.("starting-tunnel");
      seen.push((await backend.execute("progress", {})).stage);
      h.setInspection({ active: true, owned: true, reliable: true });
    },
    verifyRoute: async () => ({ verified: true, reason: "verified" }),
  });
  backend = h.backend;
  h.files.set(String.raw`C:\native-data\wireguard.conf`, goodConfig);
  assert.equal((await backend.execute("connect", {})).success, true);
  assert.deepEqual(seen, ["installing-wiresock", "starting-tunnel"]);
  // A callback from a finished operation must not repaint the stage of the next one.
  capturedStage?.("installing-wiresock");
  assert.equal((await backend.execute("progress", {})).stage, "idle");
});

test("a lost installer supervision is never reported as a cancellation", async () => {
  let backend;
  const h = harness({
    start: async () => {
      await backend.execute("cancel", {});
      const error = new Error("supervision lost");
      error.name = "InstallerSupervisionLost";
      throw error;
    },
  });
  backend = h.backend;
  h.files.set(String.raw`C:\native-data\wireguard.conf`, goodConfig);
  const result = await backend.execute("connect", {});
  assert.equal(result.success, false);
  assert.equal(result.code, "SDK_INSTALL_SUPERVISION_LOST", "supervision loss must not degrade to a cancellation");
  assert.doesNotMatch(result.message, /cancelled/i);
  const snapshot = await backend.execute("snapshot", {});
  assert.equal(snapshot.reliable, false, "the state must stay unreliable so ExitGuard keeps the app open");
  assert.equal(snapshot.installerUnknown, true);
  // Finding 8: Discord was closed before the installer ran, and no tunnel exists, so it is put
  // back on the normal route even though supervision is gone.
  assert.equal(h.calls.filter(call => call[0] === "launch").length, 1);
  assert.notEqual((await backend.execute("progress", {})).stage, "idle");
  const idle = await backend.execute("waitForIdle", {});
  assert.equal(idle.success, false);
  assert.equal(idle.code, "SDK_INSTALL_SUPERVISION_LOST");
});

test("a waitForIdle already pending is refused when supervision is lost", async () => {
  let backend;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const h = harness({
    start: async () => {
      await gate;
      const error = new Error("supervision lost");
      error.name = "InstallerSupervisionLost";
      throw error;
    },
  });
  backend = h.backend;
  h.files.set(String.raw`C:\native-data\wireguard.conf`, goodConfig);
  const connecting = backend.execute("connect", {});
  await new Promise(resolve => setTimeout(resolve, 10));
  const waiting = backend.execute("waitForIdle", {});
  release();
  await connecting;
  const idle = await waiting;
  assert.equal(idle.success, false, "a caller already waiting must not be told the backend is idle");
  assert.equal(idle.code, "SDK_INSTALL_SUPERVISION_LOST");
});

test("a disconnect failure says whether Discord was actually closed", async () => {
  const closedMessage = "Discord was closed, but the native-owned tunnel could not be stopped safely. Brisa will stay open. Check the tunnel status before reopening Discord.";
  const stopFailed = harness({ stop: async () => ({ stopped: false }) });
  stopFailed.setInspection({ active: true, owned: true, reliable: true });
  const first = await stopFailed.backend.execute("disconnect", {});
  assert.equal(first.message, closedMessage);
  assert.equal(stopFailed.calls.some(c => c[0] === "launch"), false);

  const diag = createDiagnostics();
  const stopThrew = harness({ diag, stop: async () => { throw new Error("synthetic stop failure"); } });
  stopThrew.setInspection({ active: true, owned: true, reliable: true });
  const second = await stopThrew.backend.execute("disconnect", {});
  assert.equal(second.message, closedMessage);
  assert.equal(diag.recent().filter(line => line.includes("STOP_NOT_CONFIRMED")).length, 1);
  assert.doesNotMatch(JSON.stringify(diag.recent()), /synthetic stop failure/);

  const noApps = harness({ discoverDiscord: async () => [], stop: async () => ({ stopped: false }) });
  noApps.setInspection({ active: true, owned: true, reliable: true });
  const third = await noApps.backend.execute("disconnect", {});
  assert.match(third.message, /^The native-owned tunnel could not be stopped safely/);
  assert.doesNotMatch(third.message, /Discord was closed/);

  const closeThrew = harness({ stopDiscord: async () => { throw new Error("synthetic close failure"); } });
  closeThrew.setInspection({ active: true, owned: true, reliable: true });
  const fourth = await closeThrew.backend.execute("disconnect", {});
  assert.match(fourth.message, /Discord or the tunnel could not be stopped safely/);
  assert.doesNotMatch(fourth.message, /Discord was closed/);
});

test("session ownership survives a completely unreadable inspection", async () => {
  const { backend, files, setInspection } = harness({
    start: async () => setInspection({ active: true, owned: true, reliable: true, processIds: [10], services: [] }),
    verifyRoute: async () => ({ verified: true, reason: "verified" }),
  });
  files.set(String.raw`C:\native-data\wireguard.conf`, goodConfig);
  assert.equal((await backend.execute("connect", {})).success, true);
  // A PowerShell timeout or a null snapshot proves nothing about a tunnel this session started.
  setInspection({ active: false, owned: false, reliable: false, ownProcessIds: [], ownServices: [] });
  const snapshot = await backend.execute("snapshot", {});
  assert.equal(snapshot.hasOwnedTunnel, true);
  assert.equal(snapshot.connected, false);
  assert.equal((await backend.execute("logout", {})).success, false);
  assert.equal((await backend.execute("optimize", {})).success, false);
  // Only a reliable inspection that shows nothing clears it.
  setInspection({ active: false, owned: false, reliable: true });
  const cleared = await backend.execute("snapshot", {});
  assert.equal(cleared.hasOwnedTunnel, false);
  assert.equal((await backend.execute("optimize", {})).success, true);
});

test("a snapshot that starts after a mutation does not join the old inspection", async () => {
  // Finding 14: coalescing is keyed to the state the inspection started in, so a snapshot that
  // arrives after a generation bump cannot publish a pre-tunnel reading as current.
  let inspections = 0;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const { backend } = harness({
    inspect: async () => {
      inspections += 1;
      if (inspections === 1) await gate;
      return { active: false, owned: false, reliable: true };
    },
  });
  const first = backend.execute("snapshot", {});
  await new Promise(resolve => setTimeout(resolve, 10));
  await backend.execute("cancel", {});
  const second = backend.execute("snapshot", {});
  release();
  await Promise.all([first, second]);
  assert.equal(inspections, 2, "a snapshot after a mutation must inspect again");
});

test("concurrent snapshots share one inspection", async () => {
  let inspections = 0;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const { backend } = harness({
    inspect: async () => {
      inspections += 1;
      if (inspections === 1) await gate;
      return { active: false, owned: false, reliable: true };
    },
  });
  const first = backend.execute("snapshot", {});
  const second = backend.execute("snapshot", {});
  release();
  await Promise.all([first, second]);
  assert.equal(inspections, 1, "two concurrent snapshots must share the inspection");
});

test("a Discord discovery failure still lets a fresh session stop its tunnel", async () => {
  // Finding 9: after a restart sessionApps is empty, and discovery is the only way to close
  // Discord first. Its failure must not keep the tunnel up.
  const diag = createDiagnostics();
  const { backend, calls } = harness({
    diag,
    inspect: async () => ({ active: true, owned: true, reliable: true }),
    discoverDiscord: async () => { throw new Error("C:\\private\\synthetic-user\\token"); },
    stop: async configPath => { calls.push(["stop", configPath]); return { stopped: true, servicesResidual: [], processResidual: [] }; },
  });
  const result = await backend.execute("disconnect", {});
  assert.equal(result.success, true);
  assert.ok(calls.some(call => call[0] === "stop"), "the tunnel must still be stopped");
  const text = (await backend.execute("diagnostics", {})).text;
  assert.match(text, /DISCORD_DISCOVERY_FAILED/);
  assert.doesNotMatch(JSON.stringify(result), /private|synthetic-user|token/);
});

test("a snapshot that overlapped a mutation cannot clear the session ownership", async () => {
  // The mutation bumps the generation only when it begins, so a snapshot that started while it
  // was running could pass the old freshness test and publish its pre-tunnel reading as current.
  // The key includes the sequence, and the sequence now moves at the end of a mutation too.
  let releaseStart;
  const startGate = new Promise(resolve => { releaseStart = resolve; });
  let releaseInspect = () => {};
  let holdInspect = false;
  let current = { active: false, owned: false, reliable: true };
  const discordArgs = [];
  const { backend, files, calls } = harness({
    start: async (configPath, raw, apps) => {
      calls.push(["start", configPath]);
      await startGate;
      current = { active: true, owned: true, reliable: true };
    },
    inspect: async () => {
      if (holdInspect) {
        holdInspect = false;
        await new Promise(resolve => { releaseInspect = resolve; });
        return { active: false, owned: false, reliable: true };
      }
      return current;
    },
    discordRunning: async apps => { discordArgs.push(apps); return true; },
  });
  files.set("C:\\native-data\\wireguard.conf", goodConfig);
  const connecting = backend.execute("connect", {});
  await new Promise(resolve => setTimeout(resolve, 20));
  holdInspect = true;
  const stale = backend.execute("snapshot", {});
  await new Promise(resolve => setTimeout(resolve, 20));
  releaseStart();
  assert.equal((await connecting).success, true);
  releaseInspect();
  await stale;
  // The session's ownership survived: the next snapshot still asks about the apps Discord was
  // restarted with instead of treating the session as empty.
  const after = await backend.execute("snapshot", {});
  assert.ok(discordArgs.some(apps => Array.isArray(apps) && apps.length), "the session apps must survive");
  assert.equal(after.hasOwnedTunnel, true);
});

test("a snapshot is not connected when the generation moves during its awaits", async () => {
  // Freshness is re-evaluated at every use, not once after the inspection: the snapshot awaits
  // username() and discordRunning() before it reports connected, and a change that lands in that
  // window must win. cancel() is used because it moves the generation without also clearing the
  // route, which would make the assertion pass for an unrelated reason.
  let releaseDiscord;
  let holdDiscord = false;
  const discordGate = () => new Promise(resolve => { releaseDiscord = resolve; });
  let gate = null;
  const { backend, files, setInspection } = harness({
    start: async () => { setInspection({ active: true, owned: true, reliable: true }); },
    stop: async () => ({ stopped: true, servicesResidual: [], processResidual: [] }),
    discordRunning: async () => {
      if (holdDiscord) { holdDiscord = false; gate = discordGate(); await gate; }
      return true;
    },
  });
  files.set("C:\\native-data\\wireguard.conf", goodConfig);
  assert.equal((await backend.execute("connect", {})).success, true);
  holdDiscord = true;
  const snapshot = backend.execute("snapshot", {});
  await new Promise(resolve => setTimeout(resolve, 20));
  await backend.execute("cancel", {});
  releaseDiscord();
  const result = await snapshot;
  assert.equal(result.connected, false, "a generation change during the awaits must invalidate the snapshot");
});


for (const generated of [false, true]) {
  test(`speed N4 discovers before close only when generated=${generated}`, async () => {
    let discoveries = 0, beforeStart = 0;
    const old = String.raw`C:\Discord\app-1\Discord.exe`;
    const updated = String.raw`C:\Discord\app-2\Discord.exe`;
    let current = old;
    const validated = [];
    const h = harness({
      discoverDiscord: async () => { discoveries++; return [current]; },
      generate: async () => {
        current = updated;
        h.files.set(String.raw`C:\native-data\wireguard.conf`, goodConfig);
        return { success: true };
      },
      validateDiscordApps: async apps => { validated.push(apps); },
      start: async (_path, _raw, apps) => {
        beforeStart = discoveries;
        assert.deepEqual(apps, [generated ? updated : old]);
        h.setInspection({ active: true, owned: true, reliable: true });
      },
    });
    if (!generated) h.files.set(String.raw`C:\native-data\wireguard.conf`, goodConfig);
    assert.equal((await h.backend.execute("connect", {})).success, true);
    assert.equal(beforeStart, generated ? 2 : 1, "skip only redundant pre-close discovery");
    assert.equal(discoveries, generated ? 3 : 2, "retain post-start discovery");
    assert.deepEqual(validated, [[generated ? updated : old]], "validate the selected executable before stopping Discord");
    assert.deepEqual(h.calls.find(c => c[0] === "launch")[1], [generated ? updated : old]);
  });
}

for (const command of ["connect", "importConfig"]) {
  test(`speed U1 ${command} retains username cache until existing TTL`, async () => {
    let reads = 0, time = 100, current = "cached-user";
    const h = harness({
      now: () => time,
      getSavedSessionUsername: async () => { reads++; return current; },
      start: async () => h.setInspection({ active: true, owned: true, reliable: true }),
    });
    h.files.set(String.raw`C:\native-data\wireguard.conf`, goodConfig);
    assert.equal((await h.backend.execute("snapshot", {})).username, "cached-user");
    current = "later-user";
    const payload = command === "importConfig" ? { path: String.raw`C:\picked\route.conf` } : {};
    assert.equal((await h.backend.execute(command, payload)).success, true);
    const after = await h.backend.execute("snapshot", {});
    assert.equal(after.username, "cached-user", "account-neutral mutations retain identity cache");
    assert.equal(reads, 1, "immediate snapshot must not spawn another username helper");
    time += 60_000;
    assert.equal((await h.backend.execute("snapshot", {})).username, "later-user");
    assert.equal(reads, 2, "normal TTL still refreshes external account changes");
  });
}

test("speed U1 cold connect keeps the username it just loaded", async () => {
  let reads = 0;
  const h = harness({
    getSavedSessionUsername: async () => { reads++; return "own-user"; },
    start: async () => h.setInspection({ active: true, owned: true, reliable: true }),
  });
  h.files.set(String.raw`C:\native-data\wireguard.conf`, goodConfig);
  assert.equal((await h.backend.execute("connect", {})).success, true);
  assert.equal((await h.backend.execute("snapshot", {})).username, "own-user");
  assert.equal(reads, 1);
});

test("speed T3 starts username while inspection is pending", async () => {
  let releaseInspect, enteredInspect, usernameStarted = false;
  const ready = new Promise(resolve => { enteredInspect = resolve; });
  const gate = new Promise(resolve => { releaseInspect = resolve; });
  const h = harness({
    inspect: async () => { enteredInspect(); await gate; return { active: false, owned: false, reliable: true }; },
    getSavedSessionUsername: async () => { usernameStarted = true; return "own-user"; },
  });
  const pending = h.backend.execute("snapshot", {});
  await ready;
  await new Promise(resolve => setImmediate(resolve));
  const overlapped = usernameStarted;
  releaseInspect();
  assert.equal((await pending).username, "own-user");
  assert.equal(overlapped, true, "username must start before inspection resolves");
});

test("speed T3 preserves username rejection while inspection is pending", async () => {
  let releaseInspect, enteredInspect;
  const ready = new Promise(resolve => { enteredInspect = resolve; });
  const gate = new Promise(resolve => { releaseInspect = resolve; });
  const failure = new Error("synthetic username failure");
  const h = harness({
    inspect: async () => { enteredInspect(); await gate; return { active: false, owned: false, reliable: true }; },
    getSavedSessionUsername: async () => { throw failure; },
  });
  const pending = h.backend.execute("snapshot", {});
  const checked = assert.rejects(pending, error => error === failure);
  await ready;
  // An eagerly rejected username promise must already have a rejection handler.
  await new Promise(resolve => setImmediate(resolve));
  releaseInspect();
  await checked;
});

test("routePings returns per-country previews without taking the mutation slot", async () => {
  const { backend, files, setInspection } = harness({
    routePings: async () => ({ pings: { CA: 120, JP: null }, unavailable: ["JP"] }),
    start: async () => setInspection({ active: true, owned: true, reliable: true }),
  });
  const result = await backend.execute("routePings", { countries: ["CA", "JP"] });
  assert.equal(result.success, true);
  assert.deepEqual(result.pings, { CA: 120, JP: null });
  assert.deepEqual(result.unavailable, ["JP"]);
  files.set("C:\\native-data\\wireguard.conf", goodConfig);
  const connect = await backend.execute("connect", {});
  assert.equal(connect.success, true, JSON.stringify(connect));
});

test("routePings refuses while a mutation owns the slot", async () => {
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const { backend } = harness({
    generate: async () => { await held; return { success: true, server: "NL#1", country: "NL" }; },
  });
  const optimizing = backend.execute("optimize", {});
  await new Promise(resolve => setImmediate(resolve));
  const refused = await backend.execute("routePings", { countries: ["CA"] });
  assert.equal(refused.code, "ROUTE_PINGS_BUSY");
  release();
  await optimizing;
});

test("routePings rejects malformed country payloads", () => {
  assert.throws(() => validateCommandPayload("routePings", { countries: ["usa"] }));
  assert.throws(() => validateCommandPayload("routePings", { countries: ["CA", "DE", "JP", "NL", "US", "CA", "DE"] }));
  assert.throws(() => validateCommandPayload("routePings", { countries: "CA" }));
});

test("optimize waits for a route preview that may refresh the Proton session", async () => {
  let releasePreview;
  let notifyPreview;
  const previewStarted = new Promise(resolve => { notifyPreview = resolve; });
  const held = new Promise(resolve => { releasePreview = resolve; });
  let generated = false;
  const { backend } = harness({
    routePings: async () => { notifyPreview(); await held; return { pings: { CA: 120 } }; },
    generate: async () => { generated = true; return { success: true, server: "NL#1", country: "NL" }; },
  });
  const preview = backend.execute("routePings", { countries: ["CA"] });
  await previewStarted;
  const optimizing = backend.execute("optimize", {});
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(generated, false, "optimize must wait for the preview helper to close");
  } finally {
    releasePreview();
    await Promise.all([preview, optimizing]);
  }
  assert.equal((await preview).success, true);
  assert.equal((await optimizing).success, true, "preview must not take the mutation slot");
  assert.equal(generated, true);
});

test("cancel aborts the preview plan lookup before launching the server list", async () => {
  let notifyPlan;
  const planStarted = new Promise(resolve => { notifyPlan = resolve; });
  let listed = false;
  const { backend } = harness({
    getPlan: async (_dir, _username, signal) => {
      notifyPlan();
      await new Promise(resolve => signal?.addEventListener("abort", resolve, { once: true }));
      return { success: false };
    },
    routePings: async () => { listed = true; return {}; },
  });
  const preview = backend.execute("routePings", { countries: ["CA"] });
  await planStarted;
  await backend.execute("cancel", {});
  assert.equal((await preview).code, "CAPTCHA_CANCELLED");
  assert.equal(listed, false);
});

const APP_VERSION_UNSUPPORTED_EXPECTED_MESSAGE =
  "Proton no longer accepts this version of Brisa. Update Brisa or import a WireGuard .conf file.";
const CONTROLLED_CERT_VERSION_ERROR = "Proton no longer accepts this version of Brisa.";

async function withMockedProtonHelper(reply, fn, calls = null) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "brisa-proton-test-"));
  const helper = path.join(root, "extra", "proton-confgen", process.platform === "win32" ? "proton-confgen.exe" : "proton-confgen");
  fs.mkdirSync(path.dirname(helper), { recursive: true });
  fs.writeFileSync(helper, "fixture-helper");
  const hadResourcesPath = Object.prototype.hasOwnProperty.call(process, "resourcesPath");
  const prevResourcesPath = process.resourcesPath;
  Object.defineProperty(process, "resourcesPath", { value: root, configurable: true });
  mock.method(childProcess, "spawn", (...args) => {
    calls?.push(args);
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = Object.assign(new EventEmitter(), { end() {} });
    child.kill = () => {};
    queueMicrotask(() => {
      if (reply.stdout) child.stdout.emit("data", Buffer.from(reply.stdout));
      if (reply.stderr) child.stderr.emit("data", Buffer.from(reply.stderr));
      child.emit("close", reply.code ?? 1);
    });
    return child;
  });
  syncBuiltinESMExports();
  try {
    return await fn(path.join(root, "install"));
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
    if (hadResourcesPath) {
      Object.defineProperty(process, "resourcesPath", { value: prevResourcesPath, configurable: true });
    } else {
      delete process.resourcesPath;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("login surfaces APP_VERSION_UNSUPPORTED without echoing untrusted error text", async () => {
  const { backend } = harness({
    login: async () => ({ success: false, code: "APP_VERSION_UNSUPPORTED", error: "untrusted server text" }),
  });
  const result = await backend.execute("login", { username: "person@example.test", password: "fixture-password-293" });
  assert.deepEqual(result, {
    success: false,
    code: "APP_VERSION_UNSUPPORTED",
    message: APP_VERSION_UNSUPPORTED_EXPECTED_MESSAGE,
  });
  assert.equal(JSON.stringify(result).includes("untrusted server text"), false);
});

for (const command of ["optimize", "connect"]) {
  test(`${command} surfaces APP_VERSION_UNSUPPORTED when profile generation is rejected`, async () => {
    const certFailure = {
      success: false,
      code: "APP_VERSION_UNSUPPORTED",
      retryable: false,
      error: "failed to get VPN certificate: Proton no longer accepts this app version (code 5003); update Brisa",
    };
    const { backend } = harness({
      generate: async () => normalizeProtonCertificateFailure(certFailure, certFailure.error),
    });
    const result = await backend.execute(command, {});
    assert.deepEqual(result, {
      success: false,
      code: "APP_VERSION_UNSUPPORTED",
      message: APP_VERSION_UNSUPPORTED_EXPECTED_MESSAGE,
    });
  });
}

test("normalizeProtonCertificateFailure and generateOptimalProtonConfig keep controlled text on real 5003 helper shapes", async () => {
  const realShape = {
    success: false,
    code: "APP_VERSION_UNSUPPORTED",
    retryable: false,
    error: "failed to get VPN certificate: Proton no longer accepts this app version (code 5003); update Brisa",
  };
  assert.deepEqual(
    normalizeProtonCertificateFailure(realShape, "fallback"),
    { success: false, code: "APP_VERSION_UNSUPPORTED", error: CONTROLLED_CERT_VERSION_ERROR, retryable: false },
  );
  const generated = await withMockedProtonHelper(
    { code: 1, stdout: JSON.stringify(realShape) + "\n" },
    installDir => generateOptimalProtonConfig(installDir, { username: "person@example.test" }),
  );
  assert.deepEqual(generated, {
    success: false,
    code: "APP_VERSION_UNSUPPORTED",
    error: CONTROLLED_CERT_VERSION_ERROR,
    retryable: false,
  });

  assert.deepEqual(
    normalizeProtonCertificateFailure(
      { error: "authentication failed: failed to get auth info: authentication failed with code: 5003" },
      "fallback",
    ),
    { success: false, code: "APP_VERSION_UNSUPPORTED", error: CONTROLLED_CERT_VERSION_ERROR, retryable: false },
  );
  assert.deepEqual(
    normalizeProtonCertificateFailure({ code: "CAPTCHA_REQUIRED", error: "Verify", captchaUrl: "https://verify.proton.me/?token=abc", retryable: true }, "fallback"),
    { success: false, code: "CAPTCHA_REQUIRED", error: "Verify", retryable: true, captchaUrl: "https://verify.proton.me/?token=abc" },
  );
});

test("normalizeProtonCertificateFailure keeps the structured session-invalid code", () => {
  assert.deepEqual(
    normalizeProtonCertificateFailure({ success: false, code: "INVALID_SESSION", error: "expired" }, "fallback"),
    { success: false, code: "INVALID_SESSION", error: "expired", retryable: false },
  );
  assert.equal(
    normalizeProtonCertificateFailure({ success: false, error: "Sessão Proton expirada ou não encontrada." }, "fallback").code,
    "INVALID_SESSION",
  );
  assert.equal(
    normalizeProtonCertificateFailure({ success: false, error: "nenhum candidato elegível na busca regional" }, "fallback").code,
    "COUNTRY_UNAVAILABLE",
  );
});

test("an unsupported country keeps COUNTRY_UNAVAILABLE", async () => {
  const ordinary = "no suitable servers found for countries: [IS]";
  assert.deepEqual(
    normalizeProtonCertificateFailure({ success: false, error: ordinary }, ordinary),
    {
      success: false,
      code: "COUNTRY_UNAVAILABLE",
      error: "No eligible server is available for this account and country. Choose another country or check the plan.",
      retryable: false,
    },
  );
  assert.equal(
    normalizeProtonCertificateFailure({ success: false, code: "COUNTRY_UNAVAILABLE", error: ordinary }, "fallback").code,
    "COUNTRY_UNAVAILABLE",
  );
  const { backend } = harness({
    generate: async () => normalizeProtonCertificateFailure({ success: false, error: ordinary }, "fallback"),
  });
  const result = await backend.execute("optimize", { country: "IS" });
  assert.equal(result.success, false);
  assert.equal(result.code, "COUNTRY_UNAVAILABLE");
  assert.match(result.message, /eligible server/i);
});

test("unstructured vendor prose never triggers APP_VERSION_UNSUPPORTED", () => {
  const looseProse = "This version of the app is no longer supported";
  assert.deepEqual(
    normalizeProtonCertificateFailure({ error: looseProse }, looseProse),
    { success: false, error: looseProse },
  );
  const classified = classifyProtonError(new Error(looseProse));
  assert.equal(classified.code, "UNKNOWN");
});

test("legacy 5003 text matches only when structured code is absent", async () => {
  const legacyText = "authentication failed: failed to get auth info: authentication failed with code: 5003";
  const legacyClassified = classifyProtonError(new Error(legacyText), "timeout");
  assert.equal(legacyClassified.code, "APP_VERSION_UNSUPPORTED");
  assert.equal(legacyClassified.retryable, false);

  const legacyLogin = await withMockedProtonHelper(
    { code: 1, stderr: legacyText },
    installDir => loginProton(installDir, "person@example.test", "fixture-password-293"),
  );
  assert.equal(legacyLogin.success, false);
  assert.equal(legacyLogin.code, "APP_VERSION_UNSUPPORTED");
  assert.equal(legacyLogin.retryable, false);

  const otherStructured = { success: false, code: "OTHER_CODE", error: "authentication failed with code: 5003" };
  assert.deepEqual(
    normalizeProtonCertificateFailure(otherStructured, "fallback"),
    { success: false, error: "authentication failed with code: 5003" },
  );
  const precedenceLogin = await withMockedProtonHelper(
    { code: 1, stdout: JSON.stringify(otherStructured) + "\n" },
    installDir => loginProton(installDir, "person@example.test", "fixture-password-293"),
  );
  assert.equal(precedenceLogin.success, false);
  assert.equal(precedenceLogin.code, "UNKNOWN");
  assert.equal(precedenceLogin.retryable, true);
});

for (const [code, messagePattern] of [
  ["INVALID_SESSION", /session expired/i],
  ["COUNTRY_UNAVAILABLE", /eligible server/i],
]) {
  test(`structured ${code} never collapses to UNKNOWN on login`, async () => {
    const helperShape = { success: false, code, error: "untrusted helper detail" };
    const result = await withMockedProtonHelper(
      { code: 1, stdout: JSON.stringify(helperShape) + "\n" },
      installDir => loginProton(installDir, "person@example.test", "fixture-password-293"),
    );
    assert.equal(result.success, false);
    assert.equal(result.code, code);
    assert.equal(result.retryable, false);
    assert.match(result.message, messagePattern);
    assert.equal(JSON.stringify(result).includes("untrusted helper detail"), false);
  });
}

const LEGACY_SESSION_LINES = [
  "error reading password: The handle is invalid.",
  "no saved session found",
  "saved Proton session was rejected (HTTP 401)",
];

test("legacy session failures classify as INVALID_SESSION without leaking helper detail", async () => {
  for (const line of LEGACY_SESSION_LINES) {
    assert.deepEqual(
      normalizeProtonCertificateFailure({ success: false, error: line }, line),
      {
        success: false,
        code: "INVALID_SESSION",
        error: "The Proton session expired. Sign in again.",
        retryable: false,
      },
      line,
    );
    const classified = classifyProtonError(new Error(line), line);
    assert.equal(classified.code, "INVALID_SESSION", line);
    assert.equal(classified.retryable, false, line);
    assert.equal(/handle is invalid/i.test(classified.message), false, line);
    const login = await withMockedProtonHelper(
      { code: 1, stderr: line },
      installDir => loginProton(installDir, "person@example.test", "fixture-password-293"),
    );
    assert.equal(login.success, false, line);
    assert.equal(login.code, "INVALID_SESSION", line);
    assert.equal(login.retryable, false, line);
    assert.equal(JSON.stringify(login).includes("The handle is invalid"), false, line);
  }
});

test("a password read failure is never classified as a rejected credential", () => {
  const classified = classifyProtonError(new Error("error reading password: The handle is invalid."));
  assert.notEqual(classified.code, "INVALID_CREDENTIALS");
});

test("CONFIGURATION_ERROR keeps its code and controlled message", async () => {
  const rawProse = "cannot write the profile: access denied";
  assert.deepEqual(
    normalizeProtonCertificateFailure({ success: false, code: "CONFIGURATION_ERROR", error: rawProse }, "fallback"),
    {
      success: false,
      code: "CONFIGURATION_ERROR",
      error: "The WireGuard profile could not be generated. Try another route.",
      retryable: false,
    },
  );
  const login = await withMockedProtonHelper(
    { code: 1, stdout: JSON.stringify({ success: false, code: "CONFIGURATION_ERROR", error: rawProse }) + "\n" },
    installDir => loginProton(installDir, "person@example.test", "fixture-password-293"),
  );
  assert.equal(login.success, false);
  assert.equal(login.code, "CONFIGURATION_ERROR");
  assert.equal(login.retryable, false);
  assert.equal(login.message, "The WireGuard profile could not be generated. Try another route.");
  assert.equal(JSON.stringify(login).includes(rawProse), false);
});
