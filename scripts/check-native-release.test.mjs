import assert from 'node:assert/strict';
import { createHash, ECDH, generateKeyPairSync, sign } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  checkNativeRelease,
  inspectNativeBinary,
  selectLatestStableRelease,
} from './check-native-release.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const OLD_TAG = 'nt-helper-20261225-803ad3c';
const NEW_TAG = 'nt-helper-20261229-c182ea8';
const NOW = Date.UTC(2026, 11, 30, 1, 0, 0);
const TARGETS = ['win32-x64', 'linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64'];
const MARKERS = [
  'napi_register_module_v1',
  'getHostCapabilities',
  'beginHostAuth',
  'authenticateHost',
  'scanSignList',
  'signListScannerVersion',
].join('\0');
const FIXTURE_KEY = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });

function fakeBinary(target) {
  if (target.startsWith('linux')) {
    const buffer = Buffer.alloc(256, 0x90);
    Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1]).copy(buffer, 0);
    buffer.writeUInt16LE(target.endsWith('-arm64') ? 0xb7 : 0x3e, 18);
    return buffer;
  }
  if (target.startsWith('darwin')) {
    const buffer = Buffer.alloc(256, 0x90);
    buffer.writeUInt32LE(0xfeedfacf, 0);
    buffer.writeUInt32LE(target.endsWith('-arm64') ? 0x0100000c : 0x01000007, 4);
    return buffer;
  }
  const buffer = Buffer.alloc(256, 0x90);
  buffer.write('MZ', 0, 'ascii');
  buffer.writeUInt32LE(0x40, 0x3c);
  buffer.write('PE\0\0', 0x40, 'ascii');
  buffer.writeUInt16LE(0x8664, 0x44);
  return buffer;
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function makeReleaseFixture({
  tag = NEW_TAG,
  commit = 'c182ea8bc1558e94377428f902db5ec718daaeb2',
  builtAt = '2026-12-29T13:20:26.000Z',
  expiresAt = '2027-02-27T13:20:26.000Z',
  publishedAt = '2026-12-29T14:07:33Z',
  omitTarget,
  mutateManifest,
  signKey,
} = {}) {
  const key = signKey ?? FIXTURE_KEY;
  const { x, y } = key.publicKey.export({ format: 'jwk' });
  const pubHex = ECDH.convertKey(
    Buffer.concat([Buffer.from([4]), Buffer.from(x, 'base64url'), Buffer.from(y, 'base64url')]),
    'prime256v1',
    undefined,
    undefined,
    'compressed',
  ).toString('hex');
  const buffers = {};
  const platforms = {};
  for (const target of TARGETS) {
    if (target === omitTarget) continue;
    const asset = `nt_helper-${target}.node`;
    const buffer = Buffer.concat([fakeBinary(target), Buffer.from(MARKERS)]);
    buffers[asset] = buffer;
    platforms[target] = {
      asset,
      sha256: sha256(buffer),
      size: buffer.length,
    };
  }
  const manifest = {
    tag,
    commit,
    builtAt,
    buildTime: builtAt,
    expiresAt,
    platforms,
    ...(mutateManifest ? mutateManifest(platforms) : {}),
  };
  const raw = Buffer.from(JSON.stringify(manifest));
  const signature = sign('sha256', Buffer.concat([Buffer.from('NBP-MANIFEST-SIG-V1:'), raw]), {
    key: key.privateKey,
    dsaEncoding: 'ieee-p1363',
  });
  const sigText = `nbp-manifest-sig-v1:${pubHex}:${signature.toString('hex')}`;
  const release = {
    tag_name: tag,
    draft: false,
    prerelease: false,
    created_at: publishedAt,
    published_at: publishedAt,
    html_url: `https://example.invalid/${tag}`,
    assets: Object.entries(platforms).map(([, meta]) => ({
      name: meta.asset,
      size: meta.size,
      digest: `sha256:${meta.sha256}`,
    })),
  };
  return { tag, pubHex, raw, sigText, manifest, release, buffers };
}

