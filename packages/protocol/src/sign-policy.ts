/**
 * 签名策略兼容入口。
 *
 * 实际判定由 `sign-snapshot.ts` 的完整快照给出；这里只保留：
 *   - OIDB 命令规范化 `oidbCommand()`；
 *   - 公开兼容入口 `resolveSign(cmd, platform?, target?)`（读同端内置完整表）；
 *   - 注册目录 / 实测证据 / 快照 API 的 re-export。
 *
 * 旧的逐端 `SIGN_RULES` 判定表已拆分为独立概念，避免同一份平台策略出现两份静态真相：
 *   - 注册目录：`sign-registration.ts`
 *   - 实测证据：`sign-audit.ts`
 *   - 实际签名判定：`sign-snapshot.ts` + 生成的内置完整表
 */

import type { SIGN_REGISTRATIONS } from './sign-registration';
import {
  getBuiltinSignSnapshot,
  legacyTargetForRuntime,
  resolveBuiltinSign,
} from './sign-snapshot';
import type { ResolvedSign, SignTarget } from './sign-types';

export { SIGN_REGISTRATIONS } from './sign-registration';
export {
  isRegisteredSignCommand,
  SIGN_RULES,
  UNCONFIRMED_SIGN_COMMANDS,
} from './sign-registration';
export {
  createBuiltinSignResolver,
  parseSignSnapshot,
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
  SignTableSource,
  SignTarget,
} from './sign-types';

/** 表里出现过的 wire 命令。 */
export type SignedCommand = keyof typeof SIGN_REGISTRATIONS;

/** OIDB 命令号 + 子命令 → wire 命令字符串（和抓包/线上完全一致）。 */
export function oidbCommand(command: number, subCommand: number): string {
  return `OidbSvcTrpcTcp.0x${command.toString(16)}_${subCommand}`;
}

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
