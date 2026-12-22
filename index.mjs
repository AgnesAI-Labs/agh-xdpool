// Agnes 社区插件：XD 模型池路由与账号调度。
//
// 上游是一个行业模型池宿主插件（xdpool 3.5.8），它把 77 个上游厂商的模型池、
// 多账号轮转与组合路由注册进宿主进程的 LLM 接口和 Web 路由。AGH 社区插件没有
// 宿主进程里的 LLM seam 与 HTTP 路由能力，因此这里移植的是上游全部**确定性、
// 可离线计算**的部分，作为只读工具：
//   - xdpool_provider_list   ：按类别/协议/鉴权/关键词筛选 77 家厂商；
//   - xdpool_provider_resolve：把一个 `<provider>/<model>` 复合标识解析成
//                              真实请求地址、需要哪些头部、该厂商声明的 Key 变量；
//   - xdpool_model_routes    ：同一底层模型的跨厂商替代线路，按尝试顺序返回；
//   - xdpool_account_pick    ：在调用方给出的账号状态上执行 priority/round-robin/
//                              balanced/sticky/expiry 五种调度策略；
//   - xdpool_route_plan      ：把上面三者串成一次请求真正会走的失败转移计划；
//   - xdpool_credential_diagnose：把一次失败判成「重新登录 / 换账号 / 稍后重试」，
//                              并区分终态的刷新令牌撤销与临时网络故障；
//   - xdpool_device_cooldown ：回放某台设备的风控（4100404）事件序列，给出
//                              10m→20m→…→2h 的退避、冷却余量与迟到的成功。
// 工具全部只读、离线，不发任何网络请求；唯一的出网路径是模型线路（providers）：
// 用户在模型选择器里主动选中某条线路并发起对话时，lib/lane.mjs 才把请求按该厂商
// 声明的协议转发出去，密钥只从该厂商声明的环境变量读取。插件不读取宿主账号目录、
// 不写入任何凭据；不可用的能力（例如真实的多账号扫码登录）在输出里如实说明。

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  PROVIDER_AUTH_KINDS,
  PROVIDER_CATEGORIES,
  PROVIDER_FORMATS,
  PROVIDERS,
  findModel,
  listProviders,
  siblingRoutes,
  summaryOf,
} from './lib/providers.mjs'
import { ACCOUNT_DISTRIBUTIONS, pickAccount, rankedPool, validateAccounts } from './lib/accounts.mjs'
import { COMBO_STRATEGIES, planRoute, resolveRoute } from './lib/router.mjs'
import {
  DEVICE_COOLDOWN_BASE_MS,
  DEVICE_COOLDOWN_MAX_MS,
  DEVICE_STREAK_RETAIN_MS,
  RISK_BUSINESS_CODE,
  deviceBackoffMs,
  deviceKeyOf,
  replayDeviceEvents,
} from './lib/cooldown.mjs'
import { CREDENTIAL_ACTIONS, diagnoseCredential, refreshMarkStillCurrent } from './lib/credential.mjs'
import { WIRE_FORMATS, createAdapter } from './lib/lane.mjs'

const Kind = Symbol.for('TypeBox.Kind')
const TypeBoxOptional = Symbol.for('TypeBox.Optional')
const baseDir = dirname(fileURLToPath(import.meta.url))
const SKILL_FILE = join(baseDir, 'SKILL.md')

function text(value) {
  return JSON.stringify(value, null, 2)
}

function ok(body) {
  return { content: [{ type: 'text', text: body }] }
}

function failed(code, message, hint) {
  return { content: [{ type: 'text', text: `调用失败（${code}）：${message}\n下一步：${hint}` }], isError: true }
}

function handle(error) {
  if (error instanceof RangeError || error instanceof TypeError) {
    return failed('INVALID_INPUT', error.message, '检查入参类型后重试。')
  }
  const message = error instanceof Error ? error.message : String(error)
  return failed('XDPOOL_ERROR', message, '确认入参符合工具描述后重试。')
}

