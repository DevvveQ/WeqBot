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
} from './sign-snapshot';
import type { ResolvedSign, SignTarget } from './sign-types';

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

function deriveLegacySignRule(command: string): SignRule {
  const win = getBuiltinSignSnapshot('win32-x64').resolve(command);
  const darwinX64 = getBuiltinSignSnapshot('darwin-x64').resolve(command);
  const darwinArm64 = getBuiltinSignSnapshot('darwin-arm64').resolve(command);
  const linuxX64 = getBuiltinSignSnapshot('linux-x64').resolve(command);
  const linuxArm64 = getBuiltinSignSnapshot('linux-arm64').resolve(command);
  const preciseGuide =
    `请改用 resolveSignForTarget(${JSON.stringify(command)}, target)、` +
    'getBuiltinSignSnapshot(target) 或 SignPolicyRegistry / transport 的精确 target API';
  if (
    darwinX64.needSign !== darwinArm64.needSign ||
    darwinX64.mode !== darwinArm64.mode ||
    linuxX64.needSign !== linuxArm64.needSign ||
    linuxX64.mode !== linuxArm64.mode
  ) {
    throw new Error(
      `SIGN_RULES 兼容视图无法表示命令 ${command} 的同端切片差异（darwin-x64/arm64 或 linux-x64/arm64 不一致）；${preciseGuide}`,
    );
  }
  const linux = linuxX64.needSign;
  const win32 = win.needSign;
  const darwin = darwinX64.needSign;
  const signedModes = new Set<2 | 3>();
  if (win32) signedModes.add(win.mode);
  if (darwin) signedModes.add(darwinX64.mode);
  if (signedModes.size > 1) {
    throw new Error(
      `SIGN_RULES 兼容视图无法表示命令 ${command} 的跨平台 mode 差异（win32=${win.mode} / darwin=${darwinX64.mode}）；${preciseGuide}`,
    );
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
  return Object.freeze(mode2 ? { sign, mode2: true } : { sign });
}

function createLegacySignRulesView(): Readonly<Record<SignedCommand, SignRule>> {
  const view = {} as Record<SignedCommand, SignRule>;
  for (const command of Object.keys(SIGN_REGISTRATIONS) as SignedCommand[]) {
    // 目录键在导入期即存在，读取值时才按需解析内置表；无法表达时只影响该旧值读取。
    Object.defineProperty(view, command, {
      enumerable: true,
      configurable: false,
      get: () => deriveLegacySignRule(command),
    });
  }
  return Object.freeze(view);
}

/**
 * 旧只读兼容视图：键集合与 `SIGN_REGISTRATIONS` 一致，值按需从五端内置完整表派生。
 *
 * - 导入本模块不解析内置表；`Object.hasOwn` / `in` / `Object.keys` 只依赖注册目录，
 *   单条旧值无法用旧 `SignRule` 无损表达时只在读取该值时抛错并引导用精确 API。
 * - 等价逐端声明可能被归并成简写（例如显式 `{linux:false,win32:true,darwin:true}`
 *   归一为 `'non-linux'`），不保证与 31ca14a 手写对象的字面形状逐字节相同。
 */
export const SIGN_RULES: Readonly<Record<SignedCommand, SignRule>> = createLegacySignRulesView();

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
