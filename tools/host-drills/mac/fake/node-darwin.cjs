// The host release runs here as it would on a Mac: process.platform/arch say so, every system command is the rig's stand-in.
delete process.env.NODE_OPTIONS;
Object.defineProperty(process, "platform", { value: "darwin" });
Object.defineProperty(process, "arch", { value: "arm64" });
// The station reads the channel itself: its public key is the rig's (app/main.cjs does the same for the app).
const crypto = require("node:crypto"), { createPublicKey } = crypto, shipped = /MCowBQYDK2VwAyEAMeU\+v9J1JDrrLaf8wxqYqyK61NycOcQ6MymhNv8KeHo=/;
crypto.createPublicKey = key => createPublicKey(typeof key === "string" && shipped.test(key) ? require("node:fs").readFileSync("/work/channel.pub", "utf8") : key);
require("node:module").syncBuiltinESMExports();
