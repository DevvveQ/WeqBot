// 在线状态 / 自定义状态 / 输入状态 / 在线状态查询。
//
//   trpc.qq_new_tech.status_svc.StatusService.SetStatus — 设置在线 / 自定义状态
//   0xCD4_1 — 设置私聊「正在输入」等输入状态
//   0xFE1_2 key 27372 — 查询某个 uin 的在线 / 扩展状态
//   0x116C_1 — 按 UID 读取完整在线状态（含自定义状态）
//   0x116D_1 — 批量读取好友在线状态列表（含上线/最后在线时间、同屏在线）
//
// 搬运自 SnowLuma `core/src/bridge/apis/profile.ts`、
// `oidb-services/profile/set-input-status.ts`、`oidb-services/extras/get-stranger-status.ts`。
//
// 签名（scripts/probe-sign.ts）：
//   - `SetStatus` 三端都不签；官方 `MSFWhiteListConfig` 将其归入主连接白名单，
//     未注册的借用 SSO 连接上服务端可能直接回 0 字节空包（且旧 `StatSvc.SetStatusFromClient`
//     返回 cReplyCode=82），空回包必须按失败处理，不能误判为 `errCode=0`。
//   - 0xCD4_1 三端都不签。
//   - 0xFE1_2 Linux 不签、Windows 签（macOS 实测前跟 Windows）。

import { decode, message, type ProtoMessage } from '../../protobuf';
import { invokeOidb, invokeTrpc, type OidbSpec, type TrpcSpec } from '../invoke';
import { toInt } from '../shared';
import { requireInt32, requireUint32 } from '../write-validation';
import type { OidbNative, TrpcNative } from '../../transport';
import { BATTERY_STATUS, WEATHER_STATUS, type WeatherStatusDetails } from './status-business';

// ───────────────────────── 设置在线 / 自定义状态 ─────────────────────────

const SET_STATUS_CMD = 'trpc.qq_new_tech.status_svc.StatusService.SetStatus';

const STATUS_CUSTOM_EXT = message([
  { name: 'faceId', tag: 1, type: 'uint32' },
  { name: 'text', tag: 2, type: 'string' },
  { name: 'faceType', tag: 3, type: 'uint32' },
]);
const SET_STATUS_REQ = message([
  { name: 'status', tag: 1, type: 'int32' },
  { name: 'extStatus', tag: 2, type: 'int32', force: true },
  { name: 'batteryStatus', tag: 3, type: 'int32', force: true },
  { name: 'customExt', tag: 4, type: STATUS_CUSTOM_EXT },
]);
const SET_STATUS_RESP = message([
  { name: 'errCode', tag: 1, type: 'int32' },
  { name: 'errMsg', tag: 2, type: 'string' },
]);

export interface SetOnlineStatusParams {
  /** 10 在线 / 30 离开 / 50 忙碌 / 60 Q我吧 / 70 勿扰 / 40 隐身。 */
  status: number;
  /** 扩展状态（如 1028 听歌中）；0 = 无。 */
  extStatus?: number;
  batteryStatus?: number;
  /** 兼容桌面端账号设置的自定义状态参数。 */
  custom?: { faceId: number; wording: string; faceType: number };
}

export interface SetDiyOnlineStatusParams {
  /** 状态图标 id。 */
  faceId: number;
  /** 自定义状态文案。 */
  text: string;
  /** 图标类型。 */
  faceType: number;
}

export namespace SetOnlineStatus {
  export const cmd = SET_STATUS_CMD;
  /** 真机实测不会签名（scripts/probe-sign.ts）。 */
  export const reqSchema = SET_STATUS_REQ;
  export const respSchema = SET_STATUS_RESP;

  export type Params = SetOnlineStatusParams;

  export const serialize = (p: Params): Record<string, unknown> => {
    if (p.custom && (p.status !== 10 || p.extStatus !== 2000))
      throw new Error('自定义状态必须使用 status=10、extStatus=2000');
    if (p.custom && !p.custom.wording.trim()) throw new Error('自定义状态文案不能为空');
    return {
      status: requireInt32(requireUint32(p.status, 'status'), 'status'),
      extStatus: requireInt32(requireUint32(p.extStatus ?? 0, 'extStatus', true), 'extStatus'),
      batteryStatus: requireInt32(
        requireUint32(p.batteryStatus ?? 100, 'batteryStatus', true),
        'batteryStatus',
      ),
      ...(p.custom
        ? {
            customExt: {
              faceId: requireUint32(p.custom.faceId, 'faceId', true),
              text: p.custom.wording,
              faceType: requireUint32(p.custom.faceType, 'faceType', true),
            },
          }
        : {}),
    };
  };

