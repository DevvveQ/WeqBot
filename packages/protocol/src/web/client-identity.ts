/**
 * 单源客户端身份画像（`ClientIdentityProfile`）。
 *
 * 所有面向 `*.qq.com` 的 HTTP / WebSocket 请求共用本模块按「画像档位 + 请求语义」
 * 生成成组请求头，从构造层杜绝单条请求自相矛盾（如 macOS UA 配 Windows
 * `Sec-Ch-Ua-Platform`、残缺 `Chrome/130`、过时 `MSIE 10.0` 或在不该发
 * Client Hints 的 `navigate` / `websocket` 请求上带 `Sec-Ch-Ua*`）。
 *
 * 实测模板依据（2026-12-29 双端原版 QQNT NetLog）：
 *   - macOS arm64 QQNT `7.0.6-55723`：
 *     `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) QQEX/7.0.6-55723 Chrome/144.0.7559.60  Safari/537.36 OS/darwin,arm64 QQAppId/537410832 QQEXBrowser/1.0.0.0 QQWebContentView/1.0.0.0`
 *   - Windows x64 QQNT `9.9.37-54395`：
 *     `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) QQEX/9.9.37-54395 Chrome/144.0.7559.60  Safari/537.36 OS/win32,x64 QQAppId/537403723 QQEXBrowser/1.0.0.0 QQWebContentView/1.0.0.0`
 *   - Linux 尚未补采 `QQEX` 实包：请求 `qqEmbeddedBrowser` 时自动回落至 `desktopBrowser`，
 *     严禁混用 macOS / Windows 字符串。
 */

import { createHash } from 'node:crypto';

export type IdentityTier = 'qqEmbeddedBrowser' | 'desktopBrowser';

export type RequestSemantics = 'navigate' | 'cors' | 'websocket';

export type SecFetchSite = 'same-origin' | 'same-site' | 'cross-site' | 'none';

export interface QqRuntimeIdentity {
  /** QQ 版本号，例如 `'7.0.6'` 或已含构建号的 `'7.0.6-55723'`。 */
  version?: string;
  /** 构建号（当 `version` 未含 `-` 时拼接为 `${version}-${build}`）。 */
  build?: string;
  /** 运行中 QQ 的 `QQAppId`，例如 macOS `537410832`、Windows `537403723`。 */
  appId?: string | number;
  /** 内嵌 Chromium 版本号，默认 `'144.0.7559.60'`。 */
  chromeVersion?: string;
}

export interface ClientIdentityOptions {
  /** 期望画像档位，默认 `'desktopBrowser'`。 */
  tier?: IdentityTier;
  /** 宿主操作系统平台，默认 `process.platform`。 */
  platform?: NodeJS.Platform;
  /** 宿主 CPU 架构，默认 `process.arch`。 */
  arch?: string;
  /** 运行中 QQ 元信息（`qqEmbeddedBrowser` 需同时具备有效 `version` 与 `appId`）。 */
  qq?: QqRuntimeIdentity;
  /** Chromium 完整四段版本号，默认 `'144.0.7559.60'`（次于 `qq.chromeVersion`）。 */
  chromeVersion?: string;
  /** `Accept-Language` 头，默认 `'zh-CN,zh;q=0.9'`。 */
  acceptLanguage?: string;
}

export interface RequestHeaderExtras {
  origin?: string;
  referer?: string;
  fetchSite?: SecFetchSite;
  accept?: string;
}

export interface ClientIdentityProfile {
  /** 实际生效档位（平台缺样本或运行中 QQ 元信息不全时回落为 `'desktopBrowser'`）。 */
  readonly tier: IdentityTier;
  /** 调用方请求的原始档位。 */
  readonly requestedTier: IdentityTier;
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly chromeVersion: string;
  readonly chromeMajor: string;
  readonly userAgent: string;
  readonly secChUa: string;
  readonly secChUaMobile: '?0';
  readonly secChUaPlatform: string;
  readonly acceptLanguage: string;
  /** 按请求语义生成一致且无矛盾的请求头集合。 */
  headers(semantics: RequestSemantics, extra?: RequestHeaderExtras): Record<string, string>;
}