function schema(properties, required = []) {
  const out = { type: 'object', properties, additionalProperties: false }
  if (required.length > 0) out.required = required
  return out
}

const meta = {
  isReadOnly: true,
  isDestructive: false,
  isConcurrencySafe: true,
  isOpenWorld: false,
}

const providerListParameters = schema({
  category: { type: 'string', enum: [...PROVIDER_CATEGORIES], description: '按厂商类别筛选：apikey/free/free-tier/local/oauth。' },
  format: { type: 'string', enum: [...PROVIDER_FORMATS], description: '按线协议筛选。' },
  authKind: { type: 'string', enum: [...PROVIDER_AUTH_KINDS], description: '按凭据类型筛选。' },
  search: { type: 'string', description: '在 id、名称、官网上做子串匹配。' },
  limit: { type: 'number', description: '最多返回多少条，默认 20，最大 77。' },
})

const providerResolveParameters = schema(
  {
    model: { type: 'string', description: '形如 "groq/llama-3.3-70b" 的复合标识。' },
    baseUrl: { type: 'string', description: '可选：覆盖厂商 baseUrl（Azure 这类每部署一址的厂商必须提供）。' },
  },
  ['model'],
)

const modelRoutesParameters = schema(
  {
    model: { type: 'string', description: '形如 "deepseek/deepseek-v4-pro" 的复合标识。' },
    preferredProvider: { type: 'string', description: '可选：把该厂商的线路提到最前面。' },
  },
  ['model'],
)

const accountPickParameters = schema(
  {
    accounts: {
      type: 'array',
      description: '账号状态数组。每项至少含 id，可选 disabled、region、credentialDead、reserve、creditBalance、cooldowns、lastUsedAt、expiresAt、expiryReadAt。',
      items: { type: 'object', additionalProperties: true },
    },
    distribution: { type: 'string', enum: [...ACCOUNT_DISTRIBUTIONS], description: '调度策略，默认 priority。' },
    modelId: { type: 'string', description: '可选：只把冷却状态限制在该模型上。' },
    region: { type: 'string', description: '可选：只看该区域的账号。' },
    preferredAccountId: { type: 'string', description: '可选：优先使用该账号（仍必须处于 ready 档）。' },
    conversationKey: { type: 'string', description: 'sticky 模式下用于查找绑定关系。' },
    bindings: { type: 'object', additionalProperties: { type: 'string' }, description: 'sticky 的会话→账号绑定表。' },
    cursor: { type: 'number', description: 'round-robin/sticky 的游标，通常用上次返回的 nextCursor。' },
    now: { type: 'number', description: '可选：用于判定冷却的毫秒时间戳，默认当前时间。' },
  },
  ['accounts'],
)

const routePlanParameters = schema(
  {
    request: { type: 'string', description: '请求的模型：复合标识，或以 combo: 开头的组合标识。' },
    comboModels: { type: 'array', items: { type: 'string' }, description: '组合成员（request 为 combo:* 时必填，因为组合是用户配置而不是注册表数据）。' },
    strategy: { type: 'string', enum: [...COMBO_STRATEGIES], description: '组合策略，默认 fallback。' },
    stickyLimit: { type: 'number', description: 'round-robin 下一个成员连续服务多少轮，默认 1。' },
    cursor: {
      type: 'object',
      additionalProperties: false,
      properties: { index: { type: 'number' }, used: { type: 'number' } },
      description: '组合轮转游标。',
    },
    preferredProvider: { type: 'string', description: '可选：把该厂商的线路提到最前面。' },
    siblingRoutes: { type: 'boolean', description: '是否展开跨厂商同模型线路，默认 true。' },
  },
  ['request'],
)

function markOptional(parameters, names) {
  for (const name of names) {
    const property = parameters.properties?.[name]
    if (property !== undefined && property[TypeBoxOptional] === undefined) property[TypeBoxOptional] = 'Optional'
  }
}

const KIND_BY_TYPE = { string: 'String', number: 'Number', boolean: 'Boolean', array: 'Array', object: 'Object' }

