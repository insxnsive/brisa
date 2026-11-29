import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { elevatedPowerShellFileArgs } from "./network/wiresock-service.ts";
import { quotePowerShell } from "./network/powershell.ts";
import { assertPrivateDataTreeSync, assertPrivateDirectoryChainSync, secureNewPrivateDirectorySync } from "./private-data.mjs";
import { WireSockSetupError } from "./wiresock-setup.mjs";
import { classifyStartResult, WireSockStartError } from "./wiresock-start-result.mjs";
import { ensureWireSockCandidate, inspectWireSockAsync, learnCandidateLease, type WireSockCandidateLease } from "./network/vpn-windows.ts";
import { formatAllowedApps, sanitizeWireGuardConfig, validateWireGuardConfig } from "./network/vpn-types.ts";

export function nativeDirectScript(executable: string, configPath: string, resultPath: string, cancelPath: string, stdoutPath = `${resultPath}.stdout`, stderrPath = `${resultPath}.stderr`): string {
  const literal = quotePowerShell;
  return `\uFEFF$ErrorActionPreference='Stop'
$resultPath=${literal(resultPath)}
$cancelPath=${literal(cancelPath)}
$stdoutPath=${literal(stdoutPath)}
$stderrPath=${literal(stderrPath)}
function Complete([int]$code,[string]$detail){
  try { [IO.File]::WriteAllText(($resultPath+'.tmp'),("$code"+[Environment]::NewLine+"$detail"),[Text.UTF8Encoding]::new($false)); Move-Item -LiteralPath ($resultPath+'.tmp') -Destination $resultPath -Force } catch {}
  exit $code
}
function Assert-NotCancelled { if(Test-Path -LiteralPath $cancelPath){ throw 'CANCELLED' } }
try {
  Assert-NotCancelled
  foreach($n in @('wiresock-client-service','wiresock-pro-client-service')){
    try { $gs=Get-Service -Name $n -ErrorAction Stop }
    catch {
      $missing=($_.FullyQualifiedErrorId.Split(',')[0] -eq 'NoServiceFoundForGivenName') -and
      ($_.Exception.GetType().FullName -eq 'Microsoft.PowerShell.Commands.ServiceCommandException') -and
      ($_.CategoryInfo.Category -eq [Management.Automation.ErrorCategory]::ObjectNotFound) -and
      ([string]$_.TargetObject -eq $n)
      if($missing){ continue }
      throw 'EXTERNAL_SERVICE_QUERY_FAILED'
    }
    if(-not $gs){ throw 'EXTERNAL_SERVICE_QUERY_FAILED' }
    if($gs.Status -ne 'Stopped'){ throw 'EXTERNAL_SERVICE_ACTIVE' }
  }
  $processes=@(Get-CimInstance Win32_Process -Filter "Name='wiresock-client.exe'" -ErrorAction Stop)
  if($processes.Count -ne 0){ throw 'EXTERNAL_PROCESS_ACTIVE' }
  Assert-NotCancelled
  $arguments=@('run','-config',('"'+${literal(configPath)}+'"'),'-log-level','info','-network-lock','disabled')
  $child=Start-Process -FilePath ${literal(executable)} -ArgumentList $arguments -RedirectStandardOutput $stdoutPath -RedirectStandardError $stderrPath -WindowStyle Hidden -PassThru -ErrorAction Stop
  $handle=$child.Handle
  $deadline=(Get-Date).AddSeconds(3)
  do {
    if(Test-Path -LiteralPath $cancelPath){
      $child.Refresh()
      if(-not $child.HasExited){ Stop-Process -Id $child.Id -Force -ErrorAction SilentlyContinue }
      throw 'CANCELLED_AFTER_START'
    }
    Start-Sleep -Milliseconds 100
    $child.Refresh()
    if($child.HasExited){ $child.WaitForExit(); throw "DIRECT_EXITED: $($child.ExitCode)" }
  } while((Get-Date) -lt $deadline)
  Complete 0 "DIRECT_RUNNING: pid=$($child.Id)"
} catch { Complete 1 ("DIRECT_REFUSED: "+$_.Exception.Message) }`;
}

type ExecFailure = { exitCode?: number; timedOut?: boolean };

