import assert from 'node:assert/strict';
import test from 'node:test';
import {
  decode,
  encode,
  extractUnknownFields,
  FetchGroupList,
  FetchGroupMemberListPage,
  fetchFullCloudProfile,
  GetFriendSnsPage,
  GetGroupJoinInfo,
  GetProfileLike,
  getFriendClue,
  getProfileEnergy,
  message,
} from '../src';

test('protobuf captureUnknown 无损捕获 varint/fixed64/bytes/fixed32 与重复 tag', () => {
  const full = message([
    { name: 'known', tag: 1, type: 'uint32' },
    { name: 'uVar', tag: 9, type: 'uint64' },
    { name: 'uBytes', tag: 12, type: 'bytes' },
    { name: 'uRep', tag: 15, type: 'uint32', repeated: true },
  ]);
  const slim = message([{ name: 'known', tag: 1, type: 'uint32' }]);
  const raw = encode(full, {
    known: 7,
    uVar: 1234567890123n,
    uBytes: Uint8Array.from([0xde, 0xad, 0xbe, 0xef]),
    uRep: [11, 22],
  });
  const decoded = decode(slim, Buffer.from(raw), { captureUnknown: true });
  assert.equal(decoded.known, 7);
  const unknown = extractUnknownFields(decoded);
  const tag12 = unknown?.tag_12 as { value: Uint8Array } | undefined;
  assert.ok(tag12);
  assert.equal(Buffer.isBuffer(tag12.value), false);
  assert.deepEqual(unknown, {
    tag_9: { wire: 0, value: 1234567890123n },
    tag_12: { wire: 2, value: Uint8Array.from([0xde, 0xad, 0xbe, 0xef]) },
    tag_15: [
      { wire: 0, value: 11n },
      { wire: 0, value: 22n },
    ],
  });
});

test('回归校验：includeProfile 单独开启编码正确、getCloudProfile 容忍 proto3 缺省、GetProfileLike 空结果容忍未知 tag', async () => {
  // 1) includeProfile=true 且 includeMetrics=false 时，序列化与 reqWithMetricsSchema 必须匹配。
  const profileOnlyReq = decode(
    GetFriendSnsPage.reqWithMetricsSchema,
    encode(
      GetFriendSnsPage.reqWithMetricsSchema,
      GetFriendSnsPage.serialize({ includeProfile: true }),
    ),
  );
  const profileItems = profileOnlyReq.profiles as Array<{ type: number; payload: Uint8Array }>;
  assert.deepEqual(
    profileItems.map((item) => item.type),
    [1, 4],
  );
  assert.ok(profileItems[0]!.payload.length > 0);

  // 2) fetchFullCloudProfile 在 proto3 省略 properties / value=0 / 空 bytes / 损坏 107 时不抛错。
  const emptyPropsReply = encode(
    message([
      {
        name: 'body',
        tag: 1,
        type: message([
          { name: 'uid', tag: 1, type: 'string' },
          { name: 'uin', tag: 3, type: 'uint32' },
        ]),
      },
    ]),
    { body: { uid: 'u_empty', uin: 10003 } },
  );
  const emptyProfile = await fetchFullCloudProfile(
    { sendOidbPacket: async () => emptyPropsReply },
    1,
    '10003',
  );
  assert.equal(emptyProfile.uin, '10003');

  const proto3DefaultReply = encode(
    message([
      {
        name: 'body',
        tag: 1,
        type: message([
          { name: 'uid', tag: 1, type: 'string' },
          {
            name: 'properties',
            tag: 2,
            type: message([
              {
                name: 'numbers',
                tag: 1,
                repeated: true,
                type: message([
                  { name: 'key', tag: 1, type: 'uint32' },
                  { name: 'value', tag: 2, type: 'uint32' },
                ]),
              },
              {
                name: 'bytes',
                tag: 2,
                repeated: true,
                type: message([
                  { name: 'key', tag: 1, type: 'uint32' },
                  { name: 'value', tag: 2, type: 'bytes' },
                ]),
              },
            ]),
          },
          { name: 'uin', tag: 3, type: 'uint32' },
        ]),
      },
    ]),
    {
      body: {
        uid: 'u_10004',
        uin: 10004,
        properties: {
          numbers: [
            { key: 105, value: 33 },
            { key: 41756, value: 0 }, // proto3 会省略 value=0
          ],
          bytes: [
            { key: 102, value: new Uint8Array(0) }, // proto3 会省略空 bytes
            { key: 107, value: Uint8Array.from([0xff, 0xff, 0xff]) }, // 损坏的 107 protobuf
          ],
        },
      },
    },
  );
  const resilient = await fetchFullCloudProfile(
    { sendOidbPacket: async () => proto3DefaultReply },
    1,
    '10004',
  );
  assert.equal(resilient.level, 33);
  assert.equal(resilient.vipFlag, false);
  assert.deepEqual(resilient.unmapped?.bytes_107, Uint8Array.from([0xff, 0xff, 0xff]));

  // 3) GetProfileLike 空对象带未知 tag 时仍判定为 emptyResult 并绑定 targetUid。
  const wireLikeResp = message([
    {
      name: 'userLikeInfos',
      tag: 1,
      repeated: true,
      type: message([{ name: 'extra', tag: 99, type: 'uint32' }]),
    },
    { name: 'field2', tag: 2, type: 'uint32' },
  ]);
  const likeBytes = encode(wireLikeResp, { userLikeInfos: [{ extra: 7 }], field2: 10 });
  const likeInfo = GetProfileLike.deserialize(
    decode(GetProfileLike.respSchema, likeBytes, { captureUnknown: true }),
    'u_target_empty',
  );
  assert.equal(likeInfo.uid, 'u_target_empty');
  assert.equal(likeInfo.voteInfo.totalCount, 0);
  assert.deepEqual(likeInfo.unmapped, { user_tag_99: { wire: 0, value: 7n } });
});

