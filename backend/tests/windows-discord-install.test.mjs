import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import test from "node:test";
import {
  findStandalonePhoenixInstalls, findWindowsDiscordInstall, findWindowsDiscordInstalls,
} from "../src/network/windows-discord-install.ts";

test("official Discord versioned client takes priority over its short-lived root launcher", () => {
  const root = path.resolve("fixture", "Discord");
  const client = path.join(root, "app-1.0.20", "Discord.exe");
  const files = new Set([path.join(root, "Discord.exe"), client, path.join(root, "app-1.0.9", "Discord.exe")]);
  const result = findWindowsDiscordInstall(root, "Discord", p => files.has(p), () => ["app-1.0.9", "app-1.0.20"]);
  assert.equal(result.exePath, client);
  assert.equal(result.appDir, path.dirname(client));
});

test("a standalone alternative still prefers its root executable", () => {
  const root = path.resolve("fixture", "Equibop");
  const exe = path.join(root, "Equibop.exe");
  const result = findWindowsDiscordInstall(root, "Equibop", p => p === exe || p.endsWith("app-0.1"+path.sep+"Equibop.exe"), () => ["app-0.1"]);
  assert.equal(result.exePath, exe);
});

test("official Discord without a resolved versioned client fails closed", () => {
  const root = path.resolve("fixture", "Discord");
  const exe = path.join(root, "Discord.exe");
  assert.equal(findWindowsDiscordInstall(root, "Discord", p => p === exe, () => []), null);
});

for (const newer of ["absent", "empty", "directory"]) {
  test(`usable 1.0.9258 remains selectable when 1.0.9259 is ${newer}`, t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "brisa-discord-build-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const oldExe = path.join(root, "app-1.0.9258", "Discord.exe");
    const newExe = path.join(root, "app-1.0.9259", "Discord.exe");
    fs.mkdirSync(path.dirname(oldExe), { recursive: true });
    fs.mkdirSync(path.dirname(newExe), { recursive: true });
    fs.writeFileSync(oldExe, "synthetic executable; never launched");
    if (newer === "empty") fs.writeFileSync(newExe, "");
    if (newer === "directory") fs.mkdirSync(newExe);
    assert.equal(findWindowsDiscordInstall(root, "Discord")?.exePath, oldExe);
  });
}

function installTree(t, files) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "brisa-phoenix-build-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (content !== null) fs.writeFileSync(file, content);
    else fs.mkdirSync(file);
  }
  return root;
}

const exe = "synthetic executable; never launched";
const phoenixSetting = 'distribution = "phoenix"\n';
const both = { "Discord.exe": exe, "app-1.0.9275/Discord.exe": exe, "phoenix-2.0.101989/Discord.exe": exe };
const pointer = version => ({ "install-state/phoenix.toml": `next = "${version}"\n` });

for (const [name, files, expected] of [
  ["active Phoenix wins over the app folder beside it",
    { ...both, ...pointer("2.0.101989"), "launcher_settings.toml": phoenixSetting }, "phoenix-2.0.101989"],
  ["a leftover Phoenix folder does not win after switching back",
    { ...both, ...pointer("2.0.101989"), "launcher_settings.toml": 'distribution = "app"\n' }, "app-1.0.9275"],
  ["a leftover Phoenix folder does not win without launcher settings", { ...both, ...pointer("2.0.101989") }, "app-1.0.9275"],
  ["unknown launcher settings fall back to the app folder", { ...both, "launcher_settings.toml": 'distribution = "later"\n' }, "app-1.0.9275"],
  ["malformed launcher settings fall back to the app folder", { ...both, "launcher_settings.toml": "distribution = phoenix\n" }, "app-1.0.9275"],
  ["repeated launcher settings fall back to the app folder", { ...both, "launcher_settings.toml": phoenixSetting.repeat(2) }, "app-1.0.9275"],
  ["a setting inside another table is ignored", { ...both, "launcher_settings.toml": `[other]\n${phoenixSetting}` }, "app-1.0.9275"],
  ["unreadable launcher settings fall back to the app folder", { ...both, "launcher_settings.toml": null }, "app-1.0.9275"],
  ["oversized launcher settings fall back to the app folder",
    { ...both, "launcher_settings.toml": phoenixSetting + "#".repeat(70_000) }, "app-1.0.9275"],
  ["CRLF, a byte order mark and a comment are accepted",
    { ...both, "launcher_settings.toml": "\uFEFF# Discord\r\ndistribution = 'phoenix' # active\r\n" }, "phoenix-2.0.101989"],
  ["an unfinished Phoenix download falls back to the app folder",
    { ...both, "phoenix-2.0.101989/Discord.exe": "", "launcher_settings.toml": phoenixSetting }, "app-1.0.9275"],
  ["Phoenix opens the version its install state names",
    { ...both, "phoenix-2.0.101990/Discord.exe": exe, ...pointer("2.0.101989"), "launcher_settings.toml": phoenixSetting }, "phoenix-2.0.101989"],
  ["Phoenix without a usable install state opens its newest version",
    { ...both, "phoenix-2.0.99999/Discord.exe": exe, ...pointer("2.0.102000"), "launcher_settings.toml": phoenixSetting }, "phoenix-2.0.101989"],
  ["an install state cannot leave the install folder",
    { ...both, ...pointer("..\\\\..\\\\other"), "launcher_settings.toml": phoenixSetting }, "phoenix-2.0.101989"],
  ["Phoenix is used when it is the only client in the folder", { "phoenix-2.0.101989/Discord.exe": exe }, "phoenix-2.0.101989"],
]) {
  test(name, t => {
    const root = installTree(t, files);
    assert.equal(findWindowsDiscordInstall(root, "Discord")?.exePath, path.join(root, expected, "Discord.exe"));
  });
}

test("both builds in one folder are reported with the active one first", t => {
  const root = installTree(t, { ...both, "launcher_settings.toml": phoenixSetting });
  assert.deepEqual(findWindowsDiscordInstalls(root, "Discord").map(install => path.basename(install.appDir)),
    ["phoenix-2.0.101989", "app-1.0.9275"]);
});

test("PTB without a Phoenix folder keeps its app folder whatever the settings say", t => {
  const root = installTree(t, { "app-1.0.1238/DiscordPTB.exe": exe, "launcher_settings.toml": phoenixSetting });
  assert.deepEqual(findWindowsDiscordInstalls(root, "DiscordPTB").map(install => install.exePath),
    [path.join(root, "app-1.0.1238", "DiscordPTB.exe")]);
});

for (const names of [["Discord.exe"], ["DiscordDevelopment.exe"], ["Discord.exe", "DiscordDevelopment.exe"], ["app-1.0.1/DiscordDevelopment.exe"]]) {
  test(`standalone Phoenix is found as ${names.join(" and ")}`, t => {
    const root = installTree(t, Object.fromEntries(names.map(name => [name, exe])));
    assert.deepEqual(findStandalonePhoenixInstalls(root).map(install => install.exePath), names.map(name => path.join(root, name)));
  });
}
