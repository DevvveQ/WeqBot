/**
 * 陌生人资料（OIDB 0xFE1_2）的请求 / 响应形状。
 *
 * 离线用例：用 `encode` 造一份真实形状的响应，再走生产用的 `deserializeProfile`。
 * 验的是「属性 key → 字段」的映射和几个边界（uin 回显缺失、账号不匹配）。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decode, encode, message } from '../src/protobuf';
import {
  GetContactOnlineStatus,
  SetDiyOnlineStatus,
  SetOnlineStatus,
} from '../src/oidb/profile/status';
import {
  deserializeProfile,
  FetchUserProfile,
  PROFILE_KEY,
  readProperties,
} from '../src/oidb/profile/get-user-qq-level';

function response(options: {
  uin?: number;
  uid?: string;
  numbers?: Array<[number, number]>;
  bytes?: Array<[number, Uint8Array]>;
}): Record<string, unknown> {
  return {
    body: {
      ...(options.uid !== undefined ? { uid: options.uid } : {}),
      ...(options.uin !== undefined ? { uin: options.uin } : {}),
      properties: {
        numberProperties: (options.numbers ?? []).map(([key, value]) => ({
          number1: key,
          number2: value,
        })),
        bytesProperties: (options.bytes ?? []).map(([code, value]) => ({ code, value })),
      },
    },
  };
}

/** 走一遍真实的编码 → 解码，确保 schema 与字段名真的对得上。 */
function roundTrip(body: Record<string, unknown>): Record<string, unknown> {
  return decode(FetchUserProfile.respSchema, encode(FetchUserProfile.respSchema, body)) as Record<
    string,
    unknown
  >;
}

