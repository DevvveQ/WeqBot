import assert from 'node:assert/strict';
import { createHash, ECDH, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { authenticateNativeHost, assertBotHostCapabilities } from '../src/loader';
import { verifyAddonBeforeRequire, verifyP256Signature } from '../src/provenance';

function fakeBinary(platform: NodeJS.Platform): Buffer {
  const bytes = Buffer.alloc(1024, 0x90);
  if (platform === 'darwin') bytes.writeUInt32LE(0xfeedfacf, 0);
  else if (platform === 'linux') Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1]).copy(bytes);
  else bytes.write('MZ', 0, 'ascii');
  return bytes;
}

test('发布清单原始字节签名、平台摘要、pin 与文件篡改校验', () => {
  const root = mkdtempSync(join(tmpdir(), 'weqbot-host-proof-'));
  try {
    const platform = 'darwin';
    const arch = 'arm64';
    const nativeRoot = join(root, 'native');
    const platformDir = join(nativeRoot, platform, arch);
    mkdirSync(platformDir, { recursive: true });
    const addon = join(platformDir, 'nt_helper.node');
    const bytes = fakeBinary(platform);
    writeFileSync(addon, bytes);
    const sha = createHash('sha256').update(bytes).digest('hex');
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const { x, y } = publicKey.export({ format: 'jwk' });
    const pub = ECDH.convertKey(
      Buffer.concat([Buffer.from([4]), Buffer.from(x!, 'base64url'), Buffer.from(y!, 'base64url')]),
      'prime256v1',
      undefined,
      undefined,
      'compressed',
    ) as Buffer;
    const pubHex = pub.toString('hex');
    const raw = Buffer.from(
      JSON.stringify({
        tag: 'fixture',
        commit: 'a'.repeat(40),
        platforms: { 'darwin-arm64': { sha256: sha } },
      }),
    );
    const signature = sign('sha256', Buffer.concat([Buffer.from('NBP-MANIFEST-SIG-V1:'), raw]), {
      key: privateKey,
      dsaEncoding: 'ieee-p1363',
    });
    const marker = {
      tag: 'fixture',
      commit: 'a'.repeat(40),
      files: [{ path: 'native/darwin/arm64/nt_helper.node', sha256: sha }],
      releaseProof: {
        manifest: raw.toString('base64'),
        signature: `nbp-manifest-sig-v1:${pubHex}:${signature.toString('hex')}`,
      },
    };
    const pin = {
      manifestSha256: createHash('sha256').update(raw).digest('hex'),
      platforms: { 'darwin-arm64': { sha256: sha } },
    };
    writeFileSync(join(nativeRoot, '.installed.json'), JSON.stringify(marker));
    writeFileSync(join(nativeRoot, 'pinned.json'), JSON.stringify(pin));
    const verify = (requireProof = true) =>
      verifyAddonBeforeRequire(addon, nativeRoot, {
        platform,
        arch,
        expectedPubkeyHex: pubHex,
        requireReleaseProof: requireProof,
      });
    assert.deepEqual(verify(), { sealActive: false });

    // 篡改原生文件 1 字节
    const tampered = Buffer.from(bytes);
    tampered[400] = (tampered[400] ?? 0) ^ 0xff;
    writeFileSync(addon, tampered);
    assert.throws(verify, /SHA-256 mismatch/);
    writeFileSync(addon, bytes);

    // 错误 pin
    writeFileSync(
      join(nativeRoot, 'pinned.json'),
      JSON.stringify({
        ...pin,
        platforms: { 'darwin-arm64': { sha256: 'f'.repeat(64) } },
      }),
    );
    assert.throws(verify, /pin conflicts/);
    writeFileSync(join(nativeRoot, 'pinned.json'), JSON.stringify(pin));

    // release manifest 原始字节被改动
    writeFileSync(
      join(nativeRoot, '.installed.json'),
      JSON.stringify({
        ...marker,
        releaseProof: {
          ...marker.releaseProof,
          manifest: Buffer.concat([raw, Buffer.from(' ')]).toString('base64'),
        },
      }),
    );
    assert.throws(verify, /manifest signature/);
    writeFileSync(join(nativeRoot, '.installed.json'), JSON.stringify(marker));

    // 缺 releaseProof 在固定宿主模式下拒绝
    const { releaseProof: _proof, ...legacy } = marker;
    writeFileSync(join(nativeRoot, '.installed.json'), JSON.stringify(legacy));
    assert.throws(verify, /Missing signed release manifest proof/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('本地开发构建在非固定宿主下跳过旧 releaseProof 与 pinned.json，但固定宿主/打包态及篡改仍拒绝', () => {
  const root = mkdtempSync(join(tmpdir(), 'weqbot-host-localdev-'));
  try {
    const platform = 'darwin';
    const arch = 'arm64';
    const nativeRoot = join(root, 'native');
    const platformDir = join(nativeRoot, platform, arch);
    mkdirSync(platformDir, { recursive: true });
    const addon = join(platformDir, 'nt_helper.node');
    const bytes = fakeBinary(platform);
    writeFileSync(addon, bytes);
    const localSha = createHash('sha256').update(bytes).digest('hex');

    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const { x, y } = publicKey.export({ format: 'jwk' });
    const pub = ECDH.convertKey(
      Buffer.concat([Buffer.from([4]), Buffer.from(x!, 'base64url'), Buffer.from(y!, 'base64url')]),
      'prime256v1',
      undefined,
      undefined,
      'compressed',
    ) as Buffer;
    const pubHex = pub.toString('hex');
    const staleReleaseSha = '1'.repeat(64);
    const raw = Buffer.from(
      JSON.stringify({
        tag: 'nt-helper-stale',
        commit: 'b'.repeat(40),
        platforms: { 'darwin-arm64': { sha256: staleReleaseSha } },
      }),
    );
    const signature = sign('sha256', Buffer.concat([Buffer.from('NBP-MANIFEST-SIG-V1:'), raw]), {
      key: privateKey,
      dsaEncoding: 'ieee-p1363',
    });

    // pinned.json 指向另一个发布版，.installed.json 同时带有本地构建记录与残留的旧 releaseProof
    writeFileSync(
      join(nativeRoot, 'pinned.json'),
      JSON.stringify({
        manifestSha256: '2'.repeat(64),
        platforms: { 'darwin-arm64': { sha256: '3'.repeat(64) } },
      }),
    );
    writeFileSync(
      join(nativeRoot, '.installed.json'),
      JSON.stringify({
        tag: 'nt-helper-stale',
        commit: 'b'.repeat(40),
        files: [{ path: 'native/darwin/arm64/nt_helper.node', sha256: localSha }],
        releaseProof: {
          manifest: raw.toString('base64'),
          signature: `nbp-manifest-sig-v1:${pubHex}:${signature.toString('hex')}`,
        },
        localBuild: { isDev: true, platform: 'darwin-arm64' },
      }),
    );

    // 非固定宿主、非打包开发态允许匹配的本地构建
    assert.deepEqual(
      verifyAddonBeforeRequire(addon, nativeRoot, {
        platform,
        arch,
        expectedPubkeyHex: pubHex,
        requireReleaseProof: false,
        packaged: false,
      }),
      { sealActive: false },
    );

    // 固定宿主或打包态仍然忽略 localBuild 并拒绝
    assert.throws(
      () =>
        verifyAddonBeforeRequire(addon, nativeRoot, {
          platform,
          arch,
          expectedPubkeyHex: pubHex,
          requireReleaseProof: true,
          packaged: true,
        }),
      /Install receipt conflicts with release manifest/,
    );
    assert.throws(
      () =>
        verifyAddonBeforeRequire(addon, nativeRoot, {
          platform,
          arch,
          expectedPubkeyHex: pubHex,
          requireReleaseProof: false,
          packaged: true,
        }),
      /Install receipt conflicts with release manifest/,
    );

    // 篡改本地构建产物 1 字节依然被拒绝
    const tampered = Buffer.from(bytes);
    tampered[400] = (tampered[400] ?? 0) ^ 0xff;
    writeFileSync(addon, tampered);
    assert.throws(
      () =>
        verifyAddonBeforeRequire(addon, nativeRoot, {
          platform,
          arch,
          expectedPubkeyHex: pubHex,
          requireReleaseProof: false,
          packaged: false,
        }),
      /SHA-256 mismatch/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('进程内握手、失败回退与认证后角色能力校验', () => {
  const nonce = randomBytes(32);
  let issued: Buffer | undefined;
  const botCaps = {
    apiVersion: 1,
    role: 'bot' as const,
    authenticated: true,
    hostAuthorization: 'verified' as const,
    capabilities: ['bot.protocol', 'bot.runtime', 'bot.signer'],
  };
  const binding = {
    beginHostAuth(key: Buffer) {
      issued = key;
      return nonce;
    },
    authenticateHost(echo: Buffer, sig: Buffer) {
      return (
        !!issued &&
        echo.equals(nonce) &&
        verifyP256Signature(
          issued,
          Buffer.concat([Buffer.from('NBP-HOST-SESSION-V1:'), nonce, issued]),
          sig,
        )
      );
    },
    getHostCapabilities: () => botCaps,
  };
  assert.equal(authenticateNativeHost(binding, true), true);
  assert.throws(
    () => authenticateNativeHost({ ...binding, beginHostAuth: () => null }, true),
    /refused/,
  );
  assert.equal(authenticateNativeHost({ ...binding, beginHostAuth: () => null }, false), false);
  assert.equal(authenticateNativeHost({}, false), false);
  assert.throws(
    () => authenticateNativeHost({ ...binding, authenticateHost: () => false }, true),
    /failed/,
  );
  assert.deepEqual(assertBotHostCapabilities(binding), botCaps);
  for (const patch of [
    { role: 'compat' as const },
    { role: 'worker' as const },
    { apiVersion: 2 },
    { authenticated: false },
    { hostAuthorization: 'local' as const },
    { capabilities: ['bot.protocol'] },
  ]) {
    assert.throws(
      () =>
        assertBotHostCapabilities({
          ...binding,
          getHostCapabilities: () => ({ ...botCaps, ...patch }),
        }),
      /HOST_CONTRACT_MISMATCH/,
    );
  }
  assert.throws(
    () => assertBotHostCapabilities({ beginHostAuth: binding.beginHostAuth } as never),
    /HOST_CONTRACT_MISMATCH/,
  );
});
