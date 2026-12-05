// host.ts — the doctor's Host-level probe rows (polyforge#286 dev.29 C8;
// Go: internal/polyforge/cli/doctor_build.go, doctor_python.go,
// python.go, doctor_devnull.go, doctor_audit_tools.go).
//
//   - "pf build": the version the binary carries and, for a
//     development-channel build, the commit it was cut from; always pass.
//   - "python3": the interpreter the step scripts run under (`[daemon]
//     python`, else python3 on this shell's PATH) resolves and is at least
//     3.9 — the rule the station applies at its start.
//   - "null device": /dev/null is still the platform's character device.
//   - "audit tools": the dependency-audit gate's tools on PATH, warn at most.

import { lstatSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { commit, version } from '../../kernel/version.ts';
import { docChAuditTools, docChBuild, docChDevNull, docChPython, type DoctorCheck } from './report.ts';
import { goModeString, PathError } from './gofs.ts';
import { runProc } from './proc.ts';
import { goQuote } from '@polyforge/pf-core/gostd';

// ---- pf build ----------------------------------------------------------------

/** Go buildCheck: the running build's version and, when set, its source commit. */
export function buildCheck(v = version, c = commit): DoctorCheck {
  return { name: docChBuild, status: 'pass', detail: c !== '' ? `${v} from ${c} (development build)` : v };
}

// ---- python3 -------------------------------------------------------------------

/** MinPython: the oldest interpreter the step scripts support. */
export const MinPython: readonly [number, number] = [3, 9];
export const minPythonString = (): string => `${MinPython[0]}.${MinPython[1]}`;
export const PythonSourceConfig = '[daemon] python';
export const PythonSourcePath = 'python3 on PATH';

/** A resolved interpreter (Go PythonInterp). */
export interface PythonInterp {
  path: string;
  version: string;
  source: string;
}

/** A PATH lookup (Go exec.LookPath): the path, or an Error. */
export type LookPath = (name: string) => string | Error;
/** A version question (Go ProbePython): the version text, or an Error. */
export type ProbePython = (path: string) => Promise<string | Error>;

const pythonProbeScript = "import sys; print('%d.%d.%d' % tuple(sys.version_info[:3]))";

/** Go ProbePython: asks the interpreter at path for its version (-I, 10 s bound). */
export function probePythonWith(env: readonly string[], selfPath: string): ProbePython {
  return async (path) => {
    const r = await runProc(path, ['-I', '-c', pythonProbeScript], { dir: '', env, timeoutMs: 10_000, selfPath });
    if (r.err !== '') {
      let msg = r.stderr.trim();
      if (msg === '') msg = r.err;
      return new Error(`${path} does not answer its version: ${msg}`);
    }
    return r.stdout.trim();
  };
}

/** parsePythonVersion: "<major>.<minor>[.<micro>]". */
function parsePythonVersion(v: string): [number, number] | null {
  const parts = v.split('.');
  if (parts.length < 2 || parts.length > 3) return null;
  const nums: number[] = [];
  for (const p of parts) {
    // strconv.Atoi: an optional sign, then decimal digits
    if (!/^[+-]?[0-9]+$/.test(p)) return null;
    const n = Number(p);
    if (!Number.isSafeInteger(n) || n < 0) return null;
    nums.push(n);
  }
  return [nums[0]!, nums[1]!];
}

/** Go ResolvePython: configured ([daemon] python, "" = unset), else python3 on PATH, its version at least MinPython. */
export async function resolvePython(configured: string, lookPath: LookPath, probe: ProbePython): Promise<PythonInterp | Error> {
  const inp: PythonInterp = { path: configured, version: '', source: PythonSourceConfig };
  const remedy = `install Python >= ${minPythonString()}, or point [daemon] python at one (\`pf config set python <absolute path>\`)`;
  if (configured === '') {
    inp.source = PythonSourcePath;
    const p = lookPath('python3');
    if (p instanceof Error) return new Error(`python3 is not on PATH (the workflow step scripts run under it): ${remedy}`);
    inp.path = isAbsolute(p) ? p : resolve(p);
  }
  const v = await probe(inp.path);
  if (v instanceof Error) return new Error(`${inp.source} ${inp.path}: ${v.message}: ${remedy}`);
  inp.version = v;
  const mm = parsePythonVersion(v);
  if (mm === null) return new Error(`${inp.source} ${inp.path} answered ${goQuote(v)}, not a Python version: ${remedy}`);
  const [major, minor] = mm;
  if (major < MinPython[0] || (major === MinPython[0] && minor < MinPython[1])) {
    return new Error(`${inp.source} ${inp.path} is Python ${v}, older than ${minPythonString()} (the workflow step scripts need ${minPythonString()} or newer): ${remedy}`);
  }
  return inp;
}

/** Go pythonCheck: pass naming the interpreter's path, version and source; fail naming why and the remedy. */
export async function pythonCheck(configured: string, lookPath: LookPath, probe: ProbePython): Promise<DoctorCheck> {
  const r = await resolvePython(configured, lookPath, probe);
  if (r instanceof Error) {
    return { name: docChPython, status: 'fail', detail: `${r.message} — the daemon refuses to start without it (PF_PYTHON, the workflow step scripts' interpreter)` };
  }
  return { name: docChPython, status: 'pass', detail: `Python ${r.version} at ${r.path} (${r.source}; the step scripts need >= ${minPythonString()})` };
}

// ---- null device -------------------------------------------------------------------

const devNull = '/dev/null';

/** The platform's null device major and minor number (Linux 1,3; macOS 3,2). */
function nullDeviceNumbers(): [number, number] {
  return process.platform === 'darwin' ? [3, 2] : [1, 3];
}

/** unix.Major / unix.Minor of a device number. */
function majorMinor(rdev: bigint): [number, number] {
  if (process.platform === 'darwin') return [Number((rdev >> 24n) & 0xffn), Number(rdev & 0xffffffn)];
  const major = ((rdev & 0x00000000000fff00n) >> 8n) | ((rdev & 0xfffff00000000000n) >> 32n);
  const minor = (rdev & 0x00000000000000ffn) | ((rdev & 0x00000ffffff00000n) >> 12n);
  return [Number(major), Number(minor)];
}

/** Go describeNonDevice: what a path that is no character device is. */
function describeNonDevice(st: { mode: number; size: number; isFile(): boolean; isSymbolicLink(): boolean; isDirectory(): boolean; isBlockDevice(): boolean }): string {
  if (st.isFile()) return `a regular file of ${st.size} bytes (mode ${goModeString(st.mode, true)})`;
  if (st.isSymbolicLink()) return 'a symlink';
  if (st.isDirectory()) return 'a directory';
  if (st.isBlockDevice()) return 'a block device';
  return `a special file (mode ${goModeString(st.mode)})`;
}

/** Go devNullCheck: whether path is the platform's null device. */
export function devNullCheck(path: string): DoctorCheck {
  const c: DoctorCheck = { name: docChDevNull, status: '', detail: '' };
  const [wantMaj, wantMin] = nullDeviceNumbers();
  const fix = ` — restore it as root: mknod -m 666 ${devNull}.new c ${wantMaj} ${wantMin} && mv -f ${devNull}.new ${devNull} (until then every 2>${devNull} redirect writes into it and git calls that read it as config fail)`;
  let st;
  try {
    st = lstatSync(path, { bigint: true });
  } catch (e) {
    c.status = 'fail';
    c.detail = `${path} cannot be read: ${new PathError('lstat', path, e).message}` + fix;
    return c;
  }
  if (!st.isCharacterDevice()) {
    const small = { mode: Number(st.mode), size: Number(st.size), isFile: () => st.isFile(), isSymbolicLink: () => st.isSymbolicLink(), isDirectory: () => st.isDirectory(), isBlockDevice: () => st.isBlockDevice() };
    c.status = 'fail';
    c.detail = `${path} is ${describeNonDevice(small)}, not the character device ${wantMaj},${wantMin}` + fix;
    return c;
  }
  const [maj, mnr] = majorMinor(st.rdev);
  if (maj !== wantMaj || mnr !== wantMin) {
    c.status = 'fail';
    c.detail = `${path} is the character device ${maj},${mnr}, not the null device ${wantMaj},${wantMin}` + fix;
    return c;
  }
  c.status = 'pass';
  c.detail = `${path} is the character device ${maj},${mnr}`;
  return c;
}

// ---- audit tools ---------------------------------------------------------------------

/** auditToolOrder keeps the report's tool list stable. */
const auditToolOrder = ['npm', 'govulncheck'];
/** how a missing audit tool is installed (the govulncheck pin matches docs/install.md) */
const auditToolHints: Record<string, string> = {
  npm: 'install Node.js with npm (macOS: brew install node  |  Linux: apt install nodejs npm)',
  govulncheck: 'go install golang.org/x/vuln/cmd/govulncheck@v1.10.0 (then put $(go env GOPATH)/bin on PATH)',
};

/** Go auditToolsCheck: the audit tools' presence on PATH, warn at most. */
export function auditToolsCheck(lookPath: LookPath): DoctorCheck {
  const missing: string[] = [];
  for (const tool of auditToolOrder) {
    if (lookPath(tool) instanceof Error) missing.push(`${tool} — ${auditToolHints[tool]}`);
  }
  if (missing.length === 0) {
    return { name: docChAuditTools, status: 'pass', detail: "the dependency-audit gate's tools are on PATH: " + auditToolOrder.join(', ') };
  }
  return {
    name: docChAuditTools,
    status: 'warn',
    detail: "missing (the full-tier bar's dependency audit fails closed without it; the doctor never installs anything): " + missing.join('; '),
  };
}
