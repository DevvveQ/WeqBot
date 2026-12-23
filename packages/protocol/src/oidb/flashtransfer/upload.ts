// 闪传上传编排: 0x93cf 申请 fileset → 0x93d0 commit → 0x93db complete →
// 缩略图 prepare/apply/sliceupload → 逐文件 0x12a9 prepare/apply + highway
// sliceupload → 0x93d1 状态。
//
// 多文件/嵌套文件夹: 0x93d0 的 f4 是 repeated,一个 commit 请求同时携带 fileset
// 内全部条目(目录占位 + 文件),每条 f6=全局序号(1,2,3...，目录也占号)。
// 目录条目: f3=1、f7=25、f4=父目录 UUID、f5=深度、f11=递归总大小、f12=直接子项数、
// f24=祖先序号路径链(如 `2_6_`)。目录只登记在 commit,不参与 0x12a9/字节上传。
// prepare/apply 的 filesetWrap.f4 必须与 commit 的 f6 一致,否则文件不计入 fileset。
// ApplyFileset 的 fileName 是 fileset 显示名(卡片标题)，f4=实际文件数(不含目录)。
//
// 只有 sliceupload 路径会上报主文件 sha1/size,服务端据此把 fileset 标记为完成
// (对端可下载);小文件也统一走 sliceupload,不走小文件 PUT。
//
// 编排拆成几段,方便「先把消息发出去、上传全放后台」的调用方:
//   createFlashFileset    —— 校验 + 建目录树 + 申请 fileset(发起),返回 pending;
//   commitFlashFileset    —— commit → complete(只登记元数据,不传文件);
//   uploadFlashThumbnail  —— 缩略图 prepare/apply/sliceupload(封面就绪);
//   stageFlashFileset     —— commit + 缩略图(需要「发送前封面就绪」时用);
//   uploadFlashMainFiles  —— 主文件并行 100(prepare)/103(apply)→ 并行分片上传
//                            → 0x93d1 状态;
//   finishFlashUpload     —— stage + uploadFlashMainFiles 连续执行;
//   uploadFlashFiles      —— create + finish 连续执行(等价于旧行为)。
//
// 「封面传完才发、主文件后台传」的推荐时序(见 FlashTransferService.sendFlashTransfer):
//   create → **stage(commit + 封面)** → 0x93d7 发消息 → 后台(主文件)。
// commit/complete 与**封面字节**都必须排在 0x93d7 之前:前者让对端点开就有文件清单,
// 后者让卡片一到就有封面 —— 实机抓包(2026-10-10)里 QQ 就是传完封面+主文件才发消息,
// 封面晚于发送会让对端回退默认封面(客户端不会再重拉 fileset)。只有主文件的大字节
// 挪到消息发出之后在后台跑。

import { randomUUID } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import { basename } from 'node:path';
import type { OidbNative } from '../../transport';
import { hashFlashFileStreaming } from '../../highway/hash-file';
import { sliceuploadFile } from '../../highway/sliceupload';
import {
  ApplyFileset,
  FLASH_UPLOAD_SCENE_AIO_FILE_SELECTOR,
  type ApplyFilesetParams,
} from './apply-fileset';
import { ApplyUpload } from './apply-upload';
import { CommitFile, type CommitEntry } from './commit-file';
import { CompleteFileset } from './complete-fileset';
import { FLASH_APPID_MAIN } from './file-id';
import { FLASH_FOLDER_FORMAT_CODE, fileTypeCode } from './file-type';
import { PrepareUpload } from './prepare-upload';
import { SetFilesetStatus } from './set-status';
import { applyThumbnail, prepareThumbnail, sliceuploadThumbnail } from './thumbnail';

/** 单文件上传上限(与群文件相同,4 GiB)。 */
const MAX_FLASH_BYTES = 4 * 1024 * 1024 * 1024;

