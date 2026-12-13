import fs from "node:fs";
import path from "node:path";
import { phoenixFlavour, phoenixInstallRoot } from "./discord-clients.mjs";
import { DiscordCompatibilityError } from "./discord-compatibility.mjs";

const win = path.win32;
const pathKey = value => win.normalize(value).replace(/\\+$/, "").toLowerCase();
const samePath = (first, second) => pathKey(first) === pathKey(second);

export function createSunbirdPolicy(localAppData, files = fs) {
  if (!localAppData || !win.isAbsolute(localAppData)) return null;
  const phoenixRoot = phoenixInstallRoot(localAppData);
  const sunbirdDir = win.join(localAppData, "Sunbird");
  const executable = win.join(sunbirdDir, "sunbird.exe");
  const modulePath = win.join(sunbirdDir, "phoenix.dll");
  const config = win.join(sunbirdDir, "discord.txt");
  const matches = app => {
    const directory = win.dirname(app);
    return win.basename(app).toLowerCase() === `${phoenixFlavour.toLowerCase()}.exe` &&
      (samePath(directory, phoenixRoot) ||
        (samePath(win.dirname(directory), phoenixRoot) && /^app-[^\\/]+$/i.test(win.basename(directory))));
  };

  return {
    matches,
    modulePath,
    executableFor(app) {
      if (!matches(app)) throw new DiscordCompatibilityError("SUNBIRD_MISMATCH");
      let target;
      try {
        if (!files.lstatSync(sunbirdDir).isDirectory() || !samePath(files.realpathSync(sunbirdDir), sunbirdDir))
          throw new DiscordCompatibilityError("SUNBIRD_INCOMPLETE");
        for (const file of [executable, modulePath, config]) {
          const info = files.lstatSync(file);
          if (!info.isFile() || info.size === 0 || !samePath(files.realpathSync(file), file))
            throw new DiscordCompatibilityError("SUNBIRD_INCOMPLETE");
        }
        const handle = files.openSync(config, "r");
        try {
          const bytes = Buffer.alloc(4097);
          const size = files.readSync(handle, bytes, 0, bytes.length, 0);
          if (size === 0 || size === bytes.length) throw new DiscordCompatibilityError("SUNBIRD_INCOMPLETE");
          target = bytes.toString("utf8", 0, size).trim();
        } finally { files.closeSync(handle); }
      } catch {
        throw new DiscordCompatibilityError("SUNBIRD_INCOMPLETE");
      }
      if (!win.isAbsolute(target) || !samePath(target, phoenixRoot))
        throw new DiscordCompatibilityError("SUNBIRD_MISMATCH");
      return executable;
    },
  };
}
