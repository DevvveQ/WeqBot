/**
 * 群幸运字符 cgi 的形状校验。
 *
 * 抓包样本来自 QQ 9.3.75 的群幸运字符页；这里只断言请求体 / 映射 / 错误分类，
 * 真机验收仍需桌面端连 QQ。
 */

import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { computeBkn, WebAuthError } from '../src/web/credential';
import {
  drawGroupLuckyWord,
  equipGroupLuckyWord,
  fetchGroupLuckyWordList,
  GroupLuckyWordError,
  groupLuckyWordImageUrl,
  setGroupLuckyWordEnabled,
} from '../src/web/group-lucky-word';

const cred = { uin: '10001', skey: 'synthetic', pskey: 'synthetic' };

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

const word = {
  word_info: {
    word_id: '207',
    char_count: 8,
    wording: 'ice cream',
    word_desc: '夏天吃口冰淇淋吧！',
    url_prefix: 'https://tianquan.gtimg.cn/groupluckyword/item',
    mtime: '1631865366',
    charge_type: 1,
    light_up_cfgs: [
      {
        group_member_min_count: 0,
        group_member_max_count: 201,
        chat_count_per_char: 80,
        max_chat_count_per_day: 40,
      },
    ],
  },
  light_up_info: {
    light_up_char_count: 8,
    cur_char_chat_count: 0,
    total_chat_count: 640,
    last_chat_time: 1797068261,
    first_chat_time: 1793982500,
    light_up_all_time: 1797068261,
  },
};

test('词表请求带 bkn、群号与分页，并解析装备词 / 词表 / 进度', async () => {
  const calls = transport([
    {
      retcode: 0,
      msg: 'success',
      data: {
        equip_info: {
          ...word,
          light_up_cfg: {
            group_member_min_count: 0,
            group_member_max_count: 201,
            chat_count_per_char: 80,
            max_chat_count_per_day: 40,
          },
          chosen_uin: '2066408960',
          chosen_time: 1791714050,
          chosen_nick: '蔗篮',
        },
        word_list: [word, null],
        next_pos: 20,
        is_lucky_word_closed: false,
        member_privilege: 1,
      },
    },
  ]);

  const page = await fetchGroupLuckyWordList(cred, { groupCode: '938162139' });
  assert.equal(calls.length, 1);
  const url = new URL(calls[0]!.url);
  assert.equal(url.host, 'qun.qq.com');
  assert.equal(url.pathname, '/cgi-bin/group_lucky_word/word_list');
  assert.match(url.search, /^\?bkn=\d+$/);
  assert.deepEqual(JSON.parse(String(calls[0]!.init?.body)), {
    group_code: 938162139,
    start: 0,
    limit: 20,
    need_equip_info: true,
  });

  assert.equal(page.closed, false);
  assert.equal(page.nextPos, 20);
  assert.equal(page.memberPrivilege, 1);
  assert.equal(page.words.length, 1);
  assert.deepEqual(page.words[0]!.word, {
    wordId: '207',
    charCount: 8,
    wording: 'ice cream',
    desc: '夏天吃口冰淇淋吧！',
    imagePrefix: 'https://tianquan.gtimg.cn/groupluckyword/item',
    mtime: 1631865366,
    chargeType: 1,
  });
  assert.equal(page.words[0]!.lightUp.litCharCount, 8);
  assert.equal(page.words[0]!.lightUpConfigs[0]!.chatCountPerChar, 80);
  assert.equal(page.equipped?.chosenNick, '蔗篮');
  assert.equal(page.equipped?.chosenUin, '2066408960');
  assert.equal(page.equipped?.lightUpConfig?.memberMaxCount, 201);
});

test('功能未开启是正常状态，不丢权限档位也不抛错', async () => {
  transport([
    {
      retcode: 0,
      msg: 'success',
      data: { is_lucky_word_closed: true, member_privilege: 1 },
    },
  ]);
  const page = await fetchGroupLuckyWordList(cred, { groupCode: '839351743' });
  assert.deepEqual(page, {
    equipped: null,
    words: [],
    nextPos: 0,
    closed: true,
    memberPrivilege: 1,
  });
});