/** 一个上传条目: 本地文件路径 + 可选展示名 / 相对文件集根的路径。 */
export interface FlashUploadItem {
  /** 本地文件绝对路径；目录条目可不读取该路径。 */
  path: string;
  /** 展示名（文件缺省取 basename，目录缺省取相对路径末段）。 */
  name?: string;
  /** 详情页展示的单图预览，与文件集封面相互独立。 */
  previewJpeg?: Uint8Array;
  /**
   * 相对文件集根的路径，支持 `/` 或 `\` 分隔，例如
   * `666_caidan/a.png`、`test2/test3/b.xls`。缺省时文件位于文件集根目录。
   * 中间目录会自动生成 0x93d0 目录条目。
   */
  relativePath?: string;
  /** true=显式目录条目（空目录也可登记，不上传字节）。 */
  isDirectory?: boolean;
}

export interface FlashUploadOptions {
  /** fileset 标题(卡片名);不传时单文件用文件名,多文件用「<首文件>等N个文件」。 */
  name?: string;
  /** 可选的真实 PNG 缩略图路径;不传则不传缩略图(不再上传默认占位图)。 */
  thumbPath?: string;
  /** 文件集有效期(秒)。缺省 1209600(14 天);可选 90/180 天。 */
  validitySeconds?: number;
  uploader: ApplyFilesetParams['uploader'];
}

export interface FlashUploadResult {
  filesetUuid: string;
  /** 分享链接 qfile.qq.com/q/<code>(来自 0x93cf 响应)。 */
  shareUrl: string;
}

/** 已建档、等待后台完成上传的 fileset(createFlashFileset 的产物)。 */
export interface FlashFilesetPending {
  filesetUuid: string;
  shareUrl: string;
  thumbPath?: string;
  /** commit 清单内的全部条目（目录 + 文件），按全局序号排列。 */
  items: FlashStagedItem[];
  previewJpeg?: Uint8Array;
}

/** 一个待上传条目（目录也占全局序号）的固定元数据(commit/prepare/apply 共用)。 */
export interface FlashStagedItem {
  path: string;
  fileName: string;
  fileSize: number;
  fileUuid: string;
  /** 全局序号（目录也占号），与 commit f6 / 0x12a9 filesetWrap.f4 一致。 */
  fileIndex: number;
  formatCode: number;
  /** 目录条目只登记在 0x93d0，不发生 0x12a9/字节上传。 */
  isDirectory: boolean;
  /** 直接父目录 UUID；根级为空串。 */
  parentUuid: string;
  /** 从 1 开始的层级深度。 */
  depth: number;
  /** 目录的直接子项数；文件为 0。 */
  childCount: number;
  /** 祖先序号路径链（如 `2_6_`）；根级为空串。 */
  pathChain: string;
}

interface PreparedUpload {
  rkey: string;
  sha1StateV: Uint8Array[];
  sliceCount: number;
  /** apply 响应里规范化后的 filesetWrap 原始字节（sliceupload f107.f101 原样回带）。 */
  filesetRef: Uint8Array | null;
}

/** 待登记的文件叶子（尚未分配全局序号/UUID）。 */
interface FlashStagedFileInput {
  path: string;
  fileName: string;
  fileSize: number;
  formatCode: number;
}

/** 内部目录节点（根目录不入清单，只用于组织子项）。 */
interface FlashFolderNode {
  name: string;
  parent: FlashFolderNode | null;
  dirs: Map<string, FlashFolderNode>;
  children: Array<
    { kind: 'dir'; node: FlashFolderNode } | { kind: 'file'; file: FlashStagedFileInput }
  >;
  totalSize: number;
  /** 当前目录自身的深度（根为 0）与 UUID / 给子项使用的祖先路径链。 */
  depth: number;
  uuid: string;
  childPathChain: string;
}

function displayName(override: string | undefined, fallback: string): string {
  const cleaned = (override ?? '').replace(/[/\\]/g, '_').trim();
  return cleaned || fallback;
}

function splitRelativePath(raw: string): string[] {
  const parts = raw
    .replace(/\\/g, '/')
    .split('/')
    .filter((part) => part !== '' && part !== '.');
  if (parts.length === 0) throw new Error('upload flash files: relativePath is empty');
  if (parts.includes('..')) throw new Error(`upload flash files: invalid relativePath: ${raw}`);
  return parts;
}

function createFolder(name: string, parent: FlashFolderNode | null): FlashFolderNode {
  return {
    name,
    parent,
    dirs: new Map(),
    children: [],
    totalSize: 0,
    depth: parent ? parent.depth + 1 : 0,
    uuid: '',
    childPathChain: '',
  };
}

