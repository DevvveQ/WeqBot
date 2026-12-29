import assert from 'node:assert/strict';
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
import { join } from 'node:path';
import test from 'node:test';
import {
  DEFAULT_NODE_VERSION,
  fetchNodeDist,
  nodeDistSpec,
  packageVariant,
} from './package-release.mjs';
import { extractReleaseArchive, writeTarGz, writeZip } from './release-archive.mjs';
import { RELEASE_TARGETS, platformMagic } from './release-candidate.mjs';
import { createNodeDistFetchRouter, createNodeDistFixture } from './test-node-dist-fixture.mjs';

function fixtureSet(version = DEFAULT_NODE_VERSION) {
  return Object.keys(RELEASE_TARGETS).map((target) =>
    createNodeDistFixture({
      target,
      version,
      binaryBytes: Buffer.from(`offline node binary ${target}\n`),
    }),
  );
}

test('默认 fetchNodeDist 覆盖五端官方分发包结构、目标 URL、缓存验证与失败分支', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'weqbot-node-dist-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const fixtures = fixtureSet();
  for (const fixture of fixtures) {
    const cache = join(base, fixture.target);
    const calls = [];
    const fetchFixture = createNodeDistFetchRouter(fixtures, calls);
    const binary = await fetchNodeDist(fixture.target, DEFAULT_NODE_VERSION, cache, {
      fetch: fetchFixture,
    });
    assert.equal(readFileSync(binary, 'utf8'), fixture.binaryBytes.toString('utf8'));
    assert.deepEqual(calls, [fixture.shasumsUrl, fixture.archiveUrl]);
    assert.ok(calls[0].startsWith(`https://nodejs.org/dist/v${DEFAULT_NODE_VERSION}/`));
    assert.equal(calls[0], `https://nodejs.org/dist/v${DEFAULT_NODE_VERSION}/SHASUMS256.txt`);
    assert.ok(existsSync(binary));
    assert.ok(!existsSync(join(cache, fixture.dirName, 'README.md')));
    if (fixture.platform === 'win32') {
      assert.equal(binary.endsWith('node.exe'), true);
    } else {
      assert.equal(binary.endsWith('/bin/node'), true);
      assert.ok(statSync(binary).mode & 0o111);
      assert.ok(!existsSync(join(cache, fixture.dirName, 'bin', 'npm')));
    }
    // 已校验缓存直接命中，不重复下载
    const secondCalls = [];
    const cached = await fetchNodeDist(fixture.target, DEFAULT_NODE_VERSION, cache, {
      fetch: createNodeDistFetchRouter(fixtures, secondCalls),
    });
    assert.equal(cached, binary);
    assert.deepEqual(secondCalls, []);
    // 缓存二进制被篡改时必须拒绝旧缓存并重新按官方清单校验获取
    writeFileSync(binary, 'corrupted cache binary\n');
    const repairCalls = [];
    const repaired = await fetchNodeDist(fixture.target, DEFAULT_NODE_VERSION, cache, {
      fetch: createNodeDistFetchRouter(fixtures, repairCalls),
    });
    assert.equal(readFileSync(repaired, 'utf8'), fixture.binaryBytes.toString('utf8'));
    assert.deepEqual(repairCalls, [fixture.shasumsUrl]);
    // 元数据缺失/旧缓存目录也不能被信任
    rmSync(join(cache, `${fixture.dirName}.verified.json`), { force: true });
    const staleCalls = [];
    await fetchNodeDist(fixture.target, DEFAULT_NODE_VERSION, cache, {
      fetch: createNodeDistFetchRouter(fixtures, staleCalls),
    });
    assert.deepEqual(staleCalls, [fixture.shasumsUrl]);
    // 缓存归档损坏同样重新获取
    writeFileSync(join(cache, fixture.archiveName), 'broken archive bytes');
    const archiveCalls = [];
    await fetchNodeDist(fixture.target, DEFAULT_NODE_VERSION, cache, {
      fetch: createNodeDistFetchRouter(fixtures, archiveCalls),
    });
    assert.deepEqual(archiveCalls, [fixture.shasumsUrl, fixture.archiveUrl]);
  }
});

