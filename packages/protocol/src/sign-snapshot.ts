/**
 * 完整签名快照、校验与按 wrapper / 会话隔离的策略注册表。
 *
 * 约束：
 *   - 每次查表只读一份通过校验的完整快照：命中 mode2 / mode3 则 needSign=true，
 *     未命中固定 `{ needSign: false, mode: 3 }`；动态表删掉的命令不会再从旧表补回。
 *   - 已激活的精确匹配扫描表优先，否则选同端内置完整回退表。
 *   - 查询纯内存；快照替换后下一次查询生效，已捕获的 view 始终使用同一份快照。
 *   - 不保存单一全局活动快照：扫描表按 `(target, wrapperSha256)` 存，
 *     会话绑定按 `sessionId` 存，互不污染。
 */

import { BUILTIN_SIGN_TABLE_SOURCES } from './sign-builtin-tables';
import {
  isSignTarget,
  platformOfSignTarget,
  signTargetForPlatform,
  type ResolvedSign,
  type SignScanResult,
  type SignTableSource,
  type SignTarget,
  SIGN_TARGETS,
} from './sign-types';

const SHA256_RE = /^[a-f0-9]{64}$/;

export interface SignSnapshot {
  readonly schemaVersion: 1;
  readonly target: SignTarget;
  readonly wrapperSha256: string;
  readonly mode2: readonly string[];
  readonly mode3: readonly string[];
  /** 额外元数据（qqVersion / source / scannerVersion 等），已复制冻结。 */
  readonly metadata: Readonly<Record<string, unknown>>;
  /** 纯内存查表结果。 */
  resolve(command: string): ResolvedSign;
}

export interface SignSnapshotExpectations {
  target?: SignTarget;
  wrapperSha256?: string;
}

/** 扫描结果 / 缓存恢复的预期身份（调用方必须传实际加载的目标与 wrapper 摘要）。 */
export interface SignScanExpectations {
  target: SignTarget;
  wrapperSha256: string;
}

export type SignPolicySource = 'scan' | 'builtin';

export interface SignPolicyBinding {
  target: SignTarget;
  /** 当前会话实际加载的 wrapper 摘要；提供且已激活匹配扫描表时优先。 */
  wrapperSha256?: string;
}

export interface SignPolicyView {
  readonly target: SignTarget;
  readonly wrapperSha256?: string;
  readonly source: SignPolicySource;
  readonly snapshot: SignSnapshot;
  resolve(command: string): ResolvedSign;
}

export interface SignResolver {
  resolve(command: string): ResolvedSign;
}

function fail(message: string): never {
  throw new Error(`签名快照无效：${message}`);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasControlChar(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0)!;
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return true;
    if (code === 0x2028 || code === 0x2029) return true;
  }
  return false;
}

function validateCommandArray(value: unknown, label: string, seen: Set<string>): string[] {
  if (!Array.isArray(value)) fail(`${label} 必须是字符串数组`);
  const result: string[] = [];
  let previous: Buffer | undefined;
  for (let index = 0; index < value.length; index++) {
    const item: unknown = value[index];
    if (typeof item !== 'string') fail(`${label}[${index}] 必须是字符串`);
    if (item.length === 0 || item.trim() !== item || hasControlChar(item)) {
      fail(`${label}[${index}] 含空串、首尾空白或控制字符`);
    }
    const bytes = Buffer.from(item, 'utf8');
    if (previous) {
      const order = previous.compare(bytes);
      if (order === 0) fail(`${label} 有重复命令 ${JSON.stringify(item)}`);
      if (order > 0) fail(`${label} 未按 UTF-8 字节升序：${JSON.stringify(item)}`);
    }
    if (seen.has(item)) fail(`mode2 与 mode3 冲突：${JSON.stringify(item)}`);
    seen.add(item);
    previous = bytes;
    result.push(item);
  }
  return result;
}

function isScannerVersion(value: unknown): boolean {
  return typeof value === 'string' && value.trim() !== '';
}

