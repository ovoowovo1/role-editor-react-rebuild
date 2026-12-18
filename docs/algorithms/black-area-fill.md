# 黑色區域自動填充演算法（Black Area Fill）

## 編輯器目前的搜尋流程

[填黑面板](../../src/components/extra/BlackAreaFillPanel.tsx)透過 [Web Worker](../../src/workers/blackAreaFill.worker.ts) 呼叫 [solveBlackFill](../../src/lib/conversion/black-fill-v2/solver.ts)。同一個求解器按設定及搜尋進度啟用不同功能。目錄名稱 `black-fill-v2` 沿用早期命名。

| 面板設定 | 實際執行條件 |
| --- | --- |
| 預設未勾選「以參考張數為上限」 | 參考張數是軟目標。保留 V3 排列與無損減層。目標低於 100% 且參考張數至少 8 張時，V4 遮蓋圖搜尋會在不同輪次交替使用幾何評分和既有排序模型。有可用布局後會自動進行輪廓搜尋、V5 局部幾何精修與無損減層。 |
| 勾選「以參考張數為上限」 | 目標低於 100% 時傳入 `maxLayerCount`。各階段都會遵守上限，未用滿張數也可精修。 |
| 目標 100% | 進入精確模式，面板不傳入張數上限，略過上述遮蓋圖和固定張數精修分支。 |

預設為 40 張參考值、99% 覆蓋率和黑色閾值 32。先發布合法預覽。一般模式每輪完成布局搜尋後會顯示「搜尋輪廓與重建邊緣」、「V5 局部幾何精修」和「逐點驗證無損減層」。沒有新布局時會略過重複減層。提前停止會套用當時最後一組合法結果。

- 輪廓搜尋按實際張數調整解析度。精細網格格數乘以「目前張數加 2」超過 5,000,000 時，輪廓搜尋改用粗網格。實際布局至少 8 張且未達標時，另做邊緣重建與重新分配。未勾選上限、覆蓋率低於 75% 的奇數輪會先做一輪粗網格輪廓搜尋和每張 16 次局部嘗試，把完整重建留到偶數輪，讓其他排列也有搜尋時間。
- [patchFit](../../src/lib/conversion/black-fill-v2/patchFit.ts) 每批最多調整 32 張，局部合成仍計入其他批次的圖層。單張局部網格超過 1,000,000 格或前景重播資料超過 5,000,000 個數值時，跳過該張。每次精修必須通過整疊精細合成，不增加雜色或露底，且同張數的覆蓋率必須提高。

瀏覽器的[排序模型](../../src/lib/conversion/black-fill-v2/ranker.ts)使用 `rankWeights.json`。V5 CNN 和 [V6 全素材集合覆蓋](../../scripts/black6.md)僅供離線實驗。離線測試的 25 張限制及三種網格交叉驗證不代表面板預設設定。

## V5.1 透明度及診斷

- 比照 Pixi 的預乘 Alpha 雙線性取樣。素材先按透明度加權，再插值，避免透明邊界變暗。求解器按插入位置合成下方可見裝飾，保留預乘 RGBA。中央預覽沿用正式插入及群組替換流程。
- 「素材雜色率」保留原 0.5% 與連續色塊限制。「合成後非黑點」檢查填黑層與下方裝飾疊合在黑底的 RGB，最高色頻高於黑色門檻或最大最小色頻差超過 12 即計入，不略過低 Alpha。完全透明且無底色的位置是缺口。透色為其中由底層造成或底層單色頻貢獻超過門檻的點。統計排除藏色區，不包含身體、參考圖、上方圖層或編輯標記。
- 驗證後的預覽從精細遮罩縮圖，優先保留孤立透色和雜色。黃色代表透色，紫色代表素材雜色，紅色代表其餘缺口，橙色代表藏色區。尚未有合法結果前的搜尋草圖只作粗略提示。
- 局部精修嘗試朝缺陷方向移動及伸展，合成整疊後才允許發布。相同覆蓋率可接受非黑點減少的結果。無損減層不得新增合成非黑點。一般搜尋仍可提出覆蓋率更高的不同排列。

## V3 引入的排列與無損減層

入口是 [solveBlackFill](../../src/lib/conversion/black-fill-v2/solver.ts)。沿用 V2 的 Worker 和資料型別，先回傳已驗證的可用解，背景繼續搜尋及減層。停止套用會取最後一個已驗證的結果，取消會捨棄預覽。

- **獨立排列**保留原有搜尋。**連續排列**額外沿輪廓切線及上一次位移方向嘗試 2、4、8 張的組合，按曲率調整轉角及步距。素材依黑色面積、黑邊長度、雜色面積及可收縮比例分類。一般遮蓋路徑失敗時，對最佳布局的首選候選再搜尋最多 8 張、每步最多 3 個分支的混合遮蓋路徑。
- **預先調整每一張**。新放的下層素材在其他圖層依賴它之前，先嘗試移動、旋轉或單軸伸展，評分考慮每張能多填多少黑色面積。當參考張數至少 8 張、目標低於 100% 而且收尾有足夠空間時，另建較少張的布局。從參考張數的 70% 起試，有明顯底色時從 85% 起試。按覆蓋差距增加張數，達到完整布局的覆蓋率、雜色及露底要求即可停止增加。若雜色阻礙採用，接近目標的布局會再用較密網格微調。
- **無損減層**。[關鍵取樣點](../../src/lib/conversion/black-fill-v2/criticalSamples.ts)記錄移除單張後會消失的黑點，每張保留最多 32 個作快速篩選。依受影響的面積及可見貢獻試刪，再嘗試合併兩張、三張或四張及縮短收尾。畫面上相鄰的素材可跨層合併，保留中間素材的順序。每次成功都重新估算遮蓋關係。
- **張數顯示**。「已節省張數」是同一布局由原始張數減至目前張數的差額。「較另一布局少用張數」用另一組已驗證的完整布局作比較。兩個數字不能相加。不同布局可覆蓋不同位置，對已發佈布局的減層必須保留原有黑點。
- **驗證**使用原有精細網格，取樣間距為 `max(extent / 1280, min(1 / 12, extent / 320))`。在目標區扣除藏色區後，減層須保留每個原有純黑點，且不得新增雜色或露底點、增加底色損失或最大連續雜色面積。所有輸出維持外框包含檢查、零外溢、雜色比例至多 0.5%、連續雜色面積小於 0.25。這些取樣檢查不能保證任意縮放下的像素完全相同。
- **固定輪數對照**執行 `node --import tsx scripts/benchBlackFillV3.ts`，可在命令末端指定案例名稱，例如 `hooked forked`。九個案例都用第三陣營、40 張參考值、99% 目標和一輪搜尋。兩個手工參考案例只保留簡化幾何，藏色區依收尾位置估算。每例比較 V2 和 V3 的張數、實際覆蓋率、雜色、外溢及露底。完整測試以各案例減少張數百分比的算術平均值達到 15% 為門檻。

補充測試可用 `node --import tsx scripts/benchBlackFillV3.ts --underlays "role (67).twrole" "role (2).twrole"`，按順序傳入兩個原始檔案路徑。這會在相同的簡化輪廓下加入手工鋪黑前的底層裝飾，檢查實際底色對布局的影響。補充測試的兩個結果獨立報告，不併入固定九例平均值。

## 舊版雙階段演算法

以下說明保留給舊版 `generateBlackAreaFillDecos` 與其回歸測試使用。

### 目的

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