/** 与 2026-12-29 双端原版 QQNT NetLog 对齐的默认 Chromium 版本。 */
export const DEFAULT_CHROME_VERSION = '144.0.7559.60';
export const DEFAULT_ACCEPT_LANGUAGE = 'zh-CN,zh;q=0.9';
export const DEFAULT_ACCEPT_ENCODING = 'gzip, deflate, br, zstd';
const DEFAULT_NAVIGATE_ACCEPT =
  'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8';

const HEADER_UNSAFE_RE = /[\r\n\0]/;
const TOKEN_UNSAFE_RE = /[\s\r\n\0]/;
const CHROME_VERSION_RE = /^(\d+)\.\d+\.\d+\.\d+$/;
const NUMERIC_APP_ID_RE = /^\d+$/;

function normalizeChromeVersion(raw: string | undefined): { full: string; major: string } {
  const trimmed = raw?.trim();
  if (!trimmed) return { full: DEFAULT_CHROME_VERSION, major: '144' };
  const match = CHROME_VERSION_RE.exec(trimmed);
  if (!match) {
    throw new RangeError(`chromeVersion 必须是完整的四段版本号（如 ${DEFAULT_CHROME_VERSION}）`);
  }
  return { full: trimmed, major: match[1]! };
}

function normalizeArch(raw: string | undefined): string {
  const trimmed = raw?.trim();
  if (!trimmed || TOKEN_UNSAFE_RE.test(trimmed)) return process.arch;
  return trimmed;
}

function normalizeAcceptLanguage(raw: string | undefined): string {
  const trimmed = raw?.trim();
  if (!trimmed || HEADER_UNSAFE_RE.test(trimmed)) return DEFAULT_ACCEPT_LANGUAGE;
  return trimmed;
}

function resolveQqEmbeddedTokens(
  platform: NodeJS.Platform,
  qq: QqRuntimeIdentity | undefined,
): { qqVersionTag: string; appId: string } | null {
  // 仅 macOS / Windows 已采集原版 QQEX 实包模板；Linux 等平台必须回落 desktopBrowser。
  if (platform !== 'darwin' && platform !== 'win32') return null;
  if (!qq) return null;

  const version = qq.version?.trim() ?? '';
  if (!version || TOKEN_UNSAFE_RE.test(version)) return null;

  const build = qq.build?.trim() ?? '';
  if (build && TOKEN_UNSAFE_RE.test(build)) return null;

  const appId = qq.appId === undefined || qq.appId === null ? '' : String(qq.appId).trim();
  if (!NUMERIC_APP_ID_RE.test(appId)) return null;

  const qqVersionTag = build && !version.includes('-') ? `${version}-${build}` : version;
  return { qqVersionTag, appId };
}

function platformToken(platform: NodeJS.Platform, arch: string): string {
  if (platform === 'darwin') return 'Macintosh; Intel Mac OS X 10_15_7';
  if (platform === 'win32') return 'Windows NT 10.0; Win64; x64';
  const linuxCpu = arch === 'arm64' ? 'aarch64' : 'x86_64';
  return `X11; Linux ${linuxCpu}`;
}

function secChUaPlatformFor(platform: NodeJS.Platform): string {
  if (platform === 'darwin') return '"macOS"';
  if (platform === 'win32') return '"Windows"';
  return '"Linux"';
}

function buildUserAgent(
  platform: NodeJS.Platform,
  arch: string,
  chromeVersion: string,
  qqTokens: { qqVersionTag: string; appId: string } | null,
): string {
  const osToken = platformToken(platform, arch);
  if (qqTokens) {
    // 严格保持双端 NetLog 实测格式：`Chrome/<ver>  Safari/537.36`（双空格）及两段 `OS/<os>,<arch>`。
    return (
      `Mozilla/5.0 (${osToken}) AppleWebKit/537.36 (KHTML, like Gecko) ` +
      `QQEX/${qqTokens.qqVersionTag} Chrome/${chromeVersion}  Safari/537.36 ` +
      `OS/${platform},${arch} QQAppId/${qqTokens.appId} QQEXBrowser/1.0.0.0 QQWebContentView/1.0.0.0`
    );
  }
  return `Mozilla/5.0 (${osToken}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeVersion} Safari/537.36`;
}

