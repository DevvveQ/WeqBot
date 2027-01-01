/**
 * 群幸运字符 — `qun.qq.com/cgi-bin/group_lucky_word/*`。
 *
 * 四个 cgi：
 *   - `word_list`  分页读取群内已抽取的幸运字符，带当前默认字符与点亮进度；
 *   - `equip`      把某个已抽取的幸运字符设为群默认；
 *   - `draw_lottery` 抽取一个新的幸运字符；
 *   - `setting`    启用 / 关闭群幸运字符功能（`cmd` 1 / 2）。
 *
 * 认证：`bkn = bkn(skey)`（URL 查询参数），cookie 需同时带 `qun.qq.com` 的 `p_skey` 与全局 `skey`
 * （实测仅带 `p_skey` 服务端返 41 `cookie has not skey`，`bkn` 按 `p_skey` 计算返 41 `bkn auth fail`）。
 * `word_list` 在功能未开启时不返回列表，只回 `is_lucky_word_closed: true` 与
 * `member_privilege`，所以「未开启」是正常状态而不是错误。
 *
 * 图片地址规则：`<url_prefix>/<word_id>/pic-<n>.png`，n 从 0（未点亮）到
 * `char_count`（全部点亮）。缺词或超出字符数时 CDN 回 302，不是 404。
 */

import { computeBkn, cookieHeader, WebAuthError, type WebCredential } from './credential';
import { WEB_READ_RETRY, webRequestJson } from './http';
import { isLuckyWordDailyLimitMessage, LUCKY_WORD_DAILY_LIMIT_MESSAGE } from './lucky-word-limit';

/** 幸运字符图片 CDN 前缀；回包里的 `url_prefix` 缺失时用它。 */
export const GROUP_LUCKY_WORD_IMAGE_PREFIX = 'https://tianquan.gtimg.cn/groupluckyword/item';

/** 当前账号不是群主或管理员，无法操作群幸运字符时展示的提示。 */
export const GROUP_LUCKY_WORD_PERMISSION_MESSAGE = '仅群主或管理员可以操作群幸运字符。';

/** 账号在群内被禁言时抽取幸运字符的提示。 */
export const GROUP_LUCKY_WORD_SHUTUP_MESSAGE = '禁言期间无法抽取';

/** 群人数档位对应的点亮规则。 */
export interface GroupLuckyWordLightUpConfig {
  /** 该档位最小群成员数（含）。 */
  memberMinCount: number;
  /** 该档位最大群成员数（含）。 */
  memberMaxCount: number;
  /** 点亮一个字需要的群消息数。 */
  chatCountPerChar: number;
  /** 每天最多计入的消息数。 */
  maxChatCountPerDay: number;
}

/** 幸运字符本身（名称 / 含义 / 字符数）。 */
export interface GroupLuckyWordInfo {
  /** 幸运字符 id，图片路径用它；字符串是服务端的原始形态。 */
  wordId: string;
  /** 字符数；图片索引最大值为它（含 0 是未点亮）。 */
  charCount: number;
  /** 名称，如 `ice cream`。 */
  wording: string;
  /** 含义说明。 */
  desc: string;
  /** 图片前缀，通常是 {@link GROUP_LUCKY_WORD_IMAGE_PREFIX}。 */
  imagePrefix: string;
  /** 物料修改时间（unix 秒）。 */
  mtime: number;
  chargeType: number;
}

/** 一个词当前的点亮进度。 */
export interface GroupLuckyWordLightUp {
  /** 已点亮的字符数。 */
  litCharCount: number;
  /** 当前字符已累计的群消息数。 */
  currentCharChatCount: number;
  /** 累计计入的群消息数。 */
  totalChatCount: number;
  /** 最后一次计入消息的时间（unix 秒，0 = 无）。 */
  lastChatTime: number;
  /** 第一次计入消息的时间（unix 秒，0 = 无）。 */
  firstChatTime: number;
  /** 全部点亮的时间（unix 秒，0 = 未全部点亮）。 */
  lightUpAllTime: number;
}

/** 词表里的一项。 */
export interface GroupLuckyWordEntry {
  word: GroupLuckyWordInfo;
  lightUp: GroupLuckyWordLightUp;
  /** 群人数档位规则（回包 `light_up_cfgs`）；缺省为空数组。 */
  lightUpConfigs: GroupLuckyWordLightUpConfig[];
}

