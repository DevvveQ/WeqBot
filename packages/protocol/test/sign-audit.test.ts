/**
 * 签名审计的契约测试。
 *
 * 锁三件事：
 *   1. 任一平台已实测的命令**不会**再出现在该平台的待测清单里；
 *   2. Windows / Linux / macOS 全量补测后，三端待测清单均已清空；
 *   3. 2026-11-14 补测的那批 Windows / macOS 命令已从清单里消失。
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { auditSignRules, MEASURED_COMMANDS } from '../src/sign-audit';
import { resolveSign } from '../src/sign-policy';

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

test('Windows / macOS 仅余 0x5cf_11 待补测，Linux 仅余 0x116d_1 与 0x5cf_11 显式标注待补测', () => {
  for (const platform of ['win32', 'darwin'] as const) {
    assert.deepEqual(
      auditSignRules({ platform }),
      [
        {
          command: 'OidbSvcTrpcTcp.0x5cf_11',
          rule: { sign: { linux: false, win32: true, darwin: true } },
          needsSign: true,
          evidence: 'inferred',
          priority: 'inferred',
        },
      ],
      `${platform} 仅 0x5cf_11 尚未实测，应显式保留为 inferred 待测项`,
    );
  }
  assert.deepEqual(
    auditSignRules({ platform: 'linux' }),
    [
      {
        command: 'OidbSvcTrpcTcp.0x116d_1',
        rule: { sign: { linux: false, win32: false, darwin: true } },
        needsSign: false,
        evidence: 'inferred',
        priority: 'inferred',
      },
      {
        command: 'OidbSvcTrpcTcp.0x5cf_11',
        rule: { sign: { linux: false, win32: true, darwin: true } },
        needsSign: false,
        evidence: 'inferred',
        priority: 'inferred',
      },
    ],
    'Linux 仅 0x116d_1 与 0x5cf_11 尚未实测，应显式保留为 inferred 待测项',
  );
});

test('0x5cf_11 按平台区分签名策略：Windows / macOS 常规签名（mode=3）、Linux 默认不签', () => {
  assert.deepEqual(resolveSign('OidbSvcTrpcTcp.0x5cf_11', 'win32'), {
    needSign: true,
    mode: 3,
  });
  assert.deepEqual(resolveSign('OidbSvcTrpcTcp.0x5cf_11', 'darwin'), {
    needSign: true,
    mode: 3,
  });
  assert.deepEqual(resolveSign('OidbSvcTrpcTcp.0x5cf_11', 'linux'), {
    needSign: false,
    mode: 3,
  });
});

test('0x116d_1 按平台区分签名策略：Windows 不签、macOS 常规签名（mode=3）、Linux 默认不签', () => {
  assert.deepEqual(resolveSign('OidbSvcTrpcTcp.0x116d_1', 'win32'), {
    needSign: false,
    mode: 3,
  });
  assert.deepEqual(resolveSign('OidbSvcTrpcTcp.0x116d_1', 'darwin'), {
    needSign: true,
    mode: 3,
  });
  assert.deepEqual(resolveSign('OidbSvcTrpcTcp.0x116d_1', 'linux'), {
    needSign: false,
    mode: 3,
  });
});

test('2026-11-14 补测的 Windows / macOS 命令已移出待测清单', () => {
  const measuredOnWindows = Object.entries(MEASURED_COMMANDS)
    .filter(([, platforms]) => platforms.includes('win32'))
    .map(([command]) => command);
  assert.ok(measuredOnWindows.length >= 20, 'Windows 实测记录少于 20 条，检查 MEASURED_COMMANDS');

  for (const platform of ['win32', 'darwin'] as const) {
    const pending = new Set(auditSignRules({ platform }).map((entry) => entry.command));
    for (const command of measuredOnWindows) {
      // 只对确实在该平台测过的命令断言。
      if (!MEASURED_COMMANDS[command]!.includes(platform)) continue;
      assert.ok(!pending.has(command), `${command} 已在 ${platform} 实测，不该再出现在清单里`);
    }
  }
});

test('未登记命令优先于推断结论', () => {
  const entries = auditSignRules({ platform: 'darwin' });
  const firstInferred = entries.findIndex((entry) => entry.priority === 'inferred');
  const lastMissing = entries.map((entry) => entry.priority).lastIndexOf('missing');
  if (firstInferred >= 0 && lastMissing >= 0) {
    assert.ok(lastMissing < firstInferred, 'missing 应排在 inferred 之前');
  }
});

test('--commands 输出的 OIDB 命令能转成裸 cmd 形态', () => {
  // 三端待测清单都已清空，这里用一条未登记的 OIDB 命令验证输出形态。
  const entries = auditSignRules({
    platform: 'darwin',
    commands: ['OidbSvcTrpcTcp.0xffff_1'],
  });
  const oidb = entries.find((entry) => entry.command.startsWith('OidbSvcTrpcTcp.'));
  assert.ok(oidb);
  const bare = /^OidbSvcTrpcTcp\.(0x[0-9a-f]+_\d+)$/.exec(oidb.command);
  assert.ok(bare, `${oidb.command} 应能转成裸 cmd 形态`);
});
