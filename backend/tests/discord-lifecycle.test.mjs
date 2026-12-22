import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createDiscordLifecycle, discordAllowedApps } from "../src/discord-lifecycle.mjs";
import { createSunbirdPolicy } from "../src/discord-sunbird.mjs";

const APP = String.raw`C:\Users\fixture\AppData\Local\Discord\app-1.2.3\Discord.exe`;
const OLD = String.raw`C:\Users\fixture\AppData\Local\Discord\app-1.2.2\Discord.exe`;
const UPDATE = String.raw`C:\Users\fixture\AppData\Local\Discord\Update.exe`;
const OTHER_UPDATE = String.raw`C:\Unrelated\Update.exe`;

function fixture(initial = []) {
  let processes = initial.map(value => ({ ...value }));
  const killed = [];
  const execFile = (_file, args, _options, callback) => {
    const script = args[args.indexOf("-Command") + 1];
    if (script.includes("$paths=@()")) return queueMicrotask(() => callback(null, JSON.stringify(processes.map(row => row.ExecutablePath).filter(value => typeof value === "string")), ""));
    if (script.includes("ConvertTo-Json")) return queueMicrotask(() => callback(null, JSON.stringify(processes), ""));
    const pid = Number(/-TargetPid (\d+)/.exec(script)?.[1]);
    killed.push(pid);
    processes = processes.filter(process => process.ProcessId !== pid);
    queueMicrotask(() => callback(null, "", ""));
  };
  return { execFile, killed, processes: () => processes };
}

function childThat(error) {
  const child = new EventEmitter();
  queueMicrotask(() => error ? child.emit("error", error) : child.emit("spawn"));
  return child;
}

test("discordAllowedApps uses Windows paths and scopes Update.exe to each install root", () => {
  const allowed = discordAllowedApps([APP, APP.toUpperCase()]);
  assert.deepEqual(allowed.executables, [APP]);
  assert.deepEqual(allowed.executableNames, ["Discord.exe"]);
  assert.deepEqual(allowed.appDirs, [String.raw`C:\Users\fixture\AppData\Local\Discord\app-1.2.3`]);
  assert.deepEqual(allowed.updaterPaths, [UPDATE]);
});

test("an updater alone is not a running Discord client", async () => {
  const f = fixture([{ ProcessId: 12, ExecutablePath: UPDATE, Name: "Update.exe" }]);
  assert.equal(await createDiscordLifecycle({ execFile: f.execFile }).isRunning([APP]), false);
});

test("process control commands have deadlines and recheck the path at termination", async () => {
  const f = fixture([{ ProcessId: 10, ExecutablePath: APP, Name: "Discord.exe" }]);
  const seen = [];
  await createDiscordLifecycle({ execFile: (file, args, options, cb) => { seen.push({ args, options }); return f.execFile(file, args, options, cb); }, sleep: async () => {} }).stop([APP]);
  assert.ok(seen.every(item => item.options.timeout > 0));
  assert.ok(seen.some(item => item.args.some(arg => arg.includes("$p.Kill()") && arg.includes("MainModule.FileName") && arg.includes("ExpectedPath"))));
});

test("stop closes exact, older-version, and owned updater processes but leaves unrelated updater", async () => {
  const f = fixture([
    { ProcessId: 10, ExecutablePath: APP, Name: "Discord.exe" },
    { ProcessId: 11, ExecutablePath: OLD, Name: "Discord.exe" },
    { ProcessId: 12, ExecutablePath: UPDATE, Name: "Update.exe" },
    { ProcessId: 13, ExecutablePath: OTHER_UPDATE, Name: "Update.exe" },
  ]);
  const lifecycle = createDiscordLifecycle({ execFile: f.execFile, sleep: async () => {}, stableChecks: 2 });
  await lifecycle.stop([APP]);
  assert.deepEqual(f.killed.sort((a, b) => a - b), [10, 11, 12]);
  assert.deepEqual(f.processes().map(p => p.ProcessId), [13]);
});

