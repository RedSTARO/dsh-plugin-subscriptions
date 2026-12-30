# dsh-plugin-subscriptions [![Awesome DSH Plugin](https://awesome-dsh-plugin.com/badge.svg)](https://awesome-dsh-plugin.com)

[English](README.md) | 中文

把你的 **ChatGPT (Codex)**、**Claude**、**Grok (X Premium)**、**GitHub Copilot** 和 **Google AI Ultra** 订阅当作 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的 LLM provider 使用 —— 无需 API key。Codex、Grok 和 Google AI Ultra 在 DSH Web 界面（**设置 → 订阅**）通过浏览器 OAuth 登录；Copilot 使用 GitHub OAuth 设备码流程；Claude 在本机已有 Claude Code 会话时直接导入凭据（macOS Keychain 或 `~/.claude/.credentials.json`），否则回退到同样的浏览器 OAuth 流程，因此不要求安装 Claude Code CLI。Token 保存在 `~/.dsh/plugins/subscriptions/auth.json`（权限 `0600`），过期自动刷新。

### 核心特性

- **五大订阅服务商，零 API key** —— 实时模型目录、视觉输入、原生推理强度选择器以及 Codex 快速模式（`/fast`）。
- **多账号模型池与限流韧性** —— 同服务商自动故障转移（`quota_aware`、`quota_normalized` 或 `priority`）、Codex 已购 credits 兜底，以及配合 [`@deepseek-ai/dsh-llm-retry`](https://www.npmjs.com/package/@deepseek-ai/dsh-llm-retry) 自动等待 429 限流窗口重开。
- **内置订阅工具** —— Codex `web_search`、Grok `x_search`、GPT/Grok `image_generate`（文生图与图生图编辑）以及 Grok `video_generate`。
- **实时额度徽标与用量看板** —— 输入框状态栏订阅额度胶囊，以及侧边栏 **订阅 → 用量** 看板（26 周热力图、每日趋势与额度周期双轴图）。
- **免重启精细定制** —— 服务商与模型自定义显示名、可见模型过滤、上下文预算、默认推理档、Codex 子代理默认速度，以及 Claude `5m` / `1h` 提示缓存时长即时切换。

## 演示

**设置 → 订阅** 统一管理各服务商的登录/退出、实时额度窗口与客户端版本信息，无需 API key（设置页截图使用演示账号与目录数据）：

![订阅设置页](https://raw.githubusercontent.com/V1ki/dsh-plugin-subscriptions/main/docs/images/subscriptions.png)

在 **编辑模型列表** 中集中配置模型显示开关、自定义显示名、默认推理档、上下文预算与 Codex 子代理默认速度，统一保存或取消：

![模型设置](https://raw.githubusercontent.com/V1ki/dsh-plugin-subscriptions/main/docs/images/model-settings.png)

按服务商开关 Codex 网页搜索与图片生成，以及 Grok 图片生成、视频生成和 X 搜索（工具开关仅影响保存后新建的会话）：

![服务商工具配置](https://raw.githubusercontent.com/V1ki/dsh-plugin-subscriptions/main/docs/images/provider-tools.png)

已登录的服务商带着实时模型目录直接进入原生会话模型选择器：

![模型选择器中的订阅模型](https://raw.githubusercontent.com/V1ki/dsh-plugin-subscriptions/main/docs/images/model-picker.png)

声明了推理等级的模型在同一菜单中提供原生**推理等级**选择器 —— 支持 Codex、Grok、Copilot（双端点模型同时携带工具与推理档时自动改走 `/responses`）以及 Google AI Ultra：

![推理等级选择器](https://raw.githubusercontent.com/V1ki/dsh-plugin-subscriptions/main/docs/images/model-effort.png)

目录声明了 fast tier 的 Codex 模型会在输入框工具行提供**速度**开关（标准 / 快速，`service_tier: priority`）和 `/fast` 斜杠命令。选择按底层模型跨切换和重启记住；子代理则遵循 **编辑模型列表** 中各自模型的**子代理默认速度**，除非在该子会话内显式覆盖：

![速度开关及其标准/快速菜单](https://raw.githubusercontent.com/V1ki/dsh-plugin-subscriptions/main/docs/images/speed-toggle.png)

输入框下方的统计行显示当前订阅模型对应服务商的**订阅用量**，切换至非订阅模型时自动隐藏。点击可查看账号（默认账号带星标）、额度重置时间、数据过期状态与 Codex credits 余额。进入**设置 → 订阅 → 显示**，可开关**显示当前订阅的额度**和**在侧边栏显示订阅入口**，也可选择**额度百分比**显示已用还是剩余。这些偏好保存在当前浏览器，并在同源标签页间同步。隐藏侧边栏入口后，仍可用同一卡片里的**打开用量看板**进入看板。缓存与刷新机制详见[用量追踪与看板](docs/usage-tracking.zh.md)。

![订阅用量胶囊展开后显示所有服务商与账号](https://raw.githubusercontent.com/V1ki/dsh-plugin-subscriptions/main/docs/images/usage-badge.png)

点击 DSH 左侧边栏的 **订阅** 进入统一的 **用量**（默认）与 **设置** 标签页（无侧边栏的旧版宿主、以及隐藏了侧边栏入口的浏览器，可用 **设置 → 订阅 → 打开用量看板** 进入）。**用量看板**跨 **Codex**、**Claude** 和 **Grok** 聚合记录输入、输出（推理 token 已包含在输出中，不重复计数）、缓存读取与缓存写入 token（Copilot 和 Google AI Ultra 暂不纳入统计），支持按服务商、账号（含已退出历史账号）及时间范围（`7 天`、`30 天`、`90 天`、`全部`）筛选：

- **总览与趋势** —— KPI 汇总卡片、**26 周 UTC 日历热力图**（点击任意日期下钻查看模型与服务商明细）、每日 Token 堆叠柱状趋势图，以及 **按模型 / 按服务商** 分布视图。
- **额度周期统计** —— 双轴组合图同屏对比每个 5 小时 / 每周周期的 Token 消耗与额度利用率百分比，附带进行中周期快捷胶囊与行内详情卡。

![侧边栏订阅用量看板：KPI 汇总、26 周日历热力图、每日趋势与用量分布](https://raw.githubusercontent.com/V1ki/dsh-plugin-subscriptions/main/docs/images/usage-dashboard.png)

![额度周期统计双轴组合图：周期 Token 用量与额度消耗百分比对比](https://raw.githubusercontent.com/V1ki/dsh-plugin-subscriptions/main/docs/images/usage-quota-cycles.png)

启用统计之前的 DSH 会话用量，会在首次扫描时按事件时间汇总为各服务商的 UTC 逐日数据，仅在 **全部账号** 视图计入。汇总计数与周期元数据保存在本地 `~/.dsh/plugins/subscriptions/usage/`（权限 `0600`），绝不保存提示词、凭据或逐请求日志。**清空历史**可清空单个或全部服务商的插件本地统计，不影响会话、账号或实时额度。详见 [用量追踪与看板](docs/usage-tracking.zh.md)。

`image_generate` 工具将生成和编辑后的图片直接内联展示在对话中：

![image_generate 内联显示生成的图片](https://raw.githubusercontent.com/V1ki/dsh-plugin-subscriptions/main/docs/images/image-generate-inline.png)

通过 `provider` 参数选择生图后端 —— 同一条提示词分别走 GPT（`gpt-image-2`，上）与 Grok（`grok-imagine-image-2.0`，下）：

![image_generate 的 provider 参数对比 gpt 与 grok](https://raw.githubusercontent.com/V1ki/dsh-plugin-subscriptions/main/docs/images/image-generate-providers.png)

`video_generate` 工具将生成的 MP4 片段直接在对话中内联播放：

![video_generate 内联播放生成的视频](https://raw.githubusercontent.com/V1ki/dsh-plugin-subscriptions/main/docs/images/video-generate-inline.png)

## 服务商

| 路由 | 订阅 | 模型目录与认证 | 用量遥测 |
|------|------|----------------|----------|
| `codex` | ChatGPT Plus / Pro | 从 `chatgpt.com/backend-api/codex/models` 实时获取；浏览器 OAuth | 5 小时、每周、按模型每周窗口、套餐与 credits（`wham/usage`） |
| `claude` | Claude Pro / Max | 从 `api.anthropic.com/v1/models` 实时获取；自动导入 Claude Code 凭据或浏览器 OAuth | 5 小时、每周及按模型每周窗口（`api.anthropic.com/api/oauth/usage`） |
| `grok` | X Premium (xAI) | 从 `api.x.ai/v1/models` 实时获取对话模型 + Grok CLI 推理档与上下文档位；浏览器 OAuth | 共享每周额度与订阅档位（`cli-chat-proxy.grok.com/v1/billing`） |
| `copilot` | GitHub Copilot | 从 `api.githubcopilot.com/models` 实时获取（`/chat/completions` 与 `/responses` 双协议）；GitHub OAuth 设备码 | Copilot 未提供用量接口 |
| `antigravity` | Gemini (Antigravity) | 在订阅设置中单独登录 Google，按账号获取可用模型。无需选择 Ultra；如未配置项目，请先完成 Antigravity 初始化 | 账号配额 |
| `google-ai-ultra` | Google AI Ultra | 固定 Gemini 目录，使用 Interactions API 和浏览器 OAuth | 无用量查询接口 |

> Google AI Ultra 可使用内置桌面应用 OAuth 客户端直接登录。自定义凭据按以下顺序查找：**设置 → 订阅 → Google AI Ultra → 编辑 OAuth 覆盖设置**、`config.googleAiUltra`、环境变量 `GOOGLE_AI_ULTRA_CLIENT_ID` 和 `GOOGLE_AI_ULTRA_CLIENT_SECRET`，最后使用内置客户端。每个覆盖层都必须同时提供客户端 ID 和密钥。清除界面中的覆盖设置后，会使用下一层已配置的凭据或内置客户端。详见[配置与存储](docs/configuration-and-storage.zh.md#googleaiultra-配置项)。

只有已登录的服务商才会出现在模型选择器中；目录在登录/退出、插件启动（跳过 5 分钟内已更新的缓存）、每 60 分钟自动检查或点击 **编辑模型列表 → 刷新** 时更新。支持视觉的模型会声明 `['text', 'image']` 输入模态，并将图片附件转换为对应服务商的协议格式。

### 内置工具

随对应服务商启用而自动注册（可在 **编辑模型列表 → Provider tools** 中按服务商开关，对保存后新建的会话生效）：

- **`web_search` 搜索提供商（Codex）** —— 通过 DSH 原生 `web_search` 工具与引用界面调用 Codex 托管网页搜索，复用默认 Codex 账号和插件代理配置。它作为宿主 `web` 能力位的候选注册（无其他搜索提供商时自动选中，共存时由宿主 `web.searchProvider` 决定）；关闭 Codex 的 **Web search** 仅撤回本候选。
- **`x_search`（Grok）** —— xAI 托管的 X 搜索，返回 `{ answer, citations }`。
- **`image_generate`（ChatGPT 或 Grok）** —— 经 Codex 调用 `gpt-image-2` 或经 xAI 调用 `grok-imagine-image-2.0`。`provider` 指定 `gpt`（默认）或 `grok`，首选未登录时自动回退。传入 `referenceImages`（1–5 张完整 DSH 附件引用，来自用户上传、`read_image` 或先前生图结果；本地文件路径不能作为引用）即可通过 Codex `/backend-api/codex/images/edits` 或 Grok `/v1/images/edits` 编辑图片。输出保存到 `~/.dsh/plugins/subscriptions/images/`。生图与改图共用同服务商多账号故障转移（详见 [图片账号调度](docs/image-account-pool.zh.md)）。
- **`video_generate`（Grok）** —— 经 `api.x.ai/v1/videos` 调用 `grok-imagine-video-1.5`（异步提交 + 轮询），支持时长（1–15 秒）、宽高比、分辨率与图生视频（`image_url`）。MP4 保存至 `~/.dsh/plugins/subscriptions/videos/` 并内联播放。

各服务商的认证、客户端版本识别、推理回放及请求协议见[服务商指南](docs/providers.zh.md)。

## 安装

本仓库包含专用的运行时快照，不等同于上游 npm 包或 GitHub 源码。先按[开发](#开发)一节构建，再在 DSH 插件管理器中选择本包目录。构建和打包都不会安装、启用或重载插件。

不安装进 profile 的 Headless 用法（先在 Web 界面完成登录 —— token 文件共用）：

```sh
cp overlay.example.yml overlay.yml   # 将 name: 改为本地检出目录中 lib/index.js 的绝对路径
dsh --profile headless --patch <检出目录>/overlay.yml "你的任务"
```

## 更新

更新时要保留完整检出目录（包括 `lib/`），再运行下方的离线检查。不要从不完整的 `src/` 编译后覆盖运行时快照。

## 使用

1. 启动 `dsh web` 并打开终端输出的 URL。
2. 打开 **设置 → 订阅**，点击对应服务商的**连接**：
   - **Claude**：若曾登录过 Claude Code 会立即导入凭据；否则走浏览器 OAuth。
   - **Codex** 和 **Grok** 使用浏览器 OAuth，可手动粘贴回调 URL 或授权码。**Google AI Ultra** 使用浏览器 OAuth，手动完成时需粘贴带状态参数的完整回调 URL。
   - **Copilot**：按提示在 `github.com/login/device` 输入设备码。
3. 在任意会话中打开模型选择器（`/model`）选用已连接订阅下的模型。未登录的服务商不会出现在选择器中，直接请求会清晰返回 `MISSING_CREDENTIAL`。

### 多账号与模型池

每个服务商均支持点击**添加账号**登录多个账号（Claude 区分**浏览器授权**与**导入 Claude Code**，使 OAuth 账号独立刷新而不会与 CLI Keychain 冲突）。账号按身份归档（邮箱 / 登录名，Codex 为 workspace+user）；★ 默认账号服务直连路由。

在模型选择器中选择**账号池**下的共享模型，才能按路由策略切换账号。选择「账号 · 模型」独立入口会固定使用该账号。账号池只使用已勾选**参与 LLM 账号池**且允许当前模型的账号。

**Codex → 管理 → 账号池路由策略** 选「池内全部自动切换」时，同一模型按 **Plus → Pro Lite → Pro → 其他或未知套餐** 的顺序使用套餐额度。同档账号沿用原有调度策略和会话偏好。即使 Plus 只剩 1%，也先于 Pro Lite；5 小时或每周额度用尽、冷却中，或输出前返回 429 时，继续尝试下一可用账号。确认额度恢复后，下次请求重新优先使用低档套餐。所有套餐额度都不可用时，才考虑仍有已购 credits 的账号。

如果已经开始输出才遇到限额，插件会让该账号进入冷却。有其他可用账号时，DSH 可以重试失败的步骤，不必等原账号恢复，也不会把两个账号的输出拼在一起。「仅同套餐账号自动切换」不跨套餐，两种「固定默认账号」策略不切号。`rateLimit.wait` 只影响宿主收到限流错误后的等待上限，不控制账号选择。

在 **设置 → 订阅 → 对应服务商 → 管理** 中可编辑账号别名、自动 Pool 参与范围、模型白名单以及独立账号模型入口（固定绑定单账号，不做故障转移）。详见 [账号与模型管理](docs/account-management.zh.md) 与 [模型池与限流机制](docs/pool-and-rate-limits.zh.md)。

### 显示名、可见模型、推理档与速度

- **订阅与模型显示名** —— 在**管理**顶部修改订阅显示名，在**编辑模型列表**中修改模型显示名（单行，最多 80 字符，存于 `provider-settings.json`）。订阅显示名同步用作原生模型选择器的服务商分组标题；留空或点击**恢复默认**后保存即可还原，不影响 provider/模型 ID 与路由。
- **编辑模型列表** —— 筛选可见模型（默认自动展示全部发现模型，手动保存后转为显式列表，隐藏模型仍可供已有会话使用）、配置默认推理档（**跟随服务商**或按池交集指定）、设置 Codex 上下文 token 预算或 Grok `context_windows` 档位（仅调整 DSH 本地压缩预算）、设置 Codex **子代理默认速度**、开关服务商工具（Codex `web_search` 与图片生成；Grok 图片生成、视频生成与 X 搜索），或点击**刷新**立即拉取最新目录。所有修改共用一组**保存更改 / 取消**按钮。
- **记住 Codex 对话速度** —— 输入框**速度**开关与 `/fast` 按底层模型跨切换与重启记住上次成功选择（`model-speeds.json`），独立于子代理默认速度。
- **Google AI Ultra 推理等级**由所选 Gemini 模型决定，每个模型有自己的默认等级。

### 额度徽标与用量看板

- **输入框胶囊** —— 单账号服务商显示最多两个百分比（5 小时在前、每周在后），多账号显示已登录账号数；点击展开所有服务商、账号明细、重置时间与 Codex credits 余额。
- **显示偏好** —— **设置 → 订阅 → 状态栏额度显示**（仅显示当前订阅 / 不显示）、**额度百分比**（已用 / 剩余）与 **左侧边栏入口**（显示 / 不显示）保存在浏览器本地并在标签页间同步，不影响账号路由与耗尽保护。隐藏入口不会注销看板页面；停留在看板时关闭入口会自动切回对话。
- **用量看板** —— 点击侧边栏**订阅**查看跨 Codex、Claude 和 Grok 的 KPI、26 周热力图、每日趋势与 5 小时/每周额度周期图，或清空插件本地历史。详见 [用量追踪与看板](docs/usage-tracking.zh.md)。

## 配置

DSH profile 中的核心插件配置示例：

```yaml
- id: llm-subscriptions
  name: dsh-plugin-subscriptions
  config:
    providers: [codex, claude]        # 子集；默认启用全部五项
    streamIdleTimeoutMs: 300000
    claudePromptCacheTtl: 5m          # Claude 提示缓存时长：5m（默认）或 1h（亦可在管理面板免重启切换）
    claudeDeferTools: []              # Claude：发送 defer_loading 的字面工具名或 prefix* 模式列表
    rateLimit:
      strategy: auto                  # 全部入池账号自动切换；默认 wait。订阅设置可覆盖
      wait: true                      # 等待服务端披露的 429 限流窗口重开（默认开启）
      maxWaitMs: 21600000             # 单次等待上限 6 小时（覆盖 5 小时会话窗口）
    models:                           # 可选的目录覆盖项
      codex:
        - { id: gpt-5.6-sol, name: GPT-5.6 Sol, contextWindow: 272000, inputModalities: [text, image] }
      copilot:                        # 手工条目会关闭 Copilot 目录自动发现
        - { id: gpt-5.6-sol, wire: responses }   # 仅 copilot：固定为 chat-completions 或 responses
    pool:
      enabled: true                   # 默认开启；同一服务商登录 ≥2 个账号时生效
      strategy: quota_aware           # priority | quota_aware | quota_normalized
      switchMargin: 2                 # quota_aware / quota_normalized 的粘性切换滞后倍率
      autoAccounts: true              # 自动把共有目录模型池化到同服务商各账号
      families:                       # 可选：为单个模型显式指定同服务商账号列表
        claude-sonnet-5:
          - { provider: claude, model: claude-sonnet-5 }
          - { provider: claude, account: bob@example.com, model: claude-sonnet-5 }
      tiers:                          # 可选：额外的跨模型回退选择器条目
        smart:
          - { provider: claude, model: claude-sonnet-5 }
          - { provider: codex, model: gpt-5.6-sol }
          - { provider: grok, model: grok-4.6 }
```

如需在单账号或整个账号池均处于冷却时自动等待服务端披露的 429 重开时刻（受 `rateLimit.maxWaitMs` 上限约束），请在 profile 编排中加入 [`@deepseek-ai/dsh-llm-retry`](https://www.npmjs.com/package/@deepseek-ai/dsh-llm-retry)：

```yaml
- name: '@deepseek-ai/dsh-llm-retry'
```

详细配置与进阶机制请参阅专题文档：

- **完整 YAML Schema、环境变量与 `~/.dsh/plugins/subscriptions/` 本地存储布局** → [配置与存储参考](docs/configuration-and-storage.zh.md)
- **模型池策略（`priority`、`quota_aware`、`quota_normalized`）、Codex credits 兜底、冷却分类、429 等待与 Codex 重置卡** → [模型池与限流机制](docs/pool-and-rate-limits.zh.md)
- **服务商专属选项与协议细节**（`claudePromptCacheTtl` —— 亦可在 **设置 → 订阅 → Claude → 管理 → 提示缓存时长** 中免重启修改、`claudeDeferTools`、Claude 扩展思考回放、Copilot `wire`、`codexClientVersion`、Google AI Ultra OAuth）→ [服务商指南](docs/providers.zh.md)

### 代理

推荐优先使用 DSH 宿主统一代理（在启动环境或 `$DSH_HOME/.env` 中配置 `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` 与 `NO_PROXY`，参见 [DSH 网络代理指南](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.1.3-alpha.1/docs/user/guide/network-proxy.zh.md)），重启 DSH 后**关闭插件代理**。注意环境变量中的代理凭据会被子命令继承，与插件私有配置文件的边界不同。

插件仍保留可选的独立代理覆盖（**设置 → 订阅 → 代理 → 配置…**），适用于仅订阅相关请求走代理的场景（覆盖 token 交换、模型流式调用、用量查询、目录发现，以及 `web_search` / `x_search` / `image_generate` / `video_generate` 工具）。填写 HTTP(S) 代理地址（如 `http://127.0.0.1:7890`）、可选用户名/密码（密码保存在 `~/.dsh/plugins/subscriptions/proxy.json`，权限 `0600`，永不回传浏览器）和可选逗号分隔绕过列表后，可点**测试**验证。保存后立即生效无需重启；关闭或绕过时回退到 DSH 全局 fetch 路由（需要直连时请配置宿主 `NO_PROXY`）。浏览器 OAuth 页面走浏览器/系统代理，不支持 SOCKS 代理。

## 文档

- [文档索引](docs/README.zh.md) —— 全部技术与使用文档导览
- [账号与模型管理](docs/account-management.zh.md) —— 多账号管理面板、别名、Pool 白名单、独立模型入口、显示名与 Claude 缓存时长切换
- [配置与存储参考](docs/configuration-and-storage.zh.md) —— 完整 YAML 配置项、环境变量与 `~/.dsh/plugins/subscriptions/` 本地文件布局
- [服务商指南](docs/providers.zh.md) —— Codex、Claude、Grok、Copilot 与 Google AI Ultra 的协议细节、目录/版本发现、特性与高级选项
- [模型池与限流机制](docs/pool-and-rate-limits.zh.md) —— 调度策略（`priority`、`quota_aware`、`quota_normalized`）、credits 兜底、冷却规则、429 等待与 Codex 重置卡
- [用量追踪与看板](docs/usage-tracking.zh.md) —— 用量看板本地存储、额度周期追踪、状态栏缓存与多进程持久化
- [图片账号调度](docs/image-account-pool.zh.md) —— `image_generate`（生图与改图）的多账号故障转移机制
- [本地开发](#开发) —— 快照输入、离线检查与打包

## 开发

在本目录使用 Node.js 24 与 npm。以下命令无需安装依赖，不需要 DSH 配置、相邻插件、网络或 TypeScript 工具链：

```sh
npm run build
npm run test:build
npm pack --offline
```

- **主机端**：以已提交的 `lib/index.js` 及其导入模块为准。构建用 Node 实验性的 VM 模块接口解析静态 ESM 依赖，不执行插件。运行时仍需要 DSH 平台提供的 peer 和 `undici`。
- **客户端**：DSH 加载的是 `lib/client.js`，不是 `lib/client/index.js`。标记区外的加载器和注册代码是受版本控制的输入。仅标记区内的正文由 `lib/client/api-key-settings.js` 生成，修改时两者需同步。标记缺失或重复时构建报错，需人工核对快照；输出相同时不写文件。
- **打包**：`prepack` 会再次构建。包中保留运行时 JS、类型声明、本地化、图标和补丁，不分发已过时的源映射。`test:build` 在隔离副本中验证构建和实际打包，不会执行完整的 `npm test` 套件或调用真实服务。
- **历史源码**：`src/`、TypeScript 测试、pnpm 元数据和 tsdown 配置来自另一版上游，无法从零重建当前快照。旧编译配置的输出已与 `lib/` 分开；切勿将 `lib/` 当作临时构建目录清空。

本包负责订阅路由、设置、用量展示和配套工具，不依赖其他本地插件，不承担独立模型选择器、提示词改写或通知策略的职责。

### 版本与部署检查

插件不限制 DSH 版本：不声明 `engines.dsh`，由宿主提供的 DSH 对等依赖保留为 `*`。新正式版和预发布版无需版本豁免即可尝试加载，但通过版本检查不代表接口兼容。在安装了 `undici` 7.x 的检出目录中，针对目标 CLI 检查模块导入、注册接口和客户端插槽：

```sh
npm run test:dsh -- /path/to/node_modules/@deepseek-ai/dsh
```

该命令用指定 CLI 的公开接口和内存中的链接映射检查版本准入、主机静态导入、空目录注册与释放、客户端插槽声明。它不加载用户配置、不执行订阅插件，也不验证在线服务或页面渲染。

DSH 的外部 `link:` 部署按 `peerDependencies` 解析平台包；直接用 Node 启动检出目录可能误用旧开发依赖。隔离部署可向 DSH 插件管理器提供上述 `npm pack --offline` 生成的 `.tgz` 绝对路径，避免携带开发目录的 `node_modules`。打包本身不包含 `undici`，部署环境需能满足该依赖。

## 相关插件

以下第三方项目均为可选项，本包不依赖它们：

- [`dsh-plugin-auto-review`](https://github.com/delef/dsh-plugin-auto-review) —— 面向 DSH 工具审批的 provider 原生自动审查。在本插件注册的 `codex` / `grok` 路由（或兼容路由）之上通过 `ctx.llm.stream()` 复现 Codex Guardian 与 Grok 提权审查逻辑，不接触账号与凭据。安装：`dsh plugin --profile web add dsh-plugin-auto-review`。
- [`dsh-sidebar-session-provider-icon`](https://github.com/prgrmrwy/dsh-sidebar-session-provider-icon) —— 在侧边栏每个会话标题前绘制输入框当前选中模型的品牌 logo，一眼区分 `codex`、`claude`、`grok`、`copilot` 或聚合路由。读取 DSH 自身的模型选择状态（历史会话回退至最近一次请求），不直接请求模型提供商。安装：`dsh plugin --profile web add dsh-sidebar-session-provider-icon`。

## 许可证

[MIT](LICENSE)
