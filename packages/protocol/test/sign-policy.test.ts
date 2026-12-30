/**
 * 动态签名策略验收（脱敏夹具，不依赖真实账号 / wrapper）。
 *
 * 预期值全部来自本文件与 `fixtures/sign-tables/*.json` 的独立夹具，不调用被测
 * resolver 反推预期。
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  AddCustomFace,
  encode,
  getBuiltinSignSnapshot,
  isSignTarget,
  parseSignScanResult,
  parseSignSnapshot,
  resolveSign,
  resolveSignForTarget,
  sendOidb,
  sendPacket,
  setDefaultSignPolicy,
  SIGN_REGISTRATIONS,
  SIGN_RULES,
  SIGN_TARGETS,
  signTargetForPlatform,
  SignPolicyRegistry,
  type PacketNative,
  type SignRule,
  type SignTarget,
} from '../src/index';
import { HTTP_CONN_RESP } from '../src/highway/ntv2-schemas';
import type { SessionId } from '@weqbot/wire';

const FIXTURE_DIR = join(import.meta.dirname, 'fixtures', 'sign-tables');

function fixture(target: SignTarget): Record<string, unknown> {
  return JSON.parse(readFileSync(join(FIXTURE_DIR, `${target}.json`), 'utf8'));
}

function fixtureSnapshot(target: SignTarget) {
  return parseSignSnapshot(fixture(target), { target });
}

const W1 = '01'.repeat(32);
const W2 = '02'.repeat(32);

function snapshotFor(target: SignTarget, wrapperSha256: string, mode2: string[], mode3: string[]) {
  return {
    schemaVersion: 1,
    target,
    wrapperSha256,
    mode2: [...mode2].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))),
    mode3: [...mode3].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))),
    qqVersion: 'fixture',
    scannerVersion: 'fixture-scanner-1',
    selfCheck: true,
    elapsedMs: 1.5,
  };
}

interface RecordedCall {
  kind: 'packet' | 'oidb';
  sessionId: SessionId;
  args: unknown[];
}

function fakeNative(calls: RecordedCall[], onSend?: () => Promise<void>): PacketNative {
  const run = async () => {
    if (onSend) await onSend();
    return Buffer.alloc(0);
  };
  return {
    sendPacket: async (sessionId, cmd, body, needSign, signMode) => {
      calls.push({ kind: 'packet', sessionId, args: [cmd, body, needSign, signMode] });
      return run();
    },
    sendOidbPacket: async (sessionId, command, subCommand, body, isUid, needSign, signMode) => {
      calls.push({
        kind: 'oidb',
        sessionId,
        args: [command, subCommand, body, isUid, needSign, signMode],
      });
      return run();
    },
  } as PacketNative;
}

test('五端脱敏夹具通过校验，暴露原始大小写与特殊键', () => {
  for (const target of SIGN_TARGETS) {
    const snapshot = fixtureSnapshot(target);
    assert.equal(snapshot.target, target);
    assert.equal(snapshot.metadata.qqVersion, '9.9.99-fixture');
    assert.deepEqual(
      snapshot.resolve('Fixture.ModeTwo'),
      target.startsWith('linux-') ? { needSign: false, mode: 3 } : { needSign: true, mode: 2 },
    );
    assert.deepEqual(snapshot.resolve('Fixture.ModeThree'), { needSign: true, mode: 3 });
    assert.deepEqual(snapshot.resolve('Fixture.Case.Sensitive'), { needSign: true, mode: 3 });
    assert.deepEqual(snapshot.resolve('fixture.case.sensitive'), { needSign: true, mode: 3 });
    assert.deepEqual(snapshot.resolve('FIXTURE.CASE.SENSITIVE'), { needSign: false, mode: 3 });
    assert.deepEqual(snapshot.resolve('Fixture.Special.constructor'), { needSign: true, mode: 3 });
    assert.deepEqual(snapshot.resolve('Fixture.Special.valueOf'), { needSign: false, mode: 3 });
    if (!target.startsWith('linux-')) {
      assert.deepEqual(snapshot.resolve('Fixture.Special.__proto__'), { needSign: true, mode: 2 });
    }
    assert.deepEqual(snapshot.resolve('Fixture.Missing'), { needSign: false, mode: 3 });
  }
});

test('快照校验拒绝重复、无序、冲突、空表、Linux mode2、非法摘要与未知目标', () => {
  const base = snapshotFor('win32-x64', W1, ['A'], ['B']);
  assert.throws(() => parseSignSnapshot({ ...base, schemaVersion: 2 }));
  assert.throws(() => parseSignSnapshot({ ...base, target: 'freebsd-x64' }));
  assert.throws(() => parseSignSnapshot({ ...base, wrapperSha256: 'A'.repeat(64) }));
  assert.throws(() => parseSignSnapshot({ ...base, mode2: ['B'], mode3: ['B'] }));
  assert.throws(() => parseSignSnapshot({ ...base, mode2: ['A', 'A'], mode3: ['B'] }));
  assert.throws(() => parseSignSnapshot({ ...base, mode2: ['B', 'A'], mode3: [] }));
  assert.throws(() => parseSignSnapshot({ ...base, mode2: [], mode3: [] }));
  assert.throws(() => parseSignSnapshot({ ...base, mode2: [' A'], mode3: ['B'] }));
  assert.throws(() => parseSignSnapshot({ ...base, mode2: ['A\n'], mode3: ['B'] }));
  assert.throws(() =>
    parseSignSnapshot({ ...base, target: 'linux-x64', mode2: ['A'], mode3: ['B'] }),
  );
  assert.throws(() => parseSignSnapshot(base, { target: 'darwin-arm64' }));
  assert.throws(() => parseSignSnapshot(base, { wrapperSha256: W2 }));
});

test('已激活扫描表优先且删除命令不会回退内置表；未注册命令同样命中', () => {
  const registry = new SignPolicyRegistry();
  const builtinWin = fixtureSnapshot('win32-x64');
  // 内置表里没有的未注册命令，扫描表命中仍生效。
  assert.equal(Object.hasOwn(SIGN_REGISTRATIONS, 'Fixture.NotOnWin'), false);
  assert.deepEqual(builtinWin.resolve('Fixture.NotOnWin'), { needSign: false, mode: 3 });

  registry.installSnapshot(
    snapshotFor(
      'win32-x64',
      W1,
      ['Fixture.NewMode2'],
      ['Fixture.NotOnWin', 'Fixture.Special.constructor'],
    ),
  );
  registry.bindSession(1, { target: 'win32-x64', wrapperSha256: W1 });

  assert.deepEqual(registry.resolveForSession(1, 'Fixture.NewMode2'), {
    needSign: true,
    mode: 2,
  });
  assert.deepEqual(registry.resolveForSession(1, 'Fixture.NotOnWin'), {
    needSign: true,
    mode: 3,
  });
  // 内置表有、扫描表删掉的命令不得补回。
  assert.deepEqual(registry.resolveForSession(1, 'Fixture.ModeThree'), {
    needSign: false,
    mode: 3,
  });
  assert.equal(registry.viewForSession(1).source, 'scan');
});

test('真实内置命令被扫描表删除后变为不签，移除扫描表后恢复内置命中', () => {
  const target: SignTarget = 'win32-x64';
  const command = 'MessageSvc.PbSendMsg';
  const builtin = getBuiltinSignSnapshot(target);
  // 先断言真实内置表中该命令命中（A 冻结表：win32 mode2）。
  assert.deepEqual(builtin.resolve(command), { needSign: true, mode: 2 });

  const registry = new SignPolicyRegistry();
  // 新扫描表不含 MessageSvc.PbSendMsg。
  registry.installSnapshot(snapshotFor(target, W1, [], ['Fixture.Keep']), {
    target,
    wrapperSha256: W1,
  });
  registry.bindSession(2, { target, wrapperSha256: W1 });
  assert.equal(registry.viewForSession(2).source, 'scan');
  assert.deepEqual(registry.resolveForSession(2, command), { needSign: false, mode: 3 });

  assert.equal(registry.removeSnapshot(target, W1), true);
  assert.equal(registry.viewForSession(2).source, 'builtin');
  assert.deepEqual(registry.resolveForSession(2, command), { needSign: true, mode: 2 });
});

test('替换快照下一次查询生效，已捕获请求 view 保持同一份判定；无扫描表回落同端内置表', () => {
  const registry = new SignPolicyRegistry();
  registry.installSnapshot(snapshotFor('darwin-arm64', W1, [], ['Fixture.ModeThree']));
  registry.bindSession(7, { target: 'darwin-arm64', wrapperSha256: W1 });

  const inFlight = registry.viewForSession(7);
  assert.deepEqual(inFlight.resolve('Fixture.ModeThree'), { needSign: true, mode: 3 });

  // 2↔3 替换。
  registry.installSnapshot(snapshotFor('darwin-arm64', W1, ['Fixture.ModeThree'], []));
  assert.deepEqual(inFlight.resolve('Fixture.ModeThree'), { needSign: true, mode: 3 });
  assert.deepEqual(registry.resolveForSession(7, 'Fixture.ModeThree'), {
    needSign: true,
    mode: 2,
  });

  // 移除扫描表后回落到同端内置完整表。
  assert.equal(registry.removeSnapshot('darwin-arm64', W1), true);
  const fallback = registry.viewForSession(7);
  assert.equal(fallback.source, 'builtin');
  // 扫描夹具里的合成命令不在真实内置表，删除扫描表后必须回落而不是残留。
  assert.deepEqual(fallback.resolve('Fixture.ModeThree'), { needSign: false, mode: 3 });
  assert.deepEqual(fallback.resolve('Fixture.ModeTwo'), { needSign: false, mode: 3 });
});

test('不同 wrapper 与不同会话隔离，切换绑定不影响其他账号', () => {
  const registry = new SignPolicyRegistry();
  registry.installSnapshot(snapshotFor('win32-x64', W1, ['Fixture.A'], ['Fixture.C']));
  registry.installSnapshot(snapshotFor('win32-x64', W2, ['Fixture.C'], ['Fixture.B']));
  registry.bindSession(11, { target: 'win32-x64', wrapperSha256: W1 });
  registry.bindSession(12, { target: 'win32-x64', wrapperSha256: W2 });
  registry.bindSession(13, { target: 'win32-x64', wrapperSha256: 'ff'.repeat(32) });

  assert.deepEqual(registry.resolveForSession(11, 'Fixture.A'), { needSign: true, mode: 2 });
  assert.deepEqual(registry.resolveForSession(11, 'Fixture.C'), { needSign: true, mode: 3 });
  assert.deepEqual(registry.resolveForSession(12, 'Fixture.A'), { needSign: false, mode: 3 });
  assert.deepEqual(registry.resolveForSession(12, 'Fixture.C'), { needSign: true, mode: 2 });
  assert.equal(registry.viewForSession(13).source, 'builtin');

  registry.bindSession(11, { target: 'win32-x64', wrapperSha256: W2 });
  assert.deepEqual(registry.resolveForSession(11, 'Fixture.A'), { needSign: false, mode: 3 });
  assert.deepEqual(registry.resolveForSession(12, 'Fixture.C'), { needSign: true, mode: 2 });
  assert.deepEqual(registry.viewForSession(13).resolve('Fixture.ModeTwo'), {
    needSign: false,
    mode: 3,
  });
  assert.throws(() => registry.resolveForSession(99, 'Fixture.A'));
});

test('不同 target 切片并发隔离（Windows / macOS / Linux）', () => {
  const registry = new SignPolicyRegistry();
  registry.installSnapshot(snapshotFor('win32-x64', W1, ['Fixture.ModeTwo'], []));
  registry.installSnapshot(
    snapshotFor('darwin-arm64', W1, [], ['Fixture.ModeTwo', 'Fixture.NotOnWin']),
  );
  registry.installSnapshot(snapshotFor('linux-arm64', W1, [], ['Fixture.ModeThree']));
  registry.bindSession(21, { target: 'win32-x64', wrapperSha256: W1 });
  registry.bindSession(22, { target: 'darwin-arm64', wrapperSha256: W1 });
  registry.bindSession(23, { target: 'linux-arm64', wrapperSha256: W1 });

  assert.deepEqual(registry.resolveForSession(21, 'Fixture.NotOnWin'), {
    needSign: false,
    mode: 3,
  });
  assert.deepEqual(registry.resolveForSession(22, 'Fixture.NotOnWin'), {
    needSign: true,
    mode: 3,
  });
  assert.deepEqual(registry.resolveForSession(23, 'Fixture.ModeTwo'), {
    needSign: false,
    mode: 3,
  });
  assert.deepEqual(registry.resolveForSession(23, 'Fixture.ModeThree'), {
    needSign: true,
    mode: 3,
  });
  assert.deepEqual(registry.resolveForSession(21, 'Fixture.ModeTwo'), {
    needSign: true,
    mode: 2,
  });
  assert.deepEqual(registry.resolveForSession(22, 'Fixture.ModeTwo'), {
    needSign: true,
    mode: 3,
  });
});

test('实际 sendPacket / sendOidb 经 fake native 断言动态表、OIDB 规范化与显式覆盖', async () => {
  const registry = new SignPolicyRegistry();
  registry.installSnapshot(
    snapshotFor(
      'win32-x64',
      W1,
      ['Fixture.ModeTwo'],
      ['Fixture.ModeThree', 'OidbSvcTrpcTcp.0x1a2b_7'],
    ),
  );
  registry.bindSession(31, { target: 'win32-x64', wrapperSha256: W1 });
  const calls: RecordedCall[] = [];
  const native = fakeNative(calls);
  setDefaultSignPolicy(registry);
  try {
    await sendPacket(native, 31, 'Fixture.ModeTwo', new Uint8Array([1, 2]));
    await sendPacket(native, 31, 'Fixture.ModeThree', new Uint8Array([3]));
    await sendPacket(native, 31, 'Fixture.Missing', new Uint8Array([4]));
    await sendOidb(native, 31, {
      command: 0x1a2b,
      subCommand: 7,
      body: new Uint8Array([5]),
    });
    await sendOidb(native, 31, {
      command: 0x1a2b,
      subCommand: 8,
      body: new Uint8Array([6]),
      isUid: true,
    });

    assert.equal(calls.length, 5);
    assert.deepEqual(calls[0], {
      kind: 'packet',
      sessionId: 31,
      args: ['Fixture.ModeTwo', Buffer.from([1, 2]), true, 2],
    });
    assert.deepEqual(calls[1], {
      kind: 'packet',
      sessionId: 31,
      args: ['Fixture.ModeThree', Buffer.from([3]), true, 3],
    });
    assert.deepEqual(calls[2], {
      kind: 'packet',
      sessionId: 31,
      args: ['Fixture.Missing', Buffer.from([4]), false, 3],
    });
    assert.deepEqual(calls[3], {
      kind: 'oidb',
      sessionId: 31,
      args: [0x1a2b, 7, Buffer.from([5]), false, true, 3],
    });
    assert.deepEqual(calls[4], {
      kind: 'oidb',
      sessionId: 31,
      args: [0x1a2b, 8, Buffer.from([6]), true, false, 3],
    });

    // 显式覆盖保留原语义：部分字段覆盖，其余沿用当前查表结果。
    await sendPacket(native, 31, 'Fixture.ModeTwo', new Uint8Array(), { needSign: false });
    assert.deepEqual(calls[5]!.args, ['Fixture.ModeTwo', Buffer.alloc(0), false, 2]);
    await sendOidb(
      native,
      31,
      { command: 0x1a2b, subCommand: 8, body: new Uint8Array() },
      { mode: 2 },
    );
    assert.deepEqual(calls[6]!.args, [0x1a2b, 8, Buffer.alloc(0), false, false, 2]);

    // 显式 resolver 优先于默认注册表。
    await sendPacket(native, 31, 'Fixture.ModeTwo', new Uint8Array(), undefined, {
      resolve: () => ({ needSign: true, mode: 3 }),
    });
    assert.deepEqual(calls[7]!.args, ['Fixture.ModeTwo', Buffer.alloc(0), true, 3]);
  } finally {
    setDefaultSignPolicy(null);
  }
});

test('进行中的一次发送使用调用开始时快照，期间替换不改变已捕获判定', async () => {
  const registry = new SignPolicyRegistry();
  registry.installSnapshot(snapshotFor('win32-x64', W1, ['Fixture.ModeTwo'], []));
  registry.bindSession(41, { target: 'win32-x64', wrapperSha256: W1 });
  const calls: RecordedCall[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const native = {
    sendPacket: async (
      sessionId: SessionId,
      cmd: string,
      body: Uint8Array,
      needSign?: boolean,
      signMode?: number,
    ) => {
      calls.push({ kind: 'packet', sessionId, args: [cmd, body, needSign, signMode] });
      entered();
      await gate;
      return Buffer.alloc(0);
    },
    sendOidbPacket: async () => Buffer.alloc(0),
  } as PacketNative;
  setDefaultSignPolicy(registry);
  try {
    const promise = sendPacket(native, 41, 'Fixture.ModeTwo', new Uint8Array());
    await started;
    registry.installSnapshot(snapshotFor('win32-x64', W1, [], ['Fixture.ModeTwo']));
    release();
    await promise;
    assert.deepEqual(calls[0]!.args, ['Fixture.ModeTwo', Buffer.alloc(0), true, 2]);
    await sendPacket(native, 41, 'Fixture.ModeTwo', new Uint8Array());
    assert.deepEqual(calls[1]!.args, ['Fixture.ModeTwo', Buffer.alloc(0), true, 3]);
  } finally {
    setDefaultSignPolicy(null);
  }
});

test('旧平台兼容 resolveSign 与显式 target 查询可用，目标映射拒绝未知架构', () => {
  for (const cmd of Object.keys(SIGN_REGISTRATIONS)) {
    const resolved = resolveSign(cmd, 'win32', 'win32-x64');
    assert.equal(typeof resolved.needSign, 'boolean');
    assert.ok(resolved.mode === 2 || resolved.mode === 3);
  }
  // platform-only 兼容入口也返回五端内置表的判定。
  assert.deepEqual(resolveSign('MessageSvc.PbSendMsg', 'win32', 'win32-x64'), {
    needSign: true,
    mode: 2,
  });
  assert.deepEqual(resolveSignForTarget('MessageSvc.PbSendMsg', 'linux-x64'), {
    needSign: true,
    mode: 3,
  });
  assert.deepEqual(resolveSignForTarget('Fixture.NotOnWin', 'darwin-arm64'), {
    needSign: false,
    mode: 3,
  });
  assert.equal(signTargetForPlatform('windows', 'x64'), 'win32-x64');
  assert.equal(signTargetForPlatform('macos', 'arm64'), 'darwin-arm64');
  assert.equal(signTargetForPlatform('darwin', 'x64'), 'darwin-x64');
  assert.equal(signTargetForPlatform('linux', 'arm64'), 'linux-arm64');
  assert.throws(() => signTargetForPlatform('linux', 'ia32'));
  assert.throws(() => signTargetForPlatform('freebsd', 'x64'));
  assert.equal(isSignTarget('linux-x64'), true);
  assert.equal(isSignTarget('linux'), false);
});

test('收藏表情底层直调已收口到 transport 策略入口', async () => {
  // AddCustomFace 的 BDHExpressionRoam 必须经过 sendPacket 查表；用缺 token 的响应
  // 触发响应解析错误，同时 fake native 断言签名参数来自策略而非硬编码。
  const registry = new SignPolicyRegistry();
  registry.installSnapshot(
    snapshotFor('win32-x64', W1, [], ['ImgStore.BDHExpressionRoam', 'HttpConn.0x6ff_501']),
  );
  registry.bindSession(51, { target: 'win32-x64', wrapperSha256: W1 });
  const calls: RecordedCall[] = [];
  const httpConnResponse = Buffer.from(
    encode(HTTP_CONN_RESP, { httpConn: { sigSession: new Uint8Array([1, 2, 3]) } }),
  );
  const native = {
    sendPacket: async (
      sessionId: SessionId,
      cmd: string,
      body: Uint8Array,
      needSign?: boolean,
      signMode?: number,
    ) => {
      calls.push({ kind: 'packet', sessionId, args: [cmd, body, needSign, signMode] });
      if (cmd === 'HttpConn.0x6ff_501') return httpConnResponse;
      return Buffer.alloc(0);
    },
    sendOidbPacket: async () => Buffer.alloc(0),
  } as PacketNative;
  setDefaultSignPolicy(registry);
  try {
    await assert.rejects(() =>
      AddCustomFace.invoke(native as never, 51 as SessionId, {
        selfUin: '10001',
        imageBytes: new Uint8Array([1, 2, 3]),
      }),
    );
    const sessionCall = calls.find((call) => call.args[0] === 'HttpConn.0x6ff_501');
    assert.ok(sessionCall, '应发出 HttpConn');
    assert.deepEqual(sessionCall.args.slice(2), [true, 3]);
    const bdh = calls.find((call) => call.args[0] === 'ImgStore.BDHExpressionRoam');
    assert.ok(bdh, '应发出 BDHExpressionRoam');
    assert.deepEqual(bdh.args.slice(2), [true, 3]);
  } finally {
    setDefaultSignPolicy(null);
  }
});

test('扫描结果校验区分内置通用解析，拒绝失败/缺字段/错误类型/无效耗时与错配', () => {
  const target: SignTarget = 'win32-x64';
  const valid = snapshotFor(target, W1, ['Fixture.ModeTwo'], ['Fixture.ModeThree']);
  assert.deepEqual(
    parseSignScanResult(valid, { target, wrapperSha256: W1 }).resolve('Fixture.ModeTwo'),
    {
      needSign: true,
      mode: 2,
    },
  );

  // 通用解析仍服务内置表/离线数据，不要求扫描元数据。
  const {
    selfCheck: _selfCheck,
    scannerVersion: _scannerVersion,
    elapsedMs: _elapsedMs,
    ...generic
  } = valid;
  assert.deepEqual(parseSignSnapshot(generic, { target }).resolve('Fixture.ModeThree'), {
    needSign: true,
    mode: 3,
  });

  const invalidInputs: Array<[string, Record<string, unknown>]> = [
    ['selfCheck=false', { ...valid, selfCheck: false }],
    ['selfCheck 缺失', { ...valid, selfCheck: undefined }],
    ['selfCheck 非布尔', { ...valid, selfCheck: 1 }],
    ['scannerVersion 缺失', { ...valid, scannerVersion: undefined }],
    ['scannerVersion 空串', { ...valid, scannerVersion: '  ' }],
    ['scannerVersion 数字', { ...valid, scannerVersion: 1 }],
    ['scannerVersion 空对象', { ...valid, scannerVersion: {} }],
    ['scannerVersion 布尔', { ...valid, scannerVersion: true }],
    ['elapsedMs 缺失', { ...valid, elapsedMs: undefined }],
    ['elapsedMs 负数', { ...valid, elapsedMs: -1 }],
    ['elapsedMs NaN', { ...valid, elapsedMs: Number.NaN }],
    ['elapsedMs 无穷', { ...valid, elapsedMs: Number.POSITIVE_INFINITY }],
    ['elapsedMs 字符串', { ...valid, elapsedMs: '1' }],
  ];
  for (const [label, input] of invalidInputs) {
    assert.throws(() => parseSignScanResult(input, { target, wrapperSha256: W1 }), label);
  }
  assert.throws(() => parseSignScanResult(valid, { target: 'darwin-arm64', wrapperSha256: W1 }));
  assert.throws(() => parseSignScanResult(valid, { target, wrapperSha256: W2 }));
});

test('首次安装失败仍回落内置表；已生效后坏结果不得污染旧表', () => {
  const target: SignTarget = 'win32-x64';
  const command = 'MessageSvc.PbSendMsg';
  const registry = new SignPolicyRegistry();
  registry.bindSession(61, { target, wrapperSha256: W1 });

  // 首次失败：没有激活扫描表，继续使用同端内置完整表。
  const bad = { ...snapshotFor(target, W1, [], ['bad.sample']), selfCheck: false };
  assert.throws(() => registry.installSnapshot(bad, { target, wrapperSha256: W1 }));
  assert.equal(registry.hasSnapshot(target, W1), false);
  assert.equal(registry.viewForSession(61).source, 'builtin');
  assert.deepEqual(registry.resolveForSession(61, command), { needSign: true, mode: 2 });

  // 成功激活后，任何坏结果/错配对象都不能覆盖旧表。
  const good = snapshotFor(target, W1, [], ['Fixture.Stable']);
  registry.installScanResult(good, { target, wrapperSha256: W1 });
  assert.deepEqual(registry.resolveForSession(61, 'Fixture.Stable'), {
    needSign: true,
    mode: 3,
  });

  const badCases: Array<[string, unknown, { target: SignTarget; wrapperSha256: string }]> = [
    [
      'selfCheck=false',
      { ...good, mode3: ['Fixture.Bad'], selfCheck: false },
      { target, wrapperSha256: W1 },
    ],
    [
      '缺 scannerVersion',
      { ...good, mode3: ['Fixture.Bad'], scannerVersion: undefined },
      { target, wrapperSha256: W1 },
    ],
    [
      '负 elapsedMs',
      { ...good, mode3: ['Fixture.Bad'], elapsedMs: -0.1 },
      { target, wrapperSha256: W1 },
    ],
    [
      '字符串 elapsedMs',
      { ...good, mode3: ['Fixture.Bad'], elapsedMs: '10' },
      { target, wrapperSha256: W1 },
    ],
    [
      'target 错配',
      { ...good, mode3: ['Fixture.Bad'] },
      { target: 'darwin-arm64', wrapperSha256: W1 },
    ],
    ['wrapper 错配', { ...good, mode3: ['Fixture.Bad'] }, { target, wrapperSha256: W2 }],
  ];
  for (const [label, input, expectations] of badCases) {
    assert.throws(() => registry.installSnapshot(input, expectations), label);
  }
  assert.deepEqual(registry.resolveForSession(61, 'Fixture.Stable'), {
    needSign: true,
    mode: 3,
  });
  assert.deepEqual(registry.resolveForSession(61, 'Fixture.Bad'), {
    needSign: false,
    mode: 3,
  });
  assert.equal(registry.viewForSession(61).source, 'scan');
  // 错配 target 不会偷偷在另一个键下激活。
  assert.equal(registry.hasSnapshot('darwin-arm64', W1), false);
});

test('旧 SIGN_RULES 兼容视图从内置表派生，保留 SignRule 形状与注册键集合', () => {
  assert.deepEqual(Object.keys(SIGN_RULES).sort(), Object.keys(SIGN_REGISTRATIONS).sort());
  assert.deepEqual(SIGN_RULES['MessageSvc.PbSendMsg'], { sign: 'all', mode2: true });
  assert.deepEqual(SIGN_RULES['OidbSvcTrpcTcp.0x5cf_11'], { sign: 'non-linux' });
  const rule: SignRule | undefined = SIGN_RULES['OidbSvcTrpcTcp.0x9082_1'];
  assert.deepEqual(rule, { sign: 'all', mode2: true });
  assert.deepEqual(SIGN_RULES['OidbSvcTrpcTcp.0x89a_8'], { sign: 'none' });
  assert.equal(SIGN_RULES['unknown.example'], undefined);
  // 只读视图。
  assert.throws(() => {
    (SIGN_RULES as unknown as Record<string, SignRule>)['MessageSvc.PbSendMsg'] = { sign: 'none' };
  });
});

test('内置表出现同端切片或跨平台 mode 差异时仍可导入，旧值按需报错，精确查询与 transport 保留差异', () => {
  for (const scenario of ['slice', 'mode']) {
    const result = spawnSync(
      process.execPath,
      ['--import', 'tsx', join(import.meta.dirname, 'fixtures', 'divergent-builtin.ts'), scenario],
      {
        cwd: join(import.meta.dirname, '..', '..', '..'),
        encoding: 'utf8',
        timeout: 30_000,
      },
    );
    assert.equal(
      result.status,
      0,
      `${scenario} 子进程失败：\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
    );
    assert.match(result.stdout, new RegExp(`divergent ${scenario} ok`));
  }
});
