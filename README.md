# 擺擺看 BaiBaiKan

分享商品連結 AI 把賣場照片做成等比例 3D 模型 即時用 AR 放進家裡

| 讀商品 | AI 建模 | AR 尺寸標線 | 比一比 |
| :-: | :-: | :-: | :-: |
| <img src="docs/1-read.jpg" alt="商品頁讀完後的畫面，上面是去背的邊桌照片和做成 3D 模型的按鈕"> | <img src="docs/2-model.jpg" alt="邊桌的 3D 模型，旁邊標著高 80.3 公分、寬 77.4 公分"> | <img src="docs/3-ar.jpg" alt="iPhone 的 AR 檢視器裡的邊桌模型，三條標線標出高 80.3、寬 77.4、深 44.6 公分"> | <img src="docs/4-compare.jpg" alt="三張邊桌用同一個比例排在一起，下面是各自的佔地"> |

前兩張和第四張是線上版的截圖，第三張是 iPhone 實機的 AR 檢視器畫面

線上版 https://baibaikan.chewychloeeeee.workers.dev

## 它做的事

在賣場 App 按分享、選捷徑，商品就加進清單，直接貼連結也可以。擺擺看讀完商品頁，整理出尺寸、可調範圍、功能、材質和買家實拍，每一項都附賣場原文，賣場沒寫尺寸就去查原廠資料並附上來源。

接著 AI 拿賣場的真實照片建模，做好再和照片逐項比對、列出差異，結構做壞的不顯示。

在 iPhone 上按一下，模型以 AR 落在地板上，大小鎖定在真實尺寸，旁邊標出寬、深、高。

想比較幾件商品時，比一比用同一個比例排出正面和佔地。

目前以 PChome 24h 測得最完整，momo 與蝦皮還在補

## 用到的技術

- Cloudflare Workers 跑後端，Workflows 把讀取到建模的步驟串起來，R2 存照片與模型，Images 去背
- Workers AI 看圖、整理規格
- TRELLIS.2 把照片做成 3D 模型
- Claude API 框出商品、查原廠尺寸、比對模型與照片
- model-viewer 4.0.0 顯示模型並轉出 AR 檔，iPhone 以 AR Quick Look 開啟
- iOS 捷徑接收分享的連結

## 自己架一份

```sh
npm install
npx wrangler r2 bucket create baibaikan
npx wrangler r2 object put baibaikan/static/model-viewer.min.js --file vendor/model-viewer.min.js --remote
npx wrangler r2 object put baibaikan/static/hero.webp --file vendor/hero.webp --remote
npx wrangler secret put APP_KEY            # 自訂的通行碼
npx wrangler secret put HF_TOKEN           # Hugging Face，建模用
npx wrangler secret put ANTHROPIC_API_KEY  # Claude API
npx wrangler deploy
```