test('默认 fetchNodeDist 拒绝错误摘要、缺件、缺少执行权限与不支持目标', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'weqbot-node-bad-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const calls = [];
  const good = fixtureSet();
  assert.throws(() => nodeDistSpec('linux-ia32', DEFAULT_NODE_VERSION), /不支持的 Node 运行时目标/);
  // 缺目标可执行文件
  const missing = createNodeDistFixture({
    target: 'linux-x64',
    version: DEFAULT_NODE_VERSION,
    includeBinary: false,
  });
  await assert.rejects(
    () =>
      fetchNodeDist('linux-x64', DEFAULT_NODE_VERSION, join(base, 'missing'), {
        fetch: createNodeDistFetchRouter([missing], calls),
      }),
    /缺少目标文件/,
  );
  // 非可执行权限
  const nonExec = createNodeDistFixture({
    target: 'darwin-arm64',
    version: DEFAULT_NODE_VERSION,
    binaryMode: 0o644,
  });
  await assert.rejects(
    () =>
      fetchNodeDist('darwin-arm64', DEFAULT_NODE_VERSION, join(base, 'mode'), {
        fetch: createNodeDistFetchRouter([nonExec], calls),
      }),
    /可执行权限/,
  );
  // SHASUMS 摘要不符（下载内容被篡改）
  const tampered = {
    ...good.find((item) => item.target === 'linux-arm64'),
    archiveSha256: '0'.repeat(64),
  };
  await assert.rejects(
    () =>
      fetchNodeDist('linux-arm64', DEFAULT_NODE_VERSION, join(base, 'sha'), {
        fetch: createNodeDistFetchRouter([tampered], calls),
      }),
    /摘要与 SHASUMS256 不符/,
  );
  // 自定义 fetch 返回缺少目标行的 SHASUMS
  const missingLineFetch = async (url) => {
    calls.push(url);
    if (url.endsWith('SHASUMS256.txt'))
      return { ok: true, status: 200, text: async () => `${'a'.repeat(64)}  other.tar.gz\n` };
    return {
      ok: false,
      status: 404,
      text: async () => '',
      arrayBuffer: async () => new ArrayBuffer(0),
    };
  };
  await assert.rejects(
    () =>
      fetchNodeDist('linux-x64', DEFAULT_NODE_VERSION, join(base, 'line'), {
        fetch: missingLineFetch,
      }),
    /校验清单缺少/,
  );
  // 下载失败不得写出可信缓存
  const noDownloadFetch = async (url) => {
    calls.push(url);
    if (url.endsWith('SHASUMS256.txt'))
      return {
        ok: true,
        status: 200,
        text: async () =>
          `${good.find((item) => item.target === 'win32-x64').archiveSha256}  node-v${DEFAULT_NODE_VERSION}-win-x64.zip\n`,
      };
    return {
      ok: false,
      status: 503,
      text: async () => '',
      arrayBuffer: async () => new ArrayBuffer(0),
    };
  };
  await assert.rejects(
    () =>
      fetchNodeDist('win32-x64', DEFAULT_NODE_VERSION, join(base, '503'), {
        fetch: noDownloadFetch,
      }),
    /下载失败 503/,
  );
  assert.ok(!existsSync(join(base, '503', `node-v${DEFAULT_NODE_VERSION}-win-x64.verified.json`)));
});

function signedCandidateFor(target, base) {
  const spec = RELEASE_TARGETS[target];
  const rootDir = join(base, `candidate-${target}`);
  mkdirSync(rootDir, { recursive: true });
  const host = Buffer.concat([platformMagic(spec.platform), Buffer.from(`fixture-${target}`)]);
  writeFileSync(join(rootDir, spec.hostName), host);
  return {
    rootDir,
    metadata: {
      schemaVersion: 1,
      role: 'bot',
      target,
      platform: spec.platform,
      arch: spec.arch,
      tag: 'v1.2.3',
      version: '1.2.3',
      sourceCommit: 'b'.repeat(40),
      host: { path: spec.hostName, sha256: 'a'.repeat(64) },
      native: { addonSha256: 'c'.repeat(64), pin: { tag: 'n', manifestSha256: 'd'.repeat(64) } },
    },
    signatureMetadata: {
      target,
      platform: spec.platform,
      arch: spec.arch,
      tag: 'v1.2.3',
      version: '1.2.3',
      sourceCommit: 'b'.repeat(40),
      candidateSha256: 'e'.repeat(64),
      host: { path: spec.hostName, sha256: 'a'.repeat(64) },
      signature: { path: 'weq-bot.sig', sha256: 'f'.repeat(64), length: 64 },
    },
  };
}

