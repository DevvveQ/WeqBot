// 群设置类命令：退群 (0x1097_1)、加群选项 (0x89A_0)、@全体剩余次数 (0x8A7_0)、
// 群分类标签 (0x967C/D/E_0)、在线群成员列表 (0xFE7_3)。
//
// 搬运自 SnowLuma：
//   `oidb-services/group-admin/{leave-group,set-add-option,get-at-all-remain,
//    get-group-category-tags,add-group-category-tag,delete-group-category-tag}.ts`
//   `oidb-services/contacts/fetch-group-member-list-page.ts`
//
// 签名（scripts/probe-sign.ts）：
//   - 0x89a_0 → 三端都签
//   - 0x1097 / 0x8a7 / 0x967c / 0x967d / 0x967e → 全部不签
//   - 0xfe7_3 → Linux 不签、Windows 签（macOS 实测前跟 Windows）

import {
  decode,
  extractUnknownFields,
  mergeUnmapped,
  message,
  type UnmappedFields,
} from '../../protobuf';
import { decodeGroupMemberCard } from '../contacts/group-member-card';
import { invokeOidb, type OidbSpec } from '../invoke';
import { toInt } from '../shared';
import type { OidbNative } from '../../transport';

function requireGroupId(groupId: number): number {
  if (!Number.isSafeInteger(groupId) || groupId <= 0) {
    throw new Error(`groupId 必须是正整数，收到 ${String(groupId)}`);
  }
  return groupId;
}

// ───────────────────────── 退群 — 0x1097_1 ─────────────────────────

const LEAVE_GROUP_REQ = message([{ name: 'groupUin', tag: 1, type: 'uint32' }]);
const LEAVE_GROUP_RESP = message([]);

export interface LeaveGroupParams {
  groupId: number;
}

export namespace LeaveGroup {
  export const command = 0x1097;
  export const subCommand = 1;
  /** 真机实测不会签名（scripts/probe-sign.ts）。 */
  export const reqSchema = LEAVE_GROUP_REQ;
  export const respSchema = LEAVE_GROUP_RESP;

  export type Params = LeaveGroupParams;

  export const serialize = (p: Params): Record<string, unknown> => ({
    groupUin: requireGroupId(p.groupId),
  });

  export const deserialize = (_body: Record<string, unknown>): void => {};

  export const invoke = (nt: OidbNative, pid: number, params: Params): Promise<void> =>
    invokeOidb(nt, pid, LeaveGroup as OidbSpec<Params, void>, params);
}

// ───────────────────────── 加群选项 — 0x89A_0 ─────────────────────────

/** 带问题的加群方式：4 = 需要回答问题并审核，5/55 = 仅回答问题。 */
export function isQuestionAddType(addType: number): boolean {
  return addType === 4 || addType === 5 || addType === 55;
}

/** 55 是 5 的别名；线上只接受 5。 */
export function wireAddType(addType: number): number {
  return addType === 55 ? 5 : addType;
}

const ADD_OPTION_SETTINGS = message([
  { name: 'addType', tag: 16, type: 'uint32' },
  // 空串是「清空另一种模式」的真实写入，必须显式上线。
  { name: 'groupQuestion', tag: 30, type: 'string', force: true },
  { name: 'groupAnswer', tag: 31, type: 'string', force: true },
]);

const ADD_OPTION_REQ = message([
  { name: 'groupUin', tag: 1, type: 'uint64' },
  { name: 'settings', tag: 2, type: ADD_OPTION_SETTINGS },
  { name: 'field12', tag: 12, type: 'uint32' },
]);

const ADD_OPTION_RESP = message([]);

export interface SetGroupAddOptionParams {
  groupId: number;
  /** 加群方式：4 = 问题 + 审核，5/55 = 仅问题，其余见官方枚举。 */
  addType: number;
  /** `addType` 为问题类时必填的问题文本。 */
  groupQuestion?: string;
  /** 仅 `addType = 4` 会保留答案；5/55 会被清空。 */
  groupAnswer?: string;
}

export namespace SetGroupAddOption {
  export const command = 0x89a;
  export const subCommand = 0;
  export const reqSchema = ADD_OPTION_REQ;
  export const respSchema = ADD_OPTION_RESP;

  export type Params = SetGroupAddOptionParams;

