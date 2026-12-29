#!/usr/bin/env node
/**
 * 组装发布包：5 个平台 × 2 个变体，每个平台在各自 runner 上构建固定宿主。
 *
 * 变体：
 *   - `with-node`  压缩包里带一份官方 Node 运行时（保留原分发包形态）；
 *   - `self-node`  只带固定宿主 / 代码 / 前端 / 原生组件。
 *
 * 固定入口：`weq-bot`（Windows `weq-bot.exe`）配同目录 `weq-bot.sig`；
 * 所有外部文件由宿主内嵌清单逐字校验，原生组件另经 release manifest 与密封验证。
 * 构建脚本不接触私钥；正式签名由独立的 `scripts/sign-host.mjs` 在受控发布步骤执行。
 *
 * 用法：
 *   node scripts/build-host.mjs --out .release/host/weqbot --version 0.1.3
 *   WEQ_RELEASE_SIGNING_KEY=... node scripts/sign-host.mjs .release/host/weqbot bot
 *   node scripts/build-release.mjs --host-dir .release/host/weqbot --platform linux-x64
 *   node scripts/build-release.mjs --variant self-node --platform linux-x64
 *
 * 未指定 `--host-dir` 时会先构建未签名的宿主；若目录中仍缺 `weq-bot.sig` 则报错，
 * 提示先单独执行签名步骤（不会自动读取私钥）。
 *
 * 环境变量：
 *   WEQBOT_VERSION        等价于 --version
 *   WEQBOT_NODE_VERSION   自带 / 用于打包的 Node 版本，默认 22.23.5
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, copyFile, cp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildBotHost } from './build-host.mjs';
import { verifyHost } from './host-proof.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const PLATFORMS = {
  'win32-x64': { nodeDist: 'win-x64', archive: 'zip' },
  'linux-x64': { nodeDist: 'linux-x64', archive: 'tar.gz' },
  'linux-arm64': { nodeDist: 'linux-arm64', archive: 'tar.gz' },
  'darwin-x64': { nodeDist: 'darwin-x64', archive: 'tar.gz' },
  'darwin-arm64': { nodeDist: 'darwin-arm64', archive: 'tar.gz' },
};

const VARIANTS = {
  'with-node': { withNode: true, suffix: '-with-node' },
  'self-node': { withNode: false, suffix: '' },
};

const DEFAULT_NODE_VERSION = '22.23.5';
const hostTag = `${process.platform}-${process.arch}`;

const argv = process.argv.slice(2);
const has = (flag) => argv.includes(flag);
const opt = (flag) => {
  const i = argv.indexOf(flag);
  return i >= 0 ? argv[i + 1] : undefined;
};

if (has('--help') || has('-h')) {
  const self = await readFile(fileURLToPath(import.meta.url), 'utf8');
  const doc = self.slice(self.indexOf('/**') + 3, self.indexOf('*/'));
  console.log(
    doc
      .split('\n')
      .map((line) => line.replace(/^ \* ?/, ''))
      .join('\n')
      .trim(),
  );
  process.exit(0);
}

const nodeVersion = process.env.WEQBOT_NODE_VERSION ?? DEFAULT_NODE_VERSION;

function selectPlatforms() {
  const raw = opt('--platform');
  const wanted = raw
    ? raw
        .split(',')
        .map((name) => name.trim())
        .filter(Boolean)
    : [hostTag];
  for (const name of wanted) {
    if (!PLATFORMS[name]) {
      throw new Error(`不认识的平台 ${name}；可用：${Object.keys(PLATFORMS).join(' / ')}`);
    }
    if (name !== hostTag) {
      throw new Error(
        `固定 Bot 宿主必须在目标平台构建：当前 ${hostTag}，请求 ${name}；请在对应平台 runner 上执行`,
      );
    }
  }
  return wanted;
}

function selectVariants() {
  const raw = opt('--variant');
  const wanted = raw
    ? raw
        .split(',')
        .map((name) => name.trim())
        .filter(Boolean)
    : Object.keys(VARIANTS);
  for (const name of wanted) {
    if (!VARIANTS[name]) {
      throw new Error(`不认识的变体 ${name}；可用：${Object.keys(VARIANTS).join(' / ')}`);
    }
  }
  return wanted;
}

const outDir = resolve(root, opt('--out') ?? join('dist', 'release'));
const workDir = resolve(root, '.release');
const cacheDir = join(workDir, 'cache');
const defaultHostDir = join(workDir, 'host', 'weqbot');

async function resolveVersion() {
  const raw =
    opt('--version') ??
    process.env.WEQBOT_VERSION ??
    JSON.parse(await readFile(join(root, 'package.json'), 'utf8')).version;
  return String(raw).replace(/^v/, '');
}

