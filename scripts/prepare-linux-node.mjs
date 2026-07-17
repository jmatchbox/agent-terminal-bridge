import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  access,
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const NODE_VERSION = '24.18.0';
const LINUX_X64_ARCHIVE = `node-v${NODE_VERSION}-linux-x64.tar.xz`;
const LINUX_X64_SHA256 = '55aa7153f9d88f28d765fcdad5ae6945b5c0f98a36881703817e4c450fa76742';
const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const repositoryRoot = path.resolve(scriptDirectory, '..');

export async function prepareLinuxNodeRuntime() {
  const runtimeRoot = path.join(repositoryRoot, 'build', 'node-runtime');
  const archivePath = path.join(runtimeRoot, LINUX_X64_ARCHIVE);
  const extractionRoot = path.join(runtimeRoot, `node-v${NODE_VERSION}-linux-x64`);
  const executablePath = path.join(extractionRoot, 'bin', 'node');
  await mkdir(runtimeRoot, { recursive: true });

  if (!(await isVerifiedFile(archivePath))) {
    await downloadVerifiedArchive(archivePath);
  }
  if (!(await isLinuxX64Executable(executablePath))) {
    await rm(extractionRoot, { recursive: true, force: true });
    run('tar', [
      '-xJf',
      archivePath,
      '-C',
      runtimeRoot,
      `node-v${NODE_VERSION}-linux-x64/bin/node`,
    ]);
  }
  if (!(await isLinuxX64Executable(executablePath))) {
    throw new Error('Extracted Node.js runtime is not a Linux x64 ELF executable.');
  }
  return executablePath;
}

async function downloadVerifiedArchive(archivePath) {
  const url = `https://nodejs.org/dist/v${NODE_VERSION}/${LINUX_X64_ARCHIVE}`;
  const temporaryPath = `${archivePath}.${process.pid}.tmp`;
  await rm(temporaryPath, { force: true });
  process.stderr.write(`Downloading ${url}\n`);
  const response = await fetch(url, { redirect: 'error' });
  if (!response.ok) {
    throw new Error(`Node.js runtime download failed with HTTP ${String(response.status)}.`);
  }
  await writeFile(temporaryPath, Buffer.from(await response.arrayBuffer()), { flag: 'wx' });
  if (!(await isVerifiedFile(temporaryPath))) {
    await rm(temporaryPath, { force: true });
    throw new Error('Downloaded Node.js Linux runtime failed SHA-256 verification.');
  }
  await rename(temporaryPath, archivePath);
}

async function isVerifiedFile(filePath) {
  try {
    await access(filePath);
    const digest = createHash('sha256').update(await readFile(filePath)).digest('hex');
    return digest === LINUX_X64_SHA256;
  } catch {
    return false;
  }
}

async function isLinuxX64Executable(filePath) {
  try {
    const content = await readFile(filePath);
    return content.length > 20 &&
      content[0] === 0x7f &&
      content[1] === 0x45 &&
      content[2] === 0x4c &&
      content[3] === 0x46 &&
      content[4] === 2 &&
      content[5] === 1 &&
      content[18] === 0x3e &&
      content[19] === 0;
  } catch {
    return false;
  }
}

function run(command, arguments_) {
  const result = spawnSync(command, arguments_, {
    cwd: repositoryRoot,
    stdio: 'inherit',
    shell: false,
    windowsHide: true,
  });
  if (result.error !== undefined) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(`${command} failed with exit code ${String(result.status)}.`);
  }
}

if (process.argv[1] !== undefined &&
    path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.stdout.write(`${await prepareLinuxNodeRuntime()}\n`);
}