  const EMPTY_REPLY_ERROR = 'QQ 未受理在线状态切换（返回空回执），请直接在 QQ 中切换';

  export const deserialize = (body: Record<string, unknown>): void => {
    const hasCode = typeof body.errCode === 'number' || typeof body.errCode === 'bigint';
    const hasMsg = typeof body.errMsg === 'string' && body.errMsg.length > 0;
    if (!hasCode && !hasMsg) {
      throw new Error(EMPTY_REPLY_ERROR);
    }
    const errMsg = typeof body.errMsg === 'string' ? body.errMsg : '';
    const errCode = toInt(body.errCode);
    // 服务端成功时可能回 "set status success"；其他非空文案都按失败处理。
    if (errCode !== 0 || (errMsg && errMsg !== 'set status success')) {
      throw new Error(`设置在线状态失败：code=${errCode} ${errMsg}`.trim());
    }
  };

  export const decodeResponse = (bytes: Uint8Array): void => {
    if (bytes.length === 0) {
      throw new Error(EMPTY_REPLY_ERROR);
    }
    deserialize(decode(SET_STATUS_RESP, bytes, { strict: true }));
  };

  export const invoke = (nt: TrpcNative, pid: number, params: Params): Promise<void> =>
    invokeTrpc(nt, pid, SetOnlineStatus as TrpcSpec<Params, void>, params);
}

export namespace SetDiyOnlineStatus {
  export const cmd = SET_STATUS_CMD;
  /** 真机实测不会签名（scripts/probe-sign.ts）。 */
  export const reqSchema = SET_STATUS_REQ;
  export const respSchema = SET_STATUS_RESP;

  export type Params = SetDiyOnlineStatusParams;

  export const serialize = (p: Params): Record<string, unknown> => {
    return SetOnlineStatus.serialize({
      // 官方客户端固定 status=10 / extStatus=2000 表示「自定义状态」。
      status: 10,
      extStatus: 2000,
      batteryStatus: 0,
      custom: { faceId: p.faceId, wording: String(p.text ?? ''), faceType: p.faceType },
    });
  };

  export const deserialize = SetOnlineStatus.deserialize;
  export const decodeResponse = SetOnlineStatus.decodeResponse;

  export const invoke = (nt: TrpcNative, pid: number, params: Params): Promise<void> =>
    invokeTrpc(nt, pid, SetDiyOnlineStatus as TrpcSpec<Params, void>, params);
}

// ───────────────────────── 输入状态 — 0xCD4_1 ─────────────────────────

const INPUT_STATUS_BODY = message([
  { name: 'uid', tag: 1, type: 'string' },
  { name: 'chatType', tag: 2, type: 'uint32' },
  { name: 'eventType', tag: 3, type: 'uint32' },
]);
const INPUT_STATUS_REQ = message([{ name: 'reqBody', tag: 1, type: INPUT_STATUS_BODY }]);
const INPUT_STATUS_RESP = message([]);

export interface SetInputStatusParams {
  /** 目标对方 uid。 */
  targetUid: string;
  /** 事件类型（如 1 = 正在输入）。 */
  eventType: number;
}

export namespace SetInputStatus {
  export const command = 0xcd4;
  export const subCommand = 1;
  /** 真机实测不会签名（scripts/probe-sign.ts）。 */
  export const reqSchema = INPUT_STATUS_REQ;
  export const respSchema = INPUT_STATUS_RESP;

  export type Params = SetInputStatusParams;

  export const serialize = (p: Params): Record<string, unknown> => {
    const uid = String(p.targetUid ?? '').trim();
    if (!uid) throw new Error('targetUid 不能为空');
    return {
      reqBody: {
        uid,
        // 0 = 好友会话（当前只支持这一种）。
        chatType: 0,
        eventType: p.eventType,
      },
    };
  };

