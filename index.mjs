import manifest from './package.json' with { type: 'json' }
import { readLocalUsage, summarizeUsageRecords, usageLogPath } from './usage-log.mjs'

const PROVIDER = 'step5-airouter'
const API_BASE = 'https://co.air-outer.com/v1'
const SITE_BASE = 'https://co.air-outer.com'
const MODEL_ID = 'step-5'
const EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']
const REQUEST_TIMEOUT = 20_000

function credential(value) {
  const key = String(value ?? '').trim()
  if (!key || key.length > 4096 || /\s/.test(key)) throw new Error('请输入专属 API Key。')
  return key
}

function model() {
  return {
    name: 'Step 5',
    reasoning: true,
    attachment: true,
    modalities: { input: ['text', 'image', 'video'], output: ['text'] },
    limit: { context: 1_000_000, output: 64_000 },
    variants: Object.fromEntries(EFFORTS.map((effort) => [effort, { reasoningEffort: effort }])),
    tool_call: true,
  }
}

function declaredModels() {
  return { [MODEL_ID]: model() }
}

function timeout(signal) {
  return signal ? AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT)]) : AbortSignal.timeout(REQUEST_TIMEOUT)
}

async function request(path, key, options = {}) {
  const response = await (options.fetch ?? globalThis.fetch)(new URL(path, SITE_BASE), {
    headers: { Accept: 'application/json', Authorization: `Bearer ${credential(key)}` },
    signal: timeout(options.signal),
  })
  const text = await response.text()
  let payload
  try { payload = JSON.parse(text) } catch { /* HTML error pages are not account data. */ }
  if (!response.ok || payload?.success === false) {
    const error = new Error(`Step 5 接口返回 HTTP ${response.status}。`)
    error.status = response.status
    throw error
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    const error = new Error('Step 5 接口没有返回有效的 JSON 账号数据。')
    error.status = response.status
    throw error
  }
  return payload
}

function finiteAmount(value) {
  if (typeof value !== 'number' && !(typeof value === 'string' && value.trim())) return undefined
  const number = Number(value)
  return Number.isFinite(number) && number >= 0 ? number : undefined
}

function usd(value) {
  return Math.round((value + Number.EPSILON) * 100) / 100
}

function money(value) {
  return `$${usd(value).toFixed(2)}`
}

function localUsageWindow(summary) {
  return {
    name: '本地 API 用量',
    amount: Math.round(summary.cost * 1e6) / 1e6,
    unit: 'USD',
    display: `经 Magpie 已用 $${summary.cost.toFixed(6)} · ${summary.calls} 次实际调用`,
    aside: true,
  }
}

function serverSpendWindow(spent) {
  return {
    name: '服务端累计消耗',
    amount: spent,
    unit: 'USD',
    display: `服务端返回累计消耗 ${money(spent)}`,
    aside: true,
  }
}

function quotaRate(payload) {
  const candidates = [payload.quota_per_unit, payload.data?.quota_per_unit]
  for (const value of candidates) {
    const rate = finiteAmount(value)
    if (rate > 0) return rate
  }
  return 500_000
}

function balanceFromUser(payload, rate = 500_000) {
  const data = payload?.data
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('账号接口没有返回余额字段。')
  if (data.quota == null || data.used_quota == null) throw new Error('账号接口没有返回余额字段。')
  const remaining = finiteAmount(data.quota)
  const spent = finiteAmount(data.used_quota)
  if (remaining === undefined || spent === undefined) throw new Error('账号接口返回了无效的余额数值。')
  const divisors = [...new Set([rate, 1].filter((value) => value > 0))]
  const balances = divisors.map((divisor) => {
    const left = remaining / divisor
    const used = spent / divisor
    const total = left + used
    const usedPercent = total > 0 ? Math.min(100, Math.max(0, used / total * 100)) : 0
    return {
      user: data.username || data.display_name || undefined,
      balance: money(left),
      signIn: 'kept',
      windows: [{
        name: '余额',
        used: Math.round(usedPercent * 10) / 10,
        remaining: Math.round((100 - usedPercent) * 10) / 10,
        amount: usd(used),
        limit: usd(total),
        unit: 'USD',
        display: `剩余 ${money(left)} · 已用 ${money(used)}`,
      }],
    }
  })
  return balances[0]
}

