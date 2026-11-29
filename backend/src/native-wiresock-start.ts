import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { elevatedPowerShellFileArgs } from "./network/wiresock-service.ts";
import { quotePowerShell } from "./network/powershell.ts";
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
const LOG_RETENTION_MS = 24 * 60 * 60_000;

function currentUserSid(): string {
  const output = execFileSync("whoami.exe", ["/user", "/fo", "csv", "/nh"], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 5_000,
    stdio: ["ignore", "pipe", "ignore"],
  });
  const match = output.match(/"(S-\d+(?:-\d+)+)"/);
  if (!match) throw new Error("The current Windows user SID could not be read.");
  return match[1];
}

function cleanupStaleLogDirs(root: string): void {
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); }
  catch { return; }
  let inspected = 0;
  for (const entry of entries) {
    if (++inspected > 256) break;
    if (!entry.isDirectory() || !entry.name.startsWith(LOG_DIR_PREFIX)) continue;
    const dir = path.join(root, entry.name);
    try {
      const stat = fs.lstatSync(dir);
      if (stat.isSymbolicLink() || Date.now() - stat.mtimeMs < LOG_RETENTION_MS) continue;
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
}

function createPrivateLogDir(): string {
  const root = os.tmpdir();
  cleanupStaleLogDirs(root);
  const dir = fs.mkdtempSync(path.join(root, LOG_DIR_PREFIX));
  try {
    fs.chmodSync(dir, 0o700);
    const sid = currentUserSid();
    // The elevated wrapper writes through these paths. Remove inherited grants and keep
    // only this user, SYSTEM and Administrators before any file is created there.
    execFileSync("icacls.exe", [
      dir,
      "/inheritance:r",
      "/grant:r", `*${sid}:(OI)(CI)F`,
      "/grant:r", "*S-1-5-18:(OI)(CI)F",
      "/grant:r", "*S-1-5-32-544:(OI)(CI)F",
    ], { windowsHide: true, timeout: 10_000, stdio: "ignore" });
    const verified = fs.lstatSync(dir);
    if (verified.isSymbolicLink() || !verified.isDirectory()) throw new Error("The WireSock log directory is not a regular directory.");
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

export async function startNativeWireSock(configPath: string, rawConfig: string, allowedAppPaths: string[], signal?: AbortSignal, options?: { onStage?: (stage: string) => void; onEvent?: (code: string, data?: Record<string, number | boolean>) => void; onLease?: (lease: WireSockCandidateLease) => void }) {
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
  const nonce = `${process.pid}.${Date.now()}`;
  const staging = `${target}.${nonce}.tmp`;
  const scriptPath = `${target}.${nonce}.ps1`;
  const resultPath = `${target}.${nonce}.result`;
  const cancelPath = `${target}.${nonce}.cancel`;
  // The running child owns its redirected stdout/stderr handles for its whole lifetime.
  // Keep those logs outside native-data so a snapshot or restart can still migrate it.
  const logDir = createPrivateLogDir();
  const stdoutPath = path.join(logDir, "stdout.log");
  const stderrPath = path.join(logDir, "stderr.log");
  let cancellationMarked = false;
  let execFailure: ExecFailure | null = null;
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
    if (signal?.aborted) markCancelled();
    try { await runPowerShell(elevatedPowerShellFileArgs(scriptPath, resultPath)); }
    catch (failure) { execFailure = failure as ExecFailure; markCancelled(); }
    let result = "";
    try { result = fs.readFileSync(resultPath, "utf8"); } catch {}
    if (signal?.aborted) throw new Error("WireSock start was cancelled.");
    const verdict = classifyStartResult(result, execFailure);
    if (!verdict.ok) throw new WireSockStartError(verdict.code, verdict.data);
    // Begin the same two-second settling interval as soon as DIRECT_RUNNING is accepted.
    settled = delay(2_000, undefined, { signal: signal ? AbortSignal.any([signal, settleController.signal]) : settleController.signal });
    // Confirmation can still be pending when cancellation rejects the timer.
    settled.catch(() => {});
  } finally {
    signal?.removeEventListener("abort", markCancelled);
    for (const file of [staging, scriptPath, resultPath, `${resultPath}.tmp`, cancelPath, stdoutPath, stderrPath]) {
      if (file === cancelPath && cancellationMarked) continue; // A delayed UAC worker must still see cancellation.
      try { fs.rmSync(file, { force: true }); } catch {}
    }
    try { fs.rmdirSync(logDir); } catch { /* The child still owns its redirected logs; startup sweeps them later. */ }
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
