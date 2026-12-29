/**
 * 签名策略的公共类型。
 *
 * 这里只放不依赖 IO / native 的纯类型与目标转换；实际查表在 `sign-snapshot.ts`，
 * 注册目录在 `sign-registration.ts`，实测证据在 `sign-audit.ts`，三者互相独立。
 */

/** 签名器 VM mode。Linux 的 VM ABI 没有 mode 参数，固定按 3 处理。 */
export type SignMode = 2 | 3;

/** 解析后的结果，就是要传给 native 的两个值。 */
export interface ResolvedSign {
  needSign: boolean;
  /** 只有 `needSign=true` 时 mode 才有意义；不签名统一给 3。 */
  mode: SignMode;
}

/** 统一目标：与 A/B 五份表及 WeQ 目标命名一致。 */
export const SIGN_TARGETS = [
  'win32-x64',
  'darwin-x64',
  'darwin-arm64',
  'linux-x64',
  'linux-arm64',
] as const;

export type SignTarget = (typeof SIGN_TARGETS)[number];

export function isSignTarget(value: unknown): value is SignTarget {
  return typeof value === 'string' && (SIGN_TARGETS as readonly string[]).includes(value);
}

/** A 交付 / 内置快照的最小数据形状。 */
export interface SignTableSource {
  schemaVersion: 1;
  target: SignTarget;
  wrapperSha256: string;
  mode2: readonly string[];
  mode3: readonly string[];
  /** 其余可追溯元数据（qqVersion / source / assetSha256 等）原样保留。 */
  [key: string]: unknown;
}

/** 把 Node 平台 + 架构（或显式平台字符串）归一到五端 target；未知目标报错。 */
export function signTargetForPlatform(
  platform: NodeJS.Platform | string,
  arch: string = process.arch,
): SignTarget {
  if (platform === 'win32' || platform === 'windows') {
    if (arch === 'x64') return 'win32-x64';
    throw new Error(`不支持的签名目标：${platform}-${arch}（仅支持 win32-x64）`);
  }
  if (platform === 'darwin' || platform === 'macos') {
    if (arch === 'x64') return 'darwin-x64';
    if (arch === 'arm64') return 'darwin-arm64';
    throw new Error(`不支持的签名目标：${platform}-${arch}`);
  }
  if (platform === 'linux') {
    if (arch === 'x64') return 'linux-x64';
    if (arch === 'arm64') return 'linux-arm64';
    throw new Error(`不支持的签名目标：${platform}-${arch}`);
  }
  throw new Error(`不支持的签名平台：${platform}-${arch}`);
}

export function platformOfSignTarget(target: SignTarget): NodeJS.Platform {
  if (target.startsWith('win32-')) return 'win32';
  if (target.startsWith('darwin-')) return 'darwin';
  return 'linux';
}
