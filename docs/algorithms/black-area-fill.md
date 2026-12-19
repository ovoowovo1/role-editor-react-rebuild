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

## V5.3–V5.5 演進與多 Worker 平行架構

在 V5.1 的預乘 Alpha 與真實底層 RGBA 合成基礎上，正式版持續針對「消除連續色線、修復半透明邊緣透色、以及嚴格張數上限內提升覆蓋率與吞吐量」演進至 **V5.5**：

| 版本 / 模組 | 負責部分與核心改進 |
| --- | --- |
| **V5.3 雙分支與補層**（[solver.ts](../../src/lib/conversion/black-fill-v2/solver.ts)、[lineRepair.ts](../../src/lib/conversion/black-fill-v2/lineRepair.ts)） | 區分 `search` 主搜尋與 `repairBlackFill` 背景修復分支；以 `LineHistory` 追蹤連續色線，避免修復條件卡住覆蓋率探索，並在 `maxLayerCount` 上限內自動補層與逐點無損減層。 |
| **V5.4 聯合色線微調**（[lineRepair.ts](../../src/lib/conversion/black-fill-v2/lineRepair.ts)、[qualityValidator.ts](../../src/lib/conversion/black-fill-v2/qualityValidator.ts)） | `repairLines` 針對殘留色線同時聯合調整 1–5 層，`backdropBlendPenalty` 直接對真實 `backdropRgba` 計算透色懲罰。 |
| **V5.5 沿邊與前沿修補**（[patchFit.ts](../../src/lib/conversion/black-fill-v2/patchFit.ts)） | 加入 `frontierFingerPoses`（從現有純黑前沿將素材 `m.tip` 伸向未覆蓋凹角與亮色底層）、`slideAlongEdge` 貼邊滑動精修與 `fastWeakestLayers` O(1) 弱層置換；`sealRimUnderlay` 負責在不突破上限前提下補齊底層封邊。 |
| **多 Worker 平行調度**（[blackAreaFillWorkerClient.ts](../../src/lib/conversion/blackAreaFillWorkerClient.ts)、[blackAreaFill.worker.ts](../../src/workers/blackAreaFill.worker.ts)） | `startBlackFillV2` 依硬體核心數啟動 `max(1, min(4, cores - 2))` 個搜尋 Worker（各帶不同 `searchOffset` 與 `searchStride` 交錯探索不同根素材與起點），並於達成 `coveredRatio >= 0.6` 或至少 8 張時動態派發獨立的 `repairWorker` 在背景執行 `mode: 'repair'`，所有 Worker 共同推進全域 `best` 預覽。 |

- **預覽圖層順序**：Worker 內部計算採用「由下到上」堆疊順序（`stack[0]` 為最底層），輸出 `decorations` 與交給 [EditorStagePanel](../../src/components/editor-shell/EditorStagePanel.tsx) 時會反轉為「由上到下」，確保新填黑層不會被既有裝飾蓋住。

## V5.5 Rust WASM 熱點加速架構

V5.5 約 85%–95% 的 CPU 時間集中於像素雙線性取樣、合成、驗證量測、幾何包含檢查與局部搜尋迴圈。專案在 [crates/black-fill-wasm](../../crates/black-fill-wasm/Cargo.toml) 提供零相依純 Rust `wasm32-unknown-unknown` 加速核心（編譯產物 [black_fill_wasm.wasm](../../src/lib/conversion/black-fill-v2/wasm/black_fill_wasm.wasm)）：