function validateScanMetadata(input: Record<string, unknown>): void {
  if (input.selfCheck !== true) fail('扫描结果 selfCheck 必须严格为 true');
  if (!isScannerVersion(input.scannerVersion)) {
    fail('扫描结果 scannerVersion 必须是非空字符串');
  }
  if (
    typeof input.elapsedMs !== 'number' ||
    !Number.isFinite(input.elapsedMs) ||
    input.elapsedMs < 0
  ) {
    fail('扫描结果 elapsedMs 必须是有限非负数');
  }
}

/**
 * 通用完整表解析（内置表、离线表、夹具）。
 *
 * 不要求扫描自检元数据；扫描结果 / 缓存恢复必须改用 `parseSignScanResult()`。
 */
export function parseSignSnapshot(
  input: unknown,
  expectations: SignSnapshotExpectations = {},
): SignSnapshot {
  if (!isPlainRecord(input)) fail('顶层必须是 JSON 对象');
  if (input.schemaVersion !== 1) fail('schemaVersion 必须为数字 1');
  if (!isSignTarget(input.target)) fail(`未知 target ${String(input.target)}`);
  const target = input.target;
  if (expectations.target !== undefined && target !== expectations.target) {
    fail(`target 不一致：期望 ${expectations.target}，实际 ${target}`);
  }
  if (typeof input.wrapperSha256 !== 'string' || !SHA256_RE.test(input.wrapperSha256)) {
    fail('wrapperSha256 必须是 64 位小写十六进制');
  }
  const wrapperSha256 = input.wrapperSha256;
  if (expectations.wrapperSha256 !== undefined && wrapperSha256 !== expectations.wrapperSha256) {
    fail(`wrapperSha256 不一致：期望 ${expectations.wrapperSha256}，实际 ${wrapperSha256}`);
  }
  const seen = new Set<string>();
  const mode2 = validateCommandArray(input.mode2, 'mode2', seen);
  const mode3 = validateCommandArray(input.mode3, 'mode3', seen);
  if (target.startsWith('linux-') && mode2.length > 0) {
    fail(`${target} 的 mode2 必须为空`);
  }
  if (mode2.length === 0 && mode3.length === 0) fail('mode2 与 mode3 合计不能为空');

  const metadata: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (
      key === 'schemaVersion' ||
      key === 'target' ||
      key === 'wrapperSha256' ||
      key === 'mode2' ||
      key === 'mode3'
    ) {
      continue;
    }
    metadata[key] = value;
  }
  Object.freeze(metadata);

  return compileSignSnapshot({
    schemaVersion: 1,
    target,
    wrapperSha256,
    mode2,
    mode3,
    metadata,
  });
}

/**
 * 扫描结果 / 缓存恢复专用解析：在通用校验之上强制校验
 * `selfCheck === true`、有效 `scannerVersion`、有限非负 `elapsedMs` 及预期身份。
 */
export function parseSignScanResult(
  input: unknown,
  expectations: SignSnapshotExpectations = {},
): SignSnapshot {
  if (!isPlainRecord(input)) fail('顶层必须是 JSON 对象');
  validateScanMetadata(input);
  return parseSignSnapshot(input, expectations);
}

interface CompiledPayload {
  schemaVersion: 1;
  target: SignTarget;
  wrapperSha256: string;
  mode2: readonly string[];
  mode3: readonly string[];
  metadata: Readonly<Record<string, unknown>>;
}

function compileSignSnapshot(payload: CompiledPayload): SignSnapshot {
  const mode2Set = new Set(payload.mode2);
  const mode3Set = new Set(payload.mode3);
  const mode2 = Object.freeze([...payload.mode2]);
  const mode3 = Object.freeze([...payload.mode3]);
  const snapshot: SignSnapshot = {
    schemaVersion: 1,
    target: payload.target,
    wrapperSha256: payload.wrapperSha256,
    mode2,
    mode3,
    metadata: payload.metadata,
    resolve(command: string): ResolvedSign {
      if (mode2Set.has(command)) return { needSign: true, mode: 2 };
      if (mode3Set.has(command)) return { needSign: true, mode: 3 };
      return { needSign: false, mode: 3 };
    },
  };
  return Object.freeze(snapshot);
}

const builtinSnapshots = new Map<SignTarget, SignSnapshot>();

