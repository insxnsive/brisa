import assert from 'node:assert/strict';
import childProcess, { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { prepareNativeDataStoreSync as prepareStore } from '../src/native-data-store.mjs';
import { helperSource } from '../src/native-storage-transaction.mjs';
import { assertPrivateDataTreeSync } from '../src/private-data.mjs';
import { runPowerShellStorage } from './storage-runner.mjs';

const windows = { skip: process.platform !== 'win32' };
const scratch = process.env.TMPDIR || os.tmpdir();
const managed = ['state.json', 'proton-session.json', 'native-wiresock.conf', 'imported.conf', 'wireguard.conf'];
const prepareNativeDataStoreSync = (base, options = {}) => prepareStore(base, { storageRunner: runPowerShellStorage, ...options });
function fixture(run) {
  const root = fs.mkdtempSync(path.join(scratch, 'brisa-store-'));
  const base = path.join(root, 'Brisa');
  fs.mkdirSync(base);
  try { return run(base, root); } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

// Counts PowerShell processes started through execFileSync, by every module, and can make the
// storage helper's process fail with a chosen stderr. syncBuiltinESMExports pushes the wrapper into
// every named import of node:child_process, so the module under test sees it without a seam.
function powerShellSpy(helperStderr) {
  const original = childProcess.execFileSync;
  const calls = [];
  childProcess.execFileSync = function (file, args, options) {
    if (/powershell/i.test(String(file))) {
      const helper = String(options?.input ?? '').includes('BrisaStorageTransaction');
      calls.push(helper ? 'helper' : 'other');
      if (helper && helperStderr) {
        throw Object.assign(new Error('fixture helper failure'), { stderr: `Exception calling "Run" with "4" argument(s): "${helperStderr}"` });
      }
    }
    return original.apply(this, arguments);
  };
  syncBuiltinESMExports();
  return { calls, restore() { childProcess.execFileSync = original; syncBuiltinESMExports(); } };
}

for (const name of ['Joao', 'Jo\u00e3o']) test(`private store preserves paths under ${name}`, windows, () => fixture((_, root) => {
  const base = path.join(root, name, 'Brisa');
  const dir = prepareNativeDataStoreSync(base);
  assert.equal(dir, path.join(base, 'native-data'));
  assert.doesNotThrow(() => assertPrivateDataTreeSync(dir));
  const original = Buffer.from([0, 255, 17, 10]);
  fs.writeFileSync(path.join(base, 'state.json'), original);
  assert.equal(prepareNativeDataStoreSync(base, { probeLegacyTunnel: () => ({ reliable: true, active: false }) }), dir);
  assert.deepEqual(fs.readFileSync(path.join(dir, 'state.json')), original);
  assert.equal(fs.existsSync(path.join(base, 'state.json')), false);
}));

test('the configured storage runner does not depend on TEMP or TMP', windows, () => {
  const root = fs.mkdtempSync(path.join(scratch, 'brisa-storage-env-'));
  const asciiTemp = fs.mkdtempSync(path.join(scratch, 'brisa-ascii-temp-'));
  const unicodeTemp = path.join(root, 'temp-a\u00e7\u00e3o-\u6e2c\u8a66');
  const base = path.join(root, 'Brisa');
  const mixedBase = path.join(root, 'Mixed');
  const missingBase = path.join(root, 'Missing');
  for (const folder of [unicodeTemp, base, mixedBase, missingBase]) fs.mkdirSync(folder, { recursive: true });
  const previous = { TEMP: process.env.TEMP, TMP: process.env.TMP };
  const calls = [];
  const runner = request => calls.push(request);
  try {
    process.env.TEMP = asciiTemp;
    process.env.TMP = unicodeTemp;
    assert.equal(prepareStore(base, { storageRunner: runner }), path.join(base, 'native-data'));
    assert.equal(prepareStore(mixedBase, { storageRunner: runner }), path.join(mixedBase, 'native-data'));
    assert.equal(process.env.TEMP, asciiTemp, 'ASCII TEMP stays as configured');
    assert.equal(process.env.TMP, unicodeTemp, 'Unicode TMP stays as configured');

    delete process.env.TEMP;
    delete process.env.TMP;
    assert.equal(prepareStore(missingBase, { storageRunner: runner }), path.join(missingBase, 'native-data'));
    assert.equal(Object.hasOwn(process.env, 'TEMP'), false, 'missing TEMP stays missing');
    assert.equal(Object.hasOwn(process.env, 'TMP'), false, 'missing TMP stays missing');

    assert.equal(calls.length, 3);
    assert.equal(calls[0].base, path.resolve(base));
    assert.equal(calls[1].base, path.resolve(mixedBase));
    assert.equal(calls[2].base, path.resolve(missingBase));
  } finally {
    if (previous.TEMP === undefined) delete process.env.TEMP; else process.env.TEMP = previous.TEMP;
    if (previous.TMP === undefined) delete process.env.TMP; else process.env.TMP = previous.TMP;
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(asciiTemp, { recursive: true, force: true });
  }
});

test('fresh broad base creates a private NTFS child without traversing installer payload', windows, () => fixture((base, root) => {
  execFileSync('icacls.exe', [base, '/grant', '*S-1-5-32-545:(OI)(CI)M'], { encoding: 'utf8', windowsHide: true });
  assert.throws(() => assertPrivateDataTreeSync(base), /not private/i);
  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'marker'), 'untouched');
  const current = path.join(base, 'current');
  fs.mkdirSync(current);
  fs.symlinkSync(outside, path.join(current, 'linked'), 'junction');
  const probe = () => { throw new Error('fresh stores must not probe'); };
  const dir = prepareNativeDataStoreSync(base, { probeLegacyTunnel: probe });
  assert.equal(dir, path.join(base, 'native-data'));
  assert.doesNotThrow(() => assertPrivateDataTreeSync(dir));
  assert.equal(fs.readFileSync(path.join(outside, 'marker'), 'utf8'), 'untouched');
  assert.equal(fs.lstatSync(path.join(current, 'linked')).isSymbolicLink(), true);
}));

