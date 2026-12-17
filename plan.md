# magpie-livekit-auth 实施计划

目标：把 **LiveKit Inference** 变成一个 magpie 供应商，让 Claude Code / Codex / OpenCode 等 agent
用一把 LiveKit API Key 就能选到 DeepSeek、GPT、Gemini、Kimi、Grok。

截至 2026-11-21 的调研结论（LiveKit 网关实测，非文档推测）：

- `https://agent-gateway.livekit.cloud/v1` 兼容 OpenAI Chat Completions
- **支持 tools**：流式 delta.tool_calls、`finish_reason: "tool_calls"`、`role:"tool"` 回传全部通过
- `openai/gpt-6-luna` **只认** `max_completion_tokens`，传 `max_tokens` 返回 400
- `reasoning_effort` 六个模型全接受（minimal/low/medium/high 均 200）
- `moonshotai/kimi-k2.6` 预算过小会把 token 全烧在思考上、正文为空 → 需兜底 8000
- `deepseek-ai/deepseek-v4-pro` 关掉思考会答错 → 默认档位不设 none
- `X-LiveKit-Inference-Provider` 可固定上游，但只对部分组合有效且无回退 → **不使用**
- 网关不校验 `max_completion_tokens` 上界 → 数字必须写死

后端与参数实测（2026-11-28，从响应里的 `extra_content.livekit.inference_deployment` 读到）：

- 后端：gemini → `standard_aistudio` / `standard_vertex`（同一模型按请求切换）；deepseek →
  `standard_baseten`；kimi → `standard_vercel`；gpt-6-luna → `openai_eu`；grok → `standard_xai`
- 采样参数被选择性丢弃：`temperature` 3.0 / -1.0（越界）不报错 → 被丢；
  `frequency_penalty` 9 报 Google 原文 400 → 被转发
- 静默回退仍在：请求 `deepseek-v4-pro` 返回 200，实际由 `google/gemma-4-31B-it` 回答
  （后端 `livekit_gemma_banana_echo`，LiveKit 自托管）
- 长上下文未截断：约 1.3 万 token 的系统提示，开头/结尾暗号都能复述
- 思考深度未被卡：同一难题 low/medium/high 分别 210 / 427 / 796 个思考 token

## 文件

```
magpie-livekit-auth/
├── plan.md              本文件
├── package.json         包清单 + magpie 字段
├── index.mjs            唯一入口，零依赖
├── test/plugin.test.mjs bun test
├── README.md            装法 / 两个值从哪来 / 额度警告
├── LICENSE              MIT
└── .gitignore
```

## 任务

- [x] 0 骨架：目录、6 个文件建好，`bun test` 可跑
- [x] 1 签票：`signToken()` HS256，payload 与真实令牌一致
- [x] 2 真连：签出的票打 `/chat/completions` 断言 200
- [x] 3 模型表：6 条，key/id 分离，context/output 按查证值
- [x] 4 登录：两个 prompt（text + password），authorize 校验
- [x] 5 loader：每请求重签 + 覆盖 Authorization + 改 body
- [x] 6 错误映射：401 打标，402/429/403/404 透传
- [x] 7 实测消息体：确认 magpie 把 variant 编成什么字段
- [x] 8 README
- [x] 9 上 GitHub + v0.1.0
- [x] 11 自动发现：provider.models 先问 /v1/models，空则用本地表
- [x] 12 额度面板：auth.usage 探针读 Credits/RPM/TPM 头 + 回退/告警提醒
- [x] 13 回退检测：读取 X-Livekit-Inference-Llm-Model-Fallback 并告警
- [x] 14 移除 deepseek-v4-pro（实测回退到 Gemma 4 31B）
- [ ] 10 服务器验收（用户执行）

## 模型表

`models.mjs` 由 `scripts/sync-models.mjs` 从上游生成，不再手写：目录/上下架取自 docs，
价格与推理标记取自价格页内嵌目录，context/output 取自 models.dev。45 条（2026-12-17）。

规则：RETIRED、退役日期已过、一周内要下架的不上；DEPRECATED 但退役日期在 7 天之后的上
（GPT-4.1/4o 的 azure 还能用到 2027）。同名 key 撞车时保留先出现的（新 id 在前）。

人工覆盖只有两处，写在脚本的 `OVERRIDES` 里：

- `deepseek-v4.1-flash` 这条 key 不跟着 id 改成 `-1017`（用户的配置存的是 key）
- 2026-11 实测过的 5 个模型，窗口和 reasoning_effort 档位沿用实测值，其余留空

## 验收

```
magpie plugin add huameiwei-vc/magpie-livekit-auth#v0.1.0
magpie plugin login livekit
magpie provider test livekit
```
再在 agent 里选 `livekit/deepseek-v4.1-flash`，让它改一个文件。

## 风险

| 风险 | 应对 |
|---|---|
| $2.50 试用额度很快烧完 | README 大字说明，不推荐当主力 |
| 并发 5，agent 并行会 429 | maxConcurrency 5，透传 429 让 magpie 切号 |
| 模型每月下架 | `npm run sync-models` 重新生成，弃用/过期自动剔除 |
| 供应商固定头 2027-03 废弃 | 不使用 |
| Kimi 空回答 | 8000 兜底 |