export function getBuiltinSignSnapshot(target: SignTarget): SignSnapshot {
  const cached = builtinSnapshots.get(target);
  if (cached) return cached;
  if (!isSignTarget(target)) fail(`未知 target ${String(target)}`);
  const source = BUILTIN_SIGN_TABLE_SOURCES[target];
  const parsed = parseSignSnapshot(source, { target });
  builtinSnapshots.set(target, parsed);
  return parsed;
}

/** 校验所有内置表（构建/测试用；结果缓存）。 */
export function validateAllBuiltinSignSnapshots(): readonly SignSnapshot[] {
  return SIGN_TARGETS.map((target) => getBuiltinSignSnapshot(target));
}

export function resolveBuiltinSign(cmd: string, target: SignTarget): ResolvedSign {
  return getBuiltinSignSnapshot(target).resolve(cmd);
}

/** 为显式 target 创建只读内置 resolver（可传给 transport 或 registry.viewFor）。 */
export function createBuiltinSignResolver(target: SignTarget): SignResolver {
  const snapshot = getBuiltinSignSnapshot(target);
  return Object.freeze({ resolve: (command: string) => snapshot.resolve(command) });
}

/** 旧平台参数到 target 的确定性兼容映射（不依赖宿主架构，便于跨端复用）。 */
export function legacyTargetForPlatform(platform: NodeJS.Platform): SignTarget {
  if (platform === 'win32') return 'win32-x64';
  if (platform === 'darwin') return 'darwin-arm64';
  if (platform === 'linux') return 'linux-x64';
  throw new Error(`不支持的签名平台：${platform}`);
}

/** 兼容 `resolveSign(cmd, platform)`：本机平台时优先采用实际加载架构（含 Rosetta）。 */
export function legacyTargetForRuntime(platform: NodeJS.Platform): SignTarget {
  if (platform === process.platform) {
    try {
      return signTargetForPlatform(process.platform, process.arch);
    } catch {
      // 非五端环境回落到确定性映射，由调用方显式 target 覆盖。
    }
  }
  return legacyTargetForPlatform(platform);
}

function keyOf(target: SignTarget, wrapperSha256: string): string {
  return `${target}\u0000${wrapperSha256}`;
}

function createView(
  binding: SignPolicyBinding,
  source: SignPolicySource,
  snapshot: SignSnapshot,
): SignPolicyView {
  const view: SignPolicyView = Object.freeze({
    target: binding.target,
    ...(binding.wrapperSha256 !== undefined ? { wrapperSha256: binding.wrapperSha256 } : {}),
    source,
    snapshot,
    resolve: (command: string) => snapshot.resolve(command),
  });
  return view;
}

/**
 * 策略注册表：保存已激活扫描快照与会话绑定。
 *
 * 一个进程/宿主可以显式持有多个实例；`setDefaultSignPolicy()` 只是让 transport
 * 使用其中一个实例，不存在可被覆盖的单个全局快照。不同账号的会话绑定、不同
 * wrapper 的扫描表互相隔离。
 */
export class SignPolicyRegistry {
  readonly #scanned = new Map<string, SignSnapshot>();
  readonly #sessions = new Map<number, SignPolicyBinding>();

  /**
   * 安装扫描结果 / 缓存恢复快照：强制扫描元数据与（可选的）预期身份校验，
   * 校验失败抛错且不会覆盖已生效表。
   */
  installSnapshot(input: unknown, expectations: SignSnapshotExpectations = {}): SignSnapshot {
    const snapshot = parseSignScanResult(input, expectations);
    this.#scanned.set(keyOf(snapshot.target, snapshot.wrapperSha256), snapshot);
    return snapshot;
  }

  /** 推荐 D 使用：必须显式提供实际 target 与 wrapperSha256 预期，防止错配对象覆盖。 */
  installScanResult(input: unknown, expectations: SignScanExpectations): SignSnapshot {
    return this.installSnapshot(input, {
      target: expectations.target,
      wrapperSha256: expectations.wrapperSha256,
    });
  }

  /** 移除某个 wrapper 的扫描表；之后该 wrapper 的会话回落到同端内置全表。 */
  removeSnapshot(target: SignTarget, wrapperSha256: string): boolean {
    return this.#scanned.delete(keyOf(target, wrapperSha256));
  }