  export const serialize = (p: Params): Record<string, unknown> => {
    requireGroupId(p.groupId);
    const addType = wireAddType(p.addType);
    const settings: Record<string, unknown> = { addType };
    if (isQuestionAddType(p.addType)) {
      settings.groupQuestion = p.groupQuestion ?? '';
      // 只有 type 4 保留答案；5/55 是仅问题，必须显式清空。
      settings.groupAnswer = addType === 4 ? (p.groupAnswer ?? '') : '';
    }
    return { groupUin: p.groupId, settings, field12: 0 };
  };

  export const deserialize = (_body: Record<string, unknown>): void => {};

  export const invoke = (nt: OidbNative, pid: number, params: Params): Promise<void> =>
    invokeOidb(nt, pid, SetGroupAddOption as OidbSpec<Params, void>, params);
}

// ───────────────────────── @全体成员剩余次数 — 0x8A7_0 ─────────────────────────

const AT_ALL_REQ = message([
  { name: 'basic1', tag: 1, type: 'uint32' },
  { name: 'basic2', tag: 2, type: 'uint32' },
  { name: 'basic3', tag: 3, type: 'uint32' },
  { name: 'uin', tag: 4, type: 'uint64' },
  { name: 'groupId', tag: 5, type: 'uint64' },
  { name: 'type', tag: 12, type: 'uint32' },
]);

const AT_ALL_RESP = message([
  { name: 'uinRemain', tag: 2, type: 'uint32' },
  { name: 'groupRemain', tag: 3, type: 'uint32' },
  { name: 'msg', tag: 4, type: 'string' },
  { name: 'canAtAll', tag: 6, type: 'bool' },
]);

export interface AtAllRemain {
  canAtAll: boolean;
  /** 该群共享的剩余次数。 */
  remainCountForGroup: number;
  /** 当前账号在该群的剩余次数。 */
  remainCountForUin: number;
}

export interface GetGroupAtAllRemainParams {
  groupId: number;
  /** 当前账号 uin（写入请求 f4）。 */
  selfUin: number | string;
}

export namespace GetGroupAtAllRemain {
  export const command = 0x8a7;
  export const subCommand = 0;
  /** 真机实测不会签名（scripts/probe-sign.ts）。 */
  export const reqSchema = AT_ALL_REQ;
  export const respSchema = AT_ALL_RESP;

  export type Params = GetGroupAtAllRemainParams;

  export const serialize = (p: Params): Record<string, unknown> => {
    const uin = toInt(p.selfUin);
    if (uin <= 0) throw new Error('selfUin 必须是正整数');
    return {
      // basic 三元组 (1,2,1) 是 NTQQ 的校验 cookie，服务端值不对直接拒。
      basic1: 1,
      basic2: 2,
      basic3: 1,
      uin,
      groupId: requireGroupId(p.groupId),
      type: 0,
    };
  };

  export const deserialize = (body: Record<string, unknown>): AtAllRemain => ({
    canAtAll: body.canAtAll === true,
    remainCountForGroup: toInt(body.groupRemain),
    remainCountForUin: toInt(body.uinRemain),
  });

  export const invoke = (nt: OidbNative, pid: number, params: Params): Promise<AtAllRemain> =>
    invokeOidb(nt, pid, GetGroupAtAllRemain as OidbSpec<Params, AtAllRemain>, params);
}

// ───────────────────────── 群分类标签 — 0x967C/D/E_0 ─────────────────────────

const CATEGORY_TAG = message([
  { name: 'id', tag: 1, type: 'uint32' },
  { name: 'name', tag: 2, type: 'string' },
  { name: 'type', tag: 3, type: 'uint32' },
]);
// groupClass=0 是合法值，必须显式上线。
const GET_CATEGORY_TAGS_REQ = message([
  { name: 'groupClass', tag: 1, type: 'uint32', force: true },
]);
const GET_CATEGORY_TAGS_RESP = message([
  { name: 'tags', tag: 1, type: CATEGORY_TAG, repeated: true },
]);
const CHANGE_CATEGORY_TAG_REQ = message([
  { name: 'groupClass', tag: 1, type: 'uint32', force: true },
  { name: 'name', tag: 2, type: 'string' },
]);
const EMPTY_RESP = message([]);

export interface GroupCategoryTag {
  id: number | null;
  name: string;
  type: number | null;
}