/** 当前装备（群默认）的幸运字符。 */
export interface GroupLuckyWordEquipped extends GroupLuckyWordEntry {
  /** 抽取记录里的成员 QQ 号。 */
  chosenUin: string;
  /** 抽取记录里的成员昵称。 */
  chosenNick: string;
  /** 抽取时间（unix 秒）。 */
  chosenTime: number;
  /** 当前群人数档位对应的规则（回包 `light_up_cfg`）。 */
  lightUpConfig: GroupLuckyWordLightUpConfig | null;
}

/**
 * `word_list` 的一页。
 *
 * `closed = true` 表示这个群还没启用幸运字符功能；此时 `words` 必然为空，
 * `equipped` 为 null，但 `memberPrivilege` 仍有值。
 */
export interface GroupLuckyWordPage {
  equipped: GroupLuckyWordEquipped | null;
  words: GroupLuckyWordEntry[];
  /** 下一页起点；`0` 表示没有更多。 */
  nextPos: number;
  closed: boolean;
  /** 当前账号在这个群的权限档位，服务端原值。 */
  memberPrivilege: number;
}

/**
 * 抽取结果：新词 + 抽取者。
 *
 * 没抽中或今日次数已用完属于正常结果，不抛错；此时 `word` 为 `null`。
 */
export interface GroupLuckyWordDrawResult {
  word: GroupLuckyWordInfo | null;
  chosenUin: string;
  chosenNick: string;
  chosenTime: number;
  /** 今日抽取次数已用完，本次没有消耗次数。 */
  limitReached: boolean;
}

interface RawLightUpConfig {
  group_member_min_count?: number | null;
  group_member_max_count?: number | null;
  chat_count_per_char?: number | null;
  max_chat_count_per_day?: number | null;
}

interface RawWordInfo {
  word_id?: string | number | null;
  char_count?: number | null;
  wording?: string | null;
  word_desc?: string | null;
  url_prefix?: string | null;
  mtime?: string | number | null;
  charge_type?: number | null;
  light_up_cfgs?: RawLightUpConfig[] | null;
}

interface RawLightUpInfo {
  light_up_char_count?: number | null;
  cur_char_chat_count?: number | null;
  total_chat_count?: number | null;
  last_chat_time?: number | null;
  first_chat_time?: number | null;
  light_up_all_time?: number | null;
}

interface RawWordEntry {
  word_info?: RawWordInfo | null;
  light_up_info?: RawLightUpInfo | null;
}

interface RawEquipInfo extends RawWordEntry {
  light_up_cfg?: RawLightUpConfig | null;
  chosen_uin?: string | number | null;
  chosen_time?: number | null;
  chosen_nick?: string | null;
}

interface RawCallResult {
  retcode?: number;
  retmsg?: string;
  msg?: string;
  data?: Record<string, unknown> | null;
}

interface RawWordListRet extends RawCallResult {
  data?: {
    equip_info?: RawEquipInfo | null;
    word_list?: Array<RawWordEntry | null> | null;
    next_pos?: number | null;
    is_lucky_word_closed?: boolean | null;
    member_privilege?: number | null;
  } | null;
}

interface RawDrawRet extends RawCallResult {
  data?: { word_info?: RawEquipInfo | null } | null;
}

/** 业务错误：`retcode` 原样保留，调用方可以按码区分权限 / 次数用完等。 */
export class GroupLuckyWordError extends Error {
  constructor(
    message: string,
    readonly retcode?: number,
    readonly kind?: 'daily-limit' | 'permission' | 'shutup',
  ) {
    super(message);
    this.name = 'GroupLuckyWordError';
  }
}

/** 服务端用 41 / -3000 / -10000 表示票据或登录失效，值得换票重试。 */
function authRetcode(code: number | undefined): boolean {
  return code === 41 || code === -3000 || code === -10000;
}

/** QQ 对非群主 / 管理员操作返回 `user auth unpass`。 */
function isPermissionMessage(message: string): boolean {
  return /user\s+auth\s+unpass/i.test(message);
}

/** 账号在群内被禁言时，QQ 抽字符返回 `in shutup time`。 */
function isShutupMessage(message: string): boolean {
  return /in\s+shutup\s+time/i.test(message);
}

function ensureOk(ret: RawCallResult, action: string): void {
  const code = ret.retcode ?? 0;
  if (code === 0) return;
  const message = ret.retmsg ?? ret.msg ?? '';
  const kind = isLuckyWordDailyLimitMessage(message)
    ? 'daily-limit'
    : isPermissionMessage(message)
      ? 'permission'
      : isShutupMessage(message)
        ? 'shutup'
        : undefined;
  const detail =
    kind === 'daily-limit'
      ? LUCKY_WORD_DAILY_LIMIT_MESSAGE
      : kind === 'permission'
        ? GROUP_LUCKY_WORD_PERMISSION_MESSAGE
        : kind === 'shutup'
          ? GROUP_LUCKY_WORD_SHUTUP_MESSAGE
          : message
            ? `${action}失败：${message}`
            : `${action}失败（返回码 ${code}）`;
  if (authRetcode(code)) throw new WebAuthError(detail, code);
  throw new GroupLuckyWordError(detail, code, kind);
}

