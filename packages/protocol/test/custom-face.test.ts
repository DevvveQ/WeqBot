import assert from 'node:assert/strict';
import { test } from 'node:test';
import { encode, message } from '../src/protobuf';
import {
  FetchCustomFaceList,
  FetchCustomFaceListWithMeta,
  customFaceRemoteUrl,
  parseCustomFaceMeta,
} from '../src/oidb/custom-face';

const RESP_ITEM = message([
  { name: 'faceIds', tag: 1, type: 'string', repeated: true },
  { name: 'category', tag: 3, type: 'string' },
  { name: 'totalCount', tag: 4, type: 'uint32' },
]);
const RESP = message([
  { name: 'retCode', tag: 1, type: 'uint32' },
  { name: 'message', tag: 2, type: 'string' },
  { name: 'field3', tag: 3, type: 'uint32' },
  { name: 'item', tag: 4, type: RESP_ITEM },
]);

test('FetchCustomFaceListWithMeta 返回 faceIds、bid 与 totalCount，并保持原列表兼容', async () => {
  const id = '10001_0_0_0_303BED018D511F378AD26DCA0CC24BD0_0_0';
  const payload = Buffer.from(
    encode(RESP, {
      retCode: 0,
      item: { faceIds: [id], category: 'qq_expression', totalCount: 1 },
    }),
  );
  const nt = {
    sendPacket: async () => payload,
  };
  const meta = await FetchCustomFaceListWithMeta.invoke(nt, 1, { selfUin: '10001' });
  assert.deepEqual(meta, { faceIds: [id], bid: 'qq_expression', totalCount: 1 });
  const ids = await FetchCustomFaceList.invoke(nt, 1, { selfUin: '10001' });
  assert.deepEqual(ids, [id]);
});

test('parseCustomFaceMeta 与 customFaceRemoteUrl 按 QQNT 规则解析并拒绝非法输入', () => {
  const id = '10001_0_0_0_303BED018D511F378AD26DCA0CC24BD0_0_0';
  assert.deepEqual(parseCustomFaceMeta(id), {
    emojiId: id,
    uin: '10001',
    epId: '0',
    eId: '0',
    isMarketEmoji: false,
    md5: '303BED018D511F378AD26DCA0CC24BD0',
  });
  assert.equal(
    customFaceRemoteUrl(id, 'qq_expression'),
    `https://p.qpic.cn/qq_expression/10001/${id}/0`,
  );

  const marketId = '10001_247623_abc_1_303BED018D511F378AD26DCA0CC24BD0_0_0';
  assert.equal(parseCustomFaceMeta(marketId)?.isMarketEmoji, true);
  assert.equal(
    customFaceRemoteUrl(marketId, 'qq_expression'),
    `https://p.qpic.cn/qq_expression/10001/${marketId}/0`,
  );

  assert.equal(customFaceRemoteUrl(id, ''), null);
  assert.equal(customFaceRemoteUrl(id, '../evil'), null);
  assert.equal(customFaceRemoteUrl('bad_id', 'qq_expression'), null);
  assert.equal(customFaceRemoteUrl('0_0_0_0_303BED018D511F378AD26DCA0CC24BD0_0_0', 'qq_expression'), null);
  assert.equal(
    customFaceRemoteUrl('10001_0_0_0_303BED018D511F378AD26DCA0CC24BD0_0_0?x=1', 'qq_expression'),
    null,
  );
  assert.equal(
    customFaceRemoteUrl('10001_0_0_0_303BED018D511F378AD26DCA0CC24BD0_0_0#frag', 'qq_expression'),
    null,
  );
  assert.equal(
    customFaceRemoteUrl('10001_.._0_0_303BED018D511F378AD26DCA0CC24BD0_0_0', 'qq_expression'),
    null,
  );
  assert.equal(
    customFaceRemoteUrl('10001_%2f_0_0_303BED018D511F378AD26DCA0CC24BD0_0_0', 'qq_expression'),
    null,
  );
});
