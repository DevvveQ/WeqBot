import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import {
  createAndroidIdentityProfile,
  setDefaultAndroidIdentity,
} from '../src/web/client-identity';
import { computeBkn, WebAuthError, withRetry } from '../src/web/credential';
import {
  getYundongActivityPage,
  getYundongCalendarStep,
  getYundongComposeIndex,
  getYundongSportCalendarPage,
  getYundongStepRecord,
} from '../src/web/yundong';

const cred = {
  uin: '10001',
  skey: 'skey-value',
  pskey: 'pskey-value',
  cookie: 'uin=o10001; skey=skey-value; p_uin=o10001; p_skey=pskey-value; RK=rk',
};

type Captured = { url: URL; headers: Headers; body: Record<string, unknown> };

function mockFetch(t: TestContext, response: unknown): Captured[] {
  const calls: Captured[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit = {}) => {
    const url = new URL(input);
    calls.push({
      url,
      headers: new Headers(init.headers),
      body: JSON.parse(String(init.body)) as Record<string, unknown>,
    });
    return Response.json(response);
  });
  return calls;
}

test('个人运动状态按指定日期查询并映射核心字段', async (t) => {
  const calls = mockFetch(t, {
    smart_device_summaries: [],
    activity_record_modules: [],
    profile: { uin: 10001, icon: 'https://example/avatar', nick: '示例' },
    step_module: {
      icon: 'https://example/step.png',
      name: '步行',
      steps: 12927,
      update_timestamp: 1798216514,
      praise_count: 2,
      praised: true,
      calorie: { calories: 646, prompt: '1.6个 薯条', icon: 'https://example/cal.png' },
      step_title: {
        title: '日行万里',
        emoji: 'https://example/e.png',
        next_title: '暴走模式',
        next_step: 20001,
      },
      steps_chart: null,
      heart_chart: null,
      device: null,
    },
    smart_device_bind_remind: true,
    ai_auth_authorized: false,
  });

  const result = await getYundongActivityPage(cred, { targetUin: '10001', date: '20261222' });
  const call = calls[0]!;
  assert.equal(call.url.origin, 'https://yundong.qq.com');
  assert.equal(call.url.pathname, '/v2/trpc/user_server/GetActivityPage');
  assert.equal(call.url.searchParams.get('scenes_from'), 'sports_kuikly');
  assert.equal(call.url.searchParams.get('scenes_version'), '1588');
  assert.equal(call.url.searchParams.get('g_tk'), String(computeBkn(cred.pskey)));
  assert.equal(call.headers.get('cookie'), cred.cookie);
  assert.match(call.headers.get('user-agent') ?? '', /QQ\/9\.5\.5/);
  assert.deepEqual(call.body, {
    page_type: 0,
    date: '20261222',
    target_uin: 10001,
    platform_id: 2,
  });
  assert.deepEqual(result, {
    profile: { uin: '10001', icon: 'https://example/avatar', nick: '示例' },
    step: {
      icon: 'https://example/step.png',
      name: '步行',
      steps: 12927,
      updateTimestamp: 1798216514,
      praiseCount: 2,
      praised: true,
      calorie: { calories: 646, prompt: '1.6个 薯条', icon: 'https://example/cal.png' },
      stepTitle: {
        title: '日行万里',
        emoji: 'https://example/e.png',
        nextTitle: '暴走模式',
        nextStep: 20001,
      },
      stepsChart: null,
      heartChart: null,
      device: null,
    },
    smartDeviceSummaries: [],
    activityRecordModules: [],
    smartDeviceBindRemind: true,
    aiAuthAuthorized: false,
  });
});

test('排行榜可按日期选择时间戳，并解析榜单和日历', async (t) => {
  const calls = mockFetch(t, {
    timestamps: 1798237253681,
    newCalendarStart: 1751299200000,
    pageData: {
      honor_records: [],
      is_followed: true,
      step_module: {
        is_auth: false,
        today_step: 0,
        yesterday_step: 19844,
        attach: { step_hint: '提示', hint_pic: 'https://example/hint.pag', jump_url: '' },
        weekly_record: {
          week_steps: [9345, 12927, 0],
          last_week_avg: 40231,
          step_hint: '本周',
          cur_week_avg: 12116,
        },
      },
      mark_module: { is_marked: false, target_steps: 3000 },
      rank_module: {
        rank_list: [
          {
            uin: 10002,
            icon: 'https://example/i',
            nick: '示例',
            steps: 12927,
            rank: 0,
            phone_model: 'Xiaomi Civi 1S',
            praise_count: 0,
            praised: false,
            state: 0,
            praise_time: 0,
            gap_steps: 0,
            honor_image: '',
            device_info: {
              device: { name: 'Apple Watch', type: 4 },
              field: '活动',
              value: '64千卡',
            },
          },
        ],
        focused_list: [],
      },
      news: '',
      is_welfare_day: false,
    },
    composeConfig: { 'index-ranking': { show: true } },
    calendarData: {
      step_datas: [
        {
          timestamp: 1797868800,
          step: 12927,
          target_step: 0,
          is_target_alter: false,
          has_marked: false,
          has_markup: false,
        },
      ],
      reach_days: 0,
      is_mark_old_user: false,
    },
  });

  const result = await getYundongComposeIndex(cred, { date: '20261222' });
  const call = calls[0]!;
  assert.equal(call.url.pathname, '/v2/cgi/composeIndex');
  assert.deepEqual(call.body, {
    timestamps: Date.UTC(2026, 11, 22, 4, 0, 0),
    count: 100,
    platform_id: 2,
  });
  assert.equal(result.timestamp, 1798237253681);
  assert.equal(result.pageData.rankModule.rankList[0]?.uin, '10002');
  assert.equal(result.pageData.rankModule.rankList[0]?.deviceInfo?.device?.name, 'Apple Watch');
  assert.equal(result.pageData.stepModule?.weeklyRecord?.curWeekAvg, 12116);
  assert.equal(result.calendarData?.stepDatas[0]?.step, 12927);
  assert.equal(result.composeConfig['index-ranking']?.show, true);
});

