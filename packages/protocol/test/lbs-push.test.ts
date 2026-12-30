import assert from 'node:assert/strict';
import test from 'node:test';
import { decodeLocationReqPush, decodeLocationShareEvent } from '../src/qq-sync/lbs-push';

function encodeVarint(value: number): number[] {
  const out: number[] = [];
  let v = value >>> 0;
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  out.push(v);
  return out;
}

function encodeGroupLbsPush(fields: {
  group: number;
  operation: number;
  operatorUin?: number;
  timestampMs: number;
  memberCount?: number;
}): Buffer {
  const inner: number[] = [
    0x08,
    ...encodeVarint(fields.operation),
    0x20,
    ...encodeVarint(fields.group),
  ];
  if (fields.operatorUin !== undefined) {
    inner.push(0x28, ...encodeVarint(fields.operatorUin));
  }
  inner.push(0x38, ...encodeVarint(fields.timestampMs));
  if (fields.memberCount !== undefined) {
    inner.push(0x40, ...encodeVarint(fields.memberCount));
  }
  const outer = Buffer.from([
    0x08,
    22,
    0x20,
    ...encodeVarint(fields.group),
    0x68,
    21,
    0xe2,
    0x01,
    ...encodeVarint(inner.length),
    ...inner,
  ]);
  const header = Buffer.alloc(7);
  header.writeUInt32BE(fields.group, 0);
  header[4] = 16;
  header.writeUInt16BE(outer.length, 5);
  return Buffer.concat([header, outer]);
}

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

test('群聊 732/16 支持房间关闭事件 operation=4（允许缺省或为 0 的 operatorUin）', () => {
  const closeWithoutOper = encodeGroupLbsPush({
    group: 123456,
    operation: 4,
    timestampMs: 2000,
    memberCount: 0,
  });
  assert.deepEqual(decodeLocationShareEvent(732, 16, closeWithoutOper), {
    scene: 'group',
    peer: 123456,
    operatorUin: 0,
    operation: 4,
    timestampMs: 2000,
    memberCount: 0,
  });

  const joinWithoutOper = encodeGroupLbsPush({
    group: 123456,
    operation: 2,
    timestampMs: 2000,
    memberCount: 2,
  });
  assert.equal(decodeLocationShareEvent(732, 16, joinWithoutOper), undefined);
});
