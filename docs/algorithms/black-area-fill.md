# 黑色區域自動填充演算法（Black Area Fill）

## 目的

將使用者在舞台上繪製的封閉「目標純黑多邊形（`target`）」與其內部的「非黑雜質傾倒區（`dump`）」，透過多層裝飾（`DecorationLayer`）的疊加與遮罩，自動合成純黑填滿結果。核心限制如下：

1. **零外溢（Zero Outside Spill）**：所有裝飾的不透明外框（`opaqueHull`）必須嚴格落在 `target` 多邊形內，且保留 WebGL 雙線性取樣邊距。
2. **零色偏滲漏（Zero Color Bleed）**：裝飾的非黑像素（`PIXEL_NON_BLACK`）只能落在 `dump` 區內，或落在已被**更上層**純黑像素完全覆蓋的安全遮罩（`maskSafe`）內。
3. **極小化圖層數**：先在 Phase 1 盡可能達到目標覆蓋率（`targetCoverage`），再於 Phase 2A / 2B 持續壓縮圖層數量，直到使用者按下套用或取消。

---

## 輸入 / 輸出

### 主要輸入

| 項目 | 型別 | 說明 |
| --- | --- | --- |
| `draft` | `BlackAreaFillDraft` | 包含 `target` 與 `dump` 兩個封閉多邊形，以及當前編輯區 `activeZone`。 |
| `decoOptions` | `readonly PartOption[]` | 可用的裝飾零件清單。 |
| `atlas` | `DecodedAtlasRgba` | 已解碼的裝飾圖集（`width`、`height`、`rgba: Uint8Array`）。 |
| `options` | `GenerateBlackAreaFillRunOptions` / `StartBlackAreaFillPortfolioOptions` | 包含 `blackThreshold`（預設 `32`）、`targetCoverage`（`[0.5, 1.0]`，預設 `0.99`）、`preferredLayerCount`（預設 `40`，軟性目標）、`positionRange`、策略 `strategy`（`edge-flush`、`block-tiling`、`outside-in`、`wavefront-lns`）、中斷與提早收斂控制（`signal`、`shouldStopAndApply`、`shouldSkipToOptimize`）及測試上限（`maxOptimizeRounds`、`maxOptimizeMs`）。 |

### 主要輸出

| 項目 | 型別 | 說明 |
| --- | --- | --- |
| `BlackAreaFillResult` | 物件 | 包含 `decorations: DecorationLayer[]`（**由上到下排序**，`decorations[0]` 為最上層）、`coveredRatio`、`visibleGaps`、`targetPixels`、`coveredPixels`、`outsideSpillPixels`、`nonBlackLeakPixels`、`phase1LayerCount`、`phase1Saturated`、`trials`、`elapsedMs`、`preview: BlackAreaFillPreviewFrame | null`、`cancelled`、`warnings`。 |
| `BlackAreaFillProgress` | 物件 | 即時回報 `phase`（`cover` / `optimize-deterministic` / `optimize-search`）、`layerCount`、`bestLayerCount`、`coveredRatio`、`visibleGaps`、可選的 `decorations` 與 `preview`。 |
| `BlackAreaFillPortfolioUpdate` | 物件 | 平行執行 4 種策略時，回報各策略快照 `snapshots` 與目前最佳策略 `championId`。 |

---

## 流程

```mermaid
flowchart TD
    A["startBlackAreaFillPortfolioSession() 啟動 4 策略 Worker"] --> B["blackAreaFill.worker.ts 接收 start 並呼叫 generateBlackAreaFillDecos()"]
    B --> C["validateDumpInsideTarget() 驗證多邊形閉合與包含關係"]
    C --> D["analyzeBlackFillMaterials() 光柵化圖集與建立素材池"]
    D --> E["buildFillGrid() 建立網格遮罩與距離場"]
    E --> F["Phase 1: cover（黑邊與波前搜尋 → 貼邊 → 補洞）"]
    F --> G["verifyStackLegalityFrom() 驗證初始堆疊合法性"]
    G --> H["Phase 2A: optimize-deterministic（刪減 / 擴鄰 / 局部 2–4 張改為 1–2 張）"]
    H --> I{"是否中止或達上限?"}
    I -- 否 --> J["Phase 2B: optimize-search（LNS 局部破壞重建 / 週期性隨機重啟）"]
    J --> I
    I -- 是 --> K["toDecorationLayers() 輸出結果並透過 Worker postMessage 回傳"]
```

---

## 關鍵公式 / 複雜度