  export const deserialize = (_body: Record<string, unknown>): void => {};

  export const invoke = (nt: OidbNative, pid: number, params: Params): Promise<void> =>
    invokeOidb(nt, pid, SetInputStatus as OidbSpec<Params, void>, params);
}

// ───────────────────────── 在线状态查询 — 0xFE1_2 key 27372 ─────────────────────────

/** 在线状态属性键。 */
const STATUS_PROPERTY_KEY = 27372;

const STATUS_KEY = message([{ name: 'key', tag: 1, type: 'uint32' }]);
const STATUS_REQ = message([
  { name: 'uin', tag: 1, type: 'uint32' },
  { name: 'keys', tag: 3, type: STATUS_KEY, repeated: true },
]);
const STATUS_RESP = message([
  {
    name: 'data',
    tag: 1,
    type: message([
      {
        name: 'properties',
        tag: 2,
        type: message([
          {
            name: 'entries',
            tag: 1,
            type: message([
              { name: 'key', tag: 1, type: 'uint32' },
              { name: 'value', tag: 2, type: 'uint32' },
            ]),
            repeated: true,
          },
        ]),
      },
    ]),
  },
]);

export interface UserOnlineStatus {
  /** 主状态：10 在线 / 30 离开 / 50 忙碌 / 60 Q我吧 / 70 勿扰 / 40 隐身 / 0 离线。 */
  status: number;
  /** 扩展状态（听歌中 1028 等）。 */
  extStatus: number;
}

/**
 * 状态字是 QQ 的打包值：≤10 表示纯状态 ×10；否则低字节进状态、高位是扩展状态。
 * 与 SnowLuma `unpackStatusWord` 一致。
 */
export function unpackStatusWord(raw: number | bigint): UserOnlineStatus {
  const value = typeof raw === 'bigint' ? raw : BigInt(raw);
  if (value <= 10n) {
    return { status: Number(value) * 10, extStatus: 0 };
  }
  const packed = Number(value);
  const status = (packed & 0xff00) + ((packed >>> 16) & 0xff);
  return { status: 10, extStatus: status };
}

export interface GetUserOnlineStatusParams {
  uin: number;
}

export namespace GetUserOnlineStatus {
  export const command = 0xfe1;
  export const subCommand = 2;
  /** Linux 不签，Windows 签（scripts/probe-sign.ts / issue #126）。 */
  export const uinForm = true;
  export const reqSchema = STATUS_REQ;
  export const respSchema = STATUS_RESP;

  export type Params = GetUserOnlineStatusParams;

  export const serialize = (p: Params): Record<string, unknown> => {
    if (!Number.isSafeInteger(p.uin) || p.uin <= 0) {
      throw new Error(`uin 必须是正整数，收到 ${String(p.uin)}`);
    }
    return { uin: p.uin, keys: [{ key: STATUS_PROPERTY_KEY }] };
  };

  /** 没有该属性时返回 null（对方可能未暴露在线状态）。 */
  export const deserialize = (body: Record<string, unknown>): UserOnlineStatus | null => {
    const data = (body.data ?? {}) as Record<string, unknown>;
    const properties = (data.properties ?? {}) as Record<string, unknown>;
    const entries = (properties.entries as Record<string, unknown>[] | undefined) ?? [];
    const hit = entries.find((entry) => toInt(entry.key) === STATUS_PROPERTY_KEY);
    if (!hit || hit.value === undefined || hit.value === null) return null;
    return unpackStatusWord(toInt(hit.value));
  };

  export const invoke = (
    nt: OidbNative,
    pid: number,
    params: Params,
  ): Promise<UserOnlineStatus | null> =>
    invokeOidb(nt, pid, GetUserOnlineStatus as OidbSpec<Params, UserOnlineStatus | null>, params);
}

