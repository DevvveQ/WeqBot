#!/usr/bin/env node
/**
 * 候选交接包：把五端未签候选归档与按摘要核对的元数据打成确定性离线交接包。
 * 上传/下载等价往返由归档字节与 HANDOFF.json 内 SHA-256 验证。
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import hostKeys from '../packages/node/src/host-keys.json' with { type: 'json' };
import { extractVerifiedCandidate, RELEASE_TARGETS } from './release-candidate.mjs';
import { extractTarGzSync, sha256File, writeTarGz } from './release-archive.mjs';

export async function createHandoffBundle({
  candidateArchives,
  outfile,
  tag,
  version,
  sourceCommit,
  manifestRootPubkey = hostKeys.manifestRootPubkey,
  workParent = tmpdir(),
}) {
  if (!Array.isArray(candidateArchives)) throw new Error('candidateArchives 必须是数组');
  const byTarget = new Map();
  for (const item of candidateArchives) {
    if (!RELEASE_TARGETS[item.target]) throw new Error(`未知目标：${item.target}`);
    if (byTarget.has(item.target)) throw new Error(`重复目标：${item.target}`);
    if (!existsSync(item.path)) throw new Error(`缺少候选归档：${item.path}`);
    byTarget.set(item.target, item);
  }
  for (const target of Object.keys(RELEASE_TARGETS)) {
    if (!byTarget.has(target)) throw new Error(`交接缺少目标候选：${target}`);
  }
  const targets = [];
  const entries = [];
  for (const target of Object.keys(RELEASE_TARGETS)) {
    const item = byTarget.get(target);
    const verified = extractVerifiedCandidate(item.path, {
      expected: { tag, version, sourceCommit, target },
      manifestRootPubkey,
      workParent,
    });
    try {
      const fileName = `weqbot-candidate-${target}.tar.gz`;
      const archiveSha256 = sha256File(item.path);
      targets.push({
        target,
        platform: verified.metadata.platform,
        arch: verified.metadata.arch,
        file: `candidates/${fileName}`,
        archiveSha256,
        hostSha256: verified.metadata.host.sha256,
        buildNodeVersion: verified.metadata.buildNodeVersion,
        native: verified.metadata.native,
      });
      entries.push({
        name: `candidates/${fileName}`,
        sourcePath: item.path,
        mode: 0o644,
      });
    } finally {
      rmSync(verified.workDir, { recursive: true, force: true });
    }
  }
  const handoff = {
    schemaVersion: 1,
    tag,
    version: String(version),
    sourceCommit,
    targets,
  };
  entries.push({
    name: 'HANDOFF.json',
    data: Buffer.from(`${JSON.stringify(handoff, null, 2)}\n`),
    mode: 0o644,
  });
  const output = resolve(outfile);
  await writeTarGz(output, entries);
  return { outfile: output, sha256: sha256File(output), handoff };
}

export function extractVerifiedHandoff(
  bundle,
  {
    expectedSha256,
    expected = {},
    manifestRootPubkey = hostKeys.manifestRootPubkey,
    workParent = tmpdir(),
  } = {},
) {
  const bundlePath = resolve(bundle);
  const actualSha = sha256File(bundlePath);
  if (expectedSha256 && expectedSha256.toLowerCase() !== actualSha)
    throw new Error(`交接包摘要不匹配：期望 ${expectedSha256}，实际 ${actualSha}`);
  const work = mkdtempSync(join(workParent, 'weqbot-handoff-'));
  try {
    const entries = extractTarGzSync(bundlePath, work);
    for (const entry of entries) {
      if (entry !== 'HANDOFF.json' && !entry.startsWith('candidates/'))
        throw new Error(`交接包包含未允许条目：${entry}`);
    }
    const raw = readFileSync(join(work, 'HANDOFF.json'), 'utf8');
    const handoff = JSON.parse(raw);
    if (handoff.schemaVersion !== 1) throw new Error('HANDOFF.json schema 无效');
    for (const key of ['tag', 'version', 'sourceCommit']) {
      if (expected[key] !== undefined && String(expected[key]) !== String(handoff[key]))
        throw new Error(`HANDOFF.json ${key} 不匹配`);
    }
    const targets = Array.isArray(handoff.targets) ? handoff.targets : [];
    const seen = new Set();
    for (const item of targets) {
      if (!RELEASE_TARGETS[item.target]) throw new Error(`HANDOFF 目标无效：${item.target}`);
      if (seen.has(item.target)) throw new Error(`HANDOFF 目标重复：${item.target}`);
      seen.add(item.target);
      if (item.file !== `candidates/weqbot-candidate-${item.target}.tar.gz`)
        throw new Error(`HANDOFF 候选文件名不符：${item.file}`);
      const file = join(work, item.file);
      if (!existsSync(file)) throw new Error(`交接包缺少候选：${item.file}`);
      if (sha256File(file) !== item.archiveSha256)
        throw new Error(`交接包候选摘要不符：${item.target}`);
      const verified = extractVerifiedCandidate(file, {
        expected: {
          archiveSha256: item.archiveSha256,
          tag: handoff.tag,
          version: handoff.version,
          sourceCommit: handoff.sourceCommit,
          target: item.target,
        },
        manifestRootPubkey,
        workParent,
      });
      try {
        if (verified.metadata.host.sha256 !== item.hostSha256)
          throw new Error(`HANDOFF host 摘要与候选不符：${item.target}`);
        if (
          verified.metadata.native.addonSha256 !== item.native?.addonSha256 ||
          verified.metadata.native.pin.manifestSha256 !== item.native?.pin?.manifestSha256
        )
          throw new Error(`HANDOFF native 身份与候选不符：${item.target}`);
      } finally {
        rmSync(verified.workDir, { recursive: true, force: true });
      }
    }
    for (const target of Object.keys(RELEASE_TARGETS)) {
      if (!seen.has(target)) throw new Error(`交接包缺少目标：${target}`);
    }
    return { workDir: work, bundleSha256: actualSha, handoff };
  } catch (error) {
    rmSync(work, { recursive: true, force: true });
    throw error;
  }
}

function option(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  try {
    const candidatesDir = resolve(option('--candidates-dir') ?? '.');
    const targets = Object.keys(RELEASE_TARGETS).map((target) => {
      const path = join(candidatesDir, `weqbot-candidate-${target}.tar.gz`);
      if (!existsSync(path)) throw new Error(`缺少候选归档：${path}`);
      return { target, path };
    });
    const result = await createHandoffBundle({
      candidateArchives: targets,
      outfile: option('--out'),
      tag: option('--tag'),
      version: option('--version'),
      sourceCommit: option('--source-commit'),
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
