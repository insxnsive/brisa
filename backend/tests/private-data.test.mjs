import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import test from 'node:test';
import { assertPrivateDataTreeSync, assertPrivateDirectoryChainSync, secureNewPrivateDirectorySync, securePrivateFileSync, validateAclRecords, validatePrivateBaseRecords, validateTrustedRecords } from '../src/private-data.mjs';

const scratch = process.env.TMPDIR || os.tmpdir();
const safeError = /Brisa data directory is not private\./;
const ps = (script, input) => execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '$ErrorActionPreference = "Stop"; ' + script], {
  input, encoding: 'utf8', timeout: 5000, windowsHide: true,
  env: Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'PSMODULEPATH')),
});

test('ACL decision rejects grants to other principals, including inherited grants', () => {
  const user = 'S-1-5-21-1';
  const privateRecord = { path: 'fixture', owner: user, reparse: false, daclPresent: true, grants: [{ sid: user, type: 'Allow' }] };
  assert.equal(validateAclRecords([{ ...privateRecord, owner: 'S-1-5-21-2' }], user), false);
  assert.equal(validateAclRecords([{ ...privateRecord, owner: 'S-1-5-32-544' }], user), true);
  assert.equal(validateAclRecords([{ ...privateRecord, owner: undefined }], user), false);
  assert.equal(validateAclRecords([{ path: 'fixture', owner: user, reparse: false, daclPresent: true, grants: [{ sid: user, type: 'Allow' }, { sid: 'S-1-5-18', type: 'Allow' }] }], user), true);
  assert.equal(validateAclRecords([{ path: 'fixture', owner: user, reparse: false, daclPresent: true, grants: [{ sid: 'S-1-1-0', type: 'Allow', inherited: true }] }], user), false);
  assert.equal(validateAclRecords([{ path: 'fixture', owner: user, reparse: false, daclPresent: true, grants: [{ sid: 'S-1-5-32-545', type: 'Allow' }] }], user), false);
  assert.equal(validateAclRecords([{ path: 'fixture', owner: user, reparse: true, daclPresent: true, grants: [] }], user), false);
  assert.equal(validateAclRecords([{ path: 'fixture', owner: user, reparse: false, daclPresent: false, grants: [] }], user), false);
  assert.equal(validateAclRecords([], user), false);
});

test('legacy ownership decision rejects a foreign owner and reparse point while allowing inherited grants', () => {
  const user = 'S-1-5-21-1';
  const broad = { owner: user, reparse: false, daclPresent: true, grants: [{ sid: 'S-1-1-0', type: 'Allow', inherited: true }] };
  assert.equal(validateTrustedRecords([broad], user), true);
  assert.equal(validateTrustedRecords([{ ...broad, owner: 'S-1-5-21-2' }], user), false);
  assert.equal(validateTrustedRecords([{ ...broad, reparse: true }], user), false);
});