/**
 * TypeBox object schema carrying `TypeBox.Kind` on every node.
 *
 * Plain JSON Schema fails at runtime with "schema could not be interpreted", so
 * each node gets the kind its `type` names, and unrequired properties are marked
 * with the optional symbol TypeBox uses.
 */
function parametersOf(properties, required = []) {
  const parameters = schema(properties, required)
  for (const [name, value] of Object.entries(parameters.properties)) {
    if (value[Kind] === undefined) value[Kind] = KIND_BY_TYPE[value.type] ?? 'String'
    if (!required.includes(name)) value[TypeBoxOptional] = 'Optional'
  }
  parameters[Kind] = 'Object'
  return parameters
}

const listParameters = parametersOf(providerListParameters.properties, [])
const resolveParameters = parametersOf(providerResolveParameters.properties, ['model'])
const routesParameters = parametersOf(modelRoutesParameters.properties, ['model'])
const pickParameters = parametersOf(accountPickParameters.properties, ['accounts'])
const planParameters = parametersOf(routePlanParameters.properties, ['request'])

const credentialParameters = parametersOf({
  status: { type: 'number', description: '上游返回的 HTTP 状态码；没有响应（网络/超时）时省略。' },
  channel: { type: 'string', description: '渠道或厂商的显示名，会出现在生成的句子里。' },
  body: { type: 'string', description: '上游返回的正文片段；只在句子里保留前 200 字。' },
  error: { type: 'object', additionalProperties: true, description: '没有响应时的异常对象，可含 message、businessCode（如 12153）、httpStatus。' },
  credential: { type: 'object', additionalProperties: true, description: '可选：账号当前凭据 { refreshToken } 与已记录的撤销摘要 { revokedRefreshSha256 }，用于判断这条终态标记是否仍然有效。' },
}, [])

const cooldownParameters = parametersOf({
  events: {
    type: 'array',
    items: { type: 'object', additionalProperties: true },
    description: '要回放的事件序列：{ type: "risk" | "success", at, deviceKey 或 account, epoch }。risk 表示撞上 4100404，success 表示一次成功请求（可带发出前采集的 epoch）。',
  },
  account: { type: 'object', additionalProperties: true, description: '可选：{ guid, openid }，事件里没写 deviceKey 时用它推出设备键。' },
  now: { type: 'number', description: '可选：用于计算冷却余量的毫秒时间戳，默认当前时间。' },
}, [])

function modelOrThrow(value) {
  const id = String(value ?? '').trim()
  if (id === '') throw new TypeError('model must be a non-empty "<provider>/<model>" id')
  return id
}

function providerList(input = {}) {
  const limit = typeof input.limit === 'number' && Number.isFinite(input.limit)
    ? Math.min(Math.max(Math.trunc(input.limit), 1), PROVIDERS.length)
    : 20
  const matched = listProviders({
    category: input.category,
    format: input.format,
    authKind: input.authKind,
    search: input.search,
  })
  return {
    total: PROVIDERS.length,
    matched: matched.length,
    returned: Math.min(limit, matched.length),
    providers: matched.slice(0, limit).map(summaryOf),
    formats: PROVIDER_FORMATS,
    categories: PROVIDER_CATEGORIES,
    authKinds: PROVIDER_AUTH_KINDS,
  }
}

function providerResolve(input = {}) {
  const route = resolveRoute(modelOrThrow(input.model), { baseUrl: input.baseUrl })
  if (route.ok === false) {
    return failed(route.reason.toUpperCase().replace(/-/g, '_'), route.detail ?? route.reason, '用 xdpool_provider_list 或 xdpool_model_routes 确认厂商与模型 id。')
  }
  return ok(text(route))
}

