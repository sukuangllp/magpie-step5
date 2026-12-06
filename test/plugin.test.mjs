import assert from 'node:assert/strict'
import test from 'node:test'
import plugin, { testing } from '../index.mjs'

const { balanceFromUser, credential, declaredModels, localUsageWindow, quotaRate, readLocalUsage, spendFrom, summarizeUsageRecords, usage, usageLogPath } = testing
const userResponse = { success: true, data: { username: 'account', quota: 100_000_000, used_quota: 25_000_000 } }
const noLocalUsage = async () => ({ calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 })
const localUsage = async () => ({ calls: 2, input: 500_000, output: 100_000, cacheRead: 100_000, cacheWrite: 0, cost: 0.78 })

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
  const card = await usage(async () => ({ key: 'secret-key' }), null, { readLocalUsage: localUsage, fetch: async (url) => {
    calls.push(String(url))
    return { ok: true, status: 200, text: async () => JSON.stringify(userResponse) }
  } })
  assert.equal(card.balance, '$200.00')
  assert.deepEqual(calls, ['https://co.air-outer.com/api/user/self'])
  assert.equal(card.windows.length, 2)
  assert.equal(card.windows[1].display, '经 Magpie 已用 $0.780000 · 2 次实际调用')
})

test('usage accepts a recognized wallet response', async () => {
  const card = await usage(async () => ({ key: 'secret-key' }), null, { readLocalUsage: noLocalUsage, fetch: async (url) => {
    const payload = String(url).endsWith('/v1/wallet') ? { balance_usd: '19.25' } : { error: 'not found' }
    return { ok: true, status: String(url).endsWith('/v1/wallet') ? 200 : 404, text: async () => JSON.stringify(payload) }
  } })
  assert.equal(card.balance, '$19.25')
  assert.equal(card.windows[0].display, '剩余 $19.25')
  assert.equal(card.windows[1].name, '本地 API 用量')
})

test('spend-only responses are identified rather than shown as a remaining balance', async () => {
  const card = await usage(async () => ({ key: 'secret-key' }), null, { readLocalUsage: localUsage, fetch: async (url) => {
    const usageURL = String(url).endsWith('/v1/dashboard/billing/usage')
    return { ok: usageURL, status: usageURL ? 200 : 404, text: async () => JSON.stringify(usageURL ? { total_usage: 500 } : {}) }
  } })
  assert.match(card.error, /服务端余额暂不可读/)
  assert.doesNotMatch(card.error, /secret-key/)
  assert.deepEqual(card.windows.map((window) => window.display), ['服务端返回累计消耗 $5.00', '经 Magpie 已用 $0.780000 · 2 次实际调用'])
})

test('unavailable account data still displays a local spending card', async () => {
  const card = await usage(async () => ({ key: 'secret-key' }), null, { readLocalUsage: localUsage, fetch: async () => ({ ok: false, status: 404, text: async () => '<html>offline</html>' }) })
  assert.match(card.error, /服务端余额暂不可读/)
  assert.doesNotMatch(card.error, /secret-key/)
  assert.equal(card.signIn, 'kept')
  assert.equal(card.windows.length, 1)
  assert.equal(card.windows[0].amount, 0.78)
  assert.equal(card.windows[0].unit, 'USD')
  assert.equal(card.windows[0].used, undefined)
  assert.equal(card.windows[0].limit, undefined)
  const parsed = JSON.parse(JSON.stringify(card))
  assert.equal(parsed.error.length < 180, true)
  assert.throws(() => credential(' \n '))
})

test('local usage totals Magpie rates and excludes other providers, failures, and connection probes', () => {
  const records = [
    { provider: 'step5-airouter', status: 200, kind: 'chat', in: 500_000, out: 100_000, cache_read: 100_000, cache_write: 1_000_000 },
    { provider: 'step5-airouter', status: 200, in: 1_000_000, out: 1_000_000, cache_read: 1_000_000, cache_write: 0 },
    { provider: 'step5-airouter', status: 200, kind: 'provider_test', in: 100, out: 100 },
    { provider: 'step5-airouter', status: 429, in: 1000, out: 1000 },
    { provider: 'other', status: 200, in: 1000, out: 1000 },
    { provider: 'step5-airouter', status: 200, in: -1, out: Infinity, cache_read: null },
  ]
  const summary = summarizeUsageRecords(records.map((record) => JSON.stringify(record)).concat(['not json', '']), 'step5-airouter')
  assert.deepEqual({ ...summary, cost: undefined }, { calls: 3, input: 1_500_000, output: 1_100_000, cacheRead: 1_100_000, cacheWrite: 1_000_000, cost: undefined })
  assert.ok(Math.abs(summary.cost - 4.58) < 1e-12)
  const window = localUsageWindow(summary)
  assert.equal(window.amount, 4.58)
  assert.equal(window.display, '经 Magpie 已用 $4.580000 · 3 次实际调用')
})

test('local usage streams the log and accepts a missing log as zero usage', async () => {
  const record = JSON.stringify({ provider: 'step5-airouter', status: 200, kind: 'chat', in: 1_000_000, out: 1_000_000, cache_read: 1_000_000, cache_write: 100 })
  const { Readable } = await import('node:stream')
  const summary = await readLocalUsage('step5-airouter', { createReadStream: () => Readable.from([record, '\n']) })
  assert.ok(Math.abs(summary.cost - 3.8) < 1e-12)
  const missing = await readLocalUsage('step5-airouter', { path: '/definitely/no/such/magpie-step5-usage.jsonl' })
  assert.deepEqual(missing, { calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 })
})

test('local usage follows XDG_CONFIG_HOME instead of assuming a machine path', () => {
  assert.equal(usageLogPath({ XDG_CONFIG_HOME: '/custom/config' }), '/custom/config/magpie/usage.jsonl')
  assert.equal(usageLogPath({}), `${process.env.HOME}/.config/magpie/usage.jsonl`)
})

test('a local log failure does not hide real balance or become zero usage', async () => {
  const card = await usage(async () => ({ key: 'secret-key' }), null, {
    readLocalUsage: async () => { throw new Error('unreadable log') },
    fetch: async () => ({ ok: true, status: 200, text: async () => JSON.stringify(userResponse) }),
  })
  assert.equal(card.balance, '$200.00')
  assert.equal(card.windows[1].display, '本地用量日志暂不可读，请稍后刷新')
  assert.equal(card.windows[1].amount, 0)
})

test('the no-auth card does not read logs or call the account API', async () => {
  const card = await usage(async () => null, null, {
    readLocalUsage: async () => { throw new Error('must not read') },
    fetch: async () => { throw new Error('must not fetch') },
  })
  assert.deepEqual(card, { windows: [] })
})