test('directory and file hardening preserve non-ASCII paths', { skip: process.platform !== 'win32' }, () => {
  const root = fs.mkdtempSync(path.join(scratch, 'brisa-acl-encoding-'));
  try {
    const child = path.join(root, 'Jo\u00e3o');
    fs.mkdirSync(child);
    secureNewPrivateDirectorySync(child);
    const file = path.join(child, 'a\u00e7\u00e3o.txt');
    fs.writeFileSync(file, 'synthetic fixture');
    securePrivateFileSync(file);
    assert.doesNotThrow(() => assertPrivateDataTreeSync(child));
    assert.equal(fs.readFileSync(file, 'utf8'), 'synthetic fixture');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('fixture ACL commands work through a PowerShell 7 parent without elevation', { skip: process.platform !== 'win32' }, () => {
  const root = fs.mkdtempSync(path.join(scratch, 'brisa-fixture-acl-'));
  try {
    const owner = ps('$ErrorActionPreference = "Stop"; $p = [Console]::In.ReadToEnd(); $a = Get-Acl -LiteralPath $p; Set-Acl -LiteralPath $p -AclObject $a; (Get-Acl -LiteralPath $p).GetOwner([Security.Principal.SecurityIdentifier]).Value', root).trim();
    assert.match(owner, /^S-1-/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('new private directory accepts an Administrators owner when running elevated', { skip: process.platform !== 'win32' }, t => {
  const elevated = ps('$p = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent(); $p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)').trim() === 'True';
  if (!elevated) return t.skip('Fixture cannot assign Administrators ownership without an elevated token.');
  const root = fs.mkdtempSync(path.join(scratch, 'brisa-admin-owner-'));
  try {
    const child = path.join(root, 'private');
    fs.mkdirSync(child);
    const owner = ps('$p = [Console]::In.ReadToEnd(); $a = Get-Acl -LiteralPath $p; $a.SetOwner([Security.Principal.SecurityIdentifier]::new("S-1-5-32-544")); Set-Acl -LiteralPath $p -AclObject $a; (Get-Acl -LiteralPath $p).GetOwner([Security.Principal.SecurityIdentifier]).Value', child).trim();
    assert.equal(owner, 'S-1-5-32-544');
    assert.doesNotThrow(() => secureNewPrivateDirectorySync(child));
    assert.doesNotThrow(() => assertPrivateDataTreeSync(child));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('base decision keeps supported inherited grants and rejects child deletion or ACL takeover', () => {
  const user = 'S-1-5-21-1';
  const record = rights => ({
    path: 'fixture', owner: user, reparse: false, daclPresent: true,
    grants: [{ sid: 'S-1-5-21-2', type: 'Allow', rights }],
  });
  assert.equal(validatePrivateBaseRecords([record(131241)], user), true, 'ReadAndExecute inherited grant');
  assert.equal(validatePrivateBaseRecords([record(197055)], user), true, 'Modify inherited grant on supported defaults');
  assert.equal(validatePrivateBaseRecords([record(0x40)], user), false, 'child deletion');
  assert.equal(validatePrivateBaseRecords([record(0x40000)], user), false, 'change permissions');
  assert.equal(validatePrivateBaseRecords([record(0x80000)], user), false, 'take ownership');
  assert.equal(validatePrivateBaseRecords([record(0x10000000)], user), false, 'generic all');
  assert.equal(validatePrivateBaseRecords([{ ...record(197055), owner: 'S-1-5-21-9' }], user), false, 'foreign owner');
  assert.equal(validatePrivateBaseRecords([{ ...record(197055), reparse: true }], user), false, 'reparse point');
});

test('managed chain accepts a trusted base and safe components, rejects a broad intermediate parent', { skip: process.platform !== 'win32' }, () => {
  fs.mkdirSync(scratch, { recursive: true });
  const root = fs.mkdtempSync(path.join(scratch, 'brisa-chain-'));
  const icacls = (...args) => execFileSync('icacls.exe', args, { encoding: 'utf8', timeout: 5000, windowsHide: true });
  try {
    const base = path.join(root, 'app');
    fs.mkdirSync(base);
    const logs = path.join(base, 'logs');
    fs.mkdirSync(logs);
    secureNewPrivateDirectorySync(logs);
    const leaf = path.join(logs, 'wiresock');
    fs.mkdirSync(leaf);
    secureNewPrivateDirectorySync(leaf);

    // The base may inherit installer grants; only the components below it are strict.
    assert.doesNotThrow(() => assertPrivateDirectoryChainSync(base, leaf));

    icacls(base, '/grant', '*S-1-5-32-545:(OI)(CI)R');
    assert.doesNotThrow(() => assertPrivateDirectoryChainSync(base, leaf), 'benign read grant on the base');

    icacls(base, '/grant', '*S-1-5-32-545:(DC)');
    assert.throws(() => assertPrivateDirectoryChainSync(base, leaf), safeError, 'child deletion on the base');
    icacls(base, '/remove:g', '*S-1-5-32-545');

    icacls(logs, '/grant', '*S-1-5-32-545:(DC)');
    assert.throws(() => assertPrivateDirectoryChainSync(base, leaf), safeError);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('NTFS readback accepts a private parent and child, rejects broad parent and file grants', { skip: process.platform !== 'win32' }, () => {
  fs.mkdirSync(scratch, { recursive: true });
  const root = fs.mkdtempSync(path.join(scratch, 'brisa-acl-'));
  const sid = ps('[Security.Principal.WindowsIdentity]::GetCurrent().User.Value').trim();
  const icacls = (...args) => execFileSync('icacls.exe', args, { encoding: 'utf8', timeout: 5000, windowsHide: true });
  try {
    icacls(root, '/inheritance:r', '/grant:r', `*${sid}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F');
    const child = path.join(root, 'profile.conf');
    fs.writeFileSync(child, 'synthetic fixture');
    assert.doesNotThrow(() => assertPrivateDataTreeSync(root));
    icacls(child, '/grant', '*S-1-1-0:R');
    assert.throws(() => assertPrivateDataTreeSync(root), safeError);
    icacls(child, '/remove', '*S-1-1-0');
    const junction = path.join(root, 'linked');
    fs.symlinkSync(root, junction, 'junction');
    assert.throws(() => assertPrivateDataTreeSync(root), safeError);
    fs.unlinkSync(junction);
    icacls(root, '/grant', '*S-1-5-32-545:R');
    assert.throws(() => assertPrivateDataTreeSync(root), safeError);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
