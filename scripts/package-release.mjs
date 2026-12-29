#!/usr/bin/env node
/**
 * 从受控签名归档生成最终五端 × 两变体发布包与 SHA256SUMS.txt。
 * 使用纯 Node 确定性归档，不依赖 runner 的 zip/unzip/tar 工具。
 */
import { createHash } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import hostKeys from '../packages/node/src/host-keys.json' with { type: 'json' };
import { extractVerifiedSignedCandidate } from './sign-release.mjs';
import { RELEASE_TARGETS, targetSpec } from './release-candidate.mjs';
import {
  extractReleaseArchive,
  sha256File,
  walkRegularFiles,
  writeTarGz,
  writeZip,
} from './release-archive.mjs';

export const DEFAULT_NODE_VERSION = '22.23.5';

const PLATFORM_NODE_DIST = {
  'win32-x64': { nodeDist: 'win-x64', archive: 'zip' },
  'linux-x64': { nodeDist: 'linux-x64', archive: 'tar.gz' },
  'linux-arm64': { nodeDist: 'linux-arm64', archive: 'tar.gz' },
  'darwin-x64': { nodeDist: 'darwin-x64', archive: 'tar.gz' },
  'darwin-arm64': { nodeDist: 'darwin-arm64', archive: 'tar.gz' },
};

export const VARIANTS = {
  'with-node': { withNode: true, suffix: '-with-node' },
  'self-node': { withNode: false, suffix: '' },
};

