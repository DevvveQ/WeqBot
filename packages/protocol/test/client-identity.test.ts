import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  BufferChunkSource,
  packHighwayFrame,
  uploadHighwayHttp,
} from '../src/highway/highway-client';
import { RESP_DATA_HIGHWAY_HEAD } from '../src/highway/ntv2-schemas';
import { encode } from '../src/protobuf';
import {
  ANDROID_DEVICE_POOL,
  bindDefaultAndroidIdentity,
  createAndroidIdentityProfile,
  createClientIdentityProfile,
  DEFAULT_ACCEPT_ENCODING,
  DEFAULT_ANDROID_CHROME_VERSION,
  DEFAULT_ANDROID_NET_TYPE,
  DEFAULT_ANDROID_QQ_APP_ID,
  DEFAULT_ANDROID_QQ_FULL_VERSION,
  DEFAULT_ANDROID_QQ_QUA,
  DEFAULT_ANDROID_QQ_VERSION,
  DEFAULT_ANDROID_TBS_VERSION,
  DEFAULT_CHROME_VERSION,
  getDefaultAndroidIdentity,
  getDefaultClientIdentity,
  setDefaultAndroidIdentity,
  setDefaultClientIdentity,
} from '../src/web/client-identity';
import { setCustomDeviceName } from '../src/web/custom-online-status';
import { DressAppId, getDressRank, searchDress } from '../src/web/dress-mall';
import { getFriendDress } from '../src/web/friend-dress';
import { getFriendMutualMark } from '../src/web/friend-mutualmark';
import { fetchGiftMallHomePageExtraInfo } from '../src/web/gift-mall-exec';
import { webRequestText } from '../src/web/http';
import { getSelfDress } from '../src/web/self-dress';
import { fetchVipInfo } from '../src/web/vip-info';
import { getYundongActivityPage } from '../src/web/yundong';

test('qqEmbeddedBrowser 在 macOS arm64 与 Windows x64 精确匹配 2026-12-29 双端 NetLog 实测模板', () => {
  const mac = createClientIdentityProfile({
    tier: 'qqEmbeddedBrowser',
    platform: 'darwin',
    arch: 'arm64',
    qq: { version: '7.0.6', build: '55723', appId: 537410832 },
  });
  assert.equal(mac.tier, 'qqEmbeddedBrowser');
  assert.equal(mac.requestedTier, 'qqEmbeddedBrowser');
  assert.equal(
    mac.userAgent,
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) ' +
      'QQEX/7.0.6-55723 Chrome/144.0.7559.60  Safari/537.36 OS/darwin,arm64 ' +
      'QQAppId/537410832 QQEXBrowser/1.0.0.0 QQWebContentView/1.0.0.0',
  );
  assert.equal(mac.secChUa, '"Not(A:Brand";v="8", "Chromium";v="144"');
  assert.equal(mac.secChUaPlatform, '"macOS"');
  assert.equal(mac.secChUaMobile, '?0');

  const win = createClientIdentityProfile({
    tier: 'qqEmbeddedBrowser',
    platform: 'win32',
    arch: 'x64',
    qq: { version: '9.9.37-54395', appId: '537403723' },
  });
  assert.equal(win.tier, 'qqEmbeddedBrowser');
  assert.equal(
    win.userAgent,
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
      'QQEX/9.9.37-54395 Chrome/144.0.7559.60  Safari/537.36 OS/win32,x64 ' +
      'QQAppId/537403723 QQEXBrowser/1.0.0.0 QQWebContentView/1.0.0.0',
  );
  assert.equal(win.secChUaPlatform, '"Windows"');
});

