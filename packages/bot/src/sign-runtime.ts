/**
 * WeqBot 宿主的动态签名策略运行时适配：把共享的 `SignPolicyRuntime` 接到
 * `@weqbot/protocol` 的进程级默认策略上。
 *
 * WeqBot 只使用 `openSession` 返回的 native sessionId（与 QQ PID 无关）；每个
 * 会话绑定通过 `session:<id>` 进入协议注册表。旧 native 没有 `scanSignList`
 * 时只同步绑定同端内置表，不触发任何扫描。
 */

import { homedir } from 'node:os';
import { join } from 'node:path';
import { SignPolicyRuntime, type Logger, type ScanSignListFn } from '@weqbot/common';
import {
  setDefaultSignPolicy,
  SignPolicyRegistry,
  signTargetForPlatform,
  type SignScanExpectations,
  type SignScanResult,
  type SignTarget,
} from '@weqbot/protocol';
import type { NativePort } from '@weqbot/wire';
import type { BotConfig } from './config';

export interface BotSignRuntime {
  readonly target: SignTarget;
  readonly cacheDir: string;
  prefetch(wrapperPath: string | null, native: NativePort): void;
  bindSession(sessionId: number, wrapperPath: string | null, native: NativePort): void;
  unbindSession(sessionId: number): void;
  refreshSession(sessionId: number, wrapperPath: string | null, native: NativePort): void;
  describe(): Promise<unknown>;
  whenIdle(): Promise<void>;
}

let sharedPolicy: SignPolicyRegistry | undefined;

function policyRegistry(): SignPolicyRegistry {
  if (!sharedPolicy) sharedPolicy = new SignPolicyRegistry();
  return sharedPolicy;
}

function enableDefaultPolicy(): SignPolicyRegistry {
  const policy = policyRegistry();
  setDefaultSignPolicy(policy);
  return policy;
}

export function resolveBotSignCacheDir(config: BotConfig): string {
  return (
    config.signPolicy?.cacheDir ??
    process.env.WEQBOT_CACHE_DIR ??
    join(homedir(), '.weqbot', 'cache')
  );
}

function botSignTarget(): SignTarget {
  return signTargetForPlatform(process.platform, process.arch);
}

function scannerFor(native: NativePort): ScanSignListFn | undefined {
  if (typeof native.scanSignList !== 'function') return undefined;
  return (wrapperPath, target) => native.scanSignList!(wrapperPath, target);
}

const runtimes = new Map<string, { handle: BotSignRuntime; runtime: SignPolicyRuntime }>();

/** 取得（或创建）某缓存目录对应的运行时；同进程多账号共享扫描锁与策略表。 */
export function getBotSignRuntime(config: BotConfig, logger: Logger): BotSignRuntime {
  const cacheDir = resolveBotSignCacheDir(config);
  const existing = runtimes.get(cacheDir);
  if (existing) return existing.handle;
  const target = botSignTarget();
  const policy = policyRegistry();
  const runtime = new SignPolicyRuntime({
    cacheDir,
    validateAndInstall: (result, expected) => {
      policy.installScanResult(result as SignScanResult, expected as SignScanExpectations);
    },
    onBindingChange: (key, binding) => {
      if (!key.startsWith('session:')) return;
      const raw = key.slice('session:'.length);
      if (!/^[1-9]\d*$/.test(raw)) return;
      const sessionId = Number(raw);
      if (!binding) {
        policy.unbindSession(sessionId);
        return;
      }
      enableDefaultPolicy();
      policy.bindSession(sessionId, {
        target: binding.target as SignTarget,
        ...(binding.wrapperSha256 ? { wrapperSha256: binding.wrapperSha256 } : {}),
      });
    },
    log: (level, event, fields) => {
      const message = `[sign-policy-runtime] ${event}`;
      if (level === 'warn') logger.warn(message, fields);
      else if (level === 'info') logger.info(message, fields);
      else logger.debug(message, fields);
    },
  });
  const handle: BotSignRuntime = {
    target,
    cacheDir,
    prefetch(wrapperPath, native) {
      if (!wrapperPath) return;
      runtime.prefetch(wrapperPath, target, scannerFor(native));
    },
    bindSession(sessionId, wrapperPath, native) {
      enableDefaultPolicy();
      const scanner = scannerFor(native);
      runtime.bind(`session:${sessionId}`, {
        target,
        wrapperPath,
        ...(scanner ? { scanner } : {}),
      });
    },
    unbindSession(sessionId) {
      runtime.unbind(`session:${sessionId}`);
    },
    refreshSession(sessionId, wrapperPath, native) {
      if (!wrapperPath) return;
      const scanner = scannerFor(native);
      if (!scanner) return;
      if (runtime.getBinding(`session:${sessionId}`)) {
        runtime.refreshPath(target, wrapperPath, scanner, { force: true }).catch(() => undefined);
      } else {
        runtime.prefetch(wrapperPath, target, scanner);
      }
    },
    describe() {
      return runtime.describe(target, null);
    },
    whenIdle() {
      return runtime.whenIdle();
    },
  };
  runtimes.set(cacheDir, { handle, runtime });
  return handle;
}

/** 测试用：释放所有 Bot 运行时并恢复协议层默认兼容查表。 */
export function resetBotSignRuntimeForTests(): void {
  for (const entry of runtimes.values()) entry.runtime.dispose();
  runtimes.clear();
  sharedPolicy = undefined;
  setDefaultSignPolicy(null);
}
