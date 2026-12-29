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
  createClientIdentityProfile,
  DEFAULT_ACCEPT_ENCODING,
  DEFAULT_CHROME_VERSION,
  getDefaultClientIdentity,
  setDefaultClientIdentity,
} from '../src/web/client-identity';
import { webRequestText } from '../src/web/http';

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