/** 构造一份不可变的单源客户端身份画像。 */
export function createClientIdentityProfile(
  options: ClientIdentityOptions = {},
): ClientIdentityProfile {
  const requestedTier: IdentityTier = options.tier ?? 'desktopBrowser';
  const platform: NodeJS.Platform = options.platform ?? process.platform;
  const arch = normalizeArch(options.arch);
  const { full: chromeVersion, major: chromeMajor } = normalizeChromeVersion(
    options.qq?.chromeVersion ?? options.chromeVersion,
  );
  const acceptLanguage = normalizeAcceptLanguage(options.acceptLanguage);

  const qqTokens =
    requestedTier === 'qqEmbeddedBrowser' ? resolveQqEmbeddedTokens(platform, options.qq) : null;
  const tier: IdentityTier = qqTokens ? 'qqEmbeddedBrowser' : 'desktopBrowser';
  const userAgent = buildUserAgent(platform, arch, chromeVersion, qqTokens);
  const secChUa = `"Not(A:Brand";v="8", "Chromium";v="${chromeMajor}"`;
  const secChUaMobile = '?0' as const;
  const secChUaPlatform = secChUaPlatformFor(platform);

  const profile: ClientIdentityProfile = {
    tier,
    requestedTier,
    platform,
    arch,
    chromeVersion,
    chromeMajor,
    userAgent,
    secChUa,
    secChUaMobile,
    secChUaPlatform,
    acceptLanguage,
    headers(semantics: RequestSemantics, extra?: RequestHeaderExtras): Record<string, string> {
      const origin = extra?.origin?.trim();
      const referer = extra?.referer?.trim();
      const accept = extra?.accept?.trim();

      if (semantics === 'navigate') {
        // 顶层页面导航：不发送 Sec-Ch-Ua*（双端 NetLog 实测确认）。
        return {
          'User-Agent': userAgent,
          Accept: accept || DEFAULT_NAVIGATE_ACCEPT,
          'Accept-Encoding': DEFAULT_ACCEPT_ENCODING,
          'Accept-Language': acceptLanguage,
          'Sec-Fetch-Dest': 'document',
          'Sec-Fetch-Mode': 'navigate',
          'Sec-Fetch-Site': extra?.fetchSite ?? 'none',
          'Sec-Fetch-User': '?1',
          'Upgrade-Insecure-Requests': '1',
          ...(referer ? { Referer: referer } : {}),
        };
      }

      if (semantics === 'websocket') {
        // WebSocket Upgrade 握手：不发送 Sec-Ch-Ua*，也不手写 Sec-WebSocket-Extensions
        // （由 ws 开启 perMessageDeflate: true 自动协商，避免重复头）。
        return {
          'User-Agent': userAgent,
          ...(origin ? { Origin: origin } : {}),
          'Accept-Encoding': DEFAULT_ACCEPT_ENCODING,
          'Accept-Language': acceptLanguage,
        };
      }

      // cors：XHR / fetch 请求，携带完整同源 Client Hints + Sec-Fetch-*。
      return {
        'User-Agent': userAgent,
        'Sec-Ch-Ua': secChUa,
        'Sec-Ch-Ua-Mobile': secChUaMobile,
        'Sec-Ch-Ua-Platform': secChUaPlatform,
        'Sec-Fetch-Dest': 'empty',
        'Sec-Fetch-Mode': 'cors',
        'Sec-Fetch-Site': extra?.fetchSite ?? 'same-origin',
        'Accept-Encoding': DEFAULT_ACCEPT_ENCODING,
        'Accept-Language': acceptLanguage,
        ...(accept ? { Accept: accept } : {}),
        ...(origin ? { Origin: origin } : {}),
        ...(referer ? { Referer: referer } : {}),
      };
    },
  };

  return Object.freeze(profile);
}

let customDefaultIdentity: ClientIdentityProfile | null = null;
let fallbackHostIdentity: ClientIdentityProfile | null = null;

