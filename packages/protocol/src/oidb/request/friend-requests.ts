// 好友申请拉取与处理：
//   - 拉取普通好友申请列表 — 0x5CF_11（tag 3 = 6，清未读同命令用 tag 3 = 7）
//   - 同意/拒绝普通好友申请 — 0xB5D_44
//   - 可疑好友申请列表与处理 — 0xD69_0 / 0xD72_0
//
// 搬运/核对来源：
//   - `0xB5D_44` / `0xD69_0` / `0xD72_0` 搬运自 SnowLuma
//   - `0x5CF_11` 静态还原自 macOS QQ 7.0.1-52892 `wrapper.node`（`EncodePullBuddyReq` /
//     `DecodePullBuddyReq` / `DecodePullBuddyReqInternal`）
//
// `uinForm`：`0xD69_0` 列表与拒绝走 UIN 形态；`0x5CF_11`、`0xD72_0` 与 `0xB5D_44` 走 UID 形态。

import { message } from '../../protobuf';
import { invokeOidb, type OidbSpec } from '../invoke';
import { toInt } from '../shared';
import type { OidbNative } from '../../transport';

function toUint64(value: unknown): bigint {
  if (typeof value === 'bigint') return value >= 0n ? value : 0n;
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0)
    return BigInt(Math.trunc(value));
  if (typeof value === 'string' && /^\d+$/.test(value)) return BigInt(value);
  return 0n;
}

// ───────────────────── 普通好友申请列表 — 0x5CF_11 ─────────────────────

const INVALID_FRIEND_REQ_UID = 'u_invalid_______________';
const FRIEND_REQ_LIST_MAX_COUNT = 80;

const FRIEND_REQ_LIST_REQ = message([
  { name: 'version', tag: 1, type: 'uint32' },
  /** 6 = 拉取列表（7 = 清除未读）。 */
  { name: 'opType', tag: 3, type: 'uint32' },
  { name: 'selfUid', tag: 4, type: 'string' },
  { name: 'field5', tag: 5, type: 'uint32' },
  { name: 'count', tag: 6, type: 'uint32' },
  { name: 'field8', tag: 8, type: 'uint32' },
  /** 起始时间戳（unix 秒）；0 表示拉取最新一批，>0 时只保留更新的记录。 */
  { name: 'startTime', tag: 9, type: 'uint64' },
  { name: 'field12', tag: 12, type: 'uint32' },
  { name: 'field22', tag: 22, type: 'uint32' },
]);

const FRIEND_REQ_ITEM = message([
  { name: 'peerUid', tag: 2, type: 'string' },
  { name: 'status', tag: 3, type: 'uint32' },
  { name: 'timestamp', tag: 4, type: 'uint32' },
  { name: 'verifyMsg', tag: 5, type: 'string' },
  { name: 'source', tag: 6, type: 'string' },
  { name: 'commonFriendCount', tag: 7, type: 'uint32' },
  { name: 'commonGroupCount', tag: 8, type: 'uint32' },
  { name: 'sourceId', tag: 9, type: 'uint32' },
  { name: 'sourceGroupCode', tag: 14, type: 'uint64' },
]);

const FRIEND_REQ_LIST_RESP = message([
  {
    name: 'successRead',
    tag: 3,
    type: message([
      { name: 'over', tag: 2, type: 'uint32' },
      { name: 'list', tag: 7, type: FRIEND_REQ_ITEM, repeated: true },
    ]),
  },
]);

export interface FriendRequestRecord {
  /** 申请时间（unix 秒，对应本地库 21204）。 */
  timestamp: number;
  /** 对方 uid（对应本地库 21001）。 */
  peerUid: string;
  /** BuddyReqType 请求类型及处理结果（对应本地库 21505）。 */
  status: number;
  /** isInitiator：0 对方发起，1 自己发起（对应本地库 21502）。 */
  isInitiator: number;
  /** isDecide：0 未处理，1 已处理（对应本地库 21501）。 */
  isDecide: number;
  /** 验证留言（对应本地库 21508）。 */
  verifyMsg: string;
  /** 来源描述文本（对应本地库 21509）。 */
  source: string;
  /** 来源群号，非群来源为 0n（对应本地库 60001）。 */
  sourceGroupCode: bigint;
  commonFriendCount: number;
  commonGroupCount: number;
  sourceId: number;
}

