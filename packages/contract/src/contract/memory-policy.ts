/** One declared entry; null = the list is not declared. */
export interface PolicyEntry {
  record: string[] | null;
  skip: string[] | null;
}

/** The effective policy of one project. */
export interface MemoryPolicy {
  record: string[];
  skip: string[];
}

const builtinPolicy: { record: readonly string[]; skip: readonly string[] } = Object.freeze({
  record: Object.freeze([
    '踩坑和根因（现象→原因→解法）',
    '代码/git 里看不出来的环境与外部系统事实',
    '所有者的裁决和约定',
  ]),
  skip: Object.freeze([
    '过程流水、step 输出、完整 spec/plan（已在票和 capsule 里）',
    '代码/git 能直接看出来的东西',
    '临时状态',
    '密钥和凭据的值',
  ]),
});

/** The built-in policy (a fresh copy). */
export function defaultMemoryPolicy(): MemoryPolicy {
  return { record: [...builtinPolicy.record], skip: [...builtinPolicy.skip] };
}