function modelRoutes(input = {}) {
  const model = modelOrThrow(input.model)
  const exists = findModel(model)
  const routes = siblingRoutes(model, input.preferredProvider)
  const resolved = routes.map((id, index) => ({ order: index + 1, ...resolveRoute(id, {}) }))
  if (resolved.length === 0) return failed('UNKNOWN_MODEL', `注册表里没有 "${model}"`, '先调用 xdpool_provider_list 找到厂商 id，再拼成 <provider>/<model>。')
  return ok(text({
    requested: model,
    knownInRegistry: exists !== null,
    routes: resolved,
    note: '同模型跨厂商线路用于原厂限流时的转移；切换模型会改变上下文窗口与函数调用能力，所以放在同一模型的替代线路之后。',
  }))
}

function accountPick(input = {}) {
  const problem = validateAccounts(input.accounts)
  if (problem !== null) return failed('INVALID_ACCOUNTS', problem, '每个账号至少需要唯一的非空 id。')
  const result = pickAccount(input.accounts, {
    distribution: input.distribution,
    modelId: input.modelId,
    region: input.region,
    preferredAccountId: input.preferredAccountId,
    conversationKey: input.conversationKey,
    bindings: input.bindings,
    cursor: input.cursor,
    now: input.now,
  })
  const order = input.accounts.map(account => account.id)
  const body = {
    distribution: result.distribution,
    reason: result.reason,
    bands: result.bands,
    picked: result.account?.id ?? null,
    nextCursor: result.nextCursor ?? null,
    poolOrder: order,
    note: result.account === null
      ? `没有可用账号（${result.reason}）：冷却、凭据失效或低于预留额度都可能导致这一结果，重试不会改变前两种原因。`
      : '这里只决定“试哪个账号”，一次成功应答才算真正服务过；调度本身不发请求。',
  }
  return ok(text(body))
}

function routePlan(input = {}) {
  const plan = planRoute(input.request, {
    comboModels: input.comboModels,
    strategy: input.strategy,
    stickyLimit: input.stickyLimit,
    cursor: input.cursor,
    preferredProvider: input.preferredProvider,
    siblingRoutes: input.siblingRoutes,
  })
  if (plan.ok === false && plan.steps.length === 0) {
    return failed(String(plan.reason ?? 'PLAN_FAILED').toUpperCase().replace(/-/g, '_'), plan.detail ?? '无法为该模型生成计划', 'combo:* 需要同时提供 comboModels；普通模型使用 <provider>/<model>。')
  }
  return ok(text(plan))
}

/**
 * 一次失败 → 一个动作。
 *
 * 上游把「401 就是请求失败」改成按状态给动作：401/403/429 各自对应重新登录、换账号、
 * 稍后重试，其余状态保持原样。再叠一层：刷新令牌被撤销是**终态**（重放它会让整条
 * 登录链被撤销），而 DNS 抖动、超时、5xx 都不是——把它们记成终态会把健康账号停掉。
 */
function credentialDiagnose(input = {}) {
  const hasStatus = input.status !== undefined && input.status !== null
  const hasError = input.error !== undefined && input.error !== null
  if (!hasStatus && !hasError) {
    throw new TypeError('status 或 error 至少提供一个：没有失败信息就无法判定')
  }
  if (hasStatus && !Number.isFinite(Number(input.status))) {
    throw new TypeError('status 必须是数字')
  }
  const diagnosis = diagnoseCredential(input)
  const mark = input.credential === undefined || input.credential === null
    ? null
    : refreshMarkStillCurrent(input.credential)
  return {
    ...diagnosis,
    actions: CREDENTIAL_ACTIONS,
    selfClearingMark: mark === null
      ? null
      : {
          ...mark,
          note: mark.marked && !mark.current
            ? '已记录的撤销摘要属于上一个刷新令牌：账号换了新令牌，这条终态标记自动失效。'
            : undefined,
        },
  }
}

/**
 * 设备级风控冷却的回放。
 *
 * 上游按设备判 4100404：同一台机器上任一账号撞上，冷却期内所有账号都不出网，
 * 退避 10m → 20m → … → 2h，冷却到期后 2 小时内再撞继续翻倍。
 */
