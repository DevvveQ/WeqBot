/**
 * native 加载器 —— **整个仓库唯一允许加载 `.node` 的地方**。
 *
 * `scripts/check-pure-ts.mjs` 会强制这一点：其它包出现 `createRequire` / `.node`
 * / `process.dlopen` 一律失败。这条规则是「打包进 WeQ 时是纯 TS」的机器保证，
 * 不靠人记。
 *
 * 加载的就是 `nt_helper` 的 full 产物（与 WeQ 同一份），WeqBot 不再出 slim 裁剪版。
 *
 * 查找顺序：
 *   1. 显式 `dir` 参数；
 *   2. `WEQBOT_NATIVE_DIR` 环境变量；
 *   3. `<repo>/native/<platform>/<arch>/`（`pnpm native:fetch` 的落点，与 WeQ 同布局）。
 *
 * 固定 Bot 宿主（`weq-bot[.exe]`）还会在 `require` 前校验 release manifest 原始
 * 字节签名、平台摘要与密封，并在 `require` 后完成进程内握手与 `getHostCapabilities`
 * 角色校验；普通 Node 与开发源码保持原有本地/租约授权语义。
 */

import { ECDH, generateKeyPairSync, sign } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { HostCapabilities, NativeBuildInfo, RawNativeBinding } from '@weqbot/wire';
import {
  NATIVE_INIT_STATUS,
  NINEBIRD_ROOT_PUBKEY_HEX,
  verifyAddonBeforeRequire,
} from './provenance';

declare const __WEQBOT_MANIFEST_ROOT_PUBKEY__: string | undefined;
declare const __WEQBOT_ALLOW_UNSEALED_HOST__: boolean | undefined;

/** 首选 `nt_helper.node`（`pnpm native:fetch` 的落点名）；`weqbot.node` 兼容旧布局。 */
const CANDIDATES = ['nt_helper.node', 'weqbot.node'] as const;
const here = dirname(fileURLToPath(import.meta.url));

export { NATIVE_INIT_STATUS };

export const BOT_HOST_CAPABILITIES = ['bot.protocol', 'bot.runtime', 'bot.signer'] as const;

export interface LoadNativeOptions {
  /** 直接指定目录（优先级最高）。 */
  dir?: string;
  platform?: NodeJS.Platform;
  arch?: NodeJS.Architecture;
  /**
   * 把 native 自己的日志写到这里（通常是 `logs/native.log`）。
   *
   * 不给时 native 不落盘 —— 它的签名 / 发包调试行（含 hex）由产物自己决定
   * 往哪写。独立进程一律给一个路径，终端才是干净的。
   */
  logPath?: string;
  /**
   * native 的 debug 级日志（含包体 dump）。默认 **关**：签名时那串 hex
   * 就是它打出来的。`--trace` 时才开，并且只进文件。
   */
  debugLog?: boolean;
  /** 测试夹具用的预期 manifest 根公钥；生产固定宿主只信任构建期常量。 */
  expectedPubkeyHex?: string;
  /** 测试夹具可显式要求发布证明；固定宿主上下文会自动强制。 */
  requireReleaseProof?: boolean;
}

export interface LoadedNative {
  binding: RawNativeBinding;
  /** 实际加载的文件路径（诊断用）。 */
  path: string;
  buildInfo?: NativeBuildInfo;
  profile: 'full' | 'bot' | 'unknown';
  sealActive?: boolean;
  hostCapabilities?: HostCapabilities;
}

/** 与 `pnpm native:fetch` 的落点、以及 WeQ 的 `native/<platform>/<arch>/` 同布局。 */
export function defaultNativeDir(platform = process.platform, arch = process.arch): string {
  return resolve(here, '..', '..', '..', 'native', platform, arch);
}

export function resolveNativeDir(options: LoadNativeOptions = {}): string {
  const explicit = options.dir ?? process.env.WEQBOT_NATIVE_DIR;
  if (explicit) return resolve(explicit);
  return defaultNativeDir(options.platform, options.arch);
}