/**
 * 获取当前进程默认的客户端身份画像。
 *
 * 宿主（如 WeQ 拿到运行中 QQ 元信息后）可通过 {@link setDefaultClientIdentity} 注入；
 * 未注入时按当前宿主平台与架构自动生成 `desktopBrowser` 画像。
 */
export function getDefaultClientIdentity(): ClientIdentityProfile {
  if (customDefaultIdentity) return customDefaultIdentity;
  if (!fallbackHostIdentity) {
    fallbackHostIdentity = createClientIdentityProfile({ tier: 'desktopBrowser' });
  }
  return fallbackHostIdentity;
}

/** 设置或清除（传 `null`）当前进程默认的客户端身份画像。 */
export function setDefaultClientIdentity(profile: ClientIdentityProfile | null): void {
  customDefaultIdentity = profile;
}

// ───────────────────── 单源手 Q Android 兼容画像 ─────────────────────

/** 常见真实 Android 13/14 机型预设（避免全员写死同一台 2109119BC）。 */
export interface AndroidDevicePreset {
  readonly model: string;
  readonly manufacturer: string;
  readonly androidVersion: string;
  readonly apiLevel: number;
  readonly buildId: string;
  readonly screenWidth: number;
  readonly screenHeight: number;
}

export interface AndroidIdentityOptions {
  /**
   * 确定性派生种子（推荐传账号 UIN，如 `'10001'`）。
   * 按 SHA-256 映射到 {@link ANDROID_DEVICE_POOL}，保证同账号稳定不漂移、不同用户不撞机。
   */
  seed?: string;
  /** 显式覆盖机型代码（主要用于单测或自定义环境）。 */
  model?: string;
  /** 显式覆盖厂商名，同步写入 `deviceInfo` 的 `f=` 与 `sManu`。 */
  manufacturer?: string;
  /** 显式覆盖 Android 主版本号（例如 `'13'` / `'14'`）。 */
  androidVersion?: string;
  /** 显式覆盖 Android API Level（例如 `33` / `34`）。 */
  apiLevel?: number;
  /** 显式覆盖系统 Build ID（例如 `'UKQ1.230804.001'`）。 */
  buildId?: string;
  /** 显式覆盖屏幕宽度像素（写入 `Pixel/` 与 `deviceInfo` 的 `p=`）。 */
  screenWidth?: number;
  /** 显式覆盖屏幕高度像素（写入 `deviceInfo` 的 `p=`）。 */
  screenHeight?: number;
  /** 显式覆盖手 Q 三段版本号，默认 `'9.3.75'`。 */
  qqVersion?: string;
  /** 显式覆盖手 Q 四段完整版本号，默认 `'9.3.75.42350'`。 */
  qqFullVersion?: string;
  /** 显式覆盖手 Q QUA 后缀（不含 `V1_AND_SQ_` 前缀），默认 `'9.3.75_16580_YYB_D'`。 */
  qqQua?: string;
  /** 显式覆盖手 Q Android AppId，默认 `'537397776'`。 */
  qqAppId?: string;
  /** 显式覆盖 WebView 内核 Chromium 四段版本号，默认 `'121.0.6167.71'`。 */
  chromeVersion?: string;
  /** 显式覆盖 TBS 版本号，默认 `'047941'`。 */
  tbsVersion?: string;
  /** 显式覆盖网络类型标记，默认 `'WIFI'`。 */
  netType?: string;
}

export interface AndroidDalvikUaOverride {
  qqQua?: string;
  qqFullVersion?: string;
  qqAppId?: string;
  netType?: string;
}

