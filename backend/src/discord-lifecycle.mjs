import { execFile as nodeExecFile, spawn as nodeSpawn } from "node:child_process";
import path from "node:path";
import { powerShellCommandArgs } from "./network/powershell.ts";
import { isUsableWindowsDiscordExecutable } from "./network/windows-discord-install.ts";
import { discordBuild, discordMediaPath, sameDiscordClient } from "./discord-clients.mjs";
import { DiscordCompatibilityError } from "./discord-compatibility.mjs";

const win = path.win32;
const INSPECT_SCRIPT = "$ErrorActionPreference='Stop'; ConvertTo-Json -InputObject @(Get-CimInstance Win32_Process -ErrorAction Stop | Select-Object ProcessId,ParentProcessId,Name,ExecutablePath) -Compress";
// Hold the OS process handle while checking its path and terminating it. WMI
// can retain a dying Electron child with no ExecutablePath after the parent exits.
// A process that actually exited is success; an unreadable/live or replaced one
// still fails closed. Never fall back to a name-wide taskkill or a process tree.
const withVerifiedProcess = (extraParameters, onGone, action) => `param([int]$TargetPid,[string]$ExpectedPath${extraParameters})
$ErrorActionPreference='Stop'; $p=$null;
try {
  $p=Get-Process -Id $TargetPid -ErrorAction SilentlyContinue;
  if($null -eq $p){${onGone}return};
  $null=$p.Handle;
  if($p.HasExited){${onGone}return};
  $actual=$p.MainModule.FileName;
  if(-not $actual -or $actual -ine $ExpectedPath){throw 'PROCESS_IDENTITY_CHANGED'};
  ${action}
} catch {
  if($null -eq $p -or -not $p.WaitForExit(250)){throw};
  ${onGone}
} finally {
  if($null -ne $p){$p.Dispose()};
}`;
const KILL_SCRIPT = withVerifiedProcess("", "", "$p.Kill();");
// A path from the process list is only a candidate. Check the opened process
// again before trusting its loaded-module list.
const MODULE_SCRIPT = withVerifiedProcess(",[string]$ExpectedModule", "'gone';", `
  $loaded=@($p.Modules | Where-Object { $_.FileName -ieq $ExpectedModule }).Count -gt 0;
  if($loaded){'sunbird'}else{'plain'};`);

const psLiteral = value => `'${value.replace(/['\u2018\u2019\u201A\u201B]/g, "$&$&")}'`;

const key = value => value.toLowerCase();

// Status needs only readable paths of named clients; it never authorizes termination.
function runningPathsScript(apps) {
  const names = [...new Set(apps.map(app => key(win.basename(app).slice(0, -4))))];
  return `$ErrorActionPreference='Stop'; $paths=@()
foreach($n in @(${names.map(psLiteral).join(",")})){
  try { $found=@(Get-Process -Name $n -ErrorAction Stop) }
  catch {
    $missing=($_.FullyQualifiedErrorId.Split(',')[0] -eq 'NoProcessFoundForGivenName') -and
      ($_.Exception.GetType().FullName -eq 'Microsoft.PowerShell.Commands.ProcessCommandException') -and
      ($_.CategoryInfo.Category -eq [Management.Automation.ErrorCategory]::ObjectNotFound) -and
      ([string]$_.TargetObject -eq $n)
    if($missing){continue}; throw
  }
  foreach($p in $found){
    try { $actual=$p.Path; if(-not [string]::IsNullOrWhiteSpace($actual)){ $paths += [string]$actual } } catch {}
  }
}
ConvertTo-Json -InputObject @($paths) -Compress`;
}

const abortError = () => Object.assign(new Error("Operation cancelled."), { name: "AbortError", code: "ABORT_ERR" });
const checkAbort = signal => { if (signal?.aborted) throw abortError(); };

