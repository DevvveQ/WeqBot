/**
 * QQ 运动网页接口 — `yundong.qq.com/v2/...`。
 *
 * 认证：使用 `yundong.qq.com` 的 p_skey / CookieJar（pt_login 专属域），
 * query 带 `g_tk = bkn(p_skey)` 和 `scenes_from=sports_kuikly&scenes_version=1588`。
 * 必须携带手 Q Android UA，否则服务端会返回 200 的 QQ 会员登录页 HTML。
 *
 * 仅包含只读查询：个人某天运动状态、某天排行榜/首页聚合、某天步数记录、
 * 月度步数日历和月度运动日历。
 */
import { type AndroidIdentityProfile, getDefaultAndroidIdentity } from './client-identity';
import { computeBkn, cookieHeader, WebAuthError, type WebCredential } from './credential';
import { WEB_READ_RETRY, webRequestText } from './http';

const HOST = 'https://yundong.qq.com';
const QUERY = 'scenes_from=sports_kuikly&scenes_version=1588';
const PLATFORM_ID = 2;
const AUTH_CODES = new Set([-3000, -10000]);

/**
 * QQ 运动保守维持手 Q 9.5.5 正式版（依据官网 `9.5.5.44900` APK `assets/qua.ini` / `appid.ini` 实测），
 * 避免低版本被拒或混用灰度测试号（`537415280` / `9.5.5.44795` / `17558`）。
 * 三星机型对齐已确认上架的应用宝/三星 `+1` 正式号（`537415743`），其余回落已确认上架的官网 `+0`（`537415742`）。
 */
const YUNDONG_MIN_QQ_VERSION = '9.5.5';
const YUNDONG_QQ_QUA = '9.5.5_17600_YYB_D';
const YUNDONG_QQ_FULL_VERSION = '9.5.5.44900';
const YUNDONG_QQ_APP_ID_OFFICIAL = '537415742';
const YUNDONG_QQ_APP_ID_SAMSUNG = '537415743';

function compareSemver(a: string, b: string): number {
  const pa = a.split('.').map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.split('.').map((n) => Number.parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function yundongUserAgent(identity: AndroidIdentityProfile = getDefaultAndroidIdentity()): string {
  if (compareSemver(identity.qqVersion, YUNDONG_MIN_QQ_VERSION) >= 0) {
    return identity.dalvikUa;
  }
  const qqAppId =
    identity.manufacturer.toLowerCase() === 'samsung'
      ? YUNDONG_QQ_APP_ID_SAMSUNG
      : YUNDONG_QQ_APP_ID_OFFICIAL;
  return identity.buildDalvikUa({
    qqQua: YUNDONG_QQ_QUA,
    qqFullVersion: YUNDONG_QQ_FULL_VERSION,
    qqAppId,
  });
}

type Raw = Record<string, unknown>;

function obj(value: unknown): Raw | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Raw) : null;
}

