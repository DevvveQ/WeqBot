import assert from 'node:assert/strict';
import test from 'node:test';
import { webRequestText } from '../src/web/http';

test('HTTP 429 即使未指定 Retry-After 也不自动重放', async (t) => {
  const fetch = t.mock.method(
    globalThis,
    'fetch',
    async () => new Response('busy', { status: 429 }),
  );
  await assert.rejects(
    webRequestText('https://fixture.invalid/read', {
      cookie: '',
      retry: { maxAttempts: 2, baseDelayMs: 0, maxDelayMs: 1 },
    }),
    { kind: 'rate-limit', retryable: false },
  );
  assert.equal(fetch.mock.callCount(), 1);
});

import { getFriendDress } from '../src/web/friend-dress';
import { getSelfDress } from '../src/web/self-dress';
import { getFriendMutualMark } from '../src/web/friend-mutualmark';
import { fetchVipInfo } from '../src/web/vip-info';

test('装扮、互动标识和会员即使遇到短暂错误也不在后台自动重放', async (t) => {
  const cred = { uin: '10001', skey: '', pskey: '' };
  const fetch = t.mock.method(
    globalThis,
    'fetch',
    async () => new Response('busy', { status: 503 }),
  );
  const reads = [
    () => getFriendDress(cred, '10002'),
    () => getSelfDress(cred),
    () => getFriendMutualMark(cred, '10002'),
    () => fetchVipInfo(cred),
  ];
  const results = await Promise.allSettled(reads.map((fn) => fn()));
  assert.deepEqual(
    results.map((r) => r.status),
    ['rejected', 'rejected', 'rejected', 'rejected'],
  );
  assert.equal(fetch.mock.callCount(), 4);
});
