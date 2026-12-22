# agh-xdpool

XD 模型池的选路与账号调度，作为 AGH 社区插件提供。

## 它回答的三个问题

1. **这个模型能从谁那里拿到？** 77 家上游厂商作为数据随包发布，可按类别、线协议、凭据类型与关键词筛选。
2. **一条线路到底发到哪里？** 复合标识 `<provider>/<model>` 解析成真实请求地址、需要携带的头部名称，以及该厂商文档声明的 Key 环境变量。
3. **失败之后按什么顺序走？** 同一模型的跨厂商替代线路、组合的 fallback/round-robin 顺序，以及多账号池的五种分配策略。

## 工具

| 工具 | 作用 |
| --- | --- |
| `xdpool_provider_list` | 筛选厂商注册表（77 家）。 |
| `xdpool_provider_resolve` | 解析复合模型标识为地址与鉴权要求。 |
| `xdpool_model_routes` | 同模型跨厂商替代线路，按尝试顺序。 |
| `xdpool_account_pick` | 在调用方给出的账号状态上执行调度策略。 |
| `xdpool_route_plan` | 组合策略 + 替代线路 + 解析结果的完整失败转移计划。 |
| `xdpool_gateway_config` | OpenAI 兼容网关的接入清单：模型别名、每条别名转发的真实地址与鉴权头、调用方要填的 baseURL 与 Key 环境变量。 |
| `xdpool_dashboard` | 池状态看板快照：厂商分类计数、账号档位分布、组合列表与控制台标签页。 |
| `xdpool_credential_diagnose` | 一次失败 → 一个动作：401 重新登录、403 换账号、429 稍后重试，并区分终态的刷新令牌撤销与临时网络故障。 |
| `xdpool_device_cooldown` | 回放某台设备的风控事件序列：10m→20m→…→2h 退避、当前冷却余量、连续风控次数与迟到的成功。 |

全部工具只读、离线、并发安全，返回值恒为 `{ content: [{ type: "text", text }] }`，失败时附 `isError: true`。

## 模型线路

`index.mjs` 通过 `ctx.providers.register('model-adapter', ...)` 注册**三条模型线路**（`lib/lane.mjs`），每条对应注册表里的一个线协议：`openai-chat`（72 家）、`openai-responses`（2 家）、`anthropic-messages`（3 家）。模型选择器里直接出现 `<vendor>/<model>`，请求由线路按该厂商**声明的协议**发出：

| 协议 | 请求地址 | 请求体 | 鉴权头 |
| --- | --- | --- | --- |
| `openai-chat` | `<baseUrl>/chat/completions` | `messages` | `authorization: Bearer` |
| `openai-responses` | `<baseUrl>/responses` | `input` | `authorization: Bearer` |
| `anthropic-messages` | `<baseUrl>/messages` | `system` + `messages` + `max_tokens` | `x-api-key` + `anthropic-version` |

地址与头部直接取自 `lib/providers.mjs` 的 `chatEndpoint` / `defaultHeaders`，与 `xdpool_provider_resolve` 返回的结果是同一份规则。密钥只从注册表声明的环境变量（如 `ANTHROPIC_API_KEY`、`OPENAI_API_KEY`）读取，缺失时返回可读的 `NO_CREDENTIAL` 错误，不伪造回复。

## 凭据失败与风控冷却

上游 3.5.8 把「请求失败」拆成两种需要不同处置的失败，两者都不发请求，只在调用方给出的证据上判定：

- `xdpool_credential_diagnose`：给定 HTTP 状态、正文片段或异常对象，返回 `action`（`sign-in-again` / `switch-account` / `retry-later` / `retry` / `report`）与 `durable`。业务码 `12153`、`invalid_grant` 或「401 + refresh token revoked」是**终态**（重放被撤销的刷新令牌会让整条登录链被撤销）；DNS 抖动、超时、429、5xx 都不是终态。传入 `credential`（`refreshToken` 与 `revokedRefreshSha256`）时，还会报告那条终态标记是否因新令牌而自动失效。
- `xdpool_device_cooldown`：上游把风控（业务码 4100404）按**设备**判——同一台机器上任一账号撞上，冷却期内所有账号都不出网。工具回放调用方给出的事件序列，给出 10m→20m→…→2h 的退避、当前冷却余量、连续风控次数，以及 `success` 事件带 `epoch`（发出前采集）时为何清不掉它没观察到的冷却。

## 边界

上游包是一个宿主进程插件：扫码/网页登录与浏览器自动化依赖宿主进程的凭据存储和自动化入口，AGH 社区插件没有这些入口，也不代为保管任何账号。除此之外的四块能力都以等价形式提供：

- **渠道与配额**：77 家厂商注册表 + 账号档位统计（`xdpool_provider_list`、`xdpool_dashboard`）；
- **路由**：复合标识解析、同模型替代线路、组合失败转移（`xdpool_provider_resolve`、`xdpool_model_routes`、`xdpool_route_plan`）；
- **OpenAI 兼容网关**：`xdpool_gateway_config` 给出可直接照抄的 baseURL、`/v1/chat/completions` 与 `/v1/models` 清单、模型别名到真实上游地址与鉴权头的映射；
- **用量看板**：`xdpool_dashboard` 快照，并通过 `xdpool.dashboard` 投影与 `status.line` 槽位进入工作台。

网关清单本身不监听端口：AGH 社区插件没有进程内 HTTP 路由面，中继进程由调用方按清单部署。

**出网边界**：五个 `xdpool_*` 工具与技能全部只读、离线，不发请求。唯一的出网路径是模型线路：当你（或某个会话）在模型选择器里选中一条 `xdpool-*` 线路并真的发起对话时，插件才把这次对话按该厂商的协议转发到 `baseUrl`，并带上该厂商声明的环境变量里的 Key。不选线路就不出网；插件不读取宿主账号目录、不写入任何凭据，也不代你保管 Key。

需要实际凭据时由使用者自行配置；本插件只告诉你密钥会写进哪个头部、该厂商声明了什么环境变量名，从不返回密钥值。

## 使用

```js
// 1. 找到厂商
await tools.call('xdpool_provider_list', { category: 'free-tier', search: 'groq' })
// 2. 解析线路
await tools.call('xdpool_provider_resolve', { model: 'groq/llama-3.3-70b-versatile' })
// 3. 看同模型还有哪些替代线路
await tools.call('xdpool_model_routes', { model: 'deepseek/deepseek-v4-pro' })
// 4. 在你的账号池里挑一个
await tools.call('xdpool_account_pick', {
  accounts: [{ id: 'a', lastUsedAt: 0 }, { id: 'b', creditBalance: 5, reserve: 10 }],
  distribution: 'priority',
})
```

## 许可证

MIT，见 `LICENSE`。注册表数据与调度规则来自上游包，随包保留原始许可。