function arr(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function text(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

function num(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : 0;
}

function bool(value: unknown): boolean {
  return value === true;
}

function localYmd(date: Date = new Date()): string {
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}${month}${day}`;
}

function normalizeYmd(value: string, field: string): string {
  const match = /^(\d{4})(\d{2})(\d{2})$/.exec(value);
  if (!match) throw new Error(`${field} 必须是 YYYYMMDD`);
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  )
    throw new Error(`${field} 不是有效日期`);
  return value;
}

/** 将 YYYYMMDD 转成北京时间当天中午的毫秒时间戳，供 `timestamps` 选日。 */
function ymdTimestamp(ymd: string): number {
  const year = Number(ymd.slice(0, 4));
  const month = Number(ymd.slice(4, 6));
  const day = Number(ymd.slice(6, 8));
  return Date.UTC(year, month - 1, day, 4, 0, 0);
}

function normalizeUin(value: number | string): number {
  const valueText = String(value).trim();
  if (!/^[1-9]\d{0,11}$/.test(valueText)) throw new Error('targetUin 必须是有效的正整数 QQ 号');
  const uin = Number(valueText);
  if (!Number.isSafeInteger(uin)) throw new Error('targetUin 超出安全整数范围');
  return uin;
}

function normalizeCount(value: number | undefined): number {
  const count = value ?? 100;
  if (!Number.isSafeInteger(count) || count <= 0 || count > 500)
    throw new Error('count 必须是 1-500 的整数');
  return count;
}

async function postJson<T>(cred: WebCredential, path: string, body: unknown): Promise<T> {
  const bkn = computeBkn(cred.pskey || cred.skey);
  const url = `${HOST}/v2/${path}?${QUERY}&g_tk=${bkn}`;
  const raw = await webRequestText(url, {
    method: 'POST',
    cookie: cookieHeader(cred),
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': yundongUserAgent(),
      Accept: 'application/json, text/plain, */*',
      'Accept-Language': 'zh-CN,zh;q=0.9',
    },
    body: JSON.stringify(body),
    retry: WEB_READ_RETRY,
  });

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // 票据失效时该接口回 200 + QQ 会员登录页 HTML。
    throw new WebAuthError('QQ 运动接口未返回 JSON，可能需要重新获取 yundong.qq.com 票据');
  }
  const data = obj(parsed);
  if (!data) throw new Error('QQ 运动接口响应格式错误');
  const code =
    typeof data.retcode === 'number'
      ? data.retcode
      : typeof data.code === 'number'
        ? data.code
        : undefined;
  if (code !== undefined && code !== 0) {
    const message = `QQ 运动接口失败: code=${code} ${text(data.msg ?? data.message)}`.trim();
    throw AUTH_CODES.has(code) ? new WebAuthError(message, code) : new Error(message);
  }
  return data as T;
}

export interface YundongStepDay {
  /** Unix 秒时间戳（当天 00:00，北京时间）。 */
  timestamp: number;
  step: number;
  targetStep: number;
  isTargetAlter: boolean;
  hasMarked: boolean;
  hasMarkup: boolean;
}

export interface YundongCalendarStepData {
  stepDatas: YundongStepDay[];
  reachDays: number;
  isMarkOldUser: boolean;
}

function mapStepDay(value: unknown): YundongStepDay {
  const raw = obj(value) ?? {};
  return {
    timestamp: num(raw.timestamp),
    step: num(raw.step),
    targetStep: num(raw.target_step),
    isTargetAlter: bool(raw.is_target_alter),
    hasMarked: bool(raw.has_marked),
    hasMarkup: bool(raw.has_markup),
  };
}

function mapCalendarStepData(value: unknown): YundongCalendarStepData {
  const raw = obj(value) ?? {};
  return {
    stepDatas: arr(raw.step_datas).map(mapStepDay),
    reachDays: num(raw.reach_days),
    isMarkOldUser: bool(raw.is_mark_old_user),
  };
}

export interface YundongActivityParams {
  targetUin: number | string;
  /** `YYYYMMDD`；缺省用本地时区的今天。 */
  date?: string;
}

export interface YundongProfile {
  uin: string;
  icon: string;
  nick: string;
}

export interface YundongCalorie {
  calories: number;
  prompt: string;
  icon: string;
}

export interface YundongStepTitle {
  title: string;
  emoji: string;
  nextTitle: string;
  nextStep: number;
}

export interface YundongActivityStepModule {
  icon: string;
  name: string;
  steps: number;
  updateTimestamp: number;
  praiseCount: number;
  praised: boolean;
  calorie: YundongCalorie | null;
  stepTitle: YundongStepTitle | null;
  stepsChart: unknown;
  heartChart: unknown;
  device: unknown;
}

export interface YundongActivityPage {
  profile: YundongProfile | null;
  step: YundongActivityStepModule | null;
  smartDeviceSummaries: unknown[];
  activityRecordModules: unknown[];
  smartDeviceBindRemind: boolean;
  aiAuthAuthorized: boolean;
}

/** 查询某人的某天运动状态（步数、热量、称号等）。 */
export async function getYundongActivityPage(
  cred: WebCredential,
  params: YundongActivityParams,
): Promise<YundongActivityPage> {
  const date = normalizeYmd(params.date ?? localYmd(), 'date');
  const data = await postJson<Raw>(cred, 'trpc/user_server/GetActivityPage', {
    page_type: 0,
    date,
    target_uin: normalizeUin(params.targetUin),
    platform_id: PLATFORM_ID,
  });

  const profile = obj(data.profile);
  const stepRaw = obj(data.step_module);
  const calorieRaw = obj(stepRaw?.calorie);
  const titleRaw = obj(stepRaw?.step_title);
  return {
    profile: profile
      ? {
          uin: text(profile.uin),
          icon: str(profile.icon),
          nick: str(profile.nick),
        }
      : null,
    step: stepRaw
      ? {
          icon: str(stepRaw.icon),
          name: str(stepRaw.name),
          steps: num(stepRaw.steps),
          updateTimestamp: num(stepRaw.update_timestamp),
          praiseCount: num(stepRaw.praise_count),
          praised: bool(stepRaw.praised),
          calorie: calorieRaw
            ? {
                calories: num(calorieRaw.calories),
                prompt: str(calorieRaw.prompt),
                icon: str(calorieRaw.icon),
              }
            : null,
          stepTitle: titleRaw
            ? {
                title: str(titleRaw.title),
                emoji: str(titleRaw.emoji),
                nextTitle: str(titleRaw.next_title),
                nextStep: num(titleRaw.next_step),
              }
            : null,
          stepsChart: stepRaw.steps_chart ?? null,
          heartChart: stepRaw.heart_chart ?? null,
          device: stepRaw.device ?? null,
        }
      : null,
    smartDeviceSummaries: arr(data.smart_device_summaries),
    activityRecordModules: arr(data.activity_record_modules),
    smartDeviceBindRemind: bool(data.smart_device_bind_remind),
    aiAuthAuthorized: bool(data.ai_auth_authorized),
  };
}

export interface YundongComposeIndexParams {
  /** `YYYYMMDD`；缺省为今天（不传 `timestamps`）。与 `timestamp` 二选一。 */
  date?: string;
  /** 直接指定毫秒时间戳（任取当天内时刻，例如 `Date.parse('2026-12-22T06:20:46+08:00')`）。 */
  timestamp?: number;
  /** 排行榜请求条数，默认 100。 */
  count?: number;
}

export interface YundongDeviceInfo {
  device: { name: string; type: number } | null;
  field: string;
  value: string;
}

export interface YundongRankMember {
  uin: string;
  icon: string;
  nick: string;
  steps: number;
  rank: number;
  phoneModel: string;
  praiseCount: number;
  praised: boolean;
  state: number;
  praiseTime: number;
  gapSteps: number;
  honorImage: string;
  deviceInfo: YundongDeviceInfo | null;
}

export interface YundongStepAttach {
  stepHint: string;
  hintPic: string;
  jumpUrl: string;
}

export interface YundongWeeklyRecord {
  /** 本周每天步数（周日起，共 6 天 + 今天占位）。 */
  weekSteps: number[];
  lastWeekAvg: number;
  stepHint: string;
  curWeekAvg: number;
}

export interface YundongIndexStepModule {
  isAuth: boolean;
  todayStep: number;
  yesterdayStep: number;
  attach: YundongStepAttach | null;
  weeklyRecord: YundongWeeklyRecord | null;
}

export interface YundongMarkModule {
  isMarked: boolean;
  targetSteps: number;
}

export interface YundongRankModule {
  rankList: YundongRankMember[];
  focusedList: YundongRankMember[];
}

export interface YundongIndexPageData {
  honorRecords: unknown[];
  isFollowed: boolean;
  stepModule: YundongIndexStepModule | null;
  markModule: YundongMarkModule | null;
  rankModule: YundongRankModule;
  news: string;
  isWelfareDay: boolean;
}

export interface YundongComposeIndex {
  /** 服务端回包时间戳（毫秒）。 */
  timestamp: number;
  newCalendarStart: number;
  pageData: YundongIndexPageData;
  composeConfig: Record<string, { show: boolean }>;
  calendarData: YundongCalendarStepData | null;
}

function mapDeviceInfo(value: unknown): YundongDeviceInfo | null {
  const raw = obj(value);
  if (!raw) return null;
  const device = obj(raw.device);
  return {
    device: device ? { name: str(device.name), type: num(device.type) } : null,
    field: str(raw.field),
    value: str(raw.value),
  };
}

function mapRankMember(value: unknown): YundongRankMember {
  const raw = obj(value) ?? {};
  return {
    uin: text(raw.uin),
    icon: str(raw.icon),
    nick: str(raw.nick),
    steps: num(raw.steps),
    rank: num(raw.rank),
    phoneModel: str(raw.phone_model),
    praiseCount: num(raw.praise_count),
    praised: bool(raw.praised),
    state: num(raw.state),
    praiseTime: num(raw.praise_time),
    gapSteps: num(raw.gap_steps),
    honorImage: str(raw.honor_image),
    deviceInfo: mapDeviceInfo(raw.device_info),
  };
}

/** 查询某天的排行榜和首页聚合（步数概览 / 标记 / 七日步数）。 */
export async function getYundongComposeIndex(
  cred: WebCredential,
  params: YundongComposeIndexParams = {},
): Promise<YundongComposeIndex> {
  if (params.timestamp !== undefined && params.date !== undefined)
    throw new Error('date 与 timestamp 只能传一个');
  const body: Raw = {
    count: normalizeCount(params.count),
    platform_id: PLATFORM_ID,
  };
  if (params.timestamp !== undefined) {
    if (!Number.isSafeInteger(params.timestamp) || params.timestamp <= 0)
      throw new Error('timestamp 必须是正整数毫秒时间戳');
    body.timestamps = params.timestamp;
  } else if (params.date !== undefined) {
    body.timestamps = ymdTimestamp(normalizeYmd(params.date, 'date'));
  }

  const data = await postJson<Raw>(cred, 'cgi/composeIndex', body);
  const page = obj(data.page_data) ?? obj(data.pageData) ?? {};
  const stepRaw = obj(page.step_module);
  const attachRaw = obj(stepRaw?.attach);
  const weeklyRaw = obj(stepRaw?.weekly_record);
  const markRaw = obj(page.mark_module);
  const rankRaw = obj(page.rank_module);

  return {
    timestamp: num(data.timestamps),
    newCalendarStart: num(data.newCalendarStart),
    pageData: {
      honorRecords: arr(page.honor_records),
      isFollowed: bool(page.is_followed),
      stepModule: stepRaw
        ? {
            isAuth: bool(stepRaw.is_auth),
            todayStep: num(stepRaw.today_step),
            yesterdayStep: num(stepRaw.yesterday_step),
            attach: attachRaw
              ? {
                  stepHint: str(attachRaw.step_hint),
                  hintPic: str(attachRaw.hint_pic),
                  jumpUrl: str(attachRaw.jump_url),
                }
              : null,
            weeklyRecord: weeklyRaw
              ? {
                  weekSteps: arr(weeklyRaw.week_steps).map((n) => num(n)),
                  lastWeekAvg: num(weeklyRaw.last_week_avg),
                  stepHint: str(weeklyRaw.step_hint),
                  curWeekAvg: num(weeklyRaw.cur_week_avg),
                }
              : null,
          }
        : null,
      markModule: markRaw
        ? {
            isMarked: bool(markRaw.is_marked),
            targetSteps: num(markRaw.target_steps),
          }
        : null,
      rankModule: {
        rankList: arr(rankRaw?.rank_list).map(mapRankMember),
        focusedList: arr(rankRaw?.focused_list).map(mapRankMember),
      },
      news: str(page.news),
      isWelfareDay: bool(page.is_welfare_day),
    },
    composeConfig: Object.fromEntries(
      Object.entries(obj(data.composeConfig) ?? {}).map(([key, value]) => [
        key,
        { show: bool(obj(value)?.show) },
      ]),
    ),
    calendarData: data.calendarData ? mapCalendarStepData(data.calendarData) : null,
  };
}

export interface YundongStepRecordParams {
  targetUin: number | string;
  /** 单日查询 `YYYYMMDD`；与 beginDate/endDate 二选一，全部缺省为今天。 */
  date?: string;
  /** 区间开始 `YYYYMMDD`。 */
  beginDate?: string;
  /** 区间结束 `YYYYMMDD`，缺省等于 `beginDate`。 */
  endDate?: string;
}

export interface YundongDayStepRecord {
  /** Unix 秒时间戳（当天 00:00，北京时间）。 */
  dateTimestamp: number;
  daySteps: number;
  praiseCount: number;
  praised: boolean;
  smartDeviceSummaries: unknown[];
}

/** 查询某人某天或某段日期的步数记录。 */
export async function getYundongStepRecord(
  cred: WebCredential,
  params: YundongStepRecordParams,
): Promise<YundongDayStepRecord[]> {
  if (params.date !== undefined && (params.beginDate !== undefined || params.endDate !== undefined))
    throw new Error('date 与 beginDate/endDate 只能二选一');
  const beginDate = normalizeYmd(
    params.date ?? params.beginDate ?? localYmd(),
    params.date !== undefined ? 'date' : 'beginDate',
  );
  const endDate = normalizeYmd(
    params.endDate ?? params.date ?? beginDate,
    params.endDate !== undefined && params.date === undefined ? 'endDate' : 'date',
  );
  const data = await postJson<Raw>(cred, 'trpc/user_server/GetStepRecord', {
    begin_date: beginDate,
    end_date: endDate,
    target_uin: normalizeUin(params.targetUin),
    platform_id: PLATFORM_ID,
  });
  return arr(data.day_step_records).map((value) => {
    const raw = obj(value) ?? {};
    return {
      dateTimestamp: num(raw.date_timestamp),
      daySteps: num(raw.day_steps),
      praiseCount: num(raw.praise_count),
      praised: bool(raw.praised),
      smartDeviceSummaries: arr(raw.smart_device_summaries),
    };
  });
}

export interface YundongCalendarParams {
  /** 缺省当前本地年份。 */
  year?: number;
  /** 1-12，缺省当前本地月份。 */
  month?: number;
}

function normalizeYearMonth(params: YundongCalendarParams): { year: number; month: number } {
  const now = new Date();
  const year = params.year ?? now.getFullYear();
  const month = params.month ?? now.getMonth() + 1;
  if (!Number.isInteger(year) || year < 1970 || year > 2100)
    throw new Error('year 必须是 1970-2100 的整数');
  if (!Number.isInteger(month) || month < 1 || month > 12)
    throw new Error('month 必须是 1-12 的整数');
  return { year, month };
}

/** 查询本人某月的每日步数日历。 */
export async function getYundongCalendarStep(
  cred: WebCredential,
  params: YundongCalendarParams = {},
): Promise<YundongCalendarStepData> {
  const { year, month } = normalizeYearMonth(params);
  const data = await postJson<Raw>(cred, 'trpc/mark_server/GetCalendarStep', {
    req_type: 0,
    year,
    month,
    platform_id: PLATFORM_ID,
  });
  return mapCalendarStepData(data);
}

export interface YundongHonor {
  honorId: number;
  honorTime: number;
  days: number;
  image: string;
  honorText: string;
  received: boolean;
  bgImage: string;
}

export interface YundongCalendarSummary {
  targetStep: number;
  isMarkOldUser: boolean;
  continuousReachDays: number;
  lastUncompleteDate: string;
  continuousReachDaysAfterMarkup: number;
}

export interface YundongMarkGuide {
  expStatus: number;
  icon: string;
  wording: string;
  buttonWording: string;
}

export interface YundongWeeklyReport {
  show: boolean;
  statWeekTs: number;
}

export interface YundongSportCalendarPage {
  stepDatas: YundongStepDay[];
  honors: YundongHonor[];
  summary: YundongCalendarSummary | null;
  reachDays: number;
  receiveHonorsNum: number;
  markGuide: YundongMarkGuide | null;
  weeklyReport: YundongWeeklyReport | null;
}

/** 查询本人某月的运动日历（步数、称号、连续达标与周报入口）。 */
export async function getYundongSportCalendarPage(
  cred: WebCredential,
  params: YundongCalendarParams = {},
): Promise<YundongSportCalendarPage> {
  const { year, month } = normalizeYearMonth(params);
  const data = await postJson<Raw>(cred, 'trpc/mark_server/SportCalendarPage', {
    year,
    month,
    platform_id: PLATFORM_ID,
  });
  const summaryRaw = obj(data.summary);
  const markGuideRaw = obj(data.mark_guide);
  const weeklyRaw = obj(data.weekly_report);
  return {
    ...mapCalendarStepData(data),
    honors: arr(data.honors).map((value) => {
      const raw = obj(value) ?? {};
      return {
        honorId: num(raw.honor_id),
        honorTime: num(raw.honor_time),
        days: num(raw.days),
        image: str(raw.image),
        honorText: str(raw.honor_text),
        received: bool(raw.received),
        bgImage: str(raw.bg_image),
      };
    }),
    summary: summaryRaw
      ? {
          targetStep: num(summaryRaw.target_step),
          isMarkOldUser: bool(summaryRaw.is_mark_old_user),
          continuousReachDays: num(summaryRaw.continuous_reach_days),
          lastUncompleteDate: str(summaryRaw.last_uncomplete_date),
          continuousReachDaysAfterMarkup: num(summaryRaw.continuous_reach_days_after_markup),
        }
      : null,
    receiveHonorsNum: num(data.receive_honors_num),
    markGuide: markGuideRaw
      ? {
          expStatus: num(markGuideRaw.exp_status),
          icon: str(markGuideRaw.icon),
          wording: str(markGuideRaw.wording),
          buttonWording: str(markGuideRaw.button_wording),
        }
      : null,
    weeklyReport: weeklyRaw
      ? { show: bool(weeklyRaw.show), statWeekTs: num(weeklyRaw.stat_week_ts) }
      : null,
  };
}