test('Linux 或缺失运行中 QQ 元信息时，qqEmbeddedBrowser 自动回落 desktopBrowser 且不混串', () => {
  const linux = createClientIdentityProfile({
    tier: 'qqEmbeddedBrowser',
    platform: 'linux',
    arch: 'x64',
    qq: { version: '3.2.36', build: '55723', appId: 537410832 },
  });
  assert.equal(linux.requestedTier, 'qqEmbeddedBrowser');
  assert.equal(linux.tier, 'desktopBrowser');
  assert.equal(linux.secChUaPlatform, '"Linux"');
  assert.match(linux.userAgent, /X11; Linux x86_64/);
  assert.match(linux.userAgent, /\(KHTML, like Gecko\)/);
  assert.doesNotMatch(linux.userAgent, /QQEX|Macintosh|Windows/);

  const linuxArm = createClientIdentityProfile({
    tier: 'desktopBrowser',
    platform: 'linux',
    arch: 'arm64',
  });
  assert.match(linuxArm.userAgent, /X11; Linux aarch64/);
  assert.equal(linuxArm.secChUaPlatform, '"Linux"');

  const missingAppId = createClientIdentityProfile({
    tier: 'qqEmbeddedBrowser',
    platform: 'darwin',
    arch: 'arm64',
    qq: { version: '7.0.6-55723' },
  });
  assert.equal(missingAppId.tier, 'desktopBrowser');
  assert.doesNotMatch(missingAppId.userAgent, /QQEX|QQAppId/);
  assert.match(missingAppId.userAgent, /Macintosh; Intel Mac OS X 10_15_7/);

  const missingVersion = createClientIdentityProfile({
    tier: 'qqEmbeddedBrowser',
    platform: 'win32',
    arch: 'x64',
    qq: { appId: 537403723 },
  });
  assert.equal(missingVersion.tier, 'desktopBrowser');
  assert.doesNotMatch(missingVersion.userAgent, /QQEX|QQAppId/);
  assert.match(missingVersion.userAgent, /Windows NT 10\.0; Win64; x64/);
});

test('三类请求语义严格区分 Client Hints、Sec-Fetch 与 WebSocket 握手头', () => {
  const profile = createClientIdentityProfile({
    tier: 'qqEmbeddedBrowser',
    platform: 'darwin',
    arch: 'arm64',
    qq: { version: '7.0.6', build: '55723', appId: 537410832 },
  });

  const nav = profile.headers('navigate', {
    referer: 'https://wx.mail.qq.com/',
    fetchSite: 'same-origin',
  });
  assert.equal(nav['User-Agent'], profile.userAgent);
  assert.equal(nav['Accept-Encoding'], DEFAULT_ACCEPT_ENCODING);
  assert.equal(nav['Sec-Fetch-Dest'], 'document');
  assert.equal(nav['Sec-Fetch-Mode'], 'navigate');
  assert.equal(nav['Sec-Fetch-Site'], 'same-origin');
  assert.equal(nav['Sec-Fetch-User'], '?1');
  assert.equal(nav['Upgrade-Insecure-Requests'], '1');
  assert.equal(nav.Referer, 'https://wx.mail.qq.com/');
  assert.equal(nav['Sec-Ch-Ua'], undefined);
  assert.equal(nav['Sec-Ch-Ua-Mobile'], undefined);
  assert.equal(nav['Sec-Ch-Ua-Platform'], undefined);

  const cors = profile.headers('cors', {
    origin: 'https://wx.mail.qq.com',
    referer: 'https://wx.mail.qq.com/list/readtemplate?name=login_jump.html',
    accept: 'application/json',
  });
  assert.equal(cors['User-Agent'], profile.userAgent);
  assert.equal(cors['Sec-Ch-Ua'], '"Not(A:Brand";v="8", "Chromium";v="144"');
  assert.equal(cors['Sec-Ch-Ua-Mobile'], '?0');
  assert.equal(cors['Sec-Ch-Ua-Platform'], '"macOS"');
  assert.equal(cors['Sec-Fetch-Dest'], 'empty');
  assert.equal(cors['Sec-Fetch-Mode'], 'cors');
  assert.equal(cors['Sec-Fetch-Site'], 'same-origin');
  assert.equal(cors['Accept-Encoding'], DEFAULT_ACCEPT_ENCODING);
  assert.equal(cors['Accept-Language'], profile.acceptLanguage);
  assert.equal(cors.Origin, 'https://wx.mail.qq.com');
  assert.equal(cors.Referer, 'https://wx.mail.qq.com/list/readtemplate?name=login_jump.html');
  assert.equal(cors.Accept, 'application/json');

  const ws = profile.headers('websocket', { origin: 'https://wx.mail.qq.com' });
  assert.deepEqual(ws, {
    'User-Agent': profile.userAgent,
    Origin: 'https://wx.mail.qq.com',
    'Accept-Encoding': DEFAULT_ACCEPT_ENCODING,
    'Accept-Language': profile.acceptLanguage,
  });
  assert.equal(ws['Sec-Ch-Ua'], undefined);
  assert.equal(ws['Sec-WebSocket-Extensions'], undefined);
});