function deviceCooldownPlan(input = {}) {
  const events = Array.isArray(input.events) ? input.events : []
  const accountKey = deviceKeyOf(input.account ?? {})
  if (events.length === 0 && accountKey === '') {
    throw new TypeError('events 至少一条，或提供带 guid/openid 的 account')
  }
  const now = typeof input.now === 'number' && Number.isFinite(input.now) ? input.now : Date.now()
  const normalized = events.map((event) => {
    const record = event !== null && typeof event === 'object' ? event : {}
    const fromAccount = record.account !== null && typeof record.account === 'object' ? deviceKeyOf(record.account) : ''
    const key = typeof record.deviceKey === 'string' && record.deviceKey !== '' ? record.deviceKey : (fromAccount !== '' ? fromAccount : accountKey)
    return { ...record, deviceKey: key }
  })
  const key = normalized.find(event => event.deviceKey !== '')?.deviceKey ?? accountKey
  if (key === '') {
    throw new TypeError('无法推出设备键：每个事件都需要 deviceKey 或带 guid/openid 的 account')
  }
  const replay = replayDeviceEvents(normalized, { now })
  return {
    deviceKey: key,
    ...replay,
    blocked: replay.devices.some(device => device.cooling),
    backoff: {
      baseMs: DEVICE_COOLDOWN_BASE_MS,
      maxMs: DEVICE_COOLDOWN_MAX_MS,
      retentionMs: DEVICE_STREAK_RETAIN_MS,
      businessCode: RISK_BUSINESS_CODE,
      table: [1, 2, 3, 4, 5, 6, 7, 8].map(streak => ({ streak, cooldownMs: deviceBackoffMs(streak) })),
    },
    note: '同一台设备上的所有账号共享这段冷却：冷却期间换号重发只会把窗口拖长，先停下等窗口过去。',
  }
}

const gatewayParameters = parametersOf({
  baseUrl: { type: 'string', description: '网关要监听的本机地址，默认 http://127.0.0.1:8787。' },
  apiKeyEnv: { type: 'string', description: '调用方给网关用的 Key 环境变量名，默认 XDPOOL_GATEWAY_KEY。' },
  aliases: { type: 'array', items: { type: 'string' }, description: '要暴露成 OpenAI 模型名的复合标识列表，例如 ["groq/llama-3.3-70b"]。' },
}, [])

const dashboardParameters = parametersOf({
  accounts: { type: 'array', items: { type: 'object', additionalProperties: true }, description: '可选：账号状态数组，用于在看板里统计 ready/cooling/dead/low 与额度分布。' },
  combos: { type: 'array', items: { type: 'object', additionalProperties: true }, description: '可选：组合配置数组，每项含 name、models、strategy。' },
  now: { type: 'number', description: '可选：用于判断冷却是否已过期的毫秒时间戳，默认当前时间。' },
}, [])

/**
 * OpenAI 兼容网关的接入清单。上游把一个本地 HTTP 中继注册进宿主 Web 路由；AGH 社区
 * 插件没有进程内的 HTTP 路由面，所以这里交付等价的可核对配置：对外暴露的模型别名、
 * 每条别名实际会被转发到的厂商地址与鉴权头名，以及调用方需要填写的 baseURL/Key 位置。
 * 真实的监听进程由调用方按这份清单自行部署，插件不伪造一个已启动的网关。
 */