const log = (message) => process.stdout.write(`[release] ${message}\n`);

function run(command, args, options = {}) {
  return execFileSync(command, args, { stdio: 'inherit', ...options });
}

function requireTool(name, hint) {
  try {
    execFileSync(process.platform === 'win32' ? 'where' : 'which', [name], { stdio: 'ignore' });
  } catch {
    throw new Error(`缺少命令 ${name}${hint ? `：${hint}` : ''}`);
  }
}

async function sha256File(file) {
  const hash = createHash('sha256');
  hash.update(await readFile(file));
  return hash.digest('hex');
}

async function fetchNodeDist(platform) {
  const spec = PLATFORMS[platform];
  const asset = `node-v${nodeVersion}-${spec.nodeDist}.${spec.archive}`;
  const tarball = join(cacheDir, asset);
  const extracted = join(cacheDir, `node-v${nodeVersion}-${spec.nodeDist}`);
  const binary = spec.nodeDist.startsWith('win') ? 'node.exe' : 'node';

  if (existsSync(join(extracted, binary)) || existsSync(join(extracted, 'bin', binary))) {
    return join(existsSync(join(extracted, binary)) ? extracted : join(extracted, 'bin'), binary);
  }
  await mkdir(cacheDir, { recursive: true });
  if (!existsSync(tarball)) {
    const url = `https://nodejs.org/dist/v${nodeVersion}/${asset}`;
    log(`下载 Node ${nodeVersion}（${spec.nodeDist}）`);
    const response = await fetch(url, { redirect: 'follow' });
    if (!response.ok) throw new Error(`下载失败 ${response.status}：${url}`);
    await writeFile(tarball, Buffer.from(await response.arrayBuffer()));
  }
  if (spec.archive === 'zip') run('unzip', ['-q', '-o', tarball, '-d', cacheDir]);
  else run('tar', ['-xf', tarball, '-C', cacheDir]);
  return join(existsSync(join(extracted, binary)) ? extracted : join(extracted, 'bin'), binary);
}

function launcherText(platform) {
  if (platform.startsWith('win32')) {
    return `@echo off
setlocal
set "DIR=%~dp0"
"%DIR%weq-bot.exe" %*
`;
  }
  return `#!/bin/sh
# WeqBot 固定入口启动器：只执行同目录已签名宿主，不接受外部脚本路径。
set -e
DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
exec "$DIR/weq-bot" "$@"
`;
}

function readmeText(version, platform, variant) {
  const withNode = VARIANTS[variant].withNode;
  return [
    `WeqBot ${version} — ${platform}`,
    '',
    withNode
      ? `固定入口 weq-bot 内置运行时；本包仍附带 Node ${nodeVersion} 兼容原 with-node 分发形态。`
      : '固定入口 weq-bot 单独运行，不依赖系统 Node.js（原 self-node 分发形态保留）。',
    '正式入口只执行固定的 CLI / WebUI / daemon，并校验 weq-bot.sig、组件清单与原生组件证明。',
    '',
    '运行：',
    platform.startsWith('win32') ? '  weqbot.cmd --help' : '  ./weqbot --help',
    platform.startsWith('win32')
      ? '  weqbot.cmd                      启动控制台（浏览器里选账号登录）'
      : '  ./weqbot                        启动控制台（浏览器里选账号登录）',
    platform.startsWith('win32')
      ? '  weqbot.cmd --account <uin>      直接上线某个账号'
      : '  ./weqbot --account <uin>        直接上线某个账号',
    '',
    '这个目录里有什么：',
    `  ${platform.startsWith('win32') ? 'weq-bot.exe' : 'weq-bot'}  固定宿主入口（配 weq-bot.sig）`,
    '  packages/node/src/cli.mjs   CLI（单文件，已打包）',
    '  packages/node/src/daemon.mjs 宿主用的 daemon 入口（无 WebUI）',
    '  webui/dist/                 控制台静态资源',
    `  native/${platform.replace('-', '/')}/nt_helper.node   原生组件`,
    '  native/.installed.json       签名发布清单安装记录',
    '  native/pinned.json           平台摘要版本锚',
    '  config.example.json         配置样例（字段说明见文档）',
    '',
    '请保持这些文件完整；固定入口会拒绝被替换或缺失的组件。',
    '文档：https://devvveq.github.io/WeqBotDocs/',
    '',
  ].join('\n');
}

