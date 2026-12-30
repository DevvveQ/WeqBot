// 红包皮肤信息 — trpc.qpay.red_pack_skin.Skin.SsoGetSkinInfo
//
// 红包封皮（红包皮肤）的元数据查询：给定一个皮肤 id（skin_id），换回它的名称、
// 封面图 / 预览图 / 背景图等一组 CDN 外链，以及「领取同款封面」的跳转地址。
//
// 命令字本身已经说明了用途（红红包皮肤），请求 / 响应结构逐字段对照真机回包：
//
//   请求（43 字节）
//     f1 = trace id（UUID 字符串）。服务端**不回带、也不校验** —— 实测随机 v4 /
//          全零 / 非 UUID / 空串，回包逐字节完全一致，所以这里硬编码全零。
//     f3 = skin_id（红包皮肤 id）
//     f6 = 0（未见变化的开关）
//
//   响应
//     f1 = 服务端下发的 trace id（恒为固定值，与请求 f1 无关）
//     f4 = 皮肤详情
//     f5 = 缓存 TTL（秒）
//
// `needSign=false`：这条命令的 `SecSign/SecToken` 不需要，裸 body 直接发就回正常数据。

import { message } from '../../protobuf';
import { invokeTrpc, type TrpcSpec } from '../invoke';
import { toInt } from '../shared';
import type { TrpcNative } from '../../transport';

const CMD = 'trpc.qpay.red_pack_skin.Skin.SsoGetSkinInfo';
const USER_CMD = 'trpc.qpay.red_pack_skin.Skin.SsoGetUserSkin';

/** 请求里 f1 的占位 trace id。服务端忽略它，固定用全零。 */
export const RED_PACK_SKIN_TRACE_ID = '00000000-0000-0000-0000-000000000000';

/**
 * 一只红包皮肤的信息。
 *
 * `id`/`name`/`state` 是确定含义；其余字段是回包里逐个 tag 解出来的图链与文案，
 * 命名按「它是什么」而非「二进制文档怎么叫」，没有文档依据的不臆造语义。
 */
export interface RedPackSkinInfo {
  /** f4.1：皮肤 id（与请求 f3 一致）。 */
  id: number;
  /** f4.2：状态，1 = 生效/在售。 */
  state: number;
  /** f4.3：皮肤名称，如「生日祝福」。 */
  name: string;
  /** f4.4：来源标注 + 封面图。 */
  cover: RedPackSkinCover;
  /** f4.5：跳转按钮。 */
  jump: RedPackSkinJump;
  /** f4.8：主图（横幅 / 详情大头图）。 */
  image: string;
  /** f4.9：预览图（聊天列表小图）。 */
  preview: string;
  /** f4.10：弹窗预览图。 */
  popup: string;
  /** f4.11：封面背景。 */
  background: RedPackSkinImage;
  /** f4.21：补充文案（如「免费领取」），部分皮肤没有。 */
  label: string;
  /** f4.26：附加图，部分皮肤为空。 */
  extra: string;
}

/** f4.4：来源标注 + 封面图。 */
export interface RedPackSkinCover {
  /** f4.4.1：来源标注，如「腾讯设计开放平台」。 */
  label: string;
  /** f4.4.2：封面图外链。 */
  url: string;
}

/** f4.5：跳转按钮（一般指向「领取同款封面」页）。 */
export interface RedPackSkinJump {
  /** f4.5.1：按钮文案，如「领取同款封面」。 */
  label: string;
  /** f4.5.2：跳转地址。 */
  url: string;
  /** f4.5.3：附加串，样本恒为空。 */
  extra: string;
}

/** f4.11：封面背景。 */
export interface RedPackSkinImage {
  /** f4.11.1：开关，样本恒为 0。 */
  flag: number;
  /** f4.11.2：图片外链。 */
  url: string;
  /** f4.11.3：附加串，样本恒为空。 */
  extra: string;
}

/** 整条响应：皮肤详情 + 服务端 trace id + TTL。 */
export interface RedPackSkinResponse {
  /** f1：服务端下发的 trace id。 */
  traceId: string;
  /** f4：皮肤详情；查不到皮肤时缺省。 */
  skin: RedPackSkinInfo | null;
  /** f5：缓存 TTL（秒）。 */
  ttl: number;
}

/** 不指定 skin_id 时服务端返回的封面列表，顺序沿用服务端。 */
export interface RecommendedRedPackSkinsResponse {
  traceId: string;
  skins: RedPackSkinInfo[];
  ttl: number;
}

/** f12：部分皮肤附带的主题信息（颜色 / 跳转 / 说明），语义尚未完全确认。 */
export interface RedPackSkinTheme {
  color: string;
  url: string;
  name: string;
}

