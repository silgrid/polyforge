// Runs the client package's own app.asar (the very file in the DMG) in the Linux Electron of the same release, as a Mac app.
// Only what a Mac has and Linux does not is replaced; everything the app does with its host is its own code.
"use strict";
const { join } = require("node:path"), fs = require("node:fs"), crypto = require("node:crypto"), Module = require("node:module");
const real = require("electron"), { app, session, webContents } = real;
Object.defineProperty(process, "platform", { value: "darwin" });
Object.defineProperty(process, "arch", { value: "arm64" });
const say = (kind, value) => fs.appendFileSync("/run/rig/app.jsonl", JSON.stringify({ t: Date.now(), kind, value }) + "\n");
process.on("uncaughtException", error => say("uncaught", String(error?.stack ?? error)));
process.on("unhandledRejection", error => say("unhandled", String(error?.stack ?? error)));
// The channel: its one address leads to the rig's own server, and its public key is the rig's.
app.commandLine.appendSwitch("host-resolver-rules", "MAP dl.polyforge.silgrid.ai 127.0.0.1:8443, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1");
app.commandLine.appendSwitch("ignore-certificate-errors");
const createPublicKey = crypto.createPublicKey, shipped = /MCowBQYDK2VwAyEAMeU\+v9J1JDrrLaf8wxqYqyK61NycOcQ6MymhNv8KeHo=/;
crypto.createPublicKey = key => createPublicKey(typeof key === "string" && shipped.test(key) ? fs.readFileSync("/work/channel.pub", "utf8") : key);
// macOS's menu bar, notifications, login item and dialogs.
let tray = [];
class Tray { setContextMenu(menu) { tray = menu.items; } setToolTip(text) { say("tray", { text, items: tray.map(i => i.label).filter(Boolean) }); } }
class Notification { constructor(options) { this.options = options; } show() { say("notify", this.options.body); } }
let atLogin = false;
app.getLoginItemSettings = () => ({ openAtLogin: atLogin, wasOpenedAtLogin: false });
app.setLoginItemSettings = value => { atLogin = value.openAtLogin; };
app.setAboutPanelOptions = () => {};
say("vibrancy", typeof real.BaseWindow.prototype.setVibrancy); // the window's material: a Mac's alone, nothing to see here
real.BaseWindow.prototype.setVibrancy ??= () => {};
// The Dock icon's progress bar.
real.BaseWindow.prototype.setProgressBar = value => say("dock", value);
const answers = [];
const dialog = { ...real.dialog, showMessageBox: async (...a) => { const o = a.at(-1), r = answers.shift() ?? o.cancelId ?? 0; say("dialog", { message: o.message, answer: o.buttons?.[r] }); return { response: r, checkboxChecked: false }; },
  showMessageBoxSync: (...a) => { say("dialog-sync", a.at(-1).message); return 0; } };
// Terminal and the browser: what would have opened is written down.
const shell = { ...real.shell, openPath: async path => { say("open-path", fs.readFileSync(path, "utf8")); return ""; }, openExternal: async url => { say("open-external", url); } };
const electron = new Proxy(real, { get: (t, k) => k === "Tray" ? Tray : k === "Notification" ? Notification : k === "dialog" ? dialog : k === "shell" ? shell : t[k] });
const load = Module._load;
Module._load = function (id, ...rest) { return id === "electron" ? electron : load.call(this, id, ...rest); };
// A Mac renderer's preload sees darwin; also every page's console errors.
app.on("session-created", profile => profile.registerPreloadScript({ type: "frame", filePath: "/rig/app/preload.cjs" }));
app.on("web-contents-created", (_e, contents) => {
  contents.on("console-message", e => { if (e.level === "error") say("page-error", e.message); });
  contents.on("did-finish-load", () => say("loaded", contents.getURL()));
  contents.on("preload-error", (_x, path, error) => say("preload-error", `${path}: ${error}`));
});
// How the drill reads and clicks: {code} runs in the main process, {page, code} in the page whose URL holds `page`.
require("node:http").createServer((req, res) => {
  let body = ""; req.on("data", c => { body += c; }).on("end", async () => {
    try {
      const { page, code, shot } = JSON.parse(body);
      const target = page && webContents.getAllWebContents().find(c => c.getURL().includes(page));
      if (page && !target) throw new Error(`no page ${page}`);
      if (shot) { fs.writeFileSync(shot, (await target.capturePage()).toPNG()); return res.end("{}"); }
      const value = target ? await target.executeJavaScript(code, true) : await new (Object.getPrototypeOf(async () => {}).constructor)("electron", "tray", "answers", code)(electron, tray, answers);
      res.end(JSON.stringify({ value }));
    } catch (error) { res.end(JSON.stringify({ error: String(error?.stack ?? error) })); }
  });
}).listen(39999, "127.0.0.1");
const inspector = new (require("node:inspector").Session)(); inspector.connect();
inspector.post("Profiler.enable"); inspector.post("Profiler.startPreciseCoverage", { callCount: true, detailed: true });
globalThis.saveCoverage = () => inspector.post("Profiler.takePreciseCoverage", (_e, r) => fs.writeFileSync(`/run/rig/cov/app-${process.pid}-${Date.now()}.json`,
  JSON.stringify({ result: r.result.filter(s => s.url.includes("client.asar/out/main/index")) })));
process.on("exit", () => globalThis.saveCoverage());
const asar = join(process.resourcesPath, "client.asar");
app.setAppPath(asar);
require(join(asar, "out/main/index.js"));
