// Video download URL — group 0x11EA_200 / private (c2c) 0x11E9_200.
// Same NTV2RichMedia shape as the ptt fetchers; scene businessType=2.
// (Verified against a real 0x11ea_200 capture: requestType 2, businessType 2,
//  sceneType 2, group; node.fileUuid is the video's fileToken.)

import type { MediaIndexNode } from '../media-schemas';
import { NTV2_RICH_MEDIA_REQ, NTV2_RICH_MEDIA_RESP } from '../media-schemas';
import { buildNtv2C2cUserInfo, buildNtv2DownloadReq, parseNtv2DownloadUrl } from '../ntv2';
import { invokeOidb, type OidbSpec } from '../invoke';
import type { OidbNative } from '../../transport';

const GROUP_VIDEO_REQUEST_ID = 3;
const PRIVATE_VIDEO_REQUEST_ID = 6;

/**
 * 视频封面（缩略图）的下载节点。
 *
 * 封面不是独立文件：它和视频本体一起存在 NTV2 富媒体记录里，是 `commonElem`
 * `files[1]` 那一个子文件（`body.subType = 100`）。本地库的元素里封面 token 存在
 * `videoToken`（45510），md5/sha1 分别落在 `channelParams` 与 `videoFlag45421`；
 * `videoToken` 内层 protobuf 的 tag 4 是 appid（私聊 1414 / 群聊 1416），由服务端
 * 据此签发对应 rkey。
 *
 * 服务端只校验 `info.type=1`（图片）、`subType=100` 和 `fileUuid`，其余字段缺省也
 * 能返回可用 URL；这里仍把能拿到的元数据带上，尽量贴近真实客户端请求。
 */
export interface VideoCoverNodeInput {
  fileUuid: string;
  fileName?: string;
  fileHash?: string;
  fileSha1?: string;
  width?: number;
  height?: number;
  storeId?: number;
  uploadTime?: number;
  ttl?: number;
}

export function videoCoverNode(cover: VideoCoverNodeInput): MediaIndexNode {
  if (!cover.fileUuid) throw new Error('video cover fileUuid is required');
  return {
    fileUuid: cover.fileUuid,
    ...(cover.fileName ? { fileName: cover.fileName } : {}),
    ...(cover.fileHash ? { fileHash: cover.fileHash } : {}),
    ...(cover.fileSha1 ? { fileSha1: cover.fileSha1 } : {}),
    ...(cover.width ? { width: cover.width } : {}),
    ...(cover.height ? { height: cover.height } : {}),
    ...(cover.storeId !== undefined ? { storeId: cover.storeId } : {}),
    ...(cover.uploadTime !== undefined ? { uploadTime: cover.uploadTime } : {}),
    ...(cover.ttl !== undefined ? { ttl: cover.ttl } : {}),
    subType: 100,
    type: { type: 1 },
  };
}

export namespace GetGroupVideoUrl {
  export const command = 0x11ea;
  export const subCommand = 200;
  /** Linux 不签，Windows 签（scripts/probe-sign.ts / issue #126）。 */
  export const uinForm = true;
  export const reqSchema = NTV2_RICH_MEDIA_REQ;
  export const respSchema = NTV2_RICH_MEDIA_RESP;

  export interface Params {
    groupId: number;
    node: MediaIndexNode;
  }

  export const serialize = (p: Params): Record<string, unknown> =>
    buildNtv2DownloadReq(
      GROUP_VIDEO_REQUEST_ID,
      {
        requestType: 2,
        businessType: 2,
        subBusinessType: 0,
        sceneType: 2,
        group: { groupUin: p.groupId },
      },
      p.node,
    );

  export const deserialize = (body: Record<string, unknown>): string => parseNtv2DownloadUrl(body);

  export const invoke = (nt: OidbNative, pid: number, params: Params): Promise<string> =>
    invokeOidb(nt, pid, GetGroupVideoUrl as OidbSpec<Params, string>, params);
}