const LOG_DIR_PREFIX = "brisa-wiresock-";
const LOG_MARKER = ".brisa-wiresock-log";
const LOG_RETENTION_MS = 24 * 60 * 60_000;
const LOG_SWEEP_ENTRY_LIMIT = 4_096;
const LOG_SWEEP_MATCH_LIMIT = 32;

function cleanupStaleLogDirs(root: string): void {
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); }
  catch { return; }
  let inspected = 0;
  let attempted = 0;
  for (const entry of entries) {
    if (++inspected > LOG_SWEEP_ENTRY_LIMIT) break;
    if (!entry.isDirectory() || !entry.name.startsWith(LOG_DIR_PREFIX)) continue;
    if (entry.name.includes("/") || entry.name.includes("\\")) continue;
    const dir = path.join(root, entry.name);
    try {
      const stat = fs.lstatSync(dir);
      if (stat.isSymbolicLink() || Date.now() - stat.mtimeMs < LOG_RETENTION_MS) continue;
      // Only eligible directories consume the removal budget. Unmarked names
      // with the prefix cannot starve a later marked stale directory.
      const marker = path.join(dir, LOG_MARKER);
      const markerStat = fs.lstatSync(marker);
      if (markerStat.isSymbolicLink() || !markerStat.isFile()) continue;
      if (++attempted > LOG_SWEEP_MATCH_LIMIT) break;
      cleanupLogDir(dir, path.join(dir, "stdout.log"), path.join(dir, "stderr.log"));
    } catch {}
  }
}

function cleanupLogDir(logDir: string, stdoutPath: string, stderrPath: string): boolean {
  let held = false;
  for (const file of [stdoutPath, stderrPath]) {
    try { fs.rmSync(file, { force: true }); }
    catch { held = true; }
  }
  if (held) return false;
  const marker = path.join(logDir, LOG_MARKER);
  try {
    fs.rmSync(marker, { force: true });
    fs.rmdirSync(logDir);
    return true;
  } catch {
    // The child can still hold the directory after its log names were removed.
    // Put the marker back so a later sweep can finish the cleanup.
    try { fs.writeFileSync(marker, "brisa-wiresock-log\n", { encoding: "utf8", mode: 0o600 }); } catch {}
    return false;
  }
}

