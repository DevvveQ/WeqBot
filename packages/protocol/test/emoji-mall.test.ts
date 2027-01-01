/**
 * 表情商城 web cgi（`zb.vip.qq.com/hybrid/emoticonmall`）。
 *
 * 快照来自 2027-01-01 Android QQ 9.5.5 抓包（添加免费表情包 250222）；
 * 这里只验请求形状、响应归一、业务失败分阶段与写操作不重试。
 */

import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { computeBkn } from '../src/web/credential';
import { addEmojiMallPack, getEmojiMallItems } from '../src/web/emoji-mall';
import { getDefaultAndroidIdentity } from '../src/web/client-identity';

const cred = { uin: '10001', skey: 'synthetic-skey', pskey: 'synthetic-pskey' };

const BATCH_RESPONSE = {
  data: {
    rsp: {
      ret: 0,
      errmsg: '',
      mapAppItemInfo: {
        '1': {
          '250222': {
            appId: 1,
            itemId: 250222,
            name: '灵和朋友们2',
            feeType: 1,
            image: 'https://gxh.vip.qq.com/club/item/parcel/img/parcel/2/250222/200x200.png',
            itemBgColor: '',
            extrainfo: {
              isOnShelf: 1,
              strxyjson: '',
              mallurl: 'https://zb.vip.qq.com/v2/pages/beautyMall?supplyerid=1110112648',
              mallname: '原创馆',
              faceHashId: '',
              headurl: '',
              sourceId: 1110112648,
              productName: '原创馆',
              productIcon: 'https://qzonestyle.gtimg.cn/aoi/sola/20191129104543_UnKdCgDxyG.png',
              price: 0,
              validDay: 74400,
              svipLevel: 0,
              svipMonth: 0,
              isShow: 1,
              limitFree: 0,
            },
            validlast: 0,
            isSetup: 0,
            extraimage: { isdynamic: 0, images: [] },
            extraappinfo: {},
            authResult: { authret: 0, authmsg: '', authurl: '' },
            validlong: 0,
          },
        },
      },
    },
  },
  ret: 0,
  msg: '',
};

const CHECK_RESPONSE = {
  response: { rptItem: [{ appid: 1, itemid: '250222' }] },
  retCode: 0,
  costTime: 40,
  error: { code: 0, message: '' },
};

const CLAIM_RESPONSE = {
  data: {
    rsp: {
      ret: 0,
      errmsg: '',
      stHamletItem: { uid: 0, locationtype: 0, itemlist: [] },
      url: '',
      stHamletItemList: [],
      feetype: 0,
      validDay: 0,
      extraAid: { androidAid: '', iosAid: '', payType: '', month: '', errMsg: '' },
      extraappinfo: { svipLevel: 0, svipMonth: 0 },
      extragameinfo: {
        gameappid: 0,
        loginurl: '',
        gamevia: '',
        gamepkgname: '',
        gameappname: '',
      },
    },
  },
  ret: 0,
  msg: '',
};

const TAB_INFO_RESPONSE = {
  data: {
    appid: '',
    days: 0,
    feeType: 1,
    freeExpireTime: 0,
    id: 250222,
    msg: 'free: ok',
    payToken: '',
    price: 0,
    productId: '',
    providerid: 1110112648,
    tabStatus: 1,
    url: '',
    usable: 0,
  },
  msg: '操作成功',
  ret: 0,
};

const ADD_RESPONSE = { data: { url: '' }, msg: '操作成功', ret: 0 };

interface Call {
  url: string;
  init: RequestInit | undefined;
}

function transport(bodies: unknown[]): Call[] {
  const calls: Call[] = [];
  let index = 0;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    const body = bodies[Math.min(index++, bodies.length - 1)];
    return new Response(JSON.stringify(body));
  }) as typeof fetch;
  return calls;
}

afterEach(() => {
  // @ts-expect-error 测试环境恢复（Node 自带 fetch）
  globalThis.fetch = undefined;
});