| 檔案 / 模組 | 負責部分 |
| --- | --- |
| [wasmKernel.ts](../../src/lib/conversion/black-fill-v2/wasmKernel.ts) | 負責自動載入 `.wasm`（瀏覽器 / WebWorker 透過 `new URL(..., import.meta.url)`、Node / Vitest 透過檔案系統讀取）與 TS 安全回退；以 `WeakMap` 快取已上傳的 `Sprite`、`SpriteGeom`、`Grid` 與 `ShapeGeom`，搜尋期間僅傳遞每層姿勢參數。 |
| [lib.rs](../../crates/black-fill-wasm/src/lib.rs) | 提供線性記憶體配置（`wasm_alloc` / `wasm_dealloc`）與 `BfEngine` 實例管理、資源註冊及 C ABI 匯出介面。 |
| [compositor.rs](../../crates/black-fill-wasm/src/compositor.rs) | 實作與 TS 完全等價的 `f64` 雙線性取樣 `sample_rgba`、`for_each_footprint` 與由下到上 `composite_stack`（`floor(x + 0.5)` 捨入）。 |
| [geometry.rs](../../crates/black-fill-wasm/src/geometry.rs) | 在 WASM 端實作 `place`、`toWorld` 與多邊形嚴格包含檢查 `contained`（`bf_all_contained`），讓局部姿勢搜尋不必為每個候選來回跨越 JS ↔ WASM 邊界。 |
| [validator.rs](../../crates/black-fill-wasm/src/validator.rs) | `bf_validate_stack` 在 WASM 記憶體內一次完成整疊合成、`measure()`、8 連通 `largestLeakArea` 與 `visibleFlags()`，不合法時立刻早退。 |
| [optimizer.rs](../../crates/black-fill-wasm/src/optimizer.rs) | 維護常駐 `above` / `below` `f32` 緩衝區，供 [layoutOptimizer.ts](../../src/lib/conversion/black-fill-v2/layoutOptimizer.ts)（`bf_opt_search_layout_layer`、`bf_opt_repack_find_worst`）、[contourFit.ts](../../src/lib/conversion/black-fill-v2/contourFit.ts)（`bf_opt_search_contour_layer`）與 [beamSearch.ts](../../src/lib/conversion/black-fill-v2/beamSearch.ts) / [occlusionGraph.ts](../../src/lib/conversion/black-fill-v2/occlusionGraph.ts)（`bf_opt_grow_stroke`）直接在 WASM 內完成整層候選評分與篩選。 |
| [stamp.rs](../../crates/black-fill-wasm/src/stamp.rs) | `bf_stamp` 加速 [occlusionPlanner.ts](../../src/lib/conversion/black-fill-v2/occlusionPlanner.ts) 的 `stamp()` 位元遮罩產生。 |
| [wasmParity.test.ts](../../src/lib/conversion/black-fill-v2/wasmParity.test.ts)、[benchBlackFillWasm.ts](../../scripts/benchBlackFillWasm.ts) | 分別負責 WASM vs TS 逐像素與數值零誤差對拍測試，以及單核微基準／6 案例 90 秒吞吐基準測試。 |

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

## 流程（V5.5 正式版 + 多 Worker + Rust WASM）

```mermaid
flowchart TD
    A["startBlackFillV2() 啟動 1..4 個搜尋 Worker（max(1, min(4, cores - 2))）"] --> B["blackAreaFill.worker.ts 呼叫 solveBlackFill()"]
    B --> C["ensureBlackFillWasm() 載入 Rust WASM 核心（失敗時自動退回 TS）"]
    C --> D["analyzeShape() 驗證 dump 內含與自交，建粗糙網格、focus 與距離場"]
    D --> E["materials() / rimSpecialistMaterials() 分析素材與凸包；validator() 建精細網格與底層 backdropPixels"]
    E --> F["closingBases() + contract() 建收縮封口；layoutDictionary() + graphSearch() 遮蓋圖搜尋"]
    F --> G["optimizeLayout() + contourFit()（WASM 常駐緩衝區整層搜尋）"]
    G --> H["patchFit() / sealRimUnderlay() / repairLines() 補齊凹角與連續色線"]
    H --> I["compactLayout() 逐點無損減層 → 經 validator() 精細驗證後發布預覽"]
    I --> J{"已達標或停止?"}
    J -- "未達標且 coveredRatio ≥ 0.6 或 ≥ 8 張" --> K["背景啟動 repairWorker 執行 repairBlackFill()（平行修補透色與邊界）"]
    J -- "繼續下一輪" --> F
    K --> I
    J -- "停止並套用" --> L["反轉為由上到下 decorations 並寫入編輯器"]
```

---

## 關鍵公式 / 複雜度

### 1. 雙解析度網格與中心焦點

- **粗糙搜尋網格**（`analyzeShape`）：步長 $\text{step}_{\text{coarse}} = \frac{\text{extent}}{112}$，並於輪廓精修階段依張數動態建立 `refine(180)` 與 `refine(224)` 網格（若精細網格格數乘以 `stack.length + 2` 超過 `5,000,000`，輪廓搜尋改走粗糙網格）。
- **精細驗證網格**（`validator`）：
  $$\text{step}_{\text{fine}} = \max\!\left(\frac{\text{extent}}{1280},\ \min\!\left(\frac{1}{12},\ \frac{\text{extent}}{320}\right)\right)$$
- **最大內切圓焦點（`pole`）**：以 4 輪網格細化搜尋嚴格位於 `dump` 內的最大安全半徑 `radius` 與中心 `focus`。

