/**
 * 动态签名策略的共享运行时：内容摘要、磁盘缓存、单飞调度、跨进程锁与失败退避。
 *
 * 设计边界：
 *   - 策略判定本身由 `@weqbot/protocol`（C）负责；这里只保存/校验/安装扫描结果，
 *     并把「当前会话绑定」同步通知给宿主。协议类型与 target 校验通过回调注入，
 *     这样 WeQ（`@weq/service`）与 WeqBot（`@weqbot/bot`）可以共用同一份实现，
 *     且不破坏 `@weqbot/protocol` 纯内存、无文件 IO 的约束。
 *   - 任何热路径（首包、稳定态查表）都不等待哈希、缓存读取或扫描：绑定先同步
 *     落到同端内置表，后台再完成摘要确认、缓存恢复或扫描，成功后原子替换绑定。
 *   - 缓存按 `(target, wrapperSha256)` 存完整扫描结果与来源信息；只有通过宿主
 *     严格校验（C 的 `installScanResult`：selfCheck/scannerVersion/elapsedMs/
 *     target/wrapperSha256）的结果才能激活。
 *   - 同进程同路径并发只跑一次；跨进程用锁文件去重，锁持有者崩溃后按 PID 死
 *     亡或超时清理残锁。失败按指数退避重试，不随每次请求风暴式重扫。
 */

import { createHash, randomUUID } from 'node:crypto';
import { statSync as fsStatSync } from 'node:fs';
import { mkdir, open, readFile, rename, stat, unlink, type FileHandle } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export type SignRuntimeLogLevel = 'debug' | 'info' | 'warn';
export type SignRuntimeLogger = (
  level: SignRuntimeLogLevel,
  event: string,
  fields: Record<string, unknown>,
) => void;

export interface SignRuntimeFileStamp {
  dev: string;
  ino: string;
  size: number;
  mtimeNs: string;
  ctimeNs: string;
}

export interface SignRuntimeBindingData {
  target: string;
  wrapperPath: string | null;
  wrapperSha256?: string;
  state: 'builtin' | 'pending' | 'scan';
  unsupported: boolean;
  scannerVersion?: string;
  elapsedMs?: number;
  mode2Count?: number;
  mode3Count?: number;
  lastError?: string;
  retryAt?: number;
  updatedAt: number;
}

export interface SignRuntimeCacheProvenance {
  wrapperPath: string;
  target: string;
  wrapperSha256: string;
  scannerVersion: string;
  elapsedMs: number;
  scannedAt: number;
  stamp: SignRuntimeFileStamp | null;
}

export interface SignRuntimeCacheEntry {
  schemaVersion: 1;
  target: string;
  wrapperSha256: string;
  result: unknown;
  provenance: SignRuntimeCacheProvenance;
}

export interface SignRuntimeCacheFile {
  schemaVersion: 1;
  entries: Record<string, SignRuntimeCacheEntry>;
}

export type ScanSignListFn = (wrapperPath: string, target: string) => Promise<unknown>;

export interface SignPolicyRuntimeOptions {
  /** 应用数据目录；缓存文件与锁都落在这里。 */
  cacheDir: string;
  /**
   * 严格校验并安装一份扫描结果（必须调用 C 的 `installScanResult` 并传实际
   * target/wrapperSha256）。校验失败必须抛错，且不得覆盖已生效快照。
   */
  validateAndInstall: (
    result: unknown,
    expected: { target: string; wrapperSha256: string },
  ) => void;
  /** 绑定变化（含同步内置回退、扫描/缓存成功、解绑）时立即回调。 */
  onBindingChange?: (key: string, binding: SignRuntimeBindingData | null) => void;
  log?: SignRuntimeLogger;
  now?: () => number;
  /** 失败退避起点与上限（毫秒）。 */
  retryBaseMs?: number;
  retryMaxMs?: number;
  /** 跨进程锁多久未更新视为残锁（毫秒）。 */
  lockStaleMs?: number;
  /** 等另一进程完成同内容扫描的最长时间（毫秒）。 */
  lockWaitMs?: number;
  /** 等待缓存短锁的最长时间（毫秒）。 */
  cacheLockWaitMs?: number;
  /** 读文件哈希时的分块大小（默认 1 MiB）。 */
  readChunkBytes?: number;
  /** 单次扫描等待上限（毫秒）；超时按失败退避处理，默认 60 秒。 */
  scanTimeoutMs?: number;
  /** 若配置，只接受 scannerVersion 一致的缓存条目。 */
  expectedScannerVersion?: string;
}

export interface SignRuntimeRefreshOptions {
  /** 忽略当前退避，立即重新尝试（诊断页手动重扫用）。 */
  force?: boolean;
}

interface LoadedBinding {
  readonly key: string;
  readonly target: string;
  readonly wrapperPath: string | null;
  wrapperSha256?: string;
  state: 'builtin' | 'pending' | 'scan';
  unsupported: boolean;
  scanner?: ScanSignListFn;
  scannerVersion?: string;
  elapsedMs?: number;
  mode2Count?: number;
  mode3Count?: number;
  lastError?: string;
  retryAt?: number;
  updatedAt: number;
}

interface VerifiedMemory {
  target: string;
  wrapperSha256: string;
  stamp: SignRuntimeFileStamp;
  scannerVersion?: string;
  elapsedMs?: number;
  mode2Count?: number;
  mode3Count?: number;
}

interface FailureState {
  failures: number;
  nextAt: number;
  timer?: ReturnType<typeof setTimeout>;
  lastError: string;
}

interface PathContext {
  target: string;
  wrapperPath: string;
  scanner: ScanSignListFn;
  prefetch: boolean;
  /** 目标身份或配置真正变化时递增；追加同一有效文件的消费者不递增。 */
  generation: number;
  pending: boolean;
  pendingForce: boolean;
  /** 最近一次目标通知/成功扫描确认的文件指纹（null 表示缺失或不可读）。 */
  lastStamp: SignRuntimeFileStamp | null;
  lastDigest?: string;
  /** 连续文件变化/过期任务计数，用于避免忙循环。 */
  fileChangeStreak: number;
}

interface SuccessfulScan {
  target: string;
  wrapperPath: string;
  wrapperSha256: string;
  stamp: SignRuntimeFileStamp;
  result: unknown;
  fromCache: boolean;
}

interface LockHandle {
  path: string;
  token: string;
  release: () => Promise<void>;
}

const CACHE_FILE = 'sign-policy-cache.json';
const CACHE_LOCK_SUFFIX = '.lock';
const MAX_CACHE_ENTRIES = 96;
const DEFAULT_RETRY_BASE_MS = 500;
const DEFAULT_RETRY_MAX_MS = 30_000;
const DEFAULT_LOCK_STALE_MS = 120_000;
const DEFAULT_LOCK_WAIT_MS = 60_000;
const DEFAULT_CACHE_LOCK_WAIT_MS = 3_000;
const DEFAULT_READ_CHUNK = 1024 * 1024;
const DEFAULT_SCAN_TIMEOUT_MS = 60_000;
const BINDING_PAYLOAD_SCHEMA = 1;
const CACHE_ENTRY_SCHEMA = 1;

