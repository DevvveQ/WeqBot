import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildStatusReport,
  parseGcsPacket,
  parsePb,
  pbBytes,
  pbGetBytes,
  pbGetVarint,
  pbVarint,
} from '../src/call/gcs';
import {
  C2C_CREATE_ROOM_RSP,
  C2C_SSO_CMD,
  type CallSignalingNative,
  startC2CCall,
} from '../src/call/signaling';
import { encode } from '../src/protobuf';

// 2026-11-26 QQ 两种入口的声明字段。账号和回包凭据使用离线夹具。
for (const { label, media, f3 } of [
  { label: '默认语音', media: undefined, f3: 1 },
  { label: '显式语音', media: 'audio', f3: 1 },
  { label: '直接视频', media: 'video', f3: 0 },
] as const) {
  test(`${label}入口发送与 QQ 样本一致的开房和邀请声明`, async () => {
    const sent: { cmd: string; body: Buffer }[] = [];
    const native: CallSignalingNative = {
      async sendPacket(sessionId, cmd, body) {
        assert.equal(sessionId, 1);
        sent.push({ cmd, body });
        if (cmd === C2C_SSO_CMD.createRoom) {
          return Buffer.from(
            encode(C2C_CREATE_ROOM_RSP, {
              common: { roomId: 777n, sessionId: 88n, relationId: 15001, scene: 1 },
              params: { authKey: new Uint8Array(80).fill(1), servers: [] },
            }),
          );
        }
        assert.equal(cmd, C2C_SSO_CMD.inviteUser);
        return Buffer.from(pbBytes(4, pbVarint(2, 1234)));
      },
    };

    const result = await startC2CCall(native, 1, {
      selfUid: 'u_self',
      peerUid: 'u_peer',
      media,
      ipStack: 3,
    });
    assert.equal(result.room.roomId, 777n);
    assert.equal(result.authToken, 1234);
    assert.deepEqual(
      sent.map(({ cmd }) => cmd),
      [C2C_SSO_CMD.createRoom, C2C_SSO_CMD.inviteUser],
    );

    const createCommon = pbGetBytes(sent[0]!.body, 1)!;
    const createParams = pbGetBytes(sent[0]!.body, 2)!;
    assert.equal(pbGetVarint(createCommon, 4), 1);
    assert.equal(pbGetVarint(createParams, 3), f3);
    assert.equal(pbGetVarint(createParams, 13), 3);
    // 前三个字段均为显式单字节 varint，随后是 f4 的 tag 与四字节小端值。
    assert.equal(parsePb(createParams).find(({ field }) => field === 4)?.wire, 5);
    assert.ok(Buffer.from(createParams).readUInt32LE(7) <= 0x7fff);

    const inviteCommon = pbGetBytes(sent[1]!.body, 1)!;
    const inviteParams = pbGetBytes(sent[1]!.body, 3)!;
    assert.equal(pbGetVarint(inviteCommon, 1), 777);
    assert.equal(pbGetVarint(inviteCommon, 2), undefined);
    assert.equal(pbGetVarint(inviteCommon, 3), pbGetVarint(createCommon, 3)! + 1);
    assert.equal(pbGetVarint(inviteCommon, 4), 4);
    assert.equal(Buffer.from(inviteParams).toString('hex'), '180120d14e280060006800');
  });
}

test('视频上报保留时间戳低位和 IPv6 中继、IPv4 直连两条路径', () => {
  const ip = Uint8Array.of(0x20, 1, 0x0d, 0xb8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1);
  const packet = buildStatusReport({
    roomId: 1n,
    selfUin: 12345,
    sessionTs: 10,
    typeId: 20,
    seq: 1,
    media: 'video',
    sendPackets: 0,
    recvPackets: 0,
    sendBytes: 0,
    period: { start: 2 ** 32 - 1, end: 2 ** 32 + 999 },
    paths: [
      { kind: 2, ip, port: 8001 },
      { kind: 1, ip: Uint8Array.of(192, 0, 2, 1), port: 8002 },
    ],
  });
  const body = parseGcsPacket(packet)!.body;
  assert.equal(pbGetVarint(body, 20), 0);
  assert.equal(pbGetVarint(pbGetBytes(body, 1)!, 2), 0xffffffff);
  const end = pbGetBytes(body, 2)!;
  assert.equal(pbGetVarint(end, 1), 4294968);
  assert.equal(pbGetVarint(end, 2), 999);
  const paths = parsePb(body)
    .filter((p) => p.field === 18)
    .map((p) => p.bytes!);
  assert.deepEqual(
    paths.map((p) => pbGetVarint(p, 1)),
    [2, 1],
  );
  const [relay, peer] = paths.map((p) => pbGetBytes(p, 2)!);
  assert.deepEqual(pbGetBytes(relay!, 5), ip);
  assert.deepEqual(peer!.slice(0, 5), Uint8Array.of(13, 192, 0, 2, 1));
});
