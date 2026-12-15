import { encode, message } from '../protobuf';
import { invokeOidb } from './invoke';
import { requireUid, requireUint32, responseObject } from './write-validation';
import type { OidbNative } from '../transport';

const TARGET = message([
  { name: 'uin', tag: 3, type: 'uint64' },
  { name: 'uid', tag: 7, type: 'string' },
]);
const CHANGE = message([
  { name: 'target', tag: 1, type: TARGET },
  { name: 'remark', tag: 2, type: 'string' },
]);
const ERROR = message([
  { name: 'code', tag: 2, type: 'int32' },
  { name: 'message', tag: 3, type: 'string' },
]);
const GROUP_SIGN = message([{ name: 'groupCode', tag: 1, type: 'uint64' }]);
const TEMP_CHAT_SIGN = message([
  { name: 'c2cType', tag: 6, type: 'uint32', force: true },
  { name: 'serviceType', tag: 7, type: 'uint32', force: true },
  { name: 'sig', tag: 12, type: 'bytes' },
]);
const STRANGER_REMARK_ITEM = message([
  { name: 'account', tag: 1, type: TARGET },
  { name: 'remark', tag: 2, type: 'string' },
  { name: 'lastTime', tag: 3, type: 'uint32' },
  { name: 'nick', tag: 4, type: 'string' },
  { name: 'uin', tag: 5, type: 'uint64' },
]);

/**
 * 备注写入场景（对应 NTQQ `RemarkSceneId`）。
 * - `0` (`FRIEND`): 普通好友（默认）
 * - `1` (`GROUP`): 同群非好友，需提供 `groupCode`
 * - `2` (`TEMP_CHAT`): 临时会话非好友，需提供 `c2cType`、`serviceType`、`sig`
 */
export const REMARK_SCENE = {
  FRIEND: 0,
  GROUP: 1,
  TEMP_CHAT: 2,
} as const;

export type RemarkScene = (typeof REMARK_SCENE)[keyof typeof REMARK_SCENE];

export type RemarkSign =
  | { scene: typeof REMARK_SCENE.FRIEND }
  | { scene: typeof REMARK_SCENE.GROUP; groupCode: number | bigint }
  | {
      scene: typeof REMARK_SCENE.TEMP_CHAT;
      c2cType: number;
      serviceType: number;
      sig: Uint8Array;
    };

export interface SetFriendRemarkParams {
  uid: string;
  remark: string;
  /** 非好友备注场景上下文；省略或 `scene: 0` 表示普通好友。 */
  sign?: RemarkSign;
}

export interface StrangerRemarkItem {
  uid: string;
  uin: string;
  remark: string;
  nick: string;
  lastTime: number;
}

export interface FetchStrangerRemarksParams {
  /** 分页游标，首页传 `0`（或 `0n`），后续页传上一页的 `nextBegin`。 */
  begin?: number | bigint;
  /** 每页条数，默认与官方客户端一致为 `300`。 */
  count?: number;
}

export interface FetchStrangerRemarksPage {
  items: StrangerRemarkItem[];
  nextBegin: bigint;
  lastTime: number;
}

function requirePositiveUint64(value: number | bigint, name: string): bigint {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${name} 必须是有效的正整数`);
    return BigInt(value);
  }
  if (value <= 0n || value > 0xffffffffffffffffn) throw new Error(`${name} 超出 uint64 范围`);
  return value;
}

function requireNonNegativeUint64(value: number | bigint, name: string): bigint {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${name} 必须是非负整数`);
    return BigInt(value);
  }
  if (value < 0n || value > 0xffffffffffffffffn) throw new Error(`${name} 超出 uint64 范围`);
  return value;
}

