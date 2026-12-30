/**
 * 签名审计契约测试。
 *
 * 审计与注册目录、实测证据、实际假名快照分开：needsSign/mode 来自内置完整表，
 * 注册状态只用于审计分类，已实测命令不再出现在待测清单里。
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { auditSignRules, MEASURED_COMMANDS } from '../src/sign-audit';
import { resolveSign } from '../src/sign-policy';
import { getBuiltinSignSnapshot } from '../src/sign-snapshot';

test('已实测的命令不再出现在对应平台的待测清单', () => {
  const measuredOnLinux = Object.entries(MEASURED_COMMANDS)
    .filter(([, platforms]) => platforms.includes('linux'))
    .map(([command]) => command);
  assert.ok(measuredOnLinux.length > 40, '实测记录太少，检查 MEASURED_COMMANDS');

  const pending = new Set(auditSignRules({ platform: 'linux' }).map((entry) => entry.command));
  for (const command of measuredOnLinux) {
    assert.ok(!pending.has(command), `${command} 已实测，不该再出现在清单里`);
  }
});

test('审计判定与内置完整表一致且不复制平台规则', () => {
  for (const platform of ['win32', 'darwin', 'linux'] as const) {
    const entries = auditSignRules({ platform });
    for (const entry of entries) {
      assert.notEqual(entry.evidence, 'measured');
      assert.equal(entry.priority, entry.evidence === 'none' ? 'missing' : 'inferred');
      assert.equal(typeof entry.needsSign, 'boolean');
      assert.ok(entry.mode === 2 || entry.mode === 3);
    }
    const missing = entries.filter((entry) => entry.priority === 'missing');
    const inferred = entries.filter((entry) => entry.priority === 'inferred');
    const firstInferred = entries.findIndex((entry) => entry.priority === 'inferred');
    const lastMissing = entries.map((entry) => entry.priority).lastIndexOf('missing');
    if (firstInferred >= 0 && lastMissing >= 0) {
      assert.ok(lastMissing < firstInferred, 'missing 应排在 inferred 之前');
    }
    assert.equal(missing.length + inferred.length, entries.length);
  }
});

test('未登记命令进入 missing 优先级，但显式 target 仍按内置表判定', () => {
  const entries = auditSignRules({
    platform: 'darwin',
    target: 'darwin-arm64',
    commands: ['OidbSvcTrpcTcp.0xffff_1'],
  });
  assert.deepEqual(entries, [
    {
      command: 'OidbSvcTrpcTcp.0xffff_1',
      registered: false,
      needsSign: false,
      mode: 3,
      evidence: 'none',
      priority: 'missing',
    },
  ]);
  // 兼容入口仍可查询，且与显式 target 快照一致。
  assert.deepEqual(
    resolveSign('OidbSvcTrpcTcp.0xffff_1', 'darwin', 'darwin-arm64'),
    getBuiltinSignSnapshot('darwin-arm64').resolve('OidbSvcTrpcTcp.0xffff_1'),
  );
});

test('--commands 输出的 OIDB 命令能转成裸 cmd 形态', () => {
  const entries = auditSignRules({
    platform: 'darwin',
    commands: ['OidbSvcTrpcTcp.0xffff_1'],
  });
  const oidb = entries.find((entry) => entry.command.startsWith('OidbSvcTrpcTcp.'));
  assert.ok(oidb);
  const bare = /^OidbSvcTrpcTcp\.(0x[0-9a-f]+_\d+)$/.exec(oidb.command);
  assert.ok(bare, `${oidb.command} 应能转成裸 cmd 形态`);
});

test('公开 resolveSign 保留逐端平台差异查询', () => {
  assert.deepEqual(resolveSign('OidbSvcTrpcTcp.0x5cf_11', 'win32', 'win32-x64'), {
    needSign: true,
    mode: 3,
  });
  assert.deepEqual(resolveSign('OidbSvcTrpcTcp.0x5cf_11', 'linux', 'linux-x64'), {
    needSign: false,
    mode: 3,
  });
  assert.deepEqual(resolveSign('OidbSvcTrpcTcp.0x116d_1', 'darwin', 'darwin-arm64'), {
    needSign: true,
    mode: 3,
  });
  assert.deepEqual(resolveSign('OidbSvcTrpcTcp.0x116d_1', 'win32', 'win32-x64'), {
    needSign: true,
    mode: 3,
  });
});

test('原型属性与正常未登记命令都能审计且不抛错', () => {
  for (const special of ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf']) {
    assert.deepEqual(
      auditSignRules({
        platform: 'darwin',
        target: 'darwin-arm64',
        commands: [special],
      }),
      [
        {
          command: special,
          registered: false,
          needsSign: false,
          mode: 3,
          evidence: 'none',
          priority: 'missing',
        },
      ],
    );
  }
  assert.deepEqual(
    auditSignRules({
      platform: 'darwin',
      target: 'darwin-arm64',
      commands: ['normal.unregistered.command'],
    }).map((entry) => [entry.command, entry.registered, entry.evidence, entry.priority]),
    [['normal.unregistered.command', false, 'none', 'missing']],
  );
});

test('审计同时传 platform 与冲突 target 时明确拒绝，匹配时正常执行', () => {
  assert.throws(
    () => auditSignRules({ platform: 'linux', target: 'win32-x64' }),
    /平台与 target 冲突/,
  );
  assert.throws(
    () => auditSignRules({ platform: 'win32', target: 'darwin-arm64' }),
    /平台与 target 冲突/,
  );
  assert.doesNotThrow(() => auditSignRules({ platform: 'win32', target: 'win32-x64' }));
  assert.doesNotThrow(() => auditSignRules({ platform: 'darwin', target: 'darwin-x64' }));
});