test("an unreadable generic updater is not treated as a Discord process by name", async () => {
  const f = fixture([{ ProcessId: 70, ParentProcessId: 99, ExecutablePath: null, Name: "Update.exe" }]);
  await createDiscordLifecycle({ execFile: f.execFile, sleep: async () => {} }).stop([APP]);
  assert.deepEqual(f.killed, []);
});
test("an unreadable child updater of an owned Discord process fails closed", async () => {
  const f = fixture([{ ProcessId: 10, ExecutablePath: APP, Name: "Discord.exe" },
    { ProcessId: 70, ParentProcessId: 10, ExecutablePath: null, Name: "Update.exe" }]);
  await assert.rejects(createDiscordLifecycle({ execFile: f.execFile }).stop([APP]), /ownership/i);
  assert.deepEqual(f.killed, []);
});

test("stop fails closed when a matching candidate has no readable executable path", async () => {
  const f = fixture([{ ProcessId: 14, ExecutablePath: null, Name: "Discord.exe" }]);
  const lifecycle = createDiscordLifecycle({ execFile: f.execFile, sleep: async () => {}, maxAttempts: 2 });
  await assert.rejects(lifecycle.stop([APP]), /ownership/i);
  assert.deepEqual(f.killed, []);
});

test("launch closes before spawn and confirms the requested main path", async () => {
  let running = [{ ProcessId: 1, ExecutablePath: APP, Name: "Discord.exe" }];
  const events = [];
  const execFile = (_file, args, _options, callback) => {
    const script = args[args.indexOf("-Command") + 1];
    if (script.includes("ConvertTo-Json")) return queueMicrotask(() => callback(null, JSON.stringify(running), ""));
    events.push("kill"); running = [];
    queueMicrotask(() => callback(null, "", ""));
  };
  const spawn = (exe, args) => {
    assert.deepEqual(args, [APP]);
    events.push(`spawn:${exe}`);
    running = [{ ProcessId: 2, ExecutablePath: APP, Name: "Discord.exe" }];
    return childThat();
  };
  await createDiscordLifecycle({ execFile, spawn, sleep: async () => {}, stableChecks: 1 }).launch([APP]);
  assert.deepEqual(events, ["kill", "spawn:explorer.exe"]);
});

test("launch propagates spawn errors", async () => {
  const f = fixture([]);
  const lifecycle = createDiscordLifecycle({ execFile: f.execFile, spawn: () => childThat(new Error("spawn failed")), sleep: async () => {}, stableChecks: 1 });
  await assert.rejects(lifecycle.launch([APP]), /spawn failed/);
});

test("launch honors cancellation and never spawns", async () => {
  const f = fixture([]);
  const controller = new AbortController(); controller.abort();
  let spawned = false;
  const lifecycle = createDiscordLifecycle({ execFile: f.execFile, spawn: () => { spawned = true; return childThat(); }, sleep: async () => {} });
  await assert.rejects(lifecycle.launch([APP], controller.signal), error => error.name === "AbortError");
  assert.equal(spawned, false);
});

test("multi-process shutdown uses one checked batch instead of per-PID shells", async () => {
  let processes = Array.from({ length: 8 }, (_, i) => ({ ProcessId: i + 10, ExecutablePath: APP, Name: "Discord.exe" }));
  let elapsed = 0, killCalls = 0;
  const execFile = (_file, args, _options, cb) => {
    elapsed += 900;
    const script = args[args.indexOf("-Command") + 1];
    if (script.includes("ConvertTo-Json")) return queueMicrotask(() => cb(null, JSON.stringify(processes)));
    killCalls += 1;
    const targets = [...script.matchAll(/-TargetPid (\d+)/g)].map(m => Number(m[1]));
    processes = processes.filter(p => !targets.includes(p.ProcessId));
    queueMicrotask(() => cb(null, ""));
  };
  await createDiscordLifecycle({ execFile, clock: () => elapsed, sleep: async ms => { elapsed += ms; } }).stop([APP]);
  assert.equal(killCalls, 1);
  assert.equal(processes.length, 0);
  assert.ok(elapsed < 12_000);
});

