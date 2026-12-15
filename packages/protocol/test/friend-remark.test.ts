import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decode, encode, message } from '../src/protobuf';
import {
  ClearFriendRemark,
  FetchStrangerRemarks,
  REMARK_SCENE,
  SetFriendRemark,
} from '../src/oidb/set-friend-remark';
import { GetFriendSnsPage } from '../src/oidb/get-friend-sns';

test('ClearFriendRemark 解码空回包通过，嵌套 error 时抛出业务错误', () => {
  assert.doesNotThrow(() =>
    ClearFriendRemark.deserialize(decode(ClearFriendRemark.respSchema, new Uint8Array())),
  );
  const errBytes = encode(ClearFriendRemark.respSchema, {
    error: { code: 10001, message: 'remark denied' },
  });
  assert.throws(
    () => ClearFriendRemark.deserialize(decode(ClearFriendRemark.respSchema, errBytes)),
    /清除好友备注失败：10001 remark denied/,
  );
  assert.throws(() => SetFriendRemark.serialize({ uid: 'u_friend', remark: '' }), /独立清除命令/);
});

test('SetFriendRemark 编码同群与临时会话非好友备注扩展签名', () => {
  const groupReq = encode(
    SetFriendRemark.reqSchema,
    SetFriendRemark.serialize({
      uid: 'u_stranger',
      remark: '群友备注',
      sign: { scene: REMARK_SCENE.GROUP, groupCode: 123456789 },
    }),
  );
  const decodedGroup = decode(SetFriendRemark.reqSchema, groupReq);
  assert.equal(decodedGroup.scene, 1);
  assert.ok(decodedGroup.sign instanceof Uint8Array);
  const groupSign = decode(
    message([{ name: 'groupCode', tag: 1, type: 'uint64' }]),
    decodedGroup.sign as Uint8Array,
  );
  assert.equal(groupSign.groupCode, 123456789n);

  const tempSig = Uint8Array.from([0xaa, 0xbb, 0xcc]);
  const tempReq = encode(
    SetFriendRemark.reqSchema,
    SetFriendRemark.serialize({
      uid: 'u_temp',
      remark: '临时会话备注',
      sign: { scene: REMARK_SCENE.TEMP_CHAT, c2cType: 1, serviceType: 0, sig: tempSig },
    }),
  );
  const decodedTemp = decode(SetFriendRemark.reqSchema, tempReq);
  assert.equal(decodedTemp.scene, 2);
  const tempSign = decode(
    message([
      { name: 'c2cType', tag: 6, type: 'uint32' },
      { name: 'serviceType', tag: 7, type: 'uint32' },
      { name: 'sig', tag: 12, type: 'bytes' },
    ]),
    decodedTemp.sign as Uint8Array,
  );
  assert.equal(tempSign.c2cType, 1);
  assert.equal(tempSign.serviceType, 0);
  assert.deepEqual(tempSign.sig, tempSig);

  assert.throws(
    () =>
      SetFriendRemark.serialize({
        uid: 'u_stranger',
        remark: '非法群号',
        sign: { scene: REMARK_SCENE.GROUP, groupCode: 0 },
      }),
    /正整数/,
  );
  assert.throws(
    () =>
      SetFriendRemark.serialize({
        uid: 'u_temp',
        remark: '缺签名',
        sign: { scene: REMARK_SCENE.TEMP_CHAT, c2cType: 1, serviceType: 0, sig: new Uint8Array() },
      }),
    /缺少有效签名/,
  );
});

test('FetchStrangerRemarks 编码请求、解码回包并自动翻页合并', async () => {
  const reqBytes = encode(FetchStrangerRemarks.reqSchema, FetchStrangerRemarks.serialize());
  const decodedReq = decode(FetchStrangerRemarks.reqSchema, reqBytes);
  assert.equal(decodedReq.seq, 0);
  assert.equal(decodedReq.count, 300);
  assert.equal(decodedReq.begin, 0n);
  assert.equal(decodedReq.field4, 1);
  assert.equal(decodedReq.field5, 1);

  const seenBegins: bigint[] = [];
  const result = await FetchStrangerRemarks.fetchAll(
    {
      sendOidbPacket: async (_pid, cmd, sub, body) => {
        assert.equal(cmd, 0x9130);
        assert.equal(sub, 0);
        const req = decode(FetchStrangerRemarks.reqSchema, body);
        const begin = BigInt(req.begin as bigint | number);
        seenBegins.push(begin);
        if (begin === 0n) {
          return Buffer.from(
            encode(FetchStrangerRemarks.respSchema, {
              items: [
                {
                  account: { uid: 'u_stranger_1' },
                  remark: '同群一号',
                  lastTime: 1700000001,
                  nick: '昵称一',
                  uin: 200001n,
                },
              ],
              nextBegin: 42n,
              lastTime: 1700000001n,
            }),
          );
        }
        return Buffer.from(
          encode(FetchStrangerRemarks.respSchema, {
            items: [
              {
                account: { uid: 'u_stranger_2' },
                remark: '同群二号',
                lastTime: 1700000002,
                nick: '昵称二',
                uin: 200002n,
              },
            ],
            nextBegin: 0n,
            lastTime: 1700000005n,
          }),
        );
      },
    },
    1,
  );
  assert.deepEqual(seenBegins, [0n, 42n]);
  assert.equal(result.lastTime, 1700000005);
  assert.deepEqual(result.items, [
    {
      uid: 'u_stranger_1',
      uin: '200001',
      remark: '同群一号',
      nick: '昵称一',
      lastTime: 1700000001,
    },
    {
      uid: 'u_stranger_2',
      uin: '200002',
      remark: '同群二号',
      nick: '昵称二',
      lastTime: 1700000002,
    },
  ]);
});

test('GetFriendSnsPage 兼容属性 103 省略空 value 字节的回包', () => {
  const bytes = encode(GetFriendSnsPage.respSchema, {
    selfUin: 10001n,
    isEnd: true,
    friends: [
      {
        uid: 'u_friend',
        uin: 10002n,
        additional: [
          {
            type: 1,
            layer: {
              properties: [{ code: 103 }],
            },
          },
        ],
      },
    ],
  });
  const page = GetFriendSnsPage.deserialize(decode(GetFriendSnsPage.respSchema, bytes), {
    includeDirectory: false,
    includeRemark: true,
  });
  assert.equal(page.friends[0]?.remark, '');
});
