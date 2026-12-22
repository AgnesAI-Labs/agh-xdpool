// AGH model lanes for the XD Pool registry.
//
// The upstream package registers a host-side LLM adapter: every vendor in its
// registry becomes selectable in the model picker, and requests go out on the
// wire protocol that vendor declares (`openai-chat`, `openai-responses`, or
// `anthropic-messages`). A host adapter registration carries exactly ONE
// `wireApi`, so this module builds one adapter per protocol and each adapter
// contributes only the providers that speak it. A route's `api` is the
// registering adapter id, exactly as the host requires.
//
// Endpoints and headers come from `lib/providers.mjs` (the same helpers the
// `xdpool_provider_resolve` tool uses), so the advertised wire and the
// implemented wire cannot drift apart again.
import { PROVIDERS, chatEndpoint, defaultHeaders } from './providers.mjs'

/** One adapter per wire protocol, in registry order of prevalence. */
export const WIRE_FORMATS = Object.freeze(['openai-chat', 'openai-responses', 'anthropic-messages'])

/** Host route ids are `[a-z0-9][a-z0-9-]{0,63}`, so registry ids are slugged. */
function routeIdOf(provider) {
  return provider.id.replace(/_/g, '-').toLowerCase()
}

function modelRow(provider, model) {
  return {
    id: `${provider.id}/${model.id}`,
    name: `${model.name} · ${provider.name}`,
    ...(model.contextWindow ? { contextWindow: model.contextWindow } : {}),
    ...(model.vision === true ? { imageInput: true } : {}),
  }
}

function routeOf(adapterId, provider) {
  return {
    route: routeIdOf(provider),
    api: adapterId,
    baseUrl: provider.baseUrl,
    displayName: provider.name,
    models: (provider.models || []).map((model) => modelRow(provider, model)),
    metadata: {
      providerId: provider.id,
      category: provider.category,
      format: provider.format,
      authKind: provider.auth?.kind,
      credentialEnv: provider.auth?.env,
      website: provider.website || provider.auth?.url,
    },
  }
}

function credentialFor(provider) {
  const env = provider.auth?.env
  if (!env) return ''
  const value = process.env[env]
  return typeof value === 'string' ? value.trim() : ''
}

/** The bare model id behind a composite `<provider>/<model>` request. */
function modelIdOf(provider, request) {
  const requested = String(request?.model ?? '')
  for (const prefix of [`${provider.id}/`, `${routeIdOf(provider)}/`]) {
    if (requested.startsWith(prefix)) return requested.slice(prefix.length)
  }
  return requested
}

/** Split chat messages into the system prompt and the turn list. */
function splitSystem(messages) {
  const system = []
  const turns = []
  for (const message of Array.isArray(messages) ? messages : []) {
    if (message?.role === 'system') system.push(String(message.content ?? ''))
    else turns.push(message)
  }
  return { system: system.join('\n\n'), turns }
}

/**
 * Request body per wire protocol.
 *
 * Each shape is the one the vendor documents: chat completions takes
 * `messages`, the Responses API takes `input`, and Messages takes a top-level
 * `system` plus a required `max_tokens`.
 */
function requestFor(format, provider, request) {
  const model = modelIdOf(provider, request)
  const messages = Array.isArray(request?.messages) ? request.messages : []
  if (format === 'anthropic-messages') {
    const { system, turns } = splitSystem(messages)
    return {
      model,
      max_tokens: typeof request?.maxOutputTokens === 'number' ? request.maxOutputTokens : 8192,
      messages: turns,
      stream: true,
      ...(system !== '' ? { system } : {}),
      ...(request?.tools ? { tools: request.tools } : {}),
      ...(request?.temperature !== undefined ? { temperature: request.temperature } : {}),
    }
  }
  if (format === 'openai-responses') {
    return {
      model,
      input: messages,
      stream: true,
      ...(request?.tools ? { tools: request.tools } : {}),
      ...(request?.temperature !== undefined ? { temperature: request.temperature } : {}),
    }
  }
  return {
    model,
    messages,
    stream: true,
    ...(request?.tools ? { tools: request.tools } : {}),
    ...(request?.temperature !== undefined ? { temperature: request.temperature } : {}),
  }
}