### 2. 預乘 Alpha 雙線性取樣與由下到上合成

- **預乘雙線性取樣**（`sample` / `sample_rgba`）：
  對齊 Pixi/WebGL 紋理取樣，先將 4 個鄰近像素依 Alpha 加權（透明邊界補零）再插值出 straight RGB；當取樣 `alpha > 1.02`（$255$ 尺度）時才計入 `footprint`。
- **由下到上 Source-Over 合成**（`composite` / `composite_stack`）：
  圖層由底層往上疊加，每層皆比照 JS `Math.round`（$\lfloor x + 0.5 \rfloor$）取整：
  $$\text{behind} = \frac{a_{\text{dst}}}{255}(1 - a),\quad \alpha_{\text{out}} = a + \text{behind},\quad C_{\text{out}} = \left\lfloor \frac{C_{\text{src}} \cdot a + C_{\text{dst}} \cdot \text{behind}}{\alpha_{\text{out}}} + 0.5 \right\rfloor$$

### 3. 品質判定、底層透色與無損減層條件

- **零外溢**：`zone[i] === 0` 且 `a >= 8` 計入 `spillSamples`，合法解必須 `spillSamples === 0`。
- **實心純黑覆蓋（`isSolidBlack`）**：在 `zone[i] === 1` 上滿足 `a >= 245`、$\max(R,G,B) \le \text{blackThreshold}$（預設 `32`）且色度 $\max(R,G,B) - \min(R,G,B) \le 8$（`BLACK_CHROMA_LIMIT = 8`）。
- **素材雜色（`isColorLeak`）**：`a >= 24`（`LEAK_MIN_ALPHA`）且 $\max(R,G,B) > \text{blackThreshold} + 8$ 或色度 $> 12$（`LEAK_CHROMA_LIMIT = 12`）。合法解必須同時滿足 `leakRatio <= 0.0002`（`MAX_LEAK`）且 8 連通最大雜色塊面積 `largestLeakArea < 0.04`（`MAX_PATCH`）。
- **合成後可見色與底層透出（`visibleFlags`）**：將前景與預乘底層 `backdropRgba` 合成後，若最高色頻超過 `blackThreshold` 或色度超過 `8` 即標記為 `VISIBLE`；其中非前景本身帶色、或底層貢獻超過 `blackThreshold` 者計為 `EXPOSED`（透色）。
- **無損減層（`lossless`）**：精簡後必須保留原有全部 `BLACK` 像素、不得新增任何 `EXPOSED | LEAK | VISIBLE` 像素，且 `spillSamples`、`leakSamples`、`largestLeakArea`、`exposedSamples`、`backgroundLoss` 均不得增加。
- **嚴格多邊形內含（`contained`）**：每層縮放須位於 $[0.001, 5.0]$、長寬比 $\le 5$、中心距離原點 $\le \text{range}$，且變換後凸包頂點與邊界嚴格位於 `target` 多邊形內部。

### 4. 時間與空間複雜度

- **空間複雜度**：令網格總像素為 $G = W \times H$。網格遮罩 `zone`（`Uint8Array`）、距離場 `distance` 與對比度 `contrast`（`Float32Array`）、底層預乘像素 `backdropRgba`（`4G` `Float32Array`）及優化器常駐緩衝區 `above` / `below` 皆為 $O(G)$；素材貼圖與凸包於 WASM 線性記憶體內以 `WeakMap` 快取一次，總佔用為 $O(G + \sum W_m H_m)$。
- **時間複雜度**：
  - 單次完整驗證（`validator`）：$O(N \cdot A_{\text{bbox}} + G)$（$N$ 為圖層數、$A_{\text{bbox}}$ 為各層世界包圍盒像素數，8 連通雜色塊檢查為 $O(G)$），由 `bf_validate_stack` 在 WASM 記憶體內一次完成並早退。
  - 單層局部搜尋（`optimizeLayout` / `contourFit`）：預先計算 `above` / `below` 後，每個候選姿勢僅掃描自身包圍盒並跳過上方完全不透明像素（`above[4i+3] === 1`），於 WASM 內直接完成包含檢查與評分。
  - 無損減層（`compactLayout`）：先以 `criticalSamples`（每層最多 32 個關鍵黑點）做 $O(1)$ 預篩，通過後才進入精細驗證。

---

## 對應檔案