test('packageVariant 默认路径不注入 nodeBinary：双变体、五端映射、缺件与缓存命中', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'weqbot-package-default-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const fixtures = fixtureSet();
  const cache = join(base, 'node-cache');
  const fetchCalls = [];
  const fetchFixture = createNodeDistFetchRouter(fixtures, fetchCalls);
  for (const target of Object.keys(RELEASE_TARGETS)) {
    const fixture = fixtures.find((item) => item.target === target);
    const signedCandidate = signedCandidateFor(target, base);
    const outDir = join(base, `out-${target}`);
    const callsBeforeSelf = fetchCalls.length;
    const self = await packageVariant({
      signedCandidate,
      target,
      variant: 'self-node',
      outDir,
      nodeCacheDir: cache,
      nodeFetch: fetchFixture,
    });
    assert.equal(fetchCalls.length, callsBeforeSelf, 'self-node 不应下载 Node 分发包');
    assert.equal(self.name.endsWith(target.startsWith('win32') ? '.zip' : '.tar.gz'), true);
    const withNode = await packageVariant({
      signedCandidate,
      target,
      variant: 'with-node',
      outDir,
      nodeCacheDir: cache,
      nodeFetch: fetchFixture,
    });
    assert.ok(fetchCalls.includes(fixture.shasumsUrl));
    assert.ok(fetchCalls.includes(fixture.archiveUrl));
    const callsBeforeSecond = fetchCalls.length;
    await packageVariant({
      signedCandidate,
      target,
      variant: 'with-node',
      outDir,
      nodeCacheDir: cache,
      nodeFetch: fetchFixture,
    });
    assert.equal(fetchCalls.length, callsBeforeSecond, '同目标第二次组包应命中已验证缓存');
    // 重新解压最终包，核对两种变体的 Node 运行时与 release.json
    const inspect = join(base, `inspect-${target}`);
    mkdirSync(inspect, { recursive: true });
    extractReleaseArchive(withNode.path, inspect);
    const nodeFile = join(inspect, 'weqbot', fixture.platform === 'win32' ? 'node.exe' : 'node');
    assert.equal(readFileSync(nodeFile, 'utf8'), fixture.binaryBytes.toString('utf8'));
    if (fixture.platform !== 'win32') assert.ok(statSync(nodeFile).mode & 0o111);
    const release = JSON.parse(readFileSync(join(inspect, 'weqbot', 'release.json'), 'utf8'));
    assert.equal(release.variant, 'with-node');
    assert.equal(release.target, target);
    const selfInspect = join(base, `inspect-self-${target}`);
    mkdirSync(selfInspect, { recursive: true });
    extractReleaseArchive(self.path, selfInspect);
    assert.equal(existsSync(join(selfInspect, 'weqbot', 'node')), false);
    assert.equal(existsSync(join(selfInspect, 'weqbot', 'node.exe')), false);
    // 缺件：with-node 缺少目标 Node 时失败，self-node 不依赖分发包仍成功
    const missingFixture = createNodeDistFixture({
      target,
      version: DEFAULT_NODE_VERSION,
      includeBinary: false,
    });
    const missingOut = join(base, `missing-${target}`);
    const missingFetch = createNodeDistFetchRouter([missingFixture], []);
    await assert.rejects(
      () =>
        packageVariant({
          signedCandidate,
          target,
          variant: 'with-node',
          outDir: missingOut,
          nodeCacheDir: join(base, `missing-cache-${target}`),
          nodeFetch: missingFetch,
        }),
      /缺少目标文件/,
    );
  }
});

test('自制候选归档保持严格解析：官方分发包目录/链接条目不能混入严格候选解析', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'weqbot-strict-archive-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const { extractTarGzSync, extractZip } = await import('./release-archive.mjs');
  const archive = join(base, 'candidate.tar.gz');
  await writeTarGz(archive, [
    { name: 'weqbot/README.txt', data: Buffer.from('ok\n'), mode: 0o644 },
  ]);
  const extracted = join(base, 'strict-out');
  assert.deepEqual(extractTarGzSync(archive, extracted), ['weqbot/README.txt']);
  const zip = join(base, 'candidate.zip');
  writeZip(zip, [{ name: 'weqbot/README.txt', data: Buffer.from('ok\n'), mode: 0o644 }]);
  assert.deepEqual(extractZip(zip, join(base, 'zip-out')), ['weqbot/README.txt']);
  for (const target of ['linux-x64', 'win32-x64']) {
    const fixture = createNodeDistFixture({ target, version: DEFAULT_NODE_VERSION });
    const distPath = join(base, fixture.archiveName);
    writeFileSync(distPath, fixture.archiveBytes);
    assert.throws(
      () =>
        fixture.platform === 'win32'
          ? extractZip(distPath, join(base, `strict-${target}`))
          : extractTarGzSync(distPath, join(base, `strict-${target}`)),
      /路径非法/,
    );
  }
});
