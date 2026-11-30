# 账号与模型管理 / Account and model management

在 **设置 → 订阅 → 对应服务商 → 管理** 中配置账号。保存前的修改只属于本地草稿；取消不会写入配置。

## 配置含义

- **别名**：例如“个人”“工作”。模型选择器将该别名作为账号分组标题；内部绑定使用稳定账号 key，修改别名不会改变路由。
- **账号独立路由**：每个账号目录中的每个模型都会作为独立入口列出，包括名称相同的模型。选择某个入口后，只使用对应账号，不会因为限流、额度耗尽、凭据错误或模型不可用而静默切换至其他账号。
- **旧设置兼容**：旧版本保存的“加入自动 Pool”“Pool 模型列表”和“独立模型入口”字段仍可读取与保存，但不再控制普通账号入口。自动跨账号聊天 Pool 已移除。显式 `pool.tiers` 仍可配置额外的多成员入口，并遵守已保存的池成员限制；图片账号调度仍由原有配置控制。

## 工作与个人账号示例

| 账号 | 别名 | 选择器入口 |
|---|---|---|
| 个人账号 | 个人 | `个人 · <模型>` |
| 工作账号 | 工作 | `工作 · <模型>` |

即使两个账号都提供同一模型，选择器也会分别显示两个入口，并绑定相应账号。账号被删除、凭据失效或额度不足时，该入口报错，不会自动改用另一个账号。未带账号命名空间的旧模型 ID 仍路由至默认账号，但也不会搜索其他账号作为回退。要让旧会话固定使用某个账号，请在模型选择器里重新选择该账号下的模型。

## 范围与限制

这些配置约束插件的 **LLM 对话模型路由**，不是整个会话的隐私隔离开关。图片生成、视频生成和 X 搜索等工具仍使用各自的账号策略；指定其他模型的子代理也不因此自动绑定账号。需要严格的工作/个人数据隔离时，不能只依赖此设置。

服务商级“编辑模型列表”继续管理模型显示、上下文和工具偏好；账号管理不重置这些设置。模型显示名按服务商/model ID 共用；账号别名则仅用于相应账号的路由标题。

---

Open **Settings → Subscriptions → provider → Manage** to edit account aliases. The model picker lists every discovered account/model pair as a separate route, including duplicate model names across accounts. A selected route always stays bound to that account; errors, quota exhaustion, rate limits, or unavailable models never trigger silent failover to a sibling account.

Legacy `poolEnabled`, `poolModels`, and `independentEntry` settings are retained for compatibility but no longer govern ordinary account routes. Automatic cross-account chat pools are removed. Explicit `pool.tiers` entries still honor saved `poolEnabled`/`poolModels` membership restrictions, and image-account scheduling keeps its separate existing configuration. Unless the ID explicitly names a configured tier, a legacy unscoped model ID uses only the current default account. To keep an existing session on a particular login, reselect the model under that account in the picker.

These controls govern LLM model routing only. Image/video generation, X search, and agents explicitly selecting other models retain their own routing policies. This feature is not a session-wide privacy-isolation guarantee.
