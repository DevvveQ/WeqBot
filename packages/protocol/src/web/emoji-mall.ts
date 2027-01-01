/**
 * QQ 表情商城（`zb.vip.qq.com/hybrid/emoticonmall`）web cgi。
 *
 * 抓包（2027-01-01，Android QQ 9.5.5）复原的添加免费表情包流程：
 *
 *   1. `POST /hybrid/emoticonmall/trpc`（`QcUserinfoServer.CheckUniItem`）校验商品
 *   2. `POST /srf/QC_MallChiefServer_MallChiefObj/getBatchItemList` 查商品详情
 *   3. `POST /srf/QC_UniBusinessLogicServer_UniBusinessLogicObj/uniSet` 领取 / 入库（写）
 *   4. `GET  /hybrid/emoticonmall/proxy/domain/g.vip.qq.com/emoji/getBqTabInfo` 查表情包状态
 *   5. `GET  /hybrid/emoticonmall/proxy/domain/g.vip.qq.com/emoji/bq_add` 加进表情面板（写）
 *
 * 鉴权同其他 `zb.vip.qq.com` web cgi：cookie（vip.qq.com 域）+ `g_tk = bkn(p_skey)`。
 * 抓包里的 WebView UA 与 `9.5.5` 版本号分别来自 {@link getDefaultAndroidIdentity}
 * 的 `webviewUa` / `qqVersion` / `qqFullVersion`。
 *
 * 写操作（`uniSet` / `bq_add`）不做自动重试：超时重放可能重复领取或重复添加。
 * 抓包里网页随后还会调起宿主 QQ 的本地 `setup` 安装资源，这一段是 QQ 内部通道，
 * 不在 HTTP 层，WeqBot 无法只靠 web cgi 复刻（服务端入库 / 添加已完成）。
 */

import { getDefaultAndroidIdentity } from './client-identity';
import { computeBkn, cookieHeader, WebAuthError, type WebCredential } from './credential';
import { WEB_READ_RETRY, WebRequestError, webRequestJson, type WebRetryPolicy } from './http';

