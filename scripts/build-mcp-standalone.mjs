import { spawnSync } from 'node:child_process';
import {
  chmod,
  copyFile,
  mkdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { build } from 'esbuild';

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const repositoryRoot = path.resolve(scriptDirectory, '..');
const packageDocument = JSON.parse(
  await readFile(path.join(repositoryRoot, 'package.json'), 'utf8'),
);
const packageVersion = packageDocument.version;
if (typeof packageVersion !== 'string' || packageVersion.length === 0) {
  throw new Error('package.json does not contain a valid version.');
}
const requiredNodeVersion = 'v24.18.0';
if (process.version !== requiredNodeVersion) {
  throw new Error(`Standalone builds require Node.js ${requiredNodeVersion}; current: ${process.version}.`);
}
const options = parseArguments(process.argv.slice(2));
const targetPlatform = options.targetPlatform ?? process.platform;
if (!['win32', 'linux'].includes(targetPlatform) || process.arch !== 'x64') {
  throw new Error(`Unsupported standalone target: ${targetPlatform}-x64`);
}
const targetNodeExecutable = path.resolve(options.nodeExecutable ?? process.execPath);

const executableName = targetPlatform === 'win32' ? 'atb-mcp.exe' : 'atb-mcp';
const outputPath = path.resolve(
  options.outputPath ??
    path.join(repositoryRoot, 'build', 'mcp-standalone', targetPlatform, executableName),
);
const buildDirectory = path.join(repositoryRoot, 'build', 'mcp-sea', targetPlatform);
const bundlePath = path.join(buildDirectory, 'atb-mcp.cjs');
const blobPath = path.join(buildDirectory, 'atb-mcp.blob');
const configPath = path.join(buildDirectory, 'sea-config.json');

await rm(buildDirectory, { recursive: true, force: true });
await mkdir(buildDirectory, { recursive: true });
await mkdir(path.dirname(outputPath), { recursive: true });

await build({
  entryPoints: [path.join(repositoryRoot, 'src', 'mcp', 'main.ts')],
  outfile: bundlePath,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node24',
  sourcemap: false,
  minify: false,
  legalComments: 'none',
  logLevel: 'info',
});

await writeFile(
  configPath,
  `${JSON.stringify({
    main: bundlePath,
    output: blobPath,
    disableExperimentalSEAWarning: true,
    useSnapshot: false,
    useCodeCache: false,
  }, null, 2)}\n`,
  'utf8',
);

run(process.execPath, ['--experimental-sea-config', configPath]);
if (!(await matchesTargetExecutable(targetNodeExecutable, targetPlatform))) {
  throw new Error(`Target Node.js executable is not ${targetPlatform}-x64.`);
}
await copyFile(targetNodeExecutable, outputPath);
if (targetPlatform !== 'win32') {
  await chmod(outputPath, 0o755);
}

const postjectCli = path.join(repositoryRoot, 'node_modules', 'postject', 'dist', 'cli.js');
run(process.execPath, [
  postjectCli,
  outputPath,
  'NODE_SEA_BLOB',
  blobPath,
  '--sentinel-fuse',
  'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2',
]);

if (!(await matchesTargetExecutable(outputPath, targetPlatform))) {
  throw new Error(`Injected output is not ${targetPlatform}-x64.`);
}

if (targetPlatform === process.platform) {
  const smoke = spawnSync(outputPath, ['--version'], {
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
  });
  if (smoke.error !== undefined) {
    throw smoke.error;
  }
  const expectedVersionOutput = `agent-terminal-bridge-mcp ${packageVersion}`;
  if (smoke.status !== 0 || smoke.stdout.trim() !== expectedVersionOutput) {
    throw new Error(
      `Standalone MCP smoke test failed (${String(smoke.status)}): ${smoke.stderr || smoke.stdout}`,
    );
  }

  const transport = new StdioClientTransport({
    command: outputPath,
    stderr: 'pipe',
  });
  const client = new Client({ name: 'atb-standalone-smoke', version: '1.0.0' });
  try {
    await client.connect(transport);
    const tools = await client.listTools();
    if (tools.tools.length !== 5) {
      throw new Error(`Standalone MCP exposed ${String(tools.tools.length)} tools instead of 5.`);
    }
  } finally {
    await client.close();
  }
} else {
  console.log(`Cross-built ${targetPlatform}-x64 executable; runtime smoke test is deferred to that platform.`);
}

console.log(`Standalone MCP executable created: ${outputPath}`);

function parseArguments(arguments_) {
  const options = {};
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index];
    if (argument === '--target-platform' || argument === '--node-executable') {
      const value = arguments_[index + 1];
      if (value === undefined) {
        throw new Error(`Missing value for ${argument}.`);
      }
      if (argument === '--target-platform') {
        options.targetPlatform = value;
      } else {
        options.nodeExecutable = value;
      }
      index += 1;
    } else if (argument?.startsWith('-') === true) {
      throw new Error(`Unknown argument: ${argument}`);
    } else if (options.outputPath === undefined) {
      options.outputPath = argument;
    } else {
      throw new Error('Only one standalone output path may be specified.');
    }
  }
  return options;
}

async function matchesTargetExecutable(filePath, target) {
  try {
    const content = await readFile(filePath);
    if (target === 'linux') {
      return content.length > 20 &&
        content[0] === 0x7f &&
        content[1] === 0x45 &&
        content[2] === 0x4c &&
        content[3] === 0x46 &&
        content[4] === 2 &&
        content[5] === 1 &&
        content[18] === 0x3e &&
        content[19] === 0;
    }
    if (content.length <= 0x40 || content[0] !== 0x4d || content[1] !== 0x5a) {
      return false;
    }
    const peOffset = content.readUInt32LE(0x3c);
    return content.length > peOffset + 6 &&
      content.subarray(peOffset, peOffset + 4).equals(Buffer.from([0x50, 0x45, 0, 0])) &&
      content.readUInt16LE(peOffset + 4) === 0x8664;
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