test('拒绝残缺 chromeVersion，支持自定义完整版本号与全局默认画像注入', () => {
  assert.throws(() => createClientIdentityProfile({ chromeVersion: '130' }), RangeError);
  assert.throws(() => createClientIdentityProfile({ chromeVersion: '144.0.0' }), RangeError);

  const custom = createClientIdentityProfile({
    platform: 'win32',
    chromeVersion: '145.0.0.0',
  });
  assert.equal(custom.chromeVersion, '145.0.0.0');
  assert.equal(custom.chromeMajor, '145');
  assert.equal(custom.secChUa, '"Not(A:Brand";v="8", "Chromium";v="145"');

  const original = getDefaultClientIdentity();
  assert.equal(original.chromeVersion, DEFAULT_CHROME_VERSION);
  try {
    setDefaultClientIdentity(custom);
    assert.equal(getDefaultClientIdentity(), custom);
  } finally {
    setDefaultClientIdentity(null);
  }
  assert.equal(getDefaultClientIdentity().platform, process.platform);
});

test('webRequestText 缺省补单源 UA，显式传入 User-Agent 时保持调用方原值（不误改手 Q CGI）', async (t) => {
  const captured: Array<Record<string, string>> = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init?: RequestInit) => {
    captured.push(Object.fromEntries(new Headers(init?.headers).entries()));
    return new Response('ok', { status: 200 });
  });

  await webRequestText('https://user.qzone.qq.com/test', { cookie: 'uin=o10001' });
  await webRequestText('https://zb.vip.qq.com/test', {
    cookie: 'uin=o10001',
    headers: { 'User-Agent': 'Dalvik/2.1.0 Custom' },
  });

  assert.equal(captured[0]!['user-agent'], getDefaultClientIdentity().userAgent);
  assert.equal(captured[1]!['user-agent'], 'Dalvik/2.1.0 Custom');
});

