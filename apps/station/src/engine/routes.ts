import { createExecutionRoutes } from '@polyforge/execution';
import { pollEvents } from '../events.ts';
import type { StationServices } from '../services.ts';
import { continueRun, openRun } from './runs.ts';

export const executionRoutes = createExecutionRoutes<StationServices>({ pollEvents, openRun, continueRun });