function encodeRemarkSign(sign: RemarkSign | undefined): {
  scene: RemarkScene;
  signBytes?: Uint8Array;
} {
  if (!sign || sign.scene === REMARK_SCENE.FRIEND) {
    return { scene: REMARK_SCENE.FRIEND };
  }
  if (sign.scene === REMARK_SCENE.GROUP) {
    const groupCode = requirePositiveUint64(sign.groupCode, '同群备注群号');
    return {
      scene: REMARK_SCENE.GROUP,
      signBytes: encode(GROUP_SIGN, { groupCode }),
    };
  }
  if (sign.scene === REMARK_SCENE.TEMP_CHAT) {
    const c2cType = requireUint32(sign.c2cType, '临时会话 c2cType', true);
    const serviceType = requireUint32(sign.serviceType, '临时会话 serviceType', true);
    if (!(sign.sig instanceof Uint8Array) || sign.sig.length === 0) {
      throw new Error('临时会话备注缺少有效签名');
    }
    return {
      scene: REMARK_SCENE.TEMP_CHAT,
      signBytes: encode(TEMP_CHAT_SIGN, { c2cType, serviceType, sig: sign.sig }),
    };
  }
  throw new Error('不支持的备注场景');
}

export namespace SetFriendRemark {
  export const command = 0x912e;
  export const subCommand = 0;
  export const reqSchema = message([
    { name: 'change', tag: 1, type: CHANGE },
    { name: 'scene', tag: 2, type: 'uint32', force: true },
    { name: 'sign', tag: 3, type: 'bytes' },
  ]);
  export const respSchema = message([
    { name: 'result', tag: 1, type: CHANGE },
    { name: 'error', tag: 3, type: ERROR },
  ]);
  export function serialize(p: SetFriendRemarkParams): Record<string, unknown> {
    if (!p.remark) throw new Error('清除好友备注请使用独立清除命令');
    const { scene, signBytes } = encodeRemarkSign(p.sign);
    return {
      change: { target: { uid: requireUid(p.uid) }, remark: p.remark },
      scene,
      ...(signBytes ? { sign: signBytes } : {}),
    };
  }
  export function deserialize(body: Record<string, unknown>): { uid: string; remark: string } {
    if (body.error !== undefined) {
      const error = responseObject(body.error, '好友备注错误');
      throw new Error(
        `好友备注设置失败：${String(error.code ?? '未知')} ${String(error.message ?? '')}`,
      );
    }
    const result = responseObject(body.result, '好友备注');
    const target = responseObject(result.target, '好友备注目标');
    if (typeof result.remark !== 'string') throw new Error('好友备注响应缺少确认值');
    return { uid: requireUid(String(target.uid ?? '')), remark: result.remark };
  }
  export async function invoke(
    nt: OidbNative,
    pid: number,
    p: SetFriendRemarkParams,
  ): Promise<void> {
    const result = await invokeOidb(nt, pid, SetFriendRemark, p);
    if (result.uid !== p.uid || result.remark !== p.remark)
      throw new Error('好友备注响应目标或值不匹配');
  }
}

/** 0x912F_0 清除备注；NTQQ 对好友与非好友共用此命令，仅传目标 UID。 */
export namespace ClearFriendRemark {
  export const command = 0x912f;
  export const subCommand = 0;
  export const reqSchema = message([{ name: 'target', tag: 1, type: TARGET }]);
  export const respSchema = message([{ name: 'error', tag: 3, type: ERROR }]);
  export const serialize = (p: { uid: string }): Record<string, unknown> => ({
    target: { uid: requireUid(p.uid) },
  });
  export function deserialize(body: Record<string, unknown>): void {
    if (body.error !== undefined) {
      const error = responseObject(body.error, '好友备注错误');
      throw new Error(
        `清除好友备注失败：${String(error.code ?? '未知')} ${String(error.message ?? '')}`,
      );
    }
  }
  export const invoke = (nt: OidbNative, pid: number, p: { uid: string }): Promise<void> =>
    invokeOidb(nt, pid, ClearFriendRemark, p);
}