function createPrivateLogDir(base: string, root: string): string {
  if (typeof base !== "string" || !path.isAbsolute(base) || typeof root !== "string" || !path.isAbsolute(root))
    throw new Error("The WireSock log root is unavailable.");
  const resolvedBase = path.resolve(base);
  const resolvedRoot = path.resolve(root);
  const relative = path.relative(resolvedBase, resolvedRoot);
  if (!relative || path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`))
    throw new Error("The WireSock log root must stay under the app data directory.");
  const parent = path.dirname(resolvedRoot);
  fs.mkdirSync(resolvedBase, { recursive: true });
  assertPrivateDirectoryChainSync(resolvedBase, resolvedBase);
  if (!fs.existsSync(parent)) {
    fs.mkdirSync(parent, { recursive: true });
    secureNewPrivateDirectorySync(parent);
  } else {
    assertPrivateDirectoryChainSync(resolvedBase, parent);
  }
  if (!fs.existsSync(resolvedRoot)) {
    fs.mkdirSync(resolvedRoot);
    secureNewPrivateDirectorySync(resolvedRoot);
  } else {
    assertPrivateDirectoryChainSync(resolvedBase, resolvedRoot);
  }
  assertPrivateDirectoryChainSync(resolvedBase, resolvedRoot);
  cleanupStaleLogDirs(resolvedRoot);
  const dir = fs.mkdtempSync(path.join(resolvedRoot, LOG_DIR_PREFIX));
  try {
    fs.chmodSync(dir, 0o700);
    fs.writeFileSync(path.join(dir, LOG_MARKER), "brisa-wiresock-log\n", { encoding: "utf8", mode: 0o600, flag: "wx" });
    // Remove inherited grants and keep only this user, SYSTEM and Administrators
    // before the elevated wrapper can create stdout or stderr there.
    secureNewPrivateDirectorySync(dir);
    assertPrivateDirectoryChainSync(resolvedBase, dir);
    assertPrivateDataTreeSync(dir);
    return dir;
  } catch (error) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    throw error;
  }
}


function runPowerShell(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile("powershell.exe", args, { windowsHide: true, timeout: 120_000 }, error => {
      if (!error) return resolve();
      // Only the exit status and timeout flag; the wrapper's stderr is vendor prose and
      // may carry paths, so it is never carried past this point.
      const failure: ExecFailure = {};
      const code = (error as { code?: unknown }).code;
      if (typeof code === "number") failure.exitCode = code;
      if ((error as { killed?: boolean }).killed === true) failure.timedOut = true;
      reject(failure);
    });
  });
}

export async function startNativeWireSock(configPath: string, rawConfig: string, allowedAppPaths: string[], signal?: AbortSignal, options?: { logBase: string; logRoot: string; onStage?: (stage: string) => void; onEvent?: (code: string, data?: Record<string, number | boolean>) => void; onLease?: (lease: WireSockCandidateLease) => void }) {
  if (process.platform !== "win32" || process.arch !== "x64") throw new Error("Windows x64 is required.");
  if (signal?.aborted) throw new Error("WireSock start was cancelled.");
  const validation = validateWireGuardConfig(rawConfig);
  if (!validation.valid) throw new Error("The WireGuard profile is invalid.");
  const before = await inspectWireSockAsync(configPath, undefined, { force: true });
  if (signal?.aborted) throw new Error("WireSock start was cancelled.");
  if (!before.reliable) throw new WireSockStartError("START_STATE_UNRELIABLE");
  if (before.active && !before.owned) throw new WireSockStartError("START_EXTERNAL_ACTIVE");
  if (before.active && before.owned) {
    // Preserve production's settling guarantee for an already-running owned client.
    await delay(2_000, undefined, { signal });
    return { configPath };
  }
  if (signal?.aborted) throw new Error("WireSock start was cancelled.");
  // Um único preparo do SDK devolve o par inteiro; descobrir de novo aqui só repetia o
  // registry/CIM e podia escolher um par diferente do que acabou de ser validado.
  options?.onStage?.("installing-wiresock");
  const candidate = await ensureWireSockCandidate(() => {}, { signal, onEvent: options?.onEvent });
  if (signal?.aborted) throw new Error("WireSock start was cancelled.");
  // A linha de base é aprendida agora, junto da seleção e antes do lançamento: aprender depois
  // carimbaria como confiável um par que já pudesse ter sido trocado durante o start.
  const lease = await learnCandidateLease(candidate, signal);
  if (signal?.aborted) throw new Error("WireSock start was cancelled.");
  if (!lease) throw new WireSockStartError("START_NOT_APPROVED");
  options?.onLease?.(lease);
  if (signal?.aborted) throw new Error("WireSock start was cancelled.");
  // Lease learning just confirmed the hashed pair's identity, versions and trust.
  // Do not repeat SDK discovery between that confirmation and elevated use.
  options?.onStage?.("starting-tunnel");

  const target = path.resolve(configPath);
  if (typeof options?.logBase !== "string" || !path.isAbsolute(options.logBase) || typeof options?.logRoot !== "string" || !path.isAbsolute(options.logRoot))
    throw new Error("The WireSock log root is unavailable.");
  const logBase = path.resolve(options.logBase);
  const logRoot = path.resolve(options.logRoot);
  const relativeLogBase = path.relative(logBase, logRoot);
  if (!relativeLogBase || path.isAbsolute(relativeLogBase) || relativeLogBase === ".." || relativeLogBase.startsWith(`..${path.sep}`))
    throw new Error("The WireSock log root must stay under the app data directory.");
  const nativeRoot = path.dirname(target);
  const relativeLogRoot = path.relative(nativeRoot, logRoot);
  // The running child holds redirected handles across restarts, so the logs stay
  // outside native data. Refuse a caller that points the root back inside it.
  if (relativeLogRoot === "" || (!relativeLogRoot.startsWith("..") && !path.isAbsolute(relativeLogRoot)))
    throw new Error("The WireSock log root must stay outside native data.");
  const nonce = `${process.pid}.${Date.now()}`;
  const staging = `${target}.${nonce}.tmp`;
  const scriptPath = `${target}.${nonce}.ps1`;
  const resultPath = `${target}.${nonce}.result`;
  const cancelPath = `${target}.${nonce}.cancel`;
  // The running child owns its redirected stdout/stderr handles for its whole lifetime.
  // Keep those logs outside native-data so a snapshot or restart can still migrate it.
  const logDir = createPrivateLogDir(logBase, logRoot);
  const stdoutPath = path.join(logDir, "stdout.log");
  const stderrPath = path.join(logDir, "stderr.log");
  let cancellationMarked = false;
  let execFailure: ExecFailure | null = null;
  let childRunning = false;
  const settleController = new AbortController();
  let settled: Promise<void> | undefined;
  const markCancelled = () => {
    cancellationMarked = true;
    try { fs.writeFileSync(cancelPath, "cancelled", { encoding: "utf8", mode: 0o600, flag: "wx" }); } catch {}
  };
  fs.mkdirSync(path.dirname(target), { recursive: true });
  // Marcadores de cancelamento de tentativas anteriores ficam para sempre. A idade mínima é maior
  // que o prazo do wrapper (100 s) somado ao do runPowerShell (120 s), então um worker elevado
  // atrasado ainda encontra o próprio marcador.
  const staleMarker = new RegExp(`^${path.basename(target).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.\\d+\\.\\d+\\.cancel$`);
  try {
    for (const entry of fs.readdirSync(path.dirname(target), { withFileTypes: true })) {
      if (!entry.isFile() || !staleMarker.test(entry.name)) continue;
      const file = path.join(path.dirname(target), entry.name);
      try {
        const stat = fs.lstatSync(file);
        if (stat.isSymbolicLink()) continue;
        if (Date.now() - stat.mtimeMs > 10 * 60_000) fs.rmSync(file, { force: true });
      } catch { /* um marcador que já sumiu não é problema */ }
    }
  } catch { /* diretório ilegível: a tentativa atual não depende da limpeza */ }
  signal?.addEventListener("abort", markCancelled, { once: true });
  try {
    fs.writeFileSync(staging, sanitizeWireGuardConfig(rawConfig, formatAllowedApps(allowedAppPaths)), { encoding: "utf8", mode: 0o600, flag: "wx" });
    fs.rmSync(target, { force: true });
    fs.renameSync(staging, target);
    fs.writeFileSync(scriptPath, nativeDirectScript(candidate.executable, target, resultPath, cancelPath, stdoutPath, stderrPath), { encoding: "utf8", mode: 0o600, flag: "wx" });
    // Re-read the destination chain immediately before the elevated wrapper inherits it.
    assertPrivateDirectoryChainSync(logBase, logDir);
    assertPrivateDataTreeSync(logDir);
    if (signal?.aborted) markCancelled();
    try { await runPowerShell(elevatedPowerShellFileArgs(scriptPath, resultPath)); }
    catch (failure) { execFailure = failure as ExecFailure; markCancelled(); }
    let result = "";
    try { result = fs.readFileSync(resultPath, "utf8"); } catch {}
    if (signal?.aborted) throw new Error("WireSock start was cancelled.");
    const verdict = classifyStartResult(result, execFailure);
    if (!verdict.ok) throw new WireSockStartError(verdict.code, verdict.data);
    childRunning = true;
    // Begin the same two-second settling interval as soon as DIRECT_RUNNING is accepted.
    settled = delay(2_000, undefined, { signal: signal ? AbortSignal.any([signal, settleController.signal]) : settleController.signal });
    // Confirmation can still be pending when cancellation rejects the timer.
    settled.catch(() => {});
  } finally {
    signal?.removeEventListener("abort", markCancelled);
    for (const file of [staging, scriptPath, resultPath, `${resultPath}.tmp`, cancelPath]) {
      if (file === cancelPath && cancellationMarked) continue; // A delayed UAC worker must still see cancellation.
      try { fs.rmSync(file, { force: true }); } catch {}
    }
    // A running child still owns its redirected handles. Keep the marker so a later
    // sweep can remove the directory after those handles close.
    if (!childRunning) cleanupLogDir(logDir, stdoutPath, stderrPath);
  }
  try {
    const after = await inspectWireSockAsync(target, undefined, { force: true });
    if (signal?.aborted) throw new Error("WireSock start was cancelled.");
    if (!after.reliable) throw new WireSockStartError("START_NOT_CONFIRMED", { reliable: false });
    if (!after.active || !after.owned) throw new WireSockStartError("START_NOT_CONFIRMED", { active: after.active === true, owned: after.owned === true });
    await settled;
    return { configPath: target, candidate };
  } finally {
    // Do not leave a timer alive after inspection rejects or ownership is unconfirmed.
    settleController.abort();
  }
}
