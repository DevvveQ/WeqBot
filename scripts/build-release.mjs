#!/usr/bin/env node
/**
 * 从已签名候选归档生成五端 × 两变体最终包与 SHA256SUMS.txt。
 *
 * 用法：
 *   node scripts/build-release.mjs --signed-dir <dir> --out <dir> \
 *     --version <v> --tag <tag> --source-commit <40位sha>
 *
 * 签名候选由受控签名步骤生成（`weqbot-signed-<target>.tar.gz`）；本脚本不读取私钥。
 */
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { packageSignedReleaseSet } from './package-release.mjs';
import { RELEASE_TARGETS } from './release-candidate.mjs';
import { sha256File } from './release-archive.mjs';

function option(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

if (hasHelp()) {
  const self = await import('node:fs').then((fs) =>
    fs.readFileSync(fileURLToPath(import.meta.url), 'utf8'),
  );
  console.log(
    self
      .slice(self.indexOf('/**') + 3, self.indexOf('*/'))
      .split('\n')
      .map((line) => line.replace(/^ \* ?/, ''))
      .join('\n')
      .trim(),
  );
  process.exit(0);
}

function hasHelp() {
  return process.argv.includes('--help') || process.argv.includes('-h');
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  try {
    const signedDir = resolve(option('--signed-dir') ?? '.release/signed');
    const outDir = resolve(option('--out') ?? 'dist/release');
    const version = option('--version');
    const tag = option('--tag');
    const sourceCommit = option('--source-commit');
    if (!version || !tag || !sourceCommit)
      throw new Error('需要 --signed-dir --out --version --tag --source-commit');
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
