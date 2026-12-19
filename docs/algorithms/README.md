# 核心演算法說明文件

本目錄整理了 `tw-role-editor-react-rebuild` 中較複雜的演算法、資料結構與系統流程（繁體中文），方便理解實作細節、時間複雜度與常見陷阱。

---

## 建議閱讀順序

1. **影像轉換與幾何演算法**（依序由底層索引到高階拼貼）：
   - [spatial-index.md](./spatial-index.md) — **空間索引與積分圖**：`TileSpatialIndex` 均勻網格、`BinaryMaskIndex` 二值遮罩積分圖、`TargetMomentIndex` 加權顏色矩統計。
   - [auto-create-collage.md](./auto-create-collage.md) — **自動拼貼演算法（Auto-Create Collage）**：貪婪拼貼、候選搜尋、Containment 檢查、Variant Cache 與 TS/Rust WASM 對照。
   - [black-area-fill.md](./black-area-fill.md) — **黑色區域自動填補（Black Area Fill）**：涵蓋 V3 無損減層、V4 遮蓋圖搜尋、V5.1–V5.5 預乘 Alpha / 雙 Worker / 沿邊補洞精修，以及 Rust WASM 熱點加速架構。
   - [pin-outline.md](./pin-outline.md) — **Pin Outline 轉換**：公式解析、多邊形正規化、Douglas-Peucker 簡化、封閉包含與縫隙修補。
   - [image-brush-to-deco.md](./image-brush-to-deco.md) — **圖片與筆刷轉裝飾圖層**：歐氏距離配色、`BrushFillMask` 空間索引與網格取樣。

2. **動畫執行期、即時協作與編輯器核心**：
   - [gaf-runtime.md](./gaf-runtime.md) — **GAF Runtime 演算法**：Build-time 共享矩陣表與編碼壓縮、`GafMovieClip` 幀解碼與 `ActorClip` 角色分層組裝。
   - [collaboration.md](./collaboration.md) — **即時協作演算法**：Yjs CRDT 文件同步、Awareness / Live Motion 廣播與 Cloudflare Durable Object 房間管理。
   - [editor-history-and-layers.md](./editor-history-and-layers.md) — **編輯器歷史差分與圖層演算法**：`RoleDocument` 差分 patch、群組樹扁平化與環偵測、圖層排序、群組 Transform 與匯入合併。

---

## 文件一覽

| 文件 | 主題 | 主要原始碼模組 |
|---|---|---|
| [spatial-index.md](./spatial-index.md) | 均勻網格與積分圖索引 | `src/lib/conversion/auto-create-twrole/numericCore.ts` |
| [auto-create-collage.md](./auto-create-collage.md) | 圖片自動拼貼（TS / WASM） | `src/lib/conversion/auto-create-twrole/`、`crates/auto-create-wasm/src/` |
| [black-area-fill.md](./black-area-fill.md) | 黑色區域填補轉裝飾（V5.5 TS / Rust WASM） | `src/lib/conversion/black-fill-v2/`、`crates/black-fill-wasm/src/`、`src/workers/blackAreaFill.worker.ts` |
| [pin-outline.md](./pin-outline.md) | Pin 輪廓幾何與公式轉換 | `src/lib/conversion/pinOutline*.ts` |
| [image-brush-to-deco.md](./image-brush-to-deco.md) | 圖片轉裝飾與筆刷填滿 | `src/lib/conversion/imageToDeco.ts`、`brushFillToDeco.ts` |
| [gaf-runtime.md](./gaf-runtime.md) | GAF Manifest 與動畫播放器 | `scripts/generateGafManifest.mjs`、`src/lib/runtime/` |
| [collaboration.md](./collaboration.md) | Yjs CRDT 與 Durable Object 協作 | `src/lib/collab/`、`worker/src/collabRoom.ts`、`liveMotionRelay.ts` |
| [editor-history-and-layers.md](./editor-history-and-layers.md) | History Patch、群組樹與排序 | `src/lib/editor/` |