/** 0x9130_0 拉取当前账号云端非好友备注列表（支持游标分页）。 */
export namespace FetchStrangerRemarks {
  export const command = 0x9130;
  export const subCommand = 0;
  export const defaultPageSize = 300;
  export const reqSchema = message([
    { name: 'seq', tag: 1, type: 'uint32', force: true },
    { name: 'count', tag: 2, type: 'uint32' },
    { name: 'begin', tag: 3, type: 'uint64', force: true },
    { name: 'field4', tag: 4, type: 'uint32' },
    { name: 'field5', tag: 5, type: 'uint32' },
  ]);
  export const respSchema = message([
    { name: 'items', tag: 1, repeated: true, type: STRANGER_REMARK_ITEM },
    { name: 'nextBegin', tag: 2, type: 'uint64' },
    { name: 'lastTime', tag: 3, type: 'uint64' },
  ]);
  export function serialize(p: FetchStrangerRemarksParams = {}): Record<string, unknown> {
    const count = requireUint32(p.count ?? defaultPageSize, '非好友备注每页条数');
    const begin = requireNonNegativeUint64(p.begin ?? 0n, '非好友备注分页游标');
    return { seq: 0, count, begin, field4: 1, field5: 1 };
  }
  export function deserialize(body: Record<string, unknown>): FetchStrangerRemarksPage {
    const rawItems = Array.isArray(body.items) ? body.items : [];
    const items: StrangerRemarkItem[] = [];
    for (const raw of rawItems) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const entry = raw as Record<string, unknown>;
      const account =
        entry.account && typeof entry.account === 'object' && !Array.isArray(entry.account)
          ? (entry.account as Record<string, unknown>)
          : null;
      const uid = typeof account?.uid === 'string' ? account.uid.trim() : '';
      if (!uid) continue;
      const remark = typeof entry.remark === 'string' ? entry.remark : '';
      const nick = typeof entry.nick === 'string' ? entry.nick : '';
      const rawUin = entry.uin ?? account?.uin;
      const uin =
        typeof rawUin === 'bigint' && rawUin > 0n
          ? rawUin.toString()
          : typeof rawUin === 'number' && Number.isSafeInteger(rawUin) && rawUin > 0
            ? String(rawUin)
            : '';
      const rawLastTime = Number(entry.lastTime ?? 0);
      const lastTime = remark && Number.isFinite(rawLastTime) && rawLastTime > 0 ? rawLastTime : 0;
      items.push({ uid, uin, remark, nick, lastTime });
    }
    const nextBegin =
      typeof body.nextBegin === 'bigint'
        ? body.nextBegin
        : typeof body.nextBegin === 'number' && Number.isSafeInteger(body.nextBegin)
          ? BigInt(body.nextBegin)
          : 0n;
    const rawLastTime = Number(body.lastTime ?? 0);
    const lastTime = Number.isFinite(rawLastTime) && rawLastTime > 0 ? rawLastTime : 0;
    return { items, nextBegin, lastTime };
  }
  export function invoke(
    nt: OidbNative,
    pid: number,
    p: FetchStrangerRemarksParams = {},
  ): Promise<FetchStrangerRemarksPage> {
    return invokeOidb(nt, pid, FetchStrangerRemarks, p);
  }
  export async function fetchAll(
    nt: OidbNative,
    pid: number,
    options?: { maxPages?: number; count?: number },
  ): Promise<{ items: StrangerRemarkItem[]; lastTime: number }> {
    const maxPages = options?.maxPages ?? 50;
    const count = options?.count ?? defaultPageSize;
    const byUid = new Map<string, StrangerRemarkItem>();
    const seen = new Set<bigint>([0n]);
    let begin = 0n;
    let lastTime = 0;
    for (let page = 0; page < maxPages; page++) {
      const resp = await invoke(nt, pid, { begin, count });
      if (resp.lastTime > lastTime) lastTime = resp.lastTime;
      for (const item of resp.items) byUid.set(item.uid, item);
      if (resp.nextBegin === 0n || seen.has(resp.nextBegin)) break;
      seen.add(resp.nextBegin);
      begin = resp.nextBegin;
    }
    return { items: [...byUid.values()], lastTime };
  }
}