function balanceFromDirect(payload) {
  const data = payload?.data ?? payload
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('钱包接口没有返回余额字段。')
  const left = ['balance', 'balance_usd', 'available_usd', 'remaining_usd', 'credit_remaining']
    .map((key) => finiteAmount(data[key])).find((value) => value !== undefined)
  if (left === undefined) throw new Error('钱包接口没有返回余额字段。')
  const hardLimit = ['hard_limit_usd', 'limit_usd', 'total_granted'].map((key) => finiteAmount(data[key])).find((value) => value !== undefined)
  const spentValue = ['used_usd', 'spent_usd', 'total_used'].map((key) => finiteAmount(data[key])).find((value) => value !== undefined)
  const spent = spentValue ?? (hardLimit !== undefined ? Math.max(0, hardLimit - left) : 0)
  const total = hardLimit ?? left + spent
  const usedPercent = total > 0 ? Math.min(100, spent / total * 100) : 0
  return {
    balance: money(left),
    signIn: 'kept',
    windows: [{
      name: '余额',
      used: Math.round(usedPercent * 10) / 10,
      remaining: Math.round((100 - usedPercent) * 10) / 10,
      amount: usd(spent),
      limit: usd(total),
      unit: 'USD',
      display: `剩余 ${money(left)}${spentValue !== undefined || hardLimit !== undefined ? ` · 已用 ${money(spent)}` : ''}`,
    }],
  }
}

function spendFrom(payload) {
  const data = payload?.data ?? payload
  const spent = finiteAmount(data?.total_usage)
  if (spent === undefined) throw new Error('用量接口没有返回累计消耗。')
  return usd(spent / 100)
}

async function usage(getAuth, _provider, context = {}) {
  const auth = await getAuth()
  if (!auth) return { windows: [] }
  const key = credential(auth.key)
  let local
  let localError
  try {
    local = await (context.readLocalUsage ?? readLocalUsage)(PROVIDER)
  } catch (error) {
    localError = error
    local = { calls: 0, cost: 0 }
  }
  const localWindow = localUsageWindow(local)
  if (localError) localWindow.display = '本地用量日志暂不可读，请稍后刷新'
  if (localError) console.warn('Air Outer 无法读取 Magpie 本地用量日志：', localError?.message ?? localError)
  const options = { fetch: context.fetch, signal: context.signal }
  try {
    const payload = await request('/api/user/self', key, options)
    const card = balanceFromUser(payload, quotaRate(payload))
    card.windows.push(localWindow)
    return card
  } catch (balanceError) {
    for (const path of ['/v1/wallet', '/v1/dashboard/billing/subscription']) {
      try {
        const card = balanceFromDirect(await request(path, key, options))
        card.windows.push(localWindow)
        return card
      } catch { /* Try the next documented account shape. */ }
    }
    try {
      const spent = spendFrom(await request('/v1/dashboard/billing/usage', key, options))
      return {
        error: '服务端余额暂不可读，本地用量不代表完整历史账单。',
        signIn: 'kept',
        windows: [serverSpendWindow(spent), localWindow],
      }
    } catch {
      return {
        error: '服务端余额暂不可读，本地金额仅统计经过 Magpie 的调用。',
        signIn: 'kept',
        windows: [localWindow],
      }
    }
  }
}

async function Step5Plugin() {
  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      cfg.provider[PROVIDER] = {
        name: 'Air Outer',
        npm: '@ai-sdk/openai-compatible',
        api: API_BASE,
        quotaPerUnit: 500_000,
        models: declaredModels(),
      }
    },
    provider: {
      id: PROVIDER,
      models: async (_provider, { auth, signal } = {}) => {
        const payload = await request('/v1/models', credential(auth?.key), { signal })
        if (!Array.isArray(payload.data) || !payload.data.some((entry) => entry?.id === MODEL_ID)) {
          throw new Error('此 API Key 的模型列表没有 step-5，请检查专属 Key 和接口。')
        }
        return declaredModels()
      },
    },
    auth: {
      provider: PROVIDER,
      icon: manifest.magpie.icon,
      maxConcurrency: 2,
      methods: [{
        type: 'api',
        label: '专属 API Key',
        keyless: true,
        prompts: [{
          key: 'apiKey',
          message: 'API Key',
          type: 'password',
          placeholder: '粘贴你的专属 API Key',
          validate: (value) => {
            try { credential(value) } catch (error) { return error.message }
          },
        }],
        authorize: async (inputs = {}, options = {}) => {
          try {
            const key = credential(inputs.apiKey)
            const payload = await request('/v1/models', key, { signal: options.signal })
            if (!Array.isArray(payload.data) || !payload.data.some((entry) => entry?.id === MODEL_ID)) {
              throw new Error('此 API Key 的模型列表没有 step-5，请检查专属 Key 和接口。')
            }
            return { type: 'success', key, metadata: {} }
          } catch (error) {
            return { type: 'failed', error: error?.message ?? String(error) }
          }
        },
      }],
      loader: async (getAuth) => ({ baseURL: API_BASE, apiKey: credential((await getAuth())?.key) }),
      usage,
    },
  }
}

export default Step5Plugin
export const testing = { balanceFromDirect, balanceFromUser, credential, declaredModels, localUsageWindow, money, quotaRate, readLocalUsage, spendFrom, summarizeUsageRecords, usage, usageLogPath }
