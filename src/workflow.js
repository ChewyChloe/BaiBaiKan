// 流程：讀商品 → 看照片 → 整理規格與功能 → 挑照片 → 生成模型 → 存檔
import { WorkflowEntrypoint } from "cloudflare:workers";
import { loadJob, patchJob } from "./util.js";
import { detect, readPchome, readGeneric, fromCapture } from "./sources.js";
import { lookAtImage, readFacts, pickHero, pickSecond } from "./analyze.js";
import { engineOf, submit, poll } from "./engine.js";
import { generate } from "./engine-hf.js";
import { UA } from "./util.js";
import { lookupDims, assistReady } from "./assist.js";
import { makeCut } from "./cut.js";

const once = { retries: { limit: 0, delay: "1 second" }, timeout: "5 minutes" };
const twice = { retries: { limit: 2, delay: "3 seconds", backoff: "constant" }, timeout: "3 minutes" };

export class Pipeline extends WorkflowEntrypoint {
  async run(event, step) {
    const { id, phase } = event.payload;
    const env = this.env;
    const set = (fn) => patchJob(env, id, fn);
    try {
      if (phase !== "model") {
        // 1 讀商品
        const read = await step.do("read", twice, async () => {
          const job = await loadJob(env, id);
          let product;
          if (job.capture) product = fromCapture(job.capture);
          else if (job.uploads?.length) {
            product = {
              title: job.givenTitle || "", price: null, text: `商品名稱：${job.givenTitle || "（未提供）"}`, reviews: [], reviewTotal: 0, reviewAvg: null,
              images: job.uploads.map((key, i) => ({ id: `u${i + 1}`, key, url: `/f/${key}`, small: `/f/${key}`, src: "upload" })),
            };
          } else {
            const d = detect(job.url);
            if (d.platform === "invalid") product = { blocked: true, reason: "這不是一個有效的網址" };
            else if (d.platform === "pchome") product = await readPchome(d.id);
            else product = await readGeneric(d.url);
            await set((j) => { j.platform = d.platform; });
          }
          if (product.blocked) {
            await set((j) => { j.status = "need_photos"; j.reason = product.reason; });
            return { stop: true };
          }
          await set((j) => { j.product = product; j.status = "looking"; delete j.capture; });
          return { stop: false };
        });
        if (read.stop) return;

        // 2 看照片
        await step.do("look", twice, async () => {
          const job = await loadJob(env, id);
          const byKind = (s) => job.product.images.filter((i) => i.src === s);
          const chosen = [...byKind("upload").slice(0, 10), ...byKind("official").slice(0, 6), ...byKind("detail").slice(0, 4), ...byKind("buyer").slice(0, 4)];
          const results = await Promise.all(chosen.map((im) => lookAtImage(env, im, job.product.title).catch(() => null)));
          const looks = {};
          chosen.forEach((im, i) => { if (results[i]) looks[im.id] = results[i]; });
          await set((j) => { j.looks = looks; j.status = "measuring"; });
        });

        // 3 整理規格與功能
        await step.do("measure", twice, async () => {
          const job = await loadJob(env, id);
          const facts = await readFacts(env, job.product, job.looks || {});
          const pick = pickHero(job.product, job.looks || {});
          await set((j) => {
            j.facts = facts;
            j.pick = pick;
            j.engine = engineOf(env);
            if (!pick.hero) { j.status = "need_photos"; j.reason = "這些圖片裡找不到一張拍到整件商品的照片"; }
            else if (!pick.clean) j.status = "choose";
            else j.status = j.engine ? "ready" : "need_engine"; // 建模會用掉額度，所以等人按了才做
            j.after = j.status;
          });
        });

        // 3.5 賣場沒寫尺寸就上網查原廠規格；查不到不影響其他部分
        const cur = await loadJob(env, id);
        const d = cur.facts?.dims || {};
        const hasH = d.height_cm || (cur.facts?.adjustable || []).some((a) => /高|腳|升降/.test(a.part) && a.max != null);
        if (assistReady(env) && cur.facts && cur.status !== "need_photos" && (!d.width_cm || !hasH)) {
          await step.do("lookup", { retries: { limit: 0, delay: "1 second" }, timeout: "4 minutes" }, async () => {
            await set((j) => { j.status = "sizing"; });
            let web;
            try { web = await lookupDims(env, cur); }
            catch (e) { web = { found: false, why: String(e?.message || e).slice(0, 200), failed: true }; }
            web.at = Date.now();
            await set((j) => { j.facts.web = web; j.status = j.after; });
          });
        }
        return;
      }

      // 4 生成模型
      if (!engineOf(env)) { await set((j) => { j.status = "need_engine"; }); return; }
      if (engineOf(env) === "trellis") return await this.trellis(event, step, set);
      const sub = await step.do("submit", once, async () => {
        const job = await loadJob(env, id);
        const im = job.hero.key ? { key: job.hero.key } : job.product.images.find((i) => i.id === job.hero.image);
        try {
          const s = await submit(env, im);
          await set((j) => { j.status = "modeling"; j.reason = null; j.model = { engine: "tripo", taskId: s.taskId, progress: 0 }; });
          return s;
        } catch (e) {
          // 錯誤跨出步驟後會失去代碼，所以在這裡就分類
          return { fail: { code: e?.code || "engine", message: String(e?.message || e).slice(0, 300) } };
        }
      });
      if (sub.fail) {
        await set((j) => {
          if (sub.fail.code === "no_balance" || sub.fail.code === "bad_key") { j.status = "need_engine"; j.reason = sub.fail.message; }
          else { j.status = "error"; j.reason = sub.fail.message; }
        });
        return;
      }

      const done = await step.do("wait", { retries: { limit: 3, delay: "5 seconds" }, timeout: "10 minutes" }, async () => {
        for (let i = 0; i < 100; i++) {
          const st = await poll(env, sub.taskId);
          if (st.status === "success") return st;
          if (["failed", "cancelled", "banned", "expired"].includes(st.status)) throw new Error(st.error || "模型生成失敗");
          if (st.progress != null) await set((j) => { j.model.progress = st.progress; });
          await scheduler.wait(4000);
        }
        throw new Error("模型生成超過時間");
      });

      // 5 存檔
      await step.do("store", twice, async () => {
        const r = await fetch(done.glbUrl);
        if (!r.ok) throw new Error("下載模型失敗");
        const buf = await r.arrayBuffer();
        await env.BUCKET.put(`models/${id}.glb`, buf, { httpMetadata: { contentType: "model/gltf-binary" } });
        await set((j) => { j.status = "done"; j.model.glb = `/f/models/${id}.glb`; j.model.bytes = buf.byteLength; j.model.cost = done.cost; j.model.progress = 100; });
      });
    } catch (e) {
      await set((j) => { j.status = "error"; j.reason = String(e?.message || e).slice(0, 300); }).catch(() => {});
    }
  }

