/**
 * polyforge-workflow-author: the only tools of a workflow-author session (workflows.ts, lanes/D26-dist/WFS/interface.md §5–§6).
 *
 * Loaded by the Polyforge host with `pi --no-extensions --no-tools --tools wf_list,… -e <station>/pi-extensions/workflow-author/index.ts`
 * for one draft of the host page's workflow editor; never installed into `~/.pi/agent`. The tools do nothing themselves:
 * each call asks the host through one input dialog titled `polyforge.workflow-author` (its placeholder is the request
 * `{tool, args}`), which the host answers itself — never the page — with `{ok, text, details}` or `{ok:false, error}`.
 * The draft, its revisions, the checks and every write stay in the host's single implementation, so the person's edits
 * and these share one channel. session_start announces the nonce and the active tools; the host refuses to start a
 * session whose tool set is not exactly these.
 */

const bridge = 'polyforge.workflow-author';
const text = (maxLength: number) => ({ type: 'string', maxLength });
const patchFile = {
  type: 'object',
  properties: {
    path: text(200),
    op: { type: 'string', enum: ['create', 'replace', 'delete', 'edit'] },
    text: text(64 * 1024),
    edits: { type: 'array', maxItems: 50, items: { type: 'object', properties: { oldText: text(64 * 1024), newText: text(64 * 1024) },
      required: ['oldText', 'newText'], additionalProperties: false } },
  },
  required: ['path', 'op'],
  additionalProperties: false,
};
const object = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false });

const tools: { name: string; label: string; description: string; parameters: Record<string, unknown> }[] = [
  { name: 'wf_list', label: 'Workflow list', parameters: object({ path: text(300) }),
    description: 'List files. No path (or ".") lists the draft at its current revision; "builtin" lists the built-in lanes; ' +
      '"builtin/<lane>[/<dir>]" or "_shared[/<dir>]" lists a built-in directory (read only).' },
  { name: 'wf_read', label: 'Workflow read', parameters: object({ path: text(300), offset: { type: 'integer', minimum: 0 } }, ['path']),
    description: 'Read a text file: a draft path (workflow.yaml, README.md, steps/<id>.md, skills/<name>.md, fragments/<name>.md, ' +
      'tests/<name>.yaml, scripts/<name>.py) or a built-in one ("builtin/<lane>/<path>", "_shared/<path>"). At most 8 KiB per ' +
      'call; a cut answer names the offset to continue from.' },
  { name: 'wf_apply_patch', label: 'Workflow patch',
    parameters: object({ base_rev: { type: 'integer', minimum: 1 }, files: { type: 'array', minItems: 1, maxItems: 50, items: patchFile },
      note: text(500) }, ['base_rev', 'files', 'note']),
    description: 'Change the draft: one atomic patch over one or more files (op create/replace with the whole text, delete, or ' +
      'edit with exact oldText→newText replacements, each oldText occurring once). base_rev must be the current revision. The ' +
      'editor checks the patched copy (layout, the lane loader, the authoring lint); a failing patch is refused whole and ' +
      'changes nothing — read its errors, fix the cause, patch again.' },
  { name: 'wf_validate', label: 'Workflow validate', parameters: object({}),
    description: 'Judge the current revision again (the lane loader and the authoring lint) and list the review items.' },
  { name: 'wf_simulate', label: 'Workflow simulate', parameters: object({ scenario: text(200), auto: { type: 'boolean' } }),
    description: 'Simulate the current revision through the real execution driver with stub steps (no script ever runs): one ' +
      'scenario ("tests/<name>.yaml") or all of them, plus the generated ones unless auto is false.' },
  { name: 'wf_test_upsert', label: 'Workflow test scenario',
    parameters: object({ base_rev: { type: 'integer', minimum: 1 }, name: text(64), yaml: text(64 * 1024), note: text(500) },
      ['base_rev', 'name', 'yaml']),
    description: 'Write the test scenario tests/<name>.yaml (created or replaced) through the same checked patch as wf_apply_patch.' },
];

type Ui = { input(title: string, placeholder?: string, options?: { signal?: AbortSignal }): Promise<string | undefined>; notify(message: string, type?: string): void };
type Pi = {
  registerTool(tool: Record<string, unknown>): void;
  getActiveTools(): string[];
  on(event: string, handler: (event: unknown, ctx: { ui: Ui }) => void): void;
};

export default function (pi: Pi) {
  const nonce = process.env.PF_WORKFLOW_AUTHOR_NONCE;
  if (!nonce) throw new Error('Missing workflow-author launch configuration.');
  for (const tool of tools) {
    pi.registerTool({
      ...tool,
      executionMode: 'sequential',
      async execute(_id: string, args: unknown, signal: AbortSignal | undefined, _update: unknown, ctx: { ui: Ui }) {
        const reply = await ctx.ui.input(bridge, JSON.stringify({ tool: tool.name, args }), { signal });
        if (reply === undefined) throw new Error('The workflow editor did not answer.');
        let result: { ok?: unknown; text?: unknown; error?: unknown; details?: unknown };
        try { result = JSON.parse(reply); } catch { throw new Error('The workflow editor answered with something unreadable.'); }
        if (result.ok !== true || typeof result.text !== 'string') {
          throw new Error(typeof result.error === 'string' ? result.error : 'The workflow editor refused the call.');
        }
        return { content: [{ type: 'text', text: result.text }], details: result.details ?? {} };
      },
    });
  }
  pi.on('session_start', (_event, ctx) => {
    ctx.ui.notify(JSON.stringify({ polyforgeExtension: 'workflow-author', nonce, tools: pi.getActiveTools() }), 'info');
  });
}
