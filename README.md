# TW Role Editor React Rebuild

這是 Twilight Wars 角色編輯器的 React 重建版。專案使用 Vite、React、TypeScript 與 Pixi.js，提供角色裝飾圖層編輯、即時預覽、匯入匯出、圖層排序、分組、轉換，以及圖片轉 `.twrole` 的輔助流程。

## 線上 Demo

https://role-editor-react-rebuild.ovoowovo.workers.dev/

## 核心功能

- 使用 Pixi.js 即時渲染角色、Head、Deco 與 decoration layers。
- 支援裝飾圖層新增、刪除、排序、群組、選取與 transform 編輯。
- 支援圖片像素轉 decoration layers，並可插入目前角色資料後匯出 legacy `.twrole`。
- 支援 JSON 匯入匯出，方便保存 editor role document 與 round-trip 測試。
- 支援 legacy `.twrole` 匯入匯出，格式為 `[0, 1]` envelope 加 gzip JSON。
- 支援 brush fill、圖層選取、群組 transform 與舞台互動。
- 透過 Worker API 管理 color block presets。
- 透過 GAF manifest 載入 runtime preview 需要的 asset metadata。
- 使用 Vitest 覆蓋 editor utilities、serialization、layer ordering、group logic、conversion helper 與 worker helper。
- 圖片自動拼貼：以 Rust/WASM 搭配 Web Worker 將圖片自動轉成 decoration layers（`crates/auto-create-wasm`）。
- Pin 輪廓可轉為裝飾圖層。填黑支援精確搜尋及減層，皇家騎士團與第三勢力另支援填白。搜尋會用素材的白邊填補輪廓，並逐層檢查半透明邊緣有沒有溢出。
- 參考圖層、武器動畫圖集預覽與全域 undo/redo 歷史。
- 即時多人協作：以 Yjs 同步 role 文件，由 Cloudflare Durable Object（`CollabRoomDurableObject`）作為協作房間。
- 內建繁體中文與英文介面（`src/i18n`）及鍵盤快捷鍵說明。

## 系統流程

### 預覽渲染流程

編輯器會將 React state 傳入 `CharacterStage`，由 stage runtime controller 建立 Pixi application、同步角色與選取狀態，最後更新 canvas preview。使用者在畫布上的拖曳、選取與 brush fill 操作會回寫到目前角色資料。

<div align="center">
  <img src="./docs/images/預覽渲染流程圖.svg" alt="預覽渲染流程" width="100%" />
</div>

### 圖片轉 TWRole 自動生成流程

上傳圖片後，系統會讀取圖片像素，根據顏色匹配最接近的 Deco asset，生成 decoration layers，插入目前角色資料後即可匯出成 legacy `.twrole` 檔案。

<div align="center">
  <img src="./docs/images/image-to-twrole-auto-generation-flow.svg" alt="圖片轉 TWRole 自動生成流程" width="100%" />
</div>

### 架構圖

瀏覽器主執行緒與 Web Worker 的分工：

<div align="center">
  <img src="./docs/images/browser-worker-architecture.svg" alt="瀏覽器與 Worker 架構" width="100%" />
</div>

Role 匯入的 Web Worker 流程：

<div align="center">
  <img src="./docs/images/web-worker-role-import-flow.svg" alt="Web Worker 匯入流程" width="100%" />
</div>

## 演算法說明

[九篇演算法專文](docs/algorithms/README.md)涵蓋空間索引、自動拼貼、Pin 輪廓、圖片與筆刷轉換、GAF、協作、歷史與圖層，以及[填黑](docs/algorithms/black-area-fill.md)和[填白](docs/algorithms/white-area-fill.md)。[測試紀錄](benchmarks/precision-fill.md)列出覆蓋率的計算方式及各配置的實測值。

## 技術棧

- Vite
- React
- TypeScript
- Pixi.js
- Vitest
- Playwright
- Cloudflare Workers / Wrangler / Durable Objects
- Yjs（協作同步）
- Rust + WebAssembly（自動拼貼與填充驗證）
- WebGPU + WGSL（填白候選評分，裝置不可用時可回退 CPU）
- Drizzle ORM + Neon Postgres（經 Hyperdrive）

## 開始使用

請先安裝 Node.js 22.x 和 Bun 1.5.0，確認兩者都在 PATH 中，再安裝依賴。

```bash
bun install --frozen-lockfile
```

啟動本機開發伺服器：

```bash
bun run dev
```

預設網址：

```text
http://localhost:5173
```

建立 production build 並預覽：

```bash
bun run build
bun run preview
```

## 可用指令

```bash
bun run dev                     # 產生 GAF manifest 並啟動 Vite
bun run build                   # 產生 GAF manifest、執行 TypeScript 檢查並建立 production build
bun run preview                 # 預覽 production build
bun run test                    # 以 watch mode 執行 Vitest
bun run test:run                # 執行一次 Vitest
bun run test:coverage           # 執行 Vitest 並產生 coverage
bun run check:bundle            # 檢查 bundle 邊界
bun run build:wasm              # 建立 auto-create 與 black-fill 的 Rust WASM（需 Rust 與 wasm32 target）
bun run check                   # 執行單元測試、前端 build、Worker 與 renderer 檢查
bun run test:e2e                # 執行 Playwright e2e 測試
bun run test:e2e:headed         # 以 headed mode 執行 Playwright e2e 測試
bun run generate:gaf            # 產生 GAF metadata 與 runtime manifests
bun run renderer:dev            # 啟動 renderer 開發伺服器
bun run renderer:build          # 建立 renderer server
bun run renderer:start          # 建立 frontend 與 renderer 後啟動 renderer server
bun run typecheck:worker        # 檢查 Cloudflare Worker TypeScript
bun run worker:dev              # 使用 Wrangler 啟動本機 Worker
bun run worker:deploy           # 部署 Worker
bun run worker:deploy:frontend  # 使用 frontend Wrangler 設定部署 app shell
bun run db:generate             # 產生 Drizzle migration
bun run db:push                 # 推送 Drizzle schema
bun run db:seed:color-blocks    # 寫入 color block preset seed data
bun run db:migrate:color-blocks # 遷移 color block presets
bun run bench:collab            # 協作效能 benchmark
bun run bench:collab:latency    # 協作延遲 benchmark
bun run bench:auto-create       # 自動拼貼 benchmark
bun run bench:editor-history    # editor history benchmark
```