export function resolveNativePath(options: LoadNativeOptions = {}): string {
  const dir = resolveNativeDir(options);
  for (const name of CANDIDATES) {
    const candidate = join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(
    `找不到原生组件：${dir} 下没有 ${CANDIDATES.join(' / ')}。` +
      `独立运行时用 \`WEQBOT_NATIVE_DIR\` 指向产物目录。`,
  );
}

/** 是否由 `weq-bot[.exe]` 固定入口启动；只影响校验严格度，不作为授权依据。 */
export function isFixedBotHostRuntime(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.WEQBOT_FIXED_HOST === '1';
}

function compiledManifestPubkey(): string | undefined {
  return typeof __WEQBOT_MANIFEST_ROOT_PUBKEY__ === 'string'
    ? __WEQBOT_MANIFEST_ROOT_PUBKEY__
    : undefined;
}

function allowUnsealedTestHost(): boolean {
  return typeof __WEQBOT_ALLOW_UNSEALED_HOST__ === 'boolean'
    ? __WEQBOT_ALLOW_UNSEALED_HOST__
    : false;
}

/**
 * 把 `.node` 自报的初始化状态翻译成加载错误。
 *
 * **天数不在这里算。** 有效期由 nt_helper 的 `common::BUILD_VALIDITY_SECS` 决定，
 * 二进制通过 `getInitStatus()` 给出结论；这里只负责把 -1 翻译成用户能看懂的话。
 * 旧产物没有该导出时跳过，交给具体 API 自己报错；固定宿主另行要求导出存在。
 */
export function assertNativeInitStatus(status: number | undefined): void {
  if (status === undefined || status === NATIVE_INIT_STATUS.success) return;
  if (status === NATIVE_INIT_STATUS.expired) {
    throw new Error('原生组件已过期，请更新 nt_helper 构建（pnpm native:fetch）');
  }
  if (status === NATIVE_INIT_STATUS.damaged) {
    throw new Error('原生组件安装损坏，请重新安装或更新（pnpm native:fetch）');
  }
  if (status === NATIVE_INIT_STATUS.tampered) {
    throw new Error('原生组件被篡改，请重新安装或更新（pnpm native:fetch）');
  }
  throw new Error(`原生组件初始化失败（getInitStatus()=${status}），请重新安装或更新`);
}

export function authenticateNativeHost(
  binding: Pick<RawNativeBinding, 'beginHostAuth' | 'authenticateHost'>,
  required: boolean,
): boolean {
  if (!binding.beginHostAuth && !binding.authenticateHost && !required) return false;
  if (!binding.beginHostAuth || !binding.authenticateHost)
    throw new Error('Native host handshake unavailable (HOST_PROOF_INVALID)');
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const { x, y } = publicKey.export({ format: 'jwk' });
  const point = Buffer.concat([
    Buffer.from([4]),
    Buffer.from(x!, 'base64url'),
    Buffer.from(y!, 'base64url'),
  ]);
  const key = ECDH.convertKey(point, 'prime256v1', undefined, undefined, 'compressed') as Buffer;
  const nonce = binding.beginHostAuth(key);
  if (nonce == null && !required) return false;
  if (!Buffer.isBuffer(nonce) || nonce.length !== 32)
    throw new Error('Native host authentication refused');
  const sig = sign('sha256', Buffer.concat([Buffer.from('NBP-HOST-SESSION-V1:'), nonce, key]), {
    key: privateKey,
    dsaEncoding: 'ieee-p1363',
  });
  if (!binding.authenticateHost(nonce, sig)) throw new Error('Native host authentication failed');
  return true;
}

/** 认证后重新读取最新的角色/能力，避免把握手前的状态当成授权。 */
export function assertBotHostCapabilities(binding: RawNativeBinding): HostCapabilities {
  if (typeof binding.getHostCapabilities !== 'function') {
    throw new Error(
      'Host capabilities unavailable: missing getHostCapabilities (HOST_CONTRACT_MISMATCH)',
    );
  }
  const caps = binding.getHostCapabilities();
  const error = (detail: string) =>
    new Error(`Unexpected bot host capabilities: ${detail} (HOST_CONTRACT_MISMATCH)`);
  if (caps.apiVersion !== 1) throw error(`apiVersion=${String(caps.apiVersion)}`);
  if (caps.role !== 'bot') throw error(`role=${String(caps.role)}`);
  if (caps.authenticated !== true) throw error('authenticated=false');
  if (caps.hostAuthorization !== 'verified')
    throw error(`hostAuthorization=${String(caps.hostAuthorization)}`);
  for (const capability of BOT_HOST_CAPABILITIES) {
    if (!Array.isArray(caps.capabilities) || !caps.capabilities.includes(capability))
      throw error(`missing ${capability}`);
  }
  return caps;
}

/**
 * 加载并做最小自检。
 *
 * 先看 native 自报的 `getInitStatus()`：过期 / 损坏 / 篡改在加载时给出明确错误，
 * 而不是等到第一次 native 调用才抛崩。固定宿主另外校验密封、来源证明、握手和角色；
 * 源码开发保留本地/租约授权语义。
 */
export function loadNative(options: LoadNativeOptions = {}): LoadedNative {
  const nativePath = resolveNativePath(options);
  const platformDir = dirname(nativePath);
  const nativeRoot = resolve(platformDir, '..', '..');
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const fixedHost = isFixedBotHostRuntime();
  const requireReleaseProof = fixedHost || options.requireReleaseProof === true;
  const expectedPubkeyHex =
    options.expectedPubkeyHex ?? compiledManifestPubkey() ?? NINEBIRD_ROOT_PUBKEY_HEX;

  const { sealActive } = verifyAddonBeforeRequire(nativePath, nativeRoot, {
    platform,
    arch,
    expectedPubkeyHex,
    requireReleaseProof,
    packaged: fixedHost,
  });
  if (fixedHost && !sealActive && !allowUnsealedTestHost()) {
    throw new Error('固定 Bot 宿主必须加载已密封的原生组件（HOST_PROOF_INVALID）');
  }

  const require = createRequire(import.meta.url);
  const binding = require(nativePath) as RawNativeBinding;

  if (fixedHost && typeof binding.getInitStatus !== 'function') {
    throw new Error('原生组件缺少 getInitStatus（HOST_CONTRACT_MISMATCH）');
  }
  const initStatus = binding.getInitStatus?.();
  assertNativeInitStatus(initStatus);

  if (typeof binding.sendPacket !== 'function' || typeof binding.sendOidbPacket !== 'function') {
    throw new Error(`原生组件缺少发包出口：${nativePath}`);
  }

  let hostCapabilities: HostCapabilities | undefined;
  if (fixedHost) {
    if (typeof binding.getHostCapabilities !== 'function') {
      throw new Error(
        'Host capabilities unavailable: missing getHostCapabilities (HOST_CONTRACT_MISMATCH)',
      );
    }
    authenticateNativeHost(binding, true);
    // 认证后重新读取，避免把握手前的角色/能力当成授权结果。
    hostCapabilities = assertBotHostCapabilities(binding);
  } else {
    // 开发/普通 Node：有握手就尝试；无角色证明时 native 返回 null，保持公开诊断可用。
    authenticateNativeHost(binding, false);
    if (typeof binding.getHostCapabilities === 'function') {
      hostCapabilities = binding.getHostCapabilities();
    }
  }

  // native 的调试输出（签名 / 发包的 hex）不走我们的 logger：它写自己的文件，
  // 不设路径时按产物默认行为走。两条都显式设置，终端才不会被刷屏。
  binding.setDebugLog?.(options.debugLog ?? false);
  if (options.logPath) binding.setLogPath?.(options.logPath);

  const buildInfo = typeof binding.getBuildInfo === 'function' ? binding.getBuildInfo() : undefined;

  return {
    binding,
    path: nativePath,
    ...(buildInfo ? { buildInfo } : {}),
    profile: buildInfo?.profile ?? 'unknown',
    sealActive,
    ...(hostCapabilities ? { hostCapabilities } : {}),
  };
}
