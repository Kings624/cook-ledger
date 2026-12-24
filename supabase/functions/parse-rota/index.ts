// Supabase Edge Function: parse-rota（更表截圖 → 每天的班別）
//
// 小帳本把 Carrie 的更表截圖傳過來，這裡請 Claude 讀出 Carrie 每天的班，
// 回傳 JSON。App 會先讓 Carrie 預覽和修改，按確認才寫進日曆；這裡不存任何圖片。
//
// 設定（在 Supabase Dashboard 做一次）：
//   1. Edge Functions → Secrets：新增 ANTHROPIC_API_KEY
//   2. 函式名稱一定要是 parse-rota
//   3. 這個函式的 JWT 驗證要關掉（App 用的 sb_publishable_ 金鑰不是 JWT）
// 用瀏覽器打開函式網址，看到 {"ready":true} 就代表設定好了。

import Anthropic from "npm:@anthropic-ai/sdk@1.25.0";

const MODEL = "claude-opus-5-6";
const ALLOWED_ORIGIN = "https://kings624.github.io";
const MEDIA_TYPES = ["image/jpeg", "image/png", "image/webp"] as const;
const MAX_BASE64_CHARS = 6_500_000; // 約 4.8MB 的圖
const SHIFT_TYPES = ["early", "middle", "late", "full", "off"];

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": ALLOWED_ORIGIN,
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Vary": "Origin",
};

const SYSTEM_PROMPT = `你負責讀員工更表（rota）的截圖，找出指定員工每一天的班，讓她確認後填進日曆。填錯會害她記錯上班日，所以看不清楚時要標出來，不要猜。

讀表的方法：
- 先找到指定員工的那一行（或那一欄），再逐格對照日期標題。名字可能是全名、縮寫或大小寫不同。只回報這位員工，不要提到其他人的名字或班。
- 如果整張圖是個人的班表，沒有列出任何名字，就當作是這位員工的。
- 圖上找不到這位員工，或圖片不是更表：found 填 false，days 填空陣列，在 note 說明原因。
- 日期的年份或月份沒寫時，用使用者提供的月份推算；一週可能跨月或跨年。有寫星期幾的話，用星期幾核對日期。英國日期是「日/月」。
- 只回報圖上真的有的日期。空白格代表沒有資料，不要回報；只有明確寫 OFF、Rest、RDO、Day off、Holiday、AL、休 之類才算 off。

type 的選法（圖上有寫班名時以班名為準，否則看上班時間）：
- early：早更，大約 11:00 前開始
- middle：中更，大約 11:00 到 14:59 開始
- late：晚更，15:00 或之後開始，包括通宵
- full：圖上寫全日／full day，或工時 10 小時以上
- off：休息、放假

start 和 end 用 24 小時制 HH:MM。圖上（包括圖例）沒有寫時間就填 null。
raw 填那一格原本的文字。
unsure：字看不清楚、日期對不準、或班別代號沒有說明時填 true。
note：一句繁體中文，提醒需要留意的地方；沒有就填空字串。`;

const nullableString = { anyOf: [{ type: "string" }, { type: "null" }] };
const ROTA_SCHEMA = {
  type: "object",
  properties: {
    found: { type: "boolean" },
    note: { type: "string" },
    days: {
      type: "array",
      items: {
        type: "object",
        properties: {
          date: { type: "string", description: "YYYY-MM-DD" },
          type: { type: "string", enum: SHIFT_TYPES },
          start: nullableString,
          end: nullableString,
          raw: { type: "string" },
          unsure: { type: "boolean" },
        },
        required: ["date", "type", "start", "end", "raw", "unsure"],
        additionalProperties: false,
      },
    },
  },
  required: ["found", "note", "days"],
  additionalProperties: false,
};

function reply(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, "Content-Type": "application/json; charset=utf-8" },
  });
}

