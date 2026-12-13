/**
 * OneBot 适配层单源上限配置。
 *
 * 区分三类边界：
 * - DEFAULT_*：缺省请求时的温和默认值；
 * - MAX_* / HARD_*：防 OOM / 协议防呆护栏，面向长上下文调用方不再人为锁死在旧的小批量值。
 */

/** 历史消息拉取（QQ 协议单包 30 seq，逻辑上限不再锁死 200 / 12 包）。 */
export const DEFAULT_HISTORY_COUNT = 20;
export const MAX_HISTORY_COUNT = 5_000;
export const HISTORY_CHUNK_SEQ = 30;
export const DEFAULT_HISTORY_MAX_REQUESTS = 12;
export const HARD_HISTORY_MAX_REQUESTS = 500;

/** 按请求条数推导合理的最大分包请求数，避免空洞或大 count 被固定 12 包提前掐断。 */
export function historyMaxRequestsForCount(count: number, explicitMaxRequests?: number): number {
  if (typeof explicitMaxRequests === 'number' && Number.isFinite(explicitMaxRequests)) {
    return Math.min(HARD_HISTORY_MAX_REQUESTS, Math.max(1, Math.floor(explicitMaxRequests)));
  }
  const auto = Math.max(DEFAULT_HISTORY_MAX_REQUESTS, Math.ceil(Math.max(1, count) / 15) + 4);
  return Math.min(HARD_HISTORY_MAX_REQUESTS, auto);
}

/** 合并转发最大嵌套层数。 */
export const FORWARD_MAX_DEPTH = 16;

/** 群系统消息。 */
export const DEFAULT_GROUP_SYSTEM_MSG_COUNT = 50;
export const MAX_GROUP_SYSTEM_MSG_COUNT = 2_000;
export const GROUP_REQUEST_MAX_PAGES = 50;

/** 收藏列表。 */
export const DEFAULT_COLLECTION_LIST_COUNT = 50;
export const MAX_COLLECTION_LIST_COUNT = 5_000;

/** 闪传文件集分页。 */
export const DEFAULT_FILESETS_LIMIT = 10;
export const MAX_FILESETS_LIMIT = 1_000;

/** QQ 空间评论分页。 */
export const DEFAULT_QZONE_COMMENTS_NUM = 20;
export const MAX_QZONE_COMMENTS_NUM = 1_000;

/** 群文件目录遍历最大翻页数（每页 100 条）。 */
export const GROUP_FILE_MAX_PAGES = 200;

/** 单条消息解析允许的最大 segment 数。 */
export const MAX_SEGMENTS = 1_024;

/** 内存消息快照与 message_id 映射 LRU 容量（避免高频群聊半天即淘汰旧引用）。 */
export const DEFAULT_MESSAGE_STORE_CAPACITY = 32_768;
export const DEFAULT_MESSAGE_ID_CAPACITY = 32_768;