class FileChangedError extends Error {
  constructor(message = 'wrapper.node 在扫描期间发生变化') {
    super(message);
    this.name = 'SignRuntimeFileChangedError';
  }
}

/** B N-API `[FILE_CHANGED]` 与 JS 侧 FileChangedError 都按文件替换处理。 */
function isFileChangedFailure(error: unknown, depth = 0): boolean {
  if (error instanceof FileChangedError) return true;
  if (typeof error === 'string') return error.trimStart().startsWith('[FILE_CHANGED]');
  if (!error || typeof error !== 'object' || depth > 3) return false;
  const record = error as { message?: unknown; cause?: unknown };
  if (
    typeof record.message === 'string' &&
    record.message.trimStart().startsWith('[FILE_CHANGED]')
  ) {
    return true;
  }
  if (record.cause !== undefined && record.cause !== error) {
    return isFileChangedFailure(record.cause, depth + 1);
  }
  return false;
}

function sameIdentityStamp(
  a: SignRuntimeFileStamp | null,
  b: SignRuntimeFileStamp | null,
): boolean {
  if (a === null || b === null) return a === b;
  return sameStamp(a, b);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function pathKey(target: string, wrapperPath: string): string {
  return `${target}\u0000${wrapperPath}`;
}

function snapshotKey(target: string, sha256: string): string {
  return `${target}:${sha256}`;
}

/** 缓存身份：schema + target + 完整摘要 + scannerVersion（缺失按 unversioned）。 */
function cacheEntryKey(target: string, sha256: string, scannerVersion?: string): string {
  return `${CACHE_ENTRY_SCHEMA}:${target}:${sha256}:${scannerVersion ?? '*'}`;
}

/** 旧版 D 缓存键；仅作为显式兼容回退，仍受版本/摘要/结果校验约束。 */
function legacyCacheEntryKey(target: string, sha256: string): string {
  return `${target}:${sha256}`;
}

function resultScannerVersion(result: unknown): string | undefined {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return undefined;
  const value = (result as Record<string, unknown>).scannerVersion;
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

function safeFileToken(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 32);
}

function stampFromStat(st: {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}): SignRuntimeFileStamp {
  return {
    dev: st.dev.toString(),
    ino: st.ino.toString(),
    size: Number(st.size),
    mtimeNs: st.mtimeNs.toString(),
    ctimeNs: st.ctimeNs.toString(),
  };
}

function isSignRuntimeFileStamp(value: unknown): value is SignRuntimeFileStamp {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const stamp = value as Record<string, unknown>;
  return (
    typeof stamp.dev === 'string' &&
    typeof stamp.ino === 'string' &&
    typeof stamp.size === 'number' &&
    Number.isSafeInteger(stamp.size) &&
    stamp.size >= 0 &&
    typeof stamp.mtimeNs === 'string' &&
    typeof stamp.ctimeNs === 'string'
  );
}

function sameStamp(a: SignRuntimeFileStamp | null, b: SignRuntimeFileStamp | null): boolean {
  if (!a || !b) return false;
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  );
}

async function readStamp(wrapperPath: string): Promise<SignRuntimeFileStamp | null> {
  try {
    const st = await stat(wrapperPath, { bigint: true });
    if (!st.isFile()) return null;
    return stampFromStat(st);
  } catch {
    return null;
  }
}

function readStampSync(wrapperPath: string): SignRuntimeFileStamp | null {
  try {
    const st = fsStatSync(wrapperPath, { bigint: true });
    if (!st.isFile()) return null;
    return stampFromStat(st);
  } catch {
    return null;
  }
}

/** 异步分块计算 wrapper 内容的 sha256；开始/结束指纹不一致时返回变化错误。 */
export async function hashSignWrapper(
  wrapperPath: string,
  readChunkBytes = DEFAULT_READ_CHUNK,
): Promise<{ sha256: string; stamp: SignRuntimeFileStamp }> {
  const before = await readStamp(wrapperPath);
  if (!before) throw new Error('wrapper.node 不存在或不可读');
  let handle: FileHandle;
  try {
    handle = await open(wrapperPath, 'r');
  } catch (error) {
    throw new Error(`wrapper.node 无法打开：${errorMessage(error)}`);
  }
  try {
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(Math.max(64 * 1024, Math.floor(readChunkBytes)));
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead <= 0) break;
      hash.update(buffer.subarray(0, bytesRead));
    }
    const sha256 = hash.digest('hex');
    const after = await readStamp(wrapperPath);
    if (!sameStamp(before, after)) throw new FileChangedError('wrapper.node 在哈希期间发生变化');
    return { sha256, stamp: before };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function parseLockPayload(text: string): { pid: number; startedAt: number; token: string } | null {
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    if (
      typeof parsed.pid !== 'number' ||
      !Number.isInteger(parsed.pid) ||
      parsed.pid <= 0 ||
      typeof parsed.startedAt !== 'number' ||
      !Number.isFinite(parsed.startedAt) ||
      typeof parsed.token !== 'string'
    ) {
      return null;
    }
    return { pid: parsed.pid, startedAt: parsed.startedAt, token: parsed.token };
  } catch {
    return null;
  }
}

function isCacheEntryShape(
  value: unknown,
  target: string,
  wrapperSha256: string,
  expectedScannerVersion?: string,
): value is SignRuntimeCacheEntry {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  if (
    entry.schemaVersion !== CACHE_ENTRY_SCHEMA ||
    entry.target !== target ||
    entry.wrapperSha256 !== wrapperSha256 ||
    !entry.result ||
    typeof entry.result !== 'object' ||
    Array.isArray(entry.result)
  ) {
    return false;
  }
  const result = entry.result as Record<string, unknown>;
  const resultVersion = resultScannerVersion(entry.result);
  if (
    result.schemaVersion !== CACHE_ENTRY_SCHEMA ||
    result.target !== target ||
    result.wrapperSha256 !== wrapperSha256 ||
    resultVersion === undefined
  ) {
    return false;
  }
  const provenance = entry.provenance;
  if (!provenance || typeof provenance !== 'object' || Array.isArray(provenance)) return false;
  const p = provenance as Record<string, unknown>;
  if (
    typeof p.wrapperPath !== 'string' ||
    p.target !== target ||
    p.wrapperSha256 !== wrapperSha256 ||
    typeof p.scannerVersion !== 'string' ||
    p.scannerVersion.trim() === '' ||
    typeof p.elapsedMs !== 'number' ||
    !Number.isFinite(p.elapsedMs) ||
    p.elapsedMs < 0 ||
    typeof p.scannedAt !== 'number' ||
    !Number.isFinite(p.scannedAt) ||
    (p.stamp !== null && !isSignRuntimeFileStamp(p.stamp))
  ) {
    return false;
  }
  // provenance 与结果必须同版本；缓存恢复与新鲜扫描都按预期版本同时校验两者。
  if (p.scannerVersion !== resultVersion) return false;
  if (expectedScannerVersion !== undefined && resultVersion !== expectedScannerVersion) {
    return false;
  }
  return true;
}

function emptyCache(): SignRuntimeCacheFile {
  return { schemaVersion: 1, entries: {} };
}

