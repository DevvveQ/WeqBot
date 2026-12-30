import assert from 'node:assert/strict';
import { createHash, createPublicKey, ECDH, generateKeyPairSync, sign } from 'node:crypto';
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
import { join } from 'node:path';
import { test } from 'node:test';
import { packCandidateArchive, RELEASE_TARGETS, platformMagic } from './release-candidate.mjs';
import { signCandidateArchive } from './sign-release.mjs';
import { createHandoffBundle, extractVerifiedHandoff } from './release-handoff.mjs';
import { signHandoffBundle } from './sign-handoff.mjs';
import { packageSignedReleaseSet } from './package-release.mjs';
import { smokeReleaseArchive } from './smoke-release.mjs';
import { verifyReleaseSums, releaseCommands } from './publish-release.mjs';
import { extractTarGzSync, packDirectoryTarGz, sha256, sha256File } from './release-archive.mjs';
import { assertSeaNodeVersion } from './sea-runtime.mjs';

function fixtureKeys() {
  const ed = generateKeyPairSync('ed25519');
  const edPrivate = ed.privateKey;
  const edPublic = createPublicKey(edPrivate).export({ type: 'spki', format: 'pem' });
  const p256 = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const { x, y } = p256.publicKey.export({ format: 'jwk' });
  const compressed = ECDH.convertKey(
    Buffer.concat([Buffer.from([4]), Buffer.from(x, 'base64url'), Buffer.from(y, 'base64url')]),
    'prime256v1',
    undefined,
    undefined,
    'compressed',
  );
  return {
    edPrivate,
    edPublic,
    edPublicKeys: [edPublic],
    p256Private: p256.privateKey,
    manifestRootPubkey: compressed.toString('hex'),
  };
}

function writeSignedNative(root, target, addonBytes, keys) {
  const [platform, arch] = target.split('-');
  const dir = join(root, 'native', platform, arch);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'nt_helper.node'), addonBytes);
  const sha = sha256(addonBytes);
  const raw = Buffer.from(
    JSON.stringify({
      tag: 'fixture-native',
      commit: 'a'.repeat(40),
      platforms: { [target]: { sha256: sha } },
    }),
  );
  const sig = sign('sha256', Buffer.concat([Buffer.from('NBP-MANIFEST-SIG-V1:'), raw]), {
    key: keys.p256Private,
    dsaEncoding: 'ieee-p1363',
  });
  writeFileSync(
    join(root, 'native', '.installed.json'),
    JSON.stringify({
      tag: 'fixture-native',
      commit: 'a'.repeat(40),
      files: [{ path: `native/${platform}/${arch}/nt_helper.node`, sha256: sha }],
      releaseProof: {
        manifest: raw.toString('base64'),
        signature: `nbp-manifest-sig-v1:${keys.manifestRootPubkey}:${sig.toString('hex')}`,
      },
    }),
  );
  writeFileSync(
    join(root, 'native', 'pinned.json'),
    JSON.stringify({
      tag: 'fixture-native',
      commit: 'a'.repeat(40),
      manifestSha256: createHash('sha256').update(raw).digest('hex'),
      platforms: { [target]: { sha256: sha } },
    }),
  );
}

function syntheticStage(base, target, keys, { hostMode = 0o755 } = {}) {
  const stage = join(base, `stage-${target}`);
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(join(stage, 'packages', 'node', 'src'), { recursive: true });
  mkdirSync(join(stage, 'webui', 'dist'), { recursive: true });
  const spec = RELEASE_TARGETS[target];
  const host = Buffer.concat([platformMagic(spec.platform), Buffer.from(`fixture-${target}`)]);
  writeFileSync(join(stage, spec.hostName), host);
  if (spec.platform !== 'win32') chmodSync(join(stage, spec.hostName), hostMode);
  writeFileSync(join(stage, 'bot-entry.cjs'), 'module.exports = () => {};\n');
  writeFileSync(join(stage, 'packages/node/src/cli.mjs'), `// cli ${target}\n`);
  writeFileSync(join(stage, 'packages/node/src/daemon.mjs'), `// daemon ${target}\n`);
  writeFileSync(join(stage, 'packages/node/config.example.json'), '{}\n');
  writeFileSync(join(stage, 'webui/dist/index.html'), '<!doctype html>\n');
  writeFileSync(join(stage, 'webui/dist/.hidden-asset'), 'hidden\n');
  writeSignedNative(stage, target, Buffer.from(`native-${target}-${'n'.repeat(300)}`), keys);
  return stage;
}

