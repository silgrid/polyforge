export type LaneErrorCode = 'lane-conflict' | 'lane-name-conflict' | 'lane-running' | 'lane-invalid' | 'lane-not-found' | 'lane-readonly' | 'lane-stale' | 'lane-unavailable';

export class LaneError extends Error {
  readonly code: LaneErrorCode;

  constructor(code: LaneErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'LaneError';
    this.code = code;
  }
}
