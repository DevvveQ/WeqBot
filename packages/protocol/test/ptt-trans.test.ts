/** 语音转写推送（`msgType=528 / subType=61`）分片解码（离线脱敏样本）。 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PUSH_MSG } from '../src/msg/schemas';
import { encode, message } from '../src/protobuf';
import {
  PTT_TRANS_PUSH_MSG_TYPE,
  PTT_TRANS_PUSH_SUB_TYPE,
  parsePttTransPush,
} from '../src/ptt-trans';

const RAW_PUSH_ITEM = message([
  { name: 'msgId', tag: 1, type: 'uint64' },
  { name: 'totalLen', tag: 4, type: 'uint32' },
  { name: 'seq', tag: 5, type: 'uint32' },
  { name: 'offset', tag: 6, type: 'uint32' },
  { name: 'chunkLen', tag: 7, type: 'uint32' },
  { name: 'text', tag: 8, type: 'bytes' },
  { name: 'senderUin', tag: 9, type: 'uint64' },
  { name: 'receiverUin', tag: 10, type: 'uint64' },
]);

const RAW_PUSH = message([
  { name: 'field1', tag: 1, type: 'uint32' },
  { name: 'item', tag: 2, type: RAW_PUSH_ITEM },
]);

function wrapPush(item: Record<string, unknown>): Uint8Array {
  const msgContent = encode(RAW_PUSH, { field1: 1, item });
  return encode(PUSH_MSG, {
    message: {
      contentHead: {
        msgType: PTT_TRANS_PUSH_MSG_TYPE,
        subType: PTT_TRANS_PUSH_SUB_TYPE,
      },
      body: { msgContent },
    },
  });
}

test('parsePttTransPush 解出分片 totalLen / offset / chunkLen 并保留跨多字节原始字节', () => {
  const full = Buffer.from('前半段测试内容后半段', 'utf8');
  // 故意落在汉字中间的字节偏移上，确保不会提前被 UTF-8 解码成替代字符。
  const split = 10;
  const part1 = full.subarray(0, split);
  const part2 = full.subarray(split);

  const p1 = parsePttTransPush(
    wrapPush({
      msgId: 123456n,
      totalLen: full.length,
      seq: 1,
      offset: 0,
      chunkLen: part1.length,
      text: part1,
      senderUin: 10002n,
      receiverUin: 10001n,
    }),
  );
  const p2 = parsePttTransPush(
    wrapPush({
      msgId: 123456n,
      totalLen: full.length,
      seq: 2,
      offset: split,
      chunkLen: part2.length,
      text: part2,
      senderUin: 10002n,
      receiverUin: 10001n,
    }),
  );

  assert.ok(p1 && p2);
  assert.equal(p1.totalLen, full.length);
  assert.equal(p1.offset, 0);
  assert.equal(p1.chunkLen, part1.length);
  assert.equal(p2.totalLen, full.length);
  assert.equal(p2.offset, split);
  assert.equal(p2.chunkLen, part2.length);
  assert.equal(Buffer.concat([p1.textBytes, p2.textBytes]).toString('utf8'), '前半段测试内容后半段');
});
