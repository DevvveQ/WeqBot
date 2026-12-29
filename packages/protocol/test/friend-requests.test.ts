import assert from 'node:assert/strict';
import test from 'node:test';
import { FetchFriendRequests, decode, encode } from '../src';

test('FetchFriendRequests.serialize 编码 0x5cf_11 拉列表字段并限制上限为 80', () => {
  const payload = FetchFriendRequests.serialize({
    selfUid: 'u_self_1',
    count: 200,
    startTime: 1700000000,
  });
  assert.deepEqual(payload, {
    version: 1,
    opType: 6,
    selfUid: 'u_self_1',
    field5: 0,
    count: 80,
    field8: 2,
    startTime: 1700000000,
    field12: 1,
    field22: 1,
  });

  const nanPayload = FetchFriendRequests.serialize({
    selfUid: 'u_self_1',
    count: Number.NaN,
    startTime: Number.NaN,
  });
  assert.equal(nanPayload.count, 80);
  assert.equal(nanPayload.startTime, 0);

  const wire = encode(FetchFriendRequests.reqSchema, payload);
  const decoded = decode(FetchFriendRequests.reqSchema, wire);
  assert.equal(decoded.version, 1);
  assert.equal(decoded.opType, 6);
  assert.equal(decoded.selfUid, 'u_self_1');
  assert.equal(decoded.count, 80);
  assert.equal(Number(decoded.startTime), 1700000000);
  assert.equal(decoded.field12, 1);
  assert.equal(decoded.field22, 1);
});

test('FetchFriendRequests.deserialize 过滤无效条目并按官方规则推导方向与处理态', () => {
  const wire = encode(FetchFriendRequests.respSchema, {
    successRead: {
      over: 1,
      list: [
        // 对方发起待处理 (status=1 → isInitiator=0, isDecide=0)
        {
          peerUid: 'u_incoming_pending',
          status: 1,
          timestamp: 1700000100,
          verifyMsg: '你好',
          source: 'QQ群',
          commonFriendCount: 2,
          commonGroupCount: 1,
          sourceId: 3004,
          sourceGroupCode: 123456n,
        },
        // 自己发起待确认 (status=13 → isInitiator=1, isDecide=0)
        {
          peerUid: 'u_outgoing_pending',
          status: 13,
          timestamp: 1700000090,
          verifyMsg: '请求添加对方为好友',
          source: '搜索账号',
        },
        // 对方发起已同意 (status=3 → isInitiator=0, isDecide=1)
        {
          peerUid: 'u_incoming_agreed',
          status: 3,
          timestamp: 1700000080,
        },
        // 自己发起已同意 (status=4 → isInitiator=1, isDecide=1)
        {
          peerUid: 'u_outgoing_agreed',
          status: 4,
          timestamp: 1700000070,
        },
        // 应被忽略的占位 uid / 越界状态
        { peerUid: 'u_invalid_______________', status: 1, timestamp: 1700000060 },
        { peerUid: 'u_ignored_11', status: 11, timestamp: 1700000050 },
        { peerUid: 'u_ignored_14', status: 14, timestamp: 1700000040 },
      ],
    },
  });

  const page = FetchFriendRequests.deserialize(decode(FetchFriendRequests.respSchema, wire));
  assert.equal(page.over, true);
  assert.deepEqual(page.requests, [
    {
      timestamp: 1700000100,
      peerUid: 'u_incoming_pending',
      status: 1,
      isInitiator: 0,
      isDecide: 0,
      verifyMsg: '你好',
      source: 'QQ群',
      sourceGroupCode: 123456n,
      commonFriendCount: 2,
      commonGroupCount: 1,
      sourceId: 3004,
    },
    {
      timestamp: 1700000090,
      peerUid: 'u_outgoing_pending',
      status: 13,
      isInitiator: 1,
      isDecide: 0,
      verifyMsg: '请求添加对方为好友',
      source: '搜索账号',
      sourceGroupCode: 0n,
      commonFriendCount: 0,
      commonGroupCount: 0,
      sourceId: 0,
    },
    {
      timestamp: 1700000080,
      peerUid: 'u_incoming_agreed',
      status: 3,
      isInitiator: 0,
      isDecide: 1,
      verifyMsg: '',
      source: '',
      sourceGroupCode: 0n,
      commonFriendCount: 0,
      commonGroupCount: 0,
      sourceId: 0,
    },
    {
      timestamp: 1700000070,
      peerUid: 'u_outgoing_agreed',
      status: 4,
      isInitiator: 1,
      isDecide: 1,
      verifyMsg: '',
      source: '',
      sourceGroupCode: 0n,
      commonFriendCount: 0,
      commonGroupCount: 0,
      sourceId: 0,
    },
  ]);
});

test('FetchFriendRequests.invoke 在 startTime > 0 时仅保留更晚的记录', async () => {
  const respWire = encode(FetchFriendRequests.respSchema, {
    successRead: {
      over: 1,
      list: [
        { peerUid: 'u_new', status: 1, timestamp: 200 },
        { peerUid: 'u_old', status: 1, timestamp: 100 },
      ],
    },
  });
  let sentCmd = 0;
  let sentSub = 0;
  let sentIsUid: boolean | undefined;
  const page = await FetchFriendRequests.invoke(
    {
      sendOidbPacket: async (_pid, cmd, sub, _body, isUid) => {
        sentCmd = cmd;
        sentSub = sub;
        sentIsUid = isUid;
        return Buffer.from(respWire);
      },
    },
    1,
    { selfUid: 'u_self_1', startTime: 100 },
  );
  assert.equal(sentCmd, 0x5cf);
  assert.equal(sentSub, 11);
  assert.equal(sentIsUid, false);
  assert.deepEqual(
    page.requests.map((item) => item.peerUid),
    ['u_new'],
  );
});