function resultCounts(result: unknown): { mode2Count: number; mode3Count: number } {
  if (!result || typeof result !== 'object') return { mode2Count: 0, mode3Count: 0 };
  const record = result as Record<string, unknown>;
  return {
    mode2Count: Array.isArray(record.mode2) ? record.mode2.length : 0,
    mode3Count: Array.isArray(record.mode3) ? record.mode3.length : 0,
  };
}

function resultMetadata(result: unknown): {
  scannerVersion?: string;
  elapsedMs?: number;
  mode2Count: number;
  mode3Count: number;
} {
  const counts = resultCounts(result);
  if (!result || typeof result !== 'object') return counts;
  const record = result as Record<string, unknown>;
  return {
    ...counts,
    ...(typeof record.scannerVersion === 'string' ? { scannerVersion: record.scannerVersion } : {}),
    ...(typeof record.elapsedMs === 'number' && Number.isFinite(record.elapsedMs)
      ? { elapsedMs: record.elapsedMs }
      : {}),
  };
}

/**
 * 共享动态签名运行时。
 *
 * 一个进程（或同一数据目录下的每个宿主）持有一个实例；绑定键由宿主命名空间化，
 * 例如 WeQ 的 `pid:<pid>`、群通话的 `group:<sessionId>`、WeqBot 的 `session:<id>`。
 */
export class SignPolicyRuntime {
  private readonly options: Required<
    Pick<SignPolicyRuntimeOptions, 'cacheDir' | 'validateAndInstall'>
  > &
    SignPolicyRuntimeOptions;
  private readonly cacheFile: string;
  private readonly bindings = new Map<string, LoadedBinding>();
  private readonly inflightByPath = new Map<
    string,
    { generation: number; promise: Promise<void> }
  >();
  private readonly pathContexts = new Map<string, PathContext>();
  private readonly failures = new Map<string, FailureState>();
  private readonly memoryVerified = new Map<string, VerifiedMemory>();
  private readonly installedSnapshots = new Set<string>();
  private disposed = false;
  private corruptCacheLogged = false;

  readonly now: () => number;
  private readonly retryBaseMs: number;
  private readonly retryMaxMs: number;
  private readonly lockStaleMs: number;
  private readonly lockWaitMs: number;
  private readonly cacheLockWaitMs: number;
  private readonly readChunkBytes: number;
  private readonly scanTimeoutMs: number;

  constructor(options: SignPolicyRuntimeOptions) {
    this.options = options;
    this.cacheFile = join(options.cacheDir, CACHE_FILE);
    this.now = options.now ?? (() => Date.now());
    this.retryBaseMs = Math.max(1, options.retryBaseMs ?? DEFAULT_RETRY_BASE_MS);
    this.retryMaxMs = Math.max(this.retryBaseMs, options.retryMaxMs ?? DEFAULT_RETRY_MAX_MS);
    this.lockStaleMs = Math.max(100, options.lockStaleMs ?? DEFAULT_LOCK_STALE_MS);
    this.lockWaitMs = Math.max(50, options.lockWaitMs ?? DEFAULT_LOCK_WAIT_MS);
    this.cacheLockWaitMs = Math.max(50, options.cacheLockWaitMs ?? DEFAULT_CACHE_LOCK_WAIT_MS);
    this.readChunkBytes = Math.max(64 * 1024, options.readChunkBytes ?? DEFAULT_READ_CHUNK);
    this.scanTimeoutMs = Math.max(1, options.scanTimeoutMs ?? DEFAULT_SCAN_TIMEOUT_MS);
  }

  get expectedScannerVersion(): string | undefined {
    return this.options.expectedScannerVersion;
  }

  /** 当前绑定快照；未绑定时返回 undefined。 */
  getBinding(key: string): SignRuntimeBindingData | undefined {
    const binding = this.bindings.get(key);
    return binding ? this.snapshotBinding(binding) : undefined;
  }

  /**
   * 绑定（或原子替换）一个会话键。同步完成内置回退，再在后台补齐摘要/扫描。
   * 同一路径的活动绑定在未确认内容身份前保留原扫描表，由后台摘要核对决定是否失效；
   * 相同内容刷新不闪回，替换版本在其他绑定看到同一个新摘要时一起回落内置表。
   */
  bind(
    key: string,
    request: {
      target: string;
      wrapperPath?: string | null;
      scanner?: ScanSignListFn;
    },
  ): SignRuntimeBindingData {
    const target = request.target;
    const wrapperPath = request.wrapperPath ?? null;
    const scanner = request.scanner;
    if (wrapperPath && scanner && !this.disposed) {
      // 目标通知阶段同步核对文件指纹（仅 stat 元数据，不哈希/扫描/读包）；
      // 目标已换包或不可读时，在创建新绑定前让所有跟随该目标的会话立即回落内置表。
      this.preparePath(
        target,
        wrapperPath,
        scanner,
        this.pathContexts.get(pathKey(target, wrapperPath))?.prefetch ?? false,
      );
    }
    const existing = this.bindings.get(key);
    let wrapperSha256: string | undefined;
    let remembered: {
      scannerVersion?: string;
      elapsedMs?: number;
      mode2Count?: number;
      mode3Count?: number;
    } = {};

    if (wrapperPath && scanner) {
      if (
        existing &&
        existing.target === target &&
        existing.wrapperPath === wrapperPath &&
        existing.wrapperSha256 &&
        this.installedSnapshots.has(snapshotKey(target, existing.wrapperSha256))
      ) {
        wrapperSha256 = existing.wrapperSha256;
        remembered = {
          ...(existing.scannerVersion !== undefined
            ? { scannerVersion: existing.scannerVersion }
            : {}),
          ...(existing.elapsedMs !== undefined ? { elapsedMs: existing.elapsedMs } : {}),
          ...(existing.mode2Count !== undefined ? { mode2Count: existing.mode2Count } : {}),
          ...(existing.mode3Count !== undefined ? { mode3Count: existing.mode3Count } : {}),
        };
      } else {
        const verified = this.memoryVerified.get(pathKey(target, wrapperPath));
        if (
          verified &&
          verified.target === target &&
          this.installedSnapshots.has(snapshotKey(target, verified.wrapperSha256)) &&
          sameStamp(verified.stamp, readStampSync(wrapperPath))
        ) {
          wrapperSha256 = verified.wrapperSha256;
          remembered = {
            ...(verified.scannerVersion !== undefined
              ? { scannerVersion: verified.scannerVersion }
              : {}),
            ...(verified.elapsedMs !== undefined ? { elapsedMs: verified.elapsedMs } : {}),
            ...(verified.mode2Count !== undefined ? { mode2Count: verified.mode2Count } : {}),
            ...(verified.mode3Count !== undefined ? { mode3Count: verified.mode3Count } : {}),
          };
        }
      }
    }

    const binding: LoadedBinding = {
      key,
      target,
      wrapperPath,
      ...(wrapperSha256 !== undefined ? { wrapperSha256 } : {}),
      state: wrapperSha256
        ? 'scan'
        : wrapperPath && scanner && !this.disposed
          ? 'pending'
          : 'builtin',
      unsupported: Boolean(wrapperPath && !scanner),
      ...(scanner ? { scanner } : {}),
      ...(remembered.scannerVersion ? { scannerVersion: remembered.scannerVersion } : {}),
      ...(remembered.elapsedMs !== undefined ? { elapsedMs: remembered.elapsedMs } : {}),
      ...(remembered.mode2Count !== undefined ? { mode2Count: remembered.mode2Count } : {}),
      ...(remembered.mode3Count !== undefined ? { mode3Count: remembered.mode3Count } : {}),
      updatedAt: this.now(),
    };
    const currentFailure = wrapperPath
      ? this.failures.get(pathKey(target, wrapperPath))
      : undefined;
    if (currentFailure && wrapperSha256 === undefined) {
      binding.lastError = currentFailure.lastError;
      binding.retryAt = currentFailure.nextAt;
    }
    this.bindings.set(key, binding);
    this.emitBinding(binding);

    if (wrapperPath && scanner && !this.disposed) {
      const pKey = pathKey(target, wrapperPath);
      const verified = this.memoryVerified.get(pKey);
      const confirmedCurrent =
        wrapperSha256 !== undefined &&
        verified !== undefined &&
        verified.target === target &&
        verified.wrapperSha256 === wrapperSha256 &&
        sameStamp(verified.stamp, readStampSync(wrapperPath));
      if (!confirmedCurrent) {
        this.requestPath(target, wrapperPath, scanner, {
          prefetch: this.pathContexts.get(pKey)?.prefetch ?? false,
          force: false,
        });
      }
    }
    return this.snapshotBinding(binding);
  }

