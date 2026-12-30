#!/usr/bin/env node
/**
 * 离线发布全链验收（测试密钥 + test-host-proofs native）：
 * 构建宿主 → 候选归档 → 上传/下载等价往返 → 交接包 → 受控签名 → 重新组包
 * → 解压/结构校验 → 目标平台两种变体再启动自检。不代表正式密封产物通过。
 */
import assert from 'node:assert/strict';
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  ECDH,
  generateKeyPairSync,
  sign,
} from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bundleBotEntries } from './build-host.mjs';
import { createHostStage } from './host-stage.mjs';
import {
  packCandidateArchive,
  platformMagic,
  RELEASE_TARGETS,
  targetSpec,
} from './release-candidate.mjs';
import { createHandoffBundle, extractVerifiedHandoff } from './release-handoff.mjs';
import { signHandoffBundle } from './sign-handoff.mjs';
import { packageSignedReleaseSet } from './package-release.mjs';
import { smokeReleaseArchive } from './smoke-release.mjs';
import { verifyReleaseSums } from './publish-release.mjs';
import { sha256, sha256File } from './release-archive.mjs';
import { createNodeDistFetchRouter, createNodeDistFixture } from './test-node-dist-fixture.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const args = process.argv.slice(2);
const opt = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};
const nativeSource = resolve(opt('--native') ?? join(root, 'target/debug/libnt_helper.so'));
if (!existsSync(nativeSource)) throw new Error(`缺少测试 native：${nativeSource}`);
const workParent = resolve(opt('--work-parent') ?? tmpdir());
mkdirSync(workParent, { recursive: true });
const work = mkdtempSync(join(workParent, 'weqbot release chain '));
const target = `${process.platform}-${process.arch}`;
if (!RELEASE_TARGETS[target]) throw new Error(`不支持的本地目标：${target}`);

let passed = 0;
const pass = (name, detail = '') => {
  passed += 1;
  process.stdout.write(`PASS ${name}${detail ? ` — ${detail}` : ''}\n`);
};

const edSeed = Buffer.alloc(32, 0x45);
const edPrivate = createPrivateKey({
  key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), edSeed]),
  format: 'der',
  type: 'pkcs8',
});
const edPublic = createPublicKey(edPrivate).export({ type: 'spki', format: 'pem' });
const p256 = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const { x, y } = p256.publicKey.export({ format: 'jwk' });
const manifestRootPubkey = ECDH.convertKey(
  Buffer.concat([Buffer.from([4]), Buffer.from(x, 'base64url'), Buffer.from(y, 'base64url')]),
  'prime256v1',
  undefined,
  undefined,
  'compressed',
).toString('hex');

function writeNativeFixture(destRoot, targetName, bytes) {
  const spec = targetSpec(targetName);
  const dir = join(destRoot, 'native', spec.platform, spec.arch);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'nt_helper.node'), bytes);
  const sha = sha256(bytes);
  const raw = Buffer.from(
    JSON.stringify({
      tag: 'fixture-release-native',
      commit: 'a'.repeat(40),
      platforms: { [targetName]: { sha256: sha } },
    }),
  );
  const signature = sign('sha256', Buffer.concat([Buffer.from('NBP-MANIFEST-SIG-V1:'), raw]), {
    key: p256.privateKey,
    dsaEncoding: 'ieee-p1363',
  });
  writeFileSync(
    join(destRoot, 'native', '.installed.json'),
    JSON.stringify({
      tag: 'fixture-release-native',
      commit: 'a'.repeat(40),
      files: [{ path: `native/${spec.platform}/${spec.arch}/nt_helper.node`, sha256: sha }],
      releaseProof: {
        manifest: raw.toString('base64'),
        signature: `nbp-manifest-sig-v1:${manifestRootPubkey}:${signature.toString('hex')}`,
      },
    }),
  );
  writeFileSync(
    join(destRoot, 'native', 'pinned.json'),
    JSON.stringify({
      tag: 'fixture-release-native',
      commit: 'a'.repeat(40),
      manifestSha256: createHash('sha256').update(raw).digest('hex'),
      platforms: { [targetName]: { sha256: sha } },
    }),
  );
}

