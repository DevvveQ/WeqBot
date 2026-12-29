/**
 * OIDB 0xfd4_1 —— 好友列表分页。
 *
 * 搬运自 SnowLuma `packages/protocol/src/oidb-services/contacts/fetch-friend-list-page.ts`
 * （2026-11-13），改为 WeqBot 的 `message()` schema 写法。
 *
 * 一次只取一页：服务端用不透明 cookie 分页，首页不传 cookie，直到回包不再给
 * cookie 为止。好友的昵称 / 备注 / 签名等都在 `additional[].layer1` 的
 * 属性表里（code → 值），用 {@link decodePublicProfile} 解。
 *
 * 签名：0xfd4_1 在 WeQ 的 SIGN_RULES 里是 `non-linux`（Linux 不签、Windows /
 * macOS 签），来自 WeQ 自己的探测记录；**三端待复核**。
 */

import {
  decode,
  extractUnknownFields,
  mergeUnmapped,
  message,
  type UnmappedFields,
} from '../../protobuf';
import { invokeOidb, type OidbSpec } from '../invoke';
import { toInt } from '../shared';
import type { OidbNative } from '../../transport';
import {
  decodePublicProfile,
  PUBLIC_PROFILE_KEYS,
  type PublicProfileFields,
} from './public-profile';
import {
  decodeFriendMetrics,
  encodeFriendNumberBodyItem,
  FRIEND_LIST_RAW_ADDITIONAL,
  FRIEND_LIST_RAW_BODY_ITEM,
  friendMetricBodyItems,
  type FriendExtMetrics,
} from './friend-metrics';

const FRIEND_NUMBER_PROPERTY = message([
  { name: 'key', tag: 1, type: 'uint32' },
  { name: 'value', tag: 2, type: 'int32' },
]);

const FRIEND_PROPERTY = message([
  { name: 'code', tag: 1, type: 'uint32' },
  { name: 'value', tag: 2, type: 'bytes' },
]);

const FRIEND_LAYER1 = message([
  { name: 'numberProperties', tag: 1, type: FRIEND_NUMBER_PROPERTY, repeated: true },
  { name: 'properties', tag: 2, type: FRIEND_PROPERTY, repeated: true },
]);

const FRIEND_ADDITIONAL = message([
  { name: 'type', tag: 1, type: 'uint32' },
  { name: 'layer1', tag: 2, type: FRIEND_LAYER1 },
]);

const FRIEND = message([
  { name: 'uid', tag: 1, type: 'string' },
  { name: 'customGroup', tag: 2, type: 'uint32' },
  { name: 'uin', tag: 3, type: 'uint32' },
  { name: 'additional', tag: 10001, type: FRIEND_ADDITIONAL, repeated: true },
]);

const FRIEND_CATEGORY = message([
  { name: 'categoryId', tag: 1, type: 'uint32' },
  { name: 'categoryName', tag: 2, type: 'string' },
  { name: 'memberCount', tag: 3, type: 'uint32' },
  { name: 'sortId', tag: 4, type: 'uint32' },
]);

const FRIEND_LIST_NUMBERS = message([{ name: 'numbers', tag: 1, type: 'uint32', repeated: true }]);

const FRIEND_LIST_BODY_ITEM = message([
  { name: 'type', tag: 1, type: 'uint32' },
  { name: 'number', tag: 2, type: FRIEND_LIST_NUMBERS },
]);

const FRIEND_LIST_REQ = message([
  { name: 'friendCount', tag: 2, type: 'uint32' },
  { name: 'field4', tag: 4, type: 'uint32' },
  { name: 'cookie', tag: 5, type: 'bytes' },
  { name: 'field6', tag: 6, type: 'uint32' },
  { name: 'field7', tag: 7, type: 'uint32' },
  { name: 'body', tag: 10001, type: FRIEND_LIST_BODY_ITEM, repeated: true },
  { name: 'field10002', tag: 10002, type: 'uint32', repeated: true },
  { name: 'field10003', tag: 10003, type: 'uint32' },
]);

