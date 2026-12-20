export type WorkflowModels = { host: readonly string[]; project?: readonly string[]; steps?: Readonly<Record<string, readonly string[]>>; error?: string };