test('migrates only exact legacy managed files as opaque bytes and is idempotent', windows, () => fixture(base => {
  const payloads = new Map(managed.map((name, i) => [name, Buffer.from([0, 255, i, 10])]));
  for (const [name, bytes] of payloads) fs.writeFileSync(path.join(base, name), bytes);
  fs.writeFileSync(path.join(base, 'settings.json'), 'native setting');
  fs.writeFileSync(path.join(base, 'stray.conf'), 'leave here');
  let probes = 0;
  const probeLegacyTunnel = oldConfig => { probes++; assert.equal(oldConfig, path.join(base, 'native-wiresock.conf')); return { reliable: true, active: false }; };
  const dir = prepareNativeDataStoreSync(base, { probeLegacyTunnel });
  for (const [name, bytes] of payloads) {
    assert.deepEqual(fs.readFileSync(path.join(dir, name)), bytes);
    assert.equal(fs.existsSync(path.join(base, name)), false);
  }
  assert.equal(fs.readFileSync(path.join(base, 'settings.json'), 'utf8'), 'native setting');
  assert.equal(fs.readFileSync(path.join(base, 'stray.conf'), 'utf8'), 'leave here');
  assert.doesNotThrow(() => assertPrivateDataTreeSync(dir));
  assert.equal(prepareNativeDataStoreSync(base, { probeLegacyTunnel: () => { throw new Error('unexpected'); } }), dir);
  assert.equal(probes, 1);
}));

