import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AddRedPackSkin } from '../src/oidb/misc';
import { decode, encode } from '../src/protobuf';

const SUCCESS = Buffer.from('0800120773756363657373', 'hex');
const EXPIRED = Buffer.from('08f107121b6f76657220656e642074696d652c206e6f7420616c6c6f77656420', 'hex');
const PAID = Buffer.from('08fd07121b7061696420736b696e206d75737420626520707572636861736564', 'hex');

test('AddRedPackSkin 请求正文与真机抓包一致，成功回包返回 ok', async () => {
  const result = await AddRedPackSkin.invoke(
    {
      async sendPacket(sessionId, cmd, body, needSign) {
        assert.equal(sessionId, 1);
        assert.equal(cmd, AddRedPackSkin.cmd);
        assert.equal(needSign, false);
        assert.equal(Buffer.from(body).toString('hex'), '08821510f3a5bed9061a00');
        return SUCCESS;
      },
    },
    1,
    { skinId: 2690, timestamp: 1798279923 },
  );
  assert.deepEqual(result, { ok: true, code: 0, message: 'success' });
});

test('AddRedPackSkin 缺省时间戳取当前秒并显式编码空 extra', () => {
  const before = Math.floor(Date.now() / 1000);
  const wire = encode(AddRedPackSkin.reqSchema, AddRedPackSkin.serialize({ skinId: 2695 }));
  const after = Math.floor(Date.now() / 1000);
  const hex = Buffer.from(wire).toString('hex');
  assert.ok(hex.startsWith('08871510'));
  assert.ok(hex.endsWith('1a00'));

  const decoded = decode(AddRedPackSkin.reqSchema, wire);
  assert.equal(decoded.skinId, 2695);
  assert.ok(Number(decoded.timestamp) >= before && Number(decoded.timestamp) <= after);
  assert.equal(decoded.extra, '');
});

test('AddRedPackSkin 业务失败不抛异常并保留服务端原因', async () => {
  const expired = AddRedPackSkin.deserialize(decode(AddRedPackSkin.respSchema, EXPIRED));
  assert.deepEqual(expired, {
    ok: false,
    code: 1009,
    message: 'over end time, not allowed ',
  });

  const paid = await AddRedPackSkin.invoke(
    { sendPacket: async () => PAID },
    1,
    { skinId: 2696, timestamp: 1798657366 },
  );
  assert.deepEqual(paid, {
    ok: false,
    code: 1021,
    message: 'paid skin must be purchased',
  });
});

test('AddRedPackSkin 校验 uint32 参数', () => {
  for (const skinId of [0, -1, 1.5, 0x100000000, Number.NaN]) {
    assert.throws(() => AddRedPackSkin.serialize({ skinId }));
  }
  for (const timestamp of [-1, 1.5, 0x100000000, Number.NaN]) {
    assert.throws(() => AddRedPackSkin.serialize({ skinId: 2695, timestamp }));
  }
});
