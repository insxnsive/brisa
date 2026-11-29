import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { helperSource } from './native-storage-transaction.mjs';
import { powerShellCommandArgs } from './network/powershell.ts';
import { secureNewPrivateDirectorySync } from './private-data.mjs';

const names = Object.freeze(['state.json', 'proton-session.json', 'native-wiresock.conf', 'imported.conf', 'wireguard.conf']);
const error = 'Brisa private data migration failed safely.';
const notPrivate = 'Brisa data directory is not private.';
const HOST_VERIFIED = 'BRISA_STORAGE_VERIFIED';
const ASCII_PATH = /^[\x20-\x7E]+$/;

// Windows PowerShell 5.1 Add-Type writes compiler intermediates through TEMP/TMP.
// A non-ASCII path is mangled before the compiler runs. Resolve the same folder's
// ASCII 8.3 alias first; only when that is unavailable create a private compiler
// folder under the ASCII system temp. The storage base itself is never changed.
function shortAsciiPath(value) {
  try {
    const output = execFileSync(process.env.ComSpec || 'cmd.exe', ['/d', '/c', 'for %I in ("%TEMP%") do @echo %~sI'], {
      env: { ...process.env, TEMP: value, TMP: value },
      encoding: 'utf8',
      timeout: 5_000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const candidate = output.split(/\r?\n/).filter(Boolean).pop() || '';
    return ASCII_PATH.test(candidate) && fs.existsSync(candidate) ? candidate : undefined;
  } catch {
    return undefined;
  }
}

function compilerTemp() {
  const values = [process.env.TEMP, process.env.TMP].filter(value => typeof value === 'string' && value.length > 0);
  if (values.length > 0 && values.every(value => ASCII_PATH.test(value))) return { path: values[0], cleanup: false };
  const current = values.find(value => !ASCII_PATH.test(value)) || values[0] || os.tmpdir();
  if (ASCII_PATH.test(current)) return { path: current, cleanup: false };
  const short = shortAsciiPath(current);
  if (short) return { path: short, cleanup: false };
  const root = path.join(process.env.SystemRoot || 'C:\\Windows', 'Temp');
  if (ASCII_PATH.test(root)) {
    let dir;
    try {
      dir = fs.mkdtempSync(path.join(root, 'brisa-compiler-'));
      secureNewPrivateDirectorySync(dir);
      return { path: dir, cleanup: true };
    } catch {
      if (dir) {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
      }
    }
  }
  return { path: current, cleanup: false };
}
// The storage helper's own refusals of a foreign owner, a missing DACL or a reparse point. The
// helper checks the base while holding every ancestor open (LockAncestors), which is what the
// separate ACL read used to check first, so these keep the same startup error.
const NOT_PRIVATE_DETAILS = Object.freeze([
  'Foreign storage owner.',
  'Unprotected storage object.',
  'Storage object is not a regular file or directory.',
]);
const script = `
$ErrorActionPreference = 'Stop'
$request = [Console]::In.ReadToEnd() | ConvertFrom-Json
# Resolve references from the running Windows PowerShell framework. Relative
# defaults can bind to Brisa's bundled .NET System.dll in the app working folder.
Add-Type -TypeDefinition ([string]$request.source) -ReferencedAssemblies @([object].Assembly.Location, [System.Collections.Generic.Stack[int]].Assembly.Location)
[BrisaStorageTransaction]::Run([string]$request.base, [bool]$request.allowed, [int]$request.failAfter, [int]$request.failAfterDelete)
`;

// No symlink or junction at or above the store. A Node check, before anything reads the folder or
// asks about a legacy tunnel; the helper repeats it with handles held.
function assertNoLinkedAncestor(hostBase) {
  try {
    for (let ancestor = hostBase; ancestor !== path.dirname(ancestor); ancestor = path.dirname(ancestor))
      if (fs.lstatSync(ancestor).isSymbolicLink()) throw new Error(notPrivate);
  } catch { throw new Error(notPrivate); }
}

// Brisa.exe ran this same helper in-process for exactly this base, without migration, just before
// starting node (BackendClient.VerifyStorage). The value comes from the parent, like BRISA_DATA_DIR.
// Anything else (tests, the startup smoke, another base, a legacy file) runs the helper here.
function verifiedByHost(hostBase) {
  const value = process.env[HOST_VERIFIED];
  if (typeof value !== 'string' || !path.isAbsolute(value) || path.resolve(value).toLowerCase() !== hostBase.toLowerCase()) return false;
  try {
    const stat = fs.lstatSync(path.join(hostBase, 'native-data'));
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch { return false; }
}

function exactLegacyNames(base) {
  const entries = fs.readdirSync(base);
  return names.filter(name => entries.includes(name));
}

// The helper holds non-deletable handles for the ancestor chain, private
// directory, and exact legacy files for the entire copy and removal sequence.
export function prepareNativeDataStoreSync(base, { probeLegacyTunnel, fixtureFailAfterPublish = 0, fixtureFailAfterDelete = 0 } = {}) {
  if (process.platform !== 'win32' || !path.isAbsolute(base)) throw new Error(error);
  const hostBase = path.resolve(base);
  fs.mkdirSync(hostBase, { recursive: true });
  assertNoLinkedAncestor(hostBase);
  const legacy = exactLegacyNames(hostBase);
  if (!legacy.length && verifiedByHost(hostBase)) return path.join(hostBase, 'native-data');
  let allowed = false;
  if (legacy.length) {
    if (typeof probeLegacyTunnel !== 'function') throw new Error('WireSock migration inspection is unavailable.');
    const status = probeLegacyTunnel(path.join(hostBase, 'native-wiresock.conf'));
    if (!status || status.reliable !== true || status.active !== false)
      throw new Error('WireSock migration was deferred because a tunnel may be active.');
    allowed = true;
  }
  try {
    const temp = compilerTemp();
    try {
      execFileSync('powershell.exe', powerShellCommandArgs(script), {
        input: JSON.stringify({ base: hostBase, allowed, failAfter: fixtureFailAfterPublish, failAfterDelete: fixtureFailAfterDelete, source: helperSource }), encoding: 'utf8', timeout: 30000,
        windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'PSMODULEPATH')), TEMP: temp.path, TMP: temp.path },
      });
    } finally {
      if (temp.cleanup) {
        try { fs.rmSync(temp.path, { recursive: true, force: true }); } catch {}
      }
    }
  } catch (cause) {
    const detail = String(cause?.stderr || '');
    if (detail.includes('migration conflict')) throw new Error('Brisa private data migration conflict.', { cause });
    if (NOT_PRIVATE_DETAILS.some(text => detail.includes(text))) throw new Error(notPrivate, { cause });
    throw new Error(error, { cause });
  }
  return path.join(hostBase, 'native-data');
}