/** 只校验目录及目录项帧，不把标签名称等任意 bytes 当作嵌套消息。 */
function validateCategoryDirectory(bytes: Uint8Array, root = true): void {
  let offset = 0;
  const seen = new Set<number>();
  const varint = () => {
    let value = 0n;
    for (let i = 0; i < 10; i++) {
      if (offset >= bytes.length) throw new Error('分类目录回应截断');
      const byte = bytes[offset++]!;
      if (i === 9 && byte > 1) throw new Error('分类目录整数越界');
      value |= BigInt(byte & 0x7f) << BigInt(7 * i);
      if (!(byte & 0x80)) return value;
    }
    throw new Error('分类目录整数越界');
  };
  while (offset < bytes.length) {
    const key = varint();
    const tag = Number(key >> 3n);
    const wire = Number(key & 7n);
    if (tag < 1 || tag > 0x1fffffff) throw new Error('分类目录字段无效');
    const known = root ? tag === 1 : tag >= 1 && tag <= 3;
    if (known) {
      if (wire !== (root || tag === 2 ? 2 : 0)) throw new Error('分类目录字段类型无效');
      if (!root && seen.has(tag)) throw new Error('分类目录项字段重复');
      seen.add(tag);
    }
    if (wire === 0) {
      const value = varint();
      if (known && value > 0xffffffffn) throw new Error('分类目录标识超出 uint32');
    } else if (wire === 2) {
      const length = varint();
      if (length > BigInt(bytes.length - offset)) throw new Error('分类目录回应截断');
      const end = offset + Number(length);
      if (root && tag === 1) validateCategoryDirectory(bytes.subarray(offset, end), false);
      if (!root && tag === 2) {
        const name = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(offset, end));
        if (!name.trim()) throw new Error('分类目录项缺少名称');
      }
      offset = end;
    } else if (wire === 1 || wire === 5) {
      offset += wire === 1 ? 8 : 4;
      if (offset > bytes.length) throw new Error('分类目录回应截断');
    } else throw new Error('分类目录 wire 类型不支持');
  }
  if (!root && !seen.has(2)) throw new Error('分类目录项缺少名称');
}

export interface GroupCategoryParams {
  /** 群分类 id；0 是合法值，必须显式发。 */
  groupClass: number;
}

export namespace GetGroupCategoryTags {
  export const command = 0x967c;
  export const subCommand = 0;
  /** 真机实测不会签名（scripts/probe-sign.ts）。 */
  export const reqSchema = GET_CATEGORY_TAGS_REQ;
  export const respSchema = GET_CATEGORY_TAGS_RESP;
  export function decodeResponseBody(bytes: Uint8Array): Record<string, unknown> {
    validateCategoryDirectory(bytes);
    return decode(respSchema, bytes);
  }

  export type Params = GroupCategoryParams;

  export const serialize = (p: Params): Record<string, unknown> => {
    if (!Number.isInteger(p.groupClass) || p.groupClass < 0 || p.groupClass > 0xffffffff) {
      throw new Error(`groupClass 超出范围：${p.groupClass}`);
    }
    return { groupClass: p.groupClass };
  };

  export const deserialize = (body: Record<string, unknown>): GroupCategoryTag[] =>
    ((body.tags as Record<string, unknown>[] | undefined) ?? []).map((tag) => ({
      id: typeof tag.id === 'number' ? tag.id : null,
      name: typeof tag.name === 'string' ? tag.name : '',
      type: typeof tag.type === 'number' ? tag.type : null,
    }));

  export const invoke = (
    nt: OidbNative,
    pid: number,
    params: Params,
  ): Promise<GroupCategoryTag[]> =>
    invokeOidb(nt, pid, GetGroupCategoryTags as OidbSpec<Params, GroupCategoryTag[]>, params);
}

export interface ChangeGroupCategoryTagParams extends GroupCategoryParams {
  /** 标签名；空串会被服务端接受但不产生效果，这里直接拒绝。 */
  name: string;
}

function serializeCategoryTagChange(p: ChangeGroupCategoryTagParams): Record<string, unknown> {
  if (!Number.isInteger(p.groupClass) || p.groupClass < 0 || p.groupClass > 0xffffffff) {
    throw new Error(`groupClass 超出范围：${p.groupClass}`);
  }
  const name = String(p.name ?? '').trim();
  if (!name) throw new Error('标签名不能为空');
  return { groupClass: p.groupClass, name };
}

