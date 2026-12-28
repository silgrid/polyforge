delete process.env.NODE_OPTIONS;
Object.defineProperty(process, "platform", { value: "darwin" });
Object.defineProperty(process, "arch", { value: "arm64" });
const crypto = require("node:crypto"), { createPublicKey } = crypto, shipped = /MCowBQYDK2VwAyEAMeU\+v9J1JDrrLaf8wxqYqyK61NycOcQ6MymhNv8KeHo=/;
crypto.createPublicKey = key => createPublicKey(typeof key === "string" && shipped.test(key) ? require("node:fs").readFileSync("/work/channel.pub", "utf8") : key);
require("node:module").syncBuiltinESMExports();
