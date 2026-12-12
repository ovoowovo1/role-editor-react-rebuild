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
| `options` | `GenerateBlackAreaFillRunOptions` / `StartBlackAreaFillPortfolioOptions` | 包含 `blackThreshold`（預設 `32`）、`targetCoverage`（`[0.5, 1.0]`，預設 `1.0`）、`positionRange`、策略 `strategy`（`edge-flush`、`block-tiling`、`outside-in`、`wavefront-lns`）、中斷與提早收斂控制（`signal`、`shouldStopAndApply`、`shouldSkipToOptimize`）及測試上限（`maxOptimizeRounds`、`maxOptimizeMs`）。 |

### 主要輸出

| 項目 | 型別 | 說明 |
| --- | --- | --- |
| `BlackAreaFillResult` | 物件 | 包含 `decorations: DecorationLayer[]`（**由上到下排序**，`decorations[0]` 為最上層）、`coveredRatio`、`targetPixels`、`coveredPixels`、`outsideSpillPixels`、`nonBlackLeakPixels`、`phase1LayerCount`、`phase1Saturated`、`trials`、`elapsedMs`、`preview: BlackAreaFillPreviewFrame | null`、`cancelled`、`warnings`。 |
| `BlackAreaFillProgress` | 物件 | 即時回報 `phase`（`cover` / `optimize-deterministic` / `optimize-search`）、`layerCount`、`bestLayerCount`、`coveredRatio`、可選的 `decorations` 與 `preview`。 |
| `BlackAreaFillPortfolioUpdate` | 物件 | 平行執行 4 種策略時，回報各策略快照 `snapshots` 與目前最佳策略 `championId`。 |

---

## 流程

