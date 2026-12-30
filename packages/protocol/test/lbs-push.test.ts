import assert from 'node:assert/strict';
import test from 'node:test';
import { decodeLocationReqPush, decodeLocationShareEvent } from '../src/qq-sync/lbs-push';

test('私聊 ReqPush 528/293 从 JCE 的 tag 10 读取事件，忽略损坏或无关通知', () => {
  const bytes = (tag: number, data: number[]) => [(tag << 4) | 13, 0, 0, data.length, ...data];
  const event = [8, 2, 32, 7, 48, 232, 7, 162, 6, 2, 8, 7];
  const entry = [10, 33, 2, 16, ...bytes(6, [1, 1, 37, ...bytes(10, event)]), 11];
  const req = [10, 41, 0, 1, ...entry, 11];
  const packet = Buffer.from(bytes(7, [8, 0, 1, 6, 3, 114, 101, 113, ...bytes(1, req)]));
  assert.deepEqual(decodeLocationReqPush(packet), [
    { scene: 'c2c', peer: 7, operatorUin: 7, operation: 2, timestampMs: 1000 },
  ]);
  assert.deepEqual(decodeLocationReqPush(packet.subarray(0, -1)), []);
  assert.equal(decodeLocationShareEvent(528, 199, Buffer.from(event)), undefined);
  assert.equal(decodeLocationShareEvent(732, 16, Buffer.from(event)), undefined);
});