test('GetGroupJoinInfo 补发 joinedAt(49) 并无损捕获 GroupInfo 未建模 tag', () => {
  const reqBytes = encode(
    GetGroupJoinInfo.reqSchema,
    GetGroupJoinInfo.serialize({ groupId: 10001, includeExtensions: true, includeQuestion: false }),
  );
  const req = decode(GetGroupJoinInfo.reqSchema, reqBytes);
  const groupInfo = ((req.groups as Array<Record<string, unknown>>)[0]?.info ?? {}) as Record<
    string,
    unknown
  >;
  assert.equal(groupInfo.joinedAt, 0);

  const wireInfo = message([
    { name: 'name', tag: 15, type: 'string' },
    { name: 'grade', tag: 36, type: 'uint32' },
    { name: 'joinedAt', tag: 49, type: 'uint32' },
    { name: 'msgLimitFrequency', tag: 92, type: 'uint32' },
  ]);
  const wireResp = message([
    {
      name: 'groups',
      tag: 1,
      repeated: true,
      type: message([
        { name: 'groupCode', tag: 1, type: 'uint64' },
        { name: 'result', tag: 2, type: 'uint32' },
        { name: 'info', tag: 3, type: wireInfo },
      ]),
    },
  ]);
  const respBytes = encode(wireResp, {
    groups: [
      {
        groupCode: 10001n,
        result: 0,
        info: { name: '合成群', grade: 4, joinedAt: 1700000000, msgLimitFrequency: 3 },
      },
    ],
  });
  const parsed = GetGroupJoinInfo.deserialize(
    decode(GetGroupJoinInfo.respSchema, respBytes, { captureUnknown: true }),
    { groupId: 10001, includeExtensions: true, includeQuestion: false },
  );
  assert.equal(parsed[0]?.extensions?.joinedAt, 1700000000);
  assert.equal(parsed[0]?.extensions?.grade, 4);
  assert.deepEqual(parsed[0]?.extensions?.unmapped, {
    tag_92: { wire: 0, value: 3n },
  });
});