- **V5.5 求解器與工作執行緒**：[solver.ts](../../src/lib/conversion/black-fill-v2/solver.ts)、[blackAreaFillWorkerClient.ts](../../src/lib/conversion/blackAreaFillWorkerClient.ts)、[blackAreaFill.worker.ts](../../src/workers/blackAreaFill.worker.ts)
- **幾何、驗證與修復模組**：[shapeAnalysis.ts](../../src/lib/conversion/black-fill-v2/shapeAnalysis.ts)、[compositor.ts](../../src/lib/conversion/black-fill-v2/compositor.ts)、[qualityValidator.ts](../../src/lib/conversion/black-fill-v2/qualityValidator.ts)、[layoutOptimizer.ts](../../src/lib/conversion/black-fill-v2/layoutOptimizer.ts)、[contourFit.ts](../../src/lib/conversion/black-fill-v2/contourFit.ts)、[patchFit.ts](../../src/lib/conversion/black-fill-v2/patchFit.ts)、[lineRepair.ts](../../src/lib/conversion/black-fill-v2/lineRepair.ts)、[losslessOptimizer.ts](../../src/lib/conversion/black-fill-v2/losslessOptimizer.ts)、[occlusionPlanner.ts](../../src/lib/conversion/black-fill-v2/occlusionPlanner.ts)
- **Rust WASM 加速與驗證**：[crates/black-fill-wasm/src/lib.rs](../../crates/black-fill-wasm/src/lib.rs)（含 `compositor.rs`、`geometry.rs`、`validator.rs`、`optimizer.rs`、`stamp.rs`）、[wasmKernel.ts](../../src/lib/conversion/black-fill-v2/wasmKernel.ts)、[wasmParity.test.ts](../../src/lib/conversion/black-fill-v2/wasmParity.test.ts)、[benchBlackFillWasm.ts](../../scripts/benchBlackFillWasm.ts)
- **舊版雙階段回歸保留**：[blackAreaFillToDeco.ts](../../src/lib/conversion/blackAreaFillToDeco.ts)（`generateBlackAreaFillDecos`，僅供舊版回歸測試使用）

## 陣列與常見陷阱

### 關鍵陣列與緩衝區

- `Grid.zone`（`Uint8Array`, `width * height`）：空間分類碼：`0` 外部區域、`1` 目標填黑區、`2` 藏色區（`dump`）。
- `Shape.distance` / `Shape.contrast`（`Float32Array`, `grid.zone.length`）：各格至多邊形外緣的距離與下方底色對比度。
- `Shape.backdropRgba`（`Float32Array`, `grid.zone.length * 4`）：下方既有裝飾光柵化後的預乘 RGBA（byte 尺度 `0..255`）。
- `Verified.mask`（`Uint8Array`, `fine.zone.length`）：精細驗證位元旗標：`BLACK = 1`、`EXPOSED = 2`、`LEAK = 4`、`VISIBLE = 8`。

### 常見陷阱

1. **`Transferable` 緩衝區所有權轉移（Detached ArrayBuffer）**：
   - `blackAreaFillWorkerClient.ts` 在送出每個搜尋或修復 Worker 訊息前會複製 `request.atlas.rgba.slice()` 再轉移 `rgba.buffer`，避免主執行緒快取的圖集被 detach。
   - `blackAreaFill.worker.ts` 回傳 `progress.diagnostic.cells` 時僅轉移該次新產生的診斷縮圖緩衝區，不轉移 Worker 內部重用的遮罩陣列。
2. **圖層堆疊方向反轉**：
   - `solveBlackFill` 與 `compositor` 內部一律以「**由下到上**」順序合成（`stack[0]` 為最底層）；輸出給 `RoleDocument` 與編輯器畫布時必須反轉為「**由上到下**」（`decorations[0]` 為最上層）。
3. **WASM 線性記憶體視圖與 `WeakMap` 快取**：
   - 任何 `wasm_alloc` 或註冊新 `Grid` / `Sprite` 都可能觸發 `WebAssembly.Memory` 擴容，使舊的 TypedArray 視圖失效；`wasmKernel.ts` 在每次呼叫前後皆重新以 `this.wasm.memory.buffer` 建立視圖。
   - `WeakMap` 以 `Sprite` 與 `Grid` / `Shape` 物件參考為鍵，避免重複上傳貼圖；但若在測試中就地修改同一物件內容，需建立新物件才會重新上傳。
4. **多 Worker 與背景修復的一致性**：
   - 各搜尋 Worker 與 `repairWorker` 共享同一個最終品質門檻（`isBetterRepair` / `coveredRatio`），且任何建議都必須先通過該 Worker 自身的 `validator()` 完整精細網格驗證，才能更新全域 `best`。
