#!/usr/bin/env node
/** 按原发布语义执行 GitHub Release 创建/更新与资产覆盖上传。 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256File } from './release-archive.mjs';

export function verifyReleaseSums(outDir) {
  const sums = join(outDir, 'SHA256SUMS.txt');
  if (!existsSync(sums)) throw new Error(`缺少 ${sums}`);
  const lines = readFileSync(sums, 'utf8').trim().split(/\r?\n/).filter(Boolean);
  if (!lines.length) throw new Error('SHA256SUMS.txt 为空');
  const names = new Set();
  for (const line of lines) {
    const match = /^([a-f0-9]{64}) {2}([^/]+)$/.exec(line);
    if (!match) throw new Error(`SHA256SUMS 行格式无效：${line}`);
    const [, digest, name] = match;
    if (names.has(name)) throw new Error(`SHA256SUMS 重复资产：${name}`);
    names.add(name);
    const file = join(outDir, name);
    if (!existsSync(file) || !statSync(file).isFile()) throw new Error(`缺少发布资产：${name}`);
    if (sha256File(file) !== digest) throw new Error(`发布资产摘要不符：${name}`);
  }
  const actual = readdirSync(outDir)
    .filter((name) => name !== 'SHA256SUMS.txt' && statSync(join(outDir, name)).isFile())
    .sort();
  const listed = [...names].sort();
  if (JSON.stringify(actual) !== JSON.stringify(listed))
    throw new Error('发布目录包含未列入 SHA256SUMS.txt 的文件');
  return actual;
}

export function releaseCommands({ tag, version, assets, notesFile, releaseExists }) {
  const prerelease = String(version).includes('-') ? ['--prerelease'] : [];
  if (!assets.length) throw new Error('没有可上传的发布资产');
  if (releaseExists) {
    return [
      [
        'release',
        'edit',
        tag,
        '--title',
        `WeqBot ${tag}`,
        '--notes-file',
        notesFile,
        ...prerelease,
      ],
      ['release', 'upload', tag, ...assets, '--clobber'],
    ];
  }
  return [
    [
      'release',
      'create',
      tag,
      ...assets,
      '--verify-tag',
      '--title',
      `WeqBot ${tag}`,
      '--notes-file',
      notesFile,
      ...prerelease,
    ],
  ];
}

export function publishRelease({
  tag,
  version,
  assetsDir,
  notesFile,
  gh = 'gh',
  run = (args, options) => execFileSync(gh, args, { stdio: 'inherit', ...options }),
}) {
  if (!tag || !version || !assetsDir || !notesFile)
    throw new Error('发布需要 tag/version/assetsDir/notesFile');
  if (!existsSync(notesFile)) throw new Error(`缺少发布说明：${notesFile}`);
  const names = verifyReleaseSums(assetsDir);
  const assets = names.map((name) => join(resolve(assetsDir), name));
  let releaseExists = false;
  try {
    run(['release', 'view', tag], { stdio: 'ignore' });
    releaseExists = true;
  } catch {
    releaseExists = false;
  }
  const commands = releaseCommands({ tag, version, assets, notesFile, releaseExists });
  for (const args of commands) run(args);
  return { tag, version, prerelease: String(version).includes('-'), assets: names };
}

function option(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  try {
    const result = publishRelease({
      tag: option('--tag'),
      version: option('--version'),
      assetsDir: resolve(option('--assets-dir') ?? '.'),
      notesFile: option('--notes-file'),
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