function createSyntheticStage(stage, targetName) {
  const spec = targetSpec(targetName);
  mkdirSync(join(stage, 'packages', 'node', 'src'), { recursive: true });
  mkdirSync(join(stage, 'webui', 'dist'), { recursive: true });
  const host = Buffer.concat([platformMagic(spec.platform), Buffer.from(`fixture-${targetName}`)]);
  writeFileSync(join(stage, spec.hostName), host);
  if (spec.platform !== 'win32') chmodSync(join(stage, spec.hostName), 0o755);
  writeFileSync(join(stage, 'bot-entry.cjs'), 'module.exports = () => {};\n');
  writeFileSync(join(stage, 'packages/node/src/cli.mjs'), `// cli ${targetName}\n`);
  writeFileSync(join(stage, 'packages/node/src/daemon.mjs'), `// daemon ${targetName}\n`);
  writeFileSync(join(stage, 'packages/node/config.example.json'), '{}\n');
  writeFileSync(join(stage, 'webui/dist/index.html'), '<!doctype html>\n');
  writeFileSync(join(stage, 'webui/dist/.hidden-asset'), 'hidden\n');
  writeNativeFixture(stage, targetName, Buffer.from(`native-${targetName}`));
}

async function buildRealStage(base, targetName) {
  const stage = join(base, 'real-repo');
  const webui = join(base, 'webui');
  mkdirSync(join(webui, 'assets'), { recursive: true });
  writeFileSync(join(webui, 'index.html'), '<!doctype html><title>fixture</title>\n');
  writeFileSync(join(webui, 'assets', 'app.js'), 'console.log("fixture");\n');
  writeNativeFixture(stage, targetName, readFileSync(nativeSource));
  const bundles = await bundleBotEntries({
    version: '0.0.0-fixture',
    manifestRootPubkey,
    allowUnsealedHost: true,
  });
  const built = createHostStage({
    stageDir: join(stage, 'weqbot'),
    platform: process.platform,
    arch: process.arch,
    version: '0.0.0-fixture',
    cliBundle: bundles.cli,
    daemonBundle: bundles.daemon,
    webuiDist: webui,
    nativeFile: join(stage, 'native', process.platform, process.arch, 'nt_helper.node'),
    markerFile: join(stage, 'native', '.installed.json'),
    pinFile: join(stage, 'native', 'pinned.json'),
    layout: { base: '.', hostPrefix: '.', copyNative: true },
    hostPublicKeys: [edPublic],
    manifestRootPubkey,
    allowUnsealedHost: true,
  });
  return built.stageDir;
}