const FRIEND_LIST_RESP = message([
  { name: 'cookie', tag: 2, type: 'bytes' },
  { name: 'isEnd', tag: 3, type: 'bool' },
  { name: 'timestamp', tag: 6, type: 'uint64' },
  { name: 'selfUin', tag: 7, type: 'uint64' },
  { name: 'smallSeq', tag: 8, type: 'uint32' },
  { name: 'friends', tag: 101, type: FRIEND, repeated: true },
  { name: 'categories', tag: 102, type: FRIEND_CATEGORY, repeated: true },
]);

const FRIEND_WITH_METRICS = message([
  { name: 'uid', tag: 1, type: 'string' },
  { name: 'customGroup', tag: 2, type: 'uint32' },
  { name: 'uin', tag: 3, type: 'uint32' },
  { name: 'additional', tag: 10001, type: FRIEND_LIST_RAW_ADDITIONAL, repeated: true },
]);

const FRIEND_LIST_REQ_WITH_METRICS = message([
  { name: 'friendCount', tag: 2, type: 'uint32' },
  { name: 'field4', tag: 4, type: 'uint32' },
  { name: 'cookie', tag: 5, type: 'bytes' },
  { name: 'field6', tag: 6, type: 'uint32' },
  { name: 'field7', tag: 7, type: 'uint32' },
  { name: 'body', tag: 10001, type: FRIEND_LIST_RAW_BODY_ITEM, repeated: true },
  { name: 'field10002', tag: 10002, type: 'uint32', repeated: true },
  { name: 'field10003', tag: 10003, type: 'uint32' },
]);

const FRIEND_LIST_RESP_WITH_METRICS = message([
  { name: 'cookie', tag: 2, type: 'bytes' },
  { name: 'isEnd', tag: 3, type: 'bool' },
  { name: 'timestamp', tag: 6, type: 'uint64' },
  { name: 'selfUin', tag: 7, type: 'uint64' },
  { name: 'smallSeq', tag: 8, type: 'uint32' },
  { name: 'friends', tag: 101, type: FRIEND_WITH_METRICS, repeated: true },
  { name: 'categories', tag: 102, type: FRIEND_CATEGORY, repeated: true },
]);

export interface FriendListPageParams {
  /** 上一页返回的 cookie；首页不传。 */
  cookie?: Uint8Array;
  /** 是否同时请求 `type=6`（密友值／互动标识）与 `type=8`（亲密度）。默认关闭。 */
  includeMetrics?: boolean;
}

export interface FriendInfo {
  uin: number;
  uid: string;
  nickname: string;
  remark: string;
  categoryId: number;
  profile?: PublicProfileFields;
  metrics?: FriendExtMetrics;
  unmapped?: UnmappedFields;
}

export interface FriendCategory {
  categoryId: number;
  categoryName: string;
  memberCount: number;
  sortId: number;
}

export interface FriendListPage {
  friends: FriendListEntry[];
  categories: FriendCategory[];
  /** 为空 = 已到末页。 */
  cookie?: Uint8Array;
}

export type FriendListEntry = { friend: FriendInfo; categoryId: number };

/** 把一条好友的 `additional[type=1].layer1` 摊平成两张属性表。 */
function friendProperties(raw: Record<string, unknown>): {
  bytes: Map<number, Uint8Array>;
  numbers: Map<number, number>;
} {
  const bytes = new Map<number, Uint8Array>();
  const numbers = new Map<number, number>();
  for (const additional of (raw.additional as Record<string, unknown>[] | undefined) ?? []) {
    if (toInt(additional.type) !== 1) continue;
    const layer1 = additional.layer1 as Record<string, unknown> | undefined;
    if (!layer1) continue;
    for (const property of (layer1.properties as Record<string, unknown>[] | undefined) ?? []) {
      if (property.value instanceof Uint8Array) bytes.set(toInt(property.code), property.value);
    }
    for (const property of (layer1.numberProperties as Record<string, unknown>[] | undefined) ??
      []) {
      numbers.set(toInt(property.key), toInt(property.value));
    }
  }
  return { bytes, numbers };
}