function validateApps(apps) {
  if (!Array.isArray(apps) || apps.length === 0) throw new TypeError("At least one Discord executable is required.");
  const unique = new Map();
  for (const value of apps) {
    if (typeof value !== "string" || !win.isAbsolute(value) || value.includes("\0") || value.includes("\r") || value.includes("\n")) {
      throw new TypeError("Discord executable paths must be absolute Windows paths.");
    }
    const normalized = win.normalize(value);
    if (win.extname(normalized).toLowerCase() !== ".exe") throw new TypeError("The requested Discord application must be an executable.");
    if (!unique.has(key(normalized))) unique.set(key(normalized), normalized);
  }
  return [...unique.values()];
}

export function discordAllowedApps(apps, isUsableExecutable = isUsableWindowsDiscordExecutable) {
  const executables = validateApps(apps);
  const appDirs = executables.map(win.dirname);
  const builds = executables.map(discordBuild);
  const roots = builds.map(build => build.root);
  const phoenixRoots = builds.filter(build => build.versioned && build.kind === "phoenix").map(build => `${build.root}\\`);
  return {
    executables,
    executableNames: [...new Map(executables.map(value => [key(win.basename(value)), win.basename(value)])).values()],
    appDirs: [...new Map(appDirs.map(value => [key(value), value])).values()],
    updaterPaths: [...new Map(roots.map(root => [key(win.join(root, "Update.exe")), win.join(root, "Update.exe")])).values()],
    // WireSock accepts full paths. A bare media name also matches other clients' helpers.
    mediaPaths: [...new Map(executables.map(discordMediaPath).filter(file => file && isUsableExecutable(file))
      .map(file => [key(file), file])).values()],
    // A Phoenix update during a session moves discord_media.exe to a new phoenix-* folder.
    // WireSock takes a folder as "everything inside it". The trailing separator keeps
    // Discord\ from also matching DiscordPhoenix or DiscordPTB.
    phoenixRoots: [...new Map(phoenixRoots.map(root => [key(root), root])).values()],
  };
}


// Reuse one helper for a bounded lifecycle loop; JS still owns all identity decisions.
const SESSION_SCRIPT = `$ErrorActionPreference='Stop'
while($null -ne ($line=[Console]::In.ReadLine())){
  try {
    $request=$line|ConvertFrom-Json
    $output=(& ([scriptblock]::Create([string]$request.script)) | Out-String -Width 4096)
    $response=@{id=$request.id;ok=$true;stdout=[string]$output}
  } catch { $response=@{id=$request.id;ok=$false;message=[string]$_.Exception.Message} }
  [Console]::Out.WriteLine(($response|ConvertTo-Json -Compress -Depth 4))
}`;

function createPowerShellSession(spawn, powershell, signal) {
  checkAbort(signal);
  const child = spawn(powershell, ["-NoLogo", ...powerShellCommandArgs(SESSION_SCRIPT)],
    { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  let pending = null, sequence = 0, buffer = "", closed = false, lastError = null;
  const stopChild = () => { try { child.stdin.end(); } catch {} try { child.kill(); } catch {} };
  const fail = error => {
    if (closed) return;
    closed = true; lastError = error;
    if (pending) { clearTimeout(pending.timer); pending.reject(error); pending = null; }
    stopChild();
  };
  const abort = () => fail(abortError());
  child.once("error", fail);
  child.stdin.on("error", fail);
  child.stderr.on("data", () => {});
  child.stderr.on("error", fail);
  child.stdout.on("error", fail);
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", chunk => {
    if (closed) return;
    buffer += chunk;
    if (Buffer.byteLength(buffer, "utf8") > 1024 * 1024) return fail(new Error("Discord process response exceeded its bounded size."));
    let end;
    while ((end = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, end).trim(); buffer = buffer.slice(end + 1);
      if (!line) continue;
      let response;
      try { response = JSON.parse(line); } catch { return fail(new Error("Discord process response was unreadable.")); }
      if (!pending || response?.id !== pending.id || typeof response.ok !== "boolean")
        return fail(new Error("Discord process response did not match its request."));
      const current = pending; pending = null; clearTimeout(current.timer);
      if (!response.ok) current.reject(Object.assign(new Error(typeof response.message === "string" ? response.message.slice(0, 4096) : "Discord process command failed."), { code: 1 }));
      else if (typeof response.stdout !== "string") { current.reject(new Error("Discord process response was unreadable.")); fail(new Error("Discord process response was unreadable.")); }
      else current.resolve(response.stdout);
    }
  });
  child.once("close", code => fail(Object.assign(new Error("Discord process helper exited before completion."), { code })));
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  return {
    run: script => new Promise((resolve, reject) => {
      if (closed) return reject(lastError ?? new Error("Discord process helper is closed."));
      if (pending) return reject(new Error("Discord process helper already has a request."));
      const id = ++sequence;
      const timer = setTimeout(() => fail(new Error("Discord process command timed out.")), 10_000);
      pending = { id, resolve, reject, timer };
      try { child.stdin.write(JSON.stringify({ id, script }) + "\n"); } catch (error) { fail(error); }
    }),
    close: () => {
      signal?.removeEventListener("abort", abort);
      if (!closed) fail(new Error("Discord process helper is closed."));
    },
  };
}

