import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GetQqShowUrl } from '../src/oidb/profile/get-qq-show-url';
import { decode } from '../src/protobuf';

test('QQ 秀同时请求形象 URL、总展示状态与聊天展示状态', () => {
  assert.deepEqual(GetQqShowUrl.serialize({ uin: 10001 }).keys, [
    { key: 47233 },
    { key: 47237 },
    { key: 47257 },
  ]);
});

test('展示状态独立于形象 URL，并区分 0 与缺失，同时解析 47257 聊天开关', () => {
  const url = 'https://images.qqshow.gtimg.com/images/10001/101.png';
  const image = Buffer.concat([
    Buffer.from([0x08, 0x81, 0xf1, 0x02, 0x12, url.length]),
    Buffer.from(url),
  ]);

  for (const displayStatus of [0, 1, 2, null]) {
    for (const chatDisplayStatus of [0, 1, 2, null]) {
      const display =
        displayStatus === null
          ? Buffer.alloc(0)
          : Buffer.from([0x0a, 6, 0x08, 0x85, 0xf1, 0x02, 0x10, displayStatus]);
      const chatDisplay =
        chatDisplayStatus === null
          ? Buffer.alloc(0)
          : Buffer.from([0x0a, 6, 0x08, 0x99, 0xf1, 0x02, 0x10, chatDisplayStatus]);
      const properties = Buffer.concat([
        display,
        chatDisplay,
        Buffer.from([0x12, image.length]),
        image,
      ]);
      const profile = Buffer.concat([
        Buffer.from([0x08, 0x91, 0x4e, 0x12, properties.length]),
        properties,
      ]);
      const response = Buffer.concat([Buffer.from([0x0a, profile.length]), profile]);
      const decoded = decode(GetQqShowUrl.respSchema, response, { strict: true });
      assert.deepEqual(GetQqShowUrl.deserialize(decoded), {
        uin: 10001,
        url,
        hasShow: true,
        displayStatus,
        chatDisplayStatus,
      });
    }
  }
});
