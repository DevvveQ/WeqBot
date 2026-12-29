/**
 * 签名策略兼容入口与旧规则视图。
 *
 * 实际判定由 `sign-snapshot.ts` 的完整快照给出；这里保留：
 *   - OIDB 命令规范化 `oidbCommand()`；
 *   - 公开兼容入口 `resolveSign(cmd, platform?, target?)`（读同端内置完整表）；
 *   - `SIGN_RULES` / `SignRule` 只读兼容视图：从五端内置表派生，不另写一份策略；
 *   - 注册目录 / 实测证据 / 快照 API 的 re-export。
 */

import { SIGN_REGISTRATIONS } from './sign-registration';
import {
  getBuiltinSignSnapshot,
  legacyTargetForRuntime,
  resolveBuiltinSign,
  type SignSnapshot,
} from './sign-snapshot';
import { type ResolvedSign, type SignTarget, SIGN_TARGETS } from './sign-types';

/** 三端逐端声明（兼容旧类型）。 */
export interface PerPlatform {
  linux: boolean;
  win32: boolean;
  darwin: boolean;
}

/** 表的简写形式（兼容旧类型）。 */
export type SignRuleSwitch = 'all' | 'none' | 'non-linux' | 'not-darwin';

/** 旧 `SIGN_RULES` 值形状；由内置完整表派生只读视图。 */
export interface SignRule {
  sign: SignRuleSwitch | PerPlatform;
  mode2?: boolean;
}

export { SIGN_REGISTRATIONS } from './sign-registration';
export { isRegisteredSignCommand, UNCONFIRMED_SIGN_COMMANDS } from './sign-registration';
export {
  createBuiltinSignResolver,
  parseSignSnapshot,
  parseSignScanResult,
  getBuiltinSignSnapshot,
  SignPolicyRegistry,
  setDefaultSignPolicy,
  getDefaultSignPolicy,
  validateAllBuiltinSignSnapshots,
} from './sign-snapshot';
export type {
  SignPolicyBinding,
  SignPolicySource,
  SignPolicyView,
  SignResolver,
  SignScanExpectations,
  SignSnapshot,
  SignSnapshotExpectations,
} from './sign-snapshot';
export {
  isSignTarget,
  platformOfSignTarget,
  SIGN_TARGETS,
  signTargetForPlatform,
} from './sign-types';
export type {
  ResolvedSign,
  SignMode,
  SignScanResult,
  SignTableSource,
  SignTarget,
} from './sign-types';

/** 表里出现过的 wire 命令。 */
export type SignedCommand = keyof typeof SIGN_REGISTRATIONS;

/** OIDB 命令号 + 子命令 → wire 命令字符串（和抓包/线上完全一致）。 */
export function oidbCommand(command: number, subCommand: number): string {
  return `OidbSvcTrpcTcp.0x${command.toString(16)}_${subCommand}`;
}

function buildLegacySignRules(): Record<string, SignRule> {
  const snapshots = Object.fromEntries(
    SIGN_TARGETS.map((target) => [target, getBuiltinSignSnapshot(target)]),
  ) as Record<SignTarget, SignSnapshot>;
  const rules: Record<string, SignRule> = {};

  for (const command of Object.keys(SIGN_REGISTRATIONS)) {
    const win = snapshots['win32-x64'].resolve(command);
    const darwinX64 = snapshots['darwin-x64'].resolve(command);
    const darwinArm64 = snapshots['darwin-arm64'].resolve(command);
    const linuxX64 = snapshots['linux-x64'].resolve(command);
    const linuxArm64 = snapshots['linux-arm64'].resolve(command);
    if (
      darwinX64.needSign !== darwinArm64.needSign ||
      darwinX64.mode !== darwinArm64.mode ||
      linuxX64.needSign !== linuxArm64.needSign ||
      linuxX64.mode !== linuxArm64.mode
    ) {
      throw new Error(`SIGN_RULES 兼容视图无法表示同端切片差异：${command}`);
    }
    const linux = linuxX64.needSign;
    const win32 = win.needSign;
    const darwin = darwinX64.needSign;
    const signedModes = new Set<2 | 3>();
    if (win32) signedModes.add(win.mode);
    if (darwin) signedModes.add(darwinX64.mode);
    if (signedModes.size > 1) {
      throw new Error(`SIGN_RULES 兼容视图无法表示两端 mode 差异：${command}`);
    }
    const mode2 = signedModes.size === 1 && signedModes.has(2);

    let sign: SignRuleSwitch | PerPlatform;
    if (linux === win32 && win32 === darwin) {
      sign = win32 ? 'all' : 'none';
    } else if (!linux && win32 && darwin) {
      sign = 'non-linux';
    } else if (linux && win32 && !darwin) {
      sign = 'not-darwin';
    } else {
      sign = Object.freeze({ linux, win32, darwin });
    }
    rules[command] = Object.freeze(mode2 ? { sign, mode2: true } : { sign });
  }
  return rules;
}

/**
 * 旧只读兼容视图：键集合与 `SIGN_REGISTRATIONS` 一致，值由五端内置完整表派生。
 *
 * 语义与 `resolveSign` 一致；等价的逐端声明可能被归并成简写（例如显式
 * `{linux:false,win32:true,darwin:true}` 归一为 `'non-linux'`），因此不保证与
 * 31ca14a 手写对象的字面形状逐字节相同。
 */
export const SIGN_RULES: Readonly<Record<SignedCommand, SignRule>> = Object.freeze(
  buildLegacySignRules(),
) as Readonly<Record<SignedCommand, SignRule>>;

/**
 * 兼容入口：按平台（可选显式 target）查询内置完整表。
 *
 * - 第二参保持旧的 `NodeJS.Platform` 语义；本机平台优先按实际加载架构（含 Rosetta）
 *   选择切片。
 * - 需要精确目标或动态快照时，使用 `resolveSignForTarget()` /
 *   `SignPolicyRegistry` / transport 的 resolver。
 */
export function resolveSign(
  cmd: string,
  platform: NodeJS.Platform = process.platform,
  target?: SignTarget,
): ResolvedSign {
  if (target !== undefined) return resolveBuiltinSign(cmd, target);
  return getBuiltinSignSnapshot(legacyTargetForRuntime(platform)).resolve(cmd);
}

/** 显式 target 的内置表查询。 */
export function resolveSignForTarget(cmd: string, target: SignTarget): ResolvedSign {
  return resolveBuiltinSign(cmd, target);
}