function num(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function mapWordInfo(raw: RawWordInfo | null | undefined): GroupLuckyWordInfo {
  return {
    wordId: raw?.word_id == null ? '' : String(raw.word_id),
    charCount: Math.max(0, Math.trunc(num(raw?.char_count))),
    wording: raw?.wording ?? '',
    desc: raw?.word_desc ?? '',
    imagePrefix: raw?.url_prefix?.trim() || GROUP_LUCKY_WORD_IMAGE_PREFIX,
    mtime: num(raw?.mtime),
    chargeType: num(raw?.charge_type),
  };
}

function mapLightUp(raw: RawLightUpInfo | null | undefined): GroupLuckyWordLightUp {
  return {
    litCharCount: Math.max(0, Math.trunc(num(raw?.light_up_char_count))),
    currentCharChatCount: num(raw?.cur_char_chat_count),
    totalChatCount: num(raw?.total_chat_count),
    lastChatTime: num(raw?.last_chat_time),
    firstChatTime: num(raw?.first_chat_time),
    lightUpAllTime: num(raw?.light_up_all_time),
  };
}

function mapConfig(raw: RawLightUpConfig | null | undefined): GroupLuckyWordLightUpConfig {
  return {
    memberMinCount: num(raw?.group_member_min_count),
    memberMaxCount: num(raw?.group_member_max_count),
    chatCountPerChar: num(raw?.chat_count_per_char),
    maxChatCountPerDay: num(raw?.max_chat_count_per_day),
  };
}

/** 纯映射，便于单测；缺字段按 0 / 空串处理，不猜文案。 */
export function mapGroupLuckyWordEntry(raw: RawWordEntry | null | undefined): GroupLuckyWordEntry {
  const configs = raw?.word_info?.light_up_cfgs;
  return {
    word: mapWordInfo(raw?.word_info),
    lightUp: mapLightUp(raw?.light_up_info),
    lightUpConfigs: Array.isArray(configs) ? configs.map(mapConfig) : [],
  };
}

/** 当前装备词；字段缺失（功能未开启）时返回 null。 */
export function mapGroupLuckyWordEquipped(
  raw: RawEquipInfo | null | undefined,
): GroupLuckyWordEquipped | null {
  if (!raw?.word_info?.word_id) return null;
  return {
    ...mapGroupLuckyWordEntry(raw),
    chosenUin: raw.chosen_uin == null ? '' : String(raw.chosen_uin),
    chosenNick: raw.chosen_nick ?? '',
    chosenTime: num(raw.chosen_time),
    lightUpConfig: raw.light_up_cfg ? mapConfig(raw.light_up_cfg) : null,
  };
}

/** 图片地址；`index` 从 0（未点亮）到 `charCount`（全部点亮）。 */
export function groupLuckyWordImageUrl(imagePrefix: string, wordId: string, index: number): string {
  const prefix = (imagePrefix || GROUP_LUCKY_WORD_IMAGE_PREFIX).replace(/\/+$/, '');
  const safeIndex = Math.max(0, Math.trunc(index));
  return `${prefix}/${encodeURIComponent(wordId)}/pic-${safeIndex}.png`;
}

function groupCodeValue(groupCode: string): number | string {
  const text = String(groupCode ?? '').trim();
  if (!/^[1-9]\d{0,19}$/.test(text)) throw new Error('群号无效');
  const value = Number(text);
  return Number.isSafeInteger(value) ? value : text;
}

const QUN_REFERER = 'https://qun.qq.com/';

function jsonHeaders(): Record<string, string> {
  return { 'Content-Type': 'application/json', Referer: QUN_REFERER };
}

async function postLuckyWord<T extends RawCallResult>(
  cred: WebCredential,
  endpoint: string,
  body: Record<string, unknown>,
  action: string,
  retry: boolean,
): Promise<T> {
  if (!cred.skey) throw new WebAuthError(`${action}失败：缺少全局 skey`, 41);
  const bkn = computeBkn(cred.skey);
  const url = `https://qun.qq.com/cgi-bin/group_lucky_word/${endpoint}?bkn=${bkn}`;
  const ret = await webRequestJson<T>(url, {
    method: 'POST',
    cookie: cookieHeader(cred),
    body: JSON.stringify(body),
    headers: jsonHeaders(),
    ...(retry ? { retry: WEB_READ_RETRY } : {}),
  });
  ensureOk(ret, action);
  return ret;
}

export interface FetchGroupLuckyWordListParams {
  groupCode: string;
  /** 起点，首页传 0；续页传上一次的 `nextPos`。 */
  start?: number;
  /** 每页条数，默认 20。 */
  limit?: number;
}

/**
 * 读取群幸运字符列表（含当前默认字符与点亮进度）。
 *
 * 功能未开启时返回 `{ closed: true, words: [] }`，不抛错。
 */
export async function fetchGroupLuckyWordList(
  cred: WebCredential,
  params: FetchGroupLuckyWordListParams,
): Promise<GroupLuckyWordPage> {
  const start = Math.max(0, Math.trunc(params.start ?? 0));
  const limit = Math.min(100, Math.max(1, Math.trunc(params.limit ?? 20)));
  const ret = await postLuckyWord<RawWordListRet>(
    cred,
    'word_list',
    {
      group_code: groupCodeValue(params.groupCode),
      start,
      limit,
      need_equip_info: true,
    },
    '读取群幸运字符',
    true,
  );

  const data = ret.data;
  if (!data || typeof data !== 'object') throw new Error('群幸运字符响应缺少数据');

  const equipped = mapGroupLuckyWordEquipped(data.equip_info);
  const closed = data.is_lucky_word_closed === true;
  // 群还没抽到幸运字符时，QQ 会省略 word_list。
  if (closed || data.word_list == null) {
    return {
      equipped,
      words: [],
      nextPos: 0,
      closed,
      memberPrivilege: num(data.member_privilege),
    };
  }

  if (!Array.isArray(data.word_list)) throw new Error('群幸运字符响应列表格式异常');
  return {
    equipped,
    words: data.word_list
      .filter((entry): entry is RawWordEntry => Boolean(entry?.word_info))
      .map(mapGroupLuckyWordEntry),
    nextPos: Math.max(0, Math.trunc(num(data.next_pos))),
    closed: false,
    memberPrivilege: num(data.member_privilege),
  };
}

/**
 * 把群默认幸运字符切换为已抽取的某个字符。写操作，不自动重放。
 *
 * 非群主 / 管理员时与其他写操作一致，抛出 `GroupLuckyWordError(kind: 'permission')`。
 */
export async function equipGroupLuckyWord(
  cred: WebCredential,
  groupCode: string,
  wordId: string,
): Promise<void> {
  const id = String(wordId ?? '').trim();
  if (!id) throw new Error('幸运字符标识不能为空');
  await postLuckyWord(
    cred,
    'equip',
    { group_code: groupCodeValue(groupCode), word_id: id },
    '切换群幸运字符',
    false,
  );
}

/** 抽取一个新的群幸运字符。写操作，不自动重放。 */
export async function drawGroupLuckyWord(
  cred: WebCredential,
  groupCode: string,
): Promise<GroupLuckyWordDrawResult> {
  let ret: RawDrawRet;
  try {
    ret = await postLuckyWord<RawDrawRet>(
      cred,
      'draw_lottery',
      { group_code: groupCodeValue(groupCode) },
      '抽取群幸运字符',
      false,
    );
  } catch (error) {
    if (error instanceof GroupLuckyWordError && error.kind === 'daily-limit')
      return { word: null, chosenUin: '', chosenNick: '', chosenTime: 0, limitReached: true };
    throw error;
  }
  const raw = ret.data?.word_info;
  if (!raw?.word_info?.word_id)
    return { word: null, chosenUin: '', chosenNick: '', chosenTime: 0, limitReached: false };
  return {
    word: mapWordInfo(raw.word_info),
    chosenUin: raw.chosen_uin == null ? '' : String(raw.chosen_uin),
    chosenNick: raw.chosen_nick ?? '',
    chosenTime: num(raw.chosen_time),
    limitReached: false,
  };
}

/** 启用 / 关闭群幸运字符功能。写操作，不自动重放。 */
export async function setGroupLuckyWordEnabled(
  cred: WebCredential,
  groupCode: string,
  enabled = true,
): Promise<void> {
  await postLuckyWord(
    cred,
    'setting',
    { group_code: groupCodeValue(groupCode), cmd: enabled ? 1 : 2 },
    enabled ? '启用群幸运字符' : '关闭群幸运字符',
    false,
  );
}