  /** 解除绑定；未完成任务晚到时不会重新绑定已关闭/已释放的键。 */
  unbind(key: string): boolean {
    const binding = this.bindings.get(key);
    if (!binding) return false;
    this.bindings.delete(key);
    this.options.onBindingChange?.(key, null);
    return true;
  }

  /**
   * 为一个尚无会话的 wrapper 预取/预热命令表（例如启动期 VM 预热发现的新包）。
   * 只写缓存与内存已验证态；绑定同一路径的新会话可同步命中。若路径内容已更换，
   * 现有活跃绑定会在后台摘要核对后同步回落内置表。
   */
  prefetch(
    wrapperPath: string | null | undefined,
    target: string,
    scanner: ScanSignListFn | undefined,
  ): void {
    if (!wrapperPath || !scanner || this.disposed) return;
    this.requestPath(target, wrapperPath, scanner, { prefetch: true, force: false });
  }

  /** 强制刷新一个已绑定键（忽略退避），用于诊断页“重新扫描”和测试。 */
  refreshKey(key: string, options: SignRuntimeRefreshOptions = {}): Promise<void> {
    const binding = this.bindings.get(key);
    if (!binding?.wrapperPath || !binding.scanner || this.disposed) {
      return Promise.resolve();
    }
    return this.refreshPath(binding.target, binding.wrapperPath, binding.scanner, options);
  }

  /** 刷新指定 wrapper 路径的所有活跃绑定（新包出现时调用）。 */
  refreshPath(
    target: string,
    wrapperPath: string,
    scanner: ScanSignListFn | undefined,
    options: SignRuntimeRefreshOptions = {},
  ): Promise<void> {
    if (!scanner || this.disposed) return Promise.resolve();
    this.requestPath(target, wrapperPath, scanner, {
      prefetch: this.pathContexts.get(pathKey(target, wrapperPath))?.prefetch ?? false,
      force: Boolean(options.force),
    });
    return this.inflightByPath.get(pathKey(target, wrapperPath))?.promise ?? Promise.resolve();
  }

  /** 等待当前进程内进行中的后台任务结算（不含尚未到点的退避定时器）。 */
  async whenIdle(): Promise<void> {
    for (;;) {
      const pending = [...this.inflightByPath.values()].map((item) => item.promise);
      if (pending.length === 0) return;
      await Promise.allSettled(pending);
    }
  }

  /** 全部活跃绑定（诊断用）。 */
  listBindings(): SignRuntimeBindingData[] {
    return [...this.bindings.values()].map((binding) => this.snapshotBinding(binding));
  }

  /** 给定 target/path 的运行时状态与缓存摘要（诊断用）。 */
  async describe(
    target: string,
    wrapperPath: string | null,
  ): Promise<{
    cacheFile: string;
    cacheEntries: number;
    cached: {
      wrapperSha256: string;
      scannerVersion: string;
      elapsedMs: number;
      scannedAt: number;
      mode2Count: number;
      mode3Count: number;
      wrapperPath: string;
    } | null;
    binding: SignRuntimeBindingData | null;
    lastError: string | null;
    retryAt: number | null;
  }> {
    const cache = await this.readCache();
    const entries = Object.values(cache.entries).filter((entry) => {
      const record = entry as unknown as Record<string, unknown> | null;
      if (!record || typeof record !== 'object' || Array.isArray(record)) return false;
      const provenance = record.provenance;
      return Boolean(provenance && typeof provenance === 'object' && !Array.isArray(provenance));
    });
    let cached: {
      wrapperSha256: string;
      scannerVersion: string;
      elapsedMs: number;
      scannedAt: number;
      mode2Count: number;
      mode3Count: number;
      wrapperPath: string;
    } | null = null;
    if (wrapperPath) {
      const expected = this.options.expectedScannerVersion;
      const matched = entries
        .filter((entry) => {
          if (entry.target !== target || entry.provenance.wrapperPath !== wrapperPath) return false;
          const version = resultScannerVersion(entry.result);
          if (!version || entry.provenance.scannerVersion !== version) return false;
          return expected === undefined || version === expected;
        })
        .sort(
          (a, b) =>
            (typeof b.provenance.scannedAt === 'number' ? b.provenance.scannedAt : 0) -
            (typeof a.provenance.scannedAt === 'number' ? a.provenance.scannedAt : 0),
        );
      const latest = matched[0];
      if (latest) {
        const meta = resultMetadata(latest.result);
        cached = {
          wrapperSha256: latest.wrapperSha256,
          scannerVersion: latest.provenance.scannerVersion,
          elapsedMs: latest.provenance.elapsedMs,
          scannedAt: latest.provenance.scannedAt,
          mode2Count: meta.mode2Count,
          mode3Count: meta.mode3Count,
          wrapperPath: latest.provenance.wrapperPath,
        };
      }
    }
    const binding =
      wrapperPath === null
        ? null
        : ([...this.bindings.values()].find(
            (item) => item.target === target && item.wrapperPath === wrapperPath,
          ) ?? null);
    const failure = wrapperPath ? this.failures.get(pathKey(target, wrapperPath)) : undefined;
    return {
      cacheFile: this.cacheFile,
      cacheEntries: entries.length,
      cached,
      binding: binding ? this.snapshotBinding(binding) : null,
      lastError: binding?.lastError ?? failure?.lastError ?? null,
      retryAt: binding?.retryAt ?? failure?.nextAt ?? null,
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const failure of this.failures.values()) {
      if (failure.timer) clearTimeout(failure.timer);
    }
    this.failures.clear();
    this.inflightByPath.clear();
    this.pathContexts.clear();
    this.bindings.clear();
  }

