/**
 * 群违规/异常成员列表 — `OidbSvcTrpcTcp.0x91c0_0`（`IKernelGroupService::getIllegalMemberList`）。
 *
 * 线格式由 macOS QQ `7.0.1-52892` / `7.0.5-55173` `wrapper.node` `arm64` 切片反汇编确认：
 *   - 请求体（`group_member_illegal_worker.cc`）：`tag 1` = `uint64 groupCode`；`serviceType = 0`，`flag = 1`。
 *   - 响应体（`DecodeGroupMemberIllegalInfoRsp`）：
 *       - `tag 1` = `repeated message`（`rpt_members`），每项含 `tag 1` = `uint64 uin`；
 *       - `tag 2` = `string subGroupTitle`；
 *       - `tag 3` = `message msgBox`，含 `tag 1` = `string title`、`tag 2` = `string content`。
 *
 * 签名策略与真实线上回包待在可发包环境实测，目前登记在 `UNCONFIRMED_SIGN_COMMANDS`。
 */

import { message } from '../../protobuf';
import type { OidbNative } from '../../transport';
import { invokeOidb, type OidbSpec } from '../invoke';
import { toInt } from '../shared';
import { requireGroupId } from './shared';

const ILLEGAL_MEMBER_ITEM = message([{ name: 'uin', tag: 1, type: 'uint64' }]);

const ILLEGAL_MSG_BOX = message([
  { name: 'title', tag: 1, type: 'string' },
  { name: 'content', tag: 2, type: 'string' },
]);

const GET_ILLEGAL_MEMBERS_REQ = message([{ name: 'groupCode', tag: 1, type: 'uint64' }]);

const GET_ILLEGAL_MEMBERS_RESP = message([
  { name: 'members', tag: 1, type: ILLEGAL_MEMBER_ITEM, repeated: true },
  { name: 'subGroupTitle', tag: 2, type: 'string' },
  { name: 'msgBox', tag: 3, type: ILLEGAL_MSG_BOX },
]);

export interface GetIllegalGroupMembersParams {
  groupId: number;
}

export interface IllegalGroupMembersResult {
  subGroupTitle: string;
  msgBoxTitle: string;
  msgBoxContent: string;
  memberUins: number[];
}

export namespace GetIllegalGroupMembers {
  export const command = 0x91c0;
  export const subCommand = 0;
  export const uinForm = true;

  export const reqSchema = GET_ILLEGAL_MEMBERS_REQ;
  export const respSchema = GET_ILLEGAL_MEMBERS_RESP;

  export type Params = GetIllegalGroupMembersParams;

  export function serialize(params: Params): Record<string, unknown> {
    return {
      groupCode: BigInt(requireGroupId(params.groupId)),
    };
  }

  export function deserialize(body: Record<string, unknown>): IllegalGroupMembersResult {
    const rawMembers = (body.members as Record<string, unknown>[] | undefined) ?? [];
    const seen = new Set<number>();
    const memberUins: number[] = [];
    for (const entry of rawMembers) {
      const uin = toInt(entry.uin);
      if (Number.isSafeInteger(uin) && uin > 0 && !seen.has(uin)) {
        seen.add(uin);
        memberUins.push(uin);
      }
    }
    const msgBox = (body.msgBox as Record<string, unknown> | undefined) ?? {};
    return {
      subGroupTitle: typeof body.subGroupTitle === 'string' ? body.subGroupTitle : '',
      msgBoxTitle: typeof msgBox.title === 'string' ? msgBox.title : '',
      msgBoxContent: typeof msgBox.content === 'string' ? msgBox.content : '',
      memberUins,
    };
  }

  export const invoke = (
    nt: OidbNative,
    pid: number,
    params: Params,
  ): Promise<IllegalGroupMembersResult> =>
    invokeOidb(
      nt,
      pid,
      GetIllegalGroupMembers as OidbSpec<Params, IllegalGroupMembersResult>,
      params,
    );
}