function isRealDate(s: unknown): s is string {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function cleanTime(s: unknown): string | null {
  const m = typeof s === "string" ? /^(\d{1,2}):(\d{2})$/.exec(s.trim()) : null;
  if (!m) return null;
  const hour = Number(m[1]) === 24 ? 0 : Number(m[1]);
  if (hour > 23 || Number(m[2]) > 59) return null;
  return `${String(hour).padStart(2, "0")}:${m[2]}`;
}

// 模型的輸出一律再檢查一次，只留下格式正確的日子；同一天出現兩次就標成不確定
function cleanResult(parsed: Record<string, unknown>) {
  const byDate = new Map<string, Record<string, unknown>>();
  for (const day of Array.isArray(parsed.days) ? parsed.days : []) {
    if (!day || !isRealDate(day.date) || !SHIFT_TYPES.includes(day.type)) continue;
    const off = day.type === "off";
    byDate.set(day.date, {
      date: day.date,
      type: day.type,
      start: off ? null : cleanTime(day.start),
      end: off ? null : cleanTime(day.end),
      raw: String(day.raw ?? "").slice(0, 40),
      unsure: day.unsure === true || byDate.has(day.date),
    });
  }
  const days = [...byDate.values()].sort((a, b) => String(a.date).localeCompare(String(b.date)));
  return {
    found: parsed.found === true && days.length > 0,
    note: String(parsed.note ?? "").slice(0, 200),
    days,
  };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS_HEADERS });

  const apiKey = Deno.env.get("ANTHROPIC_API_KEY");
  if (req.method === "GET") return reply(200, { ready: Boolean(apiKey) });
  if (req.method !== "POST") return reply(405, { error: "Method not allowed" });
  if (req.headers.get("origin") !== ALLOWED_ORIGIN) return reply(403, { error: "只接受小帳本網站的請求" });
  if (!apiKey) return reply(503, { error: "Supabase 還沒設定 ANTHROPIC_API_KEY" });

  let input: Record<string, unknown>;
  try {
    input = await req.json();
  } catch {
    return reply(400, { error: "請求格式不正確" });
  }
  const { imageBase64, mediaType, month } = input;
  const name = String(input.name ?? "").trim().slice(0, 40);
  if (typeof imageBase64 !== "string" || !imageBase64 || !name) return reply(400, { error: "缺少圖片或名字" });
  if (imageBase64.length > MAX_BASE64_CHARS) return reply(413, { error: "圖片太大了" });
  const imageType = MEDIA_TYPES.find((t) => t === mediaType);
  if (!imageType) return reply(400, { error: "不支援這種圖片格式" });
  if (typeof month !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return reply(400, { error: "月份格式不正確" });

  const client = new Anthropic({ apiKey, timeout: 120_000, maxRetries: 1 });
  try {
    const response = await client.beta.messages.create({
      model: MODEL,
      max_tokens: 16000,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      system: SYSTEM_PROMPT,
      output_config: { effort: "medium", format: { type: "json_schema", schema: ROTA_SCHEMA } },
      messages: [{
        role: "user",
        content: [
          { type: "image", source: { type: "base64", media_type: imageType, data: imageBase64 } },
          { type: "text", text: `員工名字：${name}\n日曆正在看的月份：${month}\n請讀出這位員工每天的班。` },
        ],
      }],
    });
    console.log("parse-rota", response.stop_reason, JSON.stringify(response.usage));

    if (response.stop_reason !== "end_turn") return reply(502, { error: "AI 這次讀不出來，請再試一次" });
    const texts = response.content.flatMap((b) => (b.type === "text" ? [b.text] : []));
    return reply(200, cleanResult(JSON.parse(texts[texts.length - 1] ?? "{}")));
  } catch (e) {
    console.error("parse-rota failed", e);
    if (e instanceof Anthropic.AuthenticationError) return reply(502, { error: "Anthropic 金鑰無效，請檢查 ANTHROPIC_API_KEY" });
    if (e instanceof Anthropic.RateLimitError) return reply(502, { error: "AI 用量到上限了，請晚點再試" });
    if (e instanceof Anthropic.BadRequestError) {
      return reply(502, { error: /credit balance/i.test(e.message) ? "Anthropic 帳號的餘額用完了，請增值" : "AI 讀不了這張圖，請換一張再試" });
    }
    if (e instanceof Anthropic.APIConnectionError) return reply(504, { error: "AI 回應太久，請再試一次" });
    return reply(502, { error: "AI 這次讀不出來，請再試一次" });
  }
});