// 桌面 QQ 7.0.3-54395：ProfileStatusWorker::GetStatus → EncodeGetFrdReq / DecodeGetFrdRsp。
const CONTACT_STATUS_REQ = message([
  { name: 'uid', tag: 1, type: 'string' },
  { name: 'queryStatus', tag: 2, type: 'uint32' },
  { name: 'context', tag: 3, type: 'bytes', force: true },
  { name: 'includeDetails', tag: 4, type: 'uint32' },
  { name: 'socialSwitch', tag: 6, type: 'uint32', force: true },
]);
const CONTACT_STATUS_WEATHER = message([
  { name: 'condition', tag: 1, type: 'string' },
  { name: 'conditionCode', tag: 2, type: 'string' },
  { name: 'regionCode', tag: 3, type: 'uint32' },
  { name: 'observedAt', tag: 4, type: 'uint32' },
  { name: 'city', tag: 5, type: 'string' },
  { name: 'district', tag: 6, type: 'string' },
  { name: 'temperature', tag: 7, type: 'string' },
  { name: 'tip', tag: 9, type: 'string' },
]);
const CONTACT_STATUS_RESP = message([
  { name: 'uid', tag: 1, type: 'string' },
  { name: 'status', tag: 2, type: 'int32' },
  { name: 'extStatus', tag: 10, type: 'int32' },
  { name: 'batteryStatus', tag: 11, type: 'uint32' },
  { name: 'details', tag: 14, type: 'bytes' },
  { name: 'effectiveStatus', tag: 17, type: 'int32' },
  { name: 'alternateUid', tag: 21, type: 'string' },
]);

export interface ContactOnlineStatus extends UserOnlineStatus {
  uid: string;
  customStatus?: { faceId: number; text: string; faceType: number };
  weather?: WeatherStatusDetails;
  battery?: { percent: number; charging: boolean };
}

function decodeDetails(schema: ProtoMessage, bytes: unknown): Record<string, unknown> | undefined {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) return undefined;
  try {
    return decode(schema, bytes);
  } catch {
    return undefined;
  }
}

function contactWeather(bytes: unknown): WeatherStatusDetails | undefined {
  const raw = decodeDetails(CONTACT_STATUS_WEATHER, bytes);
  if (!raw) return undefined;
  const condition = typeof raw.condition === 'string' ? raw.condition : '';
  const city = typeof raw.city === 'string' ? raw.city : '';
  const district = typeof raw.district === 'string' ? raw.district : '';
  const tip = typeof raw.tip === 'string' ? raw.tip : '';
  if (!condition && !city && !district && !tip) return undefined;
  return {
    condition,
    conditionCode: typeof raw.conditionCode === 'string' ? raw.conditionCode : '',
    regionCode: toInt(raw.regionCode),
    observedAt: toInt(raw.observedAt),
    city,
    district,
    temperature: toInt(raw.temperature),
    tip,
  };
}

function contactBattery(value: unknown): { percent: number; charging: boolean } | undefined {
  if (value === undefined || value === null) return undefined;
  const raw = toInt(value);
  const percent = raw & 0x7f;
  if (percent > 100) return undefined;
  return { percent, charging: (raw & 0x80) !== 0 };
}

export namespace GetContactOnlineStatus {
  export const command = 0x116c;
  export const subCommand = 1;
  export const reqSchema = CONTACT_STATUS_REQ;
  export const respSchema = CONTACT_STATUS_RESP;

  export const serialize = (uid: string): Record<string, unknown> => ({
    uid,
    queryStatus: 1,
    context: new Uint8Array(),
    includeDetails: 1,
    socialSwitch: 0,
  });

  export function deserialize(body: Record<string, unknown>): ContactOnlineStatus | null {
    const uid = body.uid || body.alternateUid;
    const status = body.effectiveStatus ?? body.status;
    if (typeof uid !== 'string' || !uid || status === undefined) return null;
    const rawStatus = toInt(status);
    const extStatus = toInt(body.extStatus);
    const details = body.details;
    const custom = extStatus === 2000 ? decodeDetails(STATUS_CUSTOM_EXT, details) : undefined;
    const weather = extStatus === WEATHER_STATUS ? contactWeather(details) : undefined;
    const battery = extStatus === BATTERY_STATUS ? contactBattery(body.batteryStatus) : undefined;
    return {
      uid,
      // 0x116c_1 返回 Android AppRuntime.Status 的 online=11，WeQ 使用 10。
      status: rawStatus === 11 ? 10 : rawStatus,
      extStatus,
      ...(extStatus === 2000 && custom && typeof custom.text === 'string'
        ? {
            customStatus: {
              text: custom.text,
              faceId: toInt(custom.faceId),
              faceType: toInt(custom.faceType),
            },
          }
        : {}),
      ...(weather ? { weather } : {}),
      ...(battery ? { battery } : {}),
    };
  }