test("running client selection excludes updater-only and unused installations", async () => {
  const f = fixture([{ ProcessId: 10, ExecutablePath: OLD, Name: "Discord.exe" },
    { ProcessId: 20, ExecutablePath: String.raw`C:\Unrelated\Update.exe`, Name: "Update.exe" }]);
  assert.deepEqual(await createDiscordLifecycle({ execFile: f.execFile }).runningApps([APP, String.raw`C:\Unused\Equibop.exe`]), [APP]);
});

test("default startup budget allows a client that appears after three seconds", async () => {
  let time = 0;
  let spawnedAt = null;
  const execFile = (_file, _args, _options, cb) => queueMicrotask(() => cb(null, JSON.stringify(
    spawnedAt !== null && time - spawnedAt >= 3_000 ? [{ ProcessId: 10, ExecutablePath: APP, Name: "Discord.exe" }] : [])));
  await createDiscordLifecycle({ execFile, spawn: () => { spawnedAt = time; return childThat(); },
    clock: () => time, sleep: async ms => { time += ms; } }).launch([APP]);
  assert.ok(time >= 3_000);
  assert.ok(time < 12_500);
});

test("launch confirmation is bounded when the process never appears", async () => {
  const f = fixture([]);
  let sleeps = 0;
  const lifecycle = createDiscordLifecycle({ execFile: f.execFile, spawn: () => childThat(), sleep: async () => { sleeps += 1; }, maxAttempts: 3, stableChecks: 1 });
  await assert.rejects(lifecycle.launch([APP]), /did not start/i);
  assert.equal(sleeps, 2);
});

function launchSequence(paths, options = {}) {
  let spawned = false, polls = 0;
  const execFile = (_file, _args, _options, callback) => {
    const executablePath = spawned ? paths[polls++] : null;
    const processes = executablePath ? [{ ProcessId: 20, ExecutablePath: executablePath, Name: executablePath.split("\\").at(-1) }] : [];
    queueMicrotask(() => callback(null, JSON.stringify(processes), ""));
  };
  const lifecycle = createDiscordLifecycle({ execFile, spawn: () => { spawned = true; return childThat(); },
    sleep: async () => {}, maxAttempts: paths.length, ...options });
  return { launch: signal => lifecycle.launch([OLD], signal), polls: () => polls };
}

test("launch confirms consecutive owned polls across a sibling version restart", async () => {
  const f = launchSequence([OLD, APP, APP], { stableChecks: 3 });
  await f.launch();
  assert.equal(f.polls(), 3);
});

test("launch confirms a sibling version when the spawned version already exited", async () => {
  const f = launchSequence([null, APP, APP]);
  await f.launch();
  assert.equal(f.polls(), 3);
});

test("launch rejects transient main processes and resets consecutive confirmation", async () => {
  const f = launchSequence([OLD, null, APP, null]);
  await assert.rejects(f.launch(), /Discord did not start within the bounded wait/);
  assert.equal(f.polls(), 4);
});

test("launch waits for two fresh owned polls after a disappearance", async () => {
  const f = launchSequence([OLD, null, APP, APP]);
  await f.launch();
  assert.equal(f.polls(), 4);
});

for (const candidate of [UPDATE, String.raw`C:\Unrelated\app-1.2.3\Discord.exe`]) {
  test(`launch does not confirm an updater or another installation: ${candidate}`, async () => {
    const f = launchSequence([candidate, candidate]);
    await assert.rejects(f.launch(), /did not start/);
  });
}

test("launch still honors cancellation during sibling version confirmation", async () => {
  const controller = new AbortController();
  const running = launchSequence([APP, APP], { sleep: async () => { if (running.polls()) controller.abort(); } });
  await assert.rejects(running.launch(controller.signal), error => error.name === "AbortError");
});