### 1. 圖集光柵化與像素分類

- **Alpha-Over 合成**（`rasterizeOptionToRgba`）：
  $$\alpha_{\text{out}} = \alpha_{\text{src}} + \alpha_{\text{dst}} (1 - \alpha_{\text{src}})$$
- **純黑判定**（`buildBlackFillMaterial`）：
  - 不透明門檻：`a >= OPAQUE_ALPHA_THRESHOLD`（`4`）。
  - 純黑判定：`a >= SOLID_BLACK_ALPHA_THRESHOLD`（`245`）且 $\max(R,G,B) \le \text{blackThreshold}$ 且色度 $\max(R,G,B) - \min(R,G,B) \le 12$（`MAX_BLACK_CHROMA`）。
  - **非黑區安全距離**：`nonBlackHull` 在像素邊界向外延伸 0.65 個素材像素以保留雙線性取樣空間，不再重複膨脹一整圈。
  - **雙線性安全純黑圖（`bilinearSafeBlack`）**：當 $2 \times 2$ 取樣點皆為 `PIXEL_BLACK` 且 alpha 為 255 時標記為 `1`。

### 2. 網格與多層透明度累積

- **網格步長**（`buildFillGrid`）：
  $$\text{step} = \max\left(0.25,\ \frac{\max(\Delta X, \Delta Y)}{180}\right)$$
  （`UNIFIED_CONFIG.baseStep = 0.25`、`maxGridDim = 180`）。
- **透光率累積**（`evaluatePlacementWithMasks` / `applyWinnerToGrid`）：
  $$T_{\text{new}} = T_{\text{old}} \cdot \left(1 - \frac{\text{blackAlpha}}{255}\right)$$
  當 $T_{\text{new}} \le \frac{255 - 245}{255}$（`SOLID_TRANSMITTANCE_THRESHOLD`）時，視為實心純黑覆蓋。
- **子網格安全透光率（`subSafeTrans`）**：每個網格儲存 5 個子取樣點（中心與 4 角偏移 `step * 0.35`），當 5 點皆降至 `SAFE_SUB_TRANS_THRESHOLD`（`10`）以下時，該格解鎖加入 `maskSafe`。
- **候選解比較**（`compareBlackAreaFillCandidates`）：優先比較是否達標 `targetCoverage`；若皆達標（或於容差帶 `0.002` 內，全覆蓋要求時容差為 `0`），非精確模式先比較可見缺口數，再比較 `bestLayerCount` 較小者，其次比較 `coveredRatio` 較高者。

### 3. 黑邊擴展及視覺減量

- 用連續的全黑取樣區相對於非黑核心的面積挑選素材。從安全區中央及分散取樣點試算最大縮放，以素材外框的長邊對準輪廓切線。候選先以 64 個黑點估分，入圍後才進行完整驗證與下一步試算。實心新增一格的分數始終高於所有半透明收益之和。
- 用四連通區找出缺口，依方向、跨度及深度選擇補洞位置。面積小於 0.25 平方舞台單位的碎點，以及只貼外緣、深度不超過 0.75 舞台單位或一格的細邊，不列入可見缺口，但仍計入未覆蓋面積。
- 每增加 8 張檢查一次冗餘或擴展。超過參考張數後，若沒有可見缺口、剩餘面積不超過周長乘 0.25 舞台單位且不超過目標的 6%，新增收益過低便轉入減量。介面仍回報實際覆蓋率，未達標時顯示提示。100% 模式不採用此折衷，但仍受幾何限制。
- 依編輯器輸出精度驗證變換。初始堆疊驗證失敗時不套用；每次減量須重新檢查下層遮蔽，且不得製造新的可見缺口。

### 4. 時間與空間複雜度

- **空間複雜度**：令網格尺寸為 $G = W \times H$（單邊上限約 $180 + 4$ 格），核心遮罩與距離場（`maskTarget`、`maskUnion`、`maskSafe`、`blackTransmittance`、`distToOutside`、`subSafeTrans`）佔用 $O(G)$ 空間（其中 `subSafeTrans` 為 $5G$ bytes）。每個素材佔用 $O(W_m H_m)$ 像素分類表與 $O(V_m \log V_m)$ 凸包計算。
- **時間複雜度**：
  - 距離場建立：2-pass Chamfer 掃描為 $O(G)$。
  - 單次候選評估（`evaluatePlacementWithMasks`）：先以 $O(|H_{\text{opaque}}| + |H_{\text{nonBlack}}|)$ 做凸包預篩，再對世界包圍盒內網格執行 $O(A_{\text{AABB}})$ 反向映射掃描，最後以 `isConvexHullStrictlyInsidePolygon` 做連續邊界驗證。
  - 整體搜尋：Phase 1 最多疊加 `INTERNAL_MAX_LAYERS = 2000` 層；Phase 2A 與 2B 隨層數 $N$ 與嘗試次數執行，並透過 `yieldToUi()` 與 `HEARTBEAT_INTERVAL_MS = 300` ms 維持執行緒回應性。