  export const invoke = (nt: OidbNative, pid: number, uid: string) =>
    invokeOidb(
      nt,
      pid,
      GetContactOnlineStatus as OidbSpec<string, ContactOnlineStatus | null>,
      uid,
    );
}

// ───────────────────────── 批量在线状态列表 — 0x116D_1 ─────────────────────────

/**
 * 0x116D_1 批量在线状态列表。
 *
 * 请求只带当前账号 uid 和一组固定开关，服务端返回最近一次在线状态快照列表。
 * 与 0x116C_1 的单条查询相比，单条里多出的关键语义：
 *   - tag 21 内层 tag 1：状态更新时间（Unix 秒；切换状态时刷新，重新登录不刷新，需手动离线或全部设备下线后再上线；0 = 未知）
 *   - tag 24：同屏在线标记（1 = 同屏在线）
 *   - tag 25：最后在线/活跃时间（Unix 秒；在线时持续刷新，下线后停在最后一次）
 *   - tag 20：状态详情（自定义状态 / 天气），tag 17：电量字段
 *   - tag 15：在线终端文案（如「手机在线」），下线后不会清空
 */
const ONLINE_STATUS_LIST_REQ = message([
  { name: 'uid', tag: 1, type: 'string' },
  { name: 'field5', tag: 5, type: 'uint32' },
  { name: 'field7', tag: 7, type: 'uint32', force: true },
  { name: 'field8', tag: 8, type: 'uint32' },
  { name: 'field9', tag: 9, type: 'uint32' },
  { name: 'field10', tag: 10, type: 'uint32' },
  { name: 'field11', tag: 11, type: 'uint32' },
  { name: 'field100', tag: 100, type: 'uint32', force: true },
  { name: 'field101', tag: 101, type: 'uint32' },
]);

const STATUS_UPDATE = message([{ name: 'timestamp', tag: 1, type: 'uint32' }]);

const ONLINE_STATUS_LIST_ITEM = message([
  { name: 'uid', tag: 1, type: 'string' },
  { name: 'status', tag: 2, type: 'uint32' },
  { name: 'field3', tag: 3, type: 'uint32' },
  { name: 'field5', tag: 5, type: 'uint32' },
  { name: 'field6', tag: 6, type: 'uint32' },
  { name: 'field10', tag: 10, type: 'uint32' },
  { name: 'field11', tag: 11, type: 'uint32' },
  { name: 'field12', tag: 12, type: 'uint32' },
  { name: 'field13', tag: 13, type: 'uint32' },
  { name: 'field14', tag: 14, type: 'uint32' },
  { name: 'statusText', tag: 15, type: 'string' },
  { name: 'extStatus', tag: 16, type: 'uint32' },
  { name: 'batteryStatus', tag: 17, type: 'uint32' },
  { name: 'field18', tag: 18, type: 'bytes' },
  { name: 'field19', tag: 19, type: 'bytes' },
  { name: 'details', tag: 20, type: 'bytes' },
  { name: 'statusUpdate', tag: 21, type: STATUS_UPDATE },
  { name: 'field22', tag: 22, type: 'uint32' },
  { name: 'sameScreenOnline', tag: 24, type: 'uint32' },
  { name: 'lastOnlineAt', tag: 25, type: 'uint32' },
]);

const ONLINE_STATUS_LIST_RESP = message([
  { name: 'uid', tag: 1, type: 'string' },
  { name: 'field2', tag: 2, type: 'uint32' },
  { name: 'field3', tag: 3, type: 'uint32' },
  { name: 'entries', tag: 5, type: ONLINE_STATUS_LIST_ITEM, repeated: true },
  { name: 'field100', tag: 100, type: 'uint32' },
  { name: 'field101', tag: 101, type: 'uint32' },
]);