/** 当前账号已拥有的红包封面（`SsoGetUserSkin` 的 f1 条目）。 */
export interface UserRedPackSkinInfo extends RedPackSkinInfo {
  /** f12：部分旧皮肤自带的主题信息，没有则为 null。 */
  theme: RedPackSkinTheme | null;
  /** f20：服务端下发的有效期文案，如「有效期至 2027-01-12」。 */
  validity: string;
  /** f22：有效期截止时间（Unix 秒，2099-12-31 表示长期）。 */
  expiresAt: number;
  /** f23：状态标记；样本中可用封面为 1、已失效封面为 0（语义待更多样本确认）。 */
  active: number;
}

/** 自己拥有的红包封面列表响应。 */
export interface UserRedPackSkinsResponse {
  /** f2：样本恒为 0。 */
  code: number;
  /** f3：当前使用中的皮肤 id（样本值与列表内某只封面一致）。 */
  currentSkinId: number;
  /** f4：样本为空串。 */
  extra: string;
  /** f1：服务端返回的已拥有封面列表，顺序沿用服务端。 */
  skins: UserRedPackSkinInfo[];
}

// ─────────────────────────── schema ───────────────────────────

const REQ = message([
  { name: 'traceId', tag: 1, type: 'string' },
  { name: 'skinId', tag: 3, type: 'uint32' },
  { name: 'flag', tag: 6, type: 'uint32', force: true },
]);

const COVER = message([
  { name: 'label', tag: 1, type: 'string' },
  { name: 'url', tag: 2, type: 'string' },
]);

const JUMP = message([
  { name: 'label', tag: 1, type: 'string' },
  { name: 'url', tag: 2, type: 'string' },
  { name: 'extra', tag: 3, type: 'string' },
]);

const IMAGE = message([
  { name: 'flag', tag: 1, type: 'uint32' },
  { name: 'url', tag: 2, type: 'string' },
  { name: 'extra', tag: 3, type: 'string' },
]);

const SKIN_THEME = message([
  { name: 'color', tag: 1, type: 'string' },
  { name: 'url', tag: 2, type: 'string' },
  { name: 'name', tag: 3, type: 'string' },
]);

const SKIN = message([
  { name: 'id', tag: 1, type: 'uint32' },
  { name: 'state', tag: 2, type: 'uint32' },
  { name: 'name', tag: 3, type: 'string' },
  { name: 'cover', tag: 4, type: COVER },
  { name: 'jump', tag: 5, type: JUMP },
  { name: 'image', tag: 8, type: 'string' },
  { name: 'preview', tag: 9, type: 'string' },
  { name: 'popup', tag: 10, type: 'string' },
  { name: 'background', tag: 11, type: IMAGE },
  { name: 'theme', tag: 12, type: SKIN_THEME },
  // f13 / f14 样本恒 0；f17 / f18 / f19 样本恒为空串，暂不建模。
  { name: 'validity', tag: 20, type: 'string' },
  { name: 'label', tag: 21, type: 'string' },
  { name: 'expiresAt', tag: 22, type: 'uint32' },
  { name: 'active', tag: 23, type: 'uint32' },
  { name: 'extra', tag: 26, type: 'string' },
]);

const RESP = message([
  { name: 'traceId', tag: 1, type: 'string' },
  { name: 'skin', tag: 4, type: SKIN },
  { name: 'ttl', tag: 5, type: 'uint32' },
]);

const USER_REQ = message([{ name: 'queryType', tag: 1, type: 'uint32', force: true }]);

const USER_RESP = message([
  { name: 'skins', tag: 1, type: SKIN, repeated: true },
  { name: 'code', tag: 2, type: 'uint32' },
  { name: 'currentSkinId', tag: 3, type: 'uint32' },
  { name: 'extra', tag: 4, type: 'string' },
]);

function readImage(value: unknown): RedPackSkinImage {
  const o = (value as Record<string, unknown> | undefined) ?? {};
  return { flag: Number(o.flag ?? 0), url: String(o.url ?? ''), extra: String(o.extra ?? '') };
}

function deserializeSkin(rawSkin: Record<string, unknown>): RedPackSkinInfo {
  const rawCover = rawSkin.cover as Record<string, unknown> | undefined;
  const rawJump = rawSkin.jump as Record<string, unknown> | undefined;
  return {
    id: Number(rawSkin.id ?? 0),
    state: Number(rawSkin.state ?? 0),
    name: String(rawSkin.name ?? ''),
    cover: { label: String(rawCover?.label ?? ''), url: String(rawCover?.url ?? '') },
    jump: {
      label: String(rawJump?.label ?? ''),
      url: String(rawJump?.url ?? ''),
      extra: String(rawJump?.extra ?? ''),
    },
    image: String(rawSkin.image ?? ''),
    preview: String(rawSkin.preview ?? ''),
    popup: String(rawSkin.popup ?? ''),
    background: readImage(rawSkin.background),
    label: String(rawSkin.label ?? ''),
    extra: String(rawSkin.extra ?? ''),
  };
}

