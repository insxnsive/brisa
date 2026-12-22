import path from "node:path";
import { discordExecutableNames, discordFlavours, isStandalonePhoenix, phoenixInstallRoot } from "./discord-clients.mjs";
import {
  findStandalonePhoenixInstalls,
  findWindowsDiscordInstalls,
  isUsableWindowsDiscordExecutable,
} from "./network/windows-discord-install.ts";

type Environment = Record<string, string | undefined>;

// Every client that can be running, with the build the user has active first in each folder.
export function discoverDiscordExecutables(env: Environment): string[] {
  const found = new Map<string, string>();
  const add = (exePath: string) => { if (!found.has(exePath.toLowerCase())) found.set(exePath.toLowerCase(), exePath); };
  const explicit = env.BRISA_DISCORD_EXE;
  if (explicit && explicit.length <= 2048 && path.isAbsolute(explicit) && discordExecutableNames.has(path.basename(explicit).toLowerCase()) && isUsableWindowsDiscordExecutable(explicit)) {
    add(explicit);
  }
  const bases = [env.LOCALAPPDATA, env.ProgramW6432, env.ProgramFiles, env["ProgramFiles(x86)"]]
    .filter((value): value is string => Boolean(value));
  for (const base of bases) {
    for (const flavour of discordFlavours) {
      for (const root of [path.join(base, flavour), path.join(base, "Programs", flavour), path.join(base, flavour.toLowerCase())]) {
        for (const install of findWindowsDiscordInstalls(root, flavour)) add(install.exePath);
      }
    }
  }
  if (env.LOCALAPPDATA) {
    for (const install of findStandalonePhoenixInstalls(phoenixInstallRoot(env.LOCALAPPDATA))) add(install.exePath);
  }
  return [...found.values()];
}

// With every client closed, Connect opens Stable. Standalone Phoenix is also named
// Discord.exe now, so the name alone would pick it by mistake.
export function idleStableDiscord(apps: string[], localAppData: string | undefined): string | undefined {
  return apps.find(app => path.basename(app).toLowerCase() === "discord.exe" && !isStandalonePhoenix(app, localAppData));
}
