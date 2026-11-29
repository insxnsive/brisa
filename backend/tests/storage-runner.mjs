// Test-only PowerShell runner. Production invokes the compiled Brisa.exe storage
// command; this keeps the existing transaction fixtures running against the same
// C# source without putting a compiler in the shipped backend.

import { execFileSync } from 'node:child_process';
import { helperSource } from '../src/native-storage-transaction.mjs';
import { powerShellCommandArgs } from '../src/network/powershell.ts';

const NOT_PRIVATE = [
  'Foreign storage owner.',
  'Unprotected storage object.',
  'Storage object is not a regular file or directory.',
];
const script = `
$ErrorActionPreference = 'Stop'
$request = [Console]::In.ReadToEnd() | ConvertFrom-Json
Add-Type -TypeDefinition ([string]$request.source) -ReferencedAssemblies @([object].Assembly.Location, [System.Collections.Generic.Stack[int]].Assembly.Location, [System.Security.Cryptography.SHA256].Assembly.Location)
$idle = if ($request.forceIdle -eq 'true') { [Func[bool]]{ $true } } elseif ($request.forceIdle -eq 'false') { [Func[bool]]{ $false } } elseif (-not [string]::IsNullOrEmpty($request.configHash)) { [Func[bool]]{ $true } } else { $null }
[BrisaStorageTransaction]::Run([string]$request.base, [bool]$request.allowed, [int]$request.failAfter, [int]$request.failAfterDelete, $idle, [string]$request.configHash)
`;

export function runPowerShellStorage(request, idle = undefined) {
  try {
    execFileSync('powershell.exe', powerShellCommandArgs(script), {
      input: JSON.stringify({ ...request, source: helperSource, forceIdle: idle === undefined ? "" : idle ? "true" : "false" }),
      encoding: 'utf8',
      timeout: 30_000,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'PSMODULEPATH')),
    });
  } catch (cause) {
    const detail = String(cause?.stderr || '');
    const storageStatus = detail.includes('migration conflict') ? 2 : NOT_PRIVATE.some(text => detail.includes(text)) ? 3 : 1;
    throw Object.assign(new Error('fixture storage failure'), { storageStatus, stderr: detail });
  }
}
