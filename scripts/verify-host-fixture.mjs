#!/usr/bin/env node
/**
 * 用 test-host-proofs 的本地 native 夹具做固定 Bot 宿主真实子进程验收。
 *
 * 测试密钥只来自 E/API.md 的固定测试种子，只用于本地隔离夹具，不代表正式发布通过。
 *
 *   node scripts/verify-host-fixture.mjs --native <libnt_helper.so> [--layout both]
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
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
  linkSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createConnection } from 'node:net';
import { fileURLToPath } from 'node:url';
import { bundleBotEntries } from './build-host.mjs';
import { createHostStage } from './host-stage.mjs';
import { signHost, verifyHost } from './host-proof.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const opt = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};
const nativeSource = resolve(opt('--native') ?? join(root, 'target/debug/libnt_helper.so'));
const layoutMode = opt('--layout') ?? 'both';
if (!existsSync(nativeSource)) throw new Error(`缺少测试 native：${nativeSource}`);

const TEST_ED_SEED = Buffer.alloc(32, 0x45);
const testEdPrivate = createPrivateKey({
  key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), TEST_ED_SEED]),
  format: 'der',
  type: 'pkcs8',
});
const testEdPublic = createPublicKey(testEdPrivate).export({ type: 'spki', format: 'pem' });

const work = mkdtempSync(join(tmpdir(), 'weqbot-host-fixture-'));
let passed = 0;
function pass(name, detail) {
  passed += 1;
  process.stdout.write(`PASS ${name}${detail ? ` — ${detail}` : ''}\n`);
}

function baseEnv(home) {
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    APPDATA: home,
    LOCALAPPDATA: home,
    XDG_CONFIG_HOME: home,
    XDG_RUNTIME_DIR: join(home, 'run'),
    WEQBOT_LOG_DIR: join(home, 'logs'),
    WEQBOT_VAULT_DIR: join(home, 'vault'),
  };
  for (const key of [
    'ELECTRON_RUN_AS_NODE',
    'NODE_OPTIONS',
    'NODE_PATH',
    'WEQ_NATIVE_DIR',
    'WEQBOT_NATIVE_DIR',
    'WEQBOT_FIXED_HOST',
    'NINEBIRD_ROOT_PUBKEY_HEX',
    'NINEBIRD_DEV_LEASE',
  ]) {
    delete env[key];
  }
  mkdirSync(join(home, 'run'), { recursive: true });
  return env;
}

function run(executable, argv, options = {}) {
  const result = spawnSync(executable, argv, {
    encoding: 'utf8',
    timeout: 60000,
    windowsHide: true,
    ...options,
  });
  if (result.error) throw result.error;
  return result;
}

let cachedAddon;
function prepareNativeTree(nativeRoot, { wrongPin = false } = {}) {
  const platform = process.platform;
  const arch = process.arch;
  const target = `native/${platform}/${arch}/nt_helper.node`;
  if (!cachedAddon) {
    cachedAddon = join(work, 'native-fixture.node');
    copyFileSync(nativeSource, cachedAddon);
  }
  const addon = join(nativeRoot, 'native', platform, arch, 'nt_helper.node');
  mkdirSync(dirname(addon), { recursive: true });
  try {
    linkSync(cachedAddon, addon);
  } catch {
    copyFileSync(cachedAddon, addon);
  }
  const addonBytes = readFileSync(addon);
  const sha = createHash('sha256').update(addonBytes).digest('hex');
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const { x, y } = publicKey.export({ format: 'jwk' });
  const compressed = ECDH.convertKey(
    Buffer.concat([Buffer.from([4]), Buffer.from(x, 'base64url'), Buffer.from(y, 'base64url')]),
    'prime256v1',
    undefined,
    undefined,
    'compressed',
  );
  const raw = Buffer.from(
    JSON.stringify({
      tag: 'fixture-test-host',
      commit: 'a'.repeat(40),
      platforms: { [`${platform}-${arch}`]: { sha256: sha } },
    }),
  );
  const manifestSig = sign('sha256', Buffer.concat([Buffer.from('NBP-MANIFEST-SIG-V1:'), raw]), {
    key: privateKey,
    dsaEncoding: 'ieee-p1363',
  });
  writeFileSync(
    join(nativeRoot, 'native', '.installed.json'),
    `${JSON.stringify(
      {
        tag: 'fixture-test-host',
        commit: 'a'.repeat(40),
        files: [{ path: target, sha256: sha }],
        releaseProof: {
          manifest: raw.toString('base64'),
          signature: `nbp-manifest-sig-v1:${compressed.toString('hex')}:${manifestSig.toString('hex')}`,
        },
      },
      null,
      2,
    )}\n`,
  );
  const badSha = createHash('sha256').update('wrong pin').digest('hex');
  writeFileSync(
    join(nativeRoot, 'native', 'pinned.json'),
    `${JSON.stringify(
      {
        manifestSha256: createHash('sha256').update(raw).digest('hex'),
        tag: 'fixture-test-host',
        platforms: { [`${platform}-${arch}`]: { sha256: wrongPin ? badSha : sha } },
      },
      null,
      2,
    )}\n`,
  );
  return {
    platform,
    arch,
    pubkeyHex: compressed.toString('hex'),
    addon,
    marker: join(nativeRoot, 'native', '.installed.json'),
    pin: join(nativeRoot, 'native', 'pinned.json'),
  };
}

async function buildFixture({ layout, name, wrongPin = false }) {
  const workspace = join(work, name);
  mkdirSync(workspace, { recursive: true });
  const nativeRoot = layout === 'standalone' ? workspace : join(workspace, 'app');
  const native = prepareNativeTree(nativeRoot, { wrongPin });
  const webui = join(work, 'webui-dist');
  if (!existsSync(join(webui, 'index.html'))) {
    mkdirSync(join(webui, 'assets'), { recursive: true });
    writeFileSync(join(webui, 'index.html'), '<!doctype html><title>fixture</title>\n');
    writeFileSync(join(webui, 'assets', 'app.js'), 'console.log("fixture");\n');
  }
  const bundles = await bundleBotEntries({
    version: '0.0.0-fixture',
    manifestRootPubkey: native.pubkeyHex,
    allowUnsealedHost: true,
  });
  let stageDir;
  let layoutOption;
  if (layout === 'standalone') {
    stageDir = join(workspace, 'weqbot');
    layoutOption = { base: '.', hostPrefix: '.', copyNative: true };
  } else {
    stageDir = join(nativeRoot, 'resources', 'resources', 'weqbot');
    layoutOption = {
      base: process.platform === 'darwin' ? '../..' : '../../..',
      hostPrefix: process.platform === 'darwin' ? 'resources/weqbot' : 'resources/resources/weqbot',
      copyNative: false,
    };
  }
  const result = createHostStage({
    stageDir,
    platform: process.platform,
    arch: process.arch,
    version: '0.0.0-fixture',
    cliBundle: bundles.cli,
    daemonBundle: bundles.daemon,
    webuiDist: webui,
    nativeFile: native.addon,
    markerFile: native.marker,
    pinFile: native.pin,
    layout: layoutOption,
    hostPublicKeys: [testEdPublic],
    manifestRootPubkey: native.pubkeyHex,
    allowUnsealedHost: true,
  });
  signHost(stageDir, 'bot', testEdPrivate, [testEdPublic]);
  verifyHost(stageDir, 'bot', [testEdPublic]);
  return { workspace, stageDir, host: result.hostPath, native: native.addon };
}

function selfCheck(fixture, home) {
  return run(fixture.host, ['--self-check', join(fixture.workspace, 'missing-wrapper.node')], {
    cwd: fixture.workspace,
    env: baseEnv(home),
  });
}

function assertSelfCheckPass(result, label) {
  assert.equal(result.status, 0, `${label}: ${result.stderr}\n${result.stdout}`);
  const line = result.stdout
    .trim()
    .split(/\r?\n/)
    .findLast((entry) => entry.startsWith('{'));
  assert.ok(line, `${label}: 缺少自检 JSON 输出`);
  const report = JSON.parse(line);
  assert.equal(typeof report.succeeded, 'number');
  assert.equal(report.sampleSign ?? null, null);
  assert.ok(!String(report.lastError ?? '').includes('HOST_AUTH_REQUIRED'));
}

async function checkDaemonChain(fixture, home) {
  const socket =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\weqbot-fixture-${process.pid}-${Date.now()}`
      : `/tmp/weqbot-fixture-${process.pid}-${Date.now()}.sock`;
  const env = baseEnv(home);
  const child = spawn(fixture.host, ['--serve', '--account', '10002', '--socket', socket], {
    cwd: fixture.workspace,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr = (stderr + chunk.toString()).slice(-4096);
  });
  const closed = new Promise((resolveClosed) => child.once('close', resolveClosed));
  try {
    const deadline = Date.now() + 30000;
    while (!existsSync(socket) && Date.now() < deadline) {
      if (child.exitCode !== null) throw new Error(`daemon 提前退出 ${child.exitCode}: ${stderr}`);
      await new Promise((resolveWait) => setTimeout(resolveWait, 50));
    }
    assert.ok(existsSync(socket), `daemon 未创建 socket: ${stderr}`);
    const request = (method, params = {}) =>
      new Promise((resolveRequest, rejectRequest) => {
        const connection = createConnection(socket);
        let buffer = '';
        const timer = setTimeout(() => {
          connection.destroy();
          rejectRequest(new Error(`控制请求超时：${method}`));
        }, 10000);
        connection.on('error', (error) => {
          clearTimeout(timer);
          rejectRequest(error);
        });
        connection.on('connect', () => {
          connection.write(`${JSON.stringify({ v: 1, kind: 'request', id: 1, method, params })}\n`);
        });
        connection.on('data', (chunk) => {
          buffer += chunk.toString();
          const index = buffer.indexOf('\n');
          if (index === -1) return;
          clearTimeout(timer);
          const envelope = JSON.parse(buffer.slice(0, index));
          connection.destroy();
          if (!envelope.ok) rejectRequest(new Error(envelope.error?.message ?? method));
          else resolveRequest(envelope.result);
        });
      });
    const pong = await request('ping');
    assert.equal(pong.pid, child.pid);
    assert.match(pong.buildId ?? '', /^[a-f0-9]{64}$/);
    await request('shutdown', { reason: 'fixture-done' });
    const code = await Promise.race([
      closed,
      new Promise((_, rejectTimeout) =>
        setTimeout(() => rejectTimeout(new Error('daemon shutdown 超时')), 10000),
      ),
    ]);
    assert.equal(code, 0, stderr);
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
    if (process.platform !== 'win32') rmSync(socket, { force: true });
  }
}

try {
  const layouts = layoutMode === 'both' ? ['standalone', 'desktop'] : [layoutMode];
  for (const layout of layouts) {
    const fixture = await buildFixture({ layout, name: `${layout}-positive` });
    const home = join(work, `${layout}-home`);
    assertSelfCheckPass(selfCheck(fixture, home), `${layout} 正向固定宿主自检`);
    pass(
      `${layout} 固定入口进程内认证`,
      '真实子进程通过宿主签名、文件清单、release manifest/摘要与密封校验入口、握手与 bot 角色校验（测试夹具未密封，测试构建显式允许）',
    );
    if (layout === 'standalone') {
      await checkDaemonChain(fixture, join(work, 'standalone-daemon-home'));
      pass('standalone daemon 固定入口', '实际 --serve 子进程完成握手并通过控制通道 ping/shutdown');
    } else {
      await checkDaemonChain(fixture, join(work, 'desktop-daemon-home'));
      pass('desktop 内置 daemon 链', '共享桌面安装布局的固定宿主子进程完成握手与 ping/shutdown');
    }

    // 篡改组件
    const cli = join(fixture.stageDir, 'packages', 'node', 'src', 'cli.mjs');
    const originalCli = readFileSync(cli);
    writeFileSync(cli, Buffer.concat([originalCli, Buffer.from('\n// tampered\n')]));
    const tampered = selfCheck(fixture, join(work, `${layout}-tampered-home`));
    assert.notEqual(tampered.status, 0);
    assert.match(tampered.stderr, /组件校验失败/);
    writeFileSync(cli, originalCli);
    pass(`${layout} 篡改拒绝`, '修改已校验 cli.mjs 一字节后固定宿主拒绝执行');

    // 缺件
    const config = join(fixture.stageDir, 'packages', 'node', 'config.example.json');
    const originalConfig = readFileSync(config);
    rmSync(config);
    const missing = selfCheck(fixture, join(work, `${layout}-missing-home`));
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /组件缺失|缺少清单条目/);
    writeFileSync(config, originalConfig);
    pass(`${layout} 缺件拒绝`, '删除清单内文件后固定宿主拒绝启动');

    // 错误角色/域证明
    const proofPath = join(fixture.stageDir, 'weq-bot.sig');
    const originalProof = readFileSync(proofPath);
    const wrongProof = sign(
      null,
      Buffer.concat([
        Buffer.from('WEQ-COMPAT-HOST-V1:'),
        createHash('sha256').update(readFileSync(fixture.host)).digest(),
      ]),
      testEdPrivate,
    );
    writeFileSync(proofPath, wrongProof);
    const wrongDomain = selfCheck(fixture, join(work, `${layout}-wrong-domain-home`));
    assert.notEqual(wrongDomain.status, 0);
    assert.match(wrongDomain.stderr, /宿主签名验证失败/);
    writeFileSync(proofPath, originalProof);
    pass(`${layout} 错误证明域拒绝`, 'compat 域签名写入 weq-bot.sig 被拒');

    // 缺失宿主证明
    rmSync(proofPath);
    const missingProof = selfCheck(fixture, join(work, `${layout}-missing-proof-home`));
    assert.notEqual(missingProof.status, 0);
    assert.match(missingProof.stderr, /宿主签名缺失|宿主签名无效/);
    writeFileSync(proofPath, originalProof);
    pass(`${layout} 缺证明拒绝`, '删除 weq-bot.sig 后固定宿主拒绝启动');

    // 错误角色/成品名：即使字节相同，改了可执行文件名也不能获得 bot 角色。
    const compatCopy = join(fixture.stageDir, 'weq-compat');
    copyFileSync(fixture.host, compatCopy);
    chmodSync(compatCopy, 0o755);
    const wrongRole = run(compatCopy, ['--self-check', join(work, 'missing-wrapper.node')], {
      cwd: fixture.workspace,
      env: baseEnv(join(work, `${layout}-wrong-role-home`)),
    });
    assert.notEqual(wrongRole.status, 0);
    assert.match(wrongRole.stderr, /宿主文件名不匹配/);
    rmSync(compatCopy);
    pass(`${layout} 错角色/成品名拒绝`, '同一份宿主改名为 weq-compat 后拒绝启动');
  }

  // 错误 pin：清单/摘要都有效但 pinned.json 平台摘要不符，必须由加载器拒绝。
  const badPin = await buildFixture({ layout: 'standalone', name: 'bad-pin', wrongPin: true });
  const badPinResult = selfCheck(badPin, join(work, 'bad-pin-home'));
  assert.notEqual(badPinResult.status, 0);
  assert.match(badPinResult.stderr, /pin conflicts|pin/);
  pass('错误 pin 拒绝', 'pinned.json 平台摘要与签名 manifest 不符时拒绝加载');

  // 普通 Node：只有公开信息，protected 操作被 native 拒绝。
  const nodeProbe = run(
    process.execPath,
    [
      '-e',
      `
      const assert = require('node:assert/strict');
      const nt = require(process.argv[1]);
      const caps = nt.getHostCapabilities();
      assert.equal(caps.role, 'none');
      assert.equal(caps.authenticated, false);
      assert.throws(() => nt.checkSigner('/nonexistent/wrapper.node', 1), /HOST_AUTH_REQUIRED/);
      assert.throws(() => nt.signRedBagRequest(Buffer.from('fixture')), /HOST_AUTH_REQUIRED/);
      console.log('plain-node-denied');
      `,
      badPin.native,
    ],
    { cwd: work, env: baseEnv(join(work, 'plain-node-home')) },
  );
  assert.equal(nodeProbe.status, 0, nodeProbe.stderr);
  assert.match(nodeProbe.stdout, /plain-node-denied/);
  pass('普通 Node 拒绝', '无角色证明与握手时受保护签名/自检报 HOST_AUTH_REQUIRED');

  // 非固定入口：正常 Node 执行解包后的 cli.mjs 也必须被拒绝。
  const standalone = await buildFixture({ layout: 'standalone', name: 'non-fixed-entry' });
  const nonFixed = run(
    process.execPath,
    [
      join(standalone.stageDir, 'packages', 'node', 'src', 'cli.mjs'),
      '--self-check',
      join(work, 'missing-wrapper.node'),
    ],
    {
      cwd: standalone.workspace,
      env: {
        ...baseEnv(join(work, 'non-fixed-home')),
        WEQBOT_NATIVE_DIR: join(standalone.stageDir, 'native', process.platform, process.arch),
      },
    },
  );
  assert.notEqual(nonFixed.status, 0);
  assert.match(
    `${nonFixed.stderr}\n${nonFixed.stdout}`,
    /HOST_AUTH_REQUIRED|Host authentication required/,
  );
  pass('非固定入口拒绝', '普通 Node 执行解包 cli.mjs 的受保护自检被 native 拒绝');

  process.stdout.write(`SUMMARY ${passed} host fixture cases passed\n`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
