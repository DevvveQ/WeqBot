#!/usr/bin/env node
/** 受控离线签名交接包：验证显式摘要/源码提交/目标/版本后逐端签名，不执行候选。 */
import { rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import hostKeys from '../packages/node/src/host-keys.json' with { type: 'json' };
import { extractVerifiedHandoff } from './release-handoff.mjs';
import { signCandidateArchive } from './sign-release.mjs';

export async function signHandoffBundle({
  input,
  outDir,
  privateKey,
  expectedHandoffSha256,
  tag,
  version,
  sourceCommit,
  publicKeys = hostKeys.hostPublicKeys,
  manifestRootPubkey = hostKeys.manifestRootPubkey,
  workParent,
}) {
  if (!privateKey) throw new Error('缺少受控签名密钥');
  if (!expectedHandoffSha256)
    throw new Error('必须提供审核后的交接包 SHA-256（--expected-sha256）');
  const handoff = extractVerifiedHandoff(input, {
    expectedSha256: expectedHandoffSha256,
    expected: { tag, version, sourceCommit },
    manifestRootPubkey,
    ...(workParent ? { workParent } : {}),
  });
  try {
    const results = [];
    for (const item of handoff.handoff.targets) {
      const candidatePath = join(handoff.workDir, item.file);
      const output = join(resolve(outDir), `weqbot-signed-${item.target}.tar.gz`);
      const result = await signCandidateArchive({
        input: candidatePath,
        output,
        privateKey,
        expectedCandidateSha256: item.archiveSha256,
        sourceCommit: handoff.handoff.sourceCommit,
        tag: handoff.handoff.tag,
        version: handoff.handoff.version,
        target: item.target,
        publicKeys,
        manifestRootPubkey,
        ...(workParent ? { workParent } : {}),
      });
      results.push({ target: item.target, ...result });
    }
    return { handoffSha256: handoff.bundleSha256, files: results };
  } finally {
    rmSync(handoff.workDir, { recursive: true, force: true });
  }
}

function option(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  try {
    const result = await signHandoffBundle({
      input: option('--handoff'),
      outDir: option('--out'),
      privateKey: process.env.WEQBOT_RELEASE_SIGNING_KEY ?? process.env.WEQ_RELEASE_SIGNING_KEY,
      expectedHandoffSha256: option('--expected-sha256'),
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