async function assemble(version, platform, variant, hostDir) {
  const name = `weqbot-${version}-${platform}${VARIANTS[variant].suffix}`;
  const stage = join(workDir, 'stage', name);
  const app = join(stage, 'weqbot');
  await rm(stage, { recursive: true, force: true });
  await mkdir(stage, { recursive: true });
  await cp(hostDir, app, { recursive: true });
  const launcher = join(app, platform.startsWith('win32') ? 'weqbot.cmd' : 'weqbot');
  await writeFile(launcher, launcherText(platform));
  if (!platform.startsWith('win32')) await chmod(launcher, 0o755);

  if (VARIANTS[variant].withNode) {
    const source = await fetchNodeDist(platform);
    const target = join(app, platform.startsWith('win32') ? 'node.exe' : 'node');
    await copyFile(source, target);
    if (!platform.startsWith('win32')) await chmod(target, 0o755);
    const license = join(dirname(dirname(source)), 'LICENSE');
    if (existsSync(license)) await copyFile(license, join(app, 'NODE-LICENSE.txt'));
  }

  await writeFile(join(app, 'README.txt'), readmeText(version, platform, variant));

  const archiveName = `${name}.${PLATFORMS[platform].archive}`;
  const archivePath = join(outDir, archiveName);
  await mkdir(outDir, { recursive: true });
  await rm(archivePath, { force: true });
  if (PLATFORMS[platform].archive === 'zip') {
    run('zip', ['-q', '-r', '-y', archivePath, 'weqbot'], { cwd: stage });
  } else {
    run('tar', ['-czf', archivePath, '-C', stage, 'weqbot']);
  }
  const { size } = await stat(archivePath);
  log(`  ${archiveName.padEnd(52)} ${(size / 1024 / 1024).toFixed(1)} MB`);
  await rm(stage, { recursive: true, force: true });
  return archiveName;
}

export async function buildRelease({
  version,
  platform = hostTag,
  variants = Object.keys(VARIANTS),
  hostDir,
} = {}) {
  if (platform !== hostTag) {
    throw new Error(`固定 Bot 宿主必须在目标平台构建：当前 ${hostTag}，请求 ${platform}`);
  }
  const prepared = hostDir ? resolve(hostDir) : resolve(defaultHostDir);
  if (!hostDir) {
    await buildBotHost({ stageDir: prepared, version });
  }
  const proof = join(prepared, 'weq-bot.sig');
  if (!existsSync(proof)) {
    throw new Error(
      `宿主尚未签名：缺少 ${proof}；请由独立受控步骤运行 scripts/sign-host.mjs，再以 --host-dir 传入`,
    );
  }
  verifyHost(prepared, 'bot');
  const produced = [];
  for (const variant of variants) {
    if (!VARIANTS[variant]) throw new Error(`不认识的变体 ${variant}`);
    produced.push(await assemble(version, platform, variant, prepared));
  }
  return produced;
}

async function main() {
  const version = await resolveVersion();
  const platforms = selectPlatforms();
  const variants = selectVariants();
  const hostDir = opt('--host-dir');

  if (!existsSync(join(root, 'packages', 'webui', 'dist', 'index.html'))) {
    throw new Error('缺 packages/webui/dist —— 先跑 `pnpm build:webui`');
  }
  const missingNative = platforms.filter(
    (platform) => !existsSync(join(root, 'native', ...platform.split('-'), 'nt_helper.node')),
  );
  if (missingNative.length > 0) {
    throw new Error(`缺原生组件：${missingNative.join(', ')} —— 先跑 \`pnpm native:fetch --all\``);
  }
  requireTool('tar');
  if (platforms.some((platform) => PLATFORMS[platform].archive === 'zip')) {
    requireTool('zip', 'Windows 包用 zip 格式；Linux 上 `apt-get install zip`');
  }
  if (variants.includes('with-node') && platforms.some((p) => p.startsWith('win32'))) {
    requireTool('unzip', '解压 Windows 版 Node；Linux 上 `apt-get install unzip`');
  }

  log(`版本 ${version}；平台 ${platforms.join(' / ')}；变体 ${variants.join(' / ')}`);
  log(`Node ${nodeVersion}（with-node 变体兼容保留）`);
  const produced = [];
  for (const platform of platforms) {
    produced.push(
      ...(await buildRelease({ version, platform, variants, ...(hostDir ? { hostDir } : {}) })),
    );
  }
  const lines = [];
  for (const name of produced) lines.push(`${await sha256File(join(outDir, name))}  ${name}`);
  await writeFile(join(outDir, 'SHA256SUMS.txt'), `${lines.join('\n')}\n`);
  log(`完成：${produced.length} 个包 → ${outDir.slice(root.length + 1)}`);
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  try {
    await main();
  } catch (error) {
    console.error(`✘ ${error instanceof Error ? error.message : error}`);
    process.exitCode = 1;
  }
}