test('GetFriendSnsPage includeProfile 完整解析公开资料、好友置顶、type4 与未具名字段', () => {
  const pinBytes = Buffer.alloc(4);
  pinBytes.writeUInt32BE(1712345678, 0);
  const type1Layer = encode(
    message([
      {
        name: 'numberProperties',
        tag: 1,
        repeated: true,
        type: message([
          { name: 'key', tag: 1, type: 'uint32' },
          { name: 'value', tag: 2, type: 'int32' },
        ]),
      },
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
    {
      numberProperties: [
        { key: 105, value: 77 },
        { key: 29999, value: 42 },
      ],
      properties: [
        { code: 20002, value: Buffer.from('好友昵称') },
        { code: 103, value: Buffer.from('好友备注') },
      ],
    },
  );
  const type4Layer = encode(
    message([
      {
        name: 'numberProperties',
        tag: 1,
        repeated: true,
        type: message([
          { name: 'key', tag: 1, type: 'uint32' },
          { name: 'value', tag: 2, type: 'int32' },
        ]),
      },
    ]),
    { numberProperties: [{ key: 100, value: 9 }] },
  );
  const respBytes = encode(GetFriendSnsPage.respWithMetricsSchema, {
    isEnd: true,
    timestamp: 1712345999n,
    smallSeq: 88,
    friends: [
      {
        uid: 'u_f1',
        categoryId: 2,
        uin: 20002n,
        additional: [
          { type: 1, layer: type1Layer },
          { type: 4, layer: type4Layer },
        ],
        sns: [
          { key: 13578, value: pinBytes },
          { key: 19999, value: Uint8Array.from([1, 2]) },
        ],
      },
    ],
  });
  const page = GetFriendSnsPage.deserialize(
    decode(GetFriendSnsPage.respWithMetricsSchema, respBytes, { captureUnknown: true }),
    { includeDirectory: true, includeRemark: true, includeMetrics: true, includeProfile: true },
  );
  assert.equal(page.timestamp, 1712345999);
  assert.equal(page.smallSeq, 88);
  const friend = page.friends[0]!;
  assert.equal(friend.nickname, '好友昵称');
  assert.equal(friend.remark, '好友备注');
  assert.equal(friend.profile?.level, 77);
  assert.equal(friend.pin, true);
  assert.equal(friend.pinTime, 1712345678);
  assert.deepEqual(friend.unmapped, {
    sns_19999: Uint8Array.from([1, 2]),
    type1_num_29999: 42,
    type4_num_100: 9,
  });
});

test('FetchGroupList 与 FetchGroupMemberListPage 补齐遗漏字段并捕获未知 tag', () => {
  const groupReq = decode(FetchGroupList.reqSchema, encode(FetchGroupList.reqSchema, FetchGroupList.serialize()));
  const cfg = groupReq.config as Record<string, Record<string, unknown>>;
  assert.equal(cfg.config1?.richDescription, true);
  assert.equal(cfg.config2?.field2, true);
  assert.equal(cfg.config2?.field4, true);
  assert.equal(cfg.config2?.field7, true);

  const wireGroupResp = message([
    {
      name: 'groups',
      tag: 2,
      repeated: true,
      type: message([
        { name: 'groupUin', tag: 3, type: 'uint32' },
        {
          name: 'info',
          tag: 4,
          type: message([
            { name: 'groupName', tag: 5, type: 'string' },
            { name: 'topTime', tag: 9, type: 'uint32' },
            { name: 'extraUnknown', tag: 31, type: 'uint32' },
          ]),
        },
        {
          name: 'customInfo',
          tag: 5,
          type: message([
            { name: 'role', tag: 2, type: 'uint32' },
            { name: 'remark', tag: 3, type: 'string' },
            { name: 'messagePolicy', tag: 7, type: 'uint32' },
          ]),
        },
      ]),
    },
  ]);
  const groupBytes = encode(wireGroupResp, {
    groups: [
      {
        groupUin: 12345,
        info: { groupName: '测试群', topTime: 1700000123, extraUnknown: 55 },
        customInfo: { role: 2, remark: '群备注', messagePolicy: 4 },
      },
    ],
  });
  const groups = FetchGroupList.deserialize(
    decode(FetchGroupList.respSchema, groupBytes, { captureUnknown: true }),
  );
  assert.equal(groups[0]?.topTime, 1700000123);
  assert.equal(groups[0]?.role, 2);
  assert.equal(groups[0]?.messagePolicy, 4);
  assert.deepEqual(groups[0]?.unmapped, { info_tag_31: { wire: 0, value: 55n } });

  const memberReq = decode(
    FetchGroupMemberListPage.reqSchema,
    encode(FetchGroupMemberListPage.reqSchema, FetchGroupMemberListPage.serialize({ groupId: 123 })),
  );
  const memberBody = memberReq.body as Record<string, unknown>;
  assert.equal(memberBody.userShowFlag, true);
  assert.equal(memberBody.mssVipType, true);
  assert.equal(memberBody.creditLevel, true);

  const memberRespBytes = encode(FetchGroupMemberListPage.respSchema, {
    groupUin: 123,
    memberChangeSeq: 901,
    memberCardChangeSeq: 902,
    members: [
      {
        uin: { uid: 'u_m1', uin: 5555 },
        memberName: '成员甲',
        memberShowFlag: 1,
        userShowFlag: 2,
        creditLevel: 5,
        memberFlag: 0,
      },
    ],
    token: '',
  });
  const memberPage = FetchGroupMemberListPage.deserialize(
    decode(FetchGroupMemberListPage.respSchema, memberRespBytes, { captureUnknown: true }),
  );
  assert.equal(memberPage.memberChangeSeq, 901);
  assert.equal(memberPage.memberCardChangeSeq, 902);
  assert.equal(memberPage.members[0]?.memberShowFlag, 1);
  assert.equal(memberPage.members[0]?.userShowFlag, 2);
  assert.equal(memberPage.members[0]?.creditLevel, 5);
});

test('getFriendClue / getProfileEnergy / fetchFullCloudProfile 无损保留新增及未知字段', async () => {
  const clueReply = encode(
    message([
      { name: 'type', tag: 2, type: 'uint32', force: true },
      { name: 'ret', tag: 3, type: 'uint32', force: true },
      { name: 'data', tag: 4, type: 'bytes' },
    ]),
    {
      type: 0,
      ret: 0,
      data: Buffer.from(
        JSON.stringify({
          ErrorCode: 0,
          uint64_friend_uin: 10002,
          uint64_add_frd_time: 1700000000,
          uint32_add_frd_type: 1,
          str_add_frd_source_wording: 'QQ 群',
          str_add_frd_message: '你好',
          unknown_extra_flag: 'hello',
        }),
      ),
    },
  );
  const clue = await getFriendClue(
    { sendPacket: async () => clueReply },
    1,
    '10002',
  );
  assert.deepEqual(clue.unmapped, { json_unknown_extra_flag: 'hello' });

  const energyReply = encode(
    message([
      {
        name: 'value',
        tag: 1,
        type: message([
          { name: 'score', tag: 1, type: 'int32' },
          { name: 'level', tag: 2, type: 'int32' },
          { name: 'xyId', tag: 4, type: 'int32' },
          { name: 'url', tag: 5, type: 'string' },
          { name: 'materialId', tag: 7, type: 'string' },
          { name: 'uin', tag: 8, type: 'int64' },
          { name: 'extInfo', tag: 9, type: 'bytes', repeated: true },
        ]),
      },
    ]),
    {
      value: {
        score: 88,
        level: 3,
        xyId: 12,
        url: 'https://example.invalid/energy',
        materialId: 'mat-1',
        uin: 10002n,
        extInfo: [Uint8Array.from([1, 2, 3])],
      },
    },
  );
  const energy = await getProfileEnergy(
    { sendPacket: async () => energyReply },
    1,
    '10002',
  );
  assert.equal(energy.xyId, 12);
  assert.equal(energy.url, 'https://example.invalid/energy');
  assert.equal(energy.materialId, 'mat-1');
  assert.deepEqual(energy.extInfo, [Uint8Array.from([1, 2, 3])]);

  const cloudReply = encode(
    message([
      {
        name: 'body',
        tag: 1,
        type: message([
          { name: 'uid', tag: 1, type: 'string' },
          {
            name: 'properties',
            tag: 2,
            type: message([
              {
                name: 'numbers',
                tag: 1,
                repeated: true,
                type: message([
                  { name: 'key', tag: 1, type: 'uint32' },
                  { name: 'value', tag: 2, type: 'uint32' },
                ]),
              },
              {
                name: 'bytes',
                tag: 2,
                repeated: true,
                type: message([
                  { name: 'key', tag: 1, type: 'uint32' },
                  { name: 'value', tag: 2, type: 'bytes' },
                ]),
              },
            ]),
          },
          { name: 'uin', tag: 3, type: 'uint32' },
        ]),
      },
    ]),
    {
      body: {
        uid: 'u_10002',
        uin: 10002,
        properties: {
          numbers: [
            { key: 105, value: 66 },
            { key: 50001, value: 9 },
          ],
          bytes: [
            { key: 20002, value: Buffer.from('云昵称') },
            { key: 50002, value: Uint8Array.from([9, 8]) },
          ],
        },
      },
    },
  );
  const full = await fetchFullCloudProfile(
    { sendOidbPacket: async () => cloudReply },
    1,
    '10002',
  );
  assert.equal(full.level, 66);
  assert.equal(full.nickname, '云昵称');
  assert.deepEqual(full.unmapped, {
    num_50001: 9,
    bytes_50002: Uint8Array.from([9, 8]),
  });
});