export namespace AddGroupCategoryTag {
  export const command = 0x967d;
  export const subCommand = 0;
  /** 真机实测不会签名（scripts/probe-sign.ts）。 */
  export const reqSchema = CHANGE_CATEGORY_TAG_REQ;
  export const respSchema = EMPTY_RESP;

  export type Params = ChangeGroupCategoryTagParams;

  export const serialize = serializeCategoryTagChange;
  export const deserialize = (_body: Record<string, unknown>): void => {};

  export const invoke = (nt: OidbNative, pid: number, params: Params): Promise<void> =>
    invokeOidb(nt, pid, AddGroupCategoryTag as OidbSpec<Params, void>, params);
}

export namespace DeleteGroupCategoryTag {
  export const command = 0x967e;
  export const subCommand = 0;
  /** 真机实测不会签名（scripts/probe-sign.ts）。 */
  export const reqSchema = CHANGE_CATEGORY_TAG_REQ;
  export const respSchema = EMPTY_RESP;

  export type Params = ChangeGroupCategoryTagParams;

  export const serialize = serializeCategoryTagChange;
  export const deserialize = (_body: Record<string, unknown>): void => {};

  export const invoke = (nt: OidbNative, pid: number, params: Params): Promise<void> =>
    invokeOidb(nt, pid, DeleteGroupCategoryTag as OidbSpec<Params, void>, params);
}

// ───────────────────────── 在线群成员列表 — 0xFE7_3 ─────────────────────────

const MEMBER_LIST_UIN = message([
  { name: 'uid', tag: 2, type: 'string' },
  { name: 'uin', tag: 4, type: 'uint32' },
]);
// 群名片是 **bytes**，不是 string：纯文本名片与结构化 RichGroupCard 共用这个
// 字段，按 string 解会把结构化名片整个丢掉（见 `oidb/contacts/group-member-card`）。
const MEMBER_LIST_CARD = message([{ name: 'memberCard', tag: 2, type: 'bytes' }]);
const MEMBER_LIST_LEVEL = message([
  { name: 'infos', tag: 1, type: 'uint32', repeated: true },
  { name: 'level', tag: 2, type: 'uint32' },
]);
const MEMBER_LIST_MEMBER = message([
  { name: 'uin', tag: 1, type: MEMBER_LIST_UIN },
  { name: 'memberName', tag: 10, type: 'string' },
  { name: 'memberCard', tag: 11, type: MEMBER_LIST_CARD },
  { name: 'level', tag: 12, type: MEMBER_LIST_LEVEL },
  { name: 'memberRealLevel', tag: 13, type: 'uint32' },
  { name: 'globalGroupLevel', tag: 14, type: 'uint32' },
  { name: 'globalGroupPoint', tag: 15, type: 'uint32' },
  { name: 'memberTitleId', tag: 16, type: 'uint32' },
  { name: 'specialTitle', tag: 17, type: 'string' },
  { name: 'specialTitleExpireTime', tag: 18, type: 'uint32' },
  { name: 'memberShowFlag', tag: 20, type: 'uint32' },
  { name: 'memberShowNewFlag', tag: 21, type: 'uint32' },
  { name: 'userShowFlag', tag: 50, type: 'uint32' },
  { name: 'userShowFlagNew', tag: 51, type: 'uint32' },
  { name: 'mssVipType', tag: 52, type: 'uint32' },
  { name: 'bigClubFlag', tag: 53, type: 'uint32' },
  { name: 'autoRemark', tag: 70, type: 'string' },
  { name: 'creditLevel', tag: 71, type: 'uint32' },
  { name: 'joinTimestamp', tag: 100, type: 'uint32' },
  { name: 'lastMsgTimestamp', tag: 101, type: 'uint32' },
  { name: 'shutUpTimestamp', tag: 102, type: 'uint32' },
  { name: 'memberFlag', tag: 103, type: 'uint32' },
  { name: 'memberFlagEx', tag: 104, type: 'uint32' },
  { name: 'memberMobileFlag', tag: 105, type: 'uint32' },
  { name: 'memberFlagEx2', tag: 106, type: 'uint32' },
  { name: 'permission', tag: 107, type: 'uint32' },
  { name: 'specialConcerned', tag: 200, type: 'uint32' },
  { name: 'specialShield', tag: 201, type: 'uint32' },
]);
const MEMBER_LIST_RESP = message([
  { name: 'groupUin', tag: 1, type: 'uint32' },
  { name: 'members', tag: 2, type: MEMBER_LIST_MEMBER, repeated: true },
  { name: 'field3', tag: 3, type: 'uint32' },
  { name: 'memberChangeSeq', tag: 5, type: 'uint32' },
  { name: 'memberCardChangeSeq', tag: 6, type: 'uint32' },
  { name: 'token', tag: 15, type: 'string' },
]);