  private snapshotBinding(binding: LoadedBinding): SignRuntimeBindingData {
    return Object.freeze({
      target: binding.target,
      wrapperPath: binding.wrapperPath,
      ...(binding.wrapperSha256 !== undefined ? { wrapperSha256: binding.wrapperSha256 } : {}),
      state: binding.state,
      unsupported: binding.unsupported,
      ...(binding.scannerVersion !== undefined ? { scannerVersion: binding.scannerVersion } : {}),
      ...(binding.elapsedMs !== undefined ? { elapsedMs: binding.elapsedMs } : {}),
      ...(binding.mode2Count !== undefined ? { mode2Count: binding.mode2Count } : {}),
      ...(binding.mode3Count !== undefined ? { mode3Count: binding.mode3Count } : {}),
      ...(binding.lastError !== undefined ? { lastError: binding.lastError } : {}),
      ...(binding.retryAt !== undefined ? { retryAt: binding.retryAt } : {}),
      updatedAt: binding.updatedAt,
    });
  }

  private emitBinding(binding: LoadedBinding): void {
    this.options.onBindingChange?.(binding.key, this.snapshotBinding(binding));
  }

  private emitFailure(binding: LoadedBinding, message: string, retryAt?: number): void {
    binding.lastError = message;
    binding.retryAt = retryAt;
    binding.state = binding.wrapperSha256 ? 'scan' : 'builtin';
    binding.updatedAt = this.now();
    this.emitBinding(binding);
  }

  private log(level: SignRuntimeLogLevel, event: string, fields: Record<string, unknown>): void {
    try {
      this.options.log?.(level, event, fields);
    } catch {
      /* 日志失败不影响调度。 */
    }
  }

  private hasInterest(pKey: string): boolean {
    const context = this.pathContexts.get(pKey);
    if (context?.prefetch) return true;
    for (const binding of this.bindings.values()) {
      if (
        binding.wrapperPath &&
        pathKey(binding.target, binding.wrapperPath) === pKey &&
        binding.scanner
      ) {
        return true;
      }
    }
    return false;
  }

  private failureDelay(failures: number): number {
    const exponent = Math.max(0, failures - 1);
    return Math.min(this.retryMaxMs, this.retryBaseMs * 2 ** Math.min(exponent, 20));
  }

  private recordFailure(target: string, wrapperPath: string, error: unknown): void {
    const pKey = pathKey(target, wrapperPath);
    const now = this.now();
    const previous = this.failures.get(pKey);
    const failures = (previous?.failures ?? 0) + 1;
    const nextAt = now + this.failureDelay(failures);
    const message = errorMessage(error);
    if (previous?.timer) clearTimeout(previous.timer);
    const failure: FailureState = { failures, nextAt, lastError: message };
    this.failures.set(pKey, failure);
    this.log('warn', 'sign-scan-failed', {
      target,
      wrapperPath,
      failures,
      retryAt: nextAt,
      error: message,
    });
    for (const binding of this.bindings.values()) {
      if (binding.target === target && binding.wrapperPath === wrapperPath) {
        this.emitFailure(binding, message, nextAt);
      }
    }
    if (this.disposed || !this.hasInterest(pKey)) return;
    const timer = setTimeout(
      () => {
        const current = this.failures.get(pKey);
        if (current) current.timer = undefined;
        if (this.disposed) return;
        const context = this.pathContexts.get(pKey);
        if (!context || !this.hasInterest(pKey)) return;
        this.schedulePath(context, true);
      },
      Math.max(1, nextAt - now),
    );
    timer.unref?.();
    failure.timer = timer;
  }

  private clearFailure(pKey: string, clearTimer = true): void {
    const failure = this.failures.get(pKey);
    if (!failure) return;
    if (clearTimer && failure.timer) clearTimeout(failure.timer);
    this.failures.delete(pKey);
  }

  /**
   * 目标通知/绑定阶段的同步身份核对：只 stat 元数据（不哈希、不扫描、不读包）。
   * 指纹变化或文件缺失/不可读时，立即让所有跟随该目标的会话回落内置表，并清掉
   * 旧文件的退避与内存已验证摘要；相同有效文件保持现有表。
   */
  private preparePath(
    target: string,
    wrapperPath: string,
    scanner: ScanSignListFn,
    prefetchFlag?: boolean,
  ): { state: PathContext; identityChanged: boolean } {
    const pKey = pathKey(target, wrapperPath);
    const existingState = this.pathContexts.get(pKey);
    if (!existingState) {
      const initialStamp = readStampSync(wrapperPath);
      const created: PathContext = {
        target,
        wrapperPath,
        scanner,
        prefetch: prefetchFlag ?? false,
        generation: 1,
        pending: false,
        pendingForce: false,
        lastStamp: initialStamp,
        fileChangeStreak: 0,
      };
      this.pathContexts.set(pKey, created);
      const remembered = this.memoryVerified.get(pKey);
      if (remembered && !sameIdentityStamp(remembered.stamp, initialStamp)) {
        this.memoryVerified.delete(pKey);
        this.invalidateBindingsForPath(target, wrapperPath);
      }
      return { state: created, identityChanged: false };
    }
    const state = existingState;
    state.scanner = scanner;
    if (prefetchFlag !== undefined) state.prefetch = prefetchFlag;

    const stamp = readStampSync(wrapperPath);
    if (sameIdentityStamp(state.lastStamp, stamp)) {
      return { state, identityChanged: false };
    }
    state.generation += 1;
    state.lastStamp = stamp;
    delete state.lastDigest;
    state.fileChangeStreak = 0;
    this.clearFailure(pKey, true);
    this.memoryVerified.delete(pKey);
    this.invalidateBindingsForPath(target, wrapperPath);
    if (this.inflightByPath.has(pKey)) {
      state.pending = true;
      state.pendingForce = true;
    }
    this.log('debug', 'sign-policy-target-changed', {
      target,
      wrapperPath,
      generation: state.generation,
      hasFile: stamp !== null,
    });
    return { state, identityChanged: true };
  }

  private invalidateBindingsForPath(target: string, wrapperPath: string): void {
    for (const binding of this.bindings.values()) {
      if (binding.target !== target || binding.wrapperPath !== wrapperPath || !binding.scanner) {
        continue;
      }
      const hadDerived =
        binding.wrapperSha256 !== undefined ||
        binding.lastError !== undefined ||
        binding.retryAt !== undefined ||
        binding.state !== 'builtin';
      if (!hadDerived) continue;
      delete binding.wrapperSha256;
      delete binding.scannerVersion;
      delete binding.elapsedMs;
      delete binding.mode2Count;
      delete binding.mode3Count;
      delete binding.lastError;
      delete binding.retryAt;
      binding.state = 'pending';
      binding.updatedAt = this.now();
      this.emitBinding(binding);
    }
  }