test('conflicting destination preserves every legacy file', windows, () => fixture(base => {
  fs.writeFileSync(path.join(base, 'state.json'), 'old state');
  fs.writeFileSync(path.join(base, 'proton-session.json'), 'old session');
  const dir = prepareNativeDataStoreSync(base, { probeLegacyTunnel: () => ({ reliable: true, active: false }) });
  fs.writeFileSync(path.join(base, 'state.json'), 'different state');
  fs.writeFileSync(path.join(base, 'proton-session.json'), 'new session');
  assert.throws(() => prepareNativeDataStoreSync(base, { probeLegacyTunnel: () => ({ reliable: true, active: false }) }), /conflict/i);
  assert.equal(fs.readFileSync(path.join(base, 'state.json'), 'utf8'), 'different state');
  assert.equal(fs.readFileSync(path.join(base, 'proton-session.json'), 'utf8'), 'new session');
  assert.equal(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'), 'old state');
}));

test('read-only matching destination retains its legacy original until it can be flushed', windows, () => fixture(base => {
  const original = Buffer.from([0, 255, 17, 10]);
  fs.writeFileSync(path.join(base, 'state.json'), original);
  const probeLegacyTunnel = () => ({ reliable: true, active: false });
  const dir = prepareNativeDataStoreSync(base, { probeLegacyTunnel });
  const destination = path.join(dir, 'state.json');
  fs.writeFileSync(path.join(base, 'state.json'), original);
  fs.chmodSync(destination, 0o444);
  try {
    assert.throws(() => prepareNativeDataStoreSync(base, { probeLegacyTunnel }), /migration failed safely/i);
    assert.deepEqual(fs.readFileSync(path.join(base, 'state.json')), original);
    assert.deepEqual(fs.readFileSync(destination), original);
  } finally {
    fs.chmodSync(destination, 0o666);
  }
  prepareNativeDataStoreSync(base, { probeLegacyTunnel });
  assert.equal(fs.existsSync(path.join(base, 'state.json')), false);
  assert.deepEqual(fs.readFileSync(destination), original);
}));

test('unsafe existing private directory is refused without hardening and retry succeeds after fixture cleanup', windows, () => fixture(base => {
  const dir = path.join(base, 'native-data');
  fs.mkdirSync(dir);
  execFileSync('icacls.exe', [dir, '/grant', '*S-1-5-32-545:(OI)(CI)M'], { encoding: 'utf8', windowsHide: true });
  fs.writeFileSync(path.join(base, 'state.json'), 'synthetic');
  const probeLegacyTunnel = () => ({ reliable: true, active: false });
  assert.throws(() => prepareNativeDataStoreSync(base, { probeLegacyTunnel }), /migration failed safely/i);
  assert.equal(fs.readFileSync(path.join(base, 'state.json'), 'utf8'), 'synthetic');
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.throws(() => assertPrivateDataTreeSync(dir), /not private/i);
  fs.rmdirSync(dir);
  const recovered = prepareNativeDataStoreSync(base, { probeLegacyTunnel });
  assert.equal(fs.readFileSync(path.join(recovered, 'state.json'), 'utf8'), 'synthetic');
}));

test('failed second publish rolls back new destinations and keeps both legacy originals', windows, () => fixture(base => {
  fs.writeFileSync(path.join(base, 'state.json'), 'old state');
  fs.writeFileSync(path.join(base, 'proton-session.json'), 'old session');
  assert.throws(() => prepareNativeDataStoreSync(base, {
    probeLegacyTunnel: () => ({ reliable: true, active: false }),
    fixtureFailAfterPublish: 2,
  }), /migration failed safely/i);
  assert.equal(fs.readFileSync(path.join(base, 'state.json'), 'utf8'), 'old state');
  assert.equal(fs.readFileSync(path.join(base, 'proton-session.json'), 'utf8'), 'old session');
  assert.deepEqual(fs.readdirSync(path.join(base, 'native-data')), []);
  const recovered = prepareNativeDataStoreSync(base, { probeLegacyTunnel: () => ({ reliable: true, active: false }) });
  assert.equal(fs.readFileSync(path.join(recovered, 'state.json'), 'utf8'), 'old state');
  assert.equal(fs.existsSync(path.join(base, 'state.json')), false);
}));

test('failure after first source disposition keeps all destinations and resumes', windows, () => fixture(base => {
  const payloads = new Map([['state.json', Buffer.from([1, 0, 255])], ['proton-session.json', Buffer.from([2, 0, 254])]]);
  for (const [name, bytes] of payloads) fs.writeFileSync(path.join(base, name), bytes);
  const probeLegacyTunnel = () => ({ reliable: true, active: false });
  assert.throws(() => prepareNativeDataStoreSync(base, {
    probeLegacyTunnel,
    fixtureFailAfterDelete: 1,
  }), /migration failed safely/i);
  const dir = path.join(base, 'native-data');
  for (const [name, bytes] of payloads) assert.deepEqual(fs.readFileSync(path.join(dir, name)), bytes);
  assert.equal(fs.existsSync(path.join(base, 'state.json')), false);
  assert.deepEqual(fs.readFileSync(path.join(base, 'proton-session.json')), payloads.get('proton-session.json'));
  prepareNativeDataStoreSync(base, { probeLegacyTunnel });
  for (const [name, bytes] of payloads) {
    assert.deepEqual(fs.readFileSync(path.join(dir, name)), bytes);
    assert.equal(fs.existsSync(path.join(base, name)), false);
  }
}));

test('held directory and legacy file handles exclude replacement and writes', windows, async () => {
  const root = fs.mkdtempSync(path.join(scratch, 'brisa-locks-'));
  const base = path.join(root, 'Brisa');
  fs.mkdirSync(base);
  fs.mkdirSync(path.join(base, 'native-data'));
  const source = path.join(base, 'state.json');
  fs.writeFileSync(source, 'synthetic');
  const marker = path.join(root, 'locked.marker');
  const code = 'Add-Type -TypeDefinition $env:BRISA_STORAGE_SOURCE; [BrisaStorageTransaction]::HoldLocksForTest($env:BRISA_FIXTURE_BASE, $env:BRISA_FIXTURE_MARKER)';
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', code], {
    env: { ...process.env, BRISA_STORAGE_SOURCE: helperSource, BRISA_FIXTURE_BASE: base, BRISA_FIXTURE_MARKER: marker },
    windowsHide: true,
  });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const exit = new Promise(resolve => child.once('exit', resolve));
  try {
    const deadline = Date.now() + 5000;
    while (!fs.existsSync(marker) && Date.now() < deadline && child.exitCode === null)
      await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(fs.existsSync(marker), true, stderr);
    assert.throws(() => fs.renameSync(source, path.join(base, 'moved.json')), /EPERM|EACCES|EBUSY/i);
    assert.throws(() => fs.writeFileSync(source, 'changed'), /EPERM|EACCES|EBUSY/i);
    assert.throws(() => fs.renameSync(path.join(base, 'native-data'), path.join(base, 'replaced')), /EPERM|EACCES|EBUSY/i);
    assert.throws(() => fs.renameSync(base, path.join(root, 'moved-base')), /EPERM|EACCES|EBUSY/i);
  } finally {
    if (fs.existsSync(marker)) fs.rmSync(marker);
    const code = await exit;
    assert.equal(code, 0, stderr);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('legacy files without the tunnel config do not require a WireSock probe', windows, () => fixture(base => {
  fs.writeFileSync(path.join(base, 'state.json'), 'legacy state');
  const dir = prepareNativeDataStoreSync(base, {
    probeLegacyTunnel: () => { throw new Error('the tunnel config is absent; no probe is allowed'); },
    storageRunner: runPowerShellStorage,
  });
  assert.equal(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'), 'legacy state');
  assert.equal(fs.existsSync(path.join(base, 'state.json')), false);
}));

test('a config appearing after a state-only scan is refused', windows, () => fixture(base => {
  fs.writeFileSync(path.join(base, 'state.json'), 'legacy state');
  const runner = request => {
    assert.equal(request.allowConfig, false);
    fs.writeFileSync(path.join(base, 'native-wiresock.conf'), 'late config');
    return runPowerShellStorage(request);
  };
  assert.throws(() => prepareStore(base, { storageRunner: runner }), /migration failed safely/i);
  assert.equal(fs.readFileSync(path.join(base, 'state.json'), 'utf8'), 'legacy state');
  assert.equal(fs.readFileSync(path.join(base, 'native-wiresock.conf'), 'utf8'), 'late config');
}));

test('a config changed after inspection is refused', windows, () => fixture(base => {
  const config = path.join(base, 'native-wiresock.conf');
  fs.writeFileSync(config, 'inspected config');
  fs.writeFileSync(path.join(base, 'state.json'), 'legacy state');
  const runner = request => {
    assert.equal(request.allowConfig, true);
    fs.writeFileSync(config, 'changed config');
    return runPowerShellStorage(request);
  };
  assert.throws(() => prepareStore(base, {
    storageRunner: runner,
    probeLegacyTunnel: () => ({ reliable: true, active: false }),
  }), /migration failed safely/i);
  assert.equal(fs.readFileSync(config, 'utf8'), 'changed config');
  assert.equal(fs.readFileSync(path.join(base, 'state.json'), 'utf8'), 'legacy state');
}));

test('active and unknown WireSock state refuse migration without changing legacy bytes', windows, () => {
  for (const status of [{ reliable: true, active: true }, { reliable: false, active: false }]) fixture(base => {
    const original = Buffer.from([7, 0, 255]);
    fs.writeFileSync(path.join(base, 'native-wiresock.conf'), original);
    assert.throws(() => prepareNativeDataStoreSync(base, { probeLegacyTunnel: () => status }), /WireSock/i);
    assert.deepEqual(fs.readFileSync(path.join(base, 'native-wiresock.conf')), original);
    assert.equal(fs.existsSync(path.join(base, 'native-data', 'native-wiresock.conf')), false);
  });
});

test('a fresh store starts one PowerShell process, the storage helper', windows, () => fixture(base => {
  const spy = powerShellSpy();
  try { prepareNativeDataStoreSync(base); } finally { spy.restore(); }
  assert.deepEqual(spy.calls, ['helper']);
}));

test('helper refusals of owner, DACL and reparse keep the not-private startup error', windows, () => {
  for (const detail of ['Foreign storage owner.', 'Unprotected storage object.', 'Storage object is not a regular file or directory.']) fixture(base => {
    const spy = powerShellSpy(detail);
    try { assert.throws(() => prepareNativeDataStoreSync(base), { message: 'Brisa data directory is not private.' }, detail); }
    finally { spy.restore(); }
  });
  for (const [detail, message] of [
    ['Broad private-data grant.', 'Brisa private data migration failed safely.'],
    ['Brisa private data migration conflict.', 'Brisa private data migration conflict.'],
    ['Unable to lock storage object: 32', 'Brisa private data migration failed safely.'],
  ]) fixture(base => {
    const spy = powerShellSpy(detail);
    try { assert.throws(() => prepareNativeDataStoreSync(base), { message }, detail); }
    finally { spy.restore(); }
  });
});

test('a junction at or above the store is refused as not private before PowerShell runs', windows, () => fixture((base, root) => {
  const target = path.join(root, 'target');
  fs.mkdirSync(target);
  const linked = path.join(root, 'linked');
  fs.symlinkSync(target, linked, 'junction');
  for (const candidate of [linked, path.join(linked, 'Brisa')]) {
    const spy = powerShellSpy();
    try { assert.throws(() => prepareNativeDataStoreSync(candidate), { message: 'Brisa data directory is not private.' }, candidate); }
    finally { spy.restore(); }
    assert.deepEqual(spy.calls, []);
  }
}));

test('a junction in place of native-data is refused as not private by the helper', windows, () => fixture((base, root) => {
  fs.symlinkSync(root, path.join(base, 'native-data'), 'junction');
  assert.throws(() => prepareNativeDataStoreSync(base), { message: 'Brisa data directory is not private.' });
}));

function withHostVerified(value, run) {
  const previous = process.env.BRISA_STORAGE_VERIFIED;
  if (value === undefined) delete process.env.BRISA_STORAGE_VERIFIED; else process.env.BRISA_STORAGE_VERIFIED = value;
  try { return run(); }
  finally { if (previous === undefined) delete process.env.BRISA_STORAGE_VERIFIED; else process.env.BRISA_STORAGE_VERIFIED = previous; }
}

test('a store the host verified for this exact base starts no PowerShell', windows, () => fixture(base => {
  const dir = prepareNativeDataStoreSync(base);
  const spy = powerShellSpy();
  try { assert.equal(withHostVerified(base, () => prepareNativeDataStoreSync(base)), dir); }
  finally { spy.restore(); }
  assert.deepEqual(spy.calls, []);
}));

test('host verification for another base, without native-data, or with a legacy file still runs the helper', windows, () => fixture((base, root) => {
  prepareNativeDataStoreSync(base);
  const probeLegacyTunnel = () => ({ reliable: true, active: false });
  const cases = [
    ['another base', path.join(root, 'Other'), () => {}],
    ['a relative value', 'Brisa', () => {}],
    ['no native-data', base, () => fs.rmSync(path.join(base, 'native-data'), { recursive: true })],
    ['a legacy file', base, () => fs.writeFileSync(path.join(base, 'state.json'), 'legacy')],
  ];
  for (const [label, value, arrange] of cases) {
    arrange();
    const spy = powerShellSpy();
    try { withHostVerified(value, () => prepareNativeDataStoreSync(base, { probeLegacyTunnel })); }
    finally { spy.restore(); }
    assert.deepEqual(spy.calls, ['helper'], label);
  }
  assert.equal(fs.readFileSync(path.join(base, 'native-data', 'state.json'), 'utf8'), 'legacy');
}));

test('host verification never skips the helper when native-data is a junction', windows, () => fixture((base, root) => {
  fs.symlinkSync(root, path.join(base, 'native-data'), 'junction');
  const spy = powerShellSpy();
  try { assert.throws(() => withHostVerified(base, () => prepareNativeDataStoreSync(base)), { message: 'Brisa data directory is not private.' }); }
  finally { spy.restore(); }
  assert.deepEqual(spy.calls, ['helper']);
}));

test('the host compiles the same storage helper source and names the same variable', () => {
  const repo = path.resolve(import.meta.dirname, '..', '..');
  const host = fs.readFileSync(path.join(repo, 'src/Brisa/Services/BrisaStorageTransaction.cs'), 'utf8');
  assert.equal(host.trimEnd(), ('#nullable disable' + helperSource).trimEnd());
  const client = fs.readFileSync(path.join(repo, 'src/Brisa/Services/BackendClient.cs'), 'utf8');
  assert.match(client, /StorageVerifiedVariable = "BRISA_STORAGE_VERIFIED"/);
  assert.match(client, /BrisaStorageTransaction\.Run\(full, false, 0, 0\)/);
  assert.match(client, /start\.Environment\[StorageVerifiedVariable\] = VerifyStorage\(dataDirectory\);/);
});

test('rejects legacy reparse points and private-store reparse boundary', windows, () => fixture((base, root) => {
  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'marker'), 'outside');
  fs.symlinkSync(outside, path.join(base, 'native-wiresock.conf'), 'junction');
  assert.throws(() => prepareNativeDataStoreSync(base, { probeLegacyTunnel: () => ({ reliable: true, active: false }) }), /private|reparse/i);
  fs.unlinkSync(path.join(base, 'native-wiresock.conf'));
  if (fs.existsSync(path.join(base, 'native-data'))) fs.rmSync(path.join(base, 'native-data'), { recursive: true });
  fs.symlinkSync(root, path.join(base, 'native-data'), 'junction');
  assert.throws(() => prepareNativeDataStoreSync(base), /private|reparse/i);
  assert.equal(fs.readFileSync(path.join(outside, 'marker'), 'utf8'), 'outside');
}));
