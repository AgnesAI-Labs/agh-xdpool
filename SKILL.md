---
name: xdpool-routing
description: 读懂 XD 模型池的厂商注册表，按顺序选择同模型替代线路，并在多账号池上执行 priority/round-robin/balanced/sticky/expiry 调度与排错。
---

# XD 模型池选路与账号调度

这套工具把一个模型池的三个决定拆开，让每一步都能单独核对：**用哪家厂商的哪条线路**、**这一轮试哪个账号**、**失败之后按什么顺序转移**。三者都只做计算，不发请求，所以看到的结果就是一次真实请求会走的路径。

## 一、先确认标识

模型一律写成 `<provider>/<model>`，例如 `groq/llama-3.3-70b-versatile`。厂商 id 来自注册表，不是产品的显示名：

1. 用 `xdpool_provider_list` 按 `category`（apikey / free / free-tier / local / oauth）、`format`（openai-chat / openai-responses / anthropic-messages）、`authKind` 或 `search` 缩小范围。
2. 拿到 id 后，`xdpool_provider_resolve` 给出真实请求地址与鉴权方式。

解析结果里的 `authHeader` 说明密钥会写进哪个头部，`authEnv` 是该厂商文档声明的环境变量名。工具**从不返回密钥值**：需要凭据时由使用者自己配置。

两个常见的解析失败要区分：

- `unknown-provider`：厂商 id 拼错，或该厂商不在这一版注册表里。
- `unknown-model`：厂商对，但模型 id 不在它声明的模型表里——不要改成别的厂商的模型碰运气，先回第一步确认。

`endpoint` 为空时看 `warning`：Azure 这类每部署一址的厂商必须由调用方传 `baseUrl`，注册表本身没有可用的默认地址。

## 二、同一模型的替代线路

`xdpool_model_routes` 回答的是「这个模型还能从谁那里拿到」。它按**同一个底层模型 id 或同一个显示名**跨厂商展开，因此 `deepseek-v4-pro` 出现在多家厂商时会全部列出，顺序是：

1. 你请求的那条线路；
2. 其他厂商的同模型线路；
3. 如果给了 `preferredProvider`，该厂商的线路整体提前。

为什么优先同模型而不是换模型：换模型会同时改变上下文窗口、函数调用能力和输出风格，跨模型回退是最后手段，不是第一手段。只有同模型线路都用尽，才轮到组合里排在你后面的其他模型。

## 三、账号调度

`xdpool_account_pick` 在**你提供的账号状态**上做决定。它不扫描本机登录目录，也不刷新令牌——那些属于宿主进程，AGH 插件不假装拥有它们。传入的每个账号至少要有 `id`，其余字段按需：

| 字段 | 含义 |
| --- | --- |
| `disabled` | 用户主动关掉的账号，任何策略都不会选。 |
| `region` | 与 `region` 入参不同的账号被排除。 |
| `credentialDead` | 上游拒绝过登录，进入 resting 档；只有重新登录能恢复。 |
| `reserve` / `creditBalance` | 余额不高于预留额度时进入 reserve 档，不会被消耗。 |
| `cooldowns` | 数字（对所有模型冷却）或 `{ "<model>": until }`（只对该模型冷却）。 |
| `lastUsedAt` | balanced 策略的空闲权重输入。 |
| `expiresAt` / `expiryReadAt` | expiry 策略的积分到期时间与读取时间。 |

返回值的 `bands` 是分档统计，`picked` 是本轮该试的账号，`nextCursor` 下一次调用继续传回即可。

### 五种策略各自的取舍

- **priority**（默认）：一个账号服务到底，被限流才换下一个。积分集中消耗，冷却结束立刻回到队首。
- **round-robin**：连续请求轮转，花费均匀分散。
- **balanced**：按空闲时长加权随机，越久没用权重越高；新进程里所有账号同权，因此第一批请求是分散的而不是永远打到第一个。
- **sticky**：一个会话固定一个账号，新会话顺延到下一个。适合吃上游 prompt 缓存。
- **expiry**：先用积分包最快过期的账号。没有任何可信到期读数时退回 pool 顺序——**宁可退回，也不要按「碰巧有读数的那几个」去猜**，那会把真正最先过期的账号排到后面。

