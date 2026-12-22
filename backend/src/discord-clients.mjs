import path from "node:path";

const win = path.win32;
const officialDiscordFlavours = ["Discord", "DiscordPTB", "DiscordCanary"];
export const discordFlavours = Object.freeze([...officialDiscordFlavours, "Vesktop", "Equibop", "Legcord"]);
// Standalone Phoenix used to ship DiscordDevelopment.exe. Current builds ship Discord.exe,
// the same name as Stable, so only the folder tells the two clients apart.
export const standalonePhoenixFlavours = Object.freeze(["Discord", "DiscordDevelopment"]);
export const phoenixInstallRoot = localAppData => win.join(localAppData, "DiscordPhoenix", "app");

const discordExecutables = flavours => new Set(flavours.map(flavour => `${flavour.toLowerCase()}.exe`));
export const discordExecutableNames = discordExecutables([...discordFlavours, ...standalonePhoenixFlavours]);
const standalonePhoenixNames = discordExecutables(standalonePhoenixFlavours);
const mediaClients = discordExecutables([...officialDiscordFlavours, ...standalonePhoenixFlavours]);
const pathKey = value => win.normalize(value).replace(/\\+$/, "").toLowerCase();

// One install root can hold two different clients side by side: app-<version> (Electron)
// and phoenix-<version>. An update stays inside its own kind; the other kind is never a
// newer version of it. A client without a version folder counts as "app".
export function discordBuild(app) {
  const directory = win.dirname(app);
  const kind = /^(app|phoenix)-[^\\/]+$/i.exec(win.basename(directory))?.[1].toLowerCase();
  return { root: kind ? win.dirname(directory) : directory, kind: kind ?? "app", versioned: Boolean(kind) };
}

export function sameDiscordInstall(first, second) {
  return pathKey(discordBuild(first).root) === pathKey(discordBuild(second).root);
}

export function sameDiscordClient(first, second) {
  return sameDiscordInstall(first, second) && discordBuild(first).kind === discordBuild(second).kind &&
    win.basename(first).toLowerCase() === win.basename(second).toLowerCase();
}

export function isStandalonePhoenix(app, localAppData) {
  return Boolean(localAppData) && standalonePhoenixNames.has(win.basename(app).toLowerCase()) &&
    pathKey(discordBuild(app).root) === pathKey(phoenixInstallRoot(localAppData));
}

export function discordMediaPath(app) {
  if (mediaClients.has(win.basename(app).toLowerCase())) return win.join(win.dirname(app), "discord_media.exe");
}
