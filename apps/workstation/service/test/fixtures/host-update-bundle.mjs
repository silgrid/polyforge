#!/usr/bin/env node
// A stand-in for the Bundle bootstrap (/opt/polyforge/bootstrap/bootloader, an executable) in host-update.test.ts. `upgrade <version>`
// notes how it ran (argv, pid, session, environment names) in <state>/fake-bundle-calls.jsonl, waits for
// <state>/fake-bundle-go when <state>/fake-bundle.json says `wait`, then prints that file's `stdout` as its one JSON line,
// writes its `stderr` line and exits with its `exit`, as the real command answers.
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const state = process.env.PF_STATION_STATE;
const [command, version] = process.argv.slice(2);
// /proc/<pid>/stat after the name: state, ppid, pgrp, session.
const stat = readFileSync('/proc/self/stat', 'utf8');
const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
appendFileSync(join(state, 'fake-bundle-calls.jsonl'), `${JSON.stringify({
  argv: [command, version], pid: process.pid, session: Number(fields[3]), env: Object.keys(process.env).sort(),
})}\n`);
const plan = () => JSON.parse(readFileSync(join(state, 'fake-bundle.json'), 'utf8'));
if (plan().wait) while (!existsSync(join(state, 'fake-bundle-go'))) await delay(25);
const { stdout, stderr, exit = 0 } = plan();
if (stderr) process.stderr.write(`${stderr}\n`);
if (stdout !== undefined) process.stdout.write(`${typeof stdout === 'string' ? stdout : JSON.stringify(stdout)}\n`);
process.exitCode = exit;
