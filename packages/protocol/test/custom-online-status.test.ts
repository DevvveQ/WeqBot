import assert from 'node:assert/strict';
import { test } from 'node:test';
import { computeBkn, WebAuthError, type WebCredential } from '../src/web/credential';
import {
  buildSetCustomDeviceNameRequest,
  CUSTOM_DEVICE_NAME_MAX_LENGTH,
  deviceIdForUin,
  normalizeDeviceName,
  parseSetCustomDeviceNameResponse,
} from '../src/web/custom-online-status';

const cred: WebCredential = { uin: '10001', skey: 'synthetic-skey', pskey: 'synthetic-pskey' };

test('自定义设备名称请求使用 vip.qq.com 的 p_skey 计算 g_tk', () => {
  const { url, body } = buildSetCustomDeviceNameRequest(
    cred,
    { uin: '10001', description: '  喵喵喵  ', modelShow: '  iPhone 15 Pro  ' },
    1797536679669,
  );
  const parsed = new URL(url);
  assert.equal(parsed.origin, 'https://club.vip.qq.com');
  assert.equal(parsed.pathname, '/srf-cgi-node');
  assert.equal(
    parsed.searchParams.get('srfname'),
    'VIP.CustomOnlineStatusServer.CustomOnlineStatusObj.SetCustomOnlineStatus',
  );
  assert.equal(parsed.searchParams.get('ts'), '1797536679669');
  assert.equal(parsed.searchParams.get('daid'), '18');
  assert.equal(parsed.searchParams.get('g_tk'), String(computeBkn(cred.pskey)));
  assert.equal(parsed.searchParams.get('pt4_token'), '');

  const payload = body as {
    servicesName: string;
    cmd: string;
    args: Array<Record<string, unknown>>;
  };
  assert.equal(payload.servicesName, 'VIP.CustomOnlineStatusServer.CustomOnlineStatusObj');
  assert.equal(payload.cmd, 'SetCustomOnlineStatus');
  assert.equal(payload.args.length, 1);
  const args = payload.args[0]!;
  assert.equal(args.iAppType, 3);
  assert.equal(args.lUin, 10001);
  assert.equal(args.bShowInfo, true);
  assert.equal(args.sDesc, '喵喵喵');
  assert.equal(args.sModelShow, 'iPhone 15 Pro');
  assert.equal(args.sIMei, deviceIdForUin('10001'));
  assert.match(String(args.sDeviceInfo), /^i=[0-9a-f]{32}&/);
});

test('设备名称做长度校验，空名称与超长名称拒绝', () => {
  assert.equal(normalizeDeviceName(' 喵喵喵 '), '喵喵喵');
  assert.throws(() => normalizeDeviceName('   '), /不能为空/);
  assert.throws(
    () => normalizeDeviceName('名'.repeat(CUSTOM_DEVICE_NAME_MAX_LENGTH + 1)),
    /不能超过/,
  );
});

test('服务端回执 ret 与 rsp.iRet 都能识别成功和失败', () => {
  assert.doesNotThrow(() =>
    parseSetCustomDeviceNameResponse({ ret: 0, msg: '', data: { rsp: { iRet: 0, sMsg: '' } } }),
  );
  assert.throws(
    () =>
      parseSetCustomDeviceNameResponse({
        ret: 0,
        data: { rsp: { iRet: 1001, sMsg: '需要 SVIP' } },
      }),
    /需要 SVIP/,
  );
  assert.throws(
    () => parseSetCustomDeviceNameResponse({ ret: -3000, msg: '票据失效' }),
    (error: unknown) => error instanceof WebAuthError && error.code === -3000,
  );
});

test('两层回执只接受明确的成功码', () => {
  assert.doesNotThrow(() =>
    parseSetCustomDeviceNameResponse({ ret: '0', data: { rsp: { iRet: '0' } } }),
  );
  assert.throws(() => parseSetCustomDeviceNameResponse(null), /回执异常/);
  assert.throws(() => parseSetCustomDeviceNameResponse({ ret: 0 }), /回执异常/);
  for (const code of [undefined, null, false, '', ' ', [], '0x0', NaN, 'err']) {
    assert.throws(
      () => parseSetCustomDeviceNameResponse({ ret: code, data: { rsp: { iRet: 0 } } }),
      /回执异常/,
    );
    assert.throws(
      () => parseSetCustomDeviceNameResponse({ ret: 0, data: { rsp: { iRet: code } } }),
      /回执异常/,
    );
  }
});
