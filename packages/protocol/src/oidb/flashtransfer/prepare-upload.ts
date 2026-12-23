// OIDB 0x12a9_100 — prepare-upload(大文件分片上传前申请 sliceupload rkey)。
// sub=100,uinForm=true。sub=100 的 payload 在 f2(sub=103 在 f12),结构完全不同。
// 响应 f2.f1 是分片上传参数，秒传时可缺省。两条路径都需要 f2.f6 的服务端索引。

import { invokeOidb } from '../invoke';
import type { Ntv2UploadResp } from '../../highway/ntv2-schemas';
import type { OidbNative } from '../../transport';
import { FLASH_PREPARE_UPLOAD_REQ, FLASH_PREPARE_UPLOAD_RESP } from './schemas';
import { nextUploadSeq } from './upload-seq';

export interface FlashUploadIndex {
  fileId: string;
  uploadTime?: number;
  ttl?: number;
  storeId?: number;
}

export interface PrepareUploadParams {
  filesetUuid: string;
  fileUuid: string;
  fileName: string;
  fileSize: number;
  /** 40 hex。 */
  sha1: string;
  /** fileset 内全局序号(含目录占位；1,2,3...),与 0x93d0 commit f6 一致。 */
  fileIndex: number;
  /** 格式码:与 commit f7 一致(mp4=2, rar/zip=4)。 */
  formatCode: number;
  /** 缩略图类型:undefined=主文件, 'png'=png 缩略图, 'jpg'=jpg 缩略图。 */
  thumbType?: 'png' | 'jpg';
  width?: number;
  height?: number;
}

export namespace PrepareUpload {
  export const command = 0x12a9;
  export const subCommand = 100;
  // 0x12a9_100 不在 LagrangeV2 签名白名单里（白名单只有 0x12a9_200），needSign = false。
  export const uinForm = true;
  export const reqSchema = FLASH_PREPARE_UPLOAD_REQ;
  export const respSchema = FLASH_PREPARE_UPLOAD_RESP;

  export const serialize = (p: PrepareUploadParams): Record<string, unknown> => {
    // 缩略图与主文件字段差异:config.f103、FileInfo.f5.f1/f6/f7/f9、filesetWrap.f6/f7。
    const isThumb = p.thumbType !== undefined;
    const isJpg = p.thumbType === 'jpg';
    return {
      head: {
        sub: { seq: nextUploadSeq(), sub: 100 },
        config: {
          field101: 2,
          field102: 4,
          field103: isThumb ? (isJpg ? 24 : 23) : 22,
          field200: 5,
        },
        field3: { field1: 1 },
      },
      payload: {
        wrapper: {
          fileInfo: {
            fileSize: p.fileSize,
            md5: '',
            sha1: p.sha1,
            fileName: p.fileName,
            field5: { field1: isJpg ? 1 : 0, field2: 0, field3: 0, field4: 0 },
            field6: p.width ?? 0,
            field7: p.height ?? 0,
            field8: 0,
            field9: isJpg ? 0 : 1,
          },
          field2: 0,
        },
        // payload.f2：缩略图(封面) 1、主文件 0（2026-10-10 实机抓包，与旧实现相反）。
        // 旧实现写反会让封面不被服务端登记为 fileset 封面，卡片回退默认封面。
        field2: isThumb ? 1 : 0,
        field3: 0,
        field4: 0,
        field5: 0,
        field6: {
          field1: { field1: 0, field2: {} },
          field2: { field3: {} },
          field3: { field11: {}, field12: {} },
          field4: { field1: {} },
          field10: 0,
        },
        field7: 0,
        field8: 0,
        filesetWrap: {
          filesetUuid: p.filesetUuid,
          uploadKey: p.filesetUuid,
          fileUuid: p.fileUuid,
          field4: p.fileIndex,
          field5: isThumb && !isJpg ? 1 : 0,
          field6: isJpg ? 1 : 0,
          field7: p.formatCode,
          field8: {},
          field9: isThumb ? 0 : 1,
          field10: 0,
          field11: 0,
          field12: 0,
          field13: 0,
          field14: 0,
        },
      },
    };
  };

  // 每个上传对象都有独立的服务端索引。秒传时只省略上传参数，仍要原样传递索引。
  export const deserialize = (
    body: Record<string, unknown>,
  ): FlashUploadIndex & { rkey: string | null } => {
    const upload = body.upload as Ntv2UploadResp | undefined;
    const index = upload?.msgInfo?.msgInfoBody?.[0]?.index;
    if (!index?.fileUuid) throw new Error('闪传未返回文件索引，无法登记文件。');
    return {
      rkey: upload?.uKey || null,
      fileId: index.fileUuid,
      ...(typeof index.uploadTime === 'number' ? { uploadTime: index.uploadTime } : {}),
      ...(typeof index.ttl === 'number' ? { ttl: index.ttl } : {}),
      ...(typeof index.storeId === 'number' ? { storeId: index.storeId } : {}),
    };
  };

  export const invoke = (nt: OidbNative, pid: number, params: PrepareUploadParams) =>
    invokeOidb(nt, pid, PrepareUpload, params);
}