  private requestPath(
    target: string,
    wrapperPath: string,
    scanner: ScanSignListFn,
    options: { prefetch?: boolean; force?: boolean } = {},
  ): PathContext {
    const pKey = pathKey(target, wrapperPath);
    const prepared = this.preparePath(target, wrapperPath, scanner, options.prefetch);
    const state = prepared.state;
    const force = Boolean(options.force) || prepared.identityChanged;
    if (force) this.clearFailure(pKey, true);
    if (this.inflightByPath.has(pKey)) {
      // 同一有效文件/配置在途时，追加消费者共享本轮结果；只有真正目标变化才标记补跑。
      if (prepared.identityChanged) {
        state.pending = true;
        state.pendingForce = true;
      }
      return state;
    }
    if (!force) {
      const failure = this.failures.get(pKey);
      if (failure && this.now() < failure.nextAt) return state;
    }
    this.schedulePath(state, force);
    return state;
  }

  private schedulePath(state: PathContext, ignoreBackoff: boolean): void {
    if (this.disposed) return;
    const pKey = pathKey(state.target, state.wrapperPath);
    if (this.inflightByPath.has(pKey)) {
      // 当前任务在途：仅在目标/配置真正变化时安排补跑。
      state.pending = true;
      state.pendingForce = state.pendingForce || ignoreBackoff;
      return;
    }
    const failure = this.failures.get(pKey);
    if (failure && !ignoreBackoff && this.now() < failure.nextAt) return;
    state.pending = false;
    state.pendingForce = false;
    const generation = state.generation;
    const promise = this.runPath(
      state.target,
      state.wrapperPath,
      state.scanner,
      generation,
    ).finally(() => {
      const current = this.inflightByPath.get(pKey);
      if (current?.promise !== promise) return;
      this.inflightByPath.delete(pKey);
      if (this.disposed || !state.pending || !this.hasInterest(pKey)) return;
      const force = state.pendingForce;
      state.pending = false;
      state.pendingForce = false;
      this.schedulePath(state, force);
    });
    this.inflightByPath.set(pKey, { generation, promise });
  }

  /**
   * 在哈希得到当前文件摘要后，统一处理文件身份变化：
   * - 活跃绑定的摘要与新摘要不同 → 立即回落同端内置表（所有相关会话一致）；
   * - 同一摘要的正常刷新保留当前扫描表，不闪回；
   * - 新摘要清除旧内容的失败退避，避免换包被旧退避拖住。
   */
  private observeDigest(
    target: string,
    wrapperPath: string,
    sha256: string,
    stamp: SignRuntimeFileStamp,
  ): void {
    const pKey = pathKey(target, wrapperPath);
    const state = this.pathContexts.get(pKey);
    if (state) {
      if (state.lastDigest !== undefined && state.lastDigest !== sha256) {
        this.clearFailure(pKey, true);
      }
      state.lastStamp = stamp;
      state.lastDigest = sha256;
    }
    const remembered = this.memoryVerified.get(pKey);
    if (remembered && remembered.wrapperSha256 !== sha256) {
      this.memoryVerified.delete(pKey);
    }
    for (const binding of this.bindings.values()) {
      if (binding.target !== target || binding.wrapperPath !== wrapperPath || !binding.scanner) {
        continue;
      }
      if (binding.wrapperSha256 && binding.wrapperSha256 !== sha256) {
        delete binding.wrapperSha256;
        delete binding.scannerVersion;
        delete binding.elapsedMs;
        delete binding.mode2Count;
        delete binding.mode3Count;
        delete binding.lastError;
        delete binding.retryAt;
        binding.state = 'pending';
        binding.updatedAt = this.now();
        this.emitBinding(binding);
      }
    }
    this.log('debug', 'sign-policy-observed-digest', {
      target,
      wrapperPath,
      wrapperSha256: sha256,
    });
  }

  private fileChangeDelay(streak: number): number {
    if (streak <= 1) return 0;
    return Math.min(2_000, 10 * 2 ** Math.min(streak - 2, 8));
  }

  private async runPath(
    target: string,
    wrapperPath: string,
    scanner: ScanSignListFn,
    generation: number,
  ): Promise<void> {
    const pKey = pathKey(target, wrapperPath);
    let outcome: SuccessfulScan | null = null;
    let caught: unknown;
    try {
      outcome = await this.attemptPath(target, wrapperPath, scanner);
    } catch (error) {
      caught = error;
    }
    if (this.disposed) return;
    const state = this.pathContexts.get(pKey);
    const superseded = !state || state.generation !== generation;

    if (caught !== undefined) {
      if (superseded) {
        // 旧任务失败不得给新绑定写错误或触发退避。
        if (state) {
          state.pending = true;
          state.pendingForce = true;
        }
        return;
      }
      if (isFileChangedFailure(caught)) {
        // B 原生 [FILE_CHANGED]/JS FileChangedError：不记失败退避，自动追稳定新文件；
        // 连续变化按 streak 退让，避免忙循环。
        state.fileChangeStreak += 1;
        state.pending = true;
        state.pendingForce = true;
        const wait = this.fileChangeDelay(state.fileChangeStreak);
        if (wait > 0) await delay(wait);
        return;
      }
      const currentStamp = readStampSync(wrapperPath);
      if (!sameIdentityStamp(state.lastStamp, currentStamp)) {
        const streak = state.fileChangeStreak + 1;
        this.preparePath(target, wrapperPath, scanner, state.prefetch);
        state.fileChangeStreak = streak;
        state.pending = true;
        state.pendingForce = true;
        const wait = this.fileChangeDelay(streak);
        if (wait > 0) await delay(wait);
        return;
      }
      state.fileChangeStreak = 0;
      this.recordFailure(target, wrapperPath, caught);
      return;
    }
    if (!outcome) return;

    // 最后一个异步边界（缓存写锁释放）之后再核对文件身份与任务代次，随后才发布绑定。
    if (!state || superseded) {
      if (state) {
        state.pending = true;
        state.pendingForce = true;
      }
      this.log('debug', 'sign-policy-outcome-stale', {
        target,
        wrapperPath,
        wrapperSha256: outcome.wrapperSha256,
        superseded: true,
        identityMatches: false,
      });
      return;
    }
    const currentStamp = readStampSync(wrapperPath);
    const identityMatches = sameStamp(currentStamp, outcome.stamp);
    if (!identityMatches) {
      state.fileChangeStreak += 1;
      state.pending = true;
      state.pendingForce = true;
      const wait = this.fileChangeDelay(state.fileChangeStreak);
      if (wait > 0) await delay(wait);
      this.log('debug', 'sign-policy-outcome-stale', {
        target,
        wrapperPath,
        wrapperSha256: outcome.wrapperSha256,
        superseded: false,
        identityMatches: false,
      });
      return;
    }
    state.fileChangeStreak = 0;
    this.clearFailure(pKey, true);
    this.applyOutcome(outcome);
  }

