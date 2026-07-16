import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmod,
  cp,
  mkdir,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

import { prepareLinuxNodeRuntime } from "./prepare-linux-node.mjs";

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const repositoryRoot = path.resolve(scriptDirectory, "..");
const packageDocument = JSON.parse(
  await readFile(path.join(repositoryRoot, "package.json"), "utf8"),
);
const version = packageDocument.version;
if (typeof version !== "string" || !/^\d+\.\d+\.\d+(?:[-.][0-9A-Za-z.-]+)?$/u.test(version)) {
  throw new Error(`package.json contains an invalid version: ${String(version)}`);
}

const outputArgument = process.argv[2];
const releaseRoot = path.resolve(outputArgument ?? path.join(repositoryRoot, "release"));
const bundleName = `agent-terminal-bridge-${version}-linux`;
const bundleDirectory = path.join(releaseRoot, bundleName);
const archivePath = path.join(releaseRoot, `${bundleName}.tar.gz`);
const hashPath = `${archivePath}.sha256`;
const vsixName = `agent-terminal-bridge-${version}.vsix`;
const vsixPath = path.join(bundleDirectory, vsixName);

function assertBundleOutputPath(targetPath) {
  const resolvedPath = path.resolve(targetPath);
  if (
    path.dirname(resolvedPath) !== releaseRoot ||
    !path.basename(resolvedPath).startsWith(bundleName)
  ) {
    throw new Error(`Refusing to replace an unexpected output path: ${resolvedPath}`);
  }
}

function run(command, arguments_) {
  const result = spawnSync(command, arguments_, {
    cwd: repositoryRoot,
    stdio: "inherit",
    shell: false,
  });
  if (result.error !== undefined) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(`${command} failed with exit code ${String(result.status)}.`);
  }
}

function writeTarString(header, value, offset, length) {
  const encoded = Buffer.from(value, "utf8");
  if (encoded.length > length) {
    throw new Error(`Tar field is too long: ${value}`);
  }
  encoded.copy(header, offset);
}

function writeTarOctal(header, value, offset, length) {
  const encoded = value.toString(8).padStart(length - 1, "0") + "\0";
  writeTarString(header, encoded, offset, length);
}

function createTarHeader(name, size, mode, type, modifiedAt) {
  const header = Buffer.alloc(512);
  writeTarString(header, name, 0, 100);
  writeTarOctal(header, mode, 100, 8);
  writeTarOctal(header, 0, 108, 8);
  writeTarOctal(header, 0, 116, 8);
  writeTarOctal(header, size, 124, 12);
  writeTarOctal(header, modifiedAt, 136, 12);
  header.fill(0x20, 148, 156);
  writeTarString(header, type, 156, 1);
  writeTarString(header, "ustar\0", 257, 6);
  writeTarString(header, "00", 263, 2);
  writeTarString(header, "root", 265, 32);
  writeTarString(header, "root", 297, 32);
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  writeTarString(
    header,
    checksum.toString(8).padStart(6, "0") + "\0 ",
    148,
    8,
  );
  return header;
}

async function createTarGzip(sourceDirectory, rootName) {
  const blocks = [];
  const modifiedAt = Math.floor(Date.now() / 1000);

  async function appendDirectory(directoryPath, archivePath) {
    blocks.push(createTarHeader(`${archivePath}/`, 0, 0o755, "5", modifiedAt));
    const directoryEntries = await readdir(directoryPath, { withFileTypes: true });
    directoryEntries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of directoryEntries) {
      const filePath = path.join(directoryPath, entry.name);
      const entryArchivePath = `${archivePath}/${entry.name}`;
      if (entry.isDirectory()) {
        await appendDirectory(filePath, entryArchivePath);
      } else if (entry.isFile()) {
        const content = await readFile(filePath);
        const executable = entry.name === "install.sh" ||
          entryArchivePath.endsWith("/mcp/atb-mcp");
        const mode = executable ? 0o755 : 0o644;
        blocks.push(
          createTarHeader(entryArchivePath, content.length, mode, "0", modifiedAt),
          content,
        );
        const padding = (512 - (content.length % 512)) % 512;
        if (padding > 0) {
          blocks.push(Buffer.alloc(padding));
        }
      } else {
        throw new Error(`Unsupported Linux bundle entry: ${filePath}`);
      }
    }
  }

  await appendDirectory(sourceDirectory, rootName);
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks), { level: 9 });
}

for (const targetPath of [bundleDirectory, archivePath, hashPath]) {
  assertBundleOutputPath(targetPath);
  await rm(targetPath, { force: true, recursive: true });
}
await mkdir(bundleDirectory, { recursive: true });

const npmEntryPoint = process.env.npm_execpath;
if (npmEntryPoint === undefined || npmEntryPoint.length === 0) {
  throw new Error("Run this builder through npm so npm_execpath is available.");
}
run(process.execPath, [
  npmEntryPoint,
  "exec",
  "--",
  "vsce",
  "package",
  "--skip-license",
  "--no-dependencies",
  "--out",
  vsixPath,
]);

const installerPath = path.join(bundleDirectory, "install.sh");
const installerContent = await readFile(
  path.join(repositoryRoot, "installer", "install.sh"),
  "utf8",
);
await writeFile(installerPath, installerContent.replace(/\r\n?/gu, "\n"), "utf8");
await chmod(installerPath, 0o755);
const mcpRoot = path.join(bundleDirectory, "mcp");
await mkdir(mcpRoot, { recursive: true });
const linuxNodeExecutable = process.platform === "linux"
  ? process.execPath
  : await prepareLinuxNodeRuntime();
run(process.execPath, [
  path.join(repositoryRoot, "scripts", "build-mcp-standalone.mjs"),
  "--target-platform",
  "linux",
  "--node-executable",
  linuxNodeExecutable,
  path.join(mcpRoot, "atb-mcp"),
]);
const skillRoot = path.join(bundleDirectory, "skill");
await mkdir(skillRoot, { recursive: true });
await cp(
  path.join(repositoryRoot, "skills", "agent-terminal-bridge"),
  path.join(skillRoot, "agent-terminal-bridge"),
  { recursive: true },
);

await writeFile(
  archivePath,
  await createTarGzip(bundleDirectory, bundleName),
);
const hash = createHash("sha256")
  .update(await readFile(archivePath))
  .digest("hex");
await writeFile(
  hashPath,
  `${hash}  ${path.basename(archivePath)}\n`,
  "ascii",
);

console.log("");
console.log("Linux installer bundle created:");
console.log(archivePath);
console.log(`SHA-256: ${hash}`);