function deserializeUserSkin(rawSkin: Record<string, unknown>): UserRedPackSkinInfo {
  const base = deserializeSkin(rawSkin);
  const rawTheme = rawSkin.theme as Record<string, unknown> | undefined;
  return {
    ...base,
    theme:
      rawTheme && Object.keys(rawTheme).length > 0
        ? {
            color: String(rawTheme.color ?? ''),
            url: String(rawTheme.url ?? ''),
            name: String(rawTheme.name ?? ''),
          }
        : null,
    validity: String(rawSkin.validity ?? ''),
    expiresAt: toInt(rawSkin.expiresAt),
    active: toInt(rawSkin.active),
  };
}

export namespace GetRedPackSkin {
  export const cmd = CMD;
  export const reqSchema = REQ;
  export const respSchema = RESP;

  export interface Params {
    /** 红包皮肤 id（请求 f3）。 */
    skinId: number;
    /** 覆盖 trace id（请求 f1）；缺省用全零占位，服务端并不校验。 */
    traceId?: string;
  }

  export const serialize = (p: Params): Record<string, unknown> => ({
    traceId: p.traceId ?? RED_PACK_SKIN_TRACE_ID,
    skinId: p.skinId,
    flag: 0,
  });

  export const deserialize = (body: Record<string, unknown>): RedPackSkinResponse => {
    const rawSkin = body.skin as Record<string, unknown> | undefined;
    return {
      traceId: String(body.traceId ?? ''),
      ttl: Number(body.ttl ?? 0),
      skin: rawSkin ? deserializeSkin(rawSkin) : null,
    };
  };

  export const invoke = (
    nt: TrpcNative,
    pid: number,
    params: Params,
  ): Promise<RedPackSkinResponse> =>
    invokeTrpc(nt, pid, GetRedPackSkin as TrpcSpec<Params, RedPackSkinResponse>, params);
}

/**
 * 推荐红包封面查询。与单个皮肤详情共用命令，省略请求 f3（skin_id），
 * 响应 f4 为 repeated。列表含下架及付费封面，保留服务端全部条目。
 * 「推荐」是本地接口命名，列表的筛选及排序规则由服务端决定。
 */
export namespace GetRecommendedRedPackSkins {
  export const cmd = CMD;
  export const reqSchema = message([
    { name: 'traceId', tag: 1, type: 'string' },
    { name: 'flag', tag: 6, type: 'uint32', force: true },
  ]);
  export const respSchema = message([
    { name: 'traceId', tag: 1, type: 'string' },
    { name: 'skins', tag: 4, type: SKIN, repeated: true },
    { name: 'ttl', tag: 5, type: 'uint32' },
  ]);

  export interface Params {
    traceId?: string;
  }

  export const serialize = (params: Params): Record<string, unknown> => ({
    traceId: params.traceId ?? RED_PACK_SKIN_TRACE_ID,
    flag: 0,
  });

  export const deserialize = (body: Record<string, unknown>): RecommendedRedPackSkinsResponse => ({
    traceId: String(body.traceId ?? ''),
    skins: ((body.skins as Record<string, unknown>[] | undefined) ?? []).map(deserializeSkin),
    ttl: Number(body.ttl ?? 0),
  });

  export const invoke = (
    nt: TrpcNative,
    sessionId: number,
    params: Params = {},
  ): Promise<RecommendedRedPackSkinsResponse> =>
    invokeTrpc(nt, sessionId, GetRecommendedRedPackSkins, params);
}

/**
 * 查询当前账号已拥有的红包封面（`trpc.qpay.red_pack_skin.Skin.SsoGetUserSkin`）。
 *
 * 2026-12-31 真机抓包：请求只有 f1=3（含义未确认，缺省即 3）；响应的 f1 是
 * repeated 皮肤条目，f2=0，f3 为当前使用中的皮肤 id，f4 为空串。响应里的皮肤
 * 结构沿用 `SsoGetSkinInfo` 的 f4，并额外带 f12 主题信息、f20 有效期文案、
 * f22 有效期截止秒、f23 状态标记。
 */
export namespace GetUserRedPackSkins {
  export const cmd = USER_CMD;
  export const reqSchema = USER_REQ;
  export const respSchema = USER_RESP;

  export interface Params {
    /** 请求 f1；真机抓包固定为 3，含义尚未确认。 */
    queryType?: number;
  }

  export const serialize = (params: Params = {}): Record<string, unknown> => {
    const queryType = params.queryType ?? 3;
    if (!Number.isInteger(queryType) || queryType < 0 || queryType > 0xffffffff) {
      throw new Error(`queryType 必须是非负 uint32，收到 ${String(queryType)}`);
    }
    return { queryType };
  };

  export const deserialize = (body: Record<string, unknown>): UserRedPackSkinsResponse => ({
    code: toInt(body.code),
    currentSkinId: toInt(body.currentSkinId),
    extra: typeof body.extra === 'string' ? body.extra : '',
    skins: ((body.skins as Record<string, unknown>[] | undefined) ?? []).map(deserializeUserSkin),
  });

  export const invoke = (
    nt: TrpcNative,
    sessionId: number,
    params: Params = {},
  ): Promise<UserRedPackSkinsResponse> => invokeTrpc(nt, sessionId, GetUserRedPackSkins, params);
}
