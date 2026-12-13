import { lstatSync } from 'node:fs';
import { commit, version } from '../../version.ts';
import { type DoctorCheck } from './report.ts';
import { goModeString, pathError } from './gofs.ts';

// ---- pf build ----------------------------------------------------------------

/** Go buildCheck: the running build's version and, when set, its source commit. */
export function buildCheck(v = version, c = commit): DoctorCheck {
  return { name: 'pf build', status: 'pass', detail: c !== '' ? `${v} from ${c} (development build)` : v };
}

export type LookPath = (name: string) => string | null;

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
  const c: DoctorCheck = { name: 'null device', status: '', detail: '' };
  const [wantMaj, wantMin] = nullDeviceNumbers();
  const fix = ` — restore it as root: mknod -m 666 ${devNull}.new c ${wantMaj} ${wantMin} && mv -f ${devNull}.new ${devNull} (until then every 2>${devNull} redirect writes into it and git calls that read it as config fail)`;
  let st;
  try {
    st = lstatSync(path, { bigint: true });
  } catch (e) {
    c.status = 'fail';
    c.detail = `${path} cannot be read: ${pathError('lstat', path, e).message}` + fix;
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
/** How a missing audit tool is installed (the govulncheck pin matches docs/install.md); ~/.local/bin is on a host's PATH. */
const auditToolHints: Record<string, string> = {
  npm: 'install Node.js with npm (macOS: brew install node  |  Linux: apt install nodejs npm)',
  govulncheck: 'GOBIN=$HOME/.local/bin go install golang.org/x/vuln/cmd/govulncheck@v1.10.0 (needs Go; ~/.local/bin on PATH)',
};

/** Go auditToolsCheck: the audit tools' presence on PATH, warn at most. */
export function auditToolsCheck(lookPath: LookPath): DoctorCheck {
  const missing: string[] = [];
  for (const tool of auditToolOrder) {
    if (lookPath(tool) === null) missing.push(`${tool} — ${auditToolHints[tool]}`);
  }
  if (missing.length === 0) {
    return { name: 'audit tools', status: 'pass', detail: "the dependency-audit gate's tools are on PATH: " + auditToolOrder.join(', ') };
  }
  return {
    name: 'audit tools',
    status: 'warn',
    detail: "missing (the full-tier bar's dependency audit fails closed without it; the doctor never installs anything): " + missing.join('; '),
  };
}