export interface AndroidIdentityProfile {
  /** 用于派生该画像的种子（未传时为 `'default'`）。 */
  readonly seed: string;
  readonly model: string;
  readonly manufacturer: string;
  readonly androidVersion: string;
  readonly apiLevel: number;
  readonly buildId: string;
  readonly screenWidth: number;
  readonly screenHeight: number;
  readonly qqVersion: string;
  readonly qqFullVersion: string;
  readonly qqQua: string;
  readonly qqAppId: string;
  readonly chromeVersion: string;
  readonly tbsVersion: string;
  readonly netType: string;
  readonly dalvikUa: string;
  readonly webviewUa: string;
  /** 基于当前设备画像构造 Dalvik UA，允许端点按需覆写 QQ 版本段（如 yundong 保留 9.5.5）。 */
  buildDalvikUa(override?: AndroidDalvikUaOverride): string;
  /** 构造与当前画像（机型/厂商/系统版本/分辨率/网络类型）一致的 `sDeviceInfo` 串。 */
  deviceInfo(deviceId: string): string;
}

/** 实测通过的正式版手 Q Android 默认参数（消除历史 9.2.66–9.5.5 / Chrome 150 / 4G-WIFI 横跳）。 */
export const DEFAULT_ANDROID_QQ_VERSION = '9.3.75';
export const DEFAULT_ANDROID_QQ_FULL_VERSION = '9.3.75.42350';
export const DEFAULT_ANDROID_QQ_QUA = '9.3.75_16580_YYB_D';
/** 手 Q Android 9.3.75.42350 官网（+0 槽）基准 AppId。 */
export const DEFAULT_ANDROID_QQ_APP_ID = '537397776';
export const DEFAULT_ANDROID_CHROME_VERSION = '121.0.6167.71';
export const DEFAULT_ANDROID_TBS_VERSION = '047941';
export const DEFAULT_ANDROID_NET_TYPE = 'WIFI';

/**
 * 手 Q Android 9.3.75.42350（基址 537397776）各厂商商店实测 AppId（39 槽映射）：
 * `+1` 三星/应用宝（537397777）、`+2` vivo（537397778）、`+5` 小米（537397781）、`+6` OPPO（537397782）；
 * 其余（含 OnePlus 及自定义厂商）回落官网 `+0`（537397776）。
 */
const DEFAULT_ANDROID_CHANNEL_APP_IDS: Readonly<Record<string, string>> = Object.freeze({
  samsung: '537397777',
  vivo: '537397778',
  xiaomi: '537397781',
  oppo: '537397782',
});

function resolveDefaultAndroidAppId(manufacturer: string): string {
  return DEFAULT_ANDROID_CHANNEL_APP_IDS[manufacturer.toLowerCase()] ?? DEFAULT_ANDROID_QQ_APP_ID;
}

const DEFAULT_ANDROID_SEED = 'default';
const ANDROID_MODEL_UNSAFE_RE = /[\r\n\0();]/;