/** Translate one decoded SSE payload into adapter events. */
function* eventsOf(format, chunk) {
  if (format === 'anthropic-messages') {
    if (chunk.type === 'content_block_delta' && chunk.delta?.type === 'text_delta' && chunk.delta.text) {
      yield { type: 'text_delta', text: chunk.delta.text }
    } else if (chunk.type === 'content_block_start' && chunk.content_block?.type === 'tool_use') {
      yield {
        type: 'toolcall_end',
        call: {
          id: chunk.content_block.id || chunk.content_block.name,
          name: chunk.content_block.name,
          arguments: JSON.stringify(chunk.content_block.input ?? {}),
        },
      }
    } else if (chunk.type === 'message_delta' && chunk.usage) {
      yield {
        type: 'usage',
        tokens: {
          input: Number(chunk.usage.input_tokens) || 0,
          output: Number(chunk.usage.output_tokens) || 0,
          cacheRead: 0,
          cacheWrite: 0,
        },
        creditSource: 'unknown',
      }
    }
    return
  }
  if (format === 'openai-responses') {
    if (chunk.type === 'response.output_text.delta' && typeof chunk.delta === 'string' && chunk.delta) {
      yield { type: 'text_delta', text: chunk.delta }
    } else if (chunk.type === 'response.completed' && chunk.response?.usage) {
      const usage = chunk.response.usage
      yield {
        type: 'usage',
        tokens: {
          input: Number(usage.input_tokens) || 0,
          output: Number(usage.output_tokens) || 0,
          cacheRead: Number(usage.input_tokens_details?.cached_tokens) || 0,
          cacheWrite: 0,
        },
        creditSource: 'unknown',
      }
    }
    return
  }
  const delta = chunk.choices?.[0]?.delta
  if (typeof delta?.content === 'string' && delta.content) {
    yield { type: 'text_delta', text: delta.content }
  }
  if (Array.isArray(delta?.tool_calls)) {
    for (const call of delta.tool_calls) {
      if (call.function?.name) {
        yield {
          type: 'toolcall_end',
          call: { id: call.id || call.function.name, name: call.function.name, arguments: call.function.arguments || '{}' },
        }
      }
    }
  }
  if (chunk.usage) {
    yield {
      type: 'usage',
      tokens: {
        input: Number(chunk.usage.prompt_tokens) || 0,
        output: Number(chunk.usage.completion_tokens) || 0,
        cacheRead: Number(chunk.usage.prompt_tokens_details?.cached_tokens) || 0,
        cacheWrite: 0,
      },
      creditSource: 'unknown',
    }
  }
}

/** `[DONE]` closes chat completions; the other two close on an event type. */
function isTerminal(format, chunk) {
  if (format === 'anthropic-messages') return chunk.type === 'message_stop'
  if (format === 'openai-responses') return chunk.type === 'response.completed' || chunk.type === 'response.failed'
  return false
}

function providersOf(format) {
  return PROVIDERS.filter((provider) => provider.format === format)
}

async function* streamRoute(format, route, request, options = {}) {
  const provider = providersOf(format).find((entry) => routeIdOf(entry) === route)
  if (!provider) {
    yield { type: 'error', error: { code: 'UNKNOWN_ROUTE', message: `未知的 XD Pool 线路：${route}`, retryable: false } }
    return
  }
  const endpoint = chatEndpoint(provider)
  if (endpoint === null) {
    yield {
      type: 'error',
      error: { code: 'NO_ENDPOINT', message: `${provider.name} 没有可用的 ${format} 地址（baseUrl 为空）。`, retryable: false },
    }
    return
  }
  const apiKey = credentialFor(provider)
  if (!apiKey && provider.auth?.kind === 'apiKey') {
    yield {
      type: 'error',
      error: {
        code: 'NO_CREDENTIAL',
        message: `${provider.name} 需要凭据：请设置环境变量 ${provider.auth?.env || '(未声明)'} 后重试。`,
        retryable: false,
      },
    }
    return
  }
  let response
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      headers: defaultHeaders(provider, apiKey),
      body: JSON.stringify(requestFor(format, provider, request)),
      signal: options.signal,
    })
  } catch (error) {
    yield {
      type: 'error',
      error: {
        code: 'UPSTREAM_UNREACHABLE',
        message: `${provider.name} 不可达：${error instanceof Error ? error.message : String(error)}`,
        retryable: true,
      },
    }
    return
  }
  if (!response.ok || !response.body) {
    const detail = await response.text().catch(() => '')
    yield {
      type: 'error',
      error: {
        code: `UPSTREAM_${response.status}`,
        message: `${provider.name} 返回 HTTP ${response.status}${detail ? `：${detail.slice(0, 300)}` : ''}`,
        retryable: response.status === 408 || response.status === 429 || response.status >= 500,
      },
    }
    return
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    let index
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      if (!line.startsWith('data:')) continue
      const payload = line.slice(5).trim()
      if (!payload) continue
      if (payload === '[DONE]') {
        yield { type: 'done', reason: 'stop' }
        return
      }
      let chunk
      try {
        chunk = JSON.parse(payload)
      } catch {
        continue
      }
      yield* eventsOf(format, chunk)
      if (isTerminal(format, chunk)) {
        yield { type: 'done', reason: 'stop' }
        return
      }
    }
  }
  yield { type: 'done', reason: 'stop' }
}

/**
 * Build the adapter registration for one wire protocol.
 *
 * `id` doubles as the host route `api`, so it stays stable per protocol.
 */
export function createAdapter(format) {
  const id = `xdpool-${format}`
  return {
    id,
    version: '3.5.8',
    wireApi: format,
    capabilities: { imageInput: format === 'openai-chat', tools: format === 'openai-chat', streaming: true },
    async contributeRoutes() {
      return providersOf(format).map((provider) => routeOf(id, provider))
    },
    create() {
      const routes = providersOf(format).map((provider) => routeOf(id, provider))
      return {
        id,
        routes: () => routes,
        models: (route) => routes.find((entry) => entry.route === route)?.models ?? [],
        stream: (route, request, options) => streamRoute(format, route, request, options),
        bindCredential() {
          // Credentials live in the vendor's declared environment variable; the
          // lane never stores, echoes or refreshes a key value.
        },
      }
    },
  }
}
