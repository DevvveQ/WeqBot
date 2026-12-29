/**
 * OIDB 0xfd4_1 扩展指标编解码（`type=6` 密友值与互动标识、`type=8` 亲密度）。
 *
 * 经 macOS QQ `7.0.5-55173` `wrapper.node` 反汇编及 2026-12-22 线上实测确认：
 * - 请求与响应 `additional`（tag 10001）里的 `tag 1` 直接为 `6` 与 `8`（`7`/`9` 仅为客户端虚表内部编号）。
 * - `type=6` 请求 `tag 2` 须为序列化子消息 `{ tag 1: 1, tag 2: 1, tag 4: "latest" }`；
 *   响应 `layer.tag 2.tag 1` 为 `profile_info_v6.20070`（密友值，`kU64FriendScore`），
 *   `layer.tag 1` 含互相关注/火花标识（条目 `field 29 & 0x08` 推导 `20071`/`20072`）。
 * - `type=8` 请求 `tag 2` 为空字节；响应 `layer.tag 3` 为 IEEE 754 `double`（无额外包裹层），
 *   经无符号截断为 `profile_info_v6.20083`（亲密度，`kU64IntimacyScore`）。缺失 `tag 3` 时官方
 *   `BuddyExtIntimacyCodec::Decode` 直接返回、不清空旧缓存，故解码器省略 `intimacyScore`。
 */

import {
  decode,
  encode,
  extractUnknownFields,
  mergeUnmapped,
  message,
  type UnmappedFields,
} from '../../protobuf';

/** `{ tag 1: 1, tag 2: 1, tag 4: "latest" }` */
export const FRIEND_MUTUAL_MARK_REQ_BYTES = Uint8Array.from([
  0x08, 0x01, 0x10, 0x01, 0x22, 0x06, 0x6c, 0x61, 0x74, 0x65, 0x73, 0x74,
]);

export const FRIEND_LIST_NUMBERS_SCHEMA = message([
  { name: 'numbers', tag: 1, type: 'uint32', repeated: true },
]);

export const FRIEND_LIST_RAW_BODY_ITEM = message([
  { name: 'type', tag: 1, type: 'uint32' },
  { name: 'payload', tag: 2, type: 'bytes', force: true },
]);

export const FRIEND_LIST_RAW_ADDITIONAL = message([
  { name: 'type', tag: 1, type: 'uint32' },
  { name: 'layer', tag: 2, type: 'bytes', force: true },
]);

const MUTUAL_MARK_ITEM_SCHEMA = message([
  { name: 'id', tag: 1, type: 'uint32' },
  { name: 'level', tag: 2, type: 'uint32' },
  { name: 'days', tag: 6, type: 'uint32' },
  { name: 'typeName', tag: 12, type: 'string' },
  { name: 'flag', tag: 29, type: 'uint32' },
]);

const MUTUAL_MARK_LIST_SCHEMA = message([
  { name: 'items', tag: 1, type: MUTUAL_MARK_ITEM_SCHEMA, repeated: true },
  { name: 'sortInfo', tag: 2, type: 'bytes' },
]);

const FRIEND_SCORE_SCHEMA = message([{ name: 'score', tag: 1, type: 'uint64' }]);

const MUTUAL_MARK_LAYER_SCHEMA = message([
  { name: 'marks', tag: 1, type: MUTUAL_MARK_LIST_SCHEMA },
  { name: 'scoreInfo', tag: 2, type: FRIEND_SCORE_SCHEMA },
]);

const INTIMACY_LAYER_SCHEMA = message([{ name: 'score', tag: 3, type: 'double' }]);

const INTIMATE_FLAG_BIT = 0x08;
const ALT_FLAG_BIT = 0x40;

export interface FriendMutualMarkItem {
  id: number;
  level?: number;
  days?: number;
  typeName?: string;
  flag: number;
  isIntimate: boolean;
  flagBit6?: boolean;
  unmapped?: UnmappedFields;
}

export interface FriendExtMetrics {
  /** `profile_info_v6.20070` 密友值；仅当响应包含 `type=6` 时出现（`tag 2` 为空时为 `0`）。 */
  friendScore?: number;
  /** `profile_info_v6.20071`：是否存在 `field 29 & 0x08` 的亲密互动标识。 */
  isIntimate?: boolean;
  /** `profile_info_v6.20072`：`field 29 & 0x08` 的亲密互动标识 ID 列表。 */
  intimateMarkIds?: number[];
  /** `type=6` 完整互动标识列表（含等级、连续天数、类型名及未具名字段）。 */
  mutualMarks?: FriendMutualMarkItem[];
  /** `type=6` `tag 1.2` 排序信息原始字节。 */
  sortInfo?: Uint8Array;
  /** `profile_info_v6.20083` 亲密度；仅当 `type=8` 实际返回 `tag 3` 时出现，缺省不表示清零。 */
  intimacyScore?: number;
  /** `type=6` / `type=8` 响应中尚未具名的临时 wire 字段。 */
  unmapped?: UnmappedFields;
}

