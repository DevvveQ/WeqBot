import assert from 'node:assert/strict';
import test from 'node:test';
import { decodeMessage, decodeMessageBody, type RawMessageBody } from '../src/msg/decode';
import { FORWARD_HEAD, PUSH_MSG_BODY } from '../src/msg/schemas';
import {
  buildForwardCardMeta,
  buildForwardNodeBody,
  type ForwardEncodeContext,
} from '../src/msg/send-forward';
import { decode, encode } from '../src/protobuf';

function mockCtx(scene: 'group' | 'c2c'): ForwardEncodeContext {
  return {
    nt: {
      sendPacket: async () => {
        throw new Error('unexpected packet');
      },
      sendOidbPacket: async () => {
        throw new Error('unexpected oidb');
      },
    },
    pid: 1,
    selfUin: 10001,
    selfUid: 'u_self',
    scene,
    ...(scene === 'group' ? { groupId: 123456 } : { userUid: 'u_peer' }),
  };
}

test('CONTENT_HEAD.forward (tag 15) 按实测 tag 1..6 编解码并透出到 sender.avatar', () => {
  const rawBytes = encode(PUSH_MSG_BODY, {
    responseHead: {
      fromUin: 1094950020,
      fromUid: 'u_B-xbHgFtPzMTjvfvZNVuqw',
      grp: {
        groupUin: 284840486,
        memberCard: new TextEncoder().encode('匿名群友'),
        memberCardType: 2,
      },
    },
    contentHead: {
      msgType: 82,
      msgId: 105504694,
      sequence: 24339,
      timestamp: 1798609265,
      forward: {
        field1: 0,
        field2: 0,
        avatarType: 1,
        encryptedUin: 'd8YFZ/VN7czJRvPy8ScFULRfshRdHJQN6molcQCW3xo=',
        avatarUrl: 'http://qh.qlogo.cn/g?b=oidb&ek=sampletoken&s=0',
        field6: '',
      },
    },
    body: { richText: { elems: [{ text: { str: 'hello' } }] } },
  });

  const rawBody = decode(PUSH_MSG_BODY, rawBytes) as RawMessageBody;
  assert.equal(rawBody.contentHead?.forward?.avatarType, 1);
  assert.equal(
    rawBody.contentHead?.forward?.encryptedUin,
    'd8YFZ/VN7czJRvPy8ScFULRfshRdHJQN6molcQCW3xo=',
  );
  assert.equal(
    rawBody.contentHead?.forward?.avatarUrl,
    'http://qh.qlogo.cn/g?b=oidb&ek=sampletoken&s=0',
  );

  const decodedDirect = decodeMessageBody(rawBody);
  const decodedFromBytes = decodeMessage(rawBytes);
  for (const decoded of [decodedDirect, decodedFromBytes]) {
    assert.equal(decoded.sender.uin, 1094950020);
    assert.equal(decoded.sender.uid, 'u_B-xbHgFtPzMTjvfvZNVuqw');
    assert.equal(decoded.sender.name, '匿名群友');
    assert.equal(decoded.sender.card, '匿名群友');
    assert.deepEqual(decoded.sender.avatar, {
      avatarType: 1,
      encryptedUin: 'd8YFZ/VN7czJRvPy8ScFULRfshRdHJQN6molcQCW3xo=',
      avatarUrl: 'http://qh.qlogo.cn/g?b=oidb&ek=sampletoken&s=0',
    });
  }

  // 空 forward（本地新发未水合全 0 / 空串）不污染 sender.avatar
  const emptyForwardBytes = encode(FORWARD_HEAD, {
    field1: 0,
    field2: 0,
    avatarType: 0,
    encryptedUin: '',
    avatarUrl: '',
  });
  const emptyDecoded = decodeMessageBody({
    responseHead: { fromUin: 12345, fromUid: 'u_a' },
    contentHead: {
      msgType: 82,
      forward: decode(FORWARD_HEAD, emptyForwardBytes) as NonNullable<
        RawMessageBody['contentHead']
      >['forward'],
    },
    body: { richText: { elems: [{ text: { str: 'hi' } }] } },
  });
  assert.equal(emptyDecoded.sender.avatar, undefined);
});

