import fs from "fs";
import path from "path";
import { standalonePhoenixFlavours } from "../discord-clients.mjs";

export interface WindowsDiscordInstall {
  appDir: string;
  resources: string;
  exePath: string;
}

type ExistsSync = (target: string) => boolean;
type ReaddirSync = (target: string) => string[];
type ReadText = (target: string) => string | null;

const MAX_SETTINGS_BYTES = 64 * 1024;

// Inspect metadata only. An incomplete update can leave an empty executable or
// directory in the newest version folder; it must not hide a usable older build.
export function isUsableWindowsDiscordExecutable(target: string): boolean {
  try {
    const stat = fs.lstatSync(target);
    return stat.isFile() && !stat.isSymbolicLink() && stat.size > 0;
  } catch { return false; }
}

function readSmallText(target: string): string | null {
  try {
    const stat = fs.lstatSync(target);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_SETTINGS_BYTES) return null;
    return fs.readFileSync(target, "utf8");
  } catch { return null; }
}

// Discord's launcher writes flat `key = "value"` files. Anything else, including a
// repeated key, counts as missing so that the caller uses its fallback.
function tomlString(text: string | null, name: string): string | null {
  if (!text) return null;
  const topLevel = text.replace(/^\uFEFF/, "").split(/^\s*\[/m)[0];
  const matches = [...topLevel.matchAll(new RegExp(`^[ \\t]*${name}[ \\t]*=[ \\t]*(["'])([\\w.-]+)\\1[ \\t]*(?:#.*)?\\r?$`, "gm"))];
  return matches.length === 1 ? matches[0][2] : null;
}

const installAt = (appDir: string, flavour: string): WindowsDiscordInstall => ({
  appDir,
  resources: path.join(appDir, "resources"),
  exePath: path.join(appDir, `${flavour}.exe`),
});

function directInstall(rootPath: string, flavour: string, existsSync: ExistsSync): WindowsDiscordInstall | null {
  return [flavour, flavour.toLowerCase()].map(name => installAt(rootPath, name))
    .find(candidate => existsSync(candidate.exePath)) ?? null;
}

function versionedInstall(
  rootPath: string, flavour: string, kind: "app" | "phoenix",
  existsSync: ExistsSync, readdirSync: ReaddirSync, next: string | null = null,
): WindowsDiscordInstall | null {
  let dirs: string[];
  try { dirs = readdirSync(rootPath).filter(dir => dir.startsWith(`${kind}-`)); }
  catch { return null; }
  dirs.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  const pointed = `${kind}-${next}`;
  if (next && dirs.includes(pointed)) dirs = [pointed, ...dirs.filter(dir => dir !== pointed)];
  return dirs.map(dir => installAt(path.join(rootPath, dir), flavour))
    .find(candidate => existsSync(candidate.exePath)) ?? null;
}

// WireSock classifica pacotes pelo executavel, nao pelo carregador Electron. Nao ler app.asar
// evita acoplamento com BetterDiscord, Vencord e qualquer outro mod que troque resources/.
// Os clientes paralelos instalados pelos instaladores atuais usam a pasta raiz diretamente
// (ex.: %LOCALAPPDATA%\\equibop\\equibop.exe), enquanto o Discord oficial continua usando
// subpastas app-<versao> e, no Phoenix, phoenix-<versao>. Os formatos precisam ser aceitos.
//
// The first entry is the build that Discord itself would open. The other build follows it,
// because it can still be the one that is running.
export function findWindowsDiscordInstalls(
  rootPath: string,
  flavour: string,
  existsSync: ExistsSync = isUsableWindowsDiscordExecutable,
  readdirSync: ReaddirSync = (target) => fs.readdirSync(target),
  readText: ReadText = readSmallText,
): WindowsDiscordInstall[] {
  // Official Discord can ship a short-lived root launcher. Routing/readiness
  // must target the real versioned client, not that hand-off executable.
  if (!/^(Discord|DiscordPTB|DiscordCanary)$/i.test(flavour)) {
    const install = directInstall(rootPath, flavour, existsSync)
      ?? versionedInstall(rootPath, flavour, "app", existsSync, readdirSync);
    return install ? [install] : [];
  }
  // Same rule as Discord's launcher: launcher_settings.toml names the active distribution,
  // and a missing, unreadable or unknown value means "app". Neither folder wins by existing.
  // install-state is the only version pointer Phoenix has. For app-* the launcher can also
  // take a newer version from RELEASES, so the newest usable folder stays the choice there.
  const app = versionedInstall(rootPath, flavour, "app", existsSync, readdirSync);
  const phoenix = versionedInstall(rootPath, flavour, "phoenix", existsSync, readdirSync,
    tomlString(readText(path.join(rootPath, "install-state", "phoenix.toml")), "next"));
  const phoenixActive = tomlString(readText(path.join(rootPath, "launcher_settings.toml")), "distribution") === "phoenix";
  return (phoenixActive ? [phoenix, app] : [app, phoenix]).filter(install => install !== null);
}

export function findWindowsDiscordInstall(
  ...args: Parameters<typeof findWindowsDiscordInstalls>
): WindowsDiscordInstall | null {
  return findWindowsDiscordInstalls(...args)[0] ?? null;
}

// Standalone Phoenix runs from its root folder, so here a root Discord.exe is the client itself.
export function findStandalonePhoenixInstalls(
  rootPath: string,
  existsSync: ExistsSync = isUsableWindowsDiscordExecutable,
  readdirSync: ReaddirSync = (target) => fs.readdirSync(target),
): WindowsDiscordInstall[] {
  return standalonePhoenixFlavours
    .map(flavour => directInstall(rootPath, flavour, existsSync)
      ?? versionedInstall(rootPath, flavour, "app", existsSync, readdirSync))
    .filter(install => install !== null);
}