export namespace GetGroupVideoCoverUrl {
  export const command = GetGroupVideoUrl.command;
  export const subCommand = GetGroupVideoUrl.subCommand;
  export const uinForm = GetGroupVideoUrl.uinForm;
  export const reqSchema = GetGroupVideoUrl.reqSchema;
  export const respSchema = GetGroupVideoUrl.respSchema;

  export interface Params {
    groupId: number;
    cover: VideoCoverNodeInput;
  }

  export const serialize = (p: Params): Record<string, unknown> =>
    GetGroupVideoUrl.serialize({ groupId: p.groupId, node: videoCoverNode(p.cover) });

  export const deserialize = GetGroupVideoUrl.deserialize;

  export const invoke = (nt: OidbNative, pid: number, params: Params): Promise<string> =>
    invokeOidb(nt, pid, GetGroupVideoCoverUrl as unknown as OidbSpec<Params, string>, params);
}

export namespace GetPrivateVideoUrl {
  export const command = 0x11e9;
  export const subCommand = 200;
  /** Linux 不签，Windows 签（scripts/probe-sign.ts / issue #126）。 */
  export const uinForm = true;
  export const reqSchema = NTV2_RICH_MEDIA_REQ;
  export const respSchema = NTV2_RICH_MEDIA_RESP;

  export interface Params {
    selfUid: string;
    node: MediaIndexNode;
    /** 群临时会话来源群号；传入时自动在 `C2CUserInfo` tag 3 写入 `grpTmp` 路由头。 */
    tempGroupId?: number;
    /** 群临时会话对端 uid（写入 `grpTmp.toUid`）；缺省回退 `selfUid`。 */
    peerUid?: string;
    /** 可选：调用方预先编码好的 `RoutingHead` 字节（非空时优先于 `tempGroupId`）。 */
    c2cRoutingHead?: Uint8Array;
  }

  export const serialize = (p: Params): Record<string, unknown> =>
    buildNtv2DownloadReq(
      PRIVATE_VIDEO_REQUEST_ID,
      {
        requestType: 2,
        businessType: 2,
        subBusinessType: 0,
        sceneType: 1,
        c2c: buildNtv2C2cUserInfo({
          targetUid: p.selfUid,
          ...(p.tempGroupId !== undefined ? { tempGroupId: p.tempGroupId } : {}),
          ...(p.peerUid !== undefined ? { peerUid: p.peerUid } : {}),
          ...(p.c2cRoutingHead ? { c2cRoutingHead: p.c2cRoutingHead } : {}),
        }),
      },
      p.node,
    );

  export const deserialize = (body: Record<string, unknown>): string => parseNtv2DownloadUrl(body);

  export const invoke = (nt: OidbNative, pid: number, params: Params): Promise<string> =>
    invokeOidb(nt, pid, GetPrivateVideoUrl as OidbSpec<Params, string>, params);
}

export namespace GetPrivateVideoCoverUrl {
  export const command = GetPrivateVideoUrl.command;
  export const subCommand = GetPrivateVideoUrl.subCommand;
  export const uinForm = GetPrivateVideoUrl.uinForm;
  export const reqSchema = GetPrivateVideoUrl.reqSchema;
  export const respSchema = GetPrivateVideoUrl.respSchema;

  export interface Params extends Omit<GetPrivateVideoUrl.Params, 'node'> {
    cover: VideoCoverNodeInput;
  }

  export const serialize = (p: Params): Record<string, unknown> => {
    const { cover, ...rest } = p;
    return GetPrivateVideoUrl.serialize({ ...rest, node: videoCoverNode(cover) });
  };

  export const deserialize = GetPrivateVideoUrl.deserialize;

  export const invoke = (nt: OidbNative, pid: number, params: Params): Promise<string> =>
    invokeOidb(nt, pid, GetPrivateVideoCoverUrl as unknown as OidbSpec<Params, string>, params);
}
