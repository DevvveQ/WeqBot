// OIDB 0x93d0_1 — fileset 内所有文件与目录的元数据上报(commit)。
// 多文件/嵌套文件夹机制:f4 是 repeated,一个请求同时携带 fileset 内全部条目,
// 每条 f6=全局序号(1,2,3...，目录也占号),f7=formatCode(目录=25)。
// 目录: f3=1、f4=父目录 UUID、f5=深度、f11=递归总大小、f12=直接子项数、
// f24=祖先序号路径链(如 `2_6_`)；目录只登记在这里，不做 0x12a9/字节上传。
// 单文件/扁平多文件时 f4/f5/f12/f24 取默认值(空/1/0/空)。
// 响应 f1=1(ack), f2/f3=filesetUuid。subCommand=1, reserved=0。

import { invokeOidb, type OidbSpec } from '../invoke';
import type { OidbNative } from '../../transport';
import { FLASH_COMMIT_FILE_REQ, FLASH_COMMIT_FILE_RESP } from './schemas';

export interface CommitEntry {
  fileUuid: string;
  fileName: string;
  origName: string;
  fileSize: number;
  /** 格式码: 文件夹=25, rar=4, mp4=2。 */
  formatCode: number;
  /** fileset 内全局序号(1,2,3...，目录也占号),与 0x12a9 filesetWrap.f4 一致。 */
  fileIndex: number;
  /** f3: true=目录、false=文件；缺省文件。 */
  isDirectory?: boolean;
  /** f4: 直接父目录 UUID；根级为空串。 */
  parentUuid?: string;
  /** f5: 从 1 开始的层级深度；缺省 1。 */
  depth?: number;
  /** f12: 目录的直接子项数（文件为 0）。 */
  childCount?: number;
  /** f24: 祖先序号路径链（如 `2_6_`）；根级为空串。 */
  pathChain?: string;
}

export interface CommitFileParams {
  filesetUuid: string;
  /** fileset 内全部文件条目;一次 0x93d0 请求同时上报。 */
  entries: CommitEntry[];
}

export interface CommitFileResult {
  filesetUuid: string;
}

export namespace CommitFile {
  export const command = 0x93d0;
  export const subCommand = 1;
  // 0x93d0_1 不在 LagrangeV2 签名白名单里，needSign = false。
  export const reqSchema = FLASH_COMMIT_FILE_REQ;
  export const respSchema = FLASH_COMMIT_FILE_RESP;

  export const serialize = (p: CommitFileParams): Record<string, unknown> => ({
    field1: 1,
    filesetUuid: p.filesetUuid,
    uploadKey: p.filesetUuid,
    commitInfo: p.entries.map((entry) => ({
      filesetUuid: p.filesetUuid,
      fileUuid: entry.fileUuid,
      field3: entry.isDirectory ? 1 : 0,
      field4: entry.parentUuid ?? '',
      field5: entry.depth ?? 1,
      field6: entry.fileIndex,
      formatCode: entry.formatCode,
      fileName: entry.fileName,
      origName: entry.origName,
      field10: 0,
      fileSize: BigInt(entry.fileSize),
      field12: entry.childCount ?? 0,
      field24: entry.pathChain ?? '',
    })),
    field5: 1,
    field6: 1,
  });

  export const deserialize = (body: Record<string, unknown>): CommitFileResult => ({
    filesetUuid: typeof body.filesetUuid === 'string' ? body.filesetUuid : '',
  });

  export const invoke = (
    nt: OidbNative,
    pid: number,
    params: CommitFileParams,
  ): Promise<CommitFileResult> =>
    invokeOidb(nt, pid, CommitFile as OidbSpec<CommitFileParams, CommitFileResult>, params);
}
