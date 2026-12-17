#!/usr/bin/env node
/**
 * 测每个模型实际吃哪些 reasoning_effort，结果写 scripts/efforts.json。
 *
 *   node scripts/probe-effort.mjs                全部模型
 *   node scripts/probe-effort.mjs gemini-3.8-flash 只测一个
 *
 * 凭据来源（按顺序）：$LIVEKIT_API_KEY + $LIVEKIT_API_SECRET，
 * 或 magpie 的 plugin-auth.json（用 --auth 指定路径，默认 ~/.config/magpie/plugin-auth.json）。
 *
 * 只发 max_completion_tokens=64 的 "hi"，一次几十个 token。
 * 200 = 接受；400 = 这个档位不认。返回 200 也可能是网关把非法值悄悄换成 low
 * （docs 明说 GPT-6.2 会这么做），所以结果只能证明"能发"，不能证明"真的调了深度"。
 */

import { readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { _internal } from "../index.mjs";
import { MODELS } from "../models.mjs";

const BASE_URL = _internal.BASE_URL;

const argv = process.argv.slice(2);
const authFlag = argv.indexOf("--auth");
const only = argv.filter((a, i) => !a.startsWith("--") && !(authFlag !== -1 && i === authFlag + 1));

const EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"];
const CONCURRENCY = 4;
const OUT = new URL("./efforts.json", import.meta.url);

async function creds() {
  const key = process.env.LIVEKIT_API_KEY;
  const secret = process.env.LIVEKIT_API_SECRET;
  if (key && secret) return { key, secret };

  const path = authFlag === -1 ? join(homedir(), ".config/magpie/plugin-auth.json") : argv[authFlag + 1];
  const store = JSON.parse(await readFile(path, "utf8"));
  const account = store.livekit;
  if (account?.type !== "api" || !account.metadata?.secret) {
    throw new Error(`${path} 里没有 livekit 凭据，先 magpie plugin login livekit`);
  }
  return { key: account.key, secret: account.metadata.secret };
}

const PROMPT = "A train leaves at 14:37 and rides for 3h 48m. What time does it arrive? Answer with HH:MM only.";

async function probe(token, id, effort, { budget = 64, prompt = "hi" } = {}) {
  const res = await fetch(`${BASE_URL}/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({
      model: id,
      messages: [{ role: "user", content: prompt }],
      max_completion_tokens: budget,
      reasoning_effort: effort,
    }),
  });
  let error = null;
  let reasoning = null;
  if (res.status !== 200) {
    const text = await res.text().catch(() => "");
    error = text.slice(0, 200).replace(/\s+/g, " ");
  } else {
    const payload = await res.json().catch(() => null);
    reasoning = payload?.usage?.completion_tokens_details?.reasoning_tokens ?? null;
  }
  return {
    status: res.status,
    error,
    reasoning,
    served: res.headers.get("x-livekit-inference-llm-model-fallback"),
  };
}

const { key, secret } = await creds();
const token = await _internal.signToken(key, secret);

const entries = Object.entries(MODELS).filter(([k, m]) => !only.length || only.includes(k) || only.includes(m.id));
const DEPTH = argv.includes("--depth");

let previous = {};
try {
  previous = JSON.parse(await readFile(OUT, "utf8")).results ?? {};
} catch {
  /* 第一次跑 */
}

const results = DEPTH ? {} : { ...previous };
const jobs = [];
for (const [key, model] of entries) {
  if (DEPTH) jobs.push({ key, id: model.id, effort: "minimal" }, { key, id: model.id, effort: "high" });
  else for (const effort of EFFORTS) jobs.push({ key, id: model.id, effort });
}

let done = 0;
async function worker() {
  for (;;) {
    const job = jobs.shift();
    if (!job) return;
    const opts = DEPTH ? { budget: 1024, prompt: PROMPT } : {};
    const out = await probe(token, job.id, job.effort, opts).catch((err) => ({
      status: 0,
      error: String(err?.message ?? err).slice(0, 200),
      served: null,
    }));
    results[job.key] = { ...(results[job.key] ?? {}), [job.effort]: out };
    done++;
    const mark = out.status === 200 ? "ok" : String(out.status);
    console.log(`${String(done).padStart(3)}/${jobs.length + done}  ${job.key} ${job.effort} → ${mark}${out.error ? ` ${out.error}` : ""}`);
  }
}

await Promise.all(Array.from({ length: CONCURRENCY }, worker));

if (DEPTH) {
  console.log("\n模型 → reasoning tokens（high 比 minimal 多，说明档位真起作用）");
  for (const [key, byEffort] of Object.entries(results)) {
    const lo = byEffort.minimal;
    const hi = byEffort.high;
    if (!lo || !hi) continue;
    const diff = lo.reasoning != null && hi.reasoning != null ? hi.reasoning - lo.reasoning : null;
    const verdict = lo.status !== 200 || hi.status !== 200 ? "发不了" : diff == null ? "不计 thinking token" : diff > 0 ? `起效 +${diff}` : "没差别";
    console.log(
      `${key.padEnd(30)} min=${lo.reasoning ?? "-"} high=${hi.reasoning ?? "-"}  ${verdict}`,
    );
  }
  process.exit(0);
}

const sorted = Object.fromEntries(Object.keys(MODELS).filter((k) => results[k]).map((k) => [k, results[k]]));
await writeFile(
  OUT,
  `${JSON.stringify({ generated_at: new Date().toISOString().slice(0, 10), efforts: EFFORTS, results: sorted }, null, 2)}\n`,
);

console.log("\n模型 → 接受的档位");
for (const [key, byEffort] of Object.entries(sorted)) {
  const ok = EFFORTS.filter((e) => byEffort[e]?.status === 200);
  console.log(`${key.padEnd(30)} ${ok.join(" ") || "（没有）"}`);
}
console.log(`\n已写入 ${OUT.pathname}`);
