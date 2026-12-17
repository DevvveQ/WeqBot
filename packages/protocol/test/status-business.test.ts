import assert from 'node:assert/strict';
import test from 'node:test';
import { SetBusinessInfo, SyncBusinessInfo } from '../src/oidb/profile/status-business';
import type { TrpcNative } from '../src/transport';

function fixture(reply = '080018ac02') {
  const calls: Array<{ cmd: string; body: string }> = [];
  const nt: TrpcNative = {
    sendPacket: async (_pid, cmd, body) => {
      calls.push({ cmd, body: Buffer.from(body).toString('hex') });
      return Buffer.from(reply, 'hex');
    },
  };
  return { nt, calls };
}

test('电量同步保留 0% 并使用第八位表示充电', async () => {
  const { nt, calls } = fixture();
  await SyncBusinessInfo.invoke(nt, 1, { percent: 100, charging: true });
  await SyncBusinessInfo.invoke(nt, 1, { percent: 0, charging: false });
  assert.deepEqual(calls, [
    { cmd: 'StatSvc.SyncBusinessInfo', body: '080b10e80718e401' },
    { cmd: 'StatSvc.SyncBusinessInfo', body: '080b10e8071800' },
  ]);
  await assert.rejects(SyncBusinessInfo.invoke(nt, 1, { percent: 101, charging: false }));
});

test('天气详情使用独立字段，温度在 wire 上为字符串', async () => {
  const { nt, calls } = fixture();
  await SetBusinessInfo.invoke(nt, 1, {
    condition: '雾',
    conditionCode: '206',
    regionCode: 510117,
    observedAt: 1797535763,
    city: '成都',
    district: '郫都',
    temperature: 4,
    tip: '注意保暖',
  });
  assert.deepEqual(calls, [
    {
      cmd: 'StatSvc.SetBusinessInfo',
      body: '080b10860822370a03e99bbe120332303618a5911f2093f090d9062a06e68890e983bd3206e983abe983bd3a013440004a0ce6b3a8e6848fe4bf9de69a962a020801',
    },
  ]);
});

test('详情回执缺失或拒绝时报告失败', async () => {
  for (const [reply, message] of [
    ['1801', /未返回/],
    ['0801', /失败（1）/],
  ] as const) {
    const { nt } = fixture(reply);
    await assert.rejects(SyncBusinessInfo.invoke(nt, 1, { percent: 60, charging: false }), message);
  }
});
