#!/usr/bin/env node
/**
 * 从上游重建 models.mjs。
 *
 *   node scripts/sync-models.mjs          只看差异，不写盘
 *   node scripts/sync-models.mjs --write  重写 models.mjs
 *
 * 三个数据源，各管一件事：
 *   docs.livekit.io/agents/models/llm.md    哪些模型在卖、正式 id、谁下架了
 *   livekit.com/pricing/inference           价格、是否推理模型（页面里内嵌的目录 JSON）
 *   models.dev/api.json                     上下文窗口和输出上限
 *
 * /v1/models 是空的，别指望它。价格只认 LiveKit 的页面：models.dev 上的是模型厂
 * 自己的价，和 LiveKit 转卖价不是一回事。
 *
 * reasoning 档位不猜：要先用 scripts/probe-effort.mjs 真打一遍网关，
 * 结果落在 scripts/efforts.json，这里只取"文档支持 ∩ 没被 400 打回"。
 */

import { readFile } from "node:fs/promises";

const DOCS_URL = "https://docs.livekit.io/agents/models/llm.md";
const PRICING_URL = "https://livekit.com/pricing/inference";
const MODELS_DEV_URL = "https://models.dev/api.json";
const OUT = new URL("../models.mjs", import.meta.url);

const FAMILY_ORDER = ["deepseek-ai", "google", "openai", "moonshotai", "xai", "meta", "livekit"];

/**
 * 上游给不了、只能人工确认的部分。
 *   key      界面上的名字，改了就是破坏性变更（用户的配置里存的是它）
 *   name     中文/英文显示名
 *   limit    2026-11 实测过的窗口，比 models.dev 的众数可信
 *   variants 实测接受 reasoning_effort 的档位；没实测的留空，不给用户瞎选
 */
const OVERRIDES = {
  "deepseek-ai/deepseek-v4.1-flash-1017": {
    key: "deepseek-v4.1-flash",
    name: "DeepSeek V4.1 Flash",
    limit: { context: 1048576, input: 1048576, output: 384000 },
    variants: { low: {}, medium: {}, high: {} },
  },
  "openai/gpt-6-luna": {
    limit: { context: 1050000, input: 1050000, output: 128000 },
    variants: { minimal: {}, low: {}, medium: {}, high: {} },
  },
  "google/gemini-3.8-flash": {
    limit: { context: 1048576, input: 1048576, output: 65536 },
    variants: { low: {}, medium: {}, high: {} },
  },
  "moonshotai/kimi-k2.6": {
    limit: { context: 262144, input: 262144, output: 262144 },
    variants: { low: {}, medium: {}, high: {} },
  },
  "xai/grok-4.7": {
    limit: { context: 524288, input: 524288, output: 131072 },
    variants: { low: {}, medium: {}, high: {} },
  },
};

const DEFAULT_LIMIT = { context: 128000, input: 128000, output: 32000 };

/**
 * 文档写死的档位。文档没写的（DeepSeek、Kimi）就不给选择，只用实测能过的。
 * GPT-6.2 例外：docs 明说支持 xhigh。
 */
function documentedEfforts(id) {
  if (id.startsWith("openai/gpt-6.2-")) return ["low", "medium", "high", "xhigh"];
  if (id.startsWith("openai/")) return ["low", "medium", "high"];
  if (id.startsWith("google/gemini")) return ["low", "medium", "high"];
  if (id.startsWith("xai/")) return ["low", "medium", "high"];
  if (id.startsWith("meta/")) return ["minimal", "low", "medium", "high", "xhigh", "max"];
  return []; // gemma 只有一个开关；DeepSeek/Kimi 文档没写 reasoning_effort
}

const get = async (url) => {
  const res = await fetch(url, { headers: { "user-agent": "livekit-inference-provider/sync" } });
  if (!res.ok) throw new Error(`${url} → HTTP ${res.status}`);
  return res;
};

