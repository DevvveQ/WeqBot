// OIDB 0xF51_1 —— 撤回戳一戳（拍一拍，群聊 / 私聊）。
//
// 依据 macOS QQNT 7.0.6 (`NudgeMsgWorker::SendRecallNudgeRequest` /
// `EncodeRecallNudgeRequest`) 与 Android QQ 9.5.0.44475 (`PaiYiPaiHandler` /
// `oidb_cmd0xf51`) 双端静态确认，并经 2026-12-31 真机群聊/私聊实测验证。
//
// 请求体 `oidb_cmd0xf51$ReqBody`：
//   - 私聊：只填 tag 1 (`msg_c2c_msg_info`) + tag 3 (`msg_comm_gray_tips_info`)
//   - 群聊：只填 tag 2 (`msg_group_msg_info`) + tag 3 (`msg_comm_gray_tips_info`)
//
// 关键定位字段在 tag 3：
//   - `busiId`: `40800` 灰条元素 `48212`（`detailedId`，普通拍一拍为 1061）
//   - `tipsSeqId`: `40800` 灰条元素 `48216`（`actionUniqueId`）
//
// 签名：不在 `kO3WhiteCmdListKey` 白名单内，群聊/私聊实测 unsigned 均通过。
// 超出 2 分钟窗口时服务端返回 OIDB error 1008 (`Process_WtiheDrawNudge failed`)。

import { message } from '../../protobuf';
import { invokeOidb, type OidbSpec } from '../invoke';
import type { OidbNative } from '../../transport';

/** 超出 2 分钟撤回窗口时服务端返回的 OIDB 错误码。 */
export const POKE_RECALL_EXPIRED_CODE = 1008;

/** 普通拍一拍默认业务号（48212 `detailedId`）。 */
export const DEFAULT_POKE_BUSI_ID = 1061n;

/** 灰条默认 msgType（40011）。 */
const DEFAULT_GRAY_TIP_MSG_TYPE = 5n;

const RECALL_POKE_C2C_INFO = message([
  { name: 'aioUin', tag: 1, type: 'uint64' },
  { name: 'msgType', tag: 2, type: 'uint64' },
  { name: 'msgSeq', tag: 3, type: 'uint64' },
  { name: 'msgTime', tag: 4, type: 'uint64' },
  { name: 'msgUid', tag: 5, type: 'uint64' },
]);

const RECALL_POKE_GROUP_INFO = message([
  { name: 'groupCode', tag: 1, type: 'uint64' },
  { name: 'msgType', tag: 2, type: 'uint64' },
  { name: 'msgSeq', tag: 3, type: 'uint64' },
  { name: 'msgTime', tag: 4, type: 'uint64' },
  { name: 'msgUid', tag: 5, type: 'uint64' },
  { name: 'msgId', tag: 6, type: 'uint64' },
]);

const RECALL_POKE_GRAY_TIPS_INFO = message([
  { name: 'busiId', tag: 1, type: 'uint64' },
  { name: 'tipsSeqId', tag: 2, type: 'uint64' },
]);

const RECALL_POKE_REQ = message([
  { name: 'c2cMsgInfo', tag: 1, type: RECALL_POKE_C2C_INFO },
  { name: 'groupMsgInfo', tag: 2, type: RECALL_POKE_GROUP_INFO },
  { name: 'commGrayTipsInfo', tag: 3, type: RECALL_POKE_GRAY_TIPS_INFO },
]);

/** 回包是空 ack（OIDB 外层 errorCode=0，无 body）。 */
const RECALL_POKE_RESP = message([]);

export type Uint64Input = bigint | number | string;