function pinFrom(fixture, overrides = {}) {
  const validity = fixture.manifest;
  return {
    manifestSha256: sha256(fixture.raw),
    tag: fixture.tag,
    commit: fixture.manifest.commit,
    builtAt: validity.buildTime,
    expiresAt: validity.expiresAt,
    platforms: Object.fromEntries(
      TARGETS.map((target) => [target, { sha256: fixture.manifest.platforms[target].sha256 }]),
    ),
    pinnedAt: '2026-12-25',
    note: '既有说明',
    ...overrides,
  };
}

function setup(t, { pin, fixtures, releases, overrides = {} }) {
  const dir = mkdtempSync(join(tmpdir(), 'weqbot-native-watch-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pinPath = join(dir, 'native', 'pinned.json');
  mkdirSync(join(dir, 'native'), { recursive: true });
  writeFileSync(pinPath, `${JSON.stringify(pin, null, 2)}\n`);
  const outDir = join(dir, 'out');
  const byTag = new Map(fixtures.map((fixture) => [fixture.tag, fixture]));
  const options = {
    repo: 'DevvveQ/nt_helper_release',
    pinPath,
    outDir,
    now: NOW,
    expectedPubkeyHex: fixtures[0].pubHex,
    fetchReleases: async () => releases,
    fetchManifest: async (_repo, tag) => {
      const fixture = byTag.get(tag);
      if (!fixture) throw new Error(`missing fixture ${tag}`);
      return { raw: fixture.raw, sigText: fixture.sigText };
    },
    readAsset: async (_repo, tag, asset) => {
      const fixture = byTag.get(tag);
      if (!fixture?.buffers[asset]) throw new Error(`missing asset fixture ${tag}/${asset}`);
      return fixture.buffers[asset];
    },
    probeAddon: () => ({
      exports: [
        'getHostCapabilities',
        'beginHostAuth',
        'authenticateHost',
        'scanSignList',
        'signListScannerVersion',
        'checkSigner',
      ],
      initStatus: 0,
      buildInfo: { buildTime: 1798550426, expireTime: 1803734426, validitySecs: 5184000 },
    }),
    verifySeal: () => ({ active: true, valid: true }),
    ...overrides,
  };
  return { dir, pinPath, outDir, options };
}

function makeOlderFixture() {
  return makeReleaseFixture({
    tag: OLD_TAG,
    commit: '803ad3cfafdb8275941f8ce44b34ae10d731b160',
    builtAt: '2026-12-25T22:01:21.000Z',
    expiresAt: '2027-02-23T22:01:21.000Z',
    publishedAt: '2026-12-25T22:26:44Z',
  });
}

function makeNewerFixture(options = {}) {
  return makeReleaseFixture({ tag: NEW_TAG, ...options });
}

test('当前正式 tag、平台摘要与资产元数据一致时保持 current 且不建候选', async (t) => {
  const current = makeOlderFixture();
  const pin = pinFrom(current);
  const { pinPath, outDir, options } = setup(t, {
    pin,
    fixtures: [current],
    releases: [current.release],
  });
  const before = readFileSync(pinPath, 'utf8');
  const report = await checkNativeRelease(options);
  assert.equal(report.status, 'current');
  assert.equal(report.errorCode, null);
  assert.equal(report.checks.manifest.signatureValid, true);
  assert.equal(report.checks.assets.metadataVerified, true);
  assert.equal(report.candidate, null);
  assert.equal(existsSync(join(outDir, 'candidates')), false);
  assert.equal(readFileSync(pinPath, 'utf8'), before);
  assert.equal(existsSync(join(outDir, 'report.json')), true);
});

test('较新正式 tag 生成候选 pin/diff 并二次执行幂等', async (t) => {
  const old = makeOlderFixture();
  const newer = makeNewerFixture();
  const pin = pinFrom(old);
  const { pinPath, outDir, options } = setup(t, {
    pin,
    fixtures: [old, newer],
    releases: [newer.release, old.release],
  });
  const beforePin = readFileSync(pinPath, 'utf8');
  const first = await checkNativeRelease(options);
  assert.equal(first.status, 'candidate');
  assert.equal(first.candidate.ready, true);
  assert.equal(first.candidate.tag, NEW_TAG);
  assert.equal(first.candidate.created, true);
  assert.equal(first.candidate.pin.manifestSha256, sha256(newer.raw));
  assert.equal(first.candidate.pin.note, '既有说明');
  assert.deepEqual(Object.keys(first.candidate.pin.platforms), TARGETS);
  assert.match(readFileSync(first.candidate.diffFile, 'utf8'), new RegExp(`\\+.*${NEW_TAG}`));
  assert.equal(first.interfaces.missingE.length, 0);
  assert.equal(first.interfaces.missingB.length, 0);
  assert.equal(readFileSync(pinPath, 'utf8'), beforePin);

  const pinnedText = readFileSync(first.candidate.pinFile, 'utf8');
  const diffText = readFileSync(first.candidate.diffFile, 'utf8');
  const pinMtime = statSync(first.candidate.pinFile).mtimeMs;
  const second = await checkNativeRelease({ ...options, now: NOW + 3_600_000 });
  assert.equal(second.status, 'candidate');
  assert.equal(second.candidate.created, false);
  assert.equal(readFileSync(second.candidate.pinFile, 'utf8'), pinnedText);
  assert.equal(readFileSync(second.candidate.diffFile, 'utf8'), diffText);
  assert.equal(statSync(second.candidate.pinFile).mtimeMs, pinMtime);
  assert.equal(readFileSync(pinPath, 'utf8'), beforePin);

  writeFileSync(second.candidate.pinFile, `${pinnedText}\n`);
  const conflict = await checkNativeRelease(options);
  assert.equal(conflict.status, 'error');
  assert.equal(conflict.errorCode, 'CANDIDATE_CONFLICT');
  assert.equal(
    readFileSync(conflict.candidate?.pinFile ?? second.candidate.pinFile, 'utf8').includes('"tag"'),
    true,
  );
  assert.equal(readFileSync(pinPath, 'utf8'), beforePin);
  assert.equal(existsSync(outDir), true);
});

test('草稿和预发布被排除，不触发候选', async (t) => {
  const current = makeOlderFixture();
  const newer = makeNewerFixture();
  const pin = pinFrom(current);
  const { pinPath, options } = setup(t, {
    pin,
    fixtures: [current],
    releases: [
      { ...newer.release, prerelease: true },
      { ...newer.release, tag_name: `${NEW_TAG}-pre` },
      { ...newer.release, draft: true },
      current.release,
    ],
  });
  const before = readFileSync(pinPath, 'utf8');
  const report = await checkNativeRelease(options);
  assert.equal(report.status, 'current');
  assert.equal(report.latestStable.tag, OLD_TAG);
  assert.equal(report.candidate, null);
  assert.equal(readFileSync(pinPath, 'utf8'), before);
  assert.equal(selectLatestStableRelease([{ tag_name: NEW_TAG, draft: true }]), undefined);
});

test('到期前和已过期给出明确提示且不修改 pin', async (t) => {
  const soon = makeReleaseFixture({
    tag: OLD_TAG,
    publishedAt: '2026-12-25T22:26:44Z',
    expiresAt: '2027-01-03T00:00:00.000Z',
  });
  const pinSoon = pinFrom(soon);
  const soonSetup = setup(t, {
    pin: pinSoon,
    fixtures: [soon],
    releases: [soon.release],
  });
  const soonReport = await checkNativeRelease(soonSetup.options);
  assert.equal(soonReport.status, 'current');
  assert.equal(soonReport.checks.manifestExpiry.warning, true);
  assert.equal(soonReport.checks.manifestExpiry.expired, false);
  assert.ok(soonReport.warnings.some((message) => message.includes('即将到期')));

  const expired = makeReleaseFixture({
    tag: OLD_TAG,
    builtAt: '2026-10-01T00:00:00.000Z',
    expiresAt: '2026-12-01T00:00:00.000Z',
    publishedAt: '2026-12-25T22:26:44Z',
  });
  const expiredSetup = setup(t, {
    pin: pinFrom(expired, { expiresAt: '2026-12-01T00:00:00.000Z' }),
    fixtures: [expired],
    releases: [expired.release],
  });
  const expiredReport = await checkNativeRelease(expiredSetup.options);
  assert.equal(expiredReport.status, 'current');
  assert.equal(expiredReport.checks.manifestExpiry.expired, true);
  assert.ok(expiredReport.warnings.some((message) => message.includes('已过期')));
  assert.equal(
    readFileSync(expiredSetup.pinPath, 'utf8'),
    `${JSON.stringify(pinFrom(expired, { expiresAt: '2026-12-01T00:00:00.000Z' }), null, 2)}\n`,
  );
});

test('缺平台和坏清单/密封证明均拒绝且不产生候选', async (t) => {
  const old = makeOlderFixture();
  const missing = makeNewerFixture({ omitTarget: 'linux-arm64' });
  const missingSetup = setup(t, {
    pin: pinFrom(old),
    fixtures: [old, missing],
    releases: [missing.release],
  });
  const missingReport = await checkNativeRelease(missingSetup.options);
  assert.equal(missingReport.status, 'error');
  assert.equal(missingReport.errorCode, 'MISSING_PLATFORM');
  assert.equal(existsSync(join(missingSetup.outDir, 'candidates')), false);
  assert.equal(
    readFileSync(missingSetup.pinPath, 'utf8'),
    `${JSON.stringify(pinFrom(old), null, 2)}\n`,
  );

  const badSig = makeNewerFixture();
  badSig.sigText = `${badSig.sigText.slice(0, -2)}00`;
  const badSigSetup = setup(t, {
    pin: pinFrom(old),
    fixtures: [old, badSig],
    releases: [badSig.release],
  });
  const badSigReport = await checkNativeRelease(badSigSetup.options);
  assert.equal(badSigReport.status, 'error');
  assert.equal(badSigReport.errorCode, 'BAD_MANIFEST_SIGNATURE');
  assert.equal(existsSync(join(badSigSetup.outDir, 'candidates')), false);

  const badSeal = makeNewerFixture();
  const badSealSetup = setup(t, {
    pin: pinFrom(old),
    fixtures: [old, badSeal],
    releases: [badSeal.release],
    overrides: {
      verifySeal: () => ({ active: true, valid: false, reason: 'bad seal signature' }),
    },
  });
  const badSealReport = await checkNativeRelease(badSealSetup.options);
  assert.equal(badSealReport.status, 'error');
  assert.equal(badSealReport.errorCode, 'SEAL_INVALID');
  assert.equal(existsSync(join(badSealSetup.outDir, 'candidates')), false);
});

test('同 tag 清单或资产变更均判定漂移并拒绝', async (t) => {
  const current = makeOlderFixture();
  const pin = pinFrom(current);
  const changed = makeReleaseFixture({
    tag: OLD_TAG,
    commit: current.manifest.commit,
    builtAt: '2026-12-25T22:05:00.000Z',
    expiresAt: '2027-02-23T22:01:21.000Z',
    publishedAt: '2026-12-25T22:26:44Z',
  });
  const manifestDrift = setup(t, {
    pin,
    fixtures: [changed],
    releases: [changed.release],
  });
  const manifestReport = await checkNativeRelease(manifestDrift.options);
  assert.equal(manifestReport.status, 'error');
  assert.equal(manifestReport.errorCode, 'SAME_TAG_DRIFT');
  assert.equal(readFileSync(manifestDrift.pinPath, 'utf8'), `${JSON.stringify(pin, null, 2)}\n`);

  const assetChanged = makeOlderFixture();
  assetChanged.release = {
    ...assetChanged.release,
    assets: assetChanged.release.assets.map((asset, index) =>
      index === 0 ? { ...asset, digest: `sha256:${'0'.repeat(64)}` } : asset,
    ),
  };
  const assetDrift = setup(t, {
    pin,
    fixtures: [assetChanged],
    releases: [assetChanged.release],
  });
  const assetReport = await checkNativeRelease(assetDrift.options);
  assert.equal(assetReport.status, 'error');
  assert.equal(assetReport.errorCode, 'SAME_TAG_DRIFT');
});

test('网络失败保留 pin 并写错误报告；拒绝降级', async (t) => {
  const current = makeOlderFixture();
  const pin = pinFrom(current);
  const offline = setup(t, {
    pin,
    fixtures: [current],
    releases: [current.release],
    overrides: {
      fetchReleases: async () => {
        throw new Error('socket hang up');
      },
    },
  });
  const before = readFileSync(offline.pinPath, 'utf8');
  const offlineReport = await checkNativeRelease(offline.options);
  assert.equal(offlineReport.status, 'error');
  assert.equal(offlineReport.errorCode, 'NETWORK_ERROR');
  assert.equal(readFileSync(offline.pinPath, 'utf8'), before);
  const saved = JSON.parse(readFileSync(join(offline.outDir, 'report.json'), 'utf8'));
  assert.equal(saved.errorCode, 'NETWORK_ERROR');
  assert.equal(saved.pinRetained, true);
  assert.equal(existsSync(join(offline.outDir, 'candidates')), false);

  const newer = makeNewerFixture();
  const downgrade = setup(t, {
    pin: pinFrom(newer),
    fixtures: [current, newer],
    releases: [current.release],
    overrides: { expectedPubkeyHex: newer.pubHex },
  });
  const downgradeReport = await checkNativeRelease(downgrade.options);
  assert.equal(downgradeReport.status, 'error');
  assert.equal(downgradeReport.errorCode, 'DOWNGRADE_REFUSED');
  assert.equal(existsSync(join(downgrade.outDir, 'candidates')), false);
});

test('缺少 E 角色/B 扫描接口时候选仍可审阅但明确阻塞', async (t) => {
  const old = makeOlderFixture();
  const newer = makeNewerFixture();
  const probe = setup(t, {
    pin: pinFrom(old),
    fixtures: [old, newer],
    releases: [newer.release],
    overrides: {
      probeAddon: () => ({
        exports: ['getInitStatus', 'checkSigner', 'beginHostAuth', 'authenticateHost'],
        initStatus: 0,
        buildInfo: { buildTime: 1798550426, expireTime: 1803734426 },
      }),
    },
  });
  const report = await checkNativeRelease(probe.options);
  assert.equal(report.status, 'blocked');
  assert.equal(report.errorCode, 'INTERFACE_OR_SELFCHECK_BLOCKED');
  assert.equal(report.candidate.reviewable, true);
  assert.equal(report.candidate.ready, false);
  assert.ok(report.interfaces.missingE.includes('getHostCapabilities'));
  assert.ok(report.interfaces.missingB.includes('scanSignList'));
  assert.ok(report.interfaces.missingB.includes('signListScannerVersion'));
  assert.ok(report.blockers.some((line) => line.includes('E 宿主角色接口')));
  assert.ok(report.blockers.some((line) => line.includes('B 扫描接口')));
  assert.equal(existsSync(report.candidate.pinFile), true);
  assert.equal(existsSync(report.candidate.diffFile), true);
});

test('五端二进制格式与架构检查可识别错配', () => {
  for (const target of TARGETS) {
    const result = inspectNativeBinary(
      Buffer.concat([fakeBinary(target), Buffer.from(MARKERS)]),
      target,
    );
    assert.equal(result.arch, target.endsWith('-arm64') ? 'arm64' : 'x64');
    assert.equal(result.napiRegister, true);
  }
  assert.throws(
    () =>
      inspectNativeBinary(
        Buffer.concat([fakeBinary('linux-arm64'), Buffer.from(MARKERS)]),
        'linux-x64',
      ),
    /架构不符|不是 ELF/,
  );
});

test('检查工作流仅有只读权限、定时与手动入口且不下发密钥', () => {
  const workflow = readFileSync(
    join(root, '.github', 'workflows', 'native-release-watch.yml'),
    'utf8',
  );
  assert.match(workflow, /schedule:/);
  assert.match(workflow, /workflow_dispatch:/);
  assert.match(workflow, /permissions:\s*\n\s*contents:\s*read/);
  assert.doesNotMatch(workflow, /contents:\s*write/);
  assert.doesNotMatch(workflow, /secrets\./);
  assert.doesNotMatch(workflow, /SIGNING_KEY|RELEASE_SIGNING/);
  assert.match(workflow, /check-native-release\.mjs/);
  assert.match(workflow, /persist-credentials:\s*false/);
});