export interface FriendRequestPage {
  over: boolean;
  requests: FriendRequestRecord[];
}

export interface FetchFriendRequestsParams {
  /** 自己的 uid。 */
  selfUid: string;
  /** 单次拉取数量，默认 80，上限 80。 */
  count?: number;
  /** 起始时间戳（unix 秒），默认 0 拉取最新一批。 */
  startTime?: number;
}

/** 按官方 `DecodePullBuddyReqInternal` 规则由 BuddyReqType 推导 isDecide / isInitiator。 */
function deriveFriendRequestFlags(status: number): { isDecide: number; isInitiator: number } {
  const isDecide = status > 1 && status !== 13 ? 1 : 0;
  const isInitiator =
    status === 0 || status === 13 || status === 4 || status === 5 || status === 6 ? 1 : 0;
  return { isDecide, isInitiator };
}

export namespace FetchFriendRequests {
  export const command = 0x5cf;
  export const subCommand = 11;
  export const reqSchema = FRIEND_REQ_LIST_REQ;
  export const respSchema = FRIEND_REQ_LIST_RESP;

  export type Params = FetchFriendRequestsParams;

  export const serialize = (p: Params): Record<string, unknown> => {
    const selfUid = String(p.selfUid ?? '').trim();
    if (!selfUid) throw new Error('selfUid 不能为空（uid map 可能未覆盖本账号）');
    const rawCount =
      p.count !== undefined && Number.isFinite(p.count)
        ? Math.floor(p.count)
        : FRIEND_REQ_LIST_MAX_COUNT;
    const count = Math.max(1, Math.min(FRIEND_REQ_LIST_MAX_COUNT, rawCount));
    const startTime =
      p.startTime !== undefined && Number.isFinite(p.startTime) && p.startTime > 0
        ? Math.floor(p.startTime)
        : 0;
    return {
      version: 1,
      opType: 6,
      selfUid,
      field5: 0,
      count,
      field8: 2,
      startTime,
      field12: 1,
      field22: 1,
    };
  };

  export const deserialize = (
    body: Record<string, unknown>,
    params?: Params,
  ): FriendRequestPage => {
    const successRead = body.successRead as Record<string, unknown> | undefined;
    if (!successRead) return { over: true, requests: [] };
    const startTime =
      params?.startTime !== undefined && Number.isFinite(params.startTime) && params.startTime > 0
        ? Math.floor(params.startTime)
        : 0;
    const rawList = (successRead.list as Record<string, unknown>[] | undefined) ?? [];
    const requests: FriendRequestRecord[] = [];
    for (const item of rawList.slice(0, FRIEND_REQ_LIST_MAX_COUNT)) {
      const peerUid = typeof item.peerUid === 'string' ? item.peerUid : '';
      if (!peerUid || peerUid === INVALID_FRIEND_REQ_UID) continue;
      const status = toInt(item.status);
      if (status === 11 || status >= 14) continue;
      const timestamp = toInt(item.timestamp);
      if (startTime > 0 && timestamp <= startTime) continue;
      const { isDecide, isInitiator } = deriveFriendRequestFlags(status);
      requests.push({
        timestamp,
        peerUid,
        status,
        isInitiator,
        isDecide,
        verifyMsg: typeof item.verifyMsg === 'string' ? item.verifyMsg : '',
        source: typeof item.source === 'string' ? item.source : '',
        sourceGroupCode: toUint64(item.sourceGroupCode),
        commonFriendCount: toInt(item.commonFriendCount),
        commonGroupCount: toInt(item.commonGroupCount),
        sourceId: toInt(item.sourceId),
      });
    }
    return {
      over: toInt(successRead.over) !== 0,
      requests,
    };
  };

  export const invoke = (
    nt: OidbNative,
    pid: number,
    params: Params,
  ): Promise<FriendRequestPage> =>
    invokeOidb(nt, pid, FetchFriendRequests as OidbSpec<Params, FriendRequestPage>, params);
}

