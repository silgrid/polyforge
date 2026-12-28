import type { Verb } from '../../kernel/command.ts';
import { doctorVerb } from './verb.ts';

export const verbs: Record<string, Verb> = { doctor: doctorVerb };
