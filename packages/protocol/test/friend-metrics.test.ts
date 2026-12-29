import assert from 'node:assert/strict';
import test from 'node:test';
import { decode, encode, message } from '../src/protobuf';
import {
  decodeFriendMetrics,
  FRIEND_LIST_RAW_ADDITIONAL,
  FRIEND_MUTUAL_MARK_REQ_BYTES,
} from '../src/oidb/contacts/friend-metrics';
import { FetchFriendListPage } from '../src/oidb/contacts/friend-list';
import { GetFriendSnsPage } from '../src/oidb/get-friend-sns';

const MARK_ITEM = message([
  { name: 'id', tag: 1, type: 'uint32' },
  { name: 'flag', tag: 29, type: 'uint32' },
]);
const MUTUAL_LAYER = message([
  {
    name: 'marks',
    tag: 1,
    type: message([{ name: 'items', tag: 1, type: MARK_ITEM, repeated: true }]),
  },
  { name: 'scoreInfo', tag: 2, type: message([{ name: 'score', tag: 1, type: 'uint64' }]) },
]);
const INTIMACY_LAYER = message([{ name: 'score', tag: 3, type: 'double' }]);

test('FRIEND_MUTUAL_MARK_REQ_BYTES matches verified wire encoding', () => {
  assert.equal(Buffer.from(FRIEND_MUTUAL_MARK_REQ_BYTES).toString('hex'), '0801100122066c6174657374');
});

test('decodeFriendMetrics handles type=6 scores, intimate flags, and type=8 absent vs double', () => {
  const mutualWithScore = encode(MUTUAL_LAYER, {
    marks: {
      items: [
        { id: 5, flag: 150 },
        { id: 26, flag: 88 },
      ],
    },
    scoreInfo: { score: 13078n },
  });
  const intimacyBytes = encode(INTIMACY_LAYER, { score: 423.9 });
  assert.deepEqual(
    decodeFriendMetrics([
      { type: 6, layer: mutualWithScore },
      { type: 8, layer: intimacyBytes },
    ]),
    {
      friendScore: 13078,
      isIntimate: true,
      intimateMarkIds: [26],
      mutualMarks: [
        { id: 5, flag: 150, isIntimate: false },
        { id: 26, flag: 88, isIntimate: true, flagBit6: true },
      ],
      intimacyScore: 423,
    },
  );

  // 空 type=6 tag 2 → 密友值明确为 0；空 type=8 → 省略 intimacyScore（不视为清零）
  const emptyMutual = encode(MUTUAL_LAYER, { marks: { items: [] }, scoreInfo: {} });
  assert.deepEqual(
    decodeFriendMetrics([
      { type: 6, layer: emptyMutual },
      { type: 8, layer: new Uint8Array(0) },
    ]),
    {
      friendScore: 0,
      isIntimate: false,
      intimateMarkIds: [],
    },
  );

  // 无 type=6 且 type=8 为空时返回 undefined
  assert.equal(decodeFriendMetrics([{ type: 8, layer: new Uint8Array(0) }]), undefined);

  // type=6 score 超出 JS 安全整数时不能兜底写成 0
  const overflowMutual = encode(MUTUAL_LAYER, {
    scoreInfo: { score: BigInt(Number.MAX_SAFE_INTEGER) + 1n },
  });
  assert.deepEqual(decodeFriendMetrics([{ type: 6, layer: overflowMutual }]), {
    isIntimate: false,
    intimateMarkIds: [],
  });
});

test('FetchFriendListPage keeps default request unchanged and encodes type=6/8 when opted in', () => {
  const defaultReq = FetchFriendListPage.serialize({});
  assert.equal((defaultReq.body as unknown[]).length, 2);

  const metricsReqBytes = encode(
    FetchFriendListPage.reqWithMetricsSchema,
    FetchFriendListPage.serialize({ includeMetrics: true }),
  );
  const decodedReq = decode(FetchFriendListPage.reqWithMetricsSchema, metricsReqBytes);
  const items = decodedReq.body as Array<{ type: number; payload: Uint8Array }>;
  assert.deepEqual(
    items.map((item) => item.type),
    [1, 4, 6, 8],
  );
  assert.deepEqual(items[2]!.payload, FRIEND_MUTUAL_MARK_REQ_BYTES);
  assert.equal(items[3]!.payload.length, 0);

  const rawResp = encode(FetchFriendListPage.respWithMetricsSchema, {
    friends: [
      {
        uid: 'u_test_friend',
        customGroup: 1,
        uin: 123456,
        additional: [
          {
            type: 6,
            layer: encode(MUTUAL_LAYER, { scoreInfo: { score: 1811n } }),
          },
          { type: 8, layer: encode(INTIMACY_LAYER, { score: 127 }) },
        ],
      },
    ],
  });
  const parsed = FetchFriendListPage.deserialize(
    decode(FetchFriendListPage.respWithMetricsSchema, rawResp),
    { includeMetrics: true },
  );
  assert.deepEqual(parsed.friends[0]?.friend.metrics, {
    friendScore: 1811,
    isIntimate: false,
    intimateMarkIds: [],
    intimacyScore: 127,
  });
});

test('GetFriendSnsPage opt-in includeMetrics decodes type=6/8 and preserves empty type=8', () => {
  const defaultReq = GetFriendSnsPage.serialize({});
  assert.equal((defaultReq.profiles as unknown[]).length, 2);

  const reqBytes = encode(
    GetFriendSnsPage.reqWithMetricsSchema,
    GetFriendSnsPage.serialize({ includeMetrics: true }),
  );
  const req = decode(GetFriendSnsPage.reqWithMetricsSchema, reqBytes);
  const profiles = req.profiles as Array<{ type: number; payload: Uint8Array }>;
  assert.deepEqual(
    profiles.map((item) => item.type),
    [1, 4, 6, 8],
  );
  assert.deepEqual(profiles[2]!.payload, FRIEND_MUTUAL_MARK_REQ_BYTES);
  assert.equal(profiles[3]!.payload.length, 0);

  const rawAdditional = encode(FRIEND_LIST_RAW_ADDITIONAL, {
    type: 6,
    layer: encode(MUTUAL_LAYER, { scoreInfo: { score: 543n } }),
  });
  assert.ok(rawAdditional.length > 0);

  const respBytes = encode(GetFriendSnsPage.respWithMetricsSchema, {
    isEnd: true,
    friends: [
      {
        uid: 'u_friend_one',
        categoryId: 0,
        uin: 10001n,
        additional: [
          {
            type: 1,
            layer: encode(
              message([
                {
                  name: 'properties',
                  tag: 2,
                  repeated: true,
                  type: message([
                    { name: 'code', tag: 1, type: 'uint32' },
                    { name: 'value', tag: 2, type: 'bytes', force: true },
                  ]),
                },
              ]),
              { properties: [{ code: 103, value: Buffer.from('好友备注', 'utf8') }] },
            ),
          },
          { type: 6, layer: encode(MUTUAL_LAYER, { scoreInfo: { score: 543n } }) },
          { type: 8, layer: new Uint8Array(0) },
        ],
      },
    ],
  });
  const parsed = GetFriendSnsPage.deserialize(
    decode(GetFriendSnsPage.respWithMetricsSchema, respBytes),
    { includeDirectory: false, includeRemark: true, includeMetrics: true },
  );
  assert.equal(parsed.friends[0]?.remark, '好友备注');
  assert.deepEqual(parsed.friends[0]?.metrics, {
    friendScore: 543,
    isIntimate: false,
    intimateMarkIds: [],
  });
});
