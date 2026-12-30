// LINE bot：把商品連結丟給它就加進比較籃，傳「比」拿比一比的連結
// 需要兩把密鑰：LINE_CHANNEL_SECRET（驗證訊息真的來自 LINE）、LINE_CHANNEL_TOKEN（用來回覆）
// 只服務綁定的那一個人：第一次要先把通行碼傳給它
import { toBase64 } from "./util.js";

async function signatureOk(env, body, given) {
  if (!given) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.LINE_CHANNEL_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = toBase64(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
  if (mac.length !== given.length) return false;
  let diff = 0;
  for (let i = 0; i < mac.length; i++) diff |= mac.charCodeAt(i) ^ given.charCodeAt(i);
  return diff === 0;
}

const reply = (env, replyToken, text) =>
  fetch("https://api.line.me/v2/bot/message/reply", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${env.LINE_CHANNEL_TOKEN}` },
    body: JSON.stringify({ replyToken, messages: [{ type: "text", text: text.slice(0, 4800) }] }),
  });

// 把一則文字訊息變成要回的話。抽出來是為了能單獨測試
export async function answer(text, origin, tools) {
  const t = String(text || "").trim();
  const urls = [...new Set(t.match(/https?:\/\/[^\s，、]+/g) || [])].slice(0, 8);
  if (urls.length) {
    const lines = [];
    let ids = [];
    for (const url of urls) {
      const id = await tools.create(url);
      ids = await tools.add(id);
      lines.push(`${origin}/j/${id}`);
    }
    const head = urls.length === 1 ? "收到，正在讀這一件" : `收到 ${urls.length} 件，正在讀`;
    const tail = ids.length >= 2 ? `比較籃現在有 ${ids.length} 件，傳「比」就給妳比一比的連結` : "再丟一件就能比";
    return `${head}\n${lines.join("\n")}\n\n${tail}`;
  }
  if (/^(比|比一比|比較)$/.test(t)) {
    const ids = await tools.list();
    return ids.length >= 2 ? `${origin}/c/${ids.join(",")}` : `比較籃裡只有 ${ids.length} 件，至少要兩件`;
  }
  if (/^(清空|清掉|重來)$/.test(t)) { await tools.clear(); return "比較籃清空了"; }
  return "把商品連結丟給我就會加進比較籃\n傳「比」拿比一比的連結\n傳「清空」重新開始";
}

export async function handleLine(req, env, origin, tools) {
  if (!env.LINE_CHANNEL_SECRET || !env.LINE_CHANNEL_TOKEN) return new Response("LINE 尚未設定", { status: 503 });
  const body = await req.text();
  if (!(await signatureOk(env, body, req.headers.get("x-line-signature")))) return new Response("bad signature", { status: 401 });
  const events = JSON.parse(body).events || [];
  for (const ev of events) {
    if (ev.type !== "message" || ev.message?.type !== "text" || !ev.replyToken) continue;
    const who = ev.source?.userId || "";
    const owner = await tools.owner();
    if (!owner) {
      if (env.APP_KEY && ev.message.text.trim() === env.APP_KEY) { await tools.bind(who); await reply(env, ev.replyToken, "綁定完成，之後把商品連結丟給我就好"); }
      else await reply(env, ev.replyToken, "第一次使用，請先把擺擺看的通行碼傳給我");
      continue;
    }
    if (who !== owner) { await reply(env, ev.replyToken, "這個 bot 只服務它的主人"); continue; }
    await reply(env, ev.replyToken, await answer(ev.message.text, origin, tools));
  }
  return new Response("ok");
}