/** 按插入顺序创建某相对目录下的各级目录节点（已存在则复用，不重复登记）。 */
function ensureFolder(root: FlashFolderNode, segments: string[]): FlashFolderNode {
  let current = root;
  for (const segment of segments) {
    let next = current.dirs.get(segment);
    if (!next) {
      next = createFolder(segment, current);
      current.dirs.set(segment, next);
      current.children.push({ kind: 'dir', node: next });
    }
    current = next;
  }
  return current;
}

/** 自底向上汇总每个目录的递归总大小（直接子项数在分配条目时取 children.length）。 */
function finalizeFolder(node: FlashFolderNode): number {
  let total = 0;
  for (const child of node.children) {
    total += child.kind === 'dir' ? finalizeFolder(child.node) : child.file.fileSize;
  }
  node.totalSize = total;
  return total;
}

/**
 * 把目录树展开为 0x93d0 清单：逐层 BFS（与 QQ 抓包一致），父目录先于子项，
 * 目录与文件共用同一套全局序号 fileIndex。
 */
function flattenFolderTree(root: FlashFolderNode): FlashStagedItem[] {
  const items: FlashStagedItem[] = [];
  const queue: FlashFolderNode[] = [root];
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const folder = queue[cursor]!;
    for (const child of folder.children) {
      const fileIndex = items.length + 1;
      const depth = folder.depth + 1;
      const parentUuid = folder.uuid;
      const pathChain = folder.childPathChain;
      if (child.kind === 'dir') {
        const node = child.node;
        const staged: FlashStagedItem = {
          path: '',
          fileName: node.name,
          fileSize: node.totalSize,
          fileUuid: randomUUID(),
          fileIndex,
          formatCode: FLASH_FOLDER_FORMAT_CODE,
          isDirectory: true,
          parentUuid,
          depth,
          childCount: node.children.length,
          pathChain,
        };
        items.push(staged);
        // 该目录的子项稍后在下一层处理；记录其自身 UUID 与给子项用的路径链。
        node.uuid = staged.fileUuid;
        node.childPathChain = `${pathChain}${fileIndex}_`;
        queue.push(node);
      } else {
        items.push({
          path: child.file.path,
          fileName: child.file.fileName,
          fileSize: child.file.fileSize,
          fileUuid: randomUUID(),
          fileIndex,
          formatCode: child.file.formatCode,
          isDirectory: false,
          parentUuid,
          depth,
          childCount: 0,
          pathChain,
        });
      }
    }
  }
  return items;
}

/** 阶段1:流式哈希 + prepare(拿 rkey)+ apply(注册 fileId)。秒传(rkey=null)返回 null。 */
async function prepareAndApply(
  nt: OidbNative,
  pid: number,
  filesetUuid: string,
  item: FlashStagedItem,
): Promise<PreparedUpload | null> {
  const hashes = await hashFlashFileStreaming(item.path);
  const { rkey, ...index } = await PrepareUpload.invoke(nt, pid, {
    filesetUuid,
    fileUuid: item.fileUuid,
    fileName: item.fileName,
    fileSize: item.fileSize,
    sha1: hashes.sha1Hex,
    fileIndex: item.fileIndex,
    formatCode: item.formatCode,
  });
  const filesetRef = await ApplyUpload.invoke(nt, pid, {
    filesetUuid,
    fileUuid: item.fileUuid,
    ...index,
    fileName: item.fileName,
    fileSize: item.fileSize,
    md5: hashes.md5Hex,
    sha1: hashes.sha1Hex,
    fileIndex: item.fileIndex,
    formatCode: item.formatCode,
  });

  // 秒传只跳过实际 sliceupload；当前 fileset 仍必须完成 ApplyUpload 绑定。
  if (rkey === null) return null;
  return { rkey, sha1StateV: hashes.sha1StateV, sliceCount: hashes.sliceCount, filesetRef };
}