const HOST = 'https://zb.vip.qq.com';
const REFERER = `${HOST}/hybrid/emoticonmall/home?_wwv=128`;
/** 表情商城商品分类 appId（抓包与 `uniSet` / `CheckUniItem` 一致）。 */
const EMOJI_APP_ID = 1;
/** 2 = Android（抓包 `platformId=2`）。 */
const ANDROID_PLATFORM_ID = 2;
/** 抓包入口来源标记 `formId=211`。 */
const DEFAULT_FORM_ID = 211;
/** 登录态失效的错误码，交给调用方换票。 */
const AUTH_CODES = new Set([-3000, -10000]);

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function numberValue(value: unknown, fallback = 0): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function stringValue(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function flagValue(value: unknown): boolean {
  return value === true || value === 1 || value === '1';
}

function requirePositiveInt(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} 必须是正整数，收到 ${String(value)}`);
  }
  return value;
}

/**
 * 校验外层 `{ ret, msg }` 包：非 0 时按登录态 / 业务错误抛出。
 * 没有 `ret` 字段（或为 null）视为通过，由调用方继续校验内部字段。
 */
function requireOuterOk(response: unknown, what: string): Record<string, unknown> {
  const outer = record(response);
  if (!outer) throw new Error(`${what}响应格式异常`);
  if (outer.ret !== undefined && outer.ret !== null) {
    const ret = numberValue(outer.ret, -1);
    if (ret !== 0) {
      const message = stringValue(outer.msg) || stringValue(outer.message) || `${what}失败`;
      if (AUTH_CODES.has(ret)) throw new WebAuthError(`${what}登录态失效：${message}`, ret);
      throw new Error(`${what}失败（${ret}）：${message}`);
    }
  }
  return outer;
}

interface EmojiMallRequestInit {
  method: 'GET' | 'POST';
  body?: string;
  /** 仅读请求带重试预算；写请求缺省单次发送。 */
  retry?: WebRetryPolicy;
  beforeSend?: () => void;
}

async function requestEmojiMall(
  cred: WebCredential,
  path: string,
  init: EmojiMallRequestInit,
): Promise<unknown> {
  const identity = getDefaultAndroidIdentity();
  const headers: Record<string, string> = {
    Accept: 'application/json, text/plain, */*',
    'User-Agent': identity.webviewUa,
    Referer: REFERER,
    // 手 Q WebView 为 hybrid 网关注入的路由头；缺少时 `/proxy/domain/...` 会返回 404。
    'qname-service': '390593:65536',
    'qname-space': 'Production',
  };
  if (init.method === 'POST') {
    headers['Content-Type'] = 'application/json';
    headers.Origin = HOST;
  }
  init.beforeSend?.();
  try {
    return await webRequestJson<unknown>(`${HOST}${path}`, {
      method: init.method,
      cookie: cookieHeader(cred),
      headers,
      ...(init.body !== undefined ? { body: init.body } : {}),
      ...(init.retry ? { retry: init.retry } : {}),
    });
  } catch (error) {
    if (error instanceof WebRequestError && (error.status === 401 || error.status === 403)) {
      throw new WebAuthError('表情商城登录态失效。', error.status);
    }
    throw error;
  }
}

function gtk(cred: WebCredential): number {
  return computeBkn(cred.pskey);
}

// ───────────────────────── getBatchItemList：表情包商品信息 ─────────────────────────

/** 表情商城商品（`getBatchItemList` 里表情分类 appId=1 的条目，已归一化）。 */
export interface EmojiMallItem {
  appId: number;
  itemId: number;
  name: string;
  /** 计费类型：1 = 免费（抓包免费包为 1，服务端字段名 `feeType`）。 */
  feeType: number;
  /** 商品图（200x200）。 */
  image: string;
  price: number;
  isOnShelf: boolean;
  isSetup: boolean;
  /** 有效天数（免费包抓包为 74400）。 */
  validDay: number;
  sourceId: number;
  mallName: string;
  mallUrl: string;
  productName: string;
  productIcon: string;
  limitFree: boolean;
}

function normalizeEmojiMallItem(appId: number, raw: Record<string, unknown>): EmojiMallItem | null {
  const itemId = numberValue(raw.itemId ?? raw.itemid, 0);
  if (itemId <= 0) return null;
  const extra = record(raw.extrainfo) ?? {};
  return {
    appId: numberValue(raw.appId ?? raw.appid, appId),
    itemId,
    name: stringValue(raw.name),
    feeType: numberValue(raw.feeType ?? raw.feetype, 0),
    image: stringValue(raw.image),
    price: numberValue(extra.price ?? raw.price, 0),
    isOnShelf: flagValue(extra.isOnShelf),
    isSetup: flagValue(raw.isSetup),
    validDay: numberValue(extra.validDay, 0),
    sourceId: numberValue(extra.sourceId, 0),
    mallName: stringValue(extra.mallname),
    mallUrl: stringValue(extra.mallurl),
    productName: stringValue(extra.productName),
    productIcon: stringValue(extra.productIcon),
    limitFree: flagValue(extra.limitFree),
  };
}

export interface GetEmojiMallItemsOptions {
  /** 商品分类 appId，缺省 1（表情）。 */
  appId?: number;
  beforeSend?: () => void;
}

/**
 * 批量查询表情商城商品（`getBatchItemList`）。
 *
 * 请求体 `{"mapAppItem":{"1":[...itemIds]}}`；回包按请求的 `itemIds` 顺序返回，
 * 服务端没给出的条目直接跳过（不返回半成品条目）。
 */
export async function getEmojiMallItems(
  cred: WebCredential,
  itemIds: number[],
  options: GetEmojiMallItemsOptions = {},
): Promise<EmojiMallItem[]> {
  if (!Array.isArray(itemIds) || itemIds.length === 0) {
    throw new Error('itemIds 不能为空');
  }
  for (const itemId of itemIds) requirePositiveInt(itemId, 'itemId');
  const appId = requirePositiveInt(options.appId ?? EMOJI_APP_ID, 'appId');
  const body = JSON.stringify({ mapAppItem: { [String(appId)]: itemIds } });
  const response = await requestEmojiMall(
    cred,
    `/srf/QC_MallChiefServer_MallChiefObj/getBatchItemList?g_tk=${gtk(cred)}`,
    { method: 'POST', body, retry: WEB_READ_RETRY, beforeSend: options.beforeSend },
  );
  const outer = requireOuterOk(response, '获取表情商城商品');
  const rsp = record(record(outer.data)?.rsp);
  if (!rsp) throw new Error('获取表情商城商品响应缺少 rsp');
  const ret = numberValue(rsp.ret, 0);
  if (ret !== 0) {
    const message = stringValue(rsp.errmsg) || '获取表情商城商品失败';
    if (AUTH_CODES.has(ret)) throw new WebAuthError(message, ret);
    throw new Error(`获取表情商城商品失败（${ret}）：${message}`);
  }
  const bucket = record(record(rsp.mapAppItemInfo)?.[String(appId)]);
  if (!bucket) return [];
  const items: EmojiMallItem[] = [];
  for (const itemId of itemIds) {
    const raw = record(bucket[String(itemId)]);
    if (!raw) continue;
    const item = normalizeEmojiMallItem(appId, raw);
    if (item) items.push(item);
  }
  return items;
}

// ───────────────────────── 添加到账号表情面板 ─────────────────────────

/** `getBqTabInfo` 的表情包状态。 */
export interface EmojiMallPackTabInfo {
  itemId: number;
  appId: string;
  feeType: number;
  price: number;
  providerId: number;
  productId: string;
  payToken: string;
  /** 原始数值：抓包免费包为 0，不影响 `bq_add` 成功。 */
  usable: number;
  tabStatus: number;
  days: number;
  freeExpireTime: number;
  url: string;
  /** 服务端说明，例如 `free: ok`。 */
  message: string;
}

/** `CheckUniItem`：添加前的商品校验（只读）。 */
async function checkEmojiMallItem(cred: WebCredential, itemId: number): Promise<void> {
  const identity = getDefaultAndroidIdentity();
  const body = JSON.stringify({
    proxy: 'QcUserinfoServer',
    command: 'CheckUniItem',
    data: {
      stLogin: { opplat: 2, qqVer: identity.qqFullVersion },
      rptItem: [{ appid: EMOJI_APP_ID, itemid: String(itemId) }],
      friendUin: 0,
    },
  });
  const response = await requestEmojiMall(cred, `/hybrid/emoticonmall/trpc?g_tk=${gtk(cred)}`, {
    method: 'POST',
    body,
    retry: WEB_READ_RETRY,
  });
  const outer = record(response);
  if (!outer) throw new Error('表情商城校验响应格式异常');
  const retCode = numberValue(outer.retCode ?? outer.ret, 0);
  if (retCode !== 0) {
    const message =
      stringValue(record(outer.error)?.message) || stringValue(outer.msg) || '表情商城校验失败';
    if (AUTH_CODES.has(retCode)) {
      throw new WebAuthError(`表情商城校验登录态失效：${message}`, retCode);
    }
    throw new Error(`表情商城校验失败（${retCode}）：${message}`);
  }
}

interface ClaimResult {
  ret: number;
  message: string;
  url: string;
}

/** `uniSet`：领取 / 入库表情包（写，不重试）。 */
async function claimEmojiMallPack(
  cred: WebCredential,
  itemId: number,
  beforeSend?: () => void,
): Promise<ClaimResult> {
  const uin = Number(cred.uin);
  if (!Number.isSafeInteger(uin) || uin <= 0) {
    throw new Error(`表情商城凭据 uin 非法：${cred.uin}`);
  }
  const identity = getDefaultAndroidIdentity();
  const body = JSON.stringify({
    stLogin: {
      iKeyType: 1,
      iOpplat: 2,
      lUin: uin,
      sClientIp: '',
      sClientVer: identity.qqVersion,
    },
    stUniBusinessItem: { appid: EMOJI_APP_ID, itemid: itemId, hashid: '' },
    stFont: { isWithTheme: 0, forbidThemeFont: 0 },
    stBubble: { deltype: 0 },
  });
  const response = await requestEmojiMall(
    cred,
    `/srf/QC_UniBusinessLogicServer_UniBusinessLogicObj/uniSet?g_tk=${gtk(cred)}`,
    { method: 'POST', body, beforeSend },
  );
  const outer = requireOuterOk(response, '领取表情商城商品');
  const rsp = record(record(outer.data)?.rsp);
  if (!rsp) throw new Error('领取表情商城商品响应缺少 rsp');
  const extraAid = record(rsp.extraAid) ?? {};
  return {
    ret: numberValue(rsp.ret, 0),
    message: stringValue(rsp.errmsg) || stringValue(rsp.msg) || stringValue(extraAid.errMsg) || '',
    url: stringValue(rsp.url),
  };
}

/** `getBqTabInfo`：查表情包状态与免费资格（只读）。 */
async function fetchEmojiMallPackTabInfo(
  cred: WebCredential,
  itemId: number,
  platformId: number,
): Promise<EmojiMallPackTabInfo> {
  const identity = getDefaultAndroidIdentity();
  const query = new URLSearchParams({
    tabId: String(itemId),
    uin: cred.uin,
    version: identity.qqVersion,
    platformId: String(platformId),
    g_tk: String(gtk(cred)),
  });
  const response = await requestEmojiMall(
    cred,
    `/hybrid/emoticonmall/proxy/domain/g.vip.qq.com/emoji/getBqTabInfo?${query.toString()}`,
    { method: 'GET', retry: WEB_READ_RETRY },
  );
  const outer = requireOuterOk(response, '获取表情包状态');
  const data = record(outer.data);
  if (!data) throw new Error('获取表情包状态响应缺少 data');
  return {
    itemId: numberValue(data.id, itemId),
    appId: stringValue(data.appid),
    feeType: numberValue(data.feeType, 0),
    price: numberValue(data.price, 0),
    providerId: numberValue(data.providerid, 0),
    productId: stringValue(data.productId),
    payToken: stringValue(data.payToken),
    usable: numberValue(data.usable, 0),
    tabStatus: numberValue(data.tabStatus, 0),
    days: numberValue(data.days, 0),
    freeExpireTime: numberValue(data.freeExpireTime, 0),
    url: stringValue(data.url),
    message: stringValue(data.msg),
  };
}

/** `bq_add`：把表情包加进表情面板（写，不重试）。业务失败按返回值给出。 */
async function requestAddEmojiPack(
  cred: WebCredential,
  itemId: number,
  platformId: number,
  formId: number,
  beforeSend?: () => void,
): Promise<{ ret: number; message: string; url: string }> {
  const query = new URLSearchParams({
    itemId: String(itemId),
    platformId: String(platformId),
    formId: String(formId),
    g_tk: String(gtk(cred)),
  });
  const response = await requestEmojiMall(
    cred,
    `/hybrid/emoticonmall/proxy/domain/g.vip.qq.com/emoji/bq_add?${query.toString()}`,
    { method: 'GET', beforeSend },
  );
  const outer = record(response);
  if (!outer) throw new Error('添加表情包响应格式异常');
  const ret = numberValue(outer.ret, -1);
  const message = stringValue(outer.msg);
  if (ret !== 0 && AUTH_CODES.has(ret)) {
    throw new WebAuthError(`添加表情包登录态失效：${message || ret}`, ret);
  }
  return {
    ret,
    message,
    url: stringValue(record(outer.data)?.url),
  };
}

/** 表情包当前是否因付费 / 会员权益不可直接领取；返回给调用方的明确原因。 */
function mallTabBlockedReason(tab: EmojiMallPackTabInfo): string {
  switch (tab.feeType) {
    case 2:
      return '付费表情包，请在手机 QQ 表情商城购买后添加';
    case 4:
      return 'VIP 专属表情包，请在手机 QQ 开通 VIP 后添加';
    case 5:
      return 'SVIP 专属表情包，请在手机 QQ 开通 SVIP 后添加';
    default:
      break;
  }
  if (tab.price > 0) {
    return `付费表情包（${tab.price}），请在手机 QQ 表情商城购买后添加`;
  }
  return '';
}

export interface AddEmojiMallPackOptions {
  /** 表情包 id（`itemId` / `tabId`）。 */
  itemId: number;
  /** 平台 id，缺省 2（Android）。 */
  platformId?: number;
  /** 来源入口标记，缺省 211（抓包值）。 */
  formId?: number;
  /** 每次写请求前调用（WeQ 可用来记审计）；抛错时不会发送该写请求。 */
  beforeSend?: () => void;
}

export interface AddEmojiMallPackResult {
  /** `bq_add` 的 `ret === 0` 才算成功。 */
  ok: boolean;
  itemId: number;
  /** 业务失败发生在哪一步；成功时不带。`check` = 领取前的商品状态校验。 */
  stage?: 'check' | 'claim' | 'add';
  ret: number;
  message: string;
  url: string;
  /** 已读取到的表情包状态，便于调用方判断免费 / 付费。 */
  tabInfo?: EmojiMallPackTabInfo;
}

/**
 * 把表情商城表情包添加到当前账号的表情面板。
 *
 * 顺序：`CheckUniItem`（读）→ `getBqTabInfo`（读，先判定付费 / 会员门槛）→
 * `uniSet`（写，领取 / 入库）→ `bq_add`（写，添加到表情面板）。
 * 付费 / VIP / SVIP 表情包在写请求前直接返回明确原因，不再白跑 `uniSet`；
 * 写请求不做网络重试。`uniSet` / `bq_add` 返回的业务失败不抛异常，而是用
 * `{ ok: false, stage, ret, message }` 返回，调用方可据 `stage` 区分环节。
 */
export async function addEmojiMallPack(
  cred: WebCredential,
  options: AddEmojiMallPackOptions,
): Promise<AddEmojiMallPackResult> {
  const itemId = requirePositiveInt(options.itemId, 'itemId');
  const platformId = requirePositiveInt(options.platformId ?? ANDROID_PLATFORM_ID, 'platformId');
  const formId = requirePositiveInt(options.formId ?? DEFAULT_FORM_ID, 'formId');
  const beforeSend = options.beforeSend;

  await checkEmojiMallItem(cred, itemId);

  const tabInfo = await fetchEmojiMallPackTabInfo(cred, itemId, platformId);
  const blocked = mallTabBlockedReason(tabInfo);
  if (blocked) {
    return {
      ok: false,
      itemId,
      stage: 'check',
      ret: 0,
      message: blocked,
      url: tabInfo.url,
      tabInfo,
    };
  }

  const claim = await claimEmojiMallPack(cred, itemId, beforeSend);
  if (claim.ret !== 0) {
    return {
      ok: false,
      itemId,
      stage: 'claim',
      ret: claim.ret,
      message: claim.message || `领取表情商城商品失败（错误码 ${claim.ret}）`,
      url: claim.url,
      tabInfo,
    };
  }

  const added = await requestAddEmojiPack(cred, itemId, platformId, formId, beforeSend);
  if (added.ret !== 0) {
    return {
      ok: false,
      itemId,
      stage: 'add',
      ret: added.ret,
      message: added.message || `添加表情包失败（错误码 ${added.ret}）`,
      url: added.url,
      tabInfo,
    };
  }
  return {
    ok: true,
    itemId,
    ret: added.ret,
    message: added.message,
    url: added.url,
    tabInfo,
  };
}
