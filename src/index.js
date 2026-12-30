// 入口：頁面、工作的建立與查詢、照片上傳、檔案讀取
import html from "../public/index.html";
import css from "../public/app.css";
import clientJs from "../public/app.js.txt";
import captureJs from "../public/capture.js.txt";
import { Pipeline } from "./workflow.js";
import { json, newId, loadJob, saveJob, patchJob, UA } from "./util.js";
import { engineOf, balance } from "./engine.js";
import { handleLine } from "./line.js";
import { compare, checkReady } from "./check.js";
import { lookupDims, assistReady } from "./assist.js";
import { makeCut } from "./cut.js";

export { Pipeline };

const text = (body, type) => new Response(body, { headers: { "content-type": `${type}; charset=utf-8`, "cache-control": "no-cache" } });
const authed = (req, env) => !!env.APP_KEY && req.headers.get("x-key") === env.APP_KEY;
const start = (env, id, phase) => { const run = Date.now(); return env.PIPELINE.create({ id: `${id}-${phase}-${run}`, params: { id, phase, run } }); };

// 比較籃存在伺服器這一份，給 LINE bot 和背景捷徑用；網頁打開時會併進手機上的那一份
const basket = {
  async list(env) { const o = await env.BUCKET.get("basket.json"); return o ? (await o.json()).ids || [] : []; },
  async set(env, ids) { await env.BUCKET.put("basket.json", JSON.stringify({ ids: ids.slice(-12) })); return ids.slice(-12); },
  async add(env, id) { const ids = (await this.list(env)).filter((x) => x !== id); ids.push(id); return this.set(env, ids); },
};
async function createJob(env, url) {
  const id = newId();
  await saveJob(env, { id, created: Date.now(), status: "reading", url: String(url).slice(0, 2000) });
  await start(env, id, "read");
  return id;
}
const lineTools = (env) => ({
  create: (url) => createJob(env, url),
  add: (id) => basket.add(env, id),
  list: () => basket.list(env),
  clear: () => basket.set(env, []),
  owner: async () => { const o = await env.BUCKET.get("line-owner.txt"); return o ? (await o.text()).trim() : ""; },
  bind: (who) => env.BUCKET.put("line-owner.txt", who),
});

async function serveFile(env, key, cache) {
  const obj = await env.BUCKET.get(key);
  if (!obj) return new Response("not found", { status: 404 });
  const h = new Headers({ "cache-control": cache, etag: obj.httpEtag });
  if (obj.httpMetadata?.contentType) h.set("content-type", obj.httpMetadata.contentType);
  return new Response(obj.body, { headers: h });
}