export function createDiscordLifecycle(options = {}) {
  const execFile = options.execFile ?? nodeExecFile;
  const spawn = options.spawn ?? nodeSpawn;
  const sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const clock = options.clock ?? (() => Date.now());
  const maxAttempts = Math.max(1, options.maxAttempts ?? Number.POSITIVE_INFINITY);
  const stableChecks = Math.max(1, options.stableChecks ?? 2);
  const pollIntervalMs = Math.max(0, options.pollIntervalMs ?? 100);
  const powershell = options.powershell ?? "powershell.exe";
  const sunbird = options.sunbird;
  let phoenixLaunchMode;

  const run = (script, extra = [], signal) => new Promise((resolve, reject) => {
    execFile(powershell, ["-NoLogo", ...powerShellCommandArgs(extra.length ? `& { ${script} } ${extra.join(" ")}` : script)],
      { windowsHide: true, encoding: "utf8", maxBuffer: 1024 * 1024, timeout: 10_000, signal },
      (error, stdout) => error ? reject(error) : resolve(stdout));
  });

  const withSession = async (signal, operation) => {
    // An explicit execFile dependency remains a complete runner override. The sessionSpawn
    // seam lets tests exercise the production transport with synthetic PowerShell cmdlets.
    if (options.execFile && !options.sessionSpawn) return operation(run);
    const session = createPowerShellSession(options.sessionSpawn ?? nodeSpawn, powershell, signal);
    try { return await operation((script, _extra = [], _signal) => session.run(script)); }
    finally { session.close(); }
  };

  const inspect = async (signal, runner = run) => {
    checkAbort(signal);
    const raw = await runner(INSPECT_SCRIPT, [], signal);
    checkAbort(signal);
    if (!raw.trim()) throw new Error("Discord process inspection returned no evidence.");
    let parsed;
    try { parsed = JSON.parse(raw); } catch { throw new Error("Discord process inspection returned unreadable data."); }
    const rows = Array.isArray(parsed) ? parsed : [parsed];
    return rows.map(row => ({ pid: Number(row?.ProcessId), parentPid: Number(row?.ParentProcessId), name: typeof row?.Name === "string" ? row.Name : "", executablePath: typeof row?.ExecutablePath === "string" && row.ExecutablePath ? win.normalize(row.ExecutablePath) : null }))
      .filter(row => Number.isSafeInteger(row.pid) && row.pid > 0);
  };

  const ownership = (apps, processes) => {
    const allowed = discordAllowedApps(apps, options.isUsableExecutable);
    const exact = new Set(allowed.executables.map(key));
    const updaters = new Set(allowed.updaterPaths.map(key));
    const media = new Set(allowed.mediaPaths.map(key));
    const appNames = new Set(allowed.executables.map(value => key(win.basename(value))));
    const knownPids = new Set(processes.filter(p => p.executablePath && (exact.has(key(p.executablePath)) || updaters.has(key(p.executablePath)))).map(p => p.pid));
    for (const process of processes) {
      // Update.exe is shared by unrelated Squirrel apps. Its name is never
      // ownership evidence; an unreadable child of an owned client is different.
      if (!process.executablePath && (appNames.has(process.name.toLowerCase()) ||
          (process.name.toLowerCase() === "update.exe" || allowed.mediaPaths.some(file =>
            key(win.basename(file)) === key(process.name))) && knownPids.has(process.parentPid))) {
        throw new Error("Discord process ownership could not be verified.");
      }
    }
    const owned = processes.filter(process => {
      if (!process.executablePath) return false;
      const processKey = key(process.executablePath);
      if (exact.has(processKey) || updaters.has(processKey) || media.has(processKey)) return true;
      const name = win.basename(process.executablePath);
      if (key(process.name) !== key(name) || !discordBuild(process.executablePath).versioned) return false;
      // Another version of a selected client, or that version's media helper. The other
      // kind of build in the same folder is a different client and stays untouched.
      return allowed.executables.some(app => sameDiscordClient(app, process.executablePath) ||
        (discordMediaPath(app) && key(name) === "discord_media.exe" &&
          sameDiscordClient(app, win.join(win.dirname(process.executablePath), win.basename(app)))));
    });
    return { allowed, owned };
  };

  const killOwned = async (candidates, signal, runner = run) => {
    // One PowerShell startup per batch; every PID/path is still re-read at the
    // actual termination point. Missing children may already have exited.
    const commands = candidates.map(candidate =>
      `& { ${KILL_SCRIPT} } -TargetPid ${candidate.pid} -ExpectedPath ${psLiteral(candidate.executablePath)}`);
    await runner(`$ErrorActionPreference='Stop'; ${commands.join("; ")}`, [], signal);
  };

  const readSunbirdModes = async (candidates, signal, runner) => {
    if (!candidates.length) return [];
    const commands = candidates.map(candidate =>
      `& { ${MODULE_SCRIPT} } -TargetPid ${candidate.pid} -ExpectedPath ${psLiteral(candidate.executablePath)} -ExpectedModule ${psLiteral(sunbird.modulePath)}`);
    let result;
    try {
      result = (await runner(`$ErrorActionPreference='Stop'; ${commands.join("; ")}`, [], signal)).trim().split(/\s+/);
    } catch {
      checkAbort(signal);
      throw new DiscordCompatibilityError("SUNBIRD_CHECK_FAILED");
    }
    checkAbort(signal);
    if (result.length !== candidates.length || result.some(mode => !["gone", "plain", "sunbird"].includes(mode)))
      throw new DiscordCompatibilityError("SUNBIRD_CHECK_FAILED");
    return result;
  };

  const stopWithChecks = async (apps, signal, requiredChecks, beforeKill) => {
    validateApps(apps);
    return withSession(signal, async runner => {
    let stable = 0;
    const deadline = clock() + 12_000;
    for (let attempt = 0; attempt < maxAttempts && clock() < deadline; attempt += 1) {
      checkAbort(signal);
      const processes = await inspect(signal, runner);
      const { owned } = ownership(apps, processes);
      if (owned.length === 0) {
        stable += 1;
        if (stable >= requiredChecks) return;
      } else {
        stable = 0;
        await beforeKill?.(processes, runner);
        await killOwned(owned, signal, runner);
      }
      if (attempt + 1 < maxAttempts) await sleep(pollIntervalMs, signal);
    }
    throw new Error("Discord processes did not stop within the bounded wait.");
    });
  };

  const stop = async (apps, signal, { cleanup = false } = {}) => {
    const phoenix = sunbird && validateApps(apps).find(sunbird.matches);
    if (!phoenix) return stopWithChecks(apps, signal, stableChecks);

    let captured = false;
    await stopWithChecks(apps, signal, stableChecks, async (processes, runner) => {
      if (captured) return;
      const candidates = ownership([phoenix], processes).owned.filter(process =>
        key(win.basename(process.executablePath)) === key(win.basename(phoenix)));
      if (!candidates.length) return;

      const modes = await readSunbirdModes(candidates, signal, runner);
      captured = modes.some(result => result !== "gone");
      if (modes.includes("sunbird")) phoenixLaunchMode = "sunbird";
      else if (modes.includes("plain")) phoenixLaunchMode = "plain";
      if (phoenixLaunchMode === "sunbird") sunbird.executableFor(phoenix);
    });
    if (!captured && !cleanup) phoenixLaunchMode = undefined;
  };

  const runningApps = async (apps, signal) => {
    const requested = validateApps(apps);
    const processes = await inspect(signal);
    return requested.filter(app => ownership([app], processes).owned.some(p =>
      key(win.basename(p.executablePath)) === key(win.basename(app))));
  };

  const isRunning = async (apps, signal) => {
    const requested = validateApps(apps);
    checkAbort(signal);
    const raw = await run(runningPathsScript(requested), [], signal);
    checkAbort(signal);
    if (!raw.trim()) throw new Error("Discord process inspection returned no evidence.");
    let parsed;
    try { parsed = JSON.parse(raw); } catch { throw new Error("Discord process inspection returned unreadable data."); }
    if (!Array.isArray(parsed) || parsed.some(value => typeof value !== "string"))
      throw new Error("Discord process inspection returned unreadable data.");
    const paths = new Set(parsed.filter(value => win.isAbsolute(value)).map(value => key(win.normalize(value))));
    return requested.every(app => paths.has(key(app)));
  };

  const waitForMain = async (app, signal, requireSunbird) => withSession(signal, async runner => {
    const deadline = clock() + 12_000;
    let consecutive = 0;
    let probeFailure;
    for (let attempt = 0; attempt < maxAttempts && clock() < deadline; attempt += 1) {
      checkAbort(signal);
      const rows = await inspect(signal, runner);
      const processes = ownership([app], rows.filter(row => row.executablePath)).owned;
      const candidates = processes.filter(process => key(win.basename(process.executablePath)) === key(win.basename(app)));
      let running = candidates.length > 0;
      if (requireSunbird && running) {
        try {
          running = (await readSunbirdModes(candidates, signal, runner)).includes("sunbird");
          probeFailure = undefined;
        } catch (error) {
          checkAbort(signal);
          probeFailure = error;
          running = false;
        }
      }
      consecutive = running ? consecutive + 1 : 0;
      if (consecutive >= stableChecks) return;
      if (attempt + 1 < maxAttempts) await sleep(pollIntervalMs, signal);
    }
    checkAbort(signal);
    if (probeFailure) throw probeFailure;
    throw new Error("Discord did not start within the bounded wait.");
  });

  const launch = async (apps, signal) => {
    const requested = validateApps(apps);
    checkAbort(signal);
    const launchTarget = app => phoenixLaunchMode === "sunbird" && sunbird.matches(app) ? sunbird.executableFor(app) : app;
    requested.forEach(launchTarget);
    // Launch only needs a fresh empty check; explicit stop still requires two by default.
    await stopWithChecks(requested, signal, 1);
    for (const app of requested) {
      checkAbort(signal);
      const target = launchTarget(app);
      await new Promise((resolve, reject) => {
        let settled = false;
        // The desktop shell launches Discord independently of the hidden Node
        // console/job. Restoring a client must survive the backend exiting.
        const child = spawn("explorer.exe", [target], { stdio: "ignore", windowsHide: true });
        const done = fn => value => { if (!settled) { settled = true; fn(value); } };
        child.once("error", done(reject));
        child.once("spawn", done(() => { child.unref?.(); resolve(); }));
      });
      await waitForMain(app, signal, target !== app);
    }
  };

  return { stop, launch, isRunning, runningApps };
}
