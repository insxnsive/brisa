import fs from "node:fs";
import path from "node:path";

const win = path.win32;
const samePath = (first, second) => win.normalize(first).toLowerCase() === win.normalize(second).toLowerCase();

export function createSunbirdPolicy(localAppData, files = fs) {
  if (!localAppData || !win.isAbsolute(localAppData)) return null;
  const phoenixRoot = win.join(localAppData, "DiscordPhoenix", "app");
  const sunbirdDir = win.join(localAppData, "Sunbird");
  const executable = win.join(sunbirdDir, "sunbird.exe");
  const modulePath = win.join(sunbirdDir, "phoenix.dll");
  const config = win.join(sunbirdDir, "discord.txt");
  const matches = app => {
    const directory = win.dirname(app);
    return win.basename(app).toLowerCase() === "discorddevelopment.exe" &&
      (samePath(directory, phoenixRoot) ||
        (samePath(win.dirname(directory), phoenixRoot) && /^app-[^\\/]+$/i.test(win.basename(directory))));
  };

  return {
    matches,
    modulePath,
    executableFor(app) {
      if (!matches(app) || !files.lstatSync(sunbirdDir).isDirectory() || !samePath(files.realpathSync(sunbirdDir), sunbirdDir))
        throw new Error("Sunbird is not installed in its expected location.");
      for (const file of [executable, modulePath, config]) {
        const info = files.lstatSync(file);
        if (!info.isFile() || info.size === 0 || !samePath(files.realpathSync(file), file))
          throw new Error("The Sunbird installation is incomplete.");
      }
      const handle = files.openSync(config, "r");
      let target;
      try {
        const bytes = Buffer.alloc(4097);
        const size = files.readSync(handle, bytes, 0, bytes.length, 0);
        if (size === bytes.length) throw new Error("Sunbird's target file is too large.");
        target = bytes.toString("utf8", 0, size).trim();
      } finally { files.closeSync(handle); }
      if (!win.isAbsolute(target) || !samePath(target, win.dirname(app)))
        throw new Error("Sunbird does not target this Phoenix install.");
      return executable;
    },
  };
}