test('业务错误码透出文案；票据失效仍是 WebAuthError', async () => {
  transport([{ retcode: 100, msg: '没有权限' }]);
  await assert.rejects(
    () => fetchGroupLuckyWordList(cred, { groupCode: '839351743' }),
    (error: Error) => error instanceof GroupLuckyWordError && error.retcode === 100,
  );

  transport([{ retcode: -10000, msg: 'expired' }]);
  await assert.rejects(
    () => fetchGroupLuckyWordList(cred, { groupCode: '839351743' }),
    (error: Error & { name?: string }) => error.name === 'WebAuthError',
  );
});

test('群尚未抽到幸运字符时缺省列表，返回空列表并结束分页', async () => {
  const calls = transport([
    { retcode: 0, data: { is_lucky_word_closed: false, member_privilege: 1, next_pos: 20 } },
  ]);
  const page = await fetchGroupLuckyWordList(cred, { groupCode: '10001' });
  assert.equal(calls.length, 1);
  assert.deepEqual(page, {
    equipped: null,
    words: [],
    nextPos: 0,
    closed: false,
    memberPrivilege: 1,
  });
});

test('缺少数据或列表格式异常仍报错', async () => {
  transport([{ retcode: 0 }]);
  await assert.rejects(() => fetchGroupLuckyWordList(cred, { groupCode: '839351743' }), /缺少数据/);

  transport([{ retcode: 0, data: { word_list: {} } }]);
  await assert.rejects(() => fetchGroupLuckyWordList(cred, { groupCode: '10001' }), /列表格式异常/);
});

test('切换与启用只发一次，字段与抓包一致', async () => {
  const calls = transport([{ retcode: 0, retmsg: 'success', data: {} }]);
  await equipGroupLuckyWord(cred, '839351743', '23');
  await setGroupLuckyWordEnabled(cred, '839351743');
  await setGroupLuckyWordEnabled(cred, '839351743', false);

  assert.equal(calls.length, 3);
  assert.match(calls[0]!.url, /\/group_lucky_word\/equip\?bkn=\d+$/);
  assert.deepEqual(JSON.parse(String(calls[0]!.init?.body)), {
    group_code: 839351743,
    word_id: '23',
  });
  assert.match(calls[1]!.url, /\/group_lucky_word\/setting\?bkn=\d+$/);
  assert.deepEqual(JSON.parse(String(calls[1]!.init?.body)), { group_code: 839351743, cmd: 1 });
  assert.deepEqual(JSON.parse(String(calls[2]!.init?.body)), { group_code: 839351743, cmd: 2 });
});

test('抽取返回词与抽取者；缺词信息按没抽中返回，不抛格式异常', async () => {
  transport([
    {
      retcode: 0,
      msg: 'success',
      data: {
        word_info: {
          word_info: {
            word_id: '25',
            char_count: 6,
            wording: 'elixir',
            word_desc: '意为灵丹妙药',
            url_prefix: 'https://tianquan.gtimg.cn/groupluckyword/item',
          },
          chosen_uin: '10001',
          chosen_time: 1797178182,
        },
      },
    },
  ]);
  const result = await drawGroupLuckyWord(cred, '839351743');
  assert.equal(result.word?.wordId, '25');
  assert.equal(result.word?.wording, 'elixir');
  assert.equal(result.chosenUin, '10001');
  assert.equal(result.chosenTime, 1797178182);
  assert.equal(result.chosenNick, '');
  assert.equal(result.limitReached, false);

  transport([{ retcode: 0, data: {} }]);
  assert.deepEqual(await drawGroupLuckyWord(cred, '839351743'), {
    word: null,
    chosenUin: '',
    chosenNick: '',
    chosenTime: 0,
    limitReached: false,
  });
});

test('今日次数用完按正常结果返回，不再当服务错误', async () => {
  transport([{ retcode: 100, msg: 'over svip max times' }]);
  assert.deepEqual(await drawGroupLuckyWord(cred, '839351743'), {
    word: null,
    chosenUin: '',
    chosenNick: '',
    chosenTime: 0,
    limitReached: true,
  });
});

