try { Object.defineProperty(process, "platform", { value: "darwin" }); } catch (error) { console.error("rig preload", error); }
