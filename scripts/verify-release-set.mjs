#!/usr/bin/env node
/** 在目标平台 runner 上校验最终包清单并执行两种变体的固定入口启动 smoke。 */
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { smokeReleaseArchive } from './smoke-release.mjs';

function option(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

export function verifyReleaseSet({
  dir,
  target,
  tag,
  version,
  sourceCommit,
  publicKeys,
  manifestRootPubkey,
  runHost = true,
}) {
  const root = resolve(dir);
  const sumsPath = join(root, 'SHA256SUMS.txt');
  if (!existsSync(sumsPath)) throw new Error(`缺少 ${sumsPath}`);
  const sums = new Map();
  for (const line of readFileSync(sumsPath, 'utf8').trim().split(/\r?\n/)) {
    const match = /^([a-f0-9]{64}) {2}([^/]+)$/.exec(line);
    if (!match) throw new Error(`SHA256SUMS 行格式无效：${line}`);
    if (sums.has(match[2])) throw new Error(`SHA256SUMS 重复资产：${match[2]}`);
    sums.set(match[2], match[1]);
  }
  const ext = target.startsWith('win32') ? 'zip' : 'tar.gz';
  const results = [];
  for (const variant of ['self-node', 'with-node']) {
    const suffix = variant === 'with-node' ? '-with-node' : '';
    const name = `weqbot-${version}-${target}${suffix}.${ext}`;
    const expected = sums.get(name);
    if (!expected) throw new Error(`SHA256SUMS 缺少 ${name}`);
    const result = smokeReleaseArchive({
      archive: join(root, name),
      expectedArchiveSha256: expected,
      target,
      variant,
      version,
      tag,
      sourceCommit,
      ...(publicKeys ? { publicKeys } : {}),
      ...(manifestRootPubkey ? { manifestRootPubkey } : {}),
      runHost,
    });
    results.push({ name, archiveSha256: result.archiveSha256, variant });
  }
  return results;
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  try {
    const results = verifyReleaseSet({
      dir: option('--dir'),
      target: option('--target'),
      tag: option('--tag'),
      version: option('--version'),
      sourceCommit: option('--source-commit'),
      runHost: !process.argv.includes('--structure-only'),
    });
    process.stdout.write(`${JSON.stringify({ target: option('--target'), results })}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