test('getBatchItemList 请求形状与抓包一致，并归一化商品字段', async () => {
  const calls = transport([BATCH_RESPONSE]);
  const items = await getEmojiMallItems(cred, [250222, 999999]);

  assert.equal(calls.length, 1);
  const url = new URL(calls[0]!.url);
  assert.equal(
    url.origin + url.pathname,
    'https://zb.vip.qq.com/srf/QC_MallChiefServer_MallChiefObj/getBatchItemList',
  );
  assert.equal(url.searchParams.get('g_tk'), String(computeBkn('synthetic-pskey')));
  assert.equal(calls[0]!.init?.method, 'POST');
  const headers = calls[0]!.init?.headers as Record<string, string>;
  assert.equal(headers['Content-Type'], 'application/json');
  assert.equal(headers['User-Agent'], getDefaultAndroidIdentity().webviewUa);
  assert.match(headers.Cookie ?? headers.cookie ?? '', /p_skey=synthetic-pskey/);
  assert.equal(headers['qname-service'], '390593:65536');
  assert.equal(headers['qname-space'], 'Production');
  assert.deepEqual(JSON.parse(String(calls[0]!.init?.body)), {
    mapAppItem: { '1': [250222, 999999] },
  });

  assert.equal(items.length, 1);
  assert.deepEqual(items[0], {
    appId: 1,
    itemId: 250222,
    name: '灵和朋友们2',
    feeType: 1,
    image: 'https://gxh.vip.qq.com/club/item/parcel/img/parcel/2/250222/200x200.png',
    price: 0,
    isOnShelf: true,
    isSetup: false,
    validDay: 74400,
    sourceId: 1110112648,
    mallName: '原创馆',
    mallUrl: 'https://zb.vip.qq.com/v2/pages/beautyMall?supplyerid=1110112648',
    productName: '原创馆',
    productIcon: 'https://qzonestyle.gtimg.cn/aoi/sola/20191129104543_UnKdCgDxyG.png',
    limitFree: false,
  });
});

test('getBatchItemList 外层登录态失效抛 WebAuthError', async () => {
  transport([{ ret: -10000, msg: 'expired' }]);
  await assert.rejects(
    () => getEmojiMallItems(cred, [250222]),
    (error: Error & { name?: string }) => error.name === 'WebAuthError',
  );
});

test('添加表情包先校验状态再执行领取与添加，并带回 tab 状态', async () => {
  const calls = transport([CHECK_RESPONSE, TAB_INFO_RESPONSE, CLAIM_RESPONSE, ADD_RESPONSE]);
  let writeAudits = 0;
  const result = await addEmojiMallPack(cred, {
    itemId: 250222,
    beforeSend: () => {
      writeAudits += 1;
    },
  });

  assert.equal(calls.length, 4);
  const identity = getDefaultAndroidIdentity();
  const bkn = String(computeBkn('synthetic-pskey'));

  // 1) CheckUniItem（只读，不走 beforeSend）
  const checkUrl = new URL(calls[0]!.url);
  assert.equal(checkUrl.pathname, '/hybrid/emoticonmall/trpc');
  assert.equal(checkUrl.searchParams.get('g_tk'), bkn);
  assert.equal(calls[0]!.init?.method, 'POST');
  assert.deepEqual(JSON.parse(String(calls[0]!.init?.body)), {
    proxy: 'QcUserinfoServer',
    command: 'CheckUniItem',
    data: {
      stLogin: { opplat: 2, qqVer: identity.qqFullVersion },
      rptItem: [{ appid: 1, itemid: '250222' }],
      friendUin: 0,
    },
  });

  // 2) getBqTabInfo（只读）
  const tabUrl = new URL(calls[1]!.url);
  assert.equal(
    tabUrl.pathname,
    '/hybrid/emoticonmall/proxy/domain/g.vip.qq.com/emoji/getBqTabInfo',
  );
  assert.equal(calls[1]!.init?.method, 'GET');
  assert.deepEqual(Object.fromEntries(tabUrl.searchParams), {
    tabId: '250222',
    uin: '10001',
    version: identity.qqVersion,
    platformId: '2',
    g_tk: bkn,
  });

  // 3) uniSet 领取（写）
  const claimUrl = new URL(calls[2]!.url);
  assert.equal(claimUrl.pathname, '/srf/QC_UniBusinessLogicServer_UniBusinessLogicObj/uniSet');
  assert.equal(claimUrl.searchParams.get('g_tk'), bkn);
  assert.equal(calls[2]!.init?.method, 'POST');
  assert.deepEqual(JSON.parse(String(calls[2]!.init?.body)), {
    stLogin: {
      iKeyType: 1,
      iOpplat: 2,
      lUin: 10001,
      sClientIp: '',
      sClientVer: identity.qqVersion,
    },
    stUniBusinessItem: { appid: 1, itemid: 250222, hashid: '' },
    stFont: { isWithTheme: 0, forbidThemeFont: 0 },
    stBubble: { deltype: 0 },
  });

  // 4) bq_add（写）
  const addUrl = new URL(calls[3]!.url);
  assert.equal(addUrl.pathname, '/hybrid/emoticonmall/proxy/domain/g.vip.qq.com/emoji/bq_add');
  assert.equal(calls[3]!.init?.method, 'GET');
  assert.deepEqual(Object.fromEntries(addUrl.searchParams), {
    itemId: '250222',
    platformId: '2',
    formId: '211',
    g_tk: bkn,
  });

  assert.equal(writeAudits, 2);
  assert.deepEqual(result, {
    ok: true,
    itemId: 250222,
    ret: 0,
    message: '操作成功',
    url: '',
    tabInfo: {
      itemId: 250222,
      appId: '',
      feeType: 1,
      price: 0,
      providerId: 1110112648,
      productId: '',
      payToken: '',
      usable: 0,
      tabStatus: 1,
      days: 0,
      freeExpireTime: 0,
      url: '',
      message: 'free: ok',
    },
  });
});

