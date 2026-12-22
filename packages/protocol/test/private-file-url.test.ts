import assert from 'node:assert/strict';
import test from 'node:test';
import { GetPrivateFileUrl } from '../src/oidb/group-file/get-file-url';
import { decode, encode } from '../src/protobuf';

test('GetPrivateFileUrl prefers HTTPS domain and port from tags 90/80, strips /asn.com, and appends isthumb=0', () => {
  const raw = encode(GetPrivateFileUrl.respSchema, {
    body: {
      result: {
        server: '27.44.121.232',
        port: 80,
        url: '/asn.com/qqdownloadftnv5?ver=1&rkey=abc%2Bdef',
        httpsPort: 443,
        httpsDomain: 'grouptalk.c2c.qq.com',
      },
    },
  });
  const decoded = decode(GetPrivateFileUrl.respSchema, raw);
  assert.equal(
    GetPrivateFileUrl.deserialize(decoded),
    'https://grouptalk.c2c.qq.com/qqdownloadftnv5?ver=1&rkey=abc%2Bdef&isthumb=0',
  );
});

test('GetPrivateFileUrl keeps non-443 HTTPS port and falls back to HTTP when domain is missing or IPv4', () => {
  assert.equal(
    GetPrivateFileUrl.deserialize({
      body: {
        result: {
          server: '27.44.121.232',
          port: 80,
          url: '/asn.com/qqdownloadftnv5?rkey=abc',
          httpsPort: 8443,
          httpsDomain: 'grouptalk.c2c.qq.com',
        },
      },
    }),
    'https://grouptalk.c2c.qq.com:8443/qqdownloadftnv5?rkey=abc&isthumb=0',
  );

  for (const httpsDomain of ['', '27.44.121.232', 'https://grouptalk.c2c.qq.com']) {
    assert.equal(
      GetPrivateFileUrl.deserialize({
        body: {
          result: {
            server: '27.44.121.232',
            port: 80,
            url: '/asn.com/qqdownloadftnv5?rkey=abc&isthumb=0',
            httpsPort: 443,
            httpsDomain,
          },
        },
      }),
      'http://27.44.121.232:80/qqdownloadftnv5?rkey=abc&isthumb=0',
    );
  }
});
