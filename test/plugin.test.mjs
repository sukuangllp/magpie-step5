import assert from 'node:assert/strict'
import test from 'node:test'
import plugin, { testing } from '../index.mjs'

const { balanceFromUser, credential, declaredModels, quotaRate, spendFrom, usage } = testing
const userResponse = { success: true, data: { username: 'account', quota: 100_000_000, used_quota: 25_000_000 } }

test('the plugin declares one Step 5 model and no other provider', async () => {
  const hooks = await plugin()
  assert.deepEqual(Object.keys(declaredModels()), ['step-5'])
  assert.deepEqual(declaredModels()['step-5'].limit, { context: 1_000_000, output: 64_000 })
  assert.deepEqual(declaredModels()['step-5'].modalities.input, ['text', 'image', 'video'])
  assert.deepEqual(Object.keys(declaredModels()['step-5'].variants), ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
  const cfg = { provider: { untouched: { api: 'https://example.invalid' } } }
  await hooks.config(cfg)
  assert.equal(cfg.provider['step5-airouter'].name, 'Air Outer')
  assert.equal(cfg.provider['step5-airouter'].api, 'https://co.air-outer.com/v1')
  assert.equal(cfg.provider.untouched.api, 'https://example.invalid')
  assert.equal(hooks.auth.provider, 'step5-airouter')
  assert.deepEqual(hooks.auth.methods[0].prompts.map((prompt) => prompt.key), ['apiKey'])
  assert.match(hooks.auth.methods[0].prompts[0].validate(''), /API Key/)
})

test('sign-in validates the fixed model and returns the key only to Magpie', async (context) => {
  const calls = []
  context.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push({ url: String(url), auth: init.headers.Authorization })
    return { ok: true, status: 200, text: async () => JSON.stringify({ data: [{ id: 'step-5' }, { id: 'other' }] }) }
  })
  const hooks = await plugin()
  assert.deepEqual(await hooks.auth.methods[0].authorize({ apiKey: 'test-key' }), { type: 'success', key: 'test-key', metadata: {} })
  assert.deepEqual(calls, [{ url: 'https://co.air-outer.com/v1/models', auth: 'Bearer test-key' }])
  assert.equal((await hooks.auth.loader(async () => ({ key: 'test-key' }))).apiKey, 'test-key')
})

test('sign-in refuses empty keys and accounts without Step 5 without exposing secrets', async (context) => {
  const hooks = await plugin()
  assert.equal((await hooks.auth.methods[0].authorize({})).type, 'failed')
  context.mock.method(globalThis, 'fetch', async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ data: [] }) }))
  const result = await hooks.auth.methods[0].authorize({ apiKey: 'secret-key' })
  assert.equal(result.type, 'failed')
  assert.doesNotMatch(result.error, /secret-key/)
})

test('the native card maps actual remaining and cumulative spend', () => {
  const card = balanceFromUser(userResponse)
  assert.equal(card.balance, '$200.00')
  assert.equal(card.windows[0].used, 20)
  assert.equal(card.windows[0].remaining, 80)
  assert.deepEqual([card.windows[0].amount, card.windows[0].limit], [50, 250])
  assert.equal(card.windows[0].display, '剩余 $200.00 · 已用 $50.00')
  assert.equal(card.signIn, 'kept')
  assert.equal(quotaRate({ quota_per_unit: 1_000_000 }), 1_000_000)
  assert.equal(balanceFromUser(userResponse, 1_000_000).balance, '$100.00')
})

test('balance is never inferred from spend alone', () => {
  assert.equal(spendFrom({ total_usage: 1250 }), 12.5)
  for (const payload of [{ data: { quota: 0 } }, { data: { quota: -1, used_quota: 0 } }, { data: null }, {}]) {
    assert.throws(() => balanceFromUser(payload))
  }
})

test('usage prefers real account balance and does not call unrelated endpoints after success', async () => {
  const calls = []
  const card = await usage(async () => ({ key: 'secret-key' }), null, { fetch: async (url) => {
    calls.push(String(url))
    return { ok: true, status: 200, text: async () => JSON.stringify(userResponse) }
  } })
  assert.equal(card.balance, '$200.00')
  assert.deepEqual(calls, ['https://co.air-outer.com/api/user/self'])
})

test('usage accepts a recognized wallet response', async () => {
  const card = await usage(async () => ({ key: 'secret-key' }), null, { fetch: async (url) => {
    const payload = String(url).endsWith('/v1/wallet') ? { balance_usd: '19.25' } : { error: 'not found' }
    return { ok: true, status: String(url).endsWith('/v1/wallet') ? 200 : 404, text: async () => JSON.stringify(payload) }
  } })
  assert.equal(card.balance, '$19.25')
  assert.equal(card.windows[0].display, '剩余 $19.25')
})

test('spend-only responses are identified rather than shown as a remaining balance', async () => {
  const card = await usage(async () => ({ key: 'secret-key' }), null, { fetch: async (url) => {
    const usageURL = String(url).endsWith('/v1/dashboard/billing/usage')
    return { ok: usageURL, status: usageURL ? 200 : 404, text: async () => JSON.stringify(usageURL ? { total_usage: 500 } : {}) }
  } })
  assert.match(card.error, /累计消耗 \$5\.00/)
  assert.match(card.error, /剩余余额暂不可读/)
  assert.doesNotMatch(card.error, /secret-key/)
  assert.deepEqual(card.windows, [])
})

test('unavailable account data produces a bounded, secret-free error', async () => {
  const card = await usage(async () => ({ key: 'secret-key' }), null, { fetch: async () => ({ ok: false, status: 503, text: async () => '<html>offline</html>' }) })
  assert.match(card.error, /暂时无法查询余额/)
  assert.doesNotMatch(card.error, /secret-key/)
  assert.deepEqual(card.windows, [])
  const parsed = JSON.parse(JSON.stringify(card))
  assert.equal(parsed.error.length < 180, true)
  assert.throws(() => credential(' \n '))
})
