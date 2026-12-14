中文 | [English](../en/accounts-and-models.md) · [返回 README](../../README.md)

# 功能详解

## 自动发现与同步

- 服务地址可以是本地或远程，`/v1`、`/v1/chat/completions`、`/v1/messages` 等后缀会自动去掉。
- 地址留空时，依次尝试：已有路由的地址、环境变量 `CLIPROXYAPI_BASE_URL`、本机 `127.0.0.1:8317`。
- 读取 `/v1/models?client_version=pi` 的富元数据目录（也兼容标准 OpenAI `data[]` 格式），并用 `/v1/models` 的 `owned_by` 判断模型家族、用其中的 `type` 识别生图模型。
- 生图 / 生视频模型不会写入对话路由，见 [生图 / 生视频模型](media.md#生图--生视频模型生成标签页)。
- 所有账号按统一间隔自动刷新（默认 300 秒）；模型目录没有变化时不写入任何设置。

## 模型勾选

- 搜索、家族标签、全部 / 已勾选 / 未勾选切换、批量勾选。**只有勾选的模型会出现在模型选择器中**；勾选为空表示全部显示。
- 还可以用「包含 / 排除关键词」规则进一步过滤。
- 从未保存过勾选的账号，首次探测成功后自动勾选推荐模型（见下一节，最多 12 个），按该服务自己的模型目录计算；**恢复推荐精选** 可随时恢复这组勾选。推荐的模型在列表里带「推荐」标记，旁边的 ⓘ 说明推荐理由。

## 推荐与选择建议

- **按产品线推荐。** 同一厂商的不同产品线分开看：Claude Opus、Sonnet、Haiku、Fable，GPT 的 sol / terra / luna / astra，Gemini 与 Gemini Flash 等。每条产品线取最新的一个型号：有发布日期时按日期，否则按名称里的版本号（`claude-5-fable` 和 `claude-fable-5` 视为同一条线，带日期的后缀不算版本）。同一版本优先不带 `-thinking`、`-fast`、`-1m` 等后缀、也不带 `devin/` 这类前缀的型号。
- **淘汰旧产品线。** 比本家族最新型号早 180 天以上的产品线（没有日期时，主版本号低于本家族最新主版本的产品线）不推荐，例如有 Gemini 4 时的 Gemini 3.1 Pro。上游标记为弃用或已过下线日期的型号也不推荐。
- **只推荐旗舰。** 有在线能力评分时（来自 OpenRouter 转载的 Artificial Analysis 智能指数），按评分从高到低，只保留达到本服务最强产品线 80% 的产品线，最多 12 个；轻量线（如 Haiku、Flash、luna）、没有评分的小众模型自然落选。一条线的最新型号还没有评分时，沿用该线已有型号的最高分。没有评分时（关闭在线资料或下载失败且无缓存），推荐主流厂商（Claude、GPT、Gemini、Grok、DeepSeek、Qwen、GLM、Kimi 等）的非轻量产品线，各厂商轮流，最多 12 个。看不出产品线的不透明 id（如 `model_private_12`）会改用显示名判断，仍无法判断的不推荐。
- **每个渠道至少一个。** 账号接入的每个 CPA 渠道（带前缀的按前缀，如 `devin/`；不带前缀的按 `/v1/models` 的 `owned_by`，如 `xai`、`openai`、`antigravity`）如果还没有模型入选，就补上该渠道**自己的**最佳模型：评分最高的产品线，没有评分时取该渠道的主力产品线（型号最多的一条）。带前缀渠道转接的其他厂商模型不算它自己的，例如 Devin 渠道自己的是 Cognition 的 SWE 系列，所以会推荐 `devin/swe-2`；接入 Grok 渠道会推荐最好的 Grok。这类推荐的 ⓘ 会注明来自哪个渠道，并占用 12 个名额中的位置。
- **在线模型资料（默认开启，所有账号共用）。** 开启后，插件每天从 [models.dev](https://models.dev/api.json) 和 [OpenRouter](https://openrouter.ai/api/v1/models) 下载公开的模型资料：产品线、发布日期、弃用状态、下线日期、上下文与输出上限、价格和能力评分。**只下载，不上传任何账号、密钥、服务地址或模型列表**，匹配都在本机完成。资料缓存在 `model-info.json`，失败时继续使用旧缓存，一小时后重试；没有资料时按 CPA 目录自身的日期和版本号推荐。可在「模型」标签顶部的「在线模型资料」开关关闭。首次自动勾选会等待在线资料最多约 4 秒。
- **补全缺失的上限。** CPA 目录没有给出上下文窗口或最大输出时，用在线资料里精确匹配同一型号的值（最大输出不超过 128K、不超过上下文窗口），代替固定的 262144 / 64000；CPA 给出的值始终优先。编辑参数里的「探测值」会注明来自在线资料。
- **选择建议。** 「模型」标签顶部会提示：已勾选产品线出现了更新的型号（可「加入」或「替换」）、已勾选的型号不在服务目录中（有同名的带前缀型号时可「改为」它）、已勾选的型号被上游弃用。建议不会自动修改勾选，点按钮后仍需「保存并应用」。

## 单模型参数覆盖

已勾选模型的 **编辑参数** 可以单独设置：上下文窗口、最大输出、图片输入、思考等级（`off`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`）和请求协议，也可一键恢复自动探测值。

## 多账号

- 每个账号写入自己的一组路由：第一个账号为 `cli-proxy` / `cli-proxy-responses` / `cli-proxy-messages` / `cli-proxy-gemini`，之后依次为 `cli-proxy-2*`、`cli-proxy-3*`……；密钥引用名依次为 `CLI_PROXY_API_KEY`、`CLI_PROXY_API_KEY_2`……。模型选择器按账号名称分组。
- **停用**账号：保留全部配置，但移除它的路由，模型从选择器中消失；其他账号不受影响。
- **新增**账号：「+ 添加账号」先用填写的地址和密钥测试连接，成功才创建并启用；也可以选择「仍然添加（不启用）」。
- 每个账号的页面分 **连接 / 模型 / 生成 / 额度** 四个标签，顶部账号栏对所有标签共用。账号标题旁的「启用」开关立即生效；「⋯」菜单里是「立即探测刷新」和「删除此账号」。
- 连接和模型的改动统一记录，底部出现「有未保存的更改 · 放弃更改 / 保存并应用」；切换账号前会提醒未保存的更改。「测试连接」用正在编辑的地址和密钥探测，不保存任何内容。
- 次要说明收进标签旁的 ⓘ 提示（悬停、键盘聚焦或点击打开）。
- 填写了服务地址的账号**只连接该地址**，连不上就报错，不会悄悄改连本地 `:8317`，避免两个账号指向同一个服务。
- 不同账号的路由 ID 不能重叠，冲突的修改会被拒绝。
- **删除**账号会移除它的路由，但保留凭证服务里的密钥。

## 提示词净化（兼容性）

- 部分上游网关会拒绝包含精确短语 **DeepSeek Harness**（不区分大小写）的系统提示词，返回不带原因的 429；CPA 还会据此给整个账号增加冷却时间。已确认 Antigravity 的 Gemini 账号存在此行为，且与模型无关、与额度无关（同样的提示词换成别的不含该短语的文本都正常返回）。
- 连接页「高级路由与规则过滤」里的 **提示词净化（兼容性）** 开关（默认开启）把该账号各条路由请求的系统提示词中**每一个**该短语整体替换为下方「替换文本」。
- 「替换文本」留空时使用默认值 `Custom Harness`，开场白变成 “You are an AI agent powered by Custom Harness.”，其他位置如 “the Custom Harness Web GUI” 也保持通顺；填入自定义文本后每个该短语都替换为它（例如 `Codex`）。该短语在提示词中按专有名词使用，自定义文本建议同样用不带冠词的名称。
- 只改名称还不够：Google 是按内容综合判断，而不是简单的关键词过滤。DSH Web GUI 说明里的 “The browser provides no implicit DOM, route, or screenshot context.” 单独发送不会被拦，与前后文（“…they mean this GUI. … The client-plugin…”）连在一起就会 429。开关打开时这一句也会被删除（删除后前后文之间只留一个空格），删掉后完整提示词正常返回。代价只是模型少了“浏览器不提供隐式页面上下文”这条提示。
- 改写在提示词组装的最后阶段（`system-prompt/assemble`）发生，覆盖提示词分节、运行时上下文分节和插值变量；**只在发往该账号的请求时生效**，其他账号和原生提供商不受影响。
- DSH 0.3 起会在组装后按注册来源重新读取运行时上下文，插件会把改写过的可选上下文以 `<原名>#cliproxyapi-sanitized` 的名称重新提交，使净化结果保留下来（名称只用于界面归属，模型看到的仍是正文）。DSH 强制保留的必需上下文和「完整」提示词分节会被 DSH 原样恢复，插件无法改写。
- 会话中已保存的历史提示词不改动：净化后的提示词只对新写入的提示词版本生效；需要旧会话完全替换时新开一个会话即可。

## 协议路由

CPA 对每个模型同时提供 OpenAI Chat、OpenAI Responses、Anthropic Messages、Gemini `generateContent` 四种入口，入口协议和上游不一致时需要转换。默认的自动模式让每个模型直接使用上游协议：

| 模型家族（依据 `owned_by` 与模型 id） | 协议 | 路由（以 `cli-proxy` 为例） |
|---|---|---|
| Claude（含 `devin/claude-*`、Antigravity Claude） | Anthropic Messages `/v1/messages` | `cli-proxy-messages` |
| OpenAI / Codex / GPT、xAI Grok | OpenAI Responses `/v1/responses` | `cli-proxy-responses` |
| Gemini（不带前缀的 `gemini-*`） | Gemini `/v1beta/models/…:streamGenerateContent` | `cli-proxy-gemini` |
| DeepSeek、Kimi、GLM、SWE、gpt-oss、带前缀的 Gemini（如 `devin/gemini-*`）等 | OpenAI Chat `/v1/chat/completions` | `cli-proxy` |

- Gemini 原生协议必须配置 API Key（DSH 不发送没有密钥的 Gemini 请求）；未配置密钥的账号，Gemini 模型仍走 OpenAI Chat。
- Gemini 路由只提供 `minimal` / `low` / `medium` / `high` 思考档位，`xhigh` / `max` 不显示；目录未声明 `off` 时也不提供关闭思考。反重力等用后缀区分档位的模型 ID（如 `gemini-4-hydrogen-xhigh`），档位以后缀为准。
- 带前缀的 Gemini（如 `devin/gemini-*`）留在 OpenAI Chat：DSH 的 Gemini 适配器按 `gemini-` 开头的 ID 处理工具调用 ID 等细节。
- 升级后 Gemini 模型从 `cli-proxy` 移到 `cli-proxy-gemini`，已经在用 Gemini 的旧会话需要在模型选择器里重新选一次。
- DSH 每条路由只能有一种协议，模型按协议分到各条路由；没有模型的路由会自动移除。默认模型因此换了路由时，`agent-default-model` 会自动跟随。
- Claude 4.6+ / 5.x / Fable 使用自适应思考（`effort`），更早的 Claude 使用 token 预算。
- 可以改为「统一使用」某一种协议，或在单个模型的「编辑参数」里指定。
- 你在路由上手动加的其他字段（如 `retryPolicy`）会被保留。
