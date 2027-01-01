/**
 * 表情商城 OneBot action。
 *
 * 只验结构性契约：能力缺失不注册、参数校验、写标记与透传。
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { ActionRegistry, type ActionContext } from '../src/action-registry';
import { ALL_ACTIONS, registerActions } from '../src/actions';
import type { OneBotBackend } from '../src/backend';

function makeBackend(overrides: Partial<OneBotBackend> = {}): OneBotBackend {
  return {
    getLoginInfo: async () => ({ userId: 10001, nickname: 'bot' }),
    sendGroupMessage: async () => ({ sequence: 1 }),
    sendPrivateMessage: async () => ({ sequence: 2 }),
    recall: async () => {},
    ...overrides,
  };
}

function ctx(backend: OneBotBackend): ActionContext {
  return {
    selfId: 10001,
    backend,
    messageFormat: 'array',
    startedAt: Date.now(),
    internSentMessageId: () => 42,
    resolveMessageMeta: () => null,
    resolveMessageEvent: () => null,
    internMessageEvent: () => 43,
    findLatestMessageAnchor: () => null,
  };
}

test('表情商城能力缺失时不注册', () => {
  const registry = new ActionRegistry();
  const { skipped } = registerActions(registry, makeBackend());
  for (const name of ['get_emoji_mall_items', 'add_emoji_mall_pack']) {
    assert.ok(skipped.includes(name), `${name} 应被跳过`);
    assert.equal(registry.has(name), false);
  }
});

test('只注册已实现的能力，参数原样透传', async () => {
  const calls: unknown[] = [];
  const backend = makeBackend({
    accountWeb: {
      getSelfDress: async () => ({}),
      getVipInfo: async () => ({}),
      getSpecialCare: async () => [],
      getFriendDress: async () => ({}),
      getFriendMutualMark: async () => ({}),
      getDressRank: async () => [],
      searchDress: async () => ({ items: [], total: 0 }),
      getEmojiMallItems: async (itemIds) => {
        calls.push(['items', itemIds]);
        return [];
      },
      addEmojiMallPack: async (itemId) => {
        calls.push(['add', itemId]);
        return { ok: true, itemId };
      },
    },
  });
  const registry = new ActionRegistry();
  const { registered } = registerActions(registry, backend);
  assert.ok(registered.includes('get_emoji_mall_items'));
  assert.ok(registered.includes('add_emoji_mall_pack'));

  await registry.call('get_emoji_mall_items', { item_ids: [250222, 250223] }, ctx(backend));
  assert.deepEqual(calls[0], ['items', [250222, 250223]]);

  await registry.call('add_emoji_mall_pack', { item_id: 250222 }, ctx(backend));
  assert.deepEqual(calls[1], ['add', 250222]);
});

test('参数非法返回 1400：item_ids 必须是非空正整数数组、item_id 必须是正整数', async () => {
  const backend = makeBackend({
    accountWeb: {
      getSelfDress: async () => ({}),
      getVipInfo: async () => ({}),
      getSpecialCare: async () => [],
      getFriendDress: async () => ({}),
      getFriendMutualMark: async () => ({}),
      getDressRank: async () => [],
      searchDress: async () => ({ items: [], total: 0 }),
      getEmojiMallItems: async () => [],
      addEmojiMallPack: async () => ({ ok: true }),
    },
  });
  const registry = new ActionRegistry();
  registerActions(registry, backend);

  for (const params of [{}, { item_ids: [] }, { item_ids: [0] }, { item_ids: '250222' }]) {
    const response = await registry.call('get_emoji_mall_items', params, ctx(backend));
    assert.equal(response.retcode, 1400);
  }
  for (const params of [{}, { item_id: 0 }, { item_id: '250222' }]) {
    const response = await registry.call('add_emoji_mall_pack', params, ctx(backend));
    assert.equal(response.retcode, 1400);
  }
});

test('add_emoji_mall_pack 标记为写操作，get_emoji_mall_items 为读操作', () => {
  const add = ALL_ACTIONS.find((entry) => entry.definition.name === 'add_emoji_mall_pack');
  const get = ALL_ACTIONS.find((entry) => entry.definition.name === 'get_emoji_mall_items');
  assert.equal(add?.definition.write, true);
  assert.equal(get?.definition.write, false);
});
