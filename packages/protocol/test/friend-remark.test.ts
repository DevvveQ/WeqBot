import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decode, encode } from '../src/protobuf';
import { ClearFriendRemark, SetFriendRemark } from '../src/oidb/set-friend-remark';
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
