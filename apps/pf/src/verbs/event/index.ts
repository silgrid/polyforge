import {
  EVENT_DATA_MAX_BYTES,
  EVENT_TOPIC_MAX_LENGTH,
  normalizeEventTopic,
  socket,
  type EventSendResult,
} from '@polyforge/contract';
import { stationClient } from '@polyforge/execution';
import { parseCommandArgs, subFlags, type CliContext, type Verb } from '../../kernel/index.ts';
import { finishRead } from '../../render/index.ts';
import { withAutomationRun, withStationSession } from '../../transport/index.ts';

function parseEventData(raw: string): unknown {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('event send: --data must be valid JSON');
  }
  if (Buffer.byteLength(JSON.stringify(parsed), 'utf8') > EVENT_DATA_MAX_BYTES) {
    throw new Error('event send: --data exceeds 16 KB');
  }
  return parsed;
}

function renderEventSend(cli: CliContext, result: EventSendResult): void {
  if (result.mode === 'trial' || result.mode === 'draft') {
    cli.stdout.write(`trial event ${result.topic} ${result.id}${result.deduped ? ' (seen)' : ''}\n`);
    return;
  }
  if (result.deduped) {
    cli.stdout.write(`deduped ${result.topic} ${result.id}\n`);
    return;
  }
  const suffix = result.noListener ? ' (no listener)' : '';
  cli.stdout.write(`sent ${result.eventId ?? ''} ${result.topic} ${result.id}${suffix}\n`);
}

const eventVerb: Verb = {
  usage: 'pf event send [--topic <name>] --id <id> --title <text> [--data <json>]',
  setup() {},
  async run(cli, _fs, args) {
    if (args.length === 0) throw new Error('event: expected send');
    const [sub, ...rest] = args as [string, ...string[]];
    if (sub !== 'send') throw new Error(`event: unknown action ${JSON.stringify(sub)} (expected send)`);
    const f = subFlags(cli, 'event send');
    const topicFlag = f.string('topic', '', `event topic (default: default; [A-Za-z0-9._-], max ${EVENT_TOPIC_MAX_LENGTH} chars)`);
    const idFlag = f.string('id', '', 'deduplication id within the topic');
    const titleFlag = f.string('title', '', 'short human-readable event title');
    const dataFlag = f.string('data', '', 'optional JSON payload (at most 16 KB)');
    const left = parseCommandArgs(f, rest);
    if (left.length !== 0) throw new Error('event send: no positional arguments');

    const topic = normalizeEventTopic(topicFlag.value);
    if (!topic) {
      throw new Error(`event send: invalid --topic (use letters, digits, ., _, -, max ${EVENT_TOPIC_MAX_LENGTH} chars)`);
    }
    const id = idFlag.value.trim();
    if (!id) throw new Error('event send: --id is required');
    const title = titleFlag.value.trim();
    if (!title) throw new Error('event send: --title is required');
    const hasData = f.changed('data') || dataFlag.value !== '';
    const data = hasData ? parseEventData(dataFlag.value) : undefined;

    const base = cli.engineFor(cli.explicitProfile(), cli.hostSocket());
    const transport = withAutomationRun(withStationSession(base, cli.env), cli.env);
    const raw = await stationClient(transport)(socket.eventSend, {
      body: {
        topic,
        id,
        title,
        ...(hasData && { data }),
      },
    });
    finishRead(cli, raw, JSON.parse, (res: EventSendResult) => renderEventSend(cli, res));
  },
};

export const verbs: Record<string, Verb> = { event: eventVerb };
