// 添加红包封面 — trpc.qpay.red_pack_skin.Skin.SsoAddSkin
//
// 与红包皮肤查询（GetRedPackSkin）同属 `trpc.qpay.red_pack_skin.Skin` 命名空间。
// 依据 2026-12-26 真机抓包与 2026-12-31 真机补测：
//
//   请求（11 字节，gzip 前）
//     f1 skinId     uint32  红包封面 id
//     f2 timestamp  uint32  客户端 Unix 秒（实测每次用当前时间都能成功）
//     f3 extra      string  抓包为空串，但显式编码在 wire 上（force）；含义未确认
//
//   响应
//     f1 code       uint32  0 = 成功；非 0 为业务拒绝
//     f2 message    string  成功为 "success"；失败为服务端原因
//
// 业务失败必须保留 message，调用方才能知道具体原因。实测：
//   - 1009: "over end time, not allowed "（封面活动已过期，原回包带尾随空格）
//   - 1021: "paid skin must be purchased"（付费封面尚未购买）
//
// 签名：2026-12-31 在 Windows 以默认不签名 SSO 发包实测成功，故记为不签名；
// 其余平台尚未单独实测。

import { message } from '../../protobuf';
import { invokeTrpc, type TrpcSpec } from '../invoke';
import { toInt } from '../shared';
import type { TrpcNative } from '../../transport';

const CMD = 'trpc.qpay.red_pack_skin.Skin.SsoAddSkin';

const REQ = message([
  { name: 'skinId', tag: 1, type: 'uint32' },
  { name: 'timestamp', tag: 2, type: 'uint32' },
  { name: 'extra', tag: 3, type: 'string', force: true },
]);

const RESP = message([
  { name: 'code', tag: 1, type: 'uint32' },
  { name: 'message', tag: 2, type: 'string' },
]);

export interface AddRedPackSkinParams {
  /** 红包封面 id。 */
  skinId: number;
  /** 客户端 Unix 时间戳（秒）；缺省取当前时间。 */
  timestamp?: number;
  /** 抓包恒为空串的附加字符串字段；含义未确认，缺省空串。 */
  extra?: string;
}

export interface AddRedPackSkinResult {
  /** 是否成功（code === 0）。 */
  ok: boolean;
  /** 服务端返回码；0 = 成功。 */
  code: number;
  /** 服务端返回原因；失败时例如 `paid skin must be purchased`。 */
  message: string;
}

function assertUint32(value: number, name: string, positive: boolean): number {
  if (
    !Number.isInteger(value) ||
    value < (positive ? 1 : 0) ||
    value > 0xffffffff
  ) {
    throw new Error(`${name} 必须是${positive ? '正' : '非负'} uint32，收到 ${String(value)}`);
  }
  return value;
}

export namespace AddRedPackSkin {
  export const cmd = CMD;
  export const reqSchema = REQ;
  export const respSchema = RESP;

  export type Params = AddRedPackSkinParams;

  export const serialize = (p: Params): Record<string, unknown> => ({
    skinId: assertUint32(p.skinId, 'skinId', true),
    timestamp: assertUint32(
      p.timestamp ?? Math.floor(Date.now() / 1000),
      'timestamp',
      false,
    ),
    extra: p.extra ?? '',
  });

  export const deserialize = (body: Record<string, unknown>): AddRedPackSkinResult => {
    const code = toInt(body.code);
    const reason = typeof body.message === 'string' ? body.message : '';
    return {
      ok: code === 0,
      code,
      message: reason,
    };
  };

  export const invoke = (
    nt: TrpcNative,
    pid: number,
    params: Params,
  ): Promise<AddRedPackSkinResult> =>
    invokeTrpc(nt, pid, AddRedPackSkin as TrpcSpec<Params, AddRedPackSkinResult>, params);
}