function launcherText(platform) {
  if (platform === 'win32') {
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

function readmeText(version, target, variant, nodeVersion) {
  const withNode = VARIANTS[variant].withNode;
  return [
    `WeqBot ${version} — ${target}`,
    '',
    withNode
      ? `固定入口 weq-bot 内置运行时；本包仍附带 Node ${nodeVersion} 兼容原 with-node 分发形态。`
      : '固定入口 weq-bot 单独运行，不依赖系统 Node.js（原 self-node 分发形态保留）。',
    '正式入口只执行固定的 CLI / WebUI / daemon，并校验 weq-bot.sig、组件清单与原生组件证明。',
    '',
    '运行：',
    target.startsWith('win32') ? '  weqbot.cmd --help' : '  ./weqbot --help',
    target.startsWith('win32')
      ? '  weqbot.cmd                      启动控制台（浏览器里选账号登录）'
      : '  ./weqbot                        启动控制台（浏览器里选账号登录）',
    target.startsWith('win32')
      ? '  weqbot.cmd --account <uin>      直接上线某个账号'
      : '  ./weqbot --account <uin>        直接上线某个账号',
    '',
    '这个目录里有什么：',
    `  ${target.startsWith('win32') ? 'weq-bot.exe' : 'weq-bot'}  固定宿主入口（配 weq-bot.sig）`,
    '  packages/node/src/cli.mjs   CLI（单文件，已打包）',
    '  packages/node/src/daemon.mjs 宿主用的 daemon 入口（无 WebUI）',
    '  webui/dist/                 控制台静态资源',
    `  native/${target.replace('-', '/')}/nt_helper.node   原生组件`,
    '  native/.installed.json       签名发布清单安装记录',
    '  native/pinned.json           平台摘要版本锚',
    '  config.example.json         配置样例（字段说明见文档）',
    '  release.json                本包目标/版本/摘要元数据',
    '',
    '请保持这些文件完整；固定入口会拒绝被替换或缺失的组件。',
    '文档：https://devvveq.github.io/WeqBotDocs/',
    '',
  ].join('\n');
}

export async function fetchNodeDist(platform, nodeVersion = DEFAULT_NODE_VERSION, cacheDir) {
  const spec = PLATFORM_NODE_DIST[platform];
  if (!spec) throw new Error(`不支持的 Node 运行时目标：${platform}`);
  const asset = `node-v${nodeVersion}-${spec.nodeDist}.${spec.archive}`;
  const root = cacheDir ?? join(tmpdir(), 'weqbot-node-cache');
  const extracted = join(root, `node-v${nodeVersion}-${spec.nodeDist}`);
  const binaryName = platform === 'win32' ? 'node.exe' : 'node';
  const binaryCandidates = [join(extracted, binaryName), join(extracted, 'bin', binaryName)];
  const existing = binaryCandidates.find((path) => existsSync(path));
  if (existing) return existing;
  mkdirSync(root, { recursive: true });
  const tarball = join(root, asset);
  if (!existsSync(tarball)) {
    const url = `https://nodejs.org/dist/v${nodeVersion}/${asset}`;
    const response = await fetch(url, { redirect: 'follow' });
    if (!response.ok) throw new Error(`Node 运行时下载失败 ${response.status}：${url}`);
    await writeFile(tarball, Buffer.from(await response.arrayBuffer()));
  }
  extractReleaseArchive(tarball, root);
  const found = binaryCandidates.find((path) => existsSync(path));
  if (!found) throw new Error(`Node 运行时解压后缺少 ${binaryName}`);
  return found;
}

function archiveEntriesForApp(appDir, target) {
  const files = walkRegularFiles(appDir);
  const hostName = targetSpec(target).hostName;
  return files.map((file) => ({
    name: `weqbot/${file.rel}`,
    sourcePath: file.path,
    mode:
      file.rel === hostName ||
      file.rel === 'weqbot' ||
      file.rel === 'weqbot.cmd' ||
      file.rel === 'node' ||
      file.rel === 'node.exe'
        ? 0o755
        : 0o644,
  }));
}

async function writeFinalArchive(stageRoot, archivePath, target) {
  const entries = archiveEntriesForApp(stageRoot, target);
  if (target.startsWith('win32')) {
    writeZip(archivePath, entries);
  } else {
    await writeTarGz(archivePath, entries);
  }
  return entries;
}

export function releaseMetadata({ metadata, signatureMetadata, target, variant }) {
  return {
    schemaVersion: 1,
    role: 'bot',
    target,
    platform: metadata.platform,
    arch: metadata.arch,
    tag: metadata.tag,
    version: metadata.version,
    sourceCommit: metadata.sourceCommit,
    variant,
    host: signatureMetadata.host,
    signature: signatureMetadata.signature,
    native: metadata.native,
    candidateSha256: signatureMetadata.candidateSha256,
  };
}

export async function packageVariant({
  signedCandidate,
  target,
  variant,
  outDir,
  nodeBinary,
  nodeVersion = DEFAULT_NODE_VERSION,
}) {
  if (!VARIANTS[variant]) throw new Error(`未知变体：${variant}`);
  const spec = targetSpec(target);
  const metadata = signedCandidate.metadata;
  const name = `weqbot-${metadata.version}-${target}${VARIANTS[variant].suffix}`;
  const archiveExt = spec.platform === 'win32' ? 'zip' : 'tar.gz';
  const archiveName = `${name}.${archiveExt}`;
  const stage = mkdtempSync(join(tmpdir(), 'weqbot-package-'));
  const app = join(stage, 'weqbot');
  try {
    mkdirSync(stage, { recursive: true });
    cpSync(signedCandidate.rootDir, app, { recursive: true });
    if (process.platform !== 'win32') {
      chmodSync(join(app, spec.hostName), 0o755);
    }
    const launcherName = spec.platform === 'win32' ? 'weqbot.cmd' : 'weqbot';
    writeFileSync(join(app, launcherName), launcherText(spec.platform));
    if (spec.platform !== 'win32') chmodSync(join(app, launcherName), 0o755);
    if (VARIANTS[variant].withNode) {
      const source = nodeBinary ?? (await fetchNodeDist(spec.platform, nodeVersion));
      const nodeTarget = join(app, spec.platform === 'win32' ? 'node.exe' : 'node');
      cpSync(source, nodeTarget);
      if (spec.platform !== 'win32') chmodSync(nodeTarget, 0o755);
    }
    writeFileSync(
      join(app, 'README.txt'),
      readmeText(metadata.version, target, variant, nodeVersion),
    );
    const release = releaseMetadata({
      metadata,
      signatureMetadata: signedCandidate.signatureMetadata,
      target,
      variant,
    });
    release.files = [];
    for (const file of walkRegularFiles(app)) {
      const bytes = readFileSync(file.path);
      release.files.push({
        path: file.rel,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        size: bytes.length,
        mode:
          file.rel === spec.hostName ||
          file.rel === launcherName ||
          file.rel === 'node' ||
          file.rel === 'node.exe'
            ? 0o755
            : 0o644,
      });
    }
    writeFileSync(join(app, 'release.json'), `${JSON.stringify(release, null, 2)}\n`);
    await mkdir(outDir, { recursive: true });
    const output = resolve(outDir, archiveName);
    await writeFinalArchive(app, output, target);
    return {
      name: archiveName,
      path: output,
      sha256: sha256File(output),
      size: (await stat(output)).size,
      target,
      variant,
      metadata: JSON.parse(readFileSync(join(app, 'release.json'), 'utf8')),
    };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

export async function packageSignedReleaseSet({
  signedArchives,
  outDir,
  version,
  tag,
  sourceCommit,
  publicKeys = hostKeys.hostPublicKeys,
  manifestRootPubkey = hostKeys.manifestRootPubkey,
  nodeBinary,
  nodeVersion = DEFAULT_NODE_VERSION,
  variants = Object.keys(VARIANTS),
  workParent = tmpdir(),
}) {
  if (!Array.isArray(signedArchives)) throw new Error('signedArchives 必须是数组');
  const byTarget = new Map();
  for (const item of signedArchives) {
    targetSpec(item.target);
    if (byTarget.has(item.target)) throw new Error(`重复目标归档：${item.target}`);
    byTarget.set(item.target, item);
  }
  for (const target of Object.keys(RELEASE_TARGETS)) {
    if (!byTarget.has(target)) throw new Error(`缺少目标签名归档：${target}`);
  }
  const produced = [];
  for (const [target, item] of byTarget) {
    if (!existsSync(item.path)) throw new Error(`缺少签名归档文件：${item.path}`);
    const candidate = extractVerifiedSignedCandidate(item.path, {
      expected: {
        target,
        tag,
        version,
        sourceCommit,
        ...(item.archiveSha256 ? { archiveSha256: item.archiveSha256 } : {}),
      },
      publicKeys,
      manifestRootPubkey,
      workParent,
    });
    try {
      for (const variant of variants) {
        produced.push(
          await packageVariant({
            signedCandidate: candidate,
            target,
            variant,
            outDir,
            nodeBinary,
            nodeVersion,
          }),
        );
      }
    } finally {
      rmSync(candidate.workDir, { recursive: true, force: true });
    }
  }
  produced.sort((a, b) => Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)));
  const sums = `${produced.map((item) => `${item.sha256}  ${item.name}`).join('\n')}\n`;
  writeFileSync(join(outDir, 'SHA256SUMS.txt'), sums);
  return {
    versions: String(version),
    tag,
    sourceCommit,
    artifacts: produced,
    sumsFile: join(outDir, 'SHA256SUMS.txt'),
  };
}

function option(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  try {
    const signedDir = resolve(option('--signed-dir') ?? '.');
    const outDir = resolve(option('--out') ?? 'dist/release');
    const version = option('--version');
    const tag = option('--tag');
    const sourceCommit = option('--source-commit');
    if (!version || !tag || !sourceCommit) {
      throw new Error(
        '用法：package-release.mjs --signed-dir <dir> --out <dir> --version <v> --tag <tag> --source-commit <sha>',
      );
    }
    const signedArchives = Object.keys(RELEASE_TARGETS).map((target) => {
      const path = join(signedDir, `weqbot-signed-${target}.tar.gz`);
      if (!existsSync(path)) throw new Error(`缺少签名候选：${path}`);
      return { target, path, archiveSha256: sha256File(path) };
    });
    const result = await packageSignedReleaseSet({
      signedArchives,
      outDir,
      version,
      tag,
      sourceCommit,
      ...(option('--node-version') ? { nodeVersion: option('--node-version') } : {}),
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