test('默认排行榜不传时间戳，显式 timestamp 原样发送', async (t) => {
  const calls = mockFetch(t, { timestamps: 1, pageData: { rank_module: { rank_list: [] } } });
  await getYundongComposeIndex(cred);
  assert.deepEqual(calls[0]!.body, { count: 100, platform_id: 2 });
  await getYundongComposeIndex(cred, { timestamp: 1797891646108, count: 50 });
  assert.deepEqual(calls[1]!.body, {
    timestamps: 1797891646108,
    count: 50,
    platform_id: 2,
  });
});

test('步数记录支持单日、区间和默认今天', async (t) => {
  const response = {
    day_step_records: [
      {
        smart_device_summaries: [],
        date_timestamp: 1797868800,
        day_steps: 12927,
        praise_count: 1,
        praised: true,
      },
    ],
  };
  const calls = mockFetch(t, response);
  const single = await getYundongStepRecord(cred, { targetUin: 10001, date: '20261222' });
  assert.deepEqual(calls[0]!.body, {
    begin_date: '20261222',
    end_date: '20261222',
    target_uin: 10001,
    platform_id: 2,
  });
  assert.deepEqual(single, [
    {
      dateTimestamp: 1797868800,
      daySteps: 12927,
      praiseCount: 1,
      praised: true,
      smartDeviceSummaries: [],
    },
  ]);

  await getYundongStepRecord(cred, {
    targetUin: '10001',
    beginDate: '20261220',
    endDate: '20261226',
  });
  assert.equal(calls[1]!.body.begin_date, '20261220');
  assert.equal(calls[1]!.body.end_date, '20261226');

  await getYundongStepRecord(cred, { targetUin: '10001' });
  assert.match(String(calls[2]!.body.begin_date), /^\d{8}$/);
  assert.equal(calls[2]!.body.begin_date, calls[2]!.body.end_date);
});

test('月度步数日历和运动日历共用一个月份参数', async (t) => {
  const calls = mockFetch(t, {
    step_datas: [
      {
        timestamp: 1796054400,
        step: 7504,
        target_step: 0,
        is_target_alter: false,
        has_marked: false,
        has_markup: false,
      },
    ],
    reach_days: 3,
    is_mark_old_user: false,
    honors: [
      {
        honor_id: 2,
        honor_time: 0,
        days: 3,
        image: 'https://example/h.png',
        honor_text: '运动能手称号',
        received: false,
        bg_image: 'https://example/bg.jpg',
      },
    ],
    summary: {
      target_step: 0,
      is_mark_old_user: false,
      continuous_reach_days: 3,
      last_uncomplete_date: '20261225',
      continuous_reach_days_after_markup: 4,
    },
    receive_honors_num: 0,
    mark_guide: { exp_status: 2, icon: '', wording: '文案', button_wording: '去充能' },
    weekly_report: { show: true, stat_week_ts: 1797177600 },
  });
  const calendar = await getYundongCalendarStep(cred, { year: 2026, month: 12 });
  assert.equal(calendar.reachDays, 3);
  assert.equal(calendar.stepDatas[0]?.step, 7504);
  assert.equal(calls[0]!.url.pathname, '/v2/trpc/mark_server/GetCalendarStep');
  assert.deepEqual(calls[0]!.body, { req_type: 0, year: 2026, month: 12, platform_id: 2 });

  const page = await getYundongSportCalendarPage(cred, { year: 2026, month: 12 });
  assert.equal(calls[1]!.url.pathname, '/v2/trpc/mark_server/SportCalendarPage');
  assert.deepEqual(calls[1]!.body, { year: 2026, month: 12, platform_id: 2 });
  assert.equal(page.honors[0]?.honorText, '运动能手称号');
  assert.equal(page.summary?.continuousReachDaysAfterMarkup, 4);
  assert.equal(page.markGuide?.buttonWording, '去充能');
  assert.equal(page.weeklyReport?.show, true);
});