// ───────────────────────── 好友申请 — 0xB5D_44 ─────────────────────────

const FRIEND_REQUEST_REQ = message([
  /** 3 = 同意，5 = 拒绝。 */
  { name: 'accept', tag: 1, type: 'uint32' },
  { name: 'targetUid', tag: 2, type: 'string' },
]);
const EMPTY_RESP = message([]);

export interface HandleFriendRequestParams {
  /** 申请方 uid（调用方已从本地库/资料解析好）。 */
  targetUid: string;
  /** true = 同意，false = 拒绝。 */
  approve: boolean;
}

export namespace HandleFriendRequest {
  export const command = 0xb5d;
  export const subCommand = 44;
  /** 真机实测不会签名（scripts/probe-sign.ts）。 */
  export const reqSchema = FRIEND_REQUEST_REQ;
  export const respSchema = EMPTY_RESP;

  export type Params = HandleFriendRequestParams;

  export const serialize = (p: Params): Record<string, unknown> => {
    const uid = String(p.targetUid ?? '').trim();
    if (!uid) throw new Error('targetUid 不能为空');
    return { accept: p.approve ? 3 : 5, targetUid: uid };
  };

  export const deserialize = (_body: Record<string, unknown>): void => {};

  export const invoke = (nt: OidbNative, pid: number, params: Params): Promise<void> =>
    invokeOidb(nt, pid, HandleFriendRequest as OidbSpec<Params, void>, params);
}

// ───────────────────────── 可疑好友申请列表 — 0xD69_0 ─────────────────────────

const DOUBT_LIST_INNER = message([
  { name: 'num', tag: 1, type: 'uint32' },
  { name: 'cookie', tag: 2, type: 'string' },
]);
const DOUBT_LIST_REQ = message([
  /** 1 = 拉取列表（拒绝时同一命令用 3 区分）。 */
  { name: 'field1', tag: 1, type: 'uint32' },
  { name: 'inner', tag: 2, type: DOUBT_LIST_INNER },
]);

const DOUBT_ITEM = message([
  { name: 'uid', tag: 1, type: 'string' },
  { name: 'nick', tag: 2, type: 'string' },
  { name: 'age', tag: 3, type: 'uint32' },
  { name: 'sex', tag: 4, type: 'uint32' },
  { name: 'msg', tag: 5, type: 'string' },
  { name: 'source', tag: 6, type: 'string' },
  { name: 'reason', tag: 7, type: 'string' },
  { name: 'reqTime', tag: 8, type: 'uint64' },
  { name: 'groupCode', tag: 9, type: 'uint64' },
  { name: 'commFriendNum', tag: 10, type: 'uint32' },
]);
const DOUBT_LIST_RESP = message([
  { name: 'status', tag: 1, type: 'uint32' },
  {
    name: 'body',
    tag: 2,
    type: message([
      { name: 'list', tag: 1, type: DOUBT_ITEM, repeated: true },
      { name: 'reason', tag: 2, type: 'string' },
    ]),
  },
]);

export interface DoubtFriendRequest {
  uid: string;
  nick: string;
  age: number;
  sex: number;
  message: string;
  source: string;
  reason: string;
  /** 申请时间（unix 秒）。 */
  requestTime: number;
  /** 来源群号（0 = 非群来源）。 */
  groupCode: number;
  commonFriendCount: number;
}

export interface FetchDoubtFriendRequestsParams {
  /** 一次拉多少条（官方默认 20 左右）。 */
  count?: number;
  /** 分页 cookie；首页传空串。 */
  cookie?: string;
}

export namespace FetchDoubtFriendRequests {
  export const command = 0xd69;
  export const subCommand = 0;
  /** 真机实测不会签名（scripts/probe-sign.ts）。 */
  export const uinForm = true;
  export const reqSchema = DOUBT_LIST_REQ;
  export const respSchema = DOUBT_LIST_RESP;

  export type Params = FetchDoubtFriendRequestsParams;

  export const serialize = (p: Params): Record<string, unknown> => ({
    field1: 1,
    inner: { num: p.count ?? 20, cookie: p.cookie ?? '' },
  });

