/** 私聊幸运字符。OIDB 的 bytes 是 Base64，活动图鉴使用普通 JSON。 */
import { computeBkn, cookieHeader, type WebCredential } from './credential';
import { WEB_READ_RETRY, webRequestJson } from './http';
import { isLuckyWordDailyLimitMessage, LUCKY_WORD_DAILY_LIMIT_MESSAGE } from './lucky-word-limit';

const origin = 'https://ti.qq.com';
const catalogPath = '/trpc-proxy/qqva/qc_luckyword_server/qc_luckyword_server/getWordModList';
type Operation = '0xdd0' | '0xdd1' | '0xdd3' | 'catalog';

interface Status {
  ErrorCode?: number;
  ActionStatus?: string;
  ErrorInfo?: string;
  retCode?: number;
  error?: string;
}

export class FriendLuckyWordError extends Error {
  constructor(
    message: string,
    readonly kind?: 'daily-limit',
  ) {
    super(message);
    this.name = 'FriendLuckyWordError';
  }
}

async function request<T>(cred: WebCredential, friend: string, op: Operation, body: object) {
  if (!/^[1-9]\d{4,11}$/.test(friend) || friend === cred.uin) throw new Error('请选择好友');
  const path =
    op === 'catalog'
      ? `${catalogPath}?`
      : `/interactive_logo/word/proxy/domain/oidb.tim.qq.com/v3/oidbinterface/oidb_${op}_0?sdkappid=39998&actype=2&`;
  // 两组接口都用 ti.qq.com 的 p_skey。
  const data = await webRequestJson<T & Status>(`${origin}${path}bkn=${computeBkn(cred.pskey)}`, {
    method: 'POST',
    cookie: cookieHeader(cred),
    headers: {
      'Content-Type': 'application/json',
      Origin: origin,
      Referer: `${origin}/interactive_logo/word?target_uin=${friend}`,
      'X-Requested-With': 'com.tencent.mobileqq',
    },
    body: JSON.stringify(body),
    retry: op === 'catalog' || op === '0xdd3' ? WEB_READ_RETRY : undefined,
  });
  if (op === 'catalog' ? data.retCode !== 0 : data.ErrorCode !== 0 || data.ActionStatus !== 'OK') {
    const message = data.ErrorInfo || data.error || '幸运字符请求失败，请刷新后核对';
    const kind = isLuckyWordDailyLimitMessage(message) ? 'daily-limit' : undefined;
    throw new FriendLuckyWordError(
      kind === 'daily-limit' ? LUCKY_WORD_DAILY_LIMIT_MESSAGE : message,
      kind,
    );
  }
  return data;
}

interface Quota {
  uint64_uin: number | string;
  uint32_can_get_card_count?: number;
}
interface Card {
  msg_specialword_attr?: {
    bytes_card_id?: string;
    msg_min_special_word_card_get_info?: Quota;
    msg_max_special_word_card_get_info?: Quota;
  };
  msg_specialword_res?: { bytes_word?: string; bytes_static_url?: string; bytes_gray_url?: string };
}
interface Library {
  msg_cur_specialword_cardInfo?: Card;
  rpt_msg_specialword_cardInfo?: Card[];
  uint32_is_over?: number;
  uint32_next_start_idx?: number;
}

function decode(value?: string) {
  return Buffer.from(value ?? '', 'base64').toString('utf8');
}
function imageUrl(value = '') {
  return /^https?:\/\/(?:static-res\.qq\.com|sqimg\.qq\.com|tianquan\.gtimg\.cn|qq-web\.cdn-go\.cn)\//i.test(
    value,
  )
    ? value.replace(/^http:/i, 'https:')
    : '';
}
function cardInfo(card?: Card) {
  const id = decode(card?.msg_specialword_attr?.bytes_card_id);
  const res = card?.msg_specialword_res;
  return /^\d+$/.test(id)
    ? {
        id,
        name: decode(res?.bytes_word) || `#${id}`,
        image: imageUrl(decode(res?.bytes_static_url || res?.bytes_gray_url)),
      }
    : null;
}

