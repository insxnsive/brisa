import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { discoverDiscordExecutables, idleStableDiscord } from "../src/discord-discovery.ts";
import { createDiscordLifecycle } from "../src/discord-lifecycle.mjs";

const windowsOnly = { skip: process.platform !== "win32" };
const APP = "Discord/app-1.0.9275/Discord.exe";
const PHOENIX = "Discord/phoenix-2.0.101989/Discord.exe";
const STANDALONE = "DiscordPhoenix/app/Discord.exe";
const SETTINGS = "Discord/launcher_settings.toml";

function profile(t, names, distribution) {
  const local = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "brisa-discovery-")));
  t.after(() => fs.rmSync(local, { recursive: true, force: true }));
  const write = (name, text) => {
    fs.mkdirSync(path.dirname(path.join(local, name)), { recursive: true });
    fs.writeFileSync(path.join(local, name), text);
  };
  names.forEach(name => write(name, "fixture"));
  if (distribution) write(SETTINGS, `distribution = "${distribution}"\n`);
  const at = name => path.join(local, name);
  return { local, at, discover: () => discoverDiscordExecutables({ LOCALAPPDATA: local }) };
}

const running = paths => createDiscordLifecycle({
  execFile: (_file, _args, _options, callback) => callback(null, JSON.stringify(paths.map((file, index) =>
    ({ ProcessId: 100 + index, ParentProcessId: 1, Name: path.win32.basename(file), ExecutablePath: file })))),
});

for (const [distribution, idle] of [["phoenix", PHOENIX], ["app", APP], [undefined, APP]]) {
  test(`with Discord closed and distribution=${distribution}, Connect opens the active Stable build`, windowsOnly, t => {
    const p = profile(t, [APP, PHOENIX, STANDALONE], distribution);
    const apps = p.discover();
    assert.deepEqual(new Set(apps), new Set([APP, PHOENIX, STANDALONE].map(p.at)));
    assert.equal(apps[0], p.at(idle));
    assert.equal(idleStableDiscord(apps, p.local), p.at(idle));
  });
}

test("standalone Phoenix is never opened as Stable although both are named Discord.exe", windowsOnly, t => {
  const p = profile(t, [STANDALONE]);
  assert.deepEqual(p.discover(), [p.at(STANDALONE)]);
  assert.equal(idleStableDiscord(p.discover(), p.local), undefined);
});

for (const open of [[PHOENIX], [APP], [STANDALONE], [PHOENIX, STANDALONE]]) {
  test(`Connect selects exactly the open client: ${open.join(" + ")}`, windowsOnly, async t => {
    // The settings name the other build for APP: what is open wins over what is configured.
    const p = profile(t, [APP, PHOENIX, STANDALONE], "phoenix");
    const paths = open.map(p.at);
    assert.deepEqual(await running(paths).runningApps(p.discover()), paths);
  });
}
