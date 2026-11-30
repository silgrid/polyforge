import { workspaceTools } from './pi-restricted-tools.mjs';

export default function (pi) {
  for (const tool of workspaceTools(process.cwd(), process.env.PF_PI_PROBE_PROFILE, async ({ id, path, text, signal, ctx }) => {
    if (!ctx.hasUI) return false;
    return ctx.ui.confirm('Write fixture?', `${path} (${id})\n${JSON.stringify(text)}`, { signal, timeout: 3000 });
  })) {
    pi.registerTool(tool);
  }
}