for (const unreadableOnlyFirst of [false, true]) {
  test(`launch confirms readable main evidence despite unreadable exiting rows (unreadable only first: ${unreadableOnlyFirst})`, async () => {
    const readable = { ProcessId: 20, ExecutablePath: APP, Name: "Discord.exe" };
    const unreadable = { ProcessId: 21, ExecutablePath: null, Name: "Discord.exe" };
    let spawned = false, polls = 0;
    const execFile = (_file, _args, _options, callback) => {
      let rows = [];
      if (spawned) {
        polls++;
        rows = unreadableOnlyFirst ? (polls === 1 ? [unreadable] : [readable]) : [readable, unreadable];
      }
      queueMicrotask(() => callback(null, JSON.stringify(rows), ""));
    };
    await createDiscordLifecycle({ execFile, spawn: () => { spawned = true; return childThat(); },
      sleep: async () => {}, maxAttempts: 3 }).launch([OLD]);
    assert.equal(polls, unreadableOnlyFirst ? 3 : 2);
  });
}


test("speed T1 status queries unique extensionless names and exact normalized paths", async () => {
  let script;
  const lifecycle = createDiscordLifecycle({ execFile: (_file, args, options, cb) => {
    script = args.at(-1);
    assert.equal(options.timeout, 10000);
    cb(null, JSON.stringify([APP.toUpperCase(), String.raw`C:\Unused\Equibop.exe`]));
  } });
  assert.equal(await lifecycle.isRunning([APP, APP.toUpperCase(), String.raw`C:\Unused\Equibop.exe`]), true);
  assert.ok(script.includes("Get-Process -Name $n -ErrorAction Stop"));
  assert.ok(script.includes("@('discord','equibop')"));
  assert.doesNotMatch(script, /MainWindowTitle|ExecutablePath|Get-CimInstance|MainModule|[.]Kill\(/);
});

test("speed T1 status requires every exact installation and does not accept a sibling version", async () => {
  const lifecycle = createDiscordLifecycle({ execFile: (_file, _args, _options, cb) => cb(null, JSON.stringify([OLD])) });
  assert.equal(await lifecycle.isRunning([APP]), false);
});

for (const output of ["", "not json", "{}", '[null]']) {
  test(`speed T1 unreadable transport remains an error: ${output}`, async () => {
    const lifecycle = createDiscordLifecycle({ execFile: (_file, _args, _options, cb) => cb(null, output) });
    await assert.rejects(lifecycle.isRunning([APP]), /inspection/);
  });
}

test("speed T1 process errors preserve their code and cancellation is checked after reading", async () => {
  const failure = Object.assign(new Error("fixture query failed"), { code: "FIXTURE_CODE" });
  await assert.rejects(createDiscordLifecycle({ execFile: (_file, _args, _options, cb) => cb(failure) }).isRunning([APP]), error => error === failure);
  const controller = new AbortController();
  const lifecycle = createDiscordLifecycle({ execFile: (_file, _args, _options, cb) => { controller.abort(); cb(null, JSON.stringify([APP])); } });
  await assert.rejects(lifecycle.isRunning([APP], controller.signal), error => error.name === "AbortError");
});

const PHOENIX = String.raw`C:\Users\fixture\AppData\Local\DiscordPhoenix\app\DiscordDevelopment.exe`;
const SUNBIRD = String.raw`C:\Users\fixture\AppData\Local\Sunbird\sunbird.exe`;
const SUNBIRD_MODULE = String.raw`C:\Users\fixture\AppData\Local\Sunbird\phoenix.dll`;
const LOCAL = String.raw`C:\Users\fixture\AppData\Local`;
const PHOENIX_ROOT = path.win32.dirname(PHOENIX);
const PHOENIX_MEDIA = path.win32.join(PHOENIX_ROOT, "discord_media.exe");

function sunbirdFiles({ target = PHOENIX_ROOT, missing, wrongType, empty, redirected } = {}) {
  const dir = path.win32.dirname(SUNBIRD);
  const config = path.win32.join(dir, "discord.txt");
  const bytes = Buffer.from(target);
  return {
    lstatSync(file) {
      if (file === missing || ![dir, config, SUNBIRD, SUNBIRD_MODULE].includes(file)) throw Object.assign(new Error(file), { code: "ENOENT" });
      return {
        isDirectory: () => file === dir && file !== wrongType,
        isFile: () => file !== dir && file !== wrongType,
        size: file === empty ? 0 : file === config ? bytes.length : 1,
      };
    },
    realpathSync: file => file === redirected ? String.raw`C:\Other\sunbird.exe` : file,
    openSync: () => 1,
    readSync: (_, buffer, offset, length) => bytes.copy(buffer, offset, 0, length),
    closeSync() {},
  };
}

function sunbirdFixture({
  loaded, loadedAfterLaunch = loaded, app = PHOENIX,
  sunbird = createSunbirdPolicy(LOCAL, sunbirdFiles()), probe,
}) {
  const base = fixture([{ ProcessId: 61, Name: path.win32.basename(app), ExecutablePath: app }]);
  const launches = [];
  const probes = [];
  const lifecycle = createDiscordLifecycle({
    execFile(file, args, options, callback) {
      const script = args[args.indexOf("-Command") + 1];
      if (script.includes("-ExpectedModule")) {
        probes.push(script);
        const hasModule = launches.length ? loadedAfterLaunch : loaded;
        const error = probe?.(probes.length);
        return queueMicrotask(() => callback(error, hasModule ? "sunbird" : "plain"));
      }
      if (launches.length && script.includes("ConvertTo-Json")) {
        return queueMicrotask(() => callback(null, JSON.stringify([
          { ProcessId: 62, Name: path.win32.basename(app), ExecutablePath: app },
        ])));
      }
      return base.execFile(file, args, options, callback);
    },
    spawn(file, args) { launches.push([file, args]); return childThat(); },
    sleep: async () => {},
    maxAttempts: 3,
    sunbird,
  });
  return { lifecycle, launches, probes, killed: base.killed };
}

test("Phoenix with the installed Sunbird module is reopened through Sunbird", async () => {
  const f = sunbirdFixture({ loaded: true });
  await f.lifecycle.stop([PHOENIX]);
  await f.lifecycle.launch([PHOENIX]);
  assert.deepEqual(f.killed, [61]);
  assert.deepEqual(f.launches, [["explorer.exe", [SUNBIRD]]]);
  assert.ok(f.probes.some(script => script.includes("-TargetPid 61") && script.includes(PHOENIX) && script.includes(SUNBIRD_MODULE)));
  assert.ok(f.probes.some(script => script.includes("-TargetPid 62")));
});

test("media routing and termination use the full path of the selected client's existing helper", async () => {
  const otherMedia = String.raw`C:\Other\discord_media.exe`;
  const isUsableExecutable = file => file === PHOENIX_MEDIA;
  const scoped = discordAllowedApps([PHOENIX, APP], isUsableExecutable);
  assert.deepEqual(scoped.mediaPaths, [PHOENIX_MEDIA]);
  assert.deepEqual(scoped.executableNames, ["DiscordDevelopment.exe", "Discord.exe"]);
  const f = fixture([
    { ProcessId: 51, Name: "discord_media.exe", ExecutablePath: PHOENIX_MEDIA },
    { ProcessId: 52, Name: "discord_media.exe", ExecutablePath: otherMedia },
  ]);
  const lifecycle = createDiscordLifecycle({ execFile: f.execFile, isUsableExecutable, sleep: async () => {} });
  assert.deepEqual(await lifecycle.runningApps([PHOENIX]), []);
  await lifecycle.stop([PHOENIX]);
  assert.deepEqual(f.killed, [51]);
});

test("running plain Phoenix is reopened directly even with Sunbird installed", async () => {
  const f = sunbirdFixture({ loaded: false });
  await f.lifecycle.stop([PHOENIX]);
  await f.lifecycle.launch([PHOENIX]);
  assert.deepEqual(f.launches, [["explorer.exe", [PHOENIX]]]);
});

test("an invalid Sunbird target leaves the original Phoenix process running", async () => {
  const f = sunbirdFixture({
    loaded: true,
    sunbird: createSunbirdPolicy(LOCAL, sunbirdFiles({ target: String.raw`C:\Other` })),
  });
  await assert.rejects(f.lifecycle.stop([PHOENIX]), { code: "SUNBIRD_MISMATCH" });
  await assert.rejects(f.lifecycle.launch([PHOENIX]), { code: "SUNBIRD_MISMATCH" });
  assert.deepEqual(f.killed, []);
  assert.deepEqual(f.launches, []);
});

test("a plain Phoenix process does not confirm a requested Sunbird relaunch", async () => {
  const f = sunbirdFixture({ loaded: true, loadedAfterLaunch: false });
  await f.lifecycle.stop([PHOENIX]);
  await assert.rejects(f.lifecycle.launch([PHOENIX]), /did not start/);
  assert.deepEqual(f.launches, [["explorer.exe", [SUNBIRD]]]);
});

test("Sunbird accepts a normalized install-root target and refuses invalid files", () => {
  const target = `\uFEFF${PHOENIX_ROOT}/\r\n`.padEnd(4094);
  assert.equal(Buffer.byteLength(target), 4096);
  const policy = createSunbirdPolicy(LOCAL, sunbirdFiles({ target }));
  assert.equal(policy.executableFor(PHOENIX), SUNBIRD);
  assert.equal(policy.modulePath, SUNBIRD_MODULE);
  assert.equal(policy.matches(APP), false);
  for (const config of [{ missing: SUNBIRD }, { wrongType: SUNBIRD_MODULE }, { empty: SUNBIRD_MODULE },
    { redirected: SUNBIRD }, { target: `${target} ` }]) {
    assert.throws(() => createSunbirdPolicy(LOCAL, sunbirdFiles(config)).executableFor(PHOENIX), { code: "SUNBIRD_INCOMPLETE" });
  }
});

test("versioned Phoenix restarts through a Sunbird install on disk despite a transient module-read failure",
  { skip: process.platform !== "win32" }, async t => {
    const local = fs.mkdtempSync(path.join(os.tmpdir(), "brisa-sunbird-"));
    t.after(() => fs.rmSync(local, { recursive: true, force: true }));
    const root = path.join(local, "DiscordPhoenix", "app");
    const sunbirdDir = path.join(local, "Sunbird");
    fs.mkdirSync(sunbirdDir);
    fs.writeFileSync(path.join(sunbirdDir, "discord.txt"), `${root}\\\r\n`);
    for (const file of ["sunbird.exe", "phoenix.dll"]) fs.writeFileSync(path.join(sunbirdDir, file), "fixture");
    const app = path.join(root, "app-1.0.1", "DiscordDevelopment.exe");
    const f = sunbirdFixture({
      loaded: true, app, sunbird: createSunbirdPolicy(local),
      probe: attempt => attempt === 2 ? new Error("Transient module read failure") : undefined,
    });
    await f.lifecycle.stop([app]);
    await f.lifecycle.launch([app]);
    assert.deepEqual(f.launches, [["explorer.exe", [path.join(sunbirdDir, "sunbird.exe")]]]);
    assert.equal(f.probes.length, 4);
  });

test("cancelling a startup module read aborts instead of retrying", async () => {
  const controller = new AbortController();
  const f = sunbirdFixture({
    loaded: true,
    probe: attempt => { if (attempt === 2) controller.abort(); },
  });
  await f.lifecycle.stop([PHOENIX]);
  await assert.rejects(f.lifecycle.launch([PHOENIX], controller.signal), { name: "AbortError" });
  assert.equal(f.probes.length, 2);
});

test("cleanup preserves detected Sunbird mode when the Phoenix process already exited", async () => {
  const f = sunbirdFixture({ loaded: true });
  await f.lifecycle.stop([PHOENIX]);
  await f.lifecycle.stop([PHOENIX], undefined, { cleanup: true });
  await f.lifecycle.launch([PHOENIX]);
  assert.deepEqual(f.launches, [["explorer.exe", [SUNBIRD]]]);
});

const STABLE_PHOENIX = String.raw`C:\Users\fixture\AppData\Local\Discord\phoenix-2.0.101989\Discord.exe`;
const STABLE_PHOENIX_OLD = String.raw`C:\Users\fixture\AppData\Local\Discord\phoenix-2.0.101652\Discord.exe`;
const STANDALONE = path.win32.join(PHOENIX_ROOT, "Discord.exe");
const mediaOf = app => path.win32.join(path.win32.dirname(app), "discord_media.exe");
const row = (ProcessId, ExecutablePath) => ({ ProcessId, Name: path.win32.basename(ExecutablePath), ExecutablePath });

test("Phoenix in the Stable folder is tunnelled with its media helper and its later versions", () => {
  const allowed = discordAllowedApps([STABLE_PHOENIX], file => file === mediaOf(STABLE_PHOENIX));
  assert.deepEqual(allowed.appDirs, [path.win32.dirname(STABLE_PHOENIX)]);
  assert.deepEqual(allowed.mediaPaths, [mediaOf(STABLE_PHOENIX)]);
  assert.deepEqual(allowed.updaterPaths, [UPDATE]);
  assert.deepEqual(allowed.phoenixRoots, [String.raw`C:\Users\fixture\AppData\Local\Discord` + "\\"]);
  assert.equal(STANDALONE.startsWith(allowed.phoenixRoots[0]), false);
  for (const app of [APP, PHOENIX, STANDALONE]) assert.deepEqual(discordAllowedApps([app]).phoenixRoots, []);
});

test("stopping one Discord.exe leaves every other client with that name open", async () => {
  const clients = [row(71, APP), row(72, STABLE_PHOENIX_OLD), row(73, mediaOf(STABLE_PHOENIX_OLD)),
    row(74, STABLE_PHOENIX), row(75, STANDALONE), row(76, mediaOf(STANDALONE))];
  for (const [app, expected] of [[APP, [71]], [STABLE_PHOENIX, [72, 73, 74]], [STANDALONE, [75, 76]]]) {
    const killed = [];
    const f = fixture(clients);
    const execFile = (file, args, options, callback) => {
      const script = args[args.indexOf("-Command") + 1];
      const targets = [...script.matchAll(/-TargetPid (\d+)/g)].map(match => Number(match[1]));
      if (!targets.length) {
        return callback(null, JSON.stringify(f.processes().filter(process => !killed.includes(process.ProcessId))), "");
      }
      killed.push(...targets);
      callback(null, "", "");
    };
    await createDiscordLifecycle({ execFile, isUsableExecutable: file => file === mediaOf(app), sleep: async () => {} }).stop([app]);
    assert.deepEqual(killed, expected, app);
  }
});

test("a running older Phoenix version selects the version that replaced it", async () => {
  const lifecycle = createDiscordLifecycle({ execFile: fixture([row(81, STABLE_PHOENIX_OLD)]).execFile });
  assert.deepEqual(await lifecycle.runningApps([APP, STABLE_PHOENIX, STANDALONE]), [STABLE_PHOENIX]);
});

test("the other build in the folder does not confirm a Phoenix relaunch", async () => {
  let launched = false;
  const base = fixture();
  const lifecycle = createDiscordLifecycle({
    execFile: (file, args, options, callback) => launched
      ? callback(null, JSON.stringify([row(91, APP), row(92, STANDALONE)]), "") : base.execFile(file, args, options, callback),
    spawn: () => { launched = true; return childThat(); },
    sleep: async () => {}, maxAttempts: 3,
  });
  await assert.rejects(lifecycle.launch([STABLE_PHOENIX]), /did not start/);
});

for (const loaded of [true, false]) {
  test(`standalone Phoenix named Discord.exe reopens ${loaded ? "through Sunbird" : "directly"}`, async () => {
    const f = sunbirdFixture({ loaded, app: STANDALONE });
    await f.lifecycle.stop([STANDALONE]);
    await f.lifecycle.launch([STANDALONE]);
    assert.deepEqual(f.killed, [61]);
    assert.deepEqual(f.launches, [["explorer.exe", [loaded ? SUNBIRD : STANDALONE]]]);
  });
}

test("Sunbird is only used for standalone Phoenix", () => {
  const policy = createSunbirdPolicy(LOCAL, sunbirdFiles());
  assert.deepEqual([PHOENIX, STANDALONE, APP, STABLE_PHOENIX].map(policy.matches), [true, true, false, false]);
});
