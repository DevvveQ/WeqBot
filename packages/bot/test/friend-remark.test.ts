import assert from 'node:assert/strict';
import test from 'node:test';
import { ClearFriendRemark, encode, SetFriendRemark } from '@weqbot/protocol';
import { createProtocolBackend } from '../src/onebot-backend';

test('setFriendRemark 空串走 ClearFriendRemark，非空走 SetFriendRemark', async () => {
  const sent: number[] = [];
  const backend = createProtocolBackend({
    protocol: {
      native: {
        sendOidbPacket: async (_sid: number, command: number) => {
          sent.push(command);
          if (command === SetFriendRemark.command) {
            return Buffer.from(
              encode(SetFriendRemark.respSchema, {
                result: { target: { uid: 'u_friend' }, remark: '同学' },
              }),
            );
          }
          return Buffer.alloc(0);
        },
      },
      sessionId: 1,
    } as never,
    selfUin: '10001',
    resolveUidUin: {
      uidByUin: (uin) => (uin === '10002' ? 'u_friend' : undefined),
      uinByUid: (uid) => (uid === 'u_friend' ? '10002' : undefined),
    },
  });

  await backend.friendExtra!.setFriendRemark(10002, '同学');
  await backend.friendExtra!.setFriendRemark(10002, '');
  assert.deepEqual(sent, [SetFriendRemark.command, ClearFriendRemark.command]);
});