export default {
  async fetch(req, env) {
    const u = new URL(req.url);
    const path = u.pathname;
    const m = req.method;

    // 頁面
    if (m === "GET" && (path === "/" || path.startsWith("/j/") || path.startsWith("/c/"))) return text(html, "text/html");
    if (m === "GET" && path === "/app.css") return text(css, "text/css");
    if (m === "GET" && path === "/app.js") return text(clientJs, "text/javascript");
    if (m === "GET" && path === "/capture.js") return text(captureJs, "text/plain");
    if (m === "GET" && path === "/vendor/model-viewer.min.js") return serveFile(env, "static/model-viewer.min.js", "public, max-age=31536000, immutable");

    // 主視覺這類固定的圖
    if (m === "GET" && /^\/s\/[\w\-]+\.(webp|jpg|png)$/.test(path)) return serveFile(env, `static/${path.slice(3)}`, "public, max-age=604800");

    // 模型與上傳的照片
    if (m === "GET" && path.startsWith("/f/")) {
      const key = decodeURIComponent(path.slice(3));
      if (!/^(models|in|crop)\/[\w\-./]+$/.test(key) || key.includes("..")) return new Response("not found", { status: 404 });
      return serveFile(env, key, "public, max-age=86400");
    }

    // 商品圖轉送：只轉送這筆工作裡列出的圖，給頁面顯示與裁切用
    if (m === "GET" && path === "/api/img") {
      const job = await loadJob(env, u.searchParams.get("job") || "");
      const im = job?.product?.images?.find((i) => i.id === u.searchParams.get("i"));
      if (!im) return new Response("not found", { status: 404 });
      if (im.key) return serveFile(env, im.key, "public, max-age=86400");
      const r = await fetch(u.searchParams.get("full") ? im.url : im.small || im.url, { headers: { "user-agent": UA } });
      if (!r.ok) return new Response("upstream", { status: 502 });
      return new Response(r.body, { headers: { "content-type": r.headers.get("content-type") || "image/jpeg", "cache-control": "public, max-age=86400" } });
    }

    // 去背後的商品圖：只做這筆工作裡列出的圖，做過的存起來
    if (m === "GET" && path === "/api/cut") {
      const id = u.searchParams.get("job") || "", iid = u.searchParams.get("i") || "";
      if (!/^[a-z0-9]{12}$/.test(id) || !/^[a-z0-9]{1,6}$/i.test(iid)) return new Response("not found", { status: 404 });
      try {
        const buf = await makeCut(env, id, iid);
        if (!buf) return new Response("not found", { status: 404 });
        return new Response(buf, { headers: { "content-type": "image/png", "cache-control": "public, max-age=604800" } });
      } catch (e) {
        return new Response(`去背失敗：${String(e?.message || e).slice(0, 200)}`, { status: 502, headers: { "content-type": "text/plain; charset=utf-8" } });
      }
    }

    // LINE 傳來的訊息
    if (path === "/api/line" && m === "POST") return handleLine(req, env, u.origin, lineTools(env));

    // 不離開賣場就加進比較籃（給捷徑用）：回一句話當通知
    if (path === "/api/add" && m === "GET") {
      if (!env.APP_KEY || u.searchParams.get("k") !== env.APP_KEY) return new Response("通行碼不對", { status: 401 });
      const target = u.searchParams.get("u") || "";
      if (!/^https?:\/\//.test(target)) return new Response("沒有收到網址", { status: 400 });
      const ids = await basket.add(env, await createJob(env, target));
      return new Response(ids.length >= 2 ? `已加進比較籃，現在 ${ids.length} 件` : "已加進比較籃，再加一件就能比", { headers: { "content-type": "text/plain; charset=utf-8" } });
    }
    if (path === "/api/basket") {
      if (!authed(req, env)) return json({ error: "需要通行碼" }, 401);
      if (m === "GET") return json({ ids: await basket.list(env) });
      if (m === "POST") { const b = await req.json().catch(() => ({})); return json({ ids: await basket.set(env, (b.ids || []).filter((x) => /^[a-z0-9]{12}$/.test(x))) }); }
    }

    // PChome 找同類：用品名去它公開的搜尋介面找
    if (path === "/api/similar" && m === "GET") {
      if (!authed(req, env)) return json({ error: "需要通行碼" }, 401);
      const job = await loadJob(env, u.searchParams.get("job") || "");
      if (!job?.product) return json({ items: [] });
      const q = (job.facts?.short_name || job.product.title || "").slice(0, 30);
      const self = (job.url.match(/prod\/([A-Z0-9]{6}-[A-Z0-9]{9})/i) || [])[1] || "";
      const r = await fetch(`https://ecshweb.pchome.com.tw/search/v4.3/all/results?q=${encodeURIComponent(q)}&page=1&pageCount=20`, { headers: { "user-agent": UA } });
      if (!r.ok) return json({ items: [], q });
      const d = await r.json().catch(() => ({}));
      const items = (d.Prods || []).filter((p) => p.Id && p.Id.toUpperCase() !== self.toUpperCase() && p.PicS).slice(0, 12)
        .map((p) => ({ id: p.Id, name: p.Name, pic: `/api/pimg?p=${encodeURIComponent(p.PicS)}`, url: `https://24h.pchome.com.tw/prod/${p.Id}` }));
      return json({ items, q });
    }
    if (path === "/api/pimg" && m === "GET") {
      const pth = u.searchParams.get("p") || "";
      if (!/^\/items\/[A-Z0-9]+\/[\w.]+\.(jpe?g|png|webp)$/i.test(pth)) return new Response("not found", { status: 404 });
      const r = await fetch(`https://img.pchome.com.tw/cs${pth}?width=320`, { headers: { "user-agent": UA } });
      if (!r.ok) return new Response("upstream", { status: 502 });
      return new Response(r.body, { headers: { "content-type": r.headers.get("content-type") || "image/jpeg", "cache-control": "public, max-age=604800" } });
    }

    if (path === "/api/status" && m === "GET") {
      if (!authed(req, env)) return json({ ok: false }, 401);
      const engine = engineOf(env);
      let bal = null;
      if (engine === "tripo") { try { bal = (await balance(env)).usd; } catch { bal = null; } }
      return json({ ok: true, engine, balance: bal, check: checkReady(env) });
    }

    // 建立工作：{ url } 或 { page }（從 Safari 頁面帶來的內容）
    if (path === "/api/jobs" && m === "POST") {
      if (!authed(req, env)) return json({ error: "需要通行碼" }, 401);
      const body = await req.json().catch(() => ({}));
      // 捷徑送來的頁面內容是一段文字，先還原
      if (typeof body.page === "string") { try { body.page = JSON.parse(body.page); } catch { body.page = null; } }
      const id = newId();
      const job = { id, created: Date.now(), status: "reading", url: String(body.url || body.page?.url || "").slice(0, 2000) };
      if (body.page && typeof body.page === "object") job.capture = body.page;
      if (!job.url && !job.capture) return json({ error: "沒有收到網址" }, 400);
      await saveJob(env, job);
      await start(env, id, "read");
      return json({ id, open: `${u.origin}/j/${id}` });
    }

    const jm = path.match(/^\/api\/jobs\/([a-z0-9]{12})(\/[a-z]+)?$/);
    if (jm) {
      const id = jm[1], sub = jm[2] || "";
      if (m === "GET" && !sub) {
        const job = await loadJob(env, id);
        if (!job) return json({ error: "找不到" }, 404);
        // 能不能建模、能不能比對，以現在的設定為準，不看當時存的
        job.engine = engineOf(env); job.checkable = checkReady(env);
        return json(job);
      }
      if (!authed(req, env)) return json({ error: "需要通行碼" }, 401);

      // 改尺寸
      if (m === "PATCH" && !sub) {
        const b = await req.json().catch(() => ({}));
        const num = (v) => (Number.isFinite(+v) && +v > 0 && +v < 1000 ? Math.round(+v * 10) / 10 : null);
        const job = await patchJob(env, id, (j) => { j.userDims = { w: num(b.w), d: num(b.d), h: num(b.h), source: b.source === "measured" ? "measured" : "typed" }; });
        return json(job);
      }
      // 自己補照片（網站讀不到時）
      if (m === "POST" && sub === "/photos") {
        const form = await req.formData();
        const files = form.getAll("photo").filter((f) => typeof f !== "string").slice(0, 10);
        if (!files.length) return json({ error: "沒有收到照片" }, 400);
        const keys = [];
        for (let i = 0; i < files.length; i++) {
          const f = files[i];
          if (f.size > 8_000_000 || !/^image\/(jpeg|png|webp)$/.test(f.type)) continue;
          const key = `in/${id}/${i + 1}.${f.type.split("/")[1].replace("jpeg", "jpg")}`;
          await env.BUCKET.put(key, await f.arrayBuffer(), { httpMetadata: { contentType: f.type } });
          keys.push(key);
        }
        if (!keys.length) return json({ error: "照片格式或大小不合" }, 400);
        await patchJob(env, id, (j) => { j.uploads = keys; j.givenTitle = String(form.get("title") || "").slice(0, 120); j.status = "reading"; j.reason = null; });
        await start(env, id, "read");
        return json({ ok: true });
      }
      // 指定用哪張照片做模型；有附裁切後的圖就用裁切的
      if (m === "POST" && sub === "/model") {
        const image = u.searchParams.get("image") || "";
        const job = await loadJob(env, id);
        if (!job?.product?.images?.some((i) => i.id === image)) return json({ error: "沒有這張照片" }, 400);
        const hero = { image };
        // 重做上一次沒做成的：沿用當時框好的裁切
        if (u.searchParams.get("again") && job.hero?.image === image && job.hero.key) hero.key = job.hero.key;
        const type = (req.headers.get("content-type") || "").split(";")[0];
        if (/^image\/(jpeg|png)$/.test(type)) {
          const buf = await req.arrayBuffer();
          if (buf.byteLength > 6_000_000) return json({ error: "裁切後的圖太大" }, 400);
          hero.key = `crop/${id}-${Date.now()}.${type === "image/png" ? "png" : "jpg"}`;
          await env.BUCKET.put(hero.key, buf, { httpMetadata: { contentType: type } });
        }
        await patchJob(env, id, (j) => { j.hero = hero; j.engine = engineOf(env); j.status = j.engine ? "modeling" : "need_engine"; j.reason = null; j.model = null; j.check = null; });
        if (engineOf(env)) await start(env, id, "model");
        return json({ ok: true });
      }
      // 賣場沒寫尺寸時上網查原廠規格
      if (m === "POST" && sub === "/lookup") {
        if (!assistReady(env)) return json({ error: "還沒有接上查詢用的服務" }, 503);
        const job = await loadJob(env, id);
        if (!job?.facts) return json({ error: "這一筆還沒整理好" }, 400);
        let web;
        try { web = await lookupDims(env, job); }
        catch (e) { web = { found: false, why: e instanceof Error ? e.message.slice(0, 200) : "查詢失敗", failed: true }; }
        web.at = Date.now();
        const out = await patchJob(env, id, (j) => { if (j.facts) j.facts.web = web; });
        return json(out);
      }
      // 模型做好後，頁面把每個模型的三個角度截下來送來，交給 Claude 跟真實照片比對
      if (m === "POST" && sub === "/check") {
        if (!checkReady(env)) return json({ error: "還沒有接上比對用的服務" }, 503);
        const job = await loadJob(env, id);
        const cands = job?.model?.candidates;
        if (!cands?.length) return json({ error: "這一筆還沒有模型" }, 400);
        if (job.check && !job.check.error) return json(job);
        const b = await req.json().catch(() => ({}));
        const shots = [];
        for (const s of Array.isArray(b.shots) ? b.shots.slice(0, 8) : []) {
          const mm = /^data:(image\/(?:jpeg|png));base64,([A-Za-z0-9+/=]+)$/.exec(String(s?.data || ""));
          if (!mm || mm[2].length > 600_000 || !Number.isInteger(s.c) || !cands[s.c]) continue;
          shots.push({ c: s.c, n: Number(s.n) || 0, type: mm[1], data: mm[2] });
        }
        if (cands.some((_, i) => !shots.some((s) => s.c === i))) return json({ error: "模型的畫面沒有收齊" }, 400);
        let check;
        try { check = await compare(env, job, shots); }
        catch (e) { check = { error: e instanceof Error ? e.message.slice(0, 200) : "比對失敗", status: e?.status || null, at: Date.now() }; }
        const out = await patchJob(env, id, (j) => {
          j.check = check;
          if (!check.error && j.model?.candidates?.[check.best]) { j.model.glb = j.model.candidates[check.best].glb; j.model.bytes = j.model.candidates[check.best].bytes; }
        });
        return json(out);
      }
    }
    return new Response("not found", { status: 404 });
  },
};
