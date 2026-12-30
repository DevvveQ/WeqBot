import assert from 'node:assert/strict';
import { ECDH, generateKeyPairSync, sign } from 'node:crypto';
import test from 'node:test';
import { verifyManifestSig } from './verify-release-manifest.mjs';

test('verifyManifestSig 接受原始字节的 Buffer 与文本读取得到的 string', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const { x, y } = publicKey.export({ format: 'jwk' });
  const pubHex = ECDH.convertKey(
    Buffer.concat([Buffer.from([4]), Buffer.from(x, 'base64url'), Buffer.from(y, 'base64url')]),
    'prime256v1',
    undefined,
    undefined,
    'compressed',
  ).toString('hex');
  const raw = Buffer.from('{"tag":"nt-helper-test","commit":"abc"}\n');
  const signature = sign(
    'sha256',
    Buffer.concat([Buffer.from('NBP-MANIFEST-SIG-V1:', 'utf8'), raw]),
    { key: privateKey, dsaEncoding: 'ieee-p1363' },
  ).toString('hex');
  const sigText = `nbp-manifest-sig-v1:${pubHex}:${signature}\n`;

  assert.equal(verifyManifestSig(raw, sigText, pubHex), true);
  // 远端 fetch-native 的 readBody 返回 UTF-8 文本，签名校验不能因此静默失败。
  assert.equal(verifyManifestSig(raw.toString('utf8'), sigText, pubHex), true);
  assert.equal(verifyManifestSig(`${raw.toString('utf8')}\n`, sigText, pubHex), false);
});
