// OIDB 0x9c8b_1 — 获取闪传（fileset）变更记录。
//
// 请求 f1=filesetUuid；抓包内 f2/f4/f5/f6 固定 0，这里按原样发出以保持帧一致。
// 响应 f1=repeated 记录，每条含：
//   f1 操作人 { f1 nickname, f2 avatarUrl }
//   f2 展示文案（如「添加文件：1 项 · 共 4.01 MB」）
//   f3 操作类型：1=新建文件集，2=添加文件，3=删除文件，4=管理操作
//   f4 操作时间（Unix 秒）
//   f5 上传批次 id（部分记录有）
//   f6 记录标记（添加/新建为 1，字段语义未确认，不暴露到结果）
//
// 签名：Windows 实测不签名（needSign=false / mode=3）可正常取回记录。

import { message } from '../../protobuf';
import { toInt } from '../shared';
import { invokeOidb, type OidbSpec } from '../invoke';
import type { OidbNative } from '../../transport';

const FLASH_CHANGE_ACTOR = message([
  { name: 'nickname', tag: 1, type: 'string' },
  { name: 'avatarUrl', tag: 2, type: 'string' },
]);

const FLASH_CHANGE_ENTRY = message([
  { name: 'actor', tag: 1, type: FLASH_CHANGE_ACTOR },
  { name: 'description', tag: 2, type: 'string' },
  { name: 'action', tag: 3, type: 'uint32' },
  { name: 'timestamp', tag: 4, type: 'uint64' },
  { name: 'batchId', tag: 5, type: 'string' },
  { name: 'field6', tag: 6, type: 'uint32' },
]);

export const FLASH_CHANGE_RECORDS_REQ = message([
  { name: 'filesetUuid', tag: 1, type: 'string' },
  { name: 'field2', tag: 2, type: 'uint32', force: true },
  { name: 'field4', tag: 4, type: 'uint32', force: true },
  { name: 'field5', tag: 5, type: 'uint32', force: true },
  { name: 'field6', tag: 6, type: 'uint32', force: true },
]);

export const FLASH_CHANGE_RECORDS_RESP = message([
  { name: 'records', tag: 1, type: FLASH_CHANGE_ENTRY, repeated: true },
]);

export interface FlashChangeActor {
  nickname: string;
  avatarUrl: string;
}

export interface FlashChangeRecord {
  actor: FlashChangeActor;
  description: string;
  /** 1=新建文件集，2=添加文件，3=删除文件，4=管理操作。 */
  action: number;
  /** Unix 秒。 */
  timestamp: number;
  /** 上传批次 id；删除/管理记录可能为空。 */
  batchId: string;
}

export interface GetFilesetChangeRecordsParams {
  filesetUuid: string;
}

export namespace GetFilesetChangeRecords {
  export const command = 0x9c8b;
  export const subCommand = 1;

  export const reqSchema = FLASH_CHANGE_RECORDS_REQ;
  export const respSchema = FLASH_CHANGE_RECORDS_RESP;

  export const serialize = (p: GetFilesetChangeRecordsParams): Record<string, unknown> => {
    const filesetUuid = p.filesetUuid.trim();
    if (!filesetUuid) throw new Error('get_fileset_change_records: fileset_uuid is required');
    return {
      filesetUuid,
      field2: 0,
      field4: 0,
      field5: 0,
      field6: 0,
    };
  };

  export const deserialize = (body: Record<string, unknown>): FlashChangeRecord[] => {
    const records = body.records as Record<string, unknown>[] | undefined;
    if (!records) return [];
    return records.map((raw) => {
      const actor = (raw.actor as Record<string, unknown> | undefined) ?? {};
      return {
        actor: {
          nickname: typeof actor.nickname === 'string' ? actor.nickname : '',
          avatarUrl: typeof actor.avatarUrl === 'string' ? actor.avatarUrl : '',
        },
        description: typeof raw.description === 'string' ? raw.description : '',
        action: toInt(raw.action),
        timestamp: toInt(raw.timestamp),
        batchId: typeof raw.batchId === 'string' ? raw.batchId : '',
      };
    });
  };

  export const invoke = (
    nt: OidbNative,
    sessionId: number,
    params: GetFilesetChangeRecordsParams,
  ): Promise<FlashChangeRecord[]> =>
    invokeOidb(
      nt,
      sessionId,
      GetFilesetChangeRecords as OidbSpec<GetFilesetChangeRecordsParams, FlashChangeRecord[]>,
      params,
    );
}
