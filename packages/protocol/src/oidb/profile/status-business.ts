import { decode, message } from '../../protobuf';
import type { TrpcNative } from '../../transport';
import { invokeTrpc } from '../invoke';
import { requireUint32 } from '../write-validation';

export const BATTERY_STATUS = 1000;
export const WEATHER_STATUS = 1030;

// StatSvc 使用手机端在线值 11。桌面 SetStatus 仍使用它自己的在线值 10。
const MOBILE_ONLINE = 11;

export interface BatteryStatusDetails {
  percent: number;
  charging: boolean;
}

export interface WeatherStatusDetails {
  condition: string;
  conditionCode: string;
  regionCode: number;
  observedAt: number;
  city: string;
  district: string;
  temperature: number;
  tip: string;
}

const WEATHER = message([
  { name: 'condition', tag: 1, type: 'string' },
  { name: 'conditionCode', tag: 2, type: 'string' },
  { name: 'regionCode', tag: 3, type: 'uint32' },
  { name: 'observedAt', tag: 4, type: 'uint32' },
  { name: 'city', tag: 5, type: 'string' },
  { name: 'district', tag: 6, type: 'string' },
  { name: 'temperature', tag: 7, type: 'string' },
  { name: 'flag', tag: 8, type: 'uint32', force: true },
  { name: 'tip', tag: 9, type: 'string' },
]);
const WEATHER_OPTIONS = message([{ name: 'flag', tag: 1, type: 'uint32' }]);
const SET_BUSINESS_REQ = message([
  { name: 'status', tag: 1, type: 'uint32' },
  { name: 'extStatus', tag: 2, type: 'uint32' },
  { name: 'weather', tag: 4, type: WEATHER },
  { name: 'options', tag: 5, type: WEATHER_OPTIONS },
]);
const SYNC_BUSINESS_REQ = message([
  { name: 'status', tag: 1, type: 'uint32' },
  { name: 'extStatus', tag: 2, type: 'uint32' },
  { name: 'battery', tag: 3, type: 'uint32', force: true },
]);
const BUSINESS_RESP = message([{ name: 'result', tag: 1, type: 'int32' }]);

function deserialize({ result }: Record<string, unknown>): void {
  if (result !== 0) {
    throw new Error(
      result === undefined ? 'QQ 未返回状态详情回执' : `QQ 状态详情请求失败（${result}）`,
    );
  }
}

function decodeResponse(bytes: Uint8Array): void {
  deserialize(decode(BUSINESS_RESP, bytes, { strict: true }));
}

/** 今日天气详情。字段 8 及外层字段 5 沿用手机 QQ 抓包值。 */
export namespace SetBusinessInfo {
  export const cmd = 'StatSvc.SetBusinessInfo';
  export const reqSchema = SET_BUSINESS_REQ;
  export const respSchema = BUSINESS_RESP;

  export function serialize(weather: WeatherStatusDetails): Record<string, unknown> {
    if (!weather.condition.trim() || !weather.conditionCode.trim() || !weather.city.trim()) {
      throw new Error('天气、天气编码和城市不能为空');
    }
    if (!Number.isInteger(weather.temperature)) throw new Error('天气温度必须为整数');
    return {
      status: MOBILE_ONLINE,
      extStatus: WEATHER_STATUS,
      weather: {
        ...weather,
        regionCode: requireUint32(weather.regionCode, 'regionCode'),
        observedAt: requireUint32(weather.observedAt, 'observedAt'),
        temperature: String(weather.temperature),
        flag: 0,
      },
      options: { flag: 1 },
    };
  }

  export const invoke = (
    nt: TrpcNative,
    pid: number,
    params: WeatherStatusDetails,
  ): Promise<void> =>
    invokeTrpc(
      nt,
      pid,
      { cmd, reqSchema, respSchema, serialize, deserialize, decodeResponse },
      params,
    );
}

/** 我的电量详情。低七位是百分比，第八位表示充电。 */
export namespace SyncBusinessInfo {
  export const cmd = 'StatSvc.SyncBusinessInfo';
  export const reqSchema = SYNC_BUSINESS_REQ;
  export const respSchema = BUSINESS_RESP;

  export function serialize({ percent, charging }: BatteryStatusDetails): Record<string, unknown> {
    if (!Number.isInteger(percent) || percent < 0 || percent > 100) {
      throw new Error('电量必须是 0 到 100 的整数');
    }
    return {
      status: MOBILE_ONLINE,
      extStatus: BATTERY_STATUS,
      battery: percent | (charging ? 0x80 : 0),
    };
  }

  export const invoke = (
    nt: TrpcNative,
    pid: number,
    params: BatteryStatusDetails,
  ): Promise<void> =>
    invokeTrpc(
      nt,
      pid,
      { cmd, reqSchema, respSchema, serialize, deserialize, decodeResponse },
      params,
    );
}
