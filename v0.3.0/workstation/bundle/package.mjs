import { execFileSync } from 'node:child_process';
import { createHash, createPrivateKey, sign } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const service = fileURLToPath(new URL('../service/', import.meta.url));
const machines = new Map([['amd64', 62], ['arm64', 183]]);
const versionPattern = /^v?(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const entryName = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
const webAsset = /\.(?:avif|css|gif|ico|jpe?g|js|json|mjs|otf|png|svg|ttf|wasm|webp|woff2?)$/;
// pf's routing skill ships inside the station tree: the image's Bundle runtime extracts only bin/, station/, web/ and
// workflows/, and the station links station/skills/polyforge into the harnesses' skill directories (session-skills.ts).
const skillPrefix = 'station/skills/polyforge';

// Use the bytes written into bin/pf to validate the digest, including on a cross-arch host.
const zipWriter = String.raw`
import hashlib, json, os, stat, struct, sys, zipfile

output, machine, expected_digest = sys.argv[1:]
with zipfile.ZipFile(output, 'x', allowZip64=False) as archive:
    for path, name, mode in json.load(sys.stdin):
        info = zipfile.ZipInfo(name)
        info.compress_type = zipfile.ZIP_DEFLATED
        info.create_system = 3
        info.external_attr = (stat.S_IFREG | mode) << 16
        with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as source:
            if not stat.S_ISREG(os.fstat(source.fileno()).st_mode):
                sys.exit(f'Expected a regular file for {name}.')
            digest = None
            with archive.open(info, 'w') as dest:
                if name == 'bin/pf':
                    header = source.read(64)
                    if (len(header) != 64 or header[:7] != b'\x7fELF\x02\x01\x01' or header[7] not in (0, 3)
                        or struct.unpack_from('<H', header, 16)[0] not in (2, 3)
                        or struct.unpack_from('<HI', header, 18) != (int(machine), 1)):
                        sys.exit('pf must be a 64-bit Linux ELF executable for the requested architecture.')
                    digest = hashlib.sha256(header)
                    dest.write(header)
                while chunk := source.read(1024 * 1024):
                    if digest is not None:
                        digest.update(chunk)
                    dest.write(chunk)
            if digest is not None and digest.hexdigest() != expected_digest:
                sys.exit('pf SHA-256 does not match the pinned digest.')
`;

async function directory(path) {
  if (!(await lstat(path)).isDirectory()) throw new Error(`Expected a directory: ${path}`);
  return realpath(path);
}

async function fileEntry(path, name, mode) {
  const stat = await lstat(path);
  if (!stat.isFile()) throw new Error(`Expected a regular file: ${path}`);
  return [path, name, mode ?? (stat.mode & 0o111 ? 0o755 : 0o644)];
}

async function tree(root, prefix, allowedFile) {
  const entries = [];
  async function walk(dir, parent) {
    for (const item of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, item.name);
      const name = `${parent}/${item.name}`;
      if (!entryName.test(item.name)) throw new Error(`Unexpected bundle input: ${path}`);
      if (item.isDirectory()) await walk(path, name);
      else {
        if (allowedFile && !allowedFile.test(item.name)) throw new Error(`Unexpected bundle input: ${path}`);
        entries.push(await fileEntry(path, name, allowedFile ? 0o644 : undefined));
      }
    }
  }
  await walk(root, prefix);
  return entries;
}

// The station's Pi extensions (pi-extensions/PROTOCOL.md), loaded with `pi -e` by native sessions: the whole tree
// but its tests, as TypeScript sources and the license/protocol notes. Anything else there is refused, so a module an
// extension imports cannot be left out silently.
async function piExtensionEntries() {
  const entries = [];
  async function walk(dir, parent) {
    for (const item of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, item.name);
      if (!entryName.test(item.name)) throw new Error(`Unexpected bundle input: ${path}`);
      if (item.isDirectory()) {
        if (item.name !== 'test') await walk(path, `${parent}/${item.name}`);
      } else if (/\.(?:test|spec)\.ts$/.test(item.name)) {
        continue;
      } else if (/\.(?:ts|md)$/.test(item.name) && !/\.d\.ts$/.test(item.name)) {
        entries.push(await fileEntry(path, `${parent}/${item.name}`, 0o644));
      } else {
        throw new Error(`Unexpected bundle input: ${path}`);
      }
    }
  }
  await walk(await directory(join(service, 'pi-extensions')), 'station/pi-extensions');
  return entries;
}

async function stationEntries() {
  const entries = [await fileEntry(join(service, 'package.json'), 'station/package.json', 0o644)];
  for (const [subdir, pattern] of [['', /\.ts$/], ['adapters', /\.(?:ts|mjs|py)$/]]) {
    const dir = await directory(join(service, subdir));
    for (const name of await readdir(dir)) {
      if (entryName.test(name) && pattern.test(name) && !/\.(?:test|spec|d)\.ts$/.test(name)) {
        const dest = subdir ? `station/${subdir}/${name}` : `station/${name}`;
        entries.push(await fileEntry(join(dir, name), dest, 0o644));
      }
    }
  }
  entries.push(...await piExtensionEntries());
  for (const name of ['src.ts', 'adapters/pi.ts', 'adapters/claude.ts', 'pi-extensions/bg-tasks/index.ts', 'pi-extensions/subagents/index.ts']) {
    if (!entries.some(entry => entry[1] === `station/${name}`)) throw new Error(`Missing production service file: ${name}`);
  }
  return entries;
}