const MEMBER_LIST_BODY = message([
  { name: 'memberName', tag: 10, type: 'bool' },
  { name: 'memberCard', tag: 11, type: 'bool' },
  { name: 'level', tag: 12, type: 'bool' },
  { name: 'memberRealLevel', tag: 13, type: 'bool' },
  { name: 'globalGroupLevel', tag: 14, type: 'bool' },
  { name: 'globalGroupPoint', tag: 15, type: 'bool' },
  { name: 'memberTitleId', tag: 16, type: 'bool' },
  { name: 'specialTitle', tag: 17, type: 'bool' },
  { name: 'specialTitleExpireTime', tag: 18, type: 'bool' },
  { name: 'memberShowFlag', tag: 20, type: 'bool' },
  { name: 'memberShowNewFlag', tag: 21, type: 'bool' },
  { name: 'userShowFlag', tag: 50, type: 'bool' },
  { name: 'userShowFlagNew', tag: 51, type: 'bool' },
  { name: 'mssVipType', tag: 52, type: 'bool' },
  { name: 'bigClubFlag', tag: 53, type: 'bool' },
  { name: 'autoRemark', tag: 70, type: 'bool' },
  { name: 'creditLevel', tag: 71, type: 'bool' },
  { name: 'joinTimestamp', tag: 100, type: 'bool' },
  { name: 'lastMsgTimestamp', tag: 101, type: 'bool' },
  { name: 'shutUpTimestamp', tag: 102, type: 'bool' },
  { name: 'memberFlag', tag: 103, type: 'bool' },
  { name: 'memberFlagEx', tag: 104, type: 'bool' },
  { name: 'memberMobileFlag', tag: 105, type: 'bool' },
  { name: 'memberFlagEx2', tag: 106, type: 'bool' },
  { name: 'permission', tag: 107, type: 'bool' },
  { name: 'specialConcerned', tag: 200, type: 'bool' },
  { name: 'specialShield', tag: 201, type: 'bool' },
]);

const MEMBER_LIST_REQ = message([
  { name: 'groupUin', tag: 1, type: 'uint32' },
  { name: 'field2', tag: 2, type: 'uint32' },
  { name: 'field3', tag: 3, type: 'uint32' },
  { name: 'body', tag: 4, type: MEMBER_LIST_BODY },
  { name: 'token', tag: 15, type: 'string' },
]);

/** 群名片解码失败不影响成员本身：名片只是展示字段，坏了解成空串。 */
function decodeGroupMemberCardQuietly(value: unknown): string {
  if (!(value instanceof Uint8Array) || value.length === 0) return '';
  try {
    return decodeGroupMemberCard(value);
  } catch {
    return '';
  }
}