/** 常见主流 Android 13/14 机型与真实格式 Build 池（不含历史写死机型）。 */
export const ANDROID_DEVICE_POOL: readonly AndroidDevicePreset[] = Object.freeze([
  Object.freeze({
    model: '2211133C',
    manufacturer: 'Xiaomi',
    androidVersion: '14',
    apiLevel: 34,
    buildId: 'UKQ1.230804.001',
    screenWidth: 1080,
    screenHeight: 2400,
  }),
  Object.freeze({
    model: '23127PN0CC',
    manufacturer: 'Xiaomi',
    androidVersion: '14',
    apiLevel: 34,
    buildId: 'UKQ1.230804.001',
    screenWidth: 1200,
    screenHeight: 2670,
  }),
  Object.freeze({
    model: '23013RK75C',
    manufacturer: 'Xiaomi',
    androidVersion: '13',
    apiLevel: 33,
    buildId: 'TKQ1.220905.001',
    screenWidth: 1440,
    screenHeight: 3200,
  }),
  Object.freeze({
    model: '23113RKC6C',
    manufacturer: 'Xiaomi',
    androidVersion: '14',
    apiLevel: 34,
    buildId: 'UKQ1.230804.001',
    screenWidth: 1440,
    screenHeight: 3200,
  }),
  Object.freeze({
    model: 'V2309A',
    manufacturer: 'vivo',
    androidVersion: '14',
    apiLevel: 34,
    buildId: 'UP1A.231005.007',
    screenWidth: 1260,
    screenHeight: 2800,
  }),
  Object.freeze({
    model: 'V2307A',
    manufacturer: 'vivo',
    androidVersion: '14',
    apiLevel: 34,
    buildId: 'UP1A.231005.007',
    screenWidth: 1260,
    screenHeight: 2800,
  }),
  Object.freeze({
    model: 'V2241A',
    manufacturer: 'vivo',
    androidVersion: '13',
    apiLevel: 33,
    buildId: 'TP1A.220624.014',
    screenWidth: 1260,
    screenHeight: 2800,
  }),
  Object.freeze({
    model: 'PHZ110',
    manufacturer: 'OPPO',
    androidVersion: '14',
    apiLevel: 34,
    buildId: 'UP1A.231005.007',
    screenWidth: 1264,
    screenHeight: 2780,
  }),
  Object.freeze({
    model: 'PGEM10',
    manufacturer: 'OPPO',
    androidVersion: '13',
    apiLevel: 33,
    buildId: 'TP1A.220905.001',
    screenWidth: 1440,
    screenHeight: 3168,
  }),
  Object.freeze({
    model: 'PJD110',
    manufacturer: 'OnePlus',
    androidVersion: '14',
    apiLevel: 34,
    buildId: 'UKQ1.230924.001',
    screenWidth: 1440,
    screenHeight: 3168,
  }),
  Object.freeze({
    model: 'PHK110',
    manufacturer: 'OnePlus',
    androidVersion: '13',
    apiLevel: 33,
    buildId: 'TP1A.220905.001',
    screenWidth: 1240,
    screenHeight: 2772,
  }),
  Object.freeze({
    model: 'SM-S9210',
    manufacturer: 'samsung',
    androidVersion: '14',
    apiLevel: 34,
    buildId: 'UP1A.231005.007',
    screenWidth: 1080,
    screenHeight: 2340,
  }),
]);

function pickAndroidDevicePreset(seed: string): AndroidDevicePreset {
  const digest = createHash('sha256').update(`weq-android-identity:v1:${seed}`).digest();
  const index = digest.readUInt32BE(0) % ANDROID_DEVICE_POOL.length;
  return ANDROID_DEVICE_POOL[index]!;
}

function normalizeAndroidToken(raw: string | undefined, fallback: string, label: string): string {
  if (raw === undefined) return fallback;
  const trimmed = raw.trim();
  if (!trimmed || TOKEN_UNSAFE_RE.test(trimmed)) {
    throw new RangeError(`${label} 不能为空且不得包含空白或控制字符`);
  }
  return trimmed;
}

function normalizeAndroidModel(raw: string | undefined, fallback: string, label: string): string {
  if (raw === undefined) return fallback;
  const trimmed = raw.trim();
  if (!trimmed || ANDROID_MODEL_UNSAFE_RE.test(trimmed)) {
    throw new RangeError(`${label} 不能为空且不得包含括号、分号或控制字符`);
  }
  return trimmed;
}

function normalizePositiveInt(raw: number | undefined, fallback: number, label: string): number {
  if (raw === undefined) return fallback;
  if (!Number.isSafeInteger(raw) || raw <= 0) {
    throw new RangeError(`${label} 必须是正整数`);
  }
  return raw;
}

function inferAndroidApiLevel(androidVersion: string, fallback: number): number {
  const major = Number.parseInt(androidVersion, 10);
  if (major === 12) return 31;
  if (major === 13) return 33;
  if (major === 14) return 34;
  if (major === 15) return 35;
  return fallback;
}

function formatAndroidDalvikUa(params: {
  androidVersion: string;
  model: string;
  buildId: string;
  qqQua: string;
  qqFullVersion: string;
  netType: string;
  qqAppId: string;
  screenWidth: number;
}): string {
  return (
    `Dalvik/2.1.0 (Linux; U; Android ${params.androidVersion}; ${params.model} Build/${params.buildId}) ` +
    `V1_AND_SQ_${params.qqQua} QQ/${params.qqFullVersion} NetType/${params.netType} WebP/0.4.1 ` +
    `AppId/${params.qqAppId} Pixel/${params.screenWidth} StatusBarHeight/95 SimpleUISwitch/0 ` +
    `QQTheme/1000 QQExt/0 StudyMode/0 CurrentMode/0 CurrentFontScale/1.0 ` +
    `GlobalDensityScale/0.9818182 AllowLandscape/false InMagicWin/0`
  );
}