  private applyOutcome(outcome: SuccessfulScan): void {
    const { target, wrapperPath, wrapperSha256, stamp, result } = outcome;
    const state = this.pathContexts.get(pathKey(target, wrapperPath));
    if (state) {
      state.lastStamp = stamp;
      state.lastDigest = wrapperSha256;
      state.fileChangeStreak = 0;
    }
    this.installedSnapshots.add(snapshotKey(target, wrapperSha256));
    const meta = resultMetadata(result);
    this.memoryVerified.set(pathKey(target, wrapperPath), {
      target,
      wrapperSha256,
      stamp,
      ...(meta.scannerVersion !== undefined ? { scannerVersion: meta.scannerVersion } : {}),
      ...(meta.elapsedMs !== undefined ? { elapsedMs: meta.elapsedMs } : {}),
      mode2Count: meta.mode2Count,
      mode3Count: meta.mode3Count,
    });
    let updated = 0;
    for (const binding of this.bindings.values()) {
      if (binding.target !== target || binding.wrapperPath !== wrapperPath || !binding.scanner) {
        continue;
      }
      binding.wrapperSha256 = wrapperSha256;
      binding.state = 'scan';
      binding.unsupported = false;
      binding.lastError = undefined;
      binding.retryAt = undefined;
      binding.scannerVersion = meta.scannerVersion;
      binding.elapsedMs = meta.elapsedMs;
      binding.mode2Count = meta.mode2Count;
      binding.mode3Count = meta.mode3Count;
      binding.updatedAt = this.now();
      this.emitBinding(binding);
      updated += 1;
    }
    this.log(
      'info',
      outcome.fromCache ? 'sign-policy-cache-restored' : 'sign-policy-scan-applied',
      {
        target,
        wrapperPath,
        wrapperSha256,
        fromCache: outcome.fromCache,
        scannerVersion: meta.scannerVersion,
        elapsedMs: meta.elapsedMs,
        mode2Count: meta.mode2Count,
        mode3Count: meta.mode3Count,
        bindings: updated,
      },
    );
  }

  private async attemptPath(
    target: string,
    wrapperPath: string,
    scanner: ScanSignListFn,
  ): Promise<SuccessfulScan | null> {
    const hashed = await hashSignWrapper(wrapperPath, this.readChunkBytes);
    const { sha256, stamp } = hashed;
    this.observeDigest(target, wrapperPath, sha256, stamp);

    const early = await this.tryRestoreCache(target, sha256, wrapperPath, stamp);
    if (early) return early;

    const lockIdentity = cacheEntryKey(target, sha256, this.options.expectedScannerVersion);
    const lockPath = join(this.options.cacheDir, '.locks', `${safeFileToken(lockIdentity)}.lock`);
    const lock = await this.acquireLock(lockPath, this.lockWaitMs, async () =>
      this.tryRestoreCache(target, sha256, wrapperPath, stamp),
    );
    if (lock.kind === 'cached') return lock.value;
    if (lock.kind === 'timeout') {
      throw new Error('等待其他进程完成签名命令表扫描超时');
    }
    if (lock.kind === 'unavailable') {
      // 只读目录 / 无权限时无法落盘缓存，但本进程仍应完成内存扫描并生效。
      this.log('debug', 'sign-policy-lock-unavailable', {
        target,
        wrapperPath,
        error: lock.reason,
      });
      const cached = await this.tryRestoreCache(target, sha256, wrapperPath, stamp);
      if (cached) return cached;
      return this.performScan(target, wrapperPath, sha256, stamp, scanner);
    }
    try {
      const afterLock = await this.tryRestoreCache(target, sha256, wrapperPath, stamp);
      if (afterLock) return afterLock;
      return await this.performScan(target, wrapperPath, sha256, stamp, scanner);
    } finally {
      await lock.handle.release();
    }
  }

  private async performScan(
    target: string,
    wrapperPath: string,
    sha256: string,
    stamp: SignRuntimeFileStamp,
    scanner: ScanSignListFn,
  ): Promise<SuccessfulScan | null> {
    await this.assertStampUnchanged(wrapperPath, stamp);
    const result = await this.runScanner(scanner, wrapperPath, target);
    if (this.disposed) return null;

    // 校验与发布分清顺序：先核对预期扫描器版本（新鲜结果也不能绕过），
    // 再校验文件身份，然后才把结果安装进协议注册表并写缓存。
    const version = resultScannerVersion(result);
    const expected = this.options.expectedScannerVersion;
    if (!version) {
      throw new Error('扫描结果缺少有效的 scannerVersion');
    }
    if (expected !== undefined && version !== expected) {
      throw new Error(`扫描器版本不一致：期望 ${expected}，实际 ${version}`);
    }
    await this.assertStampUnchanged(wrapperPath, stamp);
    this.options.validateAndInstall(result, { target, wrapperSha256: sha256 });
    await this.assertStampUnchanged(wrapperPath, stamp);

    const meta = resultMetadata(result);
    const provenance: SignRuntimeCacheProvenance = {
      wrapperPath,
      target,
      wrapperSha256: sha256,
      scannerVersion: version,
      elapsedMs: meta.elapsedMs ?? 0,
      scannedAt: this.now(),
      stamp,
    };
    try {
      await this.persistCache(target, sha256, result, provenance);
    } catch (error) {
      this.log('warn', 'sign-policy-cache-write-failed', {
        target,
        wrapperPath,
        wrapperSha256: sha256,
        error: errorMessage(error),
      });
    }
    // 缓存写锁释放/落盘之后再次核对；交付给绑定前 runPath 还会做最后的同步身份与代次检查。
    await this.assertStampUnchanged(wrapperPath, stamp);
    this.installedSnapshots.add(snapshotKey(target, sha256));
    return {
      target,
      wrapperPath,
      wrapperSha256: sha256,
      stamp,
      result,
      fromCache: false,
    };
  }

