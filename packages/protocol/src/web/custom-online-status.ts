/**
 * 自定义在线设备名称 — `club.vip.qq.com/srf-cgi-node`
 * （`VIP.CustomOnlineStatusServer.CustomOnlineStatusObj.SetCustomOnlineStatus`）。
 *
 * 抓包实测：鉴权用 `vip.qq.com` 域的 p_skey（同一枚票据在 `*.vip.qq.com`
 * 通用，club.vip.qq.com 本身拿不到 OIDB p_skey），`g_tk = bkn(p_skey)`。
 * 写操作不自动重试：服务端已受理后重放可能重复修改账号展示。
 */

import { computeBkn, cookieHeader, WebAuthError, type WebCredential } from './credential';
import { webRequestJson, WebRequestError } from './http';

const HOST = 'https://club.vip.qq.com';
const ENDPOINT = '/srf-cgi-node';
const SERVICES_NAME = 'VIP.CustomOnlineStatusServer.CustomOnlineStatusObj';
const CMD = 'SetCustomOnlineStatus';
const REFERER = 'https://club.vip.qq.com/onlinestatus/set';
const UA =
  'Mozilla/5.0 (Linux; Android 13; 2109119BC Build/TKQ1.221114.001; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/121.0.6167.71 MQQBrowser/6.2 TBS/047941 Mobile Safari/537.36 V1_AND_SQ_9.3.75_16580_YYB_D QQ/9.3.75.42350 NetType/4G WebP/0.3.0 AppId/537397776 Pixel/1080 StatusBarHeight/95 SimpleUISwitch/0 QQTheme/1000 QQExt/0 StudyMode/0 CurrentMode/0 CurrentFontScale/1.0 GlobalDensityScale/0.9818182 AllowLandscape/false InMagicWin/0';
const AUTH_CODES = new Set([-3000, -10000]);

/** 与前端输入框保持一致的长度上限。 */
export const CUSTOM_DEVICE_NAME_MAX_LENGTH = 32;

export interface SetCustomDeviceNameParams {
  /** 裸 QQ 号（不带 `o` 前缀），写入 `lUin`。 */
  uin: string;
  /** 自定义设备名称，写入 `sDesc`。 */
  deviceName: string;
}

interface RawResponse {
  ret?: number | string;
  msg?: string;
  data?: {
    rsp?: {
      iRet?: number | string;
      sMsg?: string;
    };
  };
}

/** 由账号生成稳定的 32 位十六进制设备标识，避免复用抓包里的真实设备号。 */
export function deviceIdForUin(uin: string): string {
  let state = 2166136261;
  const parts: string[] = [];
  for (let round = 0; round < 4; round++) {
    for (let i = 0; i < uin.length; i++) {
      state ^= uin.charCodeAt(i) + round * 131;
      state = Math.imul(state, 16777619) >>> 0;
    }
    parts.push(state.toString(16).padStart(8, '0'));
  }
  return parts.join('');
}

function deviceInfo(deviceId: string): string {
  return [
    `i=${deviceId}`,
    `imsi=${deviceId}`,
    'mac=02:00:00:00:00:00',
    'm=2109119BC',
    'o=13',
    'a=33',
    'sd=0',
    'c64=1',
    'sc=1',
    'p=1080*2261',
    `aid=${deviceId}`,
    'f=Xiaomi',
    'mm=7213',
    'cf=1762',
    'cc=8',
    `qimei=${deviceId}`,
    `qimei36=${deviceId}`,
    'sharpP=1',
    'n=4g',
    'support_xsj_live=true',
    'client_mod=default',
  ].join('&');
}

export function normalizeDeviceName(value: string): string {
  const name = value.trim();
  if (!name) throw new Error('自定义设备名称不能为空。');
  if (Array.from(name).length > CUSTOM_DEVICE_NAME_MAX_LENGTH) {
    throw new Error(`自定义设备名称不能超过 ${CUSTOM_DEVICE_NAME_MAX_LENGTH} 个字。`);
  }
  return name;
}

/** 构造请求 URL 与 JSON body（纯函数，便于离线核对抓包形状）。 */
export function buildSetCustomDeviceNameRequest(
  cred: WebCredential,
  params: SetCustomDeviceNameParams,
  now = Date.now(),
): { url: string; body: Record<string, unknown> } {
  const uin = params.uin.trim();
  if (!/^[1-9]\d{4,19}$/.test(uin)) throw new Error('QQ 号不合法。');
  const deviceName = normalizeDeviceName(params.deviceName);
  const deviceId = deviceIdForUin(uin);
  const query = new URLSearchParams({
    srfname: `${SERVICES_NAME}.${CMD}`,
    ts: String(now),
    daid: '18',
    g_tk: String(computeBkn(cred.pskey)),
    pt4_token: '',
  });
  return {
    url: `${HOST}${ENDPOINT}?${query}`,
    body: {
      servicesName: SERVICES_NAME,
      cmd: CMD,
      args: [
        {
          iAppType: 3,
          sIMei: deviceId,
          sModel: '2109119BC',
          sDeviceInfo: deviceInfo(deviceId),
          sVer: '9.3.75',
          sManu: 'Xiaomi',
          lUin: Number(uin),
          bShowInfo: true,
          sDesc: deviceName,
          sModelShow: 'Android',
        },
      ],
    },
  };
}

/** 解析服务端回执；票据失效率 `WebAuthError`，其余非零业务码抛普通错误。 */
export function parseSetCustomDeviceNameResponse(response: unknown): void {
  const data = typeof response === 'object' && response !== null ? (response as RawResponse) : {};
  const ret = Number(data.ret ?? 0);
  if (Number.isFinite(ret) && ret !== 0) {
    const message = data.msg?.trim() || `设置自定义设备名称失败（${ret}）`;
    if (AUTH_CODES.has(ret)) throw new WebAuthError(`登录态失效：${message}`, ret);
    throw new Error(message);
  }
  const rsp = data.data?.rsp;
  const iRet = Number(rsp?.iRet ?? 0);
  if (Number.isFinite(iRet) && iRet !== 0) {
    const message = rsp?.sMsg?.trim() || `设置自定义设备名称失败（${iRet}）`;
    if (AUTH_CODES.has(iRet)) throw new WebAuthError(`登录态失效：${message}`, iRet);
    throw new Error(message);
  }
}

/** 设置自定义在线设备名称。`cred` 必须是 `vip.qq.com` 域的凭证。 */
export async function setCustomDeviceName(
  cred: WebCredential,
  params: SetCustomDeviceNameParams,
): Promise<void> {
  const { url, body } = buildSetCustomDeviceNameRequest(cred, params);
  let response: unknown;
  try {
    response = await webRequestJson<unknown>(url, {
      method: 'POST',
      cookie: cookieHeader(cred),
      headers: {
        Accept: 'application/json, text/plain, */*',
        'Content-Type': 'application/json',
        Origin: HOST,
        Referer: REFERER,
        'User-Agent': UA,
      },
      body: JSON.stringify(body),
      maxResponseBytes: 64 * 1024,
    });
  } catch (error) {
    if (error instanceof WebRequestError && (error.status === 401 || error.status === 403)) {
      throw new WebAuthError('设置自定义设备名称：登录态失效。', error.status);
    }
    throw error;
  }
  parseSetCustomDeviceNameResponse(response);
}