test('buildForwardNodeBody：群聊省略 userUin 时走匿名策略（省略 fromUin/fromUid、写 memberCard）且空昵称不回退 QQ 号', async () => {
  const aliasNode = await buildForwardNodeBody(
    { nickname: '参与者 A', elements: [{ kind: 'text', textContent: '正文' }] },
    mockCtx('group'),
  );
  const aliasBytes = encode(PUSH_MSG_BODY, aliasNode);
  const aliasRaw = decode(PUSH_MSG_BODY, aliasBytes) as RawMessageBody;
  assert.equal(aliasRaw.responseHead?.fromUin, undefined);
  assert.equal(aliasRaw.responseHead?.fromUid, undefined);
  assert.equal(aliasRaw.responseHead?.grp?.memberName, undefined);
  assert.equal(aliasRaw.responseHead?.grp?.memberCardType, 2);
  assert.equal(new TextDecoder().decode(aliasRaw.responseHead?.grp?.memberCard), '参与者 A');

  const decodedAlias = decodeMessage(aliasBytes);
  assert.equal(decodedAlias.sender.uin, 0);
  assert.equal(decodedAlias.sender.uid, '');
  assert.equal(decodedAlias.sender.name, '参与者 A');

  const bareAnonNode = await buildForwardNodeBody(
    { userUin: 0, nickname: '   ', elements: [{ kind: 'text', textContent: '彻底匿名' }] },
    mockCtx('group'),
  );
  const bareRaw = decode(PUSH_MSG_BODY, encode(PUSH_MSG_BODY, bareAnonNode)) as RawMessageBody;
  assert.equal(bareRaw.responseHead?.fromUin, undefined);
  assert.equal(bareRaw.responseHead?.fromUid, undefined);
  assert.equal(bareRaw.responseHead?.grp?.memberName, undefined);
  assert.equal(bareRaw.responseHead?.grp?.memberCard, undefined);
  assert.equal(bareRaw.responseHead?.grp?.memberCardType, undefined);

  // 指定了真实 userUin 但昵称留空时，绝不静默回退成 String(fromUin)
  const namedUinEmptyNick = await buildForwardNodeBody(
    { userUin: 20002, nickname: '', elements: [{ kind: 'text', textContent: '仅留号' }] },
    mockCtx('group'),
  );
  const namedRaw = decode(
    PUSH_MSG_BODY,
    encode(PUSH_MSG_BODY, namedUinEmptyNick),
  ) as RawMessageBody;
  assert.equal(namedRaw.responseHead?.fromUin, 20002);
  assert.equal(namedRaw.responseHead?.grp?.memberName, undefined);
  assert.equal(namedRaw.responseHead?.grp?.memberCard, undefined);
});

test('buildForwardNodeBody：私聊省略 userUin 时省略 fromUin/fromUid，保留 friendName 且空昵称不漏号', async () => {
  const c2cAlias = await buildForwardNodeBody(
    { nickname: '参与者 B', elements: [{ kind: 'text', textContent: '私聊测试' }] },
    mockCtx('c2c'),
  );
  const c2cRaw = decode(PUSH_MSG_BODY, encode(PUSH_MSG_BODY, c2cAlias)) as RawMessageBody;
  assert.equal(c2cRaw.responseHead?.fromUin, undefined);
  assert.equal(c2cRaw.responseHead?.fromUid, undefined);
  assert.equal(c2cRaw.responseHead?.toUid, 'u_self');
  assert.equal(c2cRaw.responseHead?.forward?.friendName, '参与者 B');

  const c2cBare = await buildForwardNodeBody(
    { userUin: 20002, nickname: '', elements: [{ kind: 'text', textContent: '空昵称' }] },
    mockCtx('c2c'),
  );
  const c2cBareRaw = decode(PUSH_MSG_BODY, encode(PUSH_MSG_BODY, c2cBare)) as RawMessageBody;
  assert.equal(c2cBareRaw.responseHead?.fromUin, 20002);
  assert.equal(c2cBareRaw.responseHead?.forward, undefined);

  for (const invalidUin of [-1, Number.NaN, 1.5, 0x1_0000_0000]) {
    await assert.rejects(
      buildForwardNodeBody(
        { userUin: invalidUin, nickname: 'bad', elements: [{ kind: 'text', textContent: 'x' }] },
        mockCtx('group'),
      ),
      /userUin 非法/,
    );
  }
});

test('buildForwardCardMeta：空昵称节点不把 QQ 号泄露进标题或预览行', () => {
  const meta = buildForwardCardMeta(
    [
      { userUin: 123456789, nickname: '', elements: [{ kind: 'text', textContent: '第一条' }] },
      { nickname: '', elements: [{ kind: 'text', textContent: '第二条' }] },
    ],
    true,
  );
  assert.equal(meta.forwardSource, '群聊的聊天记录');
  assert.deepEqual(meta.forwardNews, [{ text: 'QQ用户: 第一条' }, { text: 'QQ用户: 第二条' }]);
});
