/**
 * 位置共享 backend 的离线契约：只断言真正上 wire 的命令与字段，不连网络。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  decode,
  encode,
  QueryLocation,
  ReportLocation,
  StartLocationShare,
} from '@weqbot/protocol';
import { createProtocolBackend } from '../src/onebot-backend';

const SELF_UIN = '10001';
const PEER = 20002;
const GROUP = 30003;

interface SentPacket {
  cmd: string;
  body: Uint8Array;
}

function makeBackend() {
  const sent: SentPacket[] = [];
  const protocol = {
    native: {
      sendPacket: async (_sessionId: number, cmd: string, body: Buffer) => {
        sent.push({ cmd, body: new Uint8Array(body) });
        if (cmd === ReportLocation.cmd) {
          return Buffer.from(
            encode(ReportLocation.respSchema, {
              result: { code: 0, message: 'ok' },
              interval: 2,
            }),
          );
        }
        if (cmd === QueryLocation.cmd) {
          return Buffer.from(
            encode(QueryLocation.respSchema, {
              result: { code: 0, message: 'ok' },
              members: [
                {
                  uin: BigInt(PEER),
                  joinedAt: 100,
                  longitude: 104.1,
                  latitude: 30.6,
                  extra: 0,
                  reportedAt: 101,
                },
              ],
              selfUin: BigInt(PEER),
              startedAt: 100,
              status: 1,
              field7: 5,
            }),
          );
        }
        if (cmd === StartLocationShare.cmd) {
          return Buffer.from(
            encode(StartLocationShare.respSchema, { result: { code: 0, message: 'ok' } }),
          );
        }
        return Buffer.alloc(0);
      },
    },
    sessionId: 7,
  } as never;
  return { backend: createProtocolBackend({ protocol, selfUin: SELF_UIN }), sent };
}

test('群聊 report 也传 selfUin，会话键为 {scene:2, 群号, 自己}', async () => {
  const { backend, sent } = makeBackend();
  const result = await backend.location!.report({
    groupId: GROUP,
    longitude: 104.1,
    latitude: 30.6,
    extra: 88,
  });
  assert.deepEqual(result, { code: 0, message: 'ok', interval: 2 });
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.cmd, ReportLocation.cmd);

  const body = decode(ReportLocation.reqSchema, Buffer.from(sent[0]!.body));
  assert.deepEqual(body.session, {
    scene: 2,
    uinA: BigInt(GROUP),
    uinB: BigInt(SELF_UIN),
  });
  assert.equal(body.extra, 88);
});

test('query 透传 mode，并返回 creatorUin / interval 与成员', async () => {
  const { backend, sent } = makeBackend();
  const room = await backend.location!.query({ groupId: GROUP, mode: 0 });
  assert.equal(sent[0]!.cmd, QueryLocation.cmd);
  const body = decode(QueryLocation.reqSchema, Buffer.from(sent[0]!.body));
  assert.deepEqual(body.session, { scene: 1, uinA: BigInt(GROUP), uinB: 0n });
  assert.equal(body.mode, 0);

  assert.equal((room as { ok?: boolean }).ok, undefined);
  assert.equal(room.creatorUin, PEER);
  assert.equal(room.interval, 5);
  assert.equal(room.selfUin, Number(SELF_UIN));
  assert.equal(room.status, 1);
  assert.equal(room.members.length, 1);
  assert.equal(room.members[0]!.uin, PEER);
  assert.equal(room.members[0]!.longitude, 104.1);
});

test('stop 群聊走 room_operation op=3 并带最后经纬度', async () => {
  const { backend, sent } = makeBackend();
  const result = await backend.location!.stop({
    groupId: GROUP,
    longitude: 104.2,
    latitude: 30.7,
  });
  assert.deepEqual(result, { code: 0, message: 'ok' });
  assert.equal(sent[0]!.cmd, StartLocationShare.cmd);
  const body = decode(StartLocationShare.reqSchema, Buffer.from(sent[0]!.body));
  assert.deepEqual(body.session, { scene: 1, uinA: BigInt(GROUP), uinB: 0n });
  assert.equal(body.op, 3);
  assert.equal(body.longitude, 104.2);
  assert.equal(body.latitude, 30.7);
});