### 空池的四种原因

`reason` 只会是这些之一，处置方式完全不同：

- `cooling`：全部在冷却。等窗口重置，重试不会更快。
- `session_dead`：凭据被上游拒绝。重试无用，要重新登录。
- `reserve`：余额低于你设的预留线。要么调低预留，要么充值。
- `disabled` / `empty`：没有启用任何账号，或池子本身就是空的。

先看 `reason` 再决定要不要重试，是这套工具最省时间的地方。

## 四、失败转移计划

`xdpool_route_plan` 把上面三步串起来：给定一个请求（复合标识或 `combo:*`），返回每一步的 `order`、`endpoint`、`format`、`authHeader`，以及无法解析的候选为什么被保留在计划里。

组合（`combo:*`）的成员来自用户配置，注册表里没有，因此必须用 `comboModels` 传入。组合的两条规则值得记住：

- `fallback` 永远从头开始，第一个成员就是用户表达的首选；
- `round-robin` 从游标开始，`stickyLimit` 决定一个成员连续服务几轮再换。

组合的上下文窗口与图片能力取成员的**交集**：宿主不能按某个成员撑不住的窗口去压缩历史，也不能回退到一个读不了图的成员。

## 五、把池接到 OpenAI 客户端与看板

要让现有 OpenAI 客户端走这个池，调用 `xdpool_gateway_config`：它返回 baseURL、`POST /v1/chat/completions` 与 `GET /v1/models` 清单、模型别名表，以及每条别名真实转发到的厂商地址与鉴权头名，并附带 `openai` SDK 与 `curl` 片段。把返回的 baseURL 和 Key 环境变量填进客户端即可；清单不监听端口，中继进程需要在本机按清单部署。

要看池的整体状态，调用 `xdpool_dashboard`：厂商总数与分类、按传入账号状态算出的 ready/cooling/dead/low 档位、组合列表与四个控制台标签页。插件同时把同一份快照注册为 `xdpool.dashboard` 投影并在状态栏放一行摘要，宿主没有这两个表面时会自动降级。

## 六、失败处置：重新登录、换账号，还是等

`xdpool_credential_diagnose` 把一次失败折成一个动作，而不是让所有失败都读成「请求失败」：

| 证据 | `action` | 为什么 |
| --- | --- | --- |
| 401 | `sign-in-again` | 登录态失效，重试不会变好。 |
| 403 | `switch-account` | 这个凭据被拒（权限或风控），换一个账号。 |
| 429 | `retry-later` | 限流，等窗口过去。 |
| 408 / 5xx | `retry` | 临时故障，可以重试。 |
| 业务码 12153 / `invalid_grant` / 401 + `refresh token revoked` | `sign-in-again`（`durable: true`） | 刷新令牌已被撤销；重放它会让整条登录链被撤销。 |
| DNS、超时、连接重置 | `retry` | 临时故障**不能**记成终态，否则健康账号会被停掉。 |

`durable: true` 的判定会以摘要形式保留，并且**自清**：传入 `credential.refreshToken` 与 `credential.revokedRefreshSha256`，新令牌一到摘要就对不上，账号自动恢复可用。

风控（业务码 4100404）是**按设备**判的。`xdpool_device_cooldown` 回放事件序列后给出：10 分钟起、每次再撞翻倍、上限 2 小时；冷却到期后 2 小时内再撞继续翻倍而不是重置；冷却期内同一设备的所有账号都不出网。`success` 事件的 `epoch` 必须与记录一致才清得掉冷却，否则说明这次成功来自冷却触发前就在途的旧请求。

多账号的扫码/网页登录与浏览器自动化仍由调用方完成：插件不保管账号、不刷新令牌。需要新账号时先在调用方的登录入口完成登录，再把账号状态传给 `xdpool_account_pick`。