export interface ContactOnlineStatusListItem {
  uid: string;
  /** 主状态：10 在线 / 11 移动端在线（统一折算为 10）/ 20 无详情；其余原样保留。 */
  status: number;
  /** 在线终端文案，如「手机在线」「电脑在线」。 */
  statusText?: string;
  /** 扩展状态（1028 听歌中、1030 天气、2000 自定义状态、1000 电量等）。 */
  extStatus?: number;
  /** 状态更新时间（Unix 秒，对应 tag 21 内层 tag 1；0/缺失不输出）。 */
  statusUpdatedAt?: number;
  /** 最后在线/活跃时间（Unix 秒，对应 tag 25）。 */
  lastOnlineAt?: number;
  /** 同屏在线（tag 24 == 1）。 */
  sameScreenOnline: boolean;
  customStatus?: { faceId: number; text: string; faceType: number };
  weather?: WeatherStatusDetails;
  battery?: { percent: number; charging: boolean };
}

function deserializeOnlineStatusListItem(
  raw: Record<string, unknown>,
): ContactOnlineStatusListItem | null {
  const uid = typeof raw.uid === 'string' ? raw.uid : '';
  if (!uid) return null;
  const rawStatus = toInt(raw.status);
  const hasExtStatus = raw.extStatus !== undefined && raw.extStatus !== null;
  const extStatus = hasExtStatus ? toInt(raw.extStatus) : undefined;
  const details = raw.details;
  const custom = extStatus === 2000 ? decodeDetails(STATUS_CUSTOM_EXT, details) : undefined;
  const weather = extStatus === WEATHER_STATUS ? contactWeather(details) : undefined;
  const battery = extStatus === BATTERY_STATUS ? contactBattery(raw.batteryStatus) : undefined;
  const statusUpdate = raw.statusUpdate as Record<string, unknown> | undefined;
  const statusUpdatedAt = statusUpdate ? toInt(statusUpdate.timestamp) : 0;
  const lastOnlineAt = toInt(raw.lastOnlineAt);
  const statusText =
    typeof raw.statusText === 'string' && raw.statusText.length > 0 ? raw.statusText : undefined;
  const item: ContactOnlineStatusListItem = {
    uid,
    status: rawStatus === 11 ? 10 : rawStatus,
    sameScreenOnline: toInt(raw.sameScreenOnline) === 1,
  };
  if (statusText !== undefined) item.statusText = statusText;
  if (extStatus !== undefined) item.extStatus = extStatus;
  if (statusUpdatedAt > 0) item.statusUpdatedAt = statusUpdatedAt;
  if (lastOnlineAt > 0) item.lastOnlineAt = lastOnlineAt;
  if (extStatus === 2000 && custom && typeof custom.text === 'string') {
    item.customStatus = {
      text: custom.text,
      faceId: toInt(custom.faceId),
      faceType: toInt(custom.faceType),
    };
  }
  if (weather) item.weather = weather;
  if (battery) item.battery = battery;
  return item;
}

export namespace GetContactOnlineStatusList {
  export const command = 0x116d;
  export const subCommand = 1;
  export const reqSchema = ONLINE_STATUS_LIST_REQ;
  export const respSchema = ONLINE_STATUS_LIST_RESP;

  export type Params = string;
  export type Item = ContactOnlineStatusListItem;

  export const serialize = (uid: string): Record<string, unknown> => {
    const value = String(uid ?? '').trim();
    if (!value) throw new Error('uid 不能为空');
    return {
      uid: value,
      field5: 1,
      field7: 0,
      field8: 1,
      field9: 1,
      field10: 1,
      field11: 1,
      field100: 0,
      field101: 400,
    };
  };

  export const deserialize = (body: Record<string, unknown>): ContactOnlineStatusListItem[] => {
    const rawEntries = (body.entries as Record<string, unknown>[] | undefined) ?? [];
    const result: ContactOnlineStatusListItem[] = [];
    for (const raw of rawEntries) {
      if (!raw || typeof raw !== 'object') continue;
      const item = deserializeOnlineStatusListItem(raw);
      if (item) result.push(item);
    }
    return result;
  };

  export const invoke = (
    nt: OidbNative,
    pid: number,
    uid: string,
  ): Promise<ContactOnlineStatusListItem[]> =>
    invokeOidb(
      nt,
      pid,
      GetContactOnlineStatusList as OidbSpec<string, ContactOnlineStatusListItem[]>,
      uid,
    );
}