function formatAndroidWebviewUa(params: {
  androidVersion: string;
  model: string;
  buildId: string;
  chromeVersion: string;
  tbsVersion: string;
  qqQua: string;
  qqFullVersion: string;
  netType: string;
  qqAppId: string;
  screenWidth: number;
}): string {
  return (
    `Mozilla/5.0 (Linux; Android ${params.androidVersion}; ${params.model} Build/${params.buildId}; wv) ` +
    `AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/${params.chromeVersion} ` +
    `MQQBrowser/6.2 TBS/${params.tbsVersion} Mobile Safari/537.36 ` +
    `V1_AND_SQ_${params.qqQua} QQ/${params.qqFullVersion} NetType/${params.netType} WebP/0.3.0 ` +
    `AppId/${params.qqAppId} Pixel/${params.screenWidth} StatusBarHeight/95 SimpleUISwitch/0 ` +
    `QQTheme/1000 QQExt/0 StudyMode/0 CurrentMode/0 CurrentFontScale/1.0 ` +
    `GlobalDensityScale/0.9818182 AllowLandscape/false InMagicWin/0`
  );
}

/** 构造一份不可变的单源手 Q Android 兼容身份画像。 */
export function createAndroidIdentityProfile(
  options: AndroidIdentityOptions = {},
): AndroidIdentityProfile {
  const seed = options.seed?.trim() || DEFAULT_ANDROID_SEED;
  const preset = pickAndroidDevicePreset(seed);

  const model = normalizeAndroidModel(options.model, preset.model, 'model');
  const manufacturer = normalizeAndroidModel(
    options.manufacturer,
    preset.manufacturer,
    'manufacturer',
  );
  const androidVersion = normalizeAndroidToken(
    options.androidVersion,
    preset.androidVersion,
    'androidVersion',
  );
  const inferredApiLevel =
    options.androidVersion !== undefined
      ? inferAndroidApiLevel(androidVersion, preset.apiLevel)
      : preset.apiLevel;
  const apiLevel = normalizePositiveInt(options.apiLevel, inferredApiLevel, 'apiLevel');
  const buildId = normalizeAndroidToken(options.buildId, preset.buildId, 'buildId');
  const screenWidth = normalizePositiveInt(options.screenWidth, preset.screenWidth, 'screenWidth');
  const screenHeight = normalizePositiveInt(
    options.screenHeight,
    preset.screenHeight,
    'screenHeight',
  );

  const qqVersion = normalizeAndroidToken(
    options.qqVersion,
    DEFAULT_ANDROID_QQ_VERSION,
    'qqVersion',
  );
  const defaultFullVersion =
    qqVersion === DEFAULT_ANDROID_QQ_VERSION ? DEFAULT_ANDROID_QQ_FULL_VERSION : `${qqVersion}.0`;
  const defaultQua =
    qqVersion === DEFAULT_ANDROID_QQ_VERSION ? DEFAULT_ANDROID_QQ_QUA : `${qqVersion}_0_YYB_D`;
  const qqFullVersion = normalizeAndroidToken(
    options.qqFullVersion,
    defaultFullVersion,
    'qqFullVersion',
  );
  const qqQua = normalizeAndroidToken(options.qqQua, defaultQua, 'qqQua');
  const defaultAppId =
    qqVersion === DEFAULT_ANDROID_QQ_VERSION
      ? resolveDefaultAndroidAppId(manufacturer)
      : DEFAULT_ANDROID_QQ_APP_ID;
  const qqAppId = normalizeAndroidToken(options.qqAppId, defaultAppId, 'qqAppId');
  const chromeVersion = normalizeChromeVersion(
    options.chromeVersion ?? DEFAULT_ANDROID_CHROME_VERSION,
  ).full;
  const tbsVersion = normalizeAndroidToken(
    options.tbsVersion,
    DEFAULT_ANDROID_TBS_VERSION,
    'tbsVersion',
  );
  const netType = normalizeAndroidToken(options.netType, DEFAULT_ANDROID_NET_TYPE, 'netType');

  const dalvikUa = formatAndroidDalvikUa({
    androidVersion,
    model,
    buildId,
    qqQua,
    qqFullVersion,
    netType,
    qqAppId,
    screenWidth,
  });
  const webviewUa = formatAndroidWebviewUa({
    androidVersion,
    model,
    buildId,
    chromeVersion,
    tbsVersion,
    qqQua,
    qqFullVersion,
    netType,
    qqAppId,
    screenWidth,
  });

  const profile: AndroidIdentityProfile = {
    seed,
    model,
    manufacturer,
    androidVersion,
    apiLevel,
    buildId,
    screenWidth,
    screenHeight,
    qqVersion,
    qqFullVersion,
    qqQua,
    qqAppId,
    chromeVersion,
    tbsVersion,
    netType,
    dalvikUa,
    webviewUa,
    buildDalvikUa(override?: AndroidDalvikUaOverride): string {
      if (!override) return dalvikUa;
      return formatAndroidDalvikUa({
        androidVersion,
        model,
        buildId,
        qqQua: normalizeAndroidToken(override.qqQua, qqQua, 'qqQua'),
        qqFullVersion: normalizeAndroidToken(
          override.qqFullVersion,
          qqFullVersion,
          'qqFullVersion',
        ),
        netType: normalizeAndroidToken(override.netType, netType, 'netType'),
        qqAppId: normalizeAndroidToken(override.qqAppId, qqAppId, 'qqAppId'),
        screenWidth,
      });
    },
    deviceInfo(deviceId: string): string {
      return [
        `i=${deviceId}`,
        `imsi=${deviceId}`,
        'mac=02:00:00:00:00:00',
        `m=${model}`,
        `o=${androidVersion}`,
        `a=${apiLevel}`,
        'sd=0',
        'c64=1',
        'sc=1',
        `p=${screenWidth}*${screenHeight}`,
        `aid=${deviceId}`,
        `f=${manufacturer}`,
        'mm=7213',
        'cf=1762',
        'cc=8',
        `qimei=${deviceId}`,
        `qimei36=${deviceId}`,
        'sharpP=1',
        `n=${netType.toLowerCase()}`,
        'support_xsj_live=true',
        'client_mod=default',
      ].join('&');
    },
  };

  return Object.freeze(profile);
}