  // TRELLIS.2：同一件商品換一張照片結果可以差很多，所以有第二張合適的照片就各做一個，之後再比對挑
  async trellis(event, step, set) {
    const env = this.env, { id, run } = event.payload;
    const job = await loadJob(env, id);
    const first = { image: job.hero.image, key: job.hero.key || null, cropped: !!job.hero.key };
    const second = pickSecond(job.product, job.looks || {}, job.hero.image);
    const list = second ? [first, { image: second, key: null, cropped: false }] : [first];
    const made = [];
    let fail = null;
    for (let i = 0; i < list.length; i++) {
      const c = list[i];
      const r = await step.do(`generate-${i}`, { retries: { limit: 0, delay: "1 second" }, timeout: "8 minutes" }, async () => {
        await set((j) => { j.status = "modeling"; j.reason = null; j.model = { engine: "trellis", note: list.length > 1 ? `第 ${i + 1} 個，共 ${list.length} 個` : "", i, total: list.length, at: Date.now() }; });
        try {
          // 交給模型的是去背後的那張（Claude 框範圍、Cloudflare 去背）；去背失敗才退回原本的照片
          let buf, type = "image/png", input = "cut";
          try { buf = await makeCut(env, id, c.image); } catch { buf = null; }
          if (!buf) {
            input = "photo"; type = "image/jpeg";
            const im = job.product.images.find((x) => x.id === c.image);
            const key = c.key || im?.key;
            if (key) {
              const o = await env.BUCKET.get(key);
              if (!o) throw new Error("找不到照片");
              buf = await o.arrayBuffer(); type = o.httpMetadata?.contentType || type;
            } else {
              const p = await fetch(im.url, { headers: { "user-agent": UA } });
              if (!p.ok) throw new Error("下載照片失敗");
              type = (p.headers.get("content-type") || type).split(";")[0];
              buf = await p.arrayBuffer();
            }
          }
          const glb = await generate(env.HF_TOKEN, buf, type);
          const path = `models/${id}-${run || 0}-${i}.glb`;
          await env.BUCKET.put(path, glb, { httpMetadata: { contentType: "model/gltf-binary" } });
          return { ok: { image: c.image, cropped: c.cropped, input, glb: `/f/${path}`, bytes: glb.byteLength } };
        } catch (e) {
          return { fail: { code: e?.code || "engine", message: String(e?.message || e).slice(0, 300) } };
        }
      });
      if (r.ok) made.push(r.ok); else { fail = r.fail; if (fail.code === "no_quota") break; }
    }
    await step.do("finish", twice, async () => {
      await set((j) => {
        if (!made.length) {
          j.status = fail?.code === "no_quota" ? "need_engine" : "error";
          j.reason = fail?.message || "模型沒有做成"; j.model = null;
        } else {
          j.status = "done"; j.check = null; j.checkable = !!env.ANTHROPIC_API_KEY;
          j.model = { engine: "trellis", candidates: made, glb: made[0].glb, bytes: made[0].bytes, skipped: list.length - made.length };
        }
      });
    });
  }
}