const KNOWN_FRIEND_LIST_BYTE_KEYS = new Set([
  102, 103, 107, 20002, 20003, 20004, 20011, 20016, 20020, 20021, 20031, 27394,
]);
const KNOWN_FRIEND_LIST_NUMBER_KEYS = new Set([105, 20009, 20037, 41756, 41757, 42241]);

function mapFriend(raw: Record<string, unknown>, includeMetrics = false): FriendListEntry {
  const rawAdditional = (raw.additional as Record<string, unknown>[] | undefined) ?? [];
  const normalizedRaw = includeMetrics
    ? {
        ...raw,
        additional: rawAdditional.map((additional) =>
          toInt(additional.type) === 1 && additional.layer instanceof Uint8Array
            ? { ...additional, layer1: decode(FRIEND_LAYER1, additional.layer, { captureUnknown: true }) }
            : additional,
        ),
      }
    : raw;
  const { bytes, numbers } = friendProperties(normalizedRaw);
  const profile = decodePublicProfile(bytes, numbers);
  const metrics = includeMetrics ? decodeFriendMetrics(rawAdditional) : undefined;
  let extra: UnmappedFields | undefined;
  if (includeMetrics) {
    const extraType1: UnmappedFields = {};
    for (const [k, v] of numbers) {
      if (!KNOWN_FRIEND_LIST_NUMBER_KEYS.has(k)) extraType1[`type1_num_${k}`] = v;
    }
    for (const [k, v] of bytes) {
      if (!KNOWN_FRIEND_LIST_BYTE_KEYS.has(k)) extraType1[`type1_bytes_${k}`] = v;
    }
    let layer1Unknown: UnmappedFields | undefined;
    for (const additional of normalizedRaw.additional as Record<string, unknown>[]) {
      if (toInt(additional.type) === 1 && additional.layer1 && typeof additional.layer1 === 'object') {
        layer1Unknown = mergeUnmapped(
          layer1Unknown,
          extractUnknownFields(additional.layer1 as Record<string, unknown>, 'type1_'),
        );
      }
    }
    extra = mergeUnmapped(
      Object.keys(extraType1).length ? extraType1 : undefined,
      layer1Unknown,
      extractUnknownFields(raw, 'friend_'),
    );
    for (const additional of rawAdditional) {
      const type = toInt(additional.type);
      if (type === 1 || type === 6 || type === 8) continue;
      if (additional.layer instanceof Uint8Array && additional.layer.length > 0) {
        extra = mergeUnmapped(extra, { [`type${type}_raw`]: additional.layer });
      }
    }
  }
  const uin = toInt(raw.uin);
  const nickname = bytes.has(20002)
    ? new TextDecoder('utf-8').decode(bytes.get(20002)!)
    : String(uin);
  const remark = bytes.has(103) ? new TextDecoder('utf-8').decode(bytes.get(103)!) : '';
  const categoryId = toInt(raw.customGroup);
  return {
    categoryId,
    friend: {
      uin,
      uid: typeof raw.uid === 'string' ? raw.uid : '',
      nickname,
      remark,
      categoryId,
      ...(Object.keys(profile).length > 0 ? { profile } : {}),
      ...(metrics ? { metrics } : {}),
      ...(extra ? { unmapped: extra } : {}),
    },
  };
}

export namespace FetchFriendListPage {
  export const command = 0xfd4;
  export const subCommand = 1;

  export const reqSchema = FRIEND_LIST_REQ;
  export const respSchema = FRIEND_LIST_RESP;
  export const reqWithMetricsSchema = FRIEND_LIST_REQ_WITH_METRICS;
  export const respWithMetricsSchema = FRIEND_LIST_RESP_WITH_METRICS;