/** 阶段A:校验本地文件、建嵌套目录树并申请 fileset(发起)。返回 pending,后续走 finishFlashUpload。 */
export async function createFlashFileset(
  nt: OidbNative,
  pid: number,
  files: FlashUploadItem[],
  opts: FlashUploadOptions,
): Promise<FlashFilesetPending> {
  if (files.length === 0) throw new Error('upload flash files: files is empty');

  const root = createFolder('', null);
  let fileCount = 0;

  for (const file of files) {
    if (file.isDirectory) {
      const rawPath = file.relativePath ?? file.name ?? '';
      if (!rawPath.trim()) throw new Error('upload flash files: directory needs relativePath');
      ensureFolder(root, splitRelativePath(rawPath));
      continue;
    }
    const stat = await fsp.stat(file.path);
    if (!stat.isFile()) throw new Error(`upload flash files: not a file: ${file.path}`);
    if (stat.size === 0) throw new Error(`upload flash files: file is empty: ${file.path}`);
    if (stat.size > MAX_FLASH_BYTES)
      throw new Error(`upload flash files: file too large: ${file.path}`);
    const fileName = displayName(file.name, basename(file.path));
    const segments = file.relativePath ? splitRelativePath(file.relativePath) : [];
    const parent = ensureFolder(root, segments.slice(0, -1));
    const { formatCode } = fileTypeCode(fileName);
    parent.children.push({
      kind: 'file',
      file: { path: file.path, fileName, fileSize: stat.size, formatCode },
    });
    fileCount += 1;
  }

  if (fileCount === 0) throw new Error('upload flash files: files has no regular file');

  finalizeFolder(root);
  const items = flattenFolderTree(root);
  const isMulti = items.length > 1;
  const first = items[0]!;
  const firstFileName = items.find((item) => !item.isDirectory)?.fileName ?? first.fileName;
  const filesetName =
    opts.name?.trim() || (fileCount > 1 ? `${firstFileName}等${fileCount}个文件` : firstFileName);
  const totalSize = items.reduce((sum, item) => (item.isDirectory ? sum : sum + item.fileSize), 0);
  const hasDirectories = items.some((item) => item.isDirectory);

  // 申请 fileset(响应带分享链接)。fileName 是卡片标题,各条目真实名走 commit。
  const apply = await ApplyFileset.invoke(nt, pid, {
    fileName: filesetName,
    origName: filesetName,
    fileSize: totalSize,
    fileCount,
    hasDirectories,
    uploadSceneType: FLASH_UPLOAD_SCENE_AIO_FILE_SELECTOR,
    ...(opts.validitySeconds !== undefined ? { validitySeconds: opts.validitySeconds } : {}),
    uploader: opts.uploader,
  });

  return {
    filesetUuid: apply.filesetUuid,
    shareUrl: apply.uploadUrl,
    thumbPath: opts.thumbPath,
    ...(!isMulti && first.formatCode === 26 && files.length === 1 && files[0]?.previewJpeg
      ? { previewJpeg: files[0].previewJpeg }
      : {}),
    items,
  };
}

/** 阶段B0:commit → complete(只登记文件/目录元数据,不传任何字节)。
 *
 * 0x93d7 之前跑完这一步,对端点开文件集就能看到文件清单(大小 / 名字 / 目录结构);
 * 字节上传留到后面。 */
export async function commitFlashFileset(
  nt: OidbNative,
  pid: number,
  pending: FlashFilesetPending,
): Promise<void> {
  const { filesetUuid, items } = pending;

  // 一次性 commit 所有条目元数据(f4 repeated,每条 f6=全局序号)。
  const entries: CommitEntry[] = items.map((item) => ({
    fileUuid: item.fileUuid,
    fileName: item.fileName,
    origName: item.fileName,
    fileSize: item.fileSize,
    formatCode: item.formatCode,
    fileIndex: item.fileIndex,
    isDirectory: item.isDirectory,
    parentUuid: item.parentUuid,
    depth: item.depth,
    childCount: item.childCount,
    pathChain: item.pathChain,
  }));
  await CommitFile.invoke(nt, pid, { filesetUuid, entries });
  await CompleteFileset.invoke(nt, pid, { filesetUuid });
}

/** 阶段B1:缩略图完整上传:prepare → apply → sliceupload(让卡片封面就绪)。
 *
 * 必须在 0x93d7 发消息**之前**跑完 —— 对端一收到消息就拉 fileset,封面没登记就只显示
 * 默认封面且不会重拉(见模块头注释)。由 `stageFlashFileset` 在发送前调用。 */