/** 构造 `0xfd4_1` 请求中 `type=6` 与 `type=8` 两个原始 body 项。 */
export function friendMetricBodyItems(): Array<{ type: number; payload: Uint8Array }> {
  return [
    { type: 6, payload: FRIEND_MUTUAL_MARK_REQ_BYTES },
    { type: 8, payload: new Uint8Array(0) },
  ];
}

/** 把 `type=1/4` 的属性号列表编码为 `FRIEND_LIST_RAW_BODY_ITEM` 项。 */
export function encodeFriendNumberBodyItem(
  type: number,
  numbers: number[],
): { type: number; payload: Uint8Array } {
  return {
    type,
    payload: encode(FRIEND_LIST_NUMBERS_SCHEMA, { numbers }),
  };
}

function toSafeUint(value: unknown): number | undefined {
  if (typeof value === 'bigint') {
    if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) return undefined;
    return Number(value);
  }
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
  return undefined;
}

/** 从原始 `additional`（`layer` 为 `bytes`）中解码 `type=6` 与 `type=8` 扩展指标。 */
export function decodeFriendMetrics(
  additional: readonly unknown[],
): FriendExtMetrics | undefined {
  const out: FriendExtMetrics = {};
  let hasAny = false;
  let unmapped: UnmappedFields | undefined;

  for (const raw of additional) {
    if (!raw || typeof raw !== 'object') continue;
    const entry = raw as Record<string, unknown>;
    const type = typeof entry.type === 'bigint' ? Number(entry.type) : entry.type;
    const layer = entry.layer;
    if (!(layer instanceof Uint8Array)) continue;

    if (type === 6) {
      const decoded = decode(MUTUAL_MARK_LAYER_SCHEMA, layer, { captureUnknown: true });
      const scoreInfo = decoded.scoreInfo as Record<string, unknown> | undefined;
      // 仅当 tag 2 存在但 tag 1 缺失（为空）时才表示密友值为 0；若 uint64 溢出 JS 安全整数则省略，避免误清零。
      const parsedScore =
        scoreInfo?.score === undefined ? 0 : toSafeUint(scoreInfo.score);
      if (parsedScore !== undefined) {
        out.friendScore = parsedScore;
        hasAny = true;
      }

      const marks = decoded.marks as Record<string, unknown> | undefined;
      const items = (marks?.items as Record<string, unknown>[] | undefined) ?? [];
      const intimateMarkIds: number[] = [];
      const mutualMarks: FriendMutualMarkItem[] = [];
      for (const item of items) {
        const flag = typeof item.flag === 'number' ? item.flag : 0;
        const id = toSafeUint(item.id);
        const isIntimate = (flag & INTIMATE_FLAG_BIT) !== 0;
        if (isIntimate && id !== undefined) intimateMarkIds.push(id);
        if (id !== undefined) {
          const itemUnmapped = extractUnknownFields(item);
          const mark: FriendMutualMarkItem = {
            id,
            flag,
            isIntimate,
          };
          if (typeof item.level === 'number') mark.level = item.level;
          if (typeof item.days === 'number') mark.days = item.days;
          if (typeof item.typeName === 'string' && item.typeName) mark.typeName = item.typeName;
          if ((flag & ALT_FLAG_BIT) !== 0) mark.flagBit6 = true;
          if (itemUnmapped) mark.unmapped = itemUnmapped;
          mutualMarks.push(mark);
        }
      }
      out.isIntimate = intimateMarkIds.length > 0;
      out.intimateMarkIds = intimateMarkIds;
      if (mutualMarks.length > 0) out.mutualMarks = mutualMarks;
      if (marks?.sortInfo instanceof Uint8Array && marks.sortInfo.length > 0)
        out.sortInfo = marks.sortInfo;
      unmapped = mergeUnmapped(
        unmapped,
        extractUnknownFields(decoded, 'type6_'),
        extractUnknownFields(marks, 'type6_marks_'),
        extractUnknownFields(scoreInfo, 'type6_score_'),
      );
      hasAny = true;
    } else if (type === 8) {
      if (layer.length === 0) continue;
      // 缺 tag 3、非有限或超出 JS 安全整数范围的 double 均保持省略，不写 0 覆盖旧缓存。
      const decoded = decode(INTIMACY_LAYER_SCHEMA, layer, { captureUnknown: true });
      const rawScore = decoded.score;
      if (typeof rawScore === 'number' && Number.isFinite(rawScore) && rawScore >= 0) {
        const truncated = Math.trunc(rawScore);
        if (Number.isSafeInteger(truncated)) {
          out.intimacyScore = truncated;
          hasAny = true;
        }
      }
      const u8 = extractUnknownFields(decoded, 'type8_');
      if (u8) {
        unmapped = mergeUnmapped(unmapped, u8);
        hasAny = true;
      }
    }
  }

  if (unmapped) out.unmapped = unmapped;
  return hasAny ? out : undefined;
}