```mermaid
flowchart TD
    A["startBlackAreaFillPortfolioSession() 啟動 4 策略 Worker"] --> B["blackAreaFill.worker.ts 接收 start 並呼叫 generateBlackAreaFillDecos()"]
    B --> C["validateDumpInsideTarget() 驗證多邊形閉合與包含關係"]
    C --> D["analyzeBlackFillMaterials() 光柵化圖集與建立素材池"]
    D --> E["buildFillGrid() 建立網格遮罩與距離場"]
    E --> F["Phase 1: cover（main 波前 -> edge 貼邊 -> exhaustive 補洞）"]
    F --> G["verifyStackLegalityFrom() 驗證初始堆疊合法性"]
    G --> H["Phase 2A: optimize-deterministic（1->0 刪減 / 擴鄰 / 2->1 合併）"]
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
  - **1 像素非黑膨脹**：任何鄰近 `PIXEL_NON_BLACK` 的黑像素或邊緣像素會被強制轉為 `PIXEL_NON_BLACK`，防止 WebGL 雙線性濾波產生彩色光暈。
  - **雙線性安全純黑圖（`bilinearSafeBlack`）**：當 $2 \times 2$ 取樣點皆為 `PIXEL_BLACK` 時標記為 `1`。

### 2. 網格與多層透明度累積

- **網格步長**（`buildFillGrid`）：
  $$\text{step} = \max\left(0.25,\ \frac{\max(\Delta X, \Delta Y)}{180}\right)$$
  （`UNIFIED_CONFIG.baseStep = 0.25`、`maxGridDim = 180`）。
- **透光率累積**（`evaluatePlacementWithMasks` / `applyWinnerToGrid`）：
  $$T_{\text{new}} = T_{\text{old}} \cdot \left(1 - \frac{\text{blackAlpha}}{255}\right)$$
  當 $T_{\text{new}} \le \frac{255 - 245}{255}$（`SOLID_TRANSMITTANCE_THRESHOLD`）或該點為 `PIXEL_BLACK` 時，視為實心純黑覆蓋。
- **子網格安全透光率（`subSafeTrans`）**：每個網格儲存 5 個子取樣點（中心與 4 角偏移 `step * 0.35`），當 5 點皆降至 `SAFE_SUB_TRANS_THRESHOLD`（`10`）以下時，該格解鎖加入 `maskSafe`。
- **候選解比較**（`compareBlackAreaFillCandidates`）：優先比較是否達標 `targetCoverage`；若皆達標（或於容差帶 `0.002` 內，全覆蓋要求時容差為 `0`），則比較 `bestLayerCount` 較小者，其次比較 `coveredRatio` 較高者。

### 3. 時間與空間複雜度

- **空間複雜度**：令網格尺寸為 $G = W \times H$（單邊上限約 $180 + 4$ 格），核心遮罩與距離場（`maskTarget`、`maskUnion`、`maskSafe`、`blackTransmittance`、`distToOutside`、`subSafeTrans`）佔用 $O(G)$ 空間（其中 `subSafeTrans` 為 $5G$ bytes）。每個素材佔用 $O(W_m H_m)$ 像素分類表與 $O(V_m \log V_m)$ 凸包計算。
- **時間複雜度**：
  - 距離場建立：2-pass Chamfer 掃描為 $O(G)$。
  - 單次候選評估（`evaluatePlacementWithMasks`）：先以 $O(|H_{\text{opaque}}| + |H_{\text{nonBlack}}|)$ 做凸包預篩，再對世界包圍盒內網格執行 $O(A_{\text{AABB}})$ 反向映射掃描，最後以 `isConvexHullStrictlyInsidePolygon` 做連續邊界驗證。
  - 整體搜尋：Phase 1 最多疊加 `INTERNAL_MAX_LAYERS = 2000` 層；Phase 2A 與 2B 隨層數 $N$ 與嘗試次數執行，並透過 `yieldToUi()` 與 `HEARTBEAT_INTERVAL_MS = 300` ms 維持執行緒回應性。

---

## 對應檔案

- [blackAreaFillToDeco.ts](file:///d:/code/role-editor-react-rebuild/src/lib/conversion/blackAreaFillToDeco.ts)：核心求解器，包含網格建置 [buildFillGrid](file:///d:/code/role-editor-react-rebuild/src/lib/conversion/blackAreaFillToDeco.ts#L259-L434)、合法性評估 [evaluatePlacementWithMasks](file:///d:/code/role-editor-react-rebuild/src/lib/conversion/blackAreaFillToDeco.ts#L497-L685)、圖層套用 [applyWinnerToGrid](file:///d:/code/role-editor-react-rebuild/src/lib/conversion/blackAreaFillToDeco.ts#L835-L967)、候選比較 [compareBlackAreaFillCandidates](file:///d:/code/role-editor-react-rebuild/src/lib/conversion/blackAreaFillToDeco.ts#L436-L463) 與主流程 [generateBlackAreaFillDecos](file:///d:/code/role-editor-react-rebuild/src/lib/conversion/blackAreaFillToDeco.ts#L2911-L3830)。
- [blackAreaFillMaterials.ts](file:///d:/code/role-editor-react-rebuild/src/lib/conversion/blackAreaFillMaterials.ts)：裝飾光柵化 [rasterizeOptionToRgba](file:///d:/code/role-editor-react-rebuild/src/lib/conversion/blackAreaFillMaterials.ts#L141-L218)、單一素材特徵與凸包萃取 [buildBlackFillMaterial](file:///d:/code/role-editor-react-rebuild/src/lib/conversion/blackAreaFillMaterials.ts#L279-L510)、多樣性素材池篩選 [analyzeBlackFillMaterials](file:///d:/code/role-editor-react-rebuild/src/lib/conversion/blackAreaFillMaterials.ts#L516-L587) 及圖集解碼 [loadDecorationsAtlasRgba](file:///d:/code/role-editor-react-rebuild/src/lib/conversion/blackAreaFillMaterials.ts#L590-L628)。
- [blackAreaFillWorkerClient.ts](file:///d:/code/role-editor-react-rebuild/src/lib/conversion/blackAreaFillWorkerClient.ts)：單一工作階段封裝（含無 `Worker` 環境的主執行緒降級） [startBlackAreaFillSession](file:///d:/code/role-editor-react-rebuild/src/lib/conversion/blackAreaFillWorkerClient.ts#L91-L258) 與四策略平行組合管理 [startBlackAreaFillPortfolioSession](file:///d:/code/role-editor-react-rebuild/src/lib/conversion/blackAreaFillWorkerClient.ts#L284-L440)。
- [blackAreaFill.worker.ts](file:///d:/code/role-editor-react-rebuild/src/workers/blackAreaFill.worker.ts)：Web Worker 訊息調度（`start`、`skipToOptimize`、`stopAndApply`、`cancel`）與預覽緩衝區零拷貝轉移（[訊息監聽器](file:///d:/code/role-editor-react-rebuild/src/workers/blackAreaFill.worker.ts#L57-L141)）。

---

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