/** 文档页的表格：| 名字 | `id` | providers | EU | */
async function readDocs() {
  const md = await (await get(DOCS_URL)).text();
  const rows = [];
  for (const line of md.split("\n")) {
    if (!line.startsWith("|")) continue;
    const cells = line.split("|").slice(1, -1).map((c) => c.trim());
    if (cells.length < 3) continue;
    const id = /^`([^`]+)`$/.exec(cells[1])?.[1];
    if (!id?.includes("/")) continue; // 表头、分隔行，以及参数表里的 `float` 之类
    rows.push({ id, name: cells[0], providers: cells[2] });
  }
  return rows;
}

/** 按顶层分号切 provider 单元格：括号里的 "; use X" 不算分隔 */
function providerSegments(cell) {
  const out = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < cell.length; i++) {
    const ch = cell[i];
    if (ch === "(") depth++;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if (ch === ";" && depth === 0) {
      out.push(cell.slice(start, i));
      start = i + 1;
    }
  }
  out.push(cell.slice(start));
  return out.map((s) => s.trim()).filter(Boolean);
}

/**
 * 还能不能调：
 * - RETIRED、退役日期已过：不能
 * - DEPRECATED 但写了未来的退役日期：能（比如 GPT-4.1 的 azure 到 2027-04）
 * - 只写 DEPRECATED 没有日期：当作不能用
 */
const RETIRE_GRACE_DAYS = 7; // 一周内就下架的不上架：装完就坏

function providerAlive(segment, today) {
  if (/\*\*RETIRED\*\*/i.test(segment)) return false;
  const retired = /retires (\w+ \d+, \d{4})/i.exec(segment);
  if (retired) return new Date(retired[1]) - today > RETIRE_GRACE_DAYS * 86400000;
  if (/\*\*DEPRECATED\*\*/i.test(segment)) return false;
  return true;
}

/** 还能调、但故意不上的：要么实测会回退，要么被同价的新 id 取代 */
const BLOCKED = new Map([
  ["deepseek-ai/deepseek-v4-pro", "实测两次都被回退到 Gemma 4 31B"],
  ["deepseek-ai/deepseek-ai/deepseek-v4.1-flash-1017", "被 -1017 取代，同价，12-18 下架"],
  ["google/gemini-3.7-flash", "被 gemini-3.8-flash 取代，同价"],
]);

/** 全 provider 都下线/弃用的行才会被丢掉；只弃用一个后端的照留 */
function stillSold(row, today) {
  return providerSegments(row.providers).some((s) => providerAlive(s, today));
}

/** 价格页里那段目录 JSON：先从 flight 数据里还原成字符串，再解析 */
async function readCatalog() {
  const html = await (await get(PRICING_URL)).text();
  const marker = '[{\\"model_id\\"';
  let best = [];
  for (let i = html.indexOf(marker); i !== -1; i = html.indexOf(marker, i + 1)) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    let j = i;
    for (; j < html.length; j++) {
      const ch = html[j];
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = !inString;
      else if (!inString && ch === "[") depth++;
      else if (!inString && ch === "]") {
        depth--;
        if (depth === 0) break;
      }
    }
    try {
      const parsed = JSON.parse(JSON.parse(`"${html.slice(i, j + 1)}"`));
      if (Array.isArray(parsed) && parsed.length > best.length) best = parsed;
    } catch {
      /* 不是这段，继续找 */
    }
  }
  if (!best.length) throw new Error("价格页里没找到目录 JSON");
  return best;
}

/** models.dev：同名模型在几十个 provider 下，取出现最多的那组窗口 */
async function readLimits() {
  const api = await (await get(MODELS_DEV_URL)).json();
  const votes = new Map();
  for (const provider of Object.values(api)) {
    for (const [id, model] of Object.entries(provider.models ?? {})) {
      const limit = model.limit;
      if (!limit?.context || !limit?.output) continue;
      const base = id.split("/").pop();
      const key = JSON.stringify({ context: limit.context, output: limit.output });
      const bucket = votes.get(base) ?? new Map();
      bucket.set(key, (bucket.get(key) ?? 0) + 1);
      votes.set(base, bucket);
    }
  }
  const out = new Map();
  for (const [base, bucket] of votes) {
    const [winner] = [...bucket.entries()].sort((a, b) => b[1] - a[1])[0];
    const { context, output } = JSON.parse(winner);
    out.set(base, { context, input: context, output });
  }
  return out;
}

const money = (v) => Number(v);

function priceOf(entry) {
  const rates = entry?.pricing_current?.rates ?? [];
  const rate = (metric) => {
    const found = rates.find((r) => r.metric === metric);
    const amount = found?.unit_price?.build?.amount;
    return amount == null ? null : money(amount);
  };
  const input = rate("input_tokens");
  const output = rate("output_tokens");
  if (input == null || output == null) return null;
  return {
    input,
    output,
    cache_read: rate("cached_input_tokens") ?? 0,
    cache_write: rate("cache_write_tokens") ?? 0,
  };
}

function build({ docs, catalog, limits, measured, today }) {
  const byLabel = new Map();
  for (const entry of catalog) {
    if (entry.use_case?.id !== "llm") continue;
    if (entry.is_sunset) continue;
    const seen = byLabel.get(entry.model_label);
    // 同一个名字有现役和弃用两条（azure/openai），价格一样时优先现役
    if (!seen || (seen.is_deprecated && !entry.is_deprecated)) byLabel.set(entry.model_label, entry);
  }

  const seen = new Set();
  const models = [];
  for (const row of docs) {
    if (!stillSold(row, today)) continue;
    if (BLOCKED.has(row.id)) continue;
    const entry = byLabel.get(row.name);
    const override = OVERRIDES[row.id] ?? {};
    const key = override.key ?? row.id.split("/").pop();
    if (seen.has(key)) {
      // 同一个界面名只留一个：opencode 的配置存的是 key，不能有两行同名
      console.warn(`跳过 ${row.id}：key ${key} 已被占（同价或更新的 id 在前）`);
      continue;
    }
    seen.add(key);

    const accepted = new Set(measured.get(key) ?? []);
    const thinking = entry?.is_reasoning ?? true;
    // 网关对 gpt-4.1/4o 这类非推理模型也回 200（参数被吞掉），所以按目录标记挡一层
    const levels = thinking ? documentedEfforts(row.id).filter((level) => accepted.has(level)) : [];

    const model = {
      name: override.name ?? row.name,
      id: row.id,
      limit: override.limit ?? limits.get(row.id.split("/").pop()) ?? DEFAULT_LIMIT,
      variants: override.variants ?? Object.fromEntries(levels.map((level) => [level, {}])),
      reasoning: thinking,
      tool_call: true,
      modalities: { input: ["text"], output: ["text"] },
    };
    const cost = priceOf(entry);
    if (cost) model.cost = cost;
    else console.warn(`没有价格：${row.id}（${row.name}），按 models.dev 计`);

    models.push({ key, model });
  }

  const rank = (id) => {
    const i = FAMILY_ORDER.indexOf(id.split("/")[0]);
    return i === -1 ? FAMILY_ORDER.length : i;
  };
  models.sort((a, b) => rank(a.model.id) - rank(b.model.id));
  return models;
}

const lit = (value) => JSON.stringify(value);

/** scripts/probe-effort.mjs 测出来的：哪些档位没被 400 打回 */
async function measuredEfforts() {
  try {
    const raw = JSON.parse(await readFile(new URL("./efforts.json", import.meta.url), "utf8"));
    const out = new Map();
    for (const [key, byEffort] of Object.entries(raw.results ?? {})) {
      out.set(
        key,
        Object.entries(byEffort)
          .filter(([, r]) => r?.status === 200)
          .map(([effort]) => effort),
      );
    }
    return out;
  } catch {
    return new Map();
  }
}

const variantLiteral = (variants) => {
  const levels = Object.keys(variants);
  return levels.length ? `{ ${levels.map((level) => `${level}: {}`).join(", ")} }` : "{}";
};

function render(models, today) {
  const body = models
    .map(({ key, model }) => {
      const lines = [
        `  ${lit(key)}: {`,
        `    name: ${lit(model.name)},`,
        `    id: ${lit(model.id)},`,
        `    limit: { context: ${model.limit.context}, input: ${model.limit.input}, output: ${model.limit.output} },`,
      ];
      if (model.cost) {
        lines.push(
          `    cost: { input: ${model.cost.input}, output: ${model.cost.output}, cache_read: ${model.cost.cache_read}, cache_write: ${model.cost.cache_write} },`,
        );
      }
      lines.push(
        `    variants: ${variantLiteral(model.variants)},`,
        `    reasoning: ${model.reasoning},`,
        `    tool_call: true,`,
        `    modalities: { input: ["text"], output: ["text"] },`,
        `  },`,
      );
      return lines.join("\n");
    })
    .join("\n");
  return `// 自动生成，别手改：node scripts/sync-models.mjs --write