test('付费表情包在写请求前直接返回明确原因，不调用 uniSet / bq_add', async () => {
  const calls = transport([
    CHECK_RESPONSE,
    {
      ...TAB_INFO_RESPONSE,
      data: {
        ...TAB_INFO_RESPONSE.data,
        feeType: 2,
        msg: '',
        usable: 2002,
      },
    },
  ]);
  let writeAudits = 0;
  const result = await addEmojiMallPack(cred, {
    itemId: 208714,
    beforeSend: () => {
      writeAudits += 1;
    },
  });

  assert.equal(calls.length, 2);
  assert.equal(writeAudits, 0);
  assert.equal(result.ok, false);
  assert.equal(result.stage, 'check');
  assert.match(result.message, /付费/);
  assert.equal(result.tabInfo?.feeType, 2);
});

test('uniSet 业务失败时不继续 bq_add，返回 claim 阶段失败', async () => {
  const calls = transport([
    CHECK_RESPONSE,
    TAB_INFO_RESPONSE,
    {
      data: {
        rsp: {
          ret: 1201,
          errmsg: '',
          url: '',
          itemlist: [],
          extraAid: { errMsg: '商品不可领取' },
        },
      },
      ret: 0,
      msg: '',
    },
  ]);
  const result = await addEmojiMallPack(cred, { itemId: 250222 });

  assert.equal(calls.length, 3);
  assert.equal(result.ok, false);
  assert.equal(result.stage, 'claim');
  assert.equal(result.ret, 1201);
  assert.equal(result.message, '商品不可领取');
  assert.equal(result.tabInfo?.feeType, 1);
});

test('bq_add 业务失败返回 add 阶段失败并保留 tabInfo', async () => {
  const calls = transport([
    CHECK_RESPONSE,
    TAB_INFO_RESPONSE,
    CLAIM_RESPONSE,
    { data: { url: '' }, msg: '需要购买', ret: 1001 },
  ]);
  const result = await addEmojiMallPack(cred, { itemId: 250222 });

  assert.equal(calls.length, 4);
  assert.equal(result.ok, false);
  assert.equal(result.stage, 'add');
  assert.equal(result.ret, 1001);
  assert.equal(result.message, '需要购买');
  assert.equal(result.tabInfo?.feeType, 1);
});

test('uniSet 网络失败只发一次，不重放写请求', async () => {
  let calls = 0;
  globalThis.fetch = (async (url: string) => {
    calls += 1;
    if (calls === 1) {
      assert.match(url, /\/hybrid\/emoticonmall\/trpc/);
      return new Response(JSON.stringify(CHECK_RESPONSE));
    }
    if (calls === 2) {
      assert.match(url, /\/emoji\/getBqTabInfo/);
      return new Response(JSON.stringify(TAB_INFO_RESPONSE));
    }
    throw new Error('synthetic timeout');
  }) as typeof fetch;

  await assert.rejects(() => addEmojiMallPack(cred, { itemId: 250222 }), /网络请求失败|timeout/);
  assert.equal(calls, 3);
});

test('参数校验拒绝非法 itemId / 空 itemIds', async () => {
  for (const itemId of [0, -1, 1.5, Number.NaN]) {
    await assert.rejects(() => addEmojiMallPack(cred, { itemId }), /itemId/);
  }
  await assert.rejects(() => getEmojiMallItems(cred, []), /itemIds/);
  await assert.rejects(() => getEmojiMallItems(cred, [0]), /itemId/);
});