  export function serialize(params: FriendListPageParams): Record<string, unknown> {
    const type1Numbers = [...new Set([103, 102, 20002, 27394, ...PUBLIC_PROFILE_KEYS])];
    return {
      friendCount: 300,
      field4: 0,
      field6: 1,
      field7: 0x7fffffff,
      body: params.includeMetrics
        ? [
            encodeFriendNumberBodyItem(1, type1Numbers),
            encodeFriendNumberBodyItem(4, [100, 101, 102]),
            ...friendMetricBodyItems(),
          ]
        : [
            { type: 1, number: { numbers: type1Numbers } },
            { type: 4, number: { numbers: [100, 101, 102] } },
          ],
      field10002: [13578, 13579, 13573, 13572, 13568],
      field10003: 4051,
      ...(params.cookie?.length ? { cookie: params.cookie } : {}),
    };
  }

  export function deserialize(
    body: Record<string, unknown>,
    options: { includeMetrics?: boolean } = {},
  ): FriendListPage {
    const friends = ((body.friends as Record<string, unknown>[] | undefined) ?? []).map((raw) =>
      mapFriend(raw, options.includeMetrics),
    );
    const categories = ((body.categories as Record<string, unknown>[] | undefined) ?? []).map(
      (raw) => ({
        categoryId: toInt(raw.categoryId),
        categoryName: typeof raw.categoryName === 'string' ? raw.categoryName : '',
        memberCount: toInt(raw.memberCount),
        sortId: toInt(raw.sortId),
      }),
    );
    const cookie = body.cookie instanceof Uint8Array ? body.cookie : undefined;
    return { friends, categories, ...(cookie?.length ? { cookie } : {}) };
  }

  export function invoke(
    nt: OidbNative,
    sessionId: number,
    params: FriendListPageParams,
  ): Promise<FriendListPage> {
    if (!params.includeMetrics) {
      return invokeOidb(
        nt,
        sessionId,
        FetchFriendListPage as OidbSpec<FriendListPageParams, FriendListPage>,
        params,
      );
    }
    return invokeOidb(
      nt,
      sessionId,
      {
        command,
        subCommand,
        captureUnknown: true,
        reqSchema: reqWithMetricsSchema,
        respSchema: respWithMetricsSchema,
        serialize,
        deserialize: (body) => deserialize(body, { includeMetrics: true }),
      },
      params,
    );
  }
}

/** 拉全量好友：按 cookie 循环，直到服务端不再给 cookie。 */
export async function fetchAllFriends(
  nt: OidbNative,
  sessionId: number,
  options: { maxPages?: number; includeMetrics?: boolean } = {},
): Promise<{ friends: FriendListEntry[]; categories: FriendCategory[] }> {
  const friends: FriendListEntry[] = [];
  const categories: FriendCategory[] = [];
  const seen = new Set<string>();
  const cursors = new Set<string>();
  let cookie: Uint8Array | undefined;
  const maxPages = options.maxPages ?? 100;

  for (let page = 0; page < maxPages; page++) {
    const result = await FetchFriendListPage.invoke(nt, sessionId, {
      ...(cookie ? { cookie } : {}),
      ...(options.includeMetrics ? { includeMetrics: true } : {}),
    });
    for (const entry of result.friends) {
      if (!entry.friend.uid || entry.friend.uin <= 0 || seen.has(entry.friend.uid))
        throw new Error('好友名册返回无效或重复的账号');
      seen.add(entry.friend.uid);
      friends.push(entry);
    }
    if (page === 0) categories.push(...result.categories);
    if (!result.cookie?.length) return { friends, categories };
    const next = Buffer.from(result.cookie).toString('hex');
    if (cursors.has(next)) throw new Error('好友名册分页重复');
    cursors.add(next);
    cookie = result.cookie;
  }

  throw new Error('好友名册分页超过上限');
}