async function signingKey() {
  const parts = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 8192) throw new Error('Ed25519 private key input is too large.');
    parts.push(chunk);
  }
  let key;
  try { key = createPrivateKey(Buffer.concat(parts)); }
  catch { throw new Error('Expected an Ed25519 private key PEM on standard input.'); }
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('Expected an Ed25519 private key PEM on standard input.');
  return key;
}

function contains(root, path) {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
}

async function main(args) {
  if (args.length !== 7 || args.some(arg => !arg)) {
    throw new Error('Usage: node package.mjs VERSION CHANNEL ARCH PF_ARTIFACT_DIR PF_SHA256 WEB_DIR OUTPUT_ROOT < PRIVATE_KEY_PEM');
  }
  const [version, channel, arch, artifactDir, pfDigest, webDir, outputRoot] = args;
  const match = versionPattern.exec(version);
  if (!match || version.length > 128 || match[1]?.split('.').some(part => /^0[0-9]+$/.test(part))) {
    throw new Error('Expected an exact SemVer with an optional v prefix.');
  }
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(channel)) throw new Error('Invalid release channel.');
  if (!machines.has(arch)) throw new Error('Expected architecture arm64 or amd64.');
  if (!/^[a-f0-9]{64}$/.test(pfDigest)) throw new Error('Expected a pinned lowercase SHA-256 for pf.');

  const artifact = await directory(resolve(artifactDir));
  const workflows = await directory(join(artifact, 'workflows'));
  const web = await directory(resolve(webDir));
  const pf = await fileEntry(join(artifact, 'pf'), 'bin/pf', 0o755);
  const webIndex = await fileEntry(join(web, 'index.html'), 'web/index.html', 0o644);
  const webEntries = await tree(await directory(join(web, 'assets')), 'web/assets', webAsset);
  if (!(await lstat(webIndex[0])).size || !webEntries.some(entry => /\.m?js$/.test(entry[1]))) {
    throw new Error('Expected a built web index.html and JavaScript assets.');
  }
  const workflowEntries = await tree(workflows, 'workflows');
  if (!workflowEntries.some(entry => /^workflows\/[^/]+\/workflow\.yaml$/.test(entry[1]))) {
    throw new Error('Expected at least one workflows/<lane>/workflow.yaml file.');
  }
  // skills/polyforge comes from the commit that built pf, like workflows/.
  let skillEntries;
  try { skillEntries = await tree(await directory(join(artifact, 'skills', 'polyforge')), skillPrefix); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    skillEntries = [];
  }
  if (!skillEntries.some(entry => entry[1] === `${skillPrefix}/SKILL.md`)) {
    throw new Error('Expected skills/polyforge/SKILL.md in the pf artifact, from the commit that built pf.');
  }
  const entries = [pf, ...await stationEntries(), webIndex, ...webEntries, ...workflowEntries, ...skillEntries];
  entries.sort((a, b) => a[1] < b[1] ? -1 : Number(a[1] > b[1]));
  const key = await signingKey();

  await mkdir(resolve(outputRoot), { recursive: true });
  const root = await directory(resolve(outputRoot));
  const channelDir = join(root, channel);
  if ([artifact, web, service].some(input => contains(input, channelDir))) {
    throw new Error('The release channel directory must be outside the bundle inputs.');
  }
  await mkdir(channelDir, { recursive: true });
  await directory(channelDir);
  const dest = join(channelDir, arch);
  if (await lstat(dest).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  })) throw new Error(`Bundle output already exists: ${dest}`);

  const staging = await mkdtemp(join(channelDir, '.bundle-'));
  try {
    const archive = `bundle-${version}-${arch}.zip`;
    const zip = join(staging, archive);
    try {
      execFileSync('python3', ['-I', '-c', zipWriter, zip, String(machines.get(arch)), pfDigest], {
        input: JSON.stringify(entries), encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      throw new Error(error.stderr?.trim() || `Could not build the ZIP: ${error.message}`);
    }
    const hash = createHash('sha256');
    let size = 0;
    for await (const chunk of createReadStream(zip)) {
      hash.update(chunk);
      size += chunk.length;
    }
    const bytes = Buffer.from(JSON.stringify({ version, platform: `linux/${arch}`, archive, sha256: hash.digest('hex'), size }, null, 2) + '\n');
    const files = [join(staging, 'manifest.json'), join(staging, 'manifest.sig'), zip];
    await writeFile(files[0], bytes);
    await writeFile(files[1], sign(null, bytes, key));
    await Promise.all(files.map(path => chmod(path, 0o644)));
    await chmod(staging, 0o755);
    await rename(staging, dest);
    console.log(dest);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