## 專案結構

```text
src/
  components/   React UI，包括 editor shell、stage、layer list、modal 與 panels
  constants/    editor、stage、conversion、legacy、color block 等 domain constants
  hooks/        editor state、history、shortcuts、presets 與 group transform hooks
  lib/          editor、conversion、serialization、runtime、stage、API 與工具函式
  mock/         editor 開發用 mock role、asset、color block 與 manifest 資料
  generated/    自動產生的 GAF manifest JSON
  styles/       全域樣式
  test/         測試 fixtures
  types/        TypeScript role types
  i18n/         繁體中文與英文介面字串
  workers/      Web Worker（自動拼貼、填黑與填白、role 匯入）

worker/
  src/          Cloudflare Worker API、HTTP helper、database schema、協作房間（collabRoom）與 live motion relay

crates/         Rust/WASM 自動拼貼（auto-create-wasm）
renderer/       伺服器端 renderer
e2e/            Playwright e2e 測試
benchmarks/     編輯器渲染 benchmark
scripts/        GAF manifest 產生、benchmark 與資料庫工具腳本
drizzle/        Drizzle migration
docs/           架構圖與演算法說明
```

## 環境變數

複製 `.env.example` 為 `.env` 後調整：

| 變數                           | 說明                                                                     |
| ------------------------------ | ------------------------------------------------------------------------ |
| `VITE_COLOR_BLOCK_API_BASE`    | 前端呼叫 color block API 的 base path（預設 `/api`）                     |
| `COLOR_BLOCK_API_PROXY_TARGET` | Vite dev server 代理到本機 Worker 的位址（預設 `http://127.0.0.1:8787`） |
| `DATABASE_URL`                 | Neon Postgres 連線字串，供 migrate / seed 腳本使用，請勿提交到版本庫     |

Worker 的詳細設定請見 [worker/README.md](./worker/README.md)。

## GAF Assets

專案預期 GAF 相關檔案放在：

```text
public/assets/gaf/
```

需要的檔案：

```text
decorations.gaf
twactor.gaf
decorations.png
twactor.png
```

如果更新 GAF 檔案，請重新產生 manifest：

```bash
bun run generate:gaf
```

產生結果會分成啟動時使用的輕量 metadata，以及 Pixi 預覽延後載入的 runtime：

```text
src/generated/gafManifest.json
src/generated/gafRuntimeManifest.json
src/generated/gafWeaponRuntimeManifest.json
```

Pixi 預覽的 runtime 以共享矩陣表和緊湊格式儲存 animation frames，只在實際顯示時解碼該幀；圖片轉換 worker 使用獨立的 decoration manifest，格式不變。 武器 runtime 是獨立的 JSON，只有選到需要武器圖集的動畫時才會與圖集一併載入。

`bun run dev` 與 `bun run build` 會透過 Bun 的 predev／prebuild 腳本自動產生 manifest。

## 匯入與匯出

- JSON 匯出會保存目前 editor role document，適合開發、除錯與 round-trip import。
- `.twrole` 下載會輸出 legacy `[0, 1]` 格式，內容為 gzip 壓縮後的 JSON。
- legacy import/export 有對應測試，避免 role data、layer ordering 與轉換流程回歸。

## Worker 與部署

前端 app shell 可透過 Cloudflare Workers 與 frontend Wrangler config 部署：

```bash
bun run worker:deploy:frontend
```

Worker 也負責 color block preset 相關資料流程：

```bash
bun run db:generate
bun run db:push
bun run db:seed:color-blocks
bun run db:migrate:color-blocks
```

## 測試

執行單元測試：

```bash
bun run test:run
```

執行 production build 檢查：

```bash
bun run build
```

產生 coverage 報告：

```bash
bun run test:coverage
```

執行 e2e 測試（涵蓋匯入匯出、圖層、transform、自動拼貼、協作、武器圖集等流程）：

```bash
bun run test:e2e
```

日常開發可用 Nx 比較 Git 改動，包含未追蹤的新檔。

```bash
bun run test:e2e:affected                   # 預設比較 origin/main
bun run test:e2e:affected --explain         # 只列出組別及原因
bun run test:e2e:affected --base=HEAD       # 只檢查本機未提交的改動
```

PR 以目標分支 SHA 揀選組別。推送至 main 或無法解析比較基準時跑完整套件。
純文件改動會略過 E2E。共用設定、測試 helper 或未分類的程式碼會觸發全部四組，依序執行且不快取結果。

分組由 `nx.json` 的 `namedInputs` 維護。將測試路徑列入所屬組的排除清單，其他組就會忽略該檔。
未分類的 `e2e/**/*.e2e.ts` 由工具組執行，改動這些檔案會保守地選取全部組別。

效能 benchmark 請參考「可用指令」中的 `bench:*` 指令。
