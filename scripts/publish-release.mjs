#!/usr/bin/env node
/** 按原发布语义校验完整十包与 SHA256SUMS.txt，再执行 GitHub Release 创建/更新与覆盖上传。 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractReleaseArchive, sha256File } from './release-archive.mjs';
import { RELEASE_TARGETS, targetSpec } from './release-candidate.mjs';

export const SUMS_FILE = 'SHA256SUMS.txt';

export function expectedReleaseArchiveNames(version) {
  const names = [];
  for (const target of Object.keys(RELEASE_TARGETS)) {
    const ext = targetSpec(target).platform === 'win32' ? 'zip' : 'tar.gz';
    names.push(`weqbot-${version}-${target}.${ext}`);
    names.push(`weqbot-${version}-${target}-with-node.${ext}`);
  }
  return names.sort();
}

export function verifyReleaseSums(outDir) {
  const sums = join(outDir, SUMS_FILE);
  if (!existsSync(sums)) throw new Error(`缺少 ${sums}`);
  const lines = readFileSync(sums, 'utf8').trim().split(/\r?\n/).filter(Boolean);
  if (!lines.length) throw new Error('SHA256SUMS.txt 为空');
  const names = new Set();
  for (const line of lines) {
    const match = /^([a-f0-9]{64}) {2}([^/\\]+)$/.exec(line);
    if (!match) throw new Error(`SHA256SUMS 行格式无效：${line}`);
    const [, digest, name] = match;
    if (name === '.' || name === '..') throw new Error(`SHA256SUMS 资产名无效：${name}`);
    if (names.has(name)) throw new Error(`SHA256SUMS 重复资产：${name}`);
    names.add(name);
    const file = join(outDir, name);
    if (!existsSync(file) || !statSync(file).isFile()) throw new Error(`缺少发布资产：${name}`);
    if (sha256File(file) !== digest) throw new Error(`发布资产摘要不符：${name}`);
  }
  const actual = readdirSync(outDir)
    .filter((name) => name !== SUMS_FILE && statSync(join(outDir, name)).isFile())
    .sort();
  const listed = [...names].sort();
  if (JSON.stringify(actual) !== JSON.stringify(listed))
    throw new Error('发布目录包含未列入 SHA256SUMS.txt 的文件');
  return actual;
}

export function readArchiveReleaseMetadata(archive) {
  const work = mkdtempSync(join(tmpdir(), 'weqbot-publish-meta-'));
  try {
    extractReleaseArchive(archive, work);
    const releaseFile = join(work, 'weqbot', 'release.json');
    if (!existsSync(releaseFile)) throw new Error(`发布包缺少 release.json：${archive}`);
    let release;
    try {
      release = JSON.parse(readFileSync(releaseFile, 'utf8'));
    } catch {
      throw new Error(`发布包 release.json 无效：${archive}`);
    }
    if (!release || typeof release !== 'object' || Array.isArray(release))
      throw new Error(`发布包 release.json 不是对象：${archive}`);
    return release;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

export function verifyPublishAssets({ assetsDir, tag, version, sourceCommit }) {
  if (!/^v[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?$/.test(String(tag)))
    throw new Error(`发布 tag 无效：${tag}`);
  if (!version || String(version).startsWith('v'))
    throw new Error(`发布 version 应不带 v 前缀：${version}`);
  if (String(tag) !== `v${version}`)
    throw new Error(`发布 tag 与 version 不一致：${tag} != v${version}`);
  if (!/^[a-f0-9]{40}$/.test(String(sourceCommit)))
    throw new Error(`发布 sourceCommit 必须是 40 位提交 SHA：${sourceCommit}`);
  const names = verifyReleaseSums(assetsDir);
  const expected = expectedReleaseArchiveNames(version);
  const missing = expected.filter((name) => !names.includes(name));
  const extra = names.filter((name) => !expected.includes(name));
  if (missing.length || extra.length) {
    throw new Error(
      `发布资产不是当前版本完整十包：缺失=[${missing.join(', ')}] 多余=[${extra.join(', ')}]`,
    );
  }
  for (const name of names) {
    const target = Object.keys(RELEASE_TARGETS).find(
      (candidate) =>
        name ===
          `weqbot-${version}-${candidate}.${targetSpec(candidate).platform === 'win32' ? 'zip' : 'tar.gz'}` ||
        name ===
          `weqbot-${version}-${candidate}-with-node.${targetSpec(candidate).platform === 'win32' ? 'zip' : 'tar.gz'}`,
    );
    if (!target) throw new Error(`无法从资产名解析目标：${name}`);
    const variant = name.includes('-with-node.') ? 'with-node' : 'self-node';
    const release = readArchiveReleaseMetadata(join(assetsDir, name));
    const spec = targetSpec(target);
    const expectedIdentity = {
      schemaVersion: 1,
      role: 'bot',
      target,
      platform: spec.platform,
      arch: spec.arch,
      tag,
      version: String(version),
      sourceCommit,
      variant,
    };
    for (const [key, value] of Object.entries(expectedIdentity)) {
      if (release[key] !== value) throw new Error(`发布包身份字段 ${key} 与预期不符：${name}`);
    }
    if (
      !Array.isArray(release.files) ||
      !release.files.some((entry) => entry?.path === 'weq-bot.sig')
    )
      throw new Error(`发布包未登记 weq-bot.sig：${name}`);
  }
  return [...names, SUMS_FILE];
}

export function validateRepository(repo) {
  const text = String(repo ?? '');
  const parts = text.split('/');
  if (
    parts.length !== 2 ||
    parts.some((part) => !part || part === '.' || part === '..' || !/^[A-Za-z0-9_.-]+$/.test(part))
  )
    throw new Error(`目标仓库无效（需要 owner/repo）：${repo}`);
  return text;
}

function failureText(error) {
  return [error?.stderr, error?.stdout, error?.message]
    .filter(Boolean)
    .map((item) => String(item))
    .join('\n')
    .trim();
}

export function isReleaseNotFoundError(error) {
  const text = failureText(error);
  if (!text || /not a git repository/i.test(text)) return false;
  return (
    /\brelease not found\b/i.test(text) ||
    /\bCould not find a release of\b/i.test(text) ||
    /\bHTTP 404\b/i.test(text) ||
    /\bNot Found\s*\(HTTP 404\)/i.test(text) ||
    /\(HTTP 404\)/i.test(text)
  );
}

export function releaseCommands({ tag, version, repo, assets, notesFile, releaseExists }) {
  const targetRepo = validateRepository(repo);
  const prerelease = String(version).includes('-') ? ['--prerelease'] : [];
  if (!assets.length) throw new Error('没有可上传的发布资产');
  if (releaseExists) {
    return [
      [
        'release',
        'edit',
        tag,
        '--repo',
        targetRepo,
        '--title',
        `WeqBot ${tag}`,
        '--notes-file',
        notesFile,
        ...prerelease,
      ],
      ['release', 'upload', tag, ...assets, '--clobber', '--repo', targetRepo],
    ];
  }
  return [
    [
      'release',
      'create',
      tag,
      ...assets,
      '--verify-tag',
      '--repo',
      targetRepo,
      '--title',
      `WeqBot ${tag}`,
      '--notes-file',
      notesFile,
      ...prerelease,
    ],
  ];
}

export function publishRelease({
  repo,
  tag,
  version,
  sourceCommit,
  assetsDir,
  notesFile,
  gh = 'gh',
  run = (args, options) => execFileSync(gh, args, { stdio: 'inherit', ...options }),
}) {
  if (!repo || !tag || !version || !sourceCommit || !assetsDir || !notesFile)
    throw new Error('发布需要 repo/tag/version/sourceCommit/assetsDir/notesFile');
  const targetRepo = validateRepository(repo);
  if (!existsSync(notesFile)) throw new Error(`缺少发布说明：${notesFile}`);
  const assetNames = verifyPublishAssets({ assetsDir, tag, version, sourceCommit });
  const base = resolve(assetsDir);
  const assets = assetNames.map((name) => join(base, name));
  const env = { ...process.env, GH_REPO: targetRepo };
  const invoke = (args, options = {}) =>
    run(args, { ...options, env: { ...env, ...(options.env ?? {}) } });
  // 工作根目录可能只有 .tools 而没有 .git；先确认目标仓库可达，禁止失败时进入创建/写入。
  try {
    invoke(['api', `repos/${targetRepo}`], { stdio: ['ignore', 'ignore', 'pipe'] });
  } catch (error) {
    throw new Error(
      `无法确认目标仓库 ${targetRepo}（停止发布，不创建或写入 Release）：${failureText(error)}`,
    );
  }
  let releaseExists = false;
  try {
    invoke(['release', 'view', tag, '--repo', targetRepo], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    releaseExists = true;
  } catch (error) {
    if (!isReleaseNotFoundError(error))
      throw new Error(
        `查询 Release ${tag} 失败（停止发布，不创建或写入 Release）：${failureText(error)}`,
      );
    releaseExists = false;
  }
  const commands = releaseCommands({
    tag,
    version,
    repo: targetRepo,
    assets,
    notesFile,
    releaseExists,
  });
  for (const args of commands) invoke(args);
  return {
    repo: targetRepo,
    tag,
    version,
    prerelease: String(version).includes('-'),
    assets: assetNames,
  };
}

function option(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  try {
    const result = publishRelease({
      repo: option('--repo') ?? process.env.GH_REPO,
      tag: option('--tag'),
      version: option('--version'),
      sourceCommit: option('--source-commit'),
      assetsDir: resolve(option('--assets-dir') ?? '.'),
      notesFile: option('--notes-file'),
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