export async function fetchFriendLuckyWords(cred: WebCredential, friend: string) {
  const cards = new Map<string, NonNullable<ReturnType<typeof cardInfo>>>();
  let first: Library | undefined;
  let start = 0;
  for (let page = 0; page < 10; page++) {
    const data = await request<{
      rpt_msg_get_specialwordlist_rsp?: {
        uint64_frd_uin: number | string;
        msg_specialword_frdInfo?: Library;
      }[];
    }>(cred, friend, '0xdd3', {
      rpt_uint64_frd_uin: [Number(friend)],
      uint32_check_recentchat_timespan: 7,
      uint32_req_pic_type: 1,
      uint32_start_idx: start,
      uint32_req_count: 149,
    });
    const info = data.rpt_msg_get_specialwordlist_rsp?.find(
      (row) => String(row.uint64_frd_uin) === friend,
    )?.msg_specialword_frdInfo;
    if (!info) throw new Error('未返回该好友的幸运字符库');
    first ??= info;
    for (const raw of info.rpt_msg_specialword_cardInfo ?? []) {
      const card = cardInfo(raw);
      if (card) cards.set(card.id, card);
    }
    const next = info.uint32_next_start_idx ?? 0;
    if (info.uint32_is_over || !next) {
      const attr = first.msg_cur_specialword_cardInfo?.msg_specialword_attr;
      const quotas = [
        attr?.msg_min_special_word_card_get_info,
        attr?.msg_max_special_word_card_get_info,
      ];
      const remaining = (uin: string) =>
        quotas.find((q) => String(q?.uint64_uin) === uin)?.uint32_can_get_card_count ?? null;
      const current = cardInfo(first.msg_cur_specialword_cardInfo);
      if (current && !cards.has(current.id)) cards.set(current.id, current);
      return {
        cards: [...cards.values()],
        currentId: current?.id ?? null,
        remaining: remaining(cred.uin),
        friendRemaining: remaining(friend),
      };
    }
    if (next <= start) break;
    start = next;
  }
  throw new Error('幸运字符库分页异常，请刷新');
}

export async function equipFriendLuckyWord(cred: WebCredential, friend: string, id: string) {
  if (!/^\d{1,12}$/.test(id)) throw new Error('幸运字符编号无效');
  await request(cred, friend, '0xdd1', {
    uin: Number(cred.uin),
    frd_uin: Number(friend),
    card_id: Buffer.from(id).toString('base64'),
  });
}

export async function drawFriendLuckyWord(cred: WebCredential, friend: string) {
  let data: {
    card_id?: string;
    card_word?: string;
    card_url?: string;
    rpt_wording?: string[];
  };
  try {
    data = await request(cred, friend, '0xdd0', {
      uin: Number(cred.uin),
      frd_uin: Number(friend),
    });
  } catch (error) {
    if (error instanceof FriendLuckyWordError && error.kind === 'daily-limit')
      return { card: null, description: LUCKY_WORD_DAILY_LIMIT_MESSAGE, limitReached: true };
    throw error;
  }
  const id = decode(data.card_id);
  const name = decode(data.card_word);
  const description = data.rpt_wording?.map(decode).join(' ') ?? '';
  if (id === '900001' || name === 'null') return { card: null, description, limitReached: false };
  if (!/^\d+$/.test(id) || !name) throw new Error('抽取结果未知，请刷新字符库核对');
  return {
    card: { id, name, image: imageUrl(decode(data.card_url)) },
    description,
    limitReached: false,
  };
}

interface Module {
  cname: string;
  extModParams?: { actname?: string };
  vitem?: {
    itemId: number | string;
    name: string;
    image?: string;
    extraappinfo?: { desc?: string; specialType?: number };
  }[];
}
export async function fetchFriendLuckyWordCatalog(cred: WebCredential, friend: string) {
  const data = await request<{ response?: { modData?: Module[] } }>(cred, friend, 'catalog', {
    req: { appid: 43, frienduin: Number(friend), mParams: {} },
    options: {
      context: { businessType: 'friend_lucky_word' },
      naming: { namespace: 'Production', env: 'formal' },
    },
  });
  if (!data.response) throw new Error('未返回幸运字符图鉴');
  return (data.response.modData ?? []).map((m) => ({
    id: m.cname,
    title: m.extModParams?.actname || m.cname,
    items: (m.vitem ?? []).map((item) => ({
      id: String(item.itemId),
      name: item.name,
      image: imageUrl(item.image),
      description: item.extraappinfo?.desc ?? '',
      rare: item.extraappinfo?.specialType === 1,
    })),
  }));
}