try {
  const version = '0.1.3';
  const tag = 'v0.1.3';
  const sourceCommit = 'b'.repeat(40);
  const candidatesDir = join(work, 'candidates');
  mkdirSync(candidatesDir, { recursive: true });
  const candidates = [];
  for (const targetName of Object.keys(RELEASE_TARGETS)) {
    const stage =
      targetName === target
        ? await buildRealStage(join(work, 'real'), targetName)
        : join(work, 'synthetic', targetName);
    if (targetName !== target) createSyntheticStage(stage, targetName);
    const outfile = join(candidatesDir, `weqbot-candidate-${targetName}.tar.gz`);
    await packCandidateArchive({
      stageDir: stage,
      target: targetName,
      tag,
      version,
      sourceCommit,
      outfile,
      manifestRootPubkey,
    });
    candidates.push({ target: targetName, path: outfile });
  }
  pass('五端候选归档', '真实当前平台宿主 + 四端合成身份，hidden 文件与可执行位均入档');

  // 模拟 artifact 上传/下载字节往返
  const uploadedDir = join(work, 'artifact-download');
  mkdirSync(uploadedDir, { recursive: true });
  const downloaded = candidates.map((item) => {
    const path = join(uploadedDir, item.path.split('/').pop());
    copyFileSync(item.path, path);
    assert.equal(sha256File(path), sha256File(item.path));
    return { target: item.target, path };
  });
  const handoffFile = join(work, 'weqbot-handoff.tar.gz');
  const handoff = await createHandoffBundle({
    candidateArchives: downloaded,
    outfile: handoffFile,
    tag,
    version,
    sourceCommit,
    manifestRootPubkey,
  });
  const downloadedHandoff = join(work, 'handoff-after-upload.tar.gz');
  copyFileSync(handoffFile, downloadedHandoff);
  assert.equal(sha256File(downloadedHandoff), handoff.sha256);
  const verifiedHandoff = extractVerifiedHandoff(downloadedHandoff, {
    expectedSha256: handoff.sha256,
    expected: { tag, version, sourceCommit },
    manifestRootPubkey,
  });
  rmSync(verifiedHandoff.workDir, { recursive: true, force: true });
  pass('候选/交接包上传下载等价往返', `handoff sha256=${handoff.sha256}`);

  const signedDir = join(work, 'signed');
  const signed = await signHandoffBundle({
    input: downloadedHandoff,
    outDir: signedDir,
    privateKey: edPrivate,
    publicKeys: [edPublic],
    manifestRootPubkey,
    expectedHandoffSha256: handoff.sha256,
    tag,
    version,
    sourceCommit,
  });
  assert.equal(signed.files.length, 5);
  pass('受控签名交接包', '5 端候选完成 host 签名与签名元数据绑定');

  const nodeCacheDir = join(work, 'node-cache');
  const nodeFixtures = Object.keys(RELEASE_TARGETS).map((targetName) =>
    createNodeDistFixture({
      target: targetName,
      version: '22.23.5',
      binaryBytes: Buffer.from(`offline Node runtime fixture for ${targetName}\n`),
    }),
  );
  const fetchCalls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = createNodeDistFetchRouter(nodeFixtures, fetchCalls);
  const releaseDir = join(work, 'release');
  let packaged;
  try {
    packaged = await packageSignedReleaseSet({
      signedArchives: signed.files.map((item) => ({ target: item.target, path: item.output })),
      outDir: releaseDir,
      version,
      tag,
      sourceCommit,
      publicKeys: [edPublic],
      manifestRootPubkey,
      nodeVersion: '22.23.5',
      nodeCacheDir,
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(packaged.artifacts.length, 10);
  assert.equal(verifyReleaseSums(releaseDir).length, 10);
  for (const fixture of nodeFixtures) {
    assert.ok(fetchCalls.includes(fixture.shasumsUrl), `缺少校验清单请求：${fixture.shasumsUrl}`);
    assert.ok(fetchCalls.includes(fixture.archiveUrl), `缺少官方分发包请求：${fixture.archiveUrl}`);
  }
  assert.equal(fetchCalls.length, nodeFixtures.length * 2);
  pass(
    '重新组包五端 × 两变体',
    '默认 fetchNodeDist 路径 + 离线官方分发包夹具，10 个最终归档与 SHA256SUMS.txt 校验通过',
  );

  for (const artifact of packaged.artifacts) {
    smokeReleaseArchive({
      archive: artifact.path,
      target: artifact.target,
      variant: artifact.variant,
      version,
      tag,
      sourceCommit,
      expectedArchiveSha256: artifact.sha256,
      publicKeys: [edPublic],
      manifestRootPubkey,
      runHost: false,
      workParent: work,
    });
  }
  pass('十包解压与内容校验', 'hidden 安装记录、平台/版本/pin/摘要/权限/缺件全部校验');

  for (const variant of ['self-node', 'with-node']) {
    const artifact = packaged.artifacts.find(
      (item) => item.target === target && item.variant === variant,
    );
    const smoke = smokeReleaseArchive({
      archive: artifact.path,
      target,
      variant,
      version,
      tag,
      sourceCommit,
      expectedArchiveSha256: artifact.sha256,
      publicKeys: [edPublic],
      manifestRootPubkey,
      runHost: true,
      workParent: work,
    });
    assert.ok(smoke.files.includes('native/.installed.json'));
  }
  pass('目标平台两种变体再启动', `${target} self-node 与 with-node 解压后固定宿主认证/自检通过`);

  process.stdout.write(`SUMMARY ${passed} release chain cases passed\n`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