test('equip / draw / setting 遇到 user auth unpass 统一抛 GroupLuckyWordError(permission)', async () => {
  transport([{ retcode: 100, msg: 'user auth unpass' }]);
  await assert.rejects(
    () => equipGroupLuckyWord(cred, '839351743', '23'),
    (error: unknown) =>
      error instanceof GroupLuckyWordError && error.kind === 'permission' && error.retcode === 100,
  );

  transport([{ retcode: 100, msg: 'user auth unpass' }]);
  await assert.rejects(
    () => drawGroupLuckyWord(cred, '839351743'),
    (error: unknown) =>
      error instanceof GroupLuckyWordError && error.kind === 'permission' && error.retcode === 100,
  );

  transport([{ retcode: 100, msg: 'user auth unpass' }]);
  await assert.rejects(
    () => setGroupLuckyWordEnabled(cred, '839351743', true),
    (error: unknown) =>
      error instanceof GroupLuckyWordError && error.kind === 'permission' && error.retcode === 100,
  );

  transport([{ retcode: 0, retmsg: 'success', data: {} }]);
  assert.equal(await equipGroupLuckyWord(cred, '839351743', '23'), undefined);
});

test('禁言期间抽取抛 GroupLuckyWordError(shutup) 并展示可读提示', async () => {
  transport([{ retcode: 100, msg: 'in shutup time' }]);
  await assert.rejects(
    () => drawGroupLuckyWord(cred, '839351743'),
    (error: unknown) =>
      error instanceof GroupLuckyWordError &&
      error.kind === 'shutup' &&
      error.message === '禁言期间无法抽取',
  );
});

test('抽取失败不重放（写操作只发一次）', async () => {
  let attempts = 0;
  globalThis.fetch = (async () => {
    attempts += 1;
    throw new Error('synthetic timeout');
  }) as unknown as typeof fetch;

  await assert.rejects(() => drawGroupLuckyWord(cred, '839351743'), /网络请求失败|timeout/);
  assert.equal(attempts, 1);
});

test('图片地址按 pic-<index>.png 拼，前缀多余斜杠被收掉', () => {
  assert.equal(
    groupLuckyWordImageUrl('https://tianquan.gtimg.cn/groupluckyword/item/', '531', 2),
    'https://tianquan.gtimg.cn/groupluckyword/item/531/pic-2.png',
  );
  assert.equal(
    groupLuckyWordImageUrl('', '1', -3),
    'https://tianquan.gtimg.cn/groupluckyword/item/1/pic-0.png',
  );
});

test('bkn 固定按 skey 计算，缺省 skey 或服务端返回 41 时抛 WebAuthError', async () => {
  const calls = transport([{ retcode: 0, data: { word_list: [], is_lucky_word_closed: true } }]);
  await fetchGroupLuckyWordList(
    { uin: '10001', skey: '@synthetic-skey', pskey: 'synthetic-qun-pskey' },
    { groupCode: '123456' },
  );
  assert.equal(
    new URL(calls[0]!.url).searchParams.get('bkn'),
    String(computeBkn('@synthetic-skey')),
  );
  assert.notEqual(
    new URL(calls[0]!.url).searchParams.get('bkn'),
    String(computeBkn('synthetic-qun-pskey')),
  );

  const missingSkeyCalls = transport([{ retcode: 0, data: { word_list: [] } }]);
  await assert.rejects(
    () =>
      fetchGroupLuckyWordList(
        { uin: '10001', skey: '', pskey: 'synthetic-qun-pskey' },
        { groupCode: '123456' },
      ),
    (error: unknown) => error instanceof WebAuthError && error.code === 41,
  );
  assert.equal(missingSkeyCalls.length, 0);

  transport([{ retcode: 41, msg: 'cookie has not skey' }]);
  await assert.rejects(
    () =>
      fetchGroupLuckyWordList(
        { uin: '10001', skey: '@synthetic-skey', pskey: 'synthetic-qun-pskey' },
        { groupCode: '123456' },
      ),
    (error: unknown) => error instanceof WebAuthError && error.code === 41,
  );
});