  private async runScanner(
    scanner: ScanSignListFn,
    wrapperPath: string,
    target: string,
  ): Promise<unknown> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        Promise.resolve().then(() => scanner(wrapperPath, target)),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error(`签名命令表扫描超时（${this.scanTimeoutMs}ms）`));
          }, this.scanTimeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async assertStampUnchanged(
    wrapperPath: string,
    expected: SignRuntimeFileStamp,
  ): Promise<void> {
    const current = await readStamp(wrapperPath);
    if (!sameStamp(current, expected)) throw new FileChangedError();
  }

  private async tryRestoreCache(
    target: string,
    sha256: string,
    wrapperPath: string,
    stamp: SignRuntimeFileStamp,
  ): Promise<SuccessfulScan | null> {
    const cache = await this.readCache();
    const entry = this.findCacheEntry(cache, target, sha256);
    if (!entry) return null;
    await this.assertStampUnchanged(wrapperPath, stamp);
    try {
      this.options.validateAndInstall(entry.result, { target, wrapperSha256: sha256 });
    } catch (error) {
      this.log('warn', 'sign-policy-cache-entry-rejected', {
        target,
        wrapperPath,
        wrapperSha256: sha256,
        error: errorMessage(error),
      });
      return null;
    }
    await this.assertStampUnchanged(wrapperPath, stamp);
    this.installedSnapshots.add(snapshotKey(target, sha256));
    return {
      target,
      wrapperPath,
      wrapperSha256: sha256,
      stamp,
      result: entry.result,
      fromCache: true,
    };
  }

  private findCacheEntry(
    cache: SignRuntimeCacheFile,
    target: string,
    sha256: string,
  ): SignRuntimeCacheEntry | null {
    const expected = this.options.expectedScannerVersion;
    const primary = cache.entries[cacheEntryKey(target, sha256, expected)];
    if (primary) {
      return isCacheEntryShape(primary, target, sha256, expected) ? primary : null;
    }
    // 旧版 D 缓存只有 target:sha 键；显式兼容读取，但仍按预期版本同时校验
    // provenance、结果版本、target 与摘要，不匹配时按未命中重新扫描。
    const legacy = cache.entries[legacyCacheEntryKey(target, sha256)];
    if (legacy && isCacheEntryShape(legacy, target, sha256, expected)) return legacy;
    return null;
  }

  private async readCache(): Promise<SignRuntimeCacheFile> {
    try {
      const text = await readFile(this.cacheFile, 'utf8');
      const parsed: unknown = JSON.parse(text);
      if (
        !parsed ||
        typeof parsed !== 'object' ||
        Array.isArray(parsed) ||
        (parsed as Record<string, unknown>).schemaVersion !== 1 ||
        !(parsed as Record<string, unknown>).entries ||
        typeof (parsed as Record<string, unknown>).entries !== 'object' ||
        Array.isArray((parsed as Record<string, unknown>).entries)
      ) {
        this.noteCorruptCache();
        return emptyCache();
      }
      const rawEntries = (parsed as { entries: Record<string, unknown> }).entries;
      const entries: Record<string, SignRuntimeCacheEntry> = {};
      for (const [key, value] of Object.entries(rawEntries)) {
        if (value && typeof value === 'object' && !Array.isArray(value)) {
          entries[key] = value as SignRuntimeCacheEntry;
        }
      }
      return { schemaVersion: 1, entries };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') this.noteCorruptCache();
      return emptyCache();
    }
  }

  private noteCorruptCache(): void {
    if (this.corruptCacheLogged) return;
    this.corruptCacheLogged = true;
    this.log('warn', 'sign-policy-cache-corrupt', { cacheFile: this.cacheFile });
  }

  private async persistCache(
    target: string,
    sha256: string,
    result: unknown,
    provenance: SignRuntimeCacheProvenance,
  ): Promise<void> {
    const lock = await this.acquireLock(
      `${this.cacheFile}${CACHE_LOCK_SUFFIX}`,
      this.cacheLockWaitMs,
    );
    if (lock.kind !== 'acquired') {
      throw new Error('等待签名策略缓存写锁超时');
    }
    try {
      const cache = await this.readCache();
      const entry: SignRuntimeCacheEntry = {
        schemaVersion: 1,
        target,
        wrapperSha256: sha256,
        result,
        provenance,
      };
      const entryKey = cacheEntryKey(target, sha256, this.options.expectedScannerVersion);
      cache.entries[entryKey] = entry;
      const entries = Object.entries(cache.entries).sort(
        ([, a], [, b]) =>
          (typeof b.provenance?.scannedAt === 'number' ? b.provenance.scannedAt : 0) -
          (typeof a.provenance?.scannedAt === 'number' ? a.provenance.scannedAt : 0),
      );
      if (entries.length > MAX_CACHE_ENTRIES) {
        const next: Record<string, SignRuntimeCacheEntry> = {};
        for (const [key, item] of entries.slice(0, MAX_CACHE_ENTRIES)) {
          next[key] = item;
        }
        cache.entries = next;
      }
      await this.writeCacheAtomic(cache);
    } finally {
      await lock.handle.release();
    }
  }

  private async writeCacheAtomic(cache: SignRuntimeCacheFile): Promise<void> {
    const parent = dirname(this.cacheFile);
    await mkdir(parent, { recursive: true });
    const tmp = `${this.cacheFile}.${process.pid}.${randomUUID()}.tmp`;
    let handle: FileHandle | undefined;
    try {
      handle = await open(tmp, 'wx', 0o600);
      await handle.writeFile(JSON.stringify(cache, null, 2), 'utf8');
      await handle.sync();
      await handle.close();
      handle = undefined;
      await rename(tmp, this.cacheFile);
      try {
        const dir = await open(parent, 'r');
        try {
          await dir.sync();
        } finally {
          await dir.close();
        }
      } catch {
        /* 某些文件系统不支持目录 fsync。 */
      }
    } catch (error) {
      await handle?.close().catch(() => undefined);
      await unlink(tmp).catch(() => undefined);
      throw error;
    }
  }

  private async acquireLock<T = undefined>(
    lockPath: string,
    waitMs: number,
    whileWaiting?: () => Promise<T | null>,
  ): Promise<
    | { kind: 'acquired'; handle: LockHandle }
    | { kind: 'cached'; value: T }
    | { kind: 'timeout' }
    | { kind: 'unavailable'; reason: string }
  > {
    try {
      await mkdir(dirname(lockPath), { recursive: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS' || code === 'ENOENT') {
        return { kind: 'unavailable', reason: errorMessage(error) };
      }
      throw error;
    }
    const deadline = this.now() + waitMs;
    const token = `${process.pid}:${randomUUID()}`;
    for (;;) {
      if (this.disposed) return { kind: 'timeout' };
      try {
        const handle = await open(lockPath, 'wx', 0o600);
        try {
          await handle.writeFile(
            JSON.stringify({
              schemaVersion: BINDING_PAYLOAD_SCHEMA,
              pid: process.pid,
              startedAt: this.now(),
              token,
            }),
            'utf8',
          );
        } finally {
          await handle.close().catch(() => undefined);
        }
        return {
          kind: 'acquired',
          handle: {
            path: lockPath,
            token,
            release: async () => {
              try {
                const raw = await readFile(lockPath, 'utf8');
                const parsed = parseLockPayload(raw);
                if (parsed && parsed.token !== token) return;
              } catch {
                return;
              }
              await unlink(lockPath).catch(() => undefined);
            },
          },
        };
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') {
          return { kind: 'unavailable', reason: errorMessage(error) };
        }
        if (code !== 'EEXIST') throw error;
      }

      if (whileWaiting) {
        try {
          const cached = await whileWaiting();
          if (cached !== null && cached !== undefined) {
            return { kind: 'cached', value: cached };
          }
        } catch {
          /* 等待期间文件变化等错误交给后续重试。 */
        }
      }
      if (await this.tryRemoveStaleLock(lockPath)) continue;
      if (this.now() >= deadline) return { kind: 'timeout' };
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  private async tryRemoveStaleLock(lockPath: string): Promise<boolean> {
    let lockStat: Awaited<ReturnType<typeof stat>>;
    try {
      lockStat = await stat(lockPath);
    } catch {
      return false;
    }
    const age = Date.now() - lockStat.mtimeMs;
    let stale = false;
    try {
      const raw = await readFile(lockPath, 'utf8');
      const parsed = parseLockPayload(raw);
      if (!parsed) {
        stale = age > Math.min(this.lockStaleMs, 1_000);
      } else if (!isProcessAlive(parsed.pid)) {
        stale = true;
      } else if (Date.now() - parsed.startedAt > this.lockStaleMs || age > this.lockStaleMs) {
        stale = true;
      }
    } catch {
      return false;
    }
    if (!stale) return false;
    await unlink(lockPath).catch(() => undefined);
    return true;
  }
}
