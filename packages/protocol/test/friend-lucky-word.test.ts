import assert from 'node:assert/strict';
import { test } from 'node:test';
import { computeBkn } from '../src/web/credential';
import {
  fetchFriendLuckyWords,
  drawFriendLuckyWord,
  equipFriendLuckyWord,
  fetchFriendLuckyWordCatalog,
} from '../src/web/friend-lucky-word';

const cred = { uin: '20002', skey: 'synthetic', pskey: 'domain-key' };
const peer = '10001';
const encode = (s: string) => Buffer.from(s).toString('base64');
const ok = { ActionStatus: 'OK', ErrorCode: 0 };
const card = {
  msg_specialword_attr: {
    bytes_card_id: encode('100018'),
    msg_min_special_word_card_get_info: { uint64_uin: 10001, uint32_can_get_card_count: 2 },
    msg_max_special_word_card_get_info: { uint64_uin: 20002, uint32_can_get_card_count: 0 },
  },
  msg_specialword_res: { bytes_word: encode('minded') },
};

test('私聊字符库按账号匹配次数，跨页去重并保留当前字符', async (t) => {
  const starts: number[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(new URL(url).searchParams.get('bkn'), String(computeBkn(cred.pskey)));
    const start = JSON.parse(String(init.body)).uint32_start_idx;
    starts.push(start);
    return Response.json({
      ...ok,
      rpt_msg_get_specialwordlist_rsp: [
        {
          uint64_frd_uin: 10001,
          msg_specialword_frdInfo: {
            msg_cur_specialword_cardInfo: card,
            rpt_msg_specialword_cardInfo: [card],
            uint32_next_start_idx: 149,
            uint32_is_over: start ? 1 : 0,
          },
        },
      ],
    });
  });
  const result = await fetchFriendLuckyWords(cred, peer);
  assert.deepEqual(starts, [0, 149]);
  assert.equal(result.remaining, 0);
  assert.equal(result.friendRemaining, 2);
  assert.equal(result.currentId, '100018');
  assert.deepEqual(
    result.cards.map((c) => c.name),
    ['minded'],
  );
});

test('抽空、抽中及切换失败均只提交一次', async (t) => {
  const replies = [
    {
      ...ok,
      card_id: encode('900001'),
      card_word: encode('null'),
      rpt_wording: [encode('明天再来')],
    },
    {
      ...ok,
      card_id: encode('100180'),
      card_word: encode('Llanfair'),
      card_url: encode('https://static-res.qq.com/test.png'),
    },
    { ErrorCode: 1, ErrorInfo: '切换失败' },
  ];
  const bodies: Record<string, unknown>[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    return Response.json(replies.shift());
  });
  assert.deepEqual(await drawFriendLuckyWord(cred, peer), {
    card: null,
    description: '明天再来',
    limitReached: false,
  });
  assert.deepEqual((await drawFriendLuckyWord(cred, peer)).card, {
    id: '100180',
    name: 'Llanfair',
    image: 'https://static-res.qq.com/test.png',
  });
  await assert.rejects(equipFriendLuckyWord(cred, peer, '100018'), /切换失败/);
  assert.equal(bodies.length, 3);
  assert.equal(bodies[2]?.card_id, 'MTAwMDE4');
});

test('私聊今日次数用完按正常抽取结果返回', async (t) => {
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ ErrorCode: 168, ErrorInfo: 'over svip max times' }),
  );
  assert.deepEqual(await drawFriendLuckyWord(cred, peer), {
    card: null,
    description: '今日抽取次数已用完，请明天再试。',
    limitReached: true,
  });
});

test('图鉴保留活动系列和隐藏 SSR', async (t) => {
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({
      retCode: 0,
      response: {
        modData: [
          {
            cname: 'sample',
            extModParams: { actname: '示例' },
            vitem: [
              { itemId: 1, name: 'SSR款', extraappinfo: { specialType: 1 } },
              { itemId: 2, name: 'AB' },
            ],
          },
        ],
      },
    }),
  );
  const [group] = await fetchFriendLuckyWordCatalog(cred, peer);
  assert.equal(group?.title, '示例');
  assert.deepEqual(
    group?.items.map((i) => i.rare),
    [true, false],
  );
});