  export const deserialize = (body: Record<string, unknown>): DoubtFriendRequest[] => {
    const inner = (body.body ?? {}) as Record<string, unknown>;
    return ((inner.list as Record<string, unknown>[] | undefined) ?? []).map((item) => ({
      uid: typeof item.uid === 'string' ? item.uid : '',
      nick: typeof item.nick === 'string' ? item.nick : '',
      age: toInt(item.age),
      sex: toInt(item.sex),
      message: typeof item.msg === 'string' ? item.msg : '',
      source: typeof item.source === 'string' ? item.source : '',
      reason: typeof item.reason === 'string' ? item.reason : '',
      requestTime: toInt(item.reqTime),
      groupCode: toInt(item.groupCode),
      commonFriendCount: toInt(item.commFriendNum),
    }));
  };

  export const invoke = (
    nt: OidbNative,
    pid: number,
    params: Params,
  ): Promise<DoubtFriendRequest[]> =>
    invokeOidb(nt, pid, FetchDoubtFriendRequests as OidbSpec<Params, DoubtFriendRequest[]>, params);
}

// ───────────────────────── 拒绝可疑好友申请 — 0xD69_0 ─────────────────────────

const DOUBT_REJECT_INNER = message([{ name: 'uid', tag: 1, type: 'string' }]);
const DOUBT_REJECT_REQ = message([
  /** 3 = 删除/拒绝（列表是 1）。 */
  { name: 'field1', tag: 1, type: 'uint32' },
  { name: 'inner', tag: 3, type: DOUBT_REJECT_INNER },
]);

export interface RejectDoubtFriendRequestParams {
  uid: string;
}

export namespace RejectDoubtFriendRequest {
  export const command = 0xd69;
  export const subCommand = 0;
  /** 真机实测不会签名（scripts/probe-sign.ts）。 */
  export const uinForm = true;
  export const reqSchema = DOUBT_REJECT_REQ;
  export const respSchema = EMPTY_RESP;

  export type Params = RejectDoubtFriendRequestParams;

  export const serialize = (p: Params): Record<string, unknown> => {
    const uid = String(p.uid ?? '').trim();
    if (!uid) throw new Error('uid 不能为空');
    return { field1: 3, inner: { uid } };
  };

  export const deserialize = (_body: Record<string, unknown>): void => {};

  export const invoke = (nt: OidbNative, pid: number, params: Params): Promise<void> =>
    invokeOidb(nt, pid, RejectDoubtFriendRequest as OidbSpec<Params, void>, params);
}

// ───────────────────────── 同意可疑好友申请 — 0xD72_0 ─────────────────────────

const DOUBT_APPROVE_REQ = message([
  { name: 'selfUid', tag: 1, type: 'string' },
  { name: 'targetUid', tag: 2, type: 'string' },
  { name: 'field3', tag: 3, type: 'uint32' },
  { name: 'field4', tag: 4, type: 'string' },
]);

export interface ApproveDoubtFriendRequestParams {
  /** 自己的 uid。 */
  selfUid: string;
  /** 申请方 uid。 */
  targetUid: string;
}

export namespace ApproveDoubtFriendRequest {
  export const command = 0xd72;
  export const subCommand = 0;
  /** 真机实测不会签名（scripts/probe-sign.ts）。 */
  export const reqSchema = DOUBT_APPROVE_REQ;
  export const respSchema = EMPTY_RESP;

  export type Params = ApproveDoubtFriendRequestParams;

  export const serialize = (p: Params): Record<string, unknown> => {
    const selfUid = String(p.selfUid ?? '').trim();
    const targetUid = String(p.targetUid ?? '').trim();
    if (!selfUid) throw new Error('selfUid 不能为空（uid map 可能未覆盖本账号）');
    if (!targetUid) throw new Error('targetUid 不能为空');
    return { selfUid, targetUid, field3: 0, field4: '' };
  };

  export const deserialize = (_body: Record<string, unknown>): void => {};

  export const invoke = (nt: OidbNative, pid: number, params: Params): Promise<void> =>
    invokeOidb(nt, pid, ApproveDoubtFriendRequest as OidbSpec<Params, void>, params);
}
