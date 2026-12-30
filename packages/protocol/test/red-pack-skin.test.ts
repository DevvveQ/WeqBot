import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GetRedPackSkin, GetRecommendedRedPackSkins, GetUserRedPackSkins } from '../src/oidb/misc';
import { decode, encode } from '../src/protobuf';

// 脱敏双条目响应，f4 重复出现，分别保留状态 0 与 9。
const response = Buffer.from('0a01742209080110001a036f6e652209080210091a0374776f28c0d102', 'hex');

test('推荐封面请求省略 skin_id，保留 flag=0，走无签名 SSO', async () => {
  const result = await GetRecommendedRedPackSkins.invoke(
    {
      async sendPacket(sessionId, cmd, body, needSign) {
        assert.equal(sessionId, 1);
        assert.equal(cmd, GetRedPackSkin.cmd);
        assert.equal(needSign, false);
        assert.equal(
          Buffer.from(body).toString('hex'),
          '0a2430303030303030302d303030302d303030302d303030302d3030303030303030303030303000',
        );
        return response;
      },
    },
    1,
  );
  assert.equal(result.traceId, 't');
  assert.equal(result.ttl, 43200);
  assert.deepEqual(
    result.skins.map(({ id, name, state }) => ({ id, name, state })),
    [
      { id: 1, name: 'one', state: 0 },
      { id: 2, name: 'two', state: 9 },
    ],
  );
  assert.equal(result.skins[0]!.preview, '');
  assert.deepEqual(result.skins[0]!.background, { flag: 0, url: '', extra: '' });
});

test('推荐列表缺省为空，单皮肤查询仍编码 skin_id', () => {
  assert.deepEqual(
    GetRecommendedRedPackSkins.deserialize(
      decode(GetRecommendedRedPackSkins.respSchema, new Uint8Array()),
    ),
    { traceId: '', skins: [], ttl: 0 },
  );
  const params = GetRedPackSkin.serialize({ skinId: 2686 });
  assert.equal(
    decode(GetRedPackSkin.reqSchema, encode(GetRedPackSkin.reqSchema, params)).skinId,
    2686,
  );
});

test('我的红包封面命令字独立于单个皮肤详情，请求固定 0803', async () => {
  assert.equal(GetRedPackSkin.cmd, 'trpc.qpay.red_pack_skin.Skin.SsoGetSkinInfo');
  assert.equal(GetRecommendedRedPackSkins.cmd, 'trpc.qpay.red_pack_skin.Skin.SsoGetSkinInfo');
  assert.equal(GetUserRedPackSkins.cmd, 'trpc.qpay.red_pack_skin.Skin.SsoGetUserSkin');
  assert.notEqual(GetUserRedPackSkins.cmd, GetRedPackSkin.cmd);
});

test('我的红包封面请求固定 0803，并保留有效期与主题字段', async () => {
  const reply = encode(GetUserRedPackSkins.respSchema, {
    skins: [
      {
        id: 2693,
        state: 1,
        name: '幸福此时',
        cover: { label: '腾讯设计开放平台', url: 'cover.png' },
        jump: { label: '领取同款封面', url: 'jump.html' },
        image: 'image.png',
        preview: 'preview.png',
        popup: 'popup.png',
        background: { flag: 0, url: 'background.png' },
        validity: '有效期至 2027-03-31',
        expiresAt: 1806433367,
        active: 1,
        extra: 'extra.png',
      },
      {
        id: 1077,
        state: 0,
        name: '红包潮人',
        preview: 'preview.png',
        theme: { color: '#E62555', url: 'promo.html', name: 'QQ红包潮人' },
        validity: '有效期至 2099-12-31',
        expiresAt: 4102415999,
        active: 1,
      },
    ],
    code: 0,
    currentSkinId: 1411,
    extra: '',
  });
  const result = await GetUserRedPackSkins.invoke(
    {
      async sendPacket(sessionId, cmd, body, needSign) {
        assert.equal(sessionId, 1);
        assert.equal(cmd, GetUserRedPackSkins.cmd);
        assert.equal(needSign, false);
        assert.equal(Buffer.from(body).toString('hex'), '0803');
        return reply;
      },
    },
    1,
  );
  assert.equal(result.code, 0);
  assert.equal(result.currentSkinId, 1411);
  assert.equal(result.extra, '');
  assert.equal(result.skins.length, 2);
  assert.deepEqual(result.skins[0], {
    id: 2693,
    state: 1,
    name: '幸福此时',
    cover: { label: '腾讯设计开放平台', url: 'cover.png' },
    jump: { label: '领取同款封面', url: 'jump.html', extra: '' },
    image: 'image.png',
    preview: 'preview.png',
    popup: 'popup.png',
    background: { flag: 0, url: 'background.png', extra: '' },
    label: '',
    extra: 'extra.png',
    theme: null,
    validity: '有效期至 2027-03-31',
    expiresAt: 1806433367,
    active: 1,
  });
  assert.deepEqual(result.skins[1]!.theme, {
    color: '#E62555',
    url: 'promo.html',
    name: 'QQ红包潮人',
  });
});

test('我的红包封面空回包与参数校验', () => {
  assert.deepEqual(
    GetUserRedPackSkins.deserialize(decode(GetUserRedPackSkins.respSchema, new Uint8Array())),
    { code: 0, currentSkinId: 0, extra: '', skins: [] },
  );
  assert.throws(() => GetUserRedPackSkins.serialize({ queryType: -1 }));
  assert.throws(() => GetUserRedPackSkins.serialize({ queryType: 1.5 }));
});
