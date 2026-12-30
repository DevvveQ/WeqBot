#!/usr/bin/env node
/**
 * 受控离线签名工具：只读取审核过的候选归档，校验显式摘要/源码提交/目标/版本，
 * 用 host-proof 写 weq-bot.sig，再输出确定性签名归档。绝不执行候选、安装依赖、
 * 调用外部脚本或运行 QQ。
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import hostKeys from '../packages/node/src/host-keys.json' with { type: 'json' };
import { verifyHost } from './host-proof.mjs';
import {
  assertCandidateFilesUnchanged,
  extractVerifiedCandidate,
  requiredCandidateFiles,
  targetSpec,
  validateNativeIdentity,
} from './release-candidate.mjs';
import {
  extractTarGzSync,
  sha256,
  sha256File,
  walkRegularFiles,
  writeTarGz,
} from './release-archive.mjs';

export async function signCandidateArchive({
  input,
  output,
  privateKey,
  expectedCandidateSha256,
  sourceCommit,
  tag,
  version,
  target,
  publicKeys = hostKeys.hostPublicKeys,
  manifestRootPubkey = hostKeys.manifestRootPubkey,
  workParent = tmpdir(),
}) {
  if (!privateKey) throw new Error('缺少受控签名密钥');
  if (!expectedCandidateSha256)
    throw new Error('必须提供审核通过后的候选归档 SHA-256（--expected-sha256）');
  const candidateSha256 = sha256File(input);
  if (candidateSha256 !== expectedCandidateSha256.toLowerCase())
    throw new Error(
      `候选归档摘要与审核值不符：期望 ${expectedCandidateSha256}，实际 ${candidateSha256}`,
    );
  const candidate = extractVerifiedCandidate(input, {
    expected: { archiveSha256: expectedCandidateSha256, sourceCommit, tag, version, target },
    manifestRootPubkey,
    workParent,
  });
  try {
    assertCandidateFilesUnchanged(candidate, manifestRootPubkey);
    const spec = targetSpec(target);
    if (existsSync(join(candidate.rootDir, 'weq-bot.sig')))
      throw new Error('候选归档不应预先包含 weq-bot.sig');
    const { signHost } = await import('./host-proof.mjs');
    signHost(candidate.rootDir, 'bot', privateKey, publicKeys, spec.platform);
    verifyHost(candidate.rootDir, 'bot', publicKeys, spec.platform);
    const hostPath = join(candidate.rootDir, spec.hostName);
    const hostSha256 = sha256File(hostPath);
    const signaturePath = join(candidate.rootDir, 'weq-bot.sig');
    const signatureBytes = readFileSync(signaturePath);
    if (signatureBytes.length !== 64) throw new Error('生成的宿主证明长度不是 64 字节');
    const signatureSha256 = sha256(signatureBytes);
    const metadataSha256 = sha256(candidate.metadataBytes);
    const signatureMetadata = {
      schemaVersion: 1,
      domain: 'WEQ-BOT-HOST-V1:',
      candidateSha256,
      candidateMetadataSha256: metadataSha256,
      host: { path: spec.hostName, sha256: hostSha256 },
      signature: { path: 'weq-bot.sig', sha256: signatureSha256, length: 64 },
      target,
      platform: spec.platform,
      arch: spec.arch,
      tag,
      version: String(version),
      sourceCommit,
    };
    const entries = [
      { name: 'candidate.json', data: candidate.metadataBytes, mode: 0o644 },
      {
        name: 'release-signature.json',
        data: Buffer.from(`${JSON.stringify(signatureMetadata, null, 2)}\n`),
        mode: 0o644,
      },
    ];
    for (const file of walkRegularFiles(candidate.rootDir)) {
      entries.push({
        name: `weqbot/${file.rel}`,
        sourcePath: file.path,
        mode: file.rel === spec.hostName ? 0o755 : file.rel === 'weq-bot.sig' ? 0o644 : 0o644,
      });
    }
    const resolvedOutput = resolve(output);
    await writeTarGz(resolvedOutput, entries);
    return {
      output: resolvedOutput,
      sha256: sha256File(resolvedOutput),
      metadata: signatureMetadata,
    };
  } finally {
    rmSync(candidate.workDir, { recursive: true, force: true });
  }
}

/** 校验并解压签名归档；返回临时目录、候选元数据与签名元数据。 */
export function extractVerifiedSignedCandidate(
  archive,
  {
    expected = {},
    publicKeys = hostKeys.hostPublicKeys,
    manifestRootPubkey = hostKeys.manifestRootPubkey,
    workParent = tmpdir(),
  } = {},
) {
  const archivePath = resolve(archive);
  const work = mkdtempSync(join(workParent, 'weqbot-signed-'));
  try {
    const entries = extractTarGzSync(archivePath, work);
    for (const entry of entries) {
      if (
        entry !== 'candidate.json' &&
        entry !== 'release-signature.json' &&
        !entry.startsWith('weqbot/')
      )
        throw new Error(`签名归档包含未允许条目：${entry}`);
    }
    const metadataBytes = readFileSync(join(work, 'candidate.json'));
    const metadata = JSON.parse(metadataBytes.toString('utf8'));
    if (metadata.schemaVersion !== 1 || metadata.role !== 'bot')
      throw new Error('签名归档 candidate.json 无效');
    const spec = targetSpec(metadata.target);
    for (const key of ['tag', 'version', 'sourceCommit', 'target']) {
      if (expected[key] !== undefined && String(expected[key]) !== String(metadata[key]))
        throw new Error(`签名候选 ${key} 不匹配：期望 ${expected[key]}，实际 ${metadata[key]}`);
    }
    if (!/^[a-f0-9]{40}$/.test(String(metadata.sourceCommit)))
      throw new Error('签名候选 sourceCommit 无效');
    const signatureMeta = JSON.parse(readFileSync(join(work, 'release-signature.json'), 'utf8'));
    if (signatureMeta.schemaVersion !== 1 || signatureMeta.domain !== 'WEQ-BOT-HOST-V1:')
      throw new Error('release-signature.json schema/domain 无效');
    for (const key of ['target', 'tag', 'version', 'sourceCommit']) {
      if (String(signatureMeta[key]) !== String(metadata[key]))
        throw new Error(`release-signature.json ${key} 与候选不符`);
    }
    if (signatureMeta.candidateMetadataSha256 !== sha256(metadataBytes))
      throw new Error('release-signature.json 候选元数据摘要不符');
    if (
      /^[a-f0-9]{64}$/.test(String(expected.archiveSha256 ?? '')) &&
      expected.archiveSha256.toLowerCase() !== sha256File(archivePath)
    )
      throw new Error('签名归档摘要与显式审核值不符');
    const root = join(work, 'weqbot');
    const actualFiles = walkRegularFiles(root);
    const listed = new Map((metadata.files ?? []).map((entry) => [entry.path, entry]));
    const allowedExtra = new Set(['weq-bot.sig']);
    for (const file of actualFiles) {
      if (allowedExtra.has(file.rel)) continue;
      const recorded = listed.get(file.rel);
      if (!recorded) throw new Error(`签名归档出现清单外文件：${file.rel}`);
      const bytes = readFileSync(file.path);
      if (recorded.sha256 !== sha256(bytes) || recorded.size !== bytes.length)
        throw new Error(`签名候选文件摘要不符：${file.rel}`);
      if (process.platform !== 'win32' && (file.mode & 0o777) !== (recorded.mode & 0o777))
        throw new Error(`签名候选文件权限不符：${file.rel}`);
      listed.delete(file.rel);
    }
    if (listed.size > 0)
      throw new Error(`签名候选缺少文件：${[...listed.keys()].sort().join(', ')}`);
    for (const required of requiredCandidateFiles(spec.platform)) {
      if (!actualFiles.some((file) => file.rel === required))
        throw new Error(`签名候选缺少必要文件：${required}`);
    }
    const hostPath = join(root, spec.hostName);
    const sigPath = join(root, 'weq-bot.sig');
    if (!existsSync(sigPath)) throw new Error('签名候选缺少 weq-bot.sig');
    const sigStat = statSync(sigPath);
    if (sigStat.size !== 64) throw new Error('weq-bot.sig 长度不是 64 字节');
    if (
      signatureMeta.host?.path !== spec.hostName ||
      signatureMeta.host?.sha256 !== sha256File(hostPath)
    )
      throw new Error('release-signature.json host 摘要不符');
    if (
      signatureMeta.signature?.path !== 'weq-bot.sig' ||
      signatureMeta.signature?.sha256 !== sha256File(sigPath) ||
      signatureMeta.signature?.length !== 64
    )
      throw new Error('release-signature.json 签名摘要不符');
    if (spec.platform !== 'win32' && !(statSync(hostPath).mode & 0o111))
      throw new Error('签名候选宿主缺少执行权限');
    verifyHost(root, 'bot', publicKeys, spec.platform);
    const native = validateNativeIdentity(root, metadata.target, manifestRootPubkey);
    if (
      native.addonSha256 !== metadata.native?.addonSha256 ||
      native.pin.manifestSha256 !== metadata.native?.pin?.manifestSha256
    )
      throw new Error('签名候选 native 身份与元数据不符');
    return {
      workDir: work,
      rootDir: root,
      metadata,
      signatureMetadata: signatureMeta,
      archiveSha256: sha256File(archivePath),
    };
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
  const privateKey = process.env.WEQBOT_RELEASE_SIGNING_KEY ?? process.env.WEQ_RELEASE_SIGNING_KEY;
  try {
    const result = await signCandidateArchive({
      input: option('--input'),
      output: option('--output'),
      privateKey,
      expectedCandidateSha256: option('--expected-sha256'),
      sourceCommit: option('--source-commit'),
      tag: option('--tag'),
      version: option('--version'),
      target: option('--target'),
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
