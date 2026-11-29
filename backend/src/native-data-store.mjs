import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const names = Object.freeze(['state.json', 'proton-session.json', 'native-wiresock.conf', 'imported.conf', 'wireguard.conf']);
const error = 'Brisa private data migration failed safely.';
const notPrivate = 'Brisa data directory is not private.';
const HOST_VERIFIED = 'BRISA_STORAGE_VERIFIED';
const storageFailure = 'The storage helper did not complete.';

// The packaged host owns the compiled transaction. Verify the exact executable
// before handing it a migration request, then map its closed exit codes.
export function createStorageExecutableRunner(executable) {
  if (typeof executable !== 'string' || !path.isAbsolute(executable)) throw new Error(storageFailure);
  try {
    const stat = fs.lstatSync(executable);
    if (stat.isSymbolicLink() || !stat.isFile()) throw new Error(storageFailure);
  } catch {
    throw new Error(storageFailure);
  }
  return request => {
    let failure;
    let output = '';
    try {
      output = execFileSync(executable, [
        '--storage-run',
        request.base,
        request.allowConfig ? '1' : '0',
        request.configHash || '-',
      ], {
        encoding: 'utf8',
        timeout: 30_000,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (cause) {
      failure = cause;
    }
    if (!failure && output.trim() !== 'BRISA_STORAGE_OK') {
      failure = Object.assign(new Error(storageFailure), { storageStatus: 1 });
    }
    if (!failure) return;
    const status = typeof failure.status === 'number' ? failure.status : 1;
    throw Object.assign(new Error(storageFailure), { storageStatus: status });
  };
}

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
export function prepareNativeDataStoreSync(base, { probeLegacyTunnel, storageRunner, fixtureFailAfterPublish = 0, fixtureFailAfterDelete = 0 } = {}) {
  if (process.platform !== 'win32' || !path.isAbsolute(base)) throw new Error(error);
  const hostBase = path.resolve(base);
  fs.mkdirSync(hostBase, { recursive: true });
  assertNoLinkedAncestor(hostBase);
  const legacy = exactLegacyNames(hostBase);
  if (!legacy.length && verifiedByHost(hostBase)) return path.join(hostBase, 'native-data');
  let allowed = legacy.length > 0;
  let allowConfig = false;
  let configHash = null;
  if (legacy.includes('native-wiresock.conf')) {
    if (typeof probeLegacyTunnel !== 'function') throw new Error('WireSock migration inspection is unavailable.');
    const configPath = path.join(hostBase, 'native-wiresock.conf');
    const status = probeLegacyTunnel(configPath);
    if (!status || status.reliable !== true || status.active !== false)
      throw new Error('WireSock migration was deferred because a tunnel may be active.');
    const configStat = fs.lstatSync(configPath);
    if (configStat.isSymbolicLink() || !configStat.isFile()) throw new Error(notPrivate);
    allowConfig = true;
    configHash = createHash('sha256').update(fs.readFileSync(configPath)).digest('hex');
  }
  if (typeof storageRunner !== 'function') throw new Error(error);
  try {
    storageRunner({ base: hostBase, allowed, allowConfig, configHash, failAfter: fixtureFailAfterPublish, failAfterDelete: fixtureFailAfterDelete });
  } catch (cause) {
    if (cause?.storageStatus === 2) throw new Error('Brisa private data migration conflict.', { cause });
    if (cause?.storageStatus === 3) throw new Error(notPrivate, { cause });
    throw new Error(error, { cause });
  }
  return path.join(hostBase, 'native-data');
}