let customDefaultAndroidIdentity: AndroidIdentityProfile | null = null;
let fallbackAndroidIdentity: AndroidIdentityProfile | null = null;

/**
 * 获取当前进程默认的手 Q Android 兼容身份画像。
 *
 * 宿主可在账号打开/切换时通过 {@link bindDefaultAndroidIdentity} 或
 * {@link setDefaultAndroidIdentity} 按账号 UIN 绑定，保证单账号稳定不漂移、不同账号不撞机。
 */
export function getDefaultAndroidIdentity(): AndroidIdentityProfile {
  if (customDefaultAndroidIdentity) return customDefaultAndroidIdentity;
  if (!fallbackAndroidIdentity) {
    fallbackAndroidIdentity = createAndroidIdentityProfile();
  }
  return fallbackAndroidIdentity;
}

/** 设置或清除（传 `null`）当前进程默认的手 Q Android 兼容身份画像。 */
export function setDefaultAndroidIdentity(profile: AndroidIdentityProfile | null): void {
  customDefaultAndroidIdentity = profile;
}

/**
 * 按账号稳定种子（如 UIN）派生并绑定默认手 Q Android 兼容画像。
 * 传 `null` / `undefined` / 空串时清除自定义绑定并回退至默认画像。
 */
export function bindDefaultAndroidIdentity(
  seed: string | number | null | undefined,
): AndroidIdentityProfile {
  const normalized = seed === null || seed === undefined ? '' : String(seed).trim();
  if (!normalized) {
    setDefaultAndroidIdentity(null);
    return getDefaultAndroidIdentity();
  }
  const profile = createAndroidIdentityProfile({ seed: normalized });
  setDefaultAndroidIdentity(profile);
  return profile;
}
