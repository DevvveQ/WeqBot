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