test('uploadHighwayHttp 通过单源画像发送 User-Agent，不再发 MSIE 10.0', async () => {
  const receivedHeaders: string[] = [];
  const ackHead = encode(RESP_DATA_HIGHWAY_HEAD, { errorCode: 0, msgSegHead: { retCode: 0 } });
  const ackFrame = packHighwayFrame(ackHead, new Uint8Array(0));

  const server = net.createServer((socket) => {
    let raw = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      raw = Buffer.concat([raw, chunk]);
      const headerEnd = raw.indexOf('\r\n\r\n');
      if (headerEnd < 0) return;
      const headerText = raw.subarray(0, headerEnd).toString('ascii');
      const match = /content-length:\s*(\d+)/i.exec(headerText);
      const bodyLen = match ? Number.parseInt(match[1]!, 10) : 0;
      if (raw.length < headerEnd + 4 + bodyLen) return;
      receivedHeaders.push(headerText);
      socket.write(
        Buffer.concat([
          Buffer.from(
            `HTTP/1.1 200 OK\r\nContent-Length: ${ackFrame.length}\r\nConnection: close\r\n\r\n`,
            'ascii',
          ),
          Buffer.from(ackFrame),
        ]),
      );
      socket.end();
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as net.AddressInfo;
  const payload = new Uint8Array([1, 2, 3, 4]);
  const md5 = new Uint8Array(createHash('md5').update(payload).digest());

  try {
    await uploadHighwayHttp({
      session: {
        sigSession: new Uint8Array([0xaa, 0xbb]),
        sessionKey: new Uint8Array(0),
        host: '127.0.0.1',
        port: address.port,
      },
      uin: '10001',
      commandId: 1003,
      source: new BufferChunkSource(payload),
      fileMd5: md5,
      extend: new Uint8Array(0),
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  assert.equal(receivedHeaders.length, 1);
  assert.ok(
    receivedHeaders[0]!.includes(`User-Agent: ${getDefaultClientIdentity().userAgent}\r\n`),
  );
  assert.doesNotMatch(receivedHeaders[0]!, /MSIE 10\.0/);
});

test('核心非手 Q 模块不再残留残缺 Chrome/130、MSIE 10.0 或硬编码跨平台桌面 UA', () => {
  const root = join(import.meta.dirname, '..', 'src');
  const checkedFiles = [
    'web/credentials-oidb.ts',
    'web/qzone_album.ts',
    'web/qzone_publish.ts',
    'web/qzone-write.ts',
    'highway/highway-client.ts',
    'highway/sliceupload.ts',
    'oidb/custom-face/index.ts',
    'guild/http.ts',
  ];
  for (const rel of checkedFiles) {
    const source = readFileSync(join(root, rel), 'utf8');
    assert.doesNotMatch(source, /MSIE 10\.0/, `${rel} 不得残留过时 MSIE 10.0 UA`);
    assert.doesNotMatch(source, /Chrome\/130\b/, `${rel} 不得残留残缺/写死 Chrome/130 UA`);
    assert.doesNotMatch(source, /Chrome\/152\b/, `${rel} 不得残留虚构 Chrome/152 UA`);
  }
});

test('Android 单源画像按 seed 确定性派生机型并分散分布，不含历史写死机型', () => {
  assert.ok(ANDROID_DEVICE_POOL.length >= 8);
  for (const preset of ANDROID_DEVICE_POOL) {
    assert.notEqual(preset.model, '2109119BC');
    assert.notEqual(preset.buildId, 'TKQ1.221114.001');
    assert.ok(preset.androidVersion === '13' || preset.androidVersion === '14');
  }

  const a1 = createAndroidIdentityProfile({ seed: '10001' });
  const a2 = createAndroidIdentityProfile({ seed: '10001' });
  assert.equal(a1.model, a2.model);
  assert.equal(a1.buildId, a2.buildId);
  assert.equal(a1.androidVersion, a2.androidVersion);
  assert.equal(a1.dalvikUa, a2.dalvikUa);
  assert.equal(a1.webviewUa, a2.webviewUa);

  const models = new Set<string>();
  const manufacturers = new Set<string>();
  const appIds = new Set<string>();
  for (let i = 10000; i < 10120; i++) {
    const profile = createAndroidIdentityProfile({ seed: String(i) });
    models.add(profile.model);
    manufacturers.add(profile.manufacturer);
    appIds.add(profile.qqAppId);
    assert.doesNotMatch(profile.dalvikUa, /2109119BC|TKQ1\.221114\.001|Chrome\/150|HDBM_T/);
    assert.doesNotMatch(profile.webviewUa, /2109119BC|TKQ1\.221114\.001|Chrome\/150|HDBM_T/);
  }
  assert.ok(models.size >= 8, `120 个不同 seed 应覆盖多种机型，实际仅 ${models.size} 种`);
  assert.ok(manufacturers.size >= 4, `应覆盖多个厂商，实际仅 ${manufacturers.size} 个`);
  assert.equal(appIds.size, 5, `不同品牌机型应分散到 5 个实测渠道 AppId，实际仅 ${appIds.size} 个`);
});

test('默认手 Q 9.3.75 画像按品牌对齐 39 槽实测渠道 AppId，显式 qqAppId 优先', () => {
  const expected: Array<[string, string]> = [
    ['Xiaomi', '537397781'],
    ['vivo', '537397778'],
    ['OPPO', '537397782'],
    ['samsung', '537397777'],
    ['OnePlus', DEFAULT_ANDROID_QQ_APP_ID],
    ['TestOEM', DEFAULT_ANDROID_QQ_APP_ID],
  ];
  for (const [manufacturer, expectedAppId] of expected) {
    const profile = createAndroidIdentityProfile({ manufacturer });
    assert.equal(profile.qqAppId, expectedAppId, `${manufacturer} 应匹配实测渠道 AppId`);
    assert.ok(profile.dalvikUa.includes(`AppId/${expectedAppId}`));
    assert.ok(profile.webviewUa.includes(`AppId/${expectedAppId}`));
  }

  const explicit = createAndroidIdentityProfile({
    manufacturer: 'Xiaomi',
    qqAppId: '537415742',
  });
  assert.equal(explicit.qqAppId, '537415742');
});

test('同一 Android 画像下 Dalvik 与 WebView 共享机型、Build、正式版手 Q 与网络类型', () => {
  const profile = createAndroidIdentityProfile({ seed: '20261229' });
  assert.equal(profile.qqVersion, DEFAULT_ANDROID_QQ_VERSION);
  assert.equal(profile.qqFullVersion, DEFAULT_ANDROID_QQ_FULL_VERSION);
  assert.equal(profile.qqQua, DEFAULT_ANDROID_QQ_QUA);
  assert.match(profile.qqAppId, /^53739777[678]|^53739778[12]$/);
  assert.equal(profile.chromeVersion, DEFAULT_ANDROID_CHROME_VERSION);
  assert.equal(profile.tbsVersion, DEFAULT_ANDROID_TBS_VERSION);
  assert.equal(profile.netType, DEFAULT_ANDROID_NET_TYPE);

  const deviceSegment = `Android ${profile.androidVersion}; ${profile.model} Build/${profile.buildId}`;
  assert.ok(profile.dalvikUa.startsWith(`Dalvik/2.1.0 (Linux; U; ${deviceSegment}) `));
  assert.ok(profile.webviewUa.startsWith(`Mozilla/5.0 (Linux; ${deviceSegment}; wv) `));

  for (const ua of [profile.dalvikUa, profile.webviewUa]) {
    assert.ok(ua.includes(`V1_AND_SQ_${DEFAULT_ANDROID_QQ_QUA}`));
    assert.ok(ua.includes(`QQ/${DEFAULT_ANDROID_QQ_FULL_VERSION}`));
    assert.ok(ua.includes(`NetType/${DEFAULT_ANDROID_NET_TYPE}`));
    assert.ok(ua.includes(`AppId/${profile.qqAppId}`));
    assert.ok(ua.includes(`Pixel/${profile.screenWidth}`));
  }
  assert.ok(
    profile.webviewUa.includes(
      `Chrome/${DEFAULT_ANDROID_CHROME_VERSION} MQQBrowser/6.2 TBS/${DEFAULT_ANDROID_TBS_VERSION}`,
    ),
  );

  const info = profile.deviceInfo('0123456789abcdef0123456789abcdef');
  assert.ok(info.includes(`m=${profile.model}`));
  assert.ok(info.includes(`o=${profile.androidVersion}`));
  assert.ok(info.includes(`a=${profile.apiLevel}`));
  assert.ok(info.includes(`f=${profile.manufacturer}`));
  assert.ok(info.includes(`p=${profile.screenWidth}*${profile.screenHeight}`));
  assert.ok(info.includes('n=wifi'));
});

test('Android 画像支持显式覆盖、参数校验以及全局默认绑定与重置', () => {
  assert.throws(() => createAndroidIdentityProfile({ model: 'Bad(Model)' }), RangeError);
  assert.throws(() => createAndroidIdentityProfile({ buildId: 'bad build' }), RangeError);
  assert.throws(() => createAndroidIdentityProfile({ chromeVersion: '121' }), RangeError);
  assert.throws(() => createAndroidIdentityProfile({ apiLevel: 0 }), RangeError);

  const custom = createAndroidIdentityProfile({
    model: 'TEST-DEV-1',
    manufacturer: 'TestOEM',
    androidVersion: '14',
    buildId: 'UQ1A.240205.002',
    screenWidth: 1200,
    screenHeight: 2670,
    qqVersion: '9.4.0',
  });
  assert.equal(custom.apiLevel, 34);
  assert.ok(custom.dalvikUa.includes('Android 14; TEST-DEV-1 Build/UQ1A.240205.002'));
  assert.ok(custom.webviewUa.includes('Android 14; TEST-DEV-1 Build/UQ1A.240205.002; wv'));
  assert.ok(custom.dalvikUa.includes('QQ/9.4.0.0'));
  assert.ok(custom.deviceInfo('deadbeef').includes('m=TEST-DEV-1&o=14&a=34'));
  assert.ok(custom.deviceInfo('deadbeef').includes('f=TestOEM'));

  const initial = getDefaultAndroidIdentity();
  try {
    setDefaultAndroidIdentity(custom);
    assert.equal(getDefaultAndroidIdentity(), custom);

    const bound = bindDefaultAndroidIdentity('30003');
    assert.equal(getDefaultAndroidIdentity(), bound);
    assert.equal(bound.seed, '30003');
    assert.equal(bound.model, createAndroidIdentityProfile({ seed: '30003' }).model);

    const reset = bindDefaultAndroidIdentity(null);
    assert.equal(reset, initial);
    assert.equal(getDefaultAndroidIdentity(), initial);
  } finally {
    setDefaultAndroidIdentity(null);
  }
});

test('8 个手 Q Android CGI 模块全部收敛到单源 Android 画像且保留 Dalvik/WebView 形态', async (t) => {
  const custom = createAndroidIdentityProfile({
    seed: '99887766',
    model: 'V2309A',
    manufacturer: 'vivo',
    androidVersion: '14',
    buildId: 'UP1A.231005.007',
    screenWidth: 1260,
    screenHeight: 2800,
  });
  const cred = { uin: '10001', skey: 'synthetic-skey', pskey: 'synthetic-pskey' };
  const calls: Array<{ url: string; ua: string; body?: string }> = [];

  t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === 'string' ? init.body : undefined;
    calls.push({ url, ua: headers.get('user-agent') ?? '', body });

    if (url.includes('GetNewStyleAppUsing')) {
      return Response.json({ retCode: 0, response: { apps: {} } });
    }
    if (url.includes('GetItemLikeRank')) {
      return Response.json({ retCode: 0, response: { items: [] } });
    }
    if (url.includes('gxhCommSearchV2')) {
      return Response.json({ retCode: 0, response: { results: [], displayNum: 0 } });
    }
    if (url.includes('GetHomePageExtraInfo')) {
      return Response.json({ wishList: [], crowdRecomList: [], tabList: [], crowdTab: '' });
    }
    if (url.includes('queryUserInfo')) {
      return Response.json({ code: 0, data: { isVip: false } });
    }
    if (url.includes('aioDressPage')) {
      return new Response(
        '<script>window.__INITIAL_ASYNCDATA__ = {"targetUin":"20002","rawUsingList":[]};(function(){})()</script>',
      );
    }
    if (url.includes('friends_mutualmark')) {
      return Response.json({ retcode: 0, data: { category_list: [] } });
    }
    if (url.includes('srf-cgi-node')) {
      return Response.json({ ret: 0, data: { rsp: { iRet: 0 } } });
    }
    if (url.includes('GetActivityPage')) {
      return Response.json({
        profile: null,
        step_module: null,
        smart_device_summaries: [],
        activity_record_modules: [],
      });
    }
    throw new Error(`unexpected url: ${url}`);
  });

  try {
    setDefaultAndroidIdentity(custom);
    await getSelfDress(cred);
    await getDressRank(cred, { appId: DressAppId.Bubble });
    await searchDress(cred, { appId: DressAppId.Bubble, keyword: '猫' });
    await fetchGiftMallHomePageExtraInfo(cred, 20002);
    await fetchVipInfo(cred);
    await getFriendDress(cred, '20002');
    await getFriendMutualMark(cred, '20002');
    await setCustomDeviceName(cred, { uin: '10001', description: '在线', modelShow: 'X100' });
    await getYundongActivityPage(cred, { targetUin: '10001', date: '20261229' });
  } finally {
    setDefaultAndroidIdentity(null);
  }

  assert.equal(calls.length, 9);
  // Dalvik 端点（9.3.75）
  assert.equal(calls[0]!.ua, custom.dalvikUa);
  assert.equal(JSON.parse(calls[0]!.body!).req.loginInfo.qqVer, DEFAULT_ANDROID_QQ_VERSION);
  assert.equal(calls[1]!.ua, custom.dalvikUa);
  assert.equal(calls[2]!.ua, custom.dalvikUa);
  assert.equal(JSON.parse(calls[2]!.body!).req.stLogin.sClientVer, DEFAULT_ANDROID_QQ_VERSION);
  assert.equal(calls[3]!.ua, custom.dalvikUa);

  // WebView 端点（9.3.75 + Chrome/121 + TBS/047941）
  assert.equal(calls[4]!.ua, custom.webviewUa);
  assert.equal(calls[5]!.ua, custom.webviewUa);
  assert.equal(calls[6]!.ua, custom.webviewUa);
  assert.equal(new URL(calls[6]!.url).searchParams.get('version'), DEFAULT_ANDROID_QQ_VERSION);
  assert.equal(calls[7]!.ua, custom.webviewUa);
  const statusArg = JSON.parse(calls[7]!.body!).args[0];
  assert.equal(statusArg.sModel, 'V2309A');
  assert.equal(statusArg.sManu, 'vivo');
  assert.equal(statusArg.sVer, DEFAULT_ANDROID_QQ_VERSION);
  assert.ok(String(statusArg.sDeviceInfo).includes('m=V2309A&o=14&a=34'));
  assert.ok(String(statusArg.sDeviceInfo).includes('f=vivo'));

  // yundong：Dalvik + 保留 9.5.5 正式版（44900 / 17600 / 537415742），机型/Build 来自单源画像
  assert.ok(
    calls[8]!.ua.startsWith('Dalvik/2.1.0 (Linux; U; Android 14; V2309A Build/UP1A.231005.007) '),
  );
  assert.ok(calls[8]!.ua.includes('V1_AND_SQ_9.5.5_17600_YYB_D QQ/9.5.5.44900'));
  assert.ok(calls[8]!.ua.includes('AppId/537415742'));
  assert.doesNotMatch(
    calls[8]!.ua,
    /HDBM_T|2109119BC|TKQ1\.221114\.001|537415280|9\.5\.5\.44795|17558/,
  );
});

test('8 个手 Q Android CGI 源文件不再残留 2109119BC、TKQ1.221114.001、Chrome/150 或 HDBM_T', () => {
  const root = join(import.meta.dirname, '..', 'src', 'web');
  const androidFiles = [
    'self-dress.ts',
    'vip-info.ts',
    'friend-dress.ts',
    'dress-mall.ts',
    'friend-mutualmark.ts',
    'gift-mall-exec.ts',
    'custom-online-status.ts',
    'yundong.ts',
  ];
  for (const file of androidFiles) {
    const source = readFileSync(join(root, file), 'utf8');
    assert.doesNotMatch(source, /2109119BC/, `${file} 不得残留硬编码机型 2109119BC`);
    assert.doesNotMatch(source, /TKQ1\.221114\.001/, `${file} 不得残留硬编码 Build ID`);
    assert.doesNotMatch(source, /Chrome\/150/, `${file} 不得残留异常 Chrome/150`);
    assert.doesNotMatch(source, /HDBM_T/, `${file} 不得残留测试渠道 HDBM_T`);
  }
});