---

## 對應檔案

- [主流程](../../src/lib/conversion/blackAreaFillToDeco.ts)、[素材分析](../../src/lib/conversion/blackAreaFillMaterials.ts)、[四策略工作階段](../../src/lib/conversion/blackAreaFillWorkerClient.ts)
- [黑邊搜尋](../../src/lib/conversion/black-area-fill/rimSearch.ts)、[缺口分析](../../src/lib/conversion/black-area-fill/visibleGaps.ts)、[堆疊驗證](../../src/lib/conversion/black-area-fill/evaluationAndRaster.ts)
- [鋪黑階段](../../src/lib/conversion/black-area-fill/coverPhase.ts)、[減量階段](../../src/lib/conversion/black-area-fill/optimizePhase.ts)、[獨立合成測試](../../src/lib/conversion/blackAreaFillToDeco.test.ts)

## 陣列與常見陷阱

### 關鍵陣列與緩衝區

- `classes`（`Uint8Array`, `width * height`）：像素分類碼：`0` 透明、`1` 實心純黑（`PIXEL_BLACK`）、`2` 非黑（`PIXEL_NON_BLACK`）、`3` 純黑半透明邊緣（`PIXEL_BLACK_FRINGE`）。
- `bilinearSafeBlack`（`Uint8Array`, `width * height`）：$2 \times 2$ 雙線性取樣皆為 `PIXEL_BLACK` 的安全查詢表。
- `maskTarget` / `maskUnion` / `maskUnionDilated` / `maskDump` / `maskDumpSafe` / `maskSafe` / `maskUncovered`（`Uint8Array`, `grid.width * grid.height`）：各種空間狀態遮罩。
- `subSafeTrans`（`Uint8Array`, `grid.width * grid.height * 5`）：每格 5 點子取樣透光率（`0..255`），用來精細判定非黑安全區解鎖。
- `blackTransmittance`（`Float32Array`, `grid.width * grid.height`）：各網格累積純黑透光率（初始 `dump` 內為 `0`，其餘為 `1`）。
- `distToOutside`（`Float32Array`, `grid.width * grid.height`）：網格點到 `maskUnion` 外部的 Chamfer 歐氏近似距離。

### 常見陷阱

1. **`Transferable` 緩衝區所有權轉移（Detached ArrayBuffer）**：
   - `blackAreaFillWorkerClient.ts` 在送出 `start` 前會刻意複製 `new Uint8Array(atlas.rgba)` 再轉移 `rgbaCopy.buffer`，避免主執行緒快取的圖集資料被 detach。
   - 同理，`blackAreaFill.worker.ts` 回傳 `progress.preview` 與 `result.preview` 時，會複製 `cellsCopy = new Uint8Array(...cells)` 再轉移 `cellsCopy.buffer`，不可直接轉移原始陣列。
2. **圖層堆疊順序與 `maskSafe` 相依性**：
   - `decorations[0]` 是**最上層**，且 `placed` 陣列也是由上層往下層依序放置。
   - 後續放置的下層裝飾若利用了上層純黑建立的 `maskSafe` 來遮蓋非黑部分，在 Phase 2 刪除或移動上層圖層時，**必須**透過 `verifyStackLegalityFrom` 從受影響的起始索引重新驗證整條堆疊合法性，否則會導致下層非黑雜質外露。
3. **素材池快取的 `WeakMap` 鍵值**：
   - `materialPoolCache` 以 `atlas.rgba`（`Uint8Array` 物件參考）作為 `WeakMap` 的鍵；若傳入內容相同但不同實例的 `Uint8Array`，快取不會命中。
4. **雙線性取樣與邊緣滲色**：
   - 在極小縮放（`min(|scaleX|, |scaleY|) < step`）下，僅檢查頂點容易漏掉細長邊緣，因此 `evaluatePlacementWithMasks` 會額外對 `opaqueHull` 與 `nonBlackHull` 的邊中點做採樣檢查。