// 目录 ${DOCS_URL} · 价格 ${PRICING_URL} · 窗口 ${MODELS_DEV_URL}
// 生成于 ${today.toISOString().slice(0, 10)}，${models.length} 个模型
export const MODELS = {
${body}
};
`;
}

async function current() {
  try {
    return (await import(`${OUT.href}?t=${Date.now()}`)).MODELS;
  } catch {
    return {};
  }
}

const today = new Date();
const [docs, catalog, limits, measured] = await Promise.all([readDocs(), readCatalog(), readLimits(), measuredEfforts()]);
const models = build({ docs, catalog, limits, measured, today });
const before = await current();

for (const { key, model } of models) {
  const old = before[key];
  if (!old) console.log(`+ ${key}  ${model.id}  ${model.cost ? `$${model.cost.input}/$${model.cost.output}` : "无价"}`);
  else if (old.id !== model.id) console.log(`~ ${key}  ${old.id} → ${model.id}`);
  else if (JSON.stringify(old.cost) !== JSON.stringify(model.cost)) console.log(`$ ${key}  价格变了：${JSON.stringify(old.cost)} → ${JSON.stringify(model.cost)}`);
}
for (const key of Object.keys(before)) {
  if (!models.some((m) => m.key === key)) console.log(`- ${key}  上游已下架`);
}

const text = render(models, today);
if (process.argv.includes("--write")) {
  const { writeFile } = await import("node:fs/promises");
  await writeFile(OUT, text);
  console.log(`\n已写入 ${OUT.pathname}（${models.length} 个模型）`);
} else {
  console.log(`\n${models.length} 个模型；加 --write 落盘`);
}
