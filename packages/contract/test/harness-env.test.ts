// carries: packages/contract/src/harness-env.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { secretLikeName } from '../src/harness-env.ts';

test('a variable name that looks like a secret, in any case, is the one kept masked', { timeout: 5_000 }, () => {
  for (const name of ['ANTHROPIC_AUTH_TOKEN', 'OPENAI_API_KEY', 'github_token', 'MyKey', 'CLIENT_SECRET', 'DB_PASSWORD', 'SMTP_PASSWD',
    'GOOGLE_APPLICATION_CREDENTIALS', 'Credential_File', 'BASIC_AUTH', 'OAuth_Client']) {
    assert.equal(secretLikeName(name), true, name);
  }
  for (const name of ['CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS', 'ENABLE_TOOL_SEARCH', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC',
    'HTTPS_PROXY', 'NO_PROXY', 'EDITOR', 'LANG']) {
    assert.equal(secretLikeName(name), false, name);
  }
});
