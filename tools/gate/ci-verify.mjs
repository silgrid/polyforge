#!/usr/bin/env node
// ci-verify.mjs: pf CI's one job (.github/workflows/pf-ci.yml gate-verify). It reads the commit's comments through the
// GitHub REST API, takes the newest signed gate result whose signature verifies with the pinned key and which is that
// commit's, and passes when the required groups and their signed results satisfy the gate. The gate host posts
// the result only after the push (a comment needs a commit GitHub has), so the job waits for one: it asks every
// --poll seconds for at most --wait seconds, and red is the answer when none came (tools/gate/post.sh re-runs a failed
// job when it posts later). Results that do not verify (unsigned, changed text, another commit's) are skipped and named.
//   node ci-verify.mjs --repo OWNER/NAME --commit SHA [--api URL] [--public-key PEM] [--groups TSV] [--wait S] [--poll S] < TOKEN
// The token (the workflow's read-only GITHUB_TOKEN) comes on stdin, never argv. Exit 0 pass, 1 red, 2 usage.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { requiredGroups, resultsIn, ResultError, verifyResult } from './result.mjs';

const here = dirname(fileURLToPath(import.meta.url));

function parse(argv) {
  const o = { api: process.env.GITHUB_API_URL || 'https://api.github.com', publicKey: join(here, 'release-public.pem'),
    groups: join(here, 'groups.tsv'), wait: 900, poll: 10, repo: '', commit: '' };
  const keys = { '--repo': 'repo', '--commit': 'commit', '--api': 'api', '--public-key': 'publicKey', '--groups': 'groups', '--wait': 'wait', '--poll': 'poll' };
  for (let i = 0; i < argv.length; i += 2) {
    const k = keys[argv[i]];
    if (!k || i + 1 >= argv.length) return null;
    o[k] = ['wait', 'poll'].includes(k) ? Number(argv[i + 1]) : argv[i + 1];
  }
  if (!/^[\w.-]+\/[\w.-]+$/.test(o.repo) || !/^[0-9a-f]{40}$/.test(o.commit) || !(o.wait >= 0) || !(o.poll > 0)) return null;
  return o;
}

async function comments(o, token) {
  const out = [];
  for (let page = 1; page <= 10; page++) {
    const res = await fetch(`${o.api}/repos/${o.repo}/commits/${o.commit}/comments?per_page=100&page=${page}`, {
      headers: { accept: 'application/vnd.github+json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    });
    if (!res.ok) throw new Error(`GitHub answered ${res.status} for the commit's comments`);
    const batch = await res.json();
    out.push(...batch);
    if (batch.length < 100) break;
  }
  return out;
}

/** One look: { verdict: 'pass' | 'fail' | 'none', lines }. */
export async function look(o, token, publicKey, required) {
  const lines = [];
  const all = (await comments(o, token)).flatMap((c) => resultsIn(c.body ?? '').map((text) => ({ text, url: c.html_url ?? '' })));
  for (const { text, url } of all.reverse()) {
    try {
      const r = verifyResult(text, { publicKey, commit: o.commit, required });
      lines.push(`${r.pass ? 'pass' : 'fail'}: ${url}${r.pass ? (r.notApplicable ? ' (G5.compat N/A)' : '') : ` (${r.reason})`}`);
      return { verdict: r.pass ? 'pass' : 'fail', lines };
    } catch (e) {
      if (!(e instanceof ResultError)) throw e;
      lines.push(`skipped ${url}: ${e.message}`);
    }
  }
  return { verdict: 'none', lines };
}

async function main() {
  const o = parse(process.argv.slice(2));
  if (!o) {
    process.stderr.write('usage: node ci-verify.mjs --repo OWNER/NAME --commit SHA [--api URL] [--public-key PEM] [--groups TSV] [--wait S] [--poll S] < TOKEN\n');
    return 2;
  }
  const token = process.stdin.isTTY ? '' : readFileSync(0, 'utf8').trim();
  const publicKey = readFileSync(o.publicKey);
  const required = requiredGroups(readFileSync(o.groups, 'utf8'), false);
  const until = Date.now() + o.wait * 1000;
  for (;;) {
    let r;
    try {
      r = await look(o, token, publicKey, required);
    } catch (e) {
      r = { verdict: 'none', lines: [`asking GitHub failed: ${e.message}`] };
    }
    if (r.verdict !== 'none' || Date.now() >= until) {
      for (const l of r.lines) process.stdout.write(`${l}\n`);
      if (r.verdict === 'pass') { process.stdout.write(`gate-verify: ${o.commit} has an eligible signed gate result\n`); return 0; }
      process.stdout.write(r.verdict === 'fail' ? `gate-verify: ${o.commit}'s signed gate result has failures\n`
        : `gate-verify: no valid signed gate result for ${o.commit} after ${o.wait} s (the gate host posts it: tools/gate/post.sh)\n`);
      return 1;
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(o.poll * 1000, Math.max(0, until - Date.now()))));
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = await main();
