/**
 * 自定义在线设备名称 — `club.vip.qq.com/srf-cgi-node`
 * （`VIP.CustomOnlineStatusServer.CustomOnlineStatusObj.SetCustomOnlineStatus`）。
 *
 * 抓包实测：鉴权用 `vip.qq.com` 域的 p_skey（同一枚票据在 `*.vip.qq.com`
 * 通用，club.vip.qq.com 本身拿不到 OIDB p_skey），`g_tk = bkn(p_skey)`。
 * 写操作不自动重试：服务端已受理后重放可能重复修改账号展示。
 */

import { type AndroidIdentityProfile, getDefaultAndroidIdentity } from './client-identity';
import { computeBkn, cookieHeader, WebAuthError, type WebCredential } from './credential';
import { webRequestJson, WebRequestError } from './http';

const HOST = 'https://club.vip.qq.com';
const ENDPOINT = '/srf-cgi-node';
const SERVICES_NAME = 'VIP.CustomOnlineStatusServer.CustomOnlineStatusObj';
const CMD = 'SetCustomOnlineStatus';
const REFERER = 'https://club.vip.qq.com/onlinestatus/set';
const AUTH_CODES = new Set([-3000, -10000]);

/** 与前端输入框保持一致的长度上限。 */
export const CUSTOM_DEVICE_NAME_MAX_LENGTH = 32;

export interface SetCustomDeviceNameParams {
  /** 裸 QQ 号（不带 `o` 前缀），写入 `lUin`。 */
  uin: string;
  /** 自定义描述，写入 `sDesc`。 */
  description: string;
  /** 展示机型，写入 sModelShow。 */
  modelShow: string;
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

export function normalizeDeviceName(value: string, label = '自定义描述'): string {
  const name = value.trim();
  if (!name) throw new Error(`${label}不能为空。`);
  if (Array.from(name).length > CUSTOM_DEVICE_NAME_MAX_LENGTH) {
    throw new Error(`${label}不能超过 ${CUSTOM_DEVICE_NAME_MAX_LENGTH} 个字。`);
  }
  return name;
}

/** 构造请求 URL 与 JSON body（纯函数，便于离线核对抓包形状）。 */
export function buildSetCustomDeviceNameRequest(
  cred: WebCredential,
  params: SetCustomDeviceNameParams,
  now = Date.now(),
  identity: AndroidIdentityProfile = getDefaultAndroidIdentity(),
): { url: string; body: Record<string, unknown> } {
  const uin = params.uin.trim();
  if (!/^[1-9]\d{4,19}$/.test(uin)) throw new Error('QQ 号不合法。');
  const description = normalizeDeviceName(params.description);
  const modelShow = normalizeDeviceName(params.modelShow, '展示机型');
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
          sModel: identity.model,
          sDeviceInfo: identity.deviceInfo(deviceId),
          sVer: identity.qqVersion,
          sManu: identity.manufacturer,
          lUin: Number(uin),
          bShowInfo: true,
          sDesc: description,
          sModelShow: modelShow,
        },
      ],
    },
  };
}

function checkResult(code: unknown, message: unknown) {
  const value = typeof code === 'string' && /^-?\d+$/.test(code) ? Number(code) : code;
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new Error('设备设置回执异常，请在 QQ 中核对展示效果。');
  }
  if (value === 0) return;
  const reason = typeof message === 'string' ? message.trim() : '';
  const detail = reason || `设备设置失败（${value}）`;
  if (AUTH_CODES.has(value)) throw new WebAuthError(`登录态失效：${detail}`, value);
  throw new Error(detail);
}

/** 外层请求和内层业务都明确成功才接受回执。 */
export function parseSetCustomDeviceNameResponse(response: unknown): void {
  const data = response as RawResponse | null;
  checkResult(data?.ret, data?.msg);
  const rsp = data?.data?.rsp;
  checkResult(rsp?.iRet, rsp?.sMsg);
}

/** 设置自定义在线设备名称。`cred` 必须是 `vip.qq.com` 域的凭证。 */
export async function setCustomDeviceName(
  cred: WebCredential,
  params: SetCustomDeviceNameParams,
): Promise<void> {
  const identity = getDefaultAndroidIdentity();
  const { url, body } = buildSetCustomDeviceNameRequest(cred, params, Date.now(), identity);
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
        'User-Agent': identity.webviewUa,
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
