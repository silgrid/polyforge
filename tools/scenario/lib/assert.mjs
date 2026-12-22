import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

function matching(rows, filter) {
  const fields = Object.entries(filter);
  return rows.filter(row => fields.every(([name, value]) => row[name] === value));
}

export function assertions(repo, items) {
  function item(wi) {
    assert.ok(Object.hasOwn(items, wi), `${wi}: no artifacts`);
    return items[wi];
  }
  return {
    run(wi) {
      const { run } = item(wi);
      return {
        status(expected) {
          assert.equal(run.status, expected, `${wi}: run status`);
        },
        head() {
          assert.ok(run.head, `${wi}: no run head`);
          return run.head;
        },
      };
    },
    evidence(wi, filter = {}) {
      const rows = matching(item(wi).evidence, filter);
      const label = `${wi}: evidence ${JSON.stringify(filter)}`;
      return {
        one() {
          assert.equal(rows.length, 1, `${label}: expected one, found ${rows.length}`);
          assert.ok(rows[0].id, `${label}: missing id`);
          return rows[0];
        },
        atLeast(n) {
          assert.ok(rows.length >= n, `${label}: expected at least ${n}, found ${rows.length}`);
        },
      };
    },
    ledger(wi) {
      return {
        decision(filter) {
          const decisions = matching(item(wi).ledger, { ...filter, kind: 'Decision' });
          const label = `${wi}: decision ${JSON.stringify(filter)}`;
          assert.ok(decisions.length, `${label} not found`);
          return {
            cites(ids) {
              // All references must belong to one decision, not the union of several rounds.
              assert.ok(decisions.some(row => Array.isArray(row.evidence) && ids.every(id => row.evidence.includes(id))),
                `${label} did not cite ${JSON.stringify(ids)}`);
            },
          };
        },
      };
    },
    followups(wi, filter = {}) {
      const rows = matching(item(wi).followups ?? [], filter);
      const label = `${wi}: followups ${JSON.stringify(filter)}`;
      return {
        one() {
          assert.equal(rows.length, 1, `${label}: expected one, found ${rows.length}`);
          return rows[0];
        },
      };
    },
    git: {
      branch(name) {
        return {
          contains(head) {
            const result = spawnSync('git', ['merge-base', '--is-ancestor', head, `refs/heads/${name}`], {
              cwd: repo, encoding: 'utf8', env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1' },
            });
            if (result.error) throw result.error;
            assert.equal(result.status, 0, `${name} does not contain ${head}: ${result.stderr}`);
          },
        };
      },
    },
    hub: {
      comments(wi) {
        const { comments } = item(wi);
        return {
          unique(field) {
            assert.ok(comments.length, `${wi}: no decision comments`);
            const seen = new Set();
            for (const row of comments) {
              const value = row[field];
              assert.ok(value != null, `${wi}: missing ${field}`);
              assert.ok(!seen.has(value), `${wi}: duplicate ${field}=${value}`);
              seen.add(value);
            }
          },
        };
      },
    },
  };
}
