import assert from 'node:assert/strict';
import test from 'node:test';
import {
  RecallPoke,
  encode,
  decode,
  isPokeRecallExpiredError,
  POKE_RECALL_EXPIRED_CODE,
} from '../src/index';

test('RecallPoke encodes group payload with exact 0xf51_1 tags and 64-bit ids', () => {
  const serialized = RecallPoke.serialize({
    isGroup: true,
    peerUin: 100000001,
    msgSeq: 84,
    msgTime: 1798000001,
    msgUid: 5000000000000000001n,
    msgId: 7000000000000000001n,
    tipsSeqId: 1798000001000001n,
  });

  const wire = encode(RecallPoke.reqSchema, serialized);
  const decoded = decode(RecallPoke.reqSchema, wire);

  assert.equal(decoded.c2cMsgInfo, undefined);
  assert.deepEqual(decoded.groupMsgInfo, {
    groupCode: 100000001n,
    msgType: 5n,
    msgSeq: 84n,
    msgTime: 1798000001n,
    msgUid: 5000000000000000001n,
    msgId: 7000000000000000001n,
  });
  assert.deepEqual(decoded.commGrayTipsInfo, {
    busiId: 1061n,
    tipsSeqId: 1798000001000001n,
  });
});

test('RecallPoke encodes c2c payload without groupMsgInfo and accepts decimal strings', () => {
  const serialized = RecallPoke.serialize({
    isGroup: false,
    peerUin: '200000002',
    msgSeq: '4',
    msgTime: 1798000002,
    msgUid: '7000000000000000002',
    busiId: 1061,
    tipsSeqId: '1798000002000002',
  });

  const wire = encode(RecallPoke.reqSchema, serialized);
  const decoded = decode(RecallPoke.reqSchema, wire);

  assert.equal(decoded.groupMsgInfo, undefined);
  assert.deepEqual(decoded.c2cMsgInfo, {
    aioUin: 200000002n,
    msgType: 5n,
    msgSeq: 4n,
    msgTime: 1798000002n,
    msgUid: 7000000000000000002n,
  });
  assert.deepEqual(decoded.commGrayTipsInfo, {
    busiId: 1061n,
    tipsSeqId: 1798000002000002n,
  });
});

test('RecallPoke group msgId falls back to msgUid when omitted or zero', () => {
  const serialized = RecallPoke.serialize({
    isGroup: true,
    peerUin: 100000001,
    msgSeq: 12,
    msgTime: 1798652714,
    msgUid: '5914037726663611949',
    tipsSeqId: 12345,
  });
  const decoded = decode(RecallPoke.reqSchema, encode(RecallPoke.reqSchema, serialized));
  assert.equal((decoded.groupMsgInfo as { msgId: bigint }).msgId, 5914037726663611949n);
});

test('RecallPoke validates invalid ids and detects 1008 expired errors', () => {
  assert.throws(() =>
    RecallPoke.serialize({
      isGroup: true,
      peerUin: 0,
      msgSeq: 1,
      msgTime: 1798652714,
      tipsSeqId: 1,
    }),
  );
  assert.throws(() =>
    RecallPoke.serialize({
      isGroup: false,
      peerUin: 12345,
      msgSeq: 1,
      msgTime: 1798652714,
      tipsSeqId: 0,
    }),
  );

  assert.equal(POKE_RECALL_EXPIRED_CODE, 1008);
  assert.equal(
    isPokeRecallExpiredError(new Error('OIDB error 1008: Process_WtiheDrawNudge failed')),
    true,
  );
  assert.equal(isPokeRecallExpiredError(new Error('Reply status error: 1008')), true);
  assert.equal(isPokeRecallExpiredError(new Error('network timeout')), false);
});