export interface RecallPokeParams {
  /** true = 群聊撤回戳一戳，false = 私聊撤回戳一戳。 */
  isGroup: boolean;
  /** 群号（群聊）或对方 QQ 号（私聊，纯数字）。 */
  peerUin: Uint64Input;
  /** 灰条所在消息的 msgSeq（40003）。 */
  msgSeq: Uint64Input;
  /** 灰条发送时间戳（40050，unix 秒）。 */
  msgTime: Uint64Input;
  /** 消息 UID（40002）；缺失时可传 0。 */
  msgUid?: Uint64Input;
  /** 群聊消息 ID（40001）；为 0 或省略时回退 `msgUid`（与 QQNT 一致）。 */
  msgId?: Uint64Input;
  /** 消息类型（40011）；缺省 5（灰条）。 */
  msgType?: Uint64Input;
  /** 业务号（48212 `detailedId`）；缺省 1061（普通拍一拍）。 */
  busiId?: Uint64Input;
  /** 本次拍一拍的唯一序号（48216 `actionUniqueId`）。 */
  tipsSeqId: Uint64Input;
}

function toUint64(value: Uint64Input, name: string, requirePositive: boolean): bigint {
  let out: bigint;
  if (typeof value === 'bigint') {
    out = value;
  } else if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      throw new Error(`${name} 必须是安全整数，收到 ${String(value)}`);
    }
    out = BigInt(value);
  } else if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed)) {
      throw new Error(`${name} 必须是十进制非负整数，收到 ${JSON.stringify(value)}`);
    }
    out = BigInt(trimmed);
  } else {
    throw new Error(`${name} 类型非法`);
  }
  if (requirePositive ? out <= 0n : out < 0n) {
    throw new Error(`${name} 必须是${requirePositive ? '正' : '非负'}整数，收到 ${out.toString()}`);
  }
  return out;
}

/** 判定服务端返回是否为「超过 2 分钟撤回窗口」的 1008 拒绝。 */
export function isPokeRecallExpiredError(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error ?? '');
  return (
    text.includes('Process_WtiheDrawNudge') ||
    text.includes('Process_WithdrawNudge') ||
    /\b(?:error|status|code|ret)\D*1008\b/i.test(text)
  );
}

export namespace RecallPoke {
  export const command = 0xf51;
  export const subCommand = 1;
  export const reqSchema = RECALL_POKE_REQ;
  export const respSchema = RECALL_POKE_RESP;

  export type Params = RecallPokeParams;

  export const serialize = (p: Params): Record<string, unknown> => {
    const peerUin = toUint64(p.peerUin, 'peerUin', true);
    const msgType =
      p.msgType !== undefined ? toUint64(p.msgType, 'msgType', true) : DEFAULT_GRAY_TIP_MSG_TYPE;
    const msgSeq = toUint64(p.msgSeq, 'msgSeq', true);
    const msgTime = toUint64(p.msgTime, 'msgTime', true);
    const msgUid = p.msgUid !== undefined ? toUint64(p.msgUid, 'msgUid', false) : 0n;
    const busiId =
      p.busiId !== undefined ? toUint64(p.busiId, 'busiId', true) : DEFAULT_POKE_BUSI_ID;
    const tipsSeqId = toUint64(p.tipsSeqId, 'tipsSeqId', true);

    const commGrayTipsInfo = { busiId, tipsSeqId };

    if (p.isGroup) {
      const parsedMsgId = p.msgId !== undefined ? toUint64(p.msgId, 'msgId', false) : 0n;
      const msgId = parsedMsgId > 0n ? parsedMsgId : msgUid;
      return {
        groupMsgInfo: {
          groupCode: peerUin,
          msgType,
          msgSeq,
          msgTime,
          msgUid,
          msgId,
        },
        commGrayTipsInfo,
      };
    }

    return {
      c2cMsgInfo: {
        aioUin: peerUin,
        msgType,
        msgSeq,
        msgTime,
        msgUid,
      },
      commGrayTipsInfo,
    };
  };

  /** 空 ack，无字段可解。 */
  export const deserialize = (_body: Record<string, unknown>): void => {};

  export const invoke = (nt: OidbNative, pid: number, params: Params): Promise<void> =>
    invokeOidb(nt, pid, RecallPoke as OidbSpec<Params, void>, params);
}