test('五端候选归档、摘要往返、受控签名、重新组包、解压与校验', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'weqbot-release-chain-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const keys = fixtureKeys();
  const version = '1.2.3';
  const tag = 'v1.2.3';
  const sourceCommit = 'b'.repeat(40);
  const candidates = [];
  for (const target of Object.keys(RELEASE_TARGETS)) {
    const stage = syntheticStage(base, target, keys);
    const outfile = join(base, `weqbot-candidate-${target}.tar.gz`);
    const packed = await packCandidateArchive({
      stageDir: stage,
      target,
      tag,
      version,
      sourceCommit,
      outfile,
      manifestRootPubkey: keys.manifestRootPubkey,
    });
    assert.equal(packed.sha256, sha256File(outfile));
    // 等价上传/下载：只搬运归档字节
    const uploaded = join(base, `uploaded-${target}.tar.gz`);
    copyFileSync(outfile, uploaded);
    assert.equal(sha256File(uploaded), packed.sha256);
    candidates.push({ target, path: uploaded });
  }
  const handoffOut = join(base, 'handoff.tar.gz');
  const handoff = await createHandoffBundle({
    candidateArchives: candidates,
    outfile: handoffOut,
    tag,
    version,
    sourceCommit,
    manifestRootPubkey: keys.manifestRootPubkey,
  });
  const downloadedHandoff = join(base, 'downloaded-handoff.tar.gz');
  copyFileSync(handoffOut, downloadedHandoff);
  assert.equal(sha256File(downloadedHandoff), handoff.sha256);
  const verified = extractVerifiedHandoff(downloadedHandoff, {
    expectedSha256: handoff.sha256,
    expected: { tag, version, sourceCommit },
    manifestRootPubkey: keys.manifestRootPubkey,
  });
  try {
    assert.equal(verified.handoff.targets.length, 5);
    assert.ok(existsSync(join(verified.workDir, verified.handoff.targets[0].file)));
  } finally {
    rmSync(verified.workDir, { recursive: true, force: true });
  }
  // 错摘要/错源码提交拒绝
  assert.throws(
    () =>
      extractVerifiedHandoff(downloadedHandoff, {
        expectedSha256: '0'.repeat(64),
        manifestRootPubkey: keys.manifestRootPubkey,
      }),
    /交接包摘要不匹配/,
  );
  assert.throws(
    () =>
      extractVerifiedHandoff(downloadedHandoff, {
        expected: { sourceCommit: 'c'.repeat(40) },
        manifestRootPubkey: keys.manifestRootPubkey,
      }),
    /sourceCommit 不匹配/,
  );
  // 签名
  const signedDir = join(base, 'signed');
  const signed = await signHandoffBundle({
    input: downloadedHandoff,
    outDir: signedDir,
    privateKey: keys.edPrivate,
    publicKeys: keys.edPublicKeys,
    manifestRootPubkey: keys.manifestRootPubkey,
    expectedHandoffSha256: handoff.sha256,
    tag,
    version,
    sourceCommit,
  });
  assert.equal(signed.files.length, 5);
  // 错误密钥/期望摘要拒绝
  const otherKey = generateKeyPairSync('ed25519').privateKey;
  await assert.rejects(
    () =>
      signCandidateArchive({
        input: candidates[0].path,
        output: join(base, 'bad-signed.tar.gz'),
        privateKey: otherKey,
        publicKeys: keys.edPublicKeys,
        manifestRootPubkey: keys.manifestRootPubkey,
        expectedCandidateSha256: sha256File(candidates[0].path),
        sourceCommit,
        tag,
        version,
        target: candidates[0].target,
      }),
    /宿主签名密钥与客户端公钥不匹配/,
  );
  // 两种变体与完整五端重打包
  const fakeNode = join(base, 'fake-node');
  writeFileSync(fakeNode, 'fake node runtime\n');
  chmodSync(fakeNode, 0o755);
  const outDir = join(base, 'release');
  const packaged = await packageSignedReleaseSet({
    signedArchives: signed.files.map((file) => ({ target: file.target, path: file.output })),
    outDir,
    version,
    tag,
    sourceCommit,
    publicKeys: keys.edPublicKeys,
    manifestRootPubkey: keys.manifestRootPubkey,
    nodeBinary: fakeNode,
  });
  assert.equal(packaged.artifacts.length, 10);
  assert.equal(verifyReleaseSums(outDir).length, 10);
  const sums = readFileSync(join(outDir, 'SHA256SUMS.txt'), 'utf8');
  assert.equal(sums.trim().split('\n').length, 10);
  // 五端十包结构校验；当前平台执行启动校验
  for (const artifact of packaged.artifacts) {
    const target = artifact.target;
    const variant = artifact.variant;
    const result = smokeReleaseArchive({
      archive: artifact.path,
      target,
      variant,
      version,
      tag,
      sourceCommit,
      expectedArchiveSha256: artifact.sha256,
      publicKeys: keys.edPublicKeys,
      manifestRootPubkey: keys.manifestRootPubkey,
      runHost: false,
    });
    assert.ok(result.files.includes('native/.installed.json'));
    assert.ok(result.files.includes('weq-bot.sig'));
    if (variant === 'with-node')
      assert.ok(result.files.includes('node') || result.files.includes('node.exe'));
    else assert.ok(!result.files.includes('node') && !result.files.includes('node.exe'));
  }
  // hidden 文件/摘要/身份错误拒绝
  const archive = packaged.artifacts.find(
    (a) => a.target === 'linux-x64' && a.variant === 'self-node',
  );
  assert.throws(
    () =>
      smokeReleaseArchive({
        archive: archive.path,
        target: 'linux-x64',
        variant: 'self-node',
        version: '9.9.9',
        tag,
        sourceCommit,
        publicKeys: keys.edPublicKeys,
        manifestRootPubkey: keys.manifestRootPubkey,
        runHost: false,
      }),
    /身份字段与预期不符/,
  );
  assert.throws(
    () =>
      smokeReleaseArchive({
        archive: archive.path,
        target: 'win32-x64',
        variant: 'self-node',
        version,
        tag,
        sourceCommit,
        publicKeys: keys.edPublicKeys,
        manifestRootPubkey: keys.manifestRootPubkey,
        runHost: false,
      }),
    /身份字段与预期不符|平台|缺少/,
  );
  // 缺 hidden 安装记录必须拒绝
  const missingHiddenRoot = join(base, 'missing-hidden');
  extractTarGzSync(archive.path, missingHiddenRoot);
  rmSync(join(missingHiddenRoot, 'weqbot/native/.installed.json'));
  const missingHiddenArchive = join(base, 'missing-hidden.tar.gz');
  await packDirectoryTarGz(join(missingHiddenRoot, 'weqbot'), missingHiddenArchive, {
    top: 'weqbot',
  });
  assert.throws(
    () =>
      smokeReleaseArchive({
        archive: missingHiddenArchive,
        target: 'linux-x64',
        variant: 'self-node',
        version,
        tag,
        sourceCommit,
        publicKeys: keys.edPublicKeys,
        manifestRootPubkey: keys.manifestRootPubkey,
        runHost: false,
      }),
    /摘要|缺件|缺少/,
  );
  // SEA 构建环境固定兼容版本
  assert.throws(() => assertSeaNodeVersion('22.23.5'), /26\.13\.1/);
  assert.throws(() => assertSeaNodeVersion('24.22.3'), /26\.13\.1/);
  assert.doesNotThrow(() => assertSeaNodeVersion('26.13.1'));
  assert.doesNotThrow(() => assertSeaNodeVersion('26.15.1'));
  // 发布工作流：构建/打包/smoke 不持有签名私钥；受控签名与发布只运行固定可信工具提交
  const workflow = readFileSync(
    new URL('../.github/workflows/release.yml', import.meta.url),
    'utf8',
  );
  const jobSection = (name) => {
    const pattern = new RegExp(`^  ${name}:$`, 'm');
    const match = pattern.exec(workflow);
    assert.ok(match, `缺少 job ${name}`);
    const rest = workflow.slice(match.index + match[0].length);
    const next = /^ {2}[a-zA-Z0-9_-]+:$/m.exec(rest);
    return workflow.slice(
      match.index,
      next ? match.index + match[0].length + next.index : undefined,
    );
  };
  for (const job of ['verify', 'build-candidates', 'handoff', 'package', 'verify-packages']) {
    assert.doesNotMatch(
      jobSection(job),
      /secrets\.(?:WEQ|WEQBOT)_RELEASE_SIGNING_KEY|(?:WEQ|WEQBOT)_RELEASE_SIGNING_KEY\s*:/,
      `${job} 不应持有签名私钥`,
    );
  }
  assert.doesNotMatch(
    jobSection('publish'),
    /secrets\.(?:WEQ|WEQBOT)_RELEASE_SIGNING_KEY|(?:WEQ|WEQBOT)_RELEASE_SIGNING_KEY\s*:/,
  );
  const signJob = jobSection('sign-controlled');
  assert.match(signJob, /WEQBOT_RELEASE_SIGNING_KEY/);
  assert.match(signJob, /environment: weqbot-release-signing/);
  assert.match(signJob, /permissions:\s*\n\s*contents: read/);
  assert.match(signJob, /WEQBOT_TRUSTED_TOOLS_COMMIT/);
  assert.match(signJob, /path: \.tools/);
  assert.doesNotMatch(
    signJob,
    /ref: \$\{\{\s*(?:github\.event\.inputs\.tag|github\.ref|needs\.identity\.outputs\.source_commit)/,
  );
  assert.match(signJob, /verify-release-tag\.mjs/);
  assert.match(signJob, /\.tools\/scripts\/sign-handoff\.mjs/);
  const publishJob = jobSection('publish');
  assert.match(publishJob, /WEQBOT_TRUSTED_TOOLS_COMMIT/);
  assert.match(publishJob, /path: \.tools/);
  assert.doesNotMatch(
    publishJob,
    /ref: \$\{\{\s*(?:github\.event\.inputs\.tag|github\.ref|needs\.identity\.outputs\.source_commit)/,
  );
  assert.match(publishJob, /verify-release-tag\.mjs/);
  assert.match(publishJob, /\.tools\/scripts\/publish-release\.mjs/);
  assert.match(publishJob, /--source-commit/);
  assert.match(workflow, /vars\.WEQBOT_CONTROLLED_SIGNING == 'true'/);
  assert.match(workflow, /vars\.WEQBOT_TRUSTED_TOOLS_COMMIT != ''/);
  assert.match(
    jobSection('build-candidates'),
    /ref: \$\{\{\s*needs\.identity\.outputs\.source_commit\s*\}\}/,
  );
  assert.match(
    jobSection('verify'),
    /ref: \$\{\{\s*needs\.identity\.outputs\.source_commit\s*\}\}/,
  );
  assert.match(workflow, /verify-release-tag\.mjs/);
  assert.match(workflow, /WEQBOT_SEA_NODE_VERSION: "26\.13\.1"/);
  assert.match(workflow, /GH_REPO: \$\{\{ github\.repository \}\}/);
  assert.match(publishJob, /--repo "\$REPO"/);
  assert.match(workflow, /目标仓库：/);
  assert.match(workflow, /publish-release\.mjs --repo \$\{REPO\}/);
  assert.match(workflow, /内置固定运行时，不需要系统 Node\.js/);
  assert.match(workflow, /native\/<platform>\/<arch>\/nt_helper\.node/);
  assert.doesNotMatch(workflow, /需要 Node\.js ≥ 22\.12\.0/);
  assert.doesNotMatch(workflow, /原生组件目录可用/);
  // 发布命令保留 tag/预发布/覆盖语义
  const repo = 'owner/repo';
  const commands = releaseCommands({
    repo,
    tag,
    version: '1.2.3-beta.1',
    assets: ['a.tar.gz', 'SHA256SUMS.txt'],
    notesFile: 'notes.md',
    releaseExists: false,
  });
  assert.deepEqual(commands[0].slice(0, 3), ['release', 'create', tag]);
  assert.ok(commands[0].includes('--prerelease'));
  assert.ok(commands[0].includes('--verify-tag'));
  assert.ok(commands[0].includes('SHA256SUMS.txt'));
  assert.ok(commands[0].includes('--repo') && commands[0].includes(repo));
  const editCommands = releaseCommands({
    repo,
    tag,
    version,
    assets: ['a.tar.gz', 'SHA256SUMS.txt'],
    notesFile: 'notes.md',
    releaseExists: true,
  });
  assert.deepEqual(editCommands[0].slice(0, 3), ['release', 'edit', tag]);
  assert.deepEqual(editCommands[1], [
    'release',
    'upload',
    tag,
    'a.tar.gz',
    'SHA256SUMS.txt',
    '--clobber',
    '--repo',
    repo,
  ]);
});
