import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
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

function sunbirdFixture({ loaded, loadedAfterLaunch = loaded, executableFor = () => SUNBIRD }) {
  const base = fixture([{ ProcessId: 61, Name: "DiscordDevelopment.exe", ExecutablePath: PHOENIX }]);
  const launches = [];
  const probes = [];
  const lifecycle = createDiscordLifecycle({
    execFile(file, args, options, callback) {
      const script = args[args.indexOf("-Command") + 1];
      if (script.includes("-ExpectedModule")) {
        probes.push(script);
        const hasModule = launches.length ? loadedAfterLaunch : loaded;
        return queueMicrotask(() => callback(null, hasModule ? "sunbird" : "plain"));
      }
      if (launches.length && script.includes("ConvertTo-Json")) {
        return queueMicrotask(() => callback(null, JSON.stringify([
          { ProcessId: 62, Name: "DiscordDevelopment.exe", ExecutablePath: PHOENIX },
        ])));
      }
      return base.execFile(file, args, options, callback);
    },
    spawn(file, args) { launches.push([file, args]); return childThat(); },
    sleep: async () => {},
    maxAttempts: 3,
    sunbird: {
      matches: app => app === PHOENIX,
      modulePath: SUNBIRD_MODULE,
      executableFor,
    },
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
  assert.equal(discordAllowedApps([PHOENIX]).executables.includes(SUNBIRD), false);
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
    executableFor: () => { throw new Error("Sunbird does not target this Phoenix install."); },
  });
  await assert.rejects(f.lifecycle.stop([PHOENIX]), /does not target/);
  await assert.rejects(f.lifecycle.launch([PHOENIX]), /does not target/);
  assert.deepEqual(f.killed, []);
  assert.deepEqual(f.launches, []);
});

test("a plain Phoenix process does not confirm a requested Sunbird relaunch", async () => {
  const f = sunbirdFixture({ loaded: true, loadedAfterLaunch: false });
  await f.lifecycle.stop([PHOENIX]);
  await assert.rejects(f.lifecycle.launch([PHOENIX]), /did not start/);
  assert.deepEqual(f.launches, [["explorer.exe", [SUNBIRD]]]);
});

test("Sunbird launch is fixed to the local installation and its exact Phoenix target", () => {
  const local = String.raw`C:\Users\fixture\AppData\Local`;
  const phoenixDirectory = String.raw`C:\Users\fixture\AppData\Local\DiscordPhoenix\app`;
  let target = phoenixDirectory;
  let redirected = "";
  let closed = 0;
  const files = {
    lstatSync: () => ({ isDirectory: () => true, isFile: () => true, size: 47 }),
    realpathSync: file => file === redirected ? "C:\\Other\\sunbird.exe" : file,
    openSync: () => 1,
    readSync: (_, buffer, offset) => buffer.write(target, offset),
    closeSync: () => { closed++; },
  };
  const policy = createSunbirdPolicy(local, files);
  assert.equal(policy.executableFor(PHOENIX), SUNBIRD);
  assert.equal(policy.modulePath, SUNBIRD_MODULE);
  assert.equal(policy.matches(APP), false);

  target = String.raw`C:\Users\fixture\AppData\Local\DiscordDevelopment`;
  assert.throws(() => policy.executableFor(PHOENIX), /does not target/);
  assert.equal(closed, 2);
  target = phoenixDirectory;
  redirected = SUNBIRD;
  assert.throws(() => policy.executableFor(PHOENIX), /incomplete/);
  assert.equal(closed, 2);
});

test("cleanup preserves detected Sunbird mode when the Phoenix process already exited", async () => {
  const f = sunbirdFixture({ loaded: true });
  await f.lifecycle.stop([PHOENIX]);
  await f.lifecycle.stop([PHOENIX], undefined, { cleanup: true });
  await f.lifecycle.launch([PHOENIX]);
  assert.deepEqual(f.launches, [["explorer.exe", [SUNBIRD]]]);
});
