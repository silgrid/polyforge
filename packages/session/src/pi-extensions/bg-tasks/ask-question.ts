/**
 * ask_question: the user's answers to the model's questions, one card after the other. It takes the parameters of
 * Claude Code's AskUserQuestion, and its cards and answers must read as the host's for that tool (adapters/claude.ts).
 */

import type { PiApi, PiContext } from '../common.ts';

interface Question {
  question: string;
  header?: string;
  options: { label: string; description?: string }[];
  multiSelect?: boolean;
}

const other = '其他…';

/** The user's answer, or undefined when the card was dismissed. */
async function ask(question: Question, ui: PiContext['ui'], signal: AbortSignal | undefined): Promise<string | undefined> {
  const title = question.header ? `${question.header}: ${question.question}` : question.question;
  const options = new Map(question.options.map(({ label, description }) => [description ? `${label} — ${description}` : label, label]));
  if (question.multiSelect) {
    const typed = await ui.input([title, ...options.keys()].join('\n'), '可选多项，用逗号分隔', { signal });
    return typed?.split(/[,，]/).map(item => item.trim()).filter(Boolean).join(', ');
  }
  const picked = await ui.select(title, [...options.keys(), other], { signal });
  if (picked === other) return (await ui.input(title, '输入你的回答', { signal }))?.trim();
  return picked && options.get(picked);
}

export function registerAskQuestion(pi: PiApi): void {
  // A card would hold a ticket butler's whole work item where the to-do list does not show it.
  if (process.env.PF_ACTOR === 'butler') return;
  // At load, an operator extension with a tool of this name would make Pi exit on the conflict.
  pi.on('session_start', () => pi.registerTool({
    name: 'ask_question',
    label: 'Ask the user',
    description: 'Ask the user one or more questions and wait for the answers. Use it for a decision or an authorization only the user can give, then go on with the answer in the same turn. The user can always choose to type an answer of their own, so add no "other" option.',
    promptSnippet: 'Ask the user for a decision or an authorization',
    executionMode: 'sequential',
    parameters: {
      type: 'object',
      properties: {
        questions: {
          type: 'array', minItems: 1, description: 'The questions, asked one after the other.',
          items: {
            type: 'object',
            properties: {
              question: { type: 'string', description: 'The whole question.' },
              header: { type: 'string', description: 'A very short label shown before the question.' },
              options: {
                type: 'array', minItems: 1, description: 'The answers to choose from.',
                items: {
                  type: 'object',
                  properties: {
                    label: { type: 'string', description: 'The answer, in a few words.' },
                    description: { type: 'string', description: 'What choosing it means.' },
                  },
                  required: ['label'],
                },
              },
              multiSelect: { type: 'boolean', description: 'Whether several options may be chosen. Default: false.' },
            },
            required: ['question', 'options'],
          },
        },
      },
      required: ['questions'],
      additionalProperties: false,
    },
    async execute(_id, params, signal, _onUpdate, ctx) {
      const lines: string[] = [];
      for (const question of params.questions as Question[]) {
        const answer = await ask(question, ctx.ui, signal);
        if (answer === undefined) {
          lines.push(`The user did not answer "${question.question}".`);
          break;
        }
        lines.push(`"${question.question}" = "${answer}"`);
      }
      return { content: [{ type: 'text', text: lines.join('\n') }] };
    },
  }));
}
