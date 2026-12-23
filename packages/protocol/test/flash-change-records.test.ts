import assert from 'node:assert/strict';
import test from 'node:test';
import { encode } from '../src/protobuf';
import {
  FLASH_CHANGE_RECORDS_RESP,
  GetFilesetChangeRecords,
} from '../src/oidb/flashtransfer/get-change-records';

test('GetFilesetChangeRecords 按抓包请求并解析变更记录', async () => {
  const requests: unknown[] = [];
  const reply = encode(FLASH_CHANGE_RECORDS_RESP, {
    records: [
      {
        actor: { nickname: 'H3CoF6', avatarUrl: 'https://qh.qlogo.cn/avatar' },
        description: '添加文件：1 项 · 共 4.01 MB',
        action: 2,
        timestamp: 1798025884,
        batchId: '1798025884307',
        field6: 1,
      },
      {
        actor: { nickname: '我', avatarUrl: '' },
        description: '删除文件：1 项 · 共 336.83 KB',
        action: 3,
        timestamp: 1798021287,
        batchId: '',
      },
    ],
  });
  const nt = {
    sendOidbPacket: async (...args: unknown[]) => {
      requests.push(args.slice(0, 5));
      return reply;
    },
  };

  const records = await GetFilesetChangeRecords.invoke(nt, 7, {
    filesetUuid: 'b597be71-063a-43bc-866a-db515ffb782e',
  });

  assert.deepEqual(requests, [
    [
      7,
      0x9c8b,
      1,
      Buffer.from(
        `0a24${Buffer.from('b597be71-063a-43bc-866a-db515ffb782e').toString('hex')}1000200028003000`,
        'hex',
      ),
      false,
    ],
  ]);
  assert.deepEqual(records, [
    {
      actor: { nickname: 'H3CoF6', avatarUrl: 'https://qh.qlogo.cn/avatar' },
      description: '添加文件：1 项 · 共 4.01 MB',
      action: 2,
      timestamp: 1798025884,
      batchId: '1798025884307',
    },
    {
      actor: { nickname: '我', avatarUrl: '' },
      description: '删除文件：1 项 · 共 336.83 KB',
      action: 3,
      timestamp: 1798021287,
      batchId: '',
    },
  ]);
});