function gatewayConfig(input = {}) {
  const baseUrl = typeof input.baseUrl === 'string' && input.baseUrl.trim() !== '' ? input.baseUrl.trim() : 'http://127.0.0.1:8787'
  const keyEnv = typeof input.apiKeyEnv === 'string' && input.apiKeyEnv.trim() !== '' ? input.apiKeyEnv.trim() : 'XDPOOL_GATEWAY_KEY'
  const aliases = Array.isArray(input.aliases) && input.aliases.length > 0
    ? input.aliases.map(modelOrThrow)
    : siblingRoutes('deepseek/deepseek-v4-pro', undefined).slice(0, 3).map(String)
  const routes = aliases.map(alias => ({ alias, upstream: resolveRoute(alias, {}) }))
  return {
    baseUrl: `${baseUrl.replace(/\/$/, '')}/v1`,
    auth: { header: 'Authorization', value: `Bearer $${keyEnv}` },
    endpoints: ['POST /v1/chat/completions', 'GET /v1/models'],
    modelAliases: routes.map(item => item.alias),
    routes,
    clientSnippets: {
      openaiNode: `new OpenAI({ baseURL: '${baseUrl.replace(/\/$/, '')}/v1', apiKey: process.env.${keyEnv} })`,
      curl: `curl ${baseUrl.replace(/\/$/, '')}/v1/chat/completions -H "Authorization: Bearer $${keyEnv}" -H 'Content-Type: application/json' -d '{"model":"${routes[0]?.alias ?? 'deepseek/deepseek-v4-pro'}","messages":[{"role":"user","content":"hi"}]}'`,
    },
    listenRequired: true,
    note: '这份清单不启动任何监听端口。AGH 社区插件没有进程内 HTTP 路由面，若要让 GET /v1/models 真正可用，需要在本机按此清单部署中继进程，或用 xdpool_route_plan 逐次取得转发目标。',
  }
}

/**
 * 池状态看板：把上游的多标签页控制台（渠道/配额/路由/用量）收敛成一份可重放的快照。
 */
/**
 * Whether an account is cooling for ANY model right now.
 *
 * `xdpool_account_pick` reads a cooldown only for the model it is asked about, so a
 * per-model map (`{ "<model>": until }`) or a list of epoch values is invisible there
 * without a model id. The dashboard summarizes the whole pool, so it counts every
 * form the scheduler accepts — and only entries that are still in the future.
 */
function hasLiveCooldown(account, now) {
  const cooldowns = account?.cooldowns
  const live = (value) => typeof value === 'number' && value > now
  if (live(cooldowns) || live(account?.cooldownUntilMs)) return true
  if (Array.isArray(cooldowns)) {
    return cooldowns.some((entry) =>
      typeof entry === 'number' ? live(entry) : entry !== null && typeof entry === 'object' && live(entry.until))
  }
  if (cooldowns !== null && typeof cooldowns === 'object') return Object.values(cooldowns).some(live)
  return false
}

function dashboardSnapshot(input = {}) {
  const byCategory = {}
  for (const provider of PROVIDERS) {
    const key = provider.category ?? 'unknown'
    byCategory[key] = (byCategory[key] ?? 0) + 1
  }
  const accounts = Array.isArray(input.accounts) ? input.accounts : []
  // The bands come from the same scheduler `xdpool_account_pick` uses, so the
  // snapshot cannot disagree with it: array and `{ "<model>": until }` cooldowns
  // are both read, expired cooldowns no longer count as cooling, and disabled
  // accounts land in their own band instead of being folded into `dead`.
  const now = typeof input.now === 'number' && Number.isFinite(input.now) ? input.now : Date.now()
  const pool = rankedPool(accounts, { now })
  const coolingNow = pool.ready.filter((account) => hasLiveCooldown(account, now)).length
  const bands = {
    ready: pool.ready.length - coolingNow,
    cooling: pool.limited.length + coolingNow,
    dead: pool.resting.length,
    low: pool.reserve.length,
    disabled: pool.disabled.length,
    outOfRegion: pool.outOfRegion.length,
  }
  const combos = Array.isArray(input.combos) ? input.combos : []
  return {
    title: 'XD 模型池看板',
    generatedAt: new Date().toISOString(),
    providers: { total: PROVIDERS.length, byCategory },
    accounts: { total: accounts.length, bands },
    combos: { total: combos.length, names: combos.map(combo => String(combo?.name ?? '')).filter(name => name !== '') },
    tabs: ['channels', 'quota', 'routing', 'ledger'],
  }
}