test('登录页 HTML 触发 WebAuthError，withRetry 会换票重试一次', async (t) => {
  let attempts = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    attempts += 1;
    if (attempts === 1)
      return new Response('<!DOCTYPE html><title>QQ会员</title>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    return Response.json({ step_datas: [], reach_days: 0, is_mark_old_user: false });
  });
  let invalidations = 0;
  const source = {
    forDomain: async () => cred,
    invalidate: () => {
      invalidations += 1;
    },
  };
  const result = await withRetry(source, 'yundong.qq.com', (c) =>
    getYundongCalendarStep(c, { year: 2026, month: 12 }),
  );
  assert.equal(attempts, 2);
  assert.equal(invalidations, 1);
  assert.deepEqual(result.stepDatas, []);

  t.mock.method(globalThis, 'fetch', async () => Response.json({ code: -3000, msg: '票据失效' }));
  await assert.rejects(
    getYundongCalendarStep(cred, { year: 2026, month: 12 }),
    (error: unknown) => {
      assert.ok(error instanceof WebAuthError);
      assert.equal(error.code, -3000);
      return true;
    },
  );
});

test('非法日期、账号和互斥参数在请求前失败', async () => {
  await assert.rejects(
    getYundongActivityPage(cred, { targetUin: '0', date: '20261222' }),
    /targetUin/,
  );
  await assert.rejects(
    getYundongActivityPage(cred, { targetUin: '10001', date: '20260230' }),
    /日期/,
  );
  await assert.rejects(
    getYundongStepRecord(cred, { targetUin: '10001', date: '2026-12-22' }),
    /YYYYMMDD/,
  );
  await assert.rejects(
    getYundongStepRecord(cred, { targetUin: '10001', date: '20261222', beginDate: '20261220' }),
    /二选一/,
  );
  await assert.rejects(
    getYundongComposeIndex(cred, { date: '20261222', timestamp: 1 }),
    /只能传一个/,
  );
  await assert.rejects(getYundongCalendarStep(cred, { year: 2026, month: 13 }), /month/);
});

test('QQ 运动 UA 复用单源 Android 画像机型并保留 9.5.5 正式版，同时支持通过画像显式覆盖更高版本', async (t) => {
  const calls = mockFetch(t, { step_datas: [], reach_days: 0, is_mark_old_user: false });
  const deviceOverride = createAndroidIdentityProfile({
    model: 'PHZ110',
    manufacturer: 'OPPO',
    androidVersion: '14',
    buildId: 'UP1A.231005.007',
    screenWidth: 1264,
    screenHeight: 2780,
  });
  const samsungOverride = createAndroidIdentityProfile({
    model: 'SM-S9210',
    manufacturer: 'samsung',
    androidVersion: '14',
    buildId: 'UP1A.231005.007',
    screenWidth: 1080,
    screenHeight: 2340,
  });
  const newerQqOverride = createAndroidIdentityProfile({
    model: 'PHZ110',
    androidVersion: '14',
    buildId: 'UP1A.231005.007',
    qqVersion: '9.6.0',
    qqFullVersion: '9.6.0.50000',
    qqQua: '9.6.0_18000_YYB_D',
    qqAppId: '537420000',
  });

  try {
    setDefaultAndroidIdentity(deviceOverride);
    await getYundongCalendarStep(cred, { year: 2026, month: 12 });
    const ua1 = calls[0]!.headers.get('user-agent') ?? '';
    assert.ok(ua1.startsWith('Dalvik/2.1.0 (Linux; U; Android 14; PHZ110 Build/UP1A.231005.007) '));
    assert.ok(ua1.includes('V1_AND_SQ_9.5.5_17600_YYB_D QQ/9.5.5.44900'));
    assert.ok(ua1.includes('AppId/537415742'));
    assert.ok(ua1.includes('Pixel/1264'));
    assert.doesNotMatch(ua1, /2109119BC|TKQ1\.221114\.001|HDBM_T|537415280|9\.5\.5\.44795|17558/);

    setDefaultAndroidIdentity(samsungOverride);
    await getYundongCalendarStep(cred, { year: 2026, month: 12 });
    const ua2 = calls[1]!.headers.get('user-agent') ?? '';
    assert.ok(ua2.includes('V1_AND_SQ_9.5.5_17600_YYB_D QQ/9.5.5.44900'));
    assert.ok(ua2.includes('AppId/537415743'));

    setDefaultAndroidIdentity(newerQqOverride);
    await getYundongCalendarStep(cred, { year: 2026, month: 12 });
    const ua3 = calls[2]!.headers.get('user-agent') ?? '';
    assert.equal(ua3, newerQqOverride.dalvikUa);
    assert.ok(ua3.includes('V1_AND_SQ_9.6.0_18000_YYB_D QQ/9.6.0.50000'));
  } finally {
    setDefaultAndroidIdentity(null);
  }
});
