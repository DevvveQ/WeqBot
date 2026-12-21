import assert from 'node:assert/strict';
import test from 'node:test';
import { FetchGroupMemberListPage, GetIllegalGroupMembers, decode, encode } from '../src';

test('FetchGroupMemberListPage 编解码补齐群荣誉、全局群等级积分、头衔策略与特别关注/屏蔽字段', () => {
  const reqBytes = encode(
    FetchGroupMemberListPage.reqSchema,
    FetchGroupMemberListPage.serialize({ groupId: 123456 }),
  );
  const decodedReq = decode(FetchGroupMemberListPage.reqSchema, reqBytes);
  const reqBody = decodedReq.body as Record<string, unknown>;
  assert.equal(reqBody.memberRealLevel, true);
  assert.equal(reqBody.globalGroupLevel, true);
  assert.equal(reqBody.globalGroupPoint, true);
  assert.equal(reqBody.memberTitleId, true);
  assert.equal(reqBody.specialTitleExpireTime, true);
  assert.equal(reqBody.autoRemark, true);
  assert.equal(reqBody.specialConcerned, true);
  assert.equal(reqBody.specialShield, true);

  const respBytes = encode(FetchGroupMemberListPage.respSchema, {
    groupUin: 123456,
    members: [
      {
        uin: { uid: 'u_member_1', uin: 10001 },
        memberName: '测试成员',
        memberCard: { memberCard: new TextEncoder().encode('群名片') },
        level: { infos: [3, 1], level: 66 },
        memberRealLevel: 65,
        globalGroupLevel: 8,
        globalGroupPoint: 3028,
        memberTitleId: 10315,
        specialTitle: '大佬',
        specialTitleExpireTime: 4294967295,
        autoRemark: '备注名',
        joinTimestamp: 1700000000,
        lastMsgTimestamp: 1700001000,
        shutUpTimestamp: 0,
        permission: 2,
        specialConcerned: 2,
        specialShield: 1,
      },
      {
        uin: { uid: 'u_bot_1', uin: 2854196310 },
        memberName: '官方机器人',
        memberTitleId: 310,
        globalGroupLevel: 9,
        permission: 0,
      },
    ],
    token: 'next-cursor',
  });

  const page = FetchGroupMemberListPage.deserialize(
    decode(FetchGroupMemberListPage.respSchema, respBytes),
  );
  assert.equal(page.token, 'next-cursor');
  assert.equal(page.members.length, 2);
  assert.deepEqual(page.members[0], {
    uin: 10001,
    uid: 'u_member_1',
    nickname: '测试成员',
    card: '群名片',
    permission: 2,
    level: 66,
    specialTitle: '大佬',
    joinTime: 1700000000,
    lastSentTime: 1700001000,
    shutUpTime: 0,
    honorIds: [3, 1],
    realLevel: 65,
    globalGroupLevel: 8,
    globalGroupPoint: 3028,
    titleId: 10315,
    specialTitleExpireTime: 4294967295,
    autoRemark: '备注名',
    specialConcerned: 2,
    specialShield: 1,
  });
  assert.equal(page.members[1]?.titleId, 310);
  assert.equal(page.members[1]?.honorIds, undefined);
});

test('GetIllegalGroupMembers (0x91c0_0) 编码群号并解码嵌套 rpt_members 与 msgBox', () => {
  const reqBytes = encode(
    GetIllegalGroupMembers.reqSchema,
    GetIllegalGroupMembers.serialize({ groupId: 123456789 }),
  );
  assert.equal(Buffer.from(reqBytes).toString('hex'), '08959aef3a');

  const respBytes = encode(GetIllegalGroupMembers.respSchema, {
    members: [{ uin: 100001n }, { uin: 100002n }, { uin: 100001n }, { uin: 0n }],
    subGroupTitle: '违规成员',
    msgBox: {
      title: '群成员异常提醒',
      content: '以下成员存在违规行为，建议及时处理。',
    },
  });
  const parsed = GetIllegalGroupMembers.deserialize(
    decode(GetIllegalGroupMembers.respSchema, respBytes),
  );
  assert.deepEqual(parsed, {
    subGroupTitle: '违规成员',
    msgBoxTitle: '群成员异常提醒',
    msgBoxContent: '以下成员存在违规行为，建议及时处理。',
    memberUins: [100001, 100002],
  });

  assert.deepEqual(
    GetIllegalGroupMembers.deserialize(decode(GetIllegalGroupMembers.respSchema, new Uint8Array())),
    {
      subGroupTitle: '',
      msgBoxTitle: '',
      msgBoxContent: '',
      memberUins: [],
    },
  );
});
