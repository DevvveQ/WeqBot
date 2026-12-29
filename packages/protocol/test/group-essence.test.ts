import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { computeBkn, WebAuthError } from '../src/web/credential';
import { getGroupEssencePage } from '../src/web/group-essence';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

test('缺省 skey 时用 p_skey 计算 bkn，并在无 p_skey 时回退 skey', async () => {
  const urls: string[] = [];
  globalThis.fetch = (async (url: string | URL) => {
    urls.push(String(url));
    return new Response(JSON.stringify({ retcode: 0, data: { is_end: true, msg_list: [] } }));
  }) as typeof fetch;

  await getGroupEssencePage({ uin: '10001', skey: '', pskey: 'synthetic-qun-pskey' }, '123456');
  await getGroupEssencePage({ uin: '10001', skey: 'synthetic-skey', pskey: '' }, '123456');

  assert.equal(
    new URL(urls[0]!).searchParams.get('bkn'),
    String(computeBkn('synthetic-qun-pskey')),
  );
  assert.equal(new URL(urls[1]!).searchParams.get('bkn'), String(computeBkn('synthetic-skey')));
});

test('retcode=41 抛出 WebAuthError 并保留 retmsg，普通业务错误抛 Error', async () => {
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({ retcode: 41, retmsg: 'ptlogin verify fail[filter].' }),
    )) as typeof fetch;

  await assert.rejects(
    () => getGroupEssencePage({ uin: '10001', skey: '', pskey: 'synthetic-pskey' }, '123456'),
    (error: unknown) =>
      error instanceof WebAuthError &&
      error.code === 41 &&
      /返回码 41：ptlogin verify fail\[filter\]\./.test(error.message),
  );

  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ retcode: 10002, retmsg: 'no permission' }))) as typeof fetch;

  await assert.rejects(
    () => getGroupEssencePage({ uin: '10001', skey: '', pskey: 'synthetic-pskey' }, '123456'),
    (error: unknown) =>
      !(error instanceof WebAuthError) &&
      error instanceof Error &&
      /返回码 10002：no permission/.test(error.message),
  );
});
