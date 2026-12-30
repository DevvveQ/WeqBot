#!/usr/bin/env node
/** 在目标平台构建固定宿主并打成未签候选归档（不接触私钥）。 */
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildBotHost } from './build-host.mjs';
import { packCandidateArchive, targetSpec } from './release-candidate.mjs';
import { sha256File } from './release-archive.mjs';

function option(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

export async function buildCandidate({
  target = `${process.platform}-${process.arch}`,
  tag,
  version,
  sourceCommit,
  outfile = resolve('.release', `weqbot-candidate-${target}.tar.gz`),
  stageDir = resolve('.release', 'host', 'weqbot'),
  webuiDist,
  seaNode,
  allowUnsealedHost = false,
  hostPublicKeys,
  manifestRootPubkey,
  skipExecutable = false,
} = {}) {
  const spec = targetSpec(target);
  if (spec.platform !== process.platform || spec.arch !== process.arch) {
    throw new Error(
      `候选宿主必须在目标平台构建：当前 ${process.platform}-${process.arch}，请求 ${target}`,
    );
  }
  const built = await buildBotHost({
    stageDir,
    version,
    platform: spec.platform,
    arch: spec.arch,
    ...(webuiDist ? { webuiDist } : {}),
    ...(seaNode ? { seaNode } : {}),
    allowUnsealedHost,
    ...(hostPublicKeys ? { hostPublicKeys } : {}),
    ...(manifestRootPubkey ? { manifestRootPubkey } : {}),
    ...(skipExecutable ? { skipExecutable } : {}),
  });
  const result = await packCandidateArchive({
    stageDir: built.stageDir,
    target,
    tag,
    version,
    sourceCommit,
    outfile,
    manifestRootPubkey: manifestRootPubkey ?? built.manifest.manifestRootPubkey,
  });
  return {
    ...result,
    stageDir: built.stageDir,
    hostPath: built.hostPath,
    archiveSha256: sha256File(result.outfile),
  };
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  try {
    const target = option('--target') ?? `${process.platform}-${process.arch}`;
    const result = await buildCandidate({
      target,
      tag: option('--tag'),
      version: option('--version'),
      sourceCommit: option('--source-commit'),
      ...(option('--out') ? { outfile: resolve(option('--out')) } : {}),
      ...(option('--stage') ? { stageDir: resolve(option('--stage')) } : {}),
      ...(option('--webui-dist') ? { webuiDist: resolve(option('--webui-dist')) } : {}),
      ...(option('--sea-node') ? { seaNode: resolve(option('--sea-node')) } : {}),
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
