/**
 * 批量在线状态列表（OIDB 0x116D_1）的请求 / 响应形状。
 *
 * 离线用例：请求对齐实测抓包固定开关，响应覆盖状态更新时间（tag 21）、
 * 同屏在线（tag 24）、最后在线时间（tag 25）以及自定义状态/电量详情。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decode, encode, message } from '../src/protobuf';
import { GetContactOnlineStatusList } from '../src/oidb/profile/status';

test('0x116d_1 请求按实测抓包固定开关编码，uid 不能为空', () => {
  const body = GetContactOnlineStatusList.serialize('u_self');
  assert.deepEqual(body, {
    uid: 'u_self',
    field5: 1,
    field7: 0,
    field8: 1,
    field9: 1,
    field10: 1,
    field11: 1,
    field100: 0,
    field101: 400,
  });
  const hex = Buffer.from(encode(GetContactOnlineStatusList.reqSchema, body)).toString('hex');
  assert.equal(hex, '0a06755f73656c66280138004001480150015801a00600a8069003');
  assert.throws(() => GetContactOnlineStatusList.serialize('   '), /uid/);
});

test('0x116d_1 解析列表条目里的状态更新时间 / 同屏在线 / 最后在线时间', () => {
  const custom = encode(
    message([
      { name: 'faceId', tag: 1, type: 'uint32' },
      { name: 'text', tag: 2, type: 'string' },
      { name: 'faceType', tag: 3, type: 'uint32' },
    ]),
    { faceId: 1, text: '在听歌', faceType: 2 },
  );
  const weather = encode(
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
      condition: '晴',
      conditionCode: '100',
      regionCode: 11,
      observedAt: 200,
      city: '北京',
      district: '海淀',
      temperature: '20',
      tip: '适合出门',
    },
  );
  const bytes = encode(GetContactOnlineStatusList.respSchema, {
    uid: 'u_self',
    field2: 30,
    field3: 1,
    entries: [
      {
        uid: 'u_peer',
        status: 11,
        statusText: '手机在线',
        extStatus: 2000,
        details: custom,
        statusUpdate: { timestamp: 100 },
        sameScreenOnline: 1,
        lastOnlineAt: 200,
      },
      { uid: 'u_bare', status: 20, field22: 1 },
      {
        uid: 'u_batt',
        status: 10,
        statusText: '手机在线',
        extStatus: 1000,
        batteryStatus: 0x80 | 40,
        statusUpdate: { timestamp: 50 },
      },
      {
        uid: 'u_weather',
        status: 10,
        statusText: '手机在线',
        extStatus: 1030,
        details: weather,
      },
    ],
    field100: 1,
    field101: 400,
  });
  const decoded = GetContactOnlineStatusList.deserialize(
    decode(GetContactOnlineStatusList.respSchema, bytes),
  );
  assert.deepEqual(decoded, [
    {
      uid: 'u_peer',
      status: 10,
      statusText: '手机在线',
      extStatus: 2000,
      statusUpdatedAt: 100,
      lastOnlineAt: 200,
      sameScreenOnline: true,
      customStatus: { faceId: 1, text: '在听歌', faceType: 2 },
    },
    { uid: 'u_bare', status: 20, sameScreenOnline: false },
    {
      uid: 'u_batt',
      status: 10,
      statusText: '手机在线',
      extStatus: 1000,
      statusUpdatedAt: 50,
      sameScreenOnline: false,
      battery: { percent: 40, charging: true },
    },
    {
      uid: 'u_weather',
      status: 10,
      statusText: '手机在线',
      extStatus: 1030,
      sameScreenOnline: false,
      weather: {
        condition: '晴',
        conditionCode: '100',
        regionCode: 11,
        observedAt: 200,
        city: '北京',
        district: '海淀',
        temperature: 20,
        tip: '适合出门',
      },
    },
  ]);
});

test('0x116d_1 缺少 entries / 空条目时返回空列表或跳过', () => {
  assert.deepEqual(GetContactOnlineStatusList.deserialize({}), []);
  assert.deepEqual(
    GetContactOnlineStatusList.deserialize({ entries: [{}, { uid: 'u_only', status: 20 }] }),
    [{ uid: 'u_only', status: 20, sameScreenOnline: false }],
  );
});