  clearSnapshots(): void {
    this.#scanned.clear();
  }

  hasSnapshot(target: SignTarget, wrapperSha256: string): boolean {
    return this.#scanned.has(keyOf(target, wrapperSha256));
  }

  getSnapshot(target: SignTarget, wrapperSha256: string): SignSnapshot | undefined {
    return this.#scanned.get(keyOf(target, wrapperSha256));
  }

  /** 绑定一个会话到目标与当前 wrapper；重复调用原子替换该会话的绑定。 */
  bindSession(sessionId: number, binding: SignPolicyBinding): void {
    if (!Number.isInteger(sessionId) || sessionId < 1) {
      throw new Error(`非法会话 ID ${sessionId}`);
    }
    if (!isSignTarget(binding.target)) {
      throw new Error(`未知签名 target ${String(binding.target)}`);
    }
    if (
      binding.wrapperSha256 !== undefined &&
      (typeof binding.wrapperSha256 !== 'string' || !SHA256_RE.test(binding.wrapperSha256))
    ) {
      throw new Error('wrapperSha256 必须是 64 位小写十六进制');
    }
    const copy: SignPolicyBinding = {
      target: binding.target,
      ...(binding.wrapperSha256 !== undefined ? { wrapperSha256: binding.wrapperSha256 } : {}),
    };
    this.#sessions.set(sessionId, Object.freeze(copy));
  }

  unbindSession(sessionId: number): boolean {
    return this.#sessions.delete(sessionId);
  }

  getSessionBinding(sessionId: number): SignPolicyBinding | undefined {
    return this.#sessions.get(sessionId);
  }

  /**
   * 为一个显式绑定捕获当前快照。返回的 view 后续不随注册表变化，适合一次请求内
   * 多次取判定时保持同一份表。
   */
  viewFor(binding: SignPolicyBinding): SignPolicyView {
    if (!isSignTarget(binding.target)) {
      throw new Error(`未知签名 target ${String(binding.target)}`);
    }
    const wrapper = binding.wrapperSha256;
    if (wrapper !== undefined) {
      const scanned = this.#scanned.get(keyOf(binding.target, wrapper));
      if (scanned) return createView(binding, 'scan', scanned);
    }
    return createView(binding, 'builtin', getBuiltinSignSnapshot(binding.target));
  }

  viewForSession(sessionId: number): SignPolicyView {
    const binding = this.#sessions.get(sessionId);
    if (!binding) throw new Error(`会话 ${sessionId} 尚未绑定签名策略`);
    return this.viewFor(binding);
  }

  resolve(binding: SignPolicyBinding, command: string): ResolvedSign {
    return this.viewFor(binding).resolve(command);
  }

  resolveForSession(sessionId: number, command: string): ResolvedSign {
    return this.viewForSession(sessionId).resolve(command);
  }
}

let defaultSignPolicy: SignPolicyRegistry | undefined;

/** 配置 transport 默认使用的策略注册表；传 `null` 恢复内置兼容查表。 */
export function setDefaultSignPolicy(policy: SignPolicyRegistry | null): void {
  defaultSignPolicy = policy ?? undefined;
}

export function getDefaultSignPolicy(): SignPolicyRegistry | undefined {
  return defaultSignPolicy;
}

/**
 * transport 解析一次发包签名参数。显式 resolver 优先，其次默认注册表（按会话），
 * 最后退回旧平台兼容内置表。全过程只读内存。
 */
export function resolveTransportSign(
  sessionId: number,
  command: string,
  platform: NodeJS.Platform = process.platform,
  resolver?: SignResolver,
): ResolvedSign {
  if (resolver) return resolver.resolve(command);
  if (defaultSignPolicy) return defaultSignPolicy.resolveForSession(sessionId, command);
  return getBuiltinSignSnapshot(legacyTargetForRuntime(platform)).resolve(command);
}

export function platformForTarget(target: SignTarget): NodeJS.Platform {
  return platformOfSignTarget(target);
}

export type { SignScanResult, SignTableSource };