export interface GroupMemberListItem {
  uin: number;
  uid: string;
  nickname: string;
  card: string;
  /** 0 = 成员，1 = 群主，2 = 管理员。 */
  permission: number;
  level: number;
  specialTitle: string;
  joinTime: number;
  lastSentTime: number;
  /** 禁言到期时间戳（秒）；0 = 未禁言。 */
  shutUpTime: number;
  /** 群荣誉 ID 列表（`tag 12.1`：`1` 龙王 / `2` 群聊之火 / `3` 群聊炽焰 / `6` 快乐源泉等）。 */
  honorIds?: number[];
  /** 真实群等级（`tag 13`，对应本地库 `64034`）。 */
  realLevel?: number;
  /** 全局群等级（`tag 14`，`0..11`，对应本地库 `64020`）。 */
  globalGroupLevel?: number;
  /** 全局群积分（`tag 15`，对应本地库 `64021`）。 */
  globalGroupPoint?: number;
  /** 头衔展示策略 ID（`tag 16`，对应本地库 `64022`；`310` 为官方机器人；缺失为 `null`）。 */
  titleId?: number | null;
  /** 专属头衔到期时间戳（`tag 18`，`0` 无期限/`4294967295` 永久，对应本地库 `64024`）。 */
  specialTitleExpireTime?: number;
  /** 好友备注（无备注时回落昵称快照，`tag 70`，对应本地库 `64029`）。 */
  autoRemark?: string;
  /** 群内特别关注（`tag 200`，`2` = 开启，对应本地库 `64018`）。 */
  specialConcerned?: number;
  /** 群内屏蔽发言（`tag 201`，对应本地库 `64031`）。 */
  specialShield?: number;
  /** 成员展示标记（`tag 20`，对应本地库 `64005`）。 */
  memberShowFlag?: number;
  /** 成员新展示标记（`tag 21`，对应本地库 `64006`）。 */
  memberShowNewFlag?: number;
  /** 用户展示标记（`tag 50`，对应本地库 `64025`）。 */
  userShowFlag?: number;
  /** 用户新展示标记（`tag 51`，对应本地库 `64026`）。 */
  userShowFlagNew?: number;
  /** VIP 类型（`tag 52`，对应本地库 `64027`）。 */
  mssVipType?: number;
  /** 大会员标记（`tag 53`，对应本地库 `64028`）。 */
  bigClubFlag?: number;
  /** 信用等级（`tag 71`，对应本地库 `64030`）。 */
  creditLevel?: number;
  /** 成员标记（`tag 103`，对应本地库 `64010`）。 */
  memberFlag?: number;
  /** 成员扩展标记（`tag 104`，对应本地库 `64011`）。 */
  memberFlagEx?: number;
  /** 成员移动端标记（`tag 105`，对应本地库 `64012`）。 */
  memberMobileFlag?: number;
  /** 成员扩展标记 2（`tag 106`，对应本地库 `64013`）。 */
  memberFlagEx2?: number;
  /** `0xFE7_3` 单成员条目中尚未具名的临时 wire 字段。 */
  unmapped?: UnmappedFields;
}

export interface GroupMemberListPage {
  members: GroupMemberListItem[];
  /** 空串表示已到最后一页。 */
  token: string;
  /** 响应 `tag 3` 原始数值。 */
  field3?: number;
  /** 成员名单变更版本（`tag 5`）。 */
  memberChangeSeq?: number;
  /** 群名片变更版本（`tag 6`）。 */
  memberCardChangeSeq?: number;
  /** `0xFE7_3` 页顶层尚未具名的临时 wire 字段。 */
  unmapped?: UnmappedFields;
}

export interface FetchGroupMemberListParams {
  groupId: number;
  /** 首页传空串；后续页传上一页响应里的 `token`。 */
  token?: string;
}

/**
 * 拉一页群成员（0xFE7_3）。
 *
 * ⚠️ 高频调用会触发风控，调用方（service）应做 TTL 缓存 + inflight 合并。
 * 这个 spec 只负责单页，翻页循环留给上层。
 */
export namespace FetchGroupMemberListPage {
  export const command = 0xfe7;
  export const subCommand = 3;
  /** Linux 不签，Windows 签（scripts/probe-sign.ts / issue #126）。 */
  export const captureUnknown = true;
  export const reqSchema = MEMBER_LIST_REQ;
  export const respSchema = MEMBER_LIST_RESP;

  export type Params = FetchGroupMemberListParams;

  export const serialize = (p: Params): Record<string, unknown> => {
    const body: Record<string, unknown> = {
      groupUin: requireGroupId(p.groupId),
      field2: 5,
      field3: 2,
      body: {
        memberName: true,
        memberCard: true,
        level: true,
        memberRealLevel: true,
        globalGroupLevel: true,
        globalGroupPoint: true,
        memberTitleId: true,
        specialTitle: true,
        specialTitleExpireTime: true,
        memberShowFlag: true,
        memberShowNewFlag: true,
        userShowFlag: true,
        userShowFlagNew: true,
        mssVipType: true,
        bigClubFlag: true,
        autoRemark: true,
        creditLevel: true,
        joinTimestamp: true,
        lastMsgTimestamp: true,
        shutUpTimestamp: true,
        memberFlag: true,
        memberFlagEx: true,
        memberMobileFlag: true,
        memberFlagEx2: true,
        permission: true,
        specialConcerned: true,
        specialShield: true,
      },
    };
    if (p.token) body.token = p.token;
    return body;
  };

