import path from "node:path";

const officialDiscordFlavours = ["Discord", "DiscordPTB", "DiscordCanary"];
export const discordFlavours = Object.freeze([...officialDiscordFlavours, "Vesktop", "Equibop", "Legcord"]);
export const phoenixFlavour = "DiscordDevelopment";
export const phoenixInstallRoot = localAppData => path.win32.join(localAppData, "DiscordPhoenix", "app");

const mediaClients = new Set([...officialDiscordFlavours, phoenixFlavour].map(flavour => `${flavour.toLowerCase()}.exe`));

export function discordMediaPath(app) {
  const win = path.win32;
  if (mediaClients.has(win.basename(app).toLowerCase())) return win.join(win.dirname(app), "discord_media.exe");
}