const DASHBOARD_STATE_SCHEMA = {
  type: 'object',
  required: ['title', 'generatedAt', 'providers', 'accounts', 'combos', 'tabs'],
  properties: {
    title: { type: 'string' },
    generatedAt: { type: 'string' },
    providers: {
      type: 'object',
      required: ['total', 'byCategory'],
      properties: { total: { type: 'number' }, byCategory: { type: 'object' } },
    },
    accounts: {
      type: 'object',
      required: ['total', 'bands'],
      properties: { total: { type: 'number' }, bands: { type: 'object' } },
    },
    combos: {
      type: 'object',
      required: ['total', 'names'],
      properties: { total: { type: 'number' }, names: { type: 'array', items: { type: 'string' } } },
    },
    tabs: { type: 'array', items: { type: 'string' } },
  },
  additionalProperties: false,
}

export const main = {
  name: 'agh-xdpool',
  apply(ctx, config = {}) {
  ctx.tools.register({
    name: 'xdpool_provider_list',
    description: '列出 XD 模型池注册表里的上游厂商（77 家），可按类别、线协议、凭据类型与关键词筛选。只读、离线。',
    parameters: listParameters,
    meta,
    async execute(input) {
      try { return ok(text(providerList(input ?? {}))) } catch (error) { return handle(error) }
    },
  })

  ctx.tools.register({
    name: 'xdpool_provider_resolve',
    description: '把 "<provider>/<model>" 复合标识解析为真实请求地址、需要携带的头部名称与该厂商声明的 Key 环境变量；不返回任何密钥值，也不发请求。',
    parameters: resolveParameters,
    meta,
    async execute(input) {
      try { return providerResolve(input ?? {}) } catch (error) { return handle(error) }
    },
  })

  ctx.tools.register({
    name: 'xdpool_model_routes',
    description: '给出同一底层模型在所有厂商上的替代线路，按尝试顺序排列，并逐条附上解析结果。',
    parameters: routesParameters,
    meta,
    async execute(input) {
      try { return modelRoutes(input ?? {}) } catch (error) { return handle(error) }
    },
  })

  ctx.tools.register({
    name: 'xdpool_account_pick',
    description: '在调用方给出的账号状态上执行模型池的五种调度策略（priority / round-robin / balanced / sticky / expiry），返回本轮该试的账号、分档统计与下一次游标。不读取宿主账号目录、不发请求。',
    parameters: pickParameters,
    meta,
    async execute(input) {
      try { return accountPick(input ?? {}) } catch (error) { return handle(error) }
    },
  })

  ctx.tools.register({
    name: 'xdpool_route_plan',
    description: '把组合策略、跨厂商替代线路与厂商解析串成一次请求的完整失败转移计划：每一步试哪个模型、发到哪个地址、需要哪个鉴权头。不发送真实请求。',
    parameters: planParameters,
    meta,
    async execute(input) {
      try { return routePlan(input ?? {}) } catch (error) { return handle(error) }
    },
  })

  ctx.tools.register({
    name: 'xdpool_gateway_config',
    description: '生成 OpenAI 兼容网关的接入清单：对外模型别名、每条别名实际转发到的厂商地址与鉴权头，以及调用方需要配置的 baseURL 与 Key 环境变量。不启动监听端口。',
    parameters: gatewayParameters,
    meta,
    async execute(input) {
      try { return ok(text(gatewayConfig(input ?? {}))) } catch (error) { return handle(error) }
    },
  })

  ctx.tools.register({
    name: 'xdpool_dashboard',
    description: '输出模型池状态看板快照：厂商总数与分类、账号档位分布（ready/cooling/dead/low）、组合列表与四个控制台标签页。只读、离线。',
    parameters: dashboardParameters,
    meta,
    async execute(input) {
      try { return ok(text(dashboardSnapshot(input ?? {}))) } catch (error) { return handle(error) }
    },
  })

  ctx.tools.register({
    name: 'xdpool_credential_diagnose',
    description: '把一次失败判成一个动作：401 重新登录、403 换账号、429 稍后重试，并区分「刷新令牌已被撤销」这种终态与 DNS/超时/5xx 这类临时故障；同时判断已记录的撤销摘要是否因新令牌而自动失效。只做判定，不重放凭据。',
    parameters: credentialParameters,
    meta,
    async execute(input) {
      try { return ok(text(credentialDiagnose(input ?? {}))) } catch (error) { return handle(error) }
    },
  })

  ctx.tools.register({
    name: 'xdpool_device_cooldown',
    description: '回放某台设备的风控事件序列（4100404 与成功请求），给出 10m→20m→…→2h 的退避表、当前冷却余量、连续风控次数，并说明迟到的成功为何不能清掉新冷却。只读、离线、确定。',
    parameters: cooldownParameters,
    meta,
    async execute(input) {
      try { return ok(text(deviceCooldownPlan(input ?? {}))) } catch (error) { return handle(error) }
    },
  })

  if (ctx.skills !== undefined) {
    const body = readFileSync(SKILL_FILE, 'utf8')
    ctx.skills.register({
      name: 'xdpool-routing',
      description: 'XD 模型池的选路与账号调度：如何读懂厂商注册表、同模型跨厂商替代线路、五种账号分配策略，以及限流/冷却/预留额度时的排错顺序。',
      body,
    })
  }

  // 上游的控制台是浏览器客户端（渠道/配额/路由/用量四个标签页）。AGH 用 projection
  // 保存可重放的快照，用 status line slot 把一行摘要放进工作台，两者都在宿主没有对应
  // 表面时静默降级，工具与技能不受影响。
  try {
    if (ctx.projections !== undefined) {
      ctx.projections.register({
        name: 'xdpool.dashboard',
        stateVersion: 1,
        stateSchema: DASHBOARD_STATE_SCHEMA,
        inputEventTypes: ['xdpool.*'],
        maxStateBytes: 32768,
        init: () => dashboardSnapshot({ accounts: config?.accounts, combos: config?.combos }),
        apply: () => dashboardSnapshot({ accounts: config?.accounts, combos: config?.combos }),
      })
    }
  } catch {
    // 宿主没有 projections 表面时保留工具与技能。
  }

  try {
    if (ctx.slots !== undefined) {
      ctx.slots.register('status.line', () => {
        try {
          const snapshot = dashboardSnapshot({ accounts: config?.accounts, combos: config?.combos })
          return {
            text: `xdpool: ${snapshot.providers.total} 家厂商 · ${snapshot.accounts.total} 个账号（ready ${snapshot.accounts.bands.ready}）· ${snapshot.combos.total} 个组合`,
            level: 'info',
          }
        } catch {
          return { text: 'xdpool: 状态不可用', level: 'warn' }
        }
      })
    }
  } catch {
    // 宿主没有 status.line 插槽时保留工具与投影。
  }

  // 上游把池注册进宿主 LLM seam（ctx.llm.registerAdapter）。AGH 的等价表面是
  // providers：adapter 注册的 wireApi 是单一值，所以每个线协议各注册一个 adapter，
  // 各自把使用该协议的厂商注册成模型线路，模型选择器因此可以直接选中
  // `<vendor>/<model>`；请求由 lib/lane.mjs 按该厂商声明的协议发出
  // （/chat/completions、/responses、/messages 与各自的鉴权头）。
  // 注册 kind 是宿主的 `model-adapter`；某条线路注册失败只影响模型选择器。
  try {
    if (ctx.providers !== undefined) {
      for (const format of WIRE_FORMATS) {
        try {
          ctx.providers.register('model-adapter', createAdapter(format))
        } catch (error) {
          ctx.logger?.warn?.(`xdpool: ${format} 模型线路未注册：${error instanceof Error ? error.message : String(error)}`)
        }
      }
    }
  } catch (error) {
    ctx.logger?.warn?.(`xdpool: 模型线路未注册：${error instanceof Error ? error.message : String(error)}`)
  }

  const displayName = typeof config?.displayName === 'string' ? config.displayName : 'XD 模型池路由'
  ctx.logger?.info?.(`${displayName}: ${PROVIDERS.length} 个上游厂商已就绪（3 条模型线路协议；工具只读离线）`)
  },
}

export default main