  export const deserialize = (body: Record<string, unknown>): GroupMemberListPage => {
    const pageUnmapped = extractUnknownFields(body);
    return {
      members: ((body.members as Record<string, unknown>[] | undefined) ?? []).map((raw) => {
        const uin = (raw.uin ?? {}) as Record<string, unknown>;
        const card = (raw.memberCard ?? {}) as Record<string, unknown>;
        const level = (raw.level ?? {}) as Record<string, unknown>;
        const rawInfos = Array.isArray(level.infos) ? level.infos : [];
        const honorIds = rawInfos
          .map((id) => toInt(id))
          .filter((id) => Number.isInteger(id) && id > 0);
        const item: GroupMemberListItem = {
          uin: toInt(uin.uin),
          uid: typeof uin.uid === 'string' ? uin.uid : '',
          nickname: typeof raw.memberName === 'string' ? raw.memberName : '',
          card: decodeGroupMemberCardQuietly(card.memberCard),
          permission: toInt(raw.permission),
          level: toInt(level.level),
          specialTitle: typeof raw.specialTitle === 'string' ? raw.specialTitle : '',
          joinTime: toInt(raw.joinTimestamp),
          lastSentTime: toInt(raw.lastMsgTimestamp),
          shutUpTime: toInt(raw.shutUpTimestamp),
        };
        if (honorIds.length > 0) item.honorIds = honorIds;
        if (raw.memberRealLevel !== undefined) item.realLevel = toInt(raw.memberRealLevel);
        if (raw.globalGroupLevel !== undefined) item.globalGroupLevel = toInt(raw.globalGroupLevel);
        if (raw.globalGroupPoint !== undefined) item.globalGroupPoint = toInt(raw.globalGroupPoint);
        if (raw.memberTitleId !== undefined) item.titleId = toInt(raw.memberTitleId);
        if (raw.specialTitleExpireTime !== undefined)
          item.specialTitleExpireTime = toInt(raw.specialTitleExpireTime);
        if (typeof raw.autoRemark === 'string' && raw.autoRemark !== '')
          item.autoRemark = raw.autoRemark;
        if (raw.specialConcerned !== undefined) item.specialConcerned = toInt(raw.specialConcerned);
        if (raw.specialShield !== undefined) item.specialShield = toInt(raw.specialShield);
        if (raw.memberShowFlag !== undefined) item.memberShowFlag = toInt(raw.memberShowFlag);
        if (raw.memberShowNewFlag !== undefined)
          item.memberShowNewFlag = toInt(raw.memberShowNewFlag);
        if (raw.userShowFlag !== undefined) item.userShowFlag = toInt(raw.userShowFlag);
        if (raw.userShowFlagNew !== undefined) item.userShowFlagNew = toInt(raw.userShowFlagNew);
        if (raw.mssVipType !== undefined) item.mssVipType = toInt(raw.mssVipType);
        if (raw.bigClubFlag !== undefined) item.bigClubFlag = toInt(raw.bigClubFlag);
        if (raw.creditLevel !== undefined) item.creditLevel = toInt(raw.creditLevel);
        if (raw.memberFlag !== undefined) item.memberFlag = toInt(raw.memberFlag);
        if (raw.memberFlagEx !== undefined) item.memberFlagEx = toInt(raw.memberFlagEx);
        if (raw.memberMobileFlag !== undefined) item.memberMobileFlag = toInt(raw.memberMobileFlag);
        if (raw.memberFlagEx2 !== undefined) item.memberFlagEx2 = toInt(raw.memberFlagEx2);
        const itemUnmapped = mergeUnmapped(
          extractUnknownFields(raw),
          extractUnknownFields(uin, 'uin_'),
          extractUnknownFields(card, 'card_'),
          extractUnknownFields(level, 'level_'),
        );
        if (itemUnmapped) item.unmapped = itemUnmapped;
        return item;
      }),
      token: typeof body.token === 'string' ? body.token : '',
      ...(body.field3 !== undefined ? { field3: toInt(body.field3) } : {}),
      ...(body.memberChangeSeq !== undefined
        ? { memberChangeSeq: toInt(body.memberChangeSeq) }
        : {}),
      ...(body.memberCardChangeSeq !== undefined
        ? { memberCardChangeSeq: toInt(body.memberCardChangeSeq) }
        : {}),
      ...(pageUnmapped ? { unmapped: pageUnmapped } : {}),
    };
  };

  export const invoke = (
    nt: OidbNative,
    pid: number,
    params: Params,
  ): Promise<GroupMemberListPage> =>
    invokeOidb(nt, pid, FetchGroupMemberListPage as OidbSpec<Params, GroupMemberListPage>, params);
}
