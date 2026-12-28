/** Takes the parameters of Claude Code's AskUserQuestion; the host shows both with the same card. */

import type { PiApi } from '../common.ts';

export function registerAskQuestion(pi: PiApi): void {
  if (process.env.PF_ACTOR === 'butler') return;
  // An operator extension with a tool of this name would make Pi exit on the conflict.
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
          type: 'array', minItems: 1, description: 'The questions, shown together on one card.',
          items: {
            type: 'object',
            properties: {
              question: { type: 'string', description: 'The whole question.' },
              header: { type: 'string', description: "A very short label for the question's tab." },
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
      const questions = params.questions as { question: string }[];
      // The host turns this one input into a card (piQuestions in ../../pi-extensions.ts).
      const reply = await ctx.ui.input('', JSON.stringify({ polyforgeQuestions: questions }), { signal });
      const answers = reply === undefined ? undefined : JSON.parse(reply) as string[];
      return { content: [{ type: 'text', text: answers
        ? questions.map(({ question }, index) => `"${question}" = "${answers[index]}"`).join('\n') : 'The user did not answer.' }] };
    },
  }));
}