export async function uploadFlashThumbnail(
  nt: OidbNative,
  pid: number,
  pending: FlashFilesetPending,
): Promise<void> {
  if (pending.thumbPath === undefined) return;
  const thumb = await prepareThumbnail(
    nt,
    pid,
    pending.filesetUuid,
    pending.thumbPath,
    // 目录也占用 commit 全局序号，封面排在全部条目之后。
    pending.items.length + 1,
  );
  await applyThumbnail(thumb);
  await sliceuploadThumbnail(thumb);
}

/** 阶段B1':commit → complete → 缩略图上传(**发消息前的标准时序**:清单先登记、封面先就绪)。 */
export async function stageFlashFileset(
  nt: OidbNative,
  pid: number,
  pending: FlashFilesetPending,
): Promise<void> {
  await commitFlashFileset(nt, pid, pending);
  await uploadFlashThumbnail(nt, pid, pending);
}

/** 阶段B2:主文件 prepare/apply + 并行分片上传 → 0x93d1 状态（目录条目跳过）。 */
export async function uploadFlashMainFiles(
  nt: OidbNative,
  pid: number,
  pending: FlashFilesetPending,
  onProgress?: (confirmed: number, total?: number) => void,
): Promise<void> {
  const { filesetUuid, items } = pending;
  const fileItems = items.filter((item) => !item.isDirectory);

  // 所有文件并行:先全部 prepare+apply(100→103)注册 fileId,再并行 sliceupload 落盘。
  // 目录条目只存在于 commit 清单，不参与 0x12a9；文件序号沿用全局序号。
  const results = await Promise.all(
    fileItems.map(async (item) => ({
      item,
      upload: await prepareAndApply(nt, pid, filesetUuid, item),
    })),
  );
  const prepared = results.filter(
    (r): r is { item: FlashStagedItem; upload: PreparedUpload } => r.upload !== null,
  );
  const total = prepared.reduce((sum, { item }) => sum + item.fileSize, 0);
  let confirmed = 0;
  if (total) onProgress?.(0, total);
  await Promise.all(
    prepared.map(({ item, upload }) => {
      let previous = 0;
      return sliceuploadFile(
        item.path,
        item.fileSize,
        upload.rkey,
        upload.sha1StateV,
        upload.sliceCount,
        item.fileName,
        {
          appid: FLASH_APPID_MAIN,
          field100: 5,
          onProgress: onProgress
            ? (received) => {
                confirmed += received - previous;
                previous = received;
                onProgress(confirmed, total);
              }
            : undefined,
          ...(upload.filesetRef ? { fileRef: upload.filesetRef } : {}),
        },
      );
    }),
  );

  // 主文件即使秒传，也要单独登记文件预览。序号排在主文件与可选的文件集封面之后。
  if (pending.previewJpeg && items.length === 1 && !items[0]!.isDirectory) {
    const preview = await prepareThumbnail(
      nt,
      pid,
      filesetUuid,
      pending.previewJpeg,
      items.length + (pending.thumbPath ? 2 : 1),
      items[0]!,
    );
    await applyThumbnail(preview);
    await sliceuploadThumbnail(preview);
  }

  onProgress?.(confirmed);
  await SetFilesetStatus.invoke(nt, pid, { filesetUuid });
}

/** 阶段B:stage + 主文件连续执行(等价于旧行为)。 */
export async function finishFlashUpload(
  nt: OidbNative,
  pid: number,
  pending: FlashFilesetPending,
): Promise<void> {
  await stageFlashFileset(nt, pid, pending);
  await uploadFlashMainFiles(nt, pid, pending);
}

/** 完整上传一个/多个本地文件(可含嵌套目录)到闪传,返回 filesetUuid + 分享链接。 */
export async function uploadFlashFiles(
  nt: OidbNative,
  pid: number,
  files: FlashUploadItem[],
  opts: FlashUploadOptions,
): Promise<FlashUploadResult> {
  const pending = await createFlashFileset(nt, pid, files, opts);
  await finishFlashUpload(nt, pid, pending);
  return { filesetUuid: pending.filesetUuid, shareUrl: pending.shareUrl };
}