function text(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

test('请求只带需要的 key，uin 必须是正整数', () => {
  const request = FetchUserProfile.serialize({ uin: 10002 });
  assert.equal(request.uin, 10002);
  const keys = (request.keys as Array<{ key: number }>).map((entry) => entry.key);
  assert.ok(keys.includes(PROFILE_KEY.nickname), '昵称是必需项');
  assert.ok(keys.includes(PROFILE_KEY.gender));
  assert.ok(keys.includes(PROFILE_KEY.age));
  // 同一条命令也查 QQ 等级，但 `get_stranger_info` 不需要头像这种大字段。
  assert.ok(!keys.includes(PROFILE_KEY.avatar), '不该顺手拉头像 proto');
  assert.equal(new Set(keys).size, keys.length, 'key 不能重复');

  assert.throws(() => FetchUserProfile.serialize({ uin: 0 }), /uin/);
});

test('昵称 / 性别 / 年龄 / 签名按 key 解出来', () => {
  const info = deserializeProfile(
    roundTrip(
      response({
        uin: 10002,
        uid: 'u_target',
        numbers: [
          [PROFILE_KEY.gender, 1],
          [PROFILE_KEY.age, 25],
          [PROFILE_KEY.level, 64],
        ],
        bytes: [
          [PROFILE_KEY.nickname, text('小明')],
          [PROFILE_KEY.sign, text('在写 bot')],
        ],
      }),
    ),
    10002,
  );

  assert.deepEqual(info, {
    uin: 10002,
    uid: 'u_target',
    nickname: '小明',
    remark: '',
    qid: '',
    sign: '在写 bot',
    sex: 'male',
    age: 25,
    level: 64,
  });
});

test('性别 2 → female，其它值 → unknown', () => {
  assert.equal(
    deserializeProfile(roundTrip(response({ uin: 1, numbers: [[PROFILE_KEY.gender, 2]] })), 1).sex,
    'female',
  );
  assert.equal(
    deserializeProfile(roundTrip(response({ uin: 1, numbers: [[PROFILE_KEY.gender, 255]] })), 1)
      .sex,
    'unknown',
  );
});

test('服务端省略 uin 回显时用请求的 uin 兜底', () => {
  const info = deserializeProfile(roundTrip(response({ uid: 'u_x' })), 123456);
  assert.equal(info.uin, 123456);
});

test('回显的 uin 与请求不一致时直接报错，不返回错人的资料', () => {
  assert.throws(() => deserializeProfile(roundTrip(response({ uin: 999 })), 123456), /不匹配/);
});

test('响应没有 body 时报错', () => {
  assert.throws(() => deserializeProfile({}, 1), /body/);
});

test('readProperties 兼容 repeated 字段缺失与空表', () => {
  assert.equal(readProperties({ body: {} }).numbers.size, 0);
  assert.equal(readProperties({ body: { properties: {} } }).bytes.size, 0);
});

test('好友只设置文字时允许线上回包省略表情字段', () => {
  const schema = GetContactOnlineStatus.respSchema;
  const bytes = encode(schema, {
    uid: 'u_peer',
    status: 11,
    extStatus: 2000,
    details: encode(
      message([
        { name: 'faceId', tag: 1, type: 'uint32' },
        { name: 'text', tag: 2, type: 'string' },
        { name: 'faceType', tag: 3, type: 'uint32' },
      ]),
      { text: '在看书' },
    ),
  });
  assert.deepEqual(GetContactOnlineStatus.deserialize(decode(schema, bytes)), {
    uid: 'u_peer',
    status: 10,
    extStatus: 2000,
    customStatus: { faceId: 0, faceType: 0, text: '在看书' },
  });
});

test('解析 0x116c_1 的今日天气详情与我的电量字段', () => {
  const schema = GetContactOnlineStatus.respSchema;
  const details = encode(
    message([
      { name: 'condition', tag: 1, type: 'string' },
      { name: 'conditionCode', tag: 2, type: 'string' },
      { name: 'regionCode', tag: 3, type: 'uint32' },
      { name: 'observedAt', tag: 4, type: 'uint32' },
      { name: 'city', tag: 5, type: 'string' },
      { name: 'district', tag: 6, type: 'string' },
      { name: 'temperature', tag: 7, type: 'string' },
      { name: 'tip', tag: 9, type: 'string' },
    ]),
    {
      condition: '霾',
      conditionCode: '208',
      regionCode: 510781,
      observedAt: 1797954228,
      city: '绵阳',
      district: '江油',
      temperature: '2',
      tip: '明天天空晴朗光线足，天凉秋裤要加身。',
    },
  );
  const weather = encode(schema, {
    uid: 'u_peer',
    status: 11,
    extStatus: 1030,
    details,
    effectiveStatus: 11,
  });
  assert.deepEqual(GetContactOnlineStatus.deserialize(decode(schema, weather)), {
    uid: 'u_peer',
    status: 10,
    extStatus: 1030,
    weather: {
      condition: '霾',
      conditionCode: '208',
      regionCode: 510781,
      observedAt: 1797954228,
      city: '绵阳',
      district: '江油',
      temperature: 2,
      tip: '明天天空晴朗光线足，天凉秋裤要加身。',
    },
  });
  const battery = encode(schema, {
    uid: 'u_peer',
    status: 11,
    extStatus: 1000,
    batteryStatus: 0x80 | 40,
    effectiveStatus: 11,
  });
  assert.deepEqual(GetContactOnlineStatus.deserialize(decode(schema, battery)), {
    uid: 'u_peer',
    status: 10,
    extStatus: 1000,
    battery: { percent: 40, charging: true },
  });
});

test('SetOnlineStatus / SetDiyOnlineStatus 拒绝空回包与无业务字段响应，放行正常回执', async () => {
  const sendWith = (replyHex: string) => ({
    sendPacket: async () => Buffer.from(replyHex, 'hex'),
  });

  await assert.rejects(
    SetOnlineStatus.invoke(sendWith(''), 1, { status: 10, extStatus: 2003 }),
    /空回执/,
  );
  await assert.rejects(
    SetDiyOnlineStatus.invoke(sendWith(''), 1, { faceId: 1, text: '测试', faceType: 1 }),
    /空回执/,
  );
  await assert.rejects(
    SetOnlineStatus.invoke(sendWith('1801'), 1, { status: 10, extStatus: 2003 }),
    /空回执/,
  );
  await assert.rejects(SetOnlineStatus.invoke(sendWith('08'), 1, { status: 10, extStatus: 2003 }));
  await assert.rejects(
    SetOnlineStatus.invoke(
      sendWith(
        Buffer.from(
          encode(SetOnlineStatus.respSchema, { errCode: 1001, errMsg: 'denied' }),
        ).toString('hex'),
      ),
      1,
      { status: 10, extStatus: 2003 },
    ),
    /code=1001 denied/,
  );

  await SetOnlineStatus.invoke(sendWith('0800'), 1, { status: 10, extStatus: 2003 });
  await SetOnlineStatus.invoke(sendWith('08001801'), 1, { status: 10, extStatus: 2003 });
  await SetDiyOnlineStatus.invoke(sendWith('0800'), 1, { faceId: 1, text: '测试', faceType: 1 });
  await SetOnlineStatus.invoke(
    sendWith(
      Buffer.from(encode(SetOnlineStatus.respSchema, { errMsg: 'set status success' })).toString(
        'hex',
      ),
    ),
    1,
    { status: 10, extStatus: 2003 },
  );
});
