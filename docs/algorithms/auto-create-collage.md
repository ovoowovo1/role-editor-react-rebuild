# 自動拼貼演算法（Auto-Create Collage）

本文件說明 `auto-create-twrole` 模組如何將目標影像分解並逼近為一組裝飾圖層（`DecorationLayer[]`）。空間索引（`TileSpatialIndex`）、二元遮罩積分圖（`BinaryMaskIndex`）與局部色彩動差索引（`TargetMomentIndex`）的內部結構已獨立記錄於 [spatial-index.md](spatial-index.md)，本文僅描述拼貼主流程與引擎實作。

---

## 目的

透過貪婪疊代搜尋與局部精煉，從可用裝飾素材庫（`PartOption[]`）中反覆挑選素材並施以縮放、翻轉、旋轉與平移，以 Premultiplied Alpha-Over 合成逼近目標影像的 RGBA 外觀，並於邊界內縮遮罩（`placementMask`）內進行包容檢查（TS 版對 `scan` 模式執行逐像素掃描；WASM 版的 `tryAdd` 執行完整掃描，`tryReplaceOnce` 則僅拒絕 `invalid` 並略過 `scan` 逐像素檢查），最終輸出可直接插入編輯器的圖層與舊版 `deco` JSON。

系統提供兩套演算法對等的引擎：
- **WASM 引擎**（優先）：`WasmCollageEngine` 橋接 Rust 實作（`crates/auto-create-wasm`），內建 Mipmap 雙線性取樣與選配的 `simd128` 向量化誤差計算。
- **TypeScript 引擎**（備援）：當環境不支援 WebAssembly 或 `.wasm` 載入失敗時，自動降級至 `ColorLearningCollage`，使用 Canvas2D 進行變換光柵化。

---

## 輸入/輸出

### 輸入
1. **目標影像（`targetFile: File`）**
   - 經 `loadTargetImage` 解碼為原始尺寸 `width × height` 的 `TargetImageData`：
     - `straight`（`Uint8ClampedArray`）與 `premult`（`Float32Array`）像素資料。
     - `containmentMask`（`alpha > 0`）：若全圖無有效像素則拋出 `AutoCreateEmptyTargetError`。
     - `mask`（`alpha > settings.alphaThresh`）：作為 MSE 計分區域；若全為 0 則退回使用 `containmentMask`。
     - `placementMask`：對 `containmentMask` 執行半徑 `1`（3×3）的 `erodeContainmentMask` 內縮結果，用以避免 Pixi 與 Canvas2D 線性取樣邊緣溢出目標輪廓；若內縮後無合法像素則拋出 `AutoCreateNoPlacementAreaError`。
2. **來源素材（`decoOptions: PartOption[]`）**
   - 經 `loadSourceTiles` / `optionToSourceTile` 轉換為 `SourceTile[]`（優先使用 GAF frame-1 精確光柵化，否則依 `atlas` 或 `icon` 載入）：
     - 保留原始尺寸 `origW`/`origH`、繪製尺寸 `thumbW`/`thumbH`、`sFactor = thumbW / origW`、視覺中心偏移 `localCenterX`/`localCenterY`。
     - 以 `maxTileSize` 縮放後的分析畫布計算加權 RGB 平均 `meanRgb`、標準差 `stdRgb` 與有效 Alpha 比例 `alphaRatio`。
3. **執行設定（`settings: AutoCreateTwroleSettings`）**
   - 關鍵參數包含總步數 `tiles`、Tile 上限 `tileBudget`、每步候選數 `candidateBatch` / `replaceCandidateBatch`、色彩挑選數 `colorTopk`、探索率 `exploration`、新增懲罰 `tilePenaltyMse`、修剪/替換週期（`removeEvery`、`replaceEvery`、`pruneRounds`、`finalPruneRounds`）、誤差網格大小 `errorCellSize` 與變體快取上限 `variantCacheItems`。
4. **控制與續跑（選填）**
   - `resumeSnapshot`（需通過版本 `AUTO_CREATE_SNAPSHOT_VERSION = 4` 及來源/目標/設定簽章驗證）、`signal`（中止時拋出 `AutoCreateTwroleStoppedError` 並附帶 checkpoint）、`onProgress`、`onCheckpoint`。

### 輸出
- **`AutoCreateTwroleResult`**：
  - `decorations: DecorationLayer[]`：已反轉為**由頂到底（top-first）**順序，符合 `RoleDocument` 圖層結構。
  - `exportJson: { deco: AutoCreateTwroleLegacyDecoEntry[] }`：維持**由底到頂（render order）**的原始繪製順序。
  - `previewDataUrl: string`：目前合成畫布轉為 straight RGBA 後的 Data URL。
  - 幾何與統計資訊：`targetWidth`/`targetHeight`、`sourceWidth`/`sourceHeight`、`sourceCount`、`insertScale`（`roleExportScaleForTarget`）、`mse`、`accepted`、`rejected`、`pruned`、`replaced`、`warnings`、`engine: 'wasm' | 'ts'`。

---

## 流程

### 1. 主控排程流程（`runner.ts`）

```mermaid
flowchart TD
  Start(["開始 runAutoCreateTwrole"]) --> LoadTarget["載入目標影像 loadTargetImage()"]
  LoadTarget --> LoadSources["載入來源素材 loadSourceTiles()"]
  LoadSources --> InitEngine{"載入 WASM 成功?"}
  InitEngine -- "是" --> CreateWasm["建立 WasmCollageEngine"]
  InitEngine -- "否" --> CreateTs["建立 TS ColorLearningCollage"]
  CreateWasm --> CheckResume{"resumeSnapshot 有效?"}
  CreateTs --> CheckResume
  CheckResume -- "是" --> Restore["restoreFromSnapshot() 恢復狀態與 RNG"]
  CheckResume -- "否" --> StepLoop
  Restore --> StepLoop["主迴圈: step = startStep .. totalSteps"]

  StepLoop --> CheckAbort{"signal.aborted?"}
  CheckAbort -- "是" --> ThrowStop["發布 checkpoint 並拋出 AutoCreateTwroleStoppedError"]
  CheckAbort -- "否" --> CheckBudget{"tileBudget > 0 且 active >= tileBudget?"}

  CheckBudget -- "是" --> BudgetBranch["偶數步 tryReplaceOnce(); 未成功則 tryPruneOnce()"]
  CheckBudget -- "否" --> NormalBranch["tryAdd() → 依 removeEvery 執行 tryPrune() → 依 replaceEvery 執行 tryReplaceOnce()"]

  BudgetBranch --> RecomputeCheck{"step % max(250, fullErrorRecomputeEvery) == 0?"}
  NormalBranch --> RecomputeCheck
  RecomputeCheck -- "是" --> Recompute["recomputeErrors() 校正浮點誤差"]
  RecomputeCheck -- "否" --> ReportProgress
  Recompute --> ReportProgress["依 logEvery 回報進度 / 依 exportEvery 發布 checkpoint"]
  ReportProgress --> NextStep{"還有下一步?"}
  NextStep -- "是" --> StepLoop
  NextStep -- "否" --> FinalPrune["收尾階段: 最多 finalPruneRounds 次 tryPruneOnce()"]

  FinalPrune --> Finalize["recomputeErrors()（TS: saveMemory 至 localStorage；WASM: syncDiagnostics）"]
  Finalize --> BuildOut["產生 previewDataUrl 與 exportResultTiles()"]
  BuildOut --> End(["回傳 AutoCreateTwroleResult"])
```

### 2. 單步新增與候選評估流程（`tryAdd` / `evaluateCandidateCore`）

```mermaid
flowchart TD
  F1["ErrorField.chooseFocus() 依格線誤差加權抽樣焦點 (fx, fy)"] --> F2["focusGradientColor() 混合單像素與局部平均色/標準差"]
  F2 --> F3["chooseSourceIds() 依色差/標準差/Alpha/ExperienceMemory 取 Top-K (或隨機探索)"]
  F3 --> F4["迴圈 candidateBatch 次: proposeCandidate()"]
  F4 --> F5["計算尺寸、翻轉、離散/連續旋轉並 canonicalCandidateTransform() 對齊匯出精度"]
  F5 --> F6{"focusSseUpperBound() 上界能超越現有最佳?"}
  F6 -- "否" --> F4
  F6 -- "是" --> F7["VariantCache 取得/光柵化 TransformedImage"]
  F7 --> F8{"candidateContainmentMode()"}
  F8 -- "invalid" --> F4
  F8 -- "fast / scan" --> F9["Stage 1: 掃描 alphaRowStart..End 累計 beforeSse (scan 模式同步檢查 placementMask)"]
  F9 --> F10{"beforeSse / den - penalty > incumbent?"}
  F10 -- "否 (上界剪枝)" --> F4
  F10 -- "是" --> F11["Stage 2: 模擬 alpha-over 累計 afterSse，超過 afterSseLimit 即提早終止"]
  F11 --> F12{"score > incumbent?"}
  F12 -- "是" --> F13["更新最佳候選 incumbent"]
  F12 -- "否" --> F4
  F13 --> F4
  F4 --> F14{"最佳候選 score > 0?"}
  F14 -- "是" --> F15["alphaOverFull() + 更新 ErrorField / TileSpatialIndex / ExperienceMemory"]
  F14 -- "否" --> F16["若有候選失敗則記錄至 ExperienceMemory（best == null 時僅 rejected += 1）"]
```

---

## 關鍵公式/複雜度

### 1. 全域 MSE 與候選評分
- **正規化分母**：
  $$\text{globalDen} = \max(1, \text{maskCount}) \times (3 + \text{ALPHA\_MSE\_WEIGHT}), \quad \text{ALPHA\_MSE\_WEIGHT} = 1.0$$
- **單像素誤差**（畫布 `canvas` 與目標 `targetPremult` 皆為 RGB 預乘、A 為 `[0, 255]`）：
  $$e(p) = (R_c - R_t)^2 + (G_c - G_t)^2 + (B_c - B_t)^2 + \text{ALPHA\_MSE\_WEIGHT} \cdot (A_c - A_t)^2$$
- **全域均方誤差**：$\text{MSE} = \frac{\text{totalSse}}{\text{globalDen}}$。
- **候選分數**：
  $$\text{globalGainMse} = \frac{\text{beforeSse} - \text{afterSse}}{\text{globalDen}}, \quad \text{score} = \text{globalGainMse} - \text{tilePenaltyMse}$$
  只有 $\text{score} > 0$ 的候選會被 `tryAdd` 接受。

### 2. 兩階段上界剪枝與提早終止
由於 `afterSse` 必為非負且單調遞增，評估過程在三個層級進行剪枝：
1. **幾何上界預檢**：透過 `ErrorField.focusSseUpperBound(bbox)` 估算 bbox 覆蓋格子的最大可改善量，若 $\frac{\text{upper}}{\text{globalDen}} - \text{tilePenaltyMse} \le \text{incumbentScore}$，在光柵化前即放棄。
2. **Stage 1 上界剪枝**：算完 `beforeSse` 後，因為 $\text{afterSse} \ge 0$，若 $\frac{\text{beforeSse}}{\text{globalDen}} - \text{tilePenaltyMse} \le \text{incumbentScore}$，不可能超越現有最佳解，直接拒絕。
3. **Stage 2 提早終止**：計算允許的最大殘餘誤差：
   $$\text{afterSseLimit} = \text{beforeSse} - (\text{incumbentScore} + \text{tilePenaltyMse}) \times \text{globalDen}$$
   逐列累加 `afterSse` 時一旦達到 $\text{afterSse} \ge \text{afterSseLimit}$ 且實際分數不超過 `incumbentScore`，立即中斷迴圈（`tryReplaceOnce` 亦於 `maskedSsePatch` 套用相同邏輯，並以 `union` 區域的全域增益作為比較基準）。

### 3. 來源素材評分與經驗記憶（`sourceChoiceScores`）
- **色彩與紋理相似度**：
  $$\text{base} = \exp\left(-\frac{\|\text{meanRgb} - \text{targetColor}\|^2}{2 \sigma_c^2}\right)$$
  當目標局部標準差 `complexity` 較高時，混入標準差高斯核 $\exp\left(-\frac{\|\text{stdRgb} - \text{targetStd}\|^2}{2 \sigma_s^2}\right)$。混合係數方面，TS 版固定使用 $\text{mix} = \operatorname{clamp}(\text{complexity} / (3 \cdot \text{DEFAULT\_GRADIENT\_COMPLEXITY\_THRESHOLD}), 0, 1)$（常數 `18`），而 Rust WASM 版使用設定值 $\text{settings.gradient\_complexity\_threshold} \times 3.0$；標準差權重為 $\operatorname{clamp}(\text{gradientStdWeight} \cdot \text{mix}, 0, 1)$。`gradientComplexityThreshold` 同時決定候選是否進入漸層尺寸策略。
- **加權與記憶乘數**：
  $$\text{score}_i = \max\left(10^{-9},\ \text{base} \times \big(0.7 + 0.6 \min(1, 2 \cdot \text{alphaRatio})\big) \times \text{memoryMultiplier}\right)$$
  其中 `ExperienceMemory` 將 RGB 量化為每通道 4-bit（共 $16^3$ 個 bin），將全域 `source_stats` 與 `(source, colorBin)` 的 `color_stats` 各自透過接受率與 $\tanh$ 平均增益映射至 `[0.35, 2.75]` 後相乘。

### 4. 尺寸衰減與局部精煉條件
- **尺寸排程**（非漸層區，$\text{progress} = \text{step} / \text{totalSteps}$）：
  $$\text{base} = \text{early} \cdot (1 - \text{progress})^{0.75} + \text{late} \cdot \text{progress}^{0.75}, \quad \text{sizePx} = \text{base} \cdot \exp(\mathcal{N}(0, 0.5))$$
  其中 $\text{early} = \min(\text{maxPx}, \max(18, 0.13 \cdot \min(W, H)))$，$\text{late} = \max(\text{minPx}, \min(24, 0.035 \cdot \min(W, H)))$；若進入漸層複雜區（`complexity >= gradientComplexityThreshold`），設 `desiredPx = max(minRenderedPx, gradientOriginalMaxPx)` 並將上限 `maxRenderedPx` 夾為 `min(autoMax, gradientOriginalMaxPx)`，同時將擾動縮小為 $\exp(\mathcal{N}(0, 0.22))$。
- **修剪條件（`tryPruneOnce`）**：對最多 `pruneSampleSize` 個隨機抽樣且依 `gainMse` 升序排列的 active tile，以 `TileSpatialIndex` 重繪移除後的局部 patch；若移除造成的 MSE 惡化量 $\Delta \text{global} = \frac{\text{after} - \text{before}}{\text{globalDen}} \le \text{tilePenaltyMse} \times \text{prunePenaltyFactor}$，則移除該 tile。
- **替換條件（`tryReplaceOnce`）**：隨機挑選一個 active tile，在其中心附近取樣 `replaceCandidateBatch` 個候選，僅當整個聯集區域 `union = bboxClip(old.bbox ∪ cand.bbox)` 的 $\text{gainMse} > \text{replaceMinGainMse}$ 時才替換。

### 5. 時間複雜度摘要
- **單步 `tryAdd`**：焦點選擇 $O(G)$（$G$ 為 `ErrorField` 網格數）、來源評分 $O(N_{\text{src}})$、批次候選評估最壞 $O(B \cdot A_{\text{tile}})$（常因上界剪枝與提早終止而提前結束）。
- **單次 `tryPruneOnce` / `tryReplaceOnce`**：查詢 `TileSpatialIndex` 僅重繪與目標 `bbox` / `union` 相交的 tile，複雜度為 $O(K_{\text{overlap}} \cdot A_{\text{patch}})$，不掃描全畫布。

---

## 對應檔案

### TypeScript 模組
- 執行排程與生命週期：[runner.ts](../../src/lib/conversion/auto-create-twrole/runner.ts)
- 目標與來源資料前處理：[sourcePipeline.ts](../../src/lib/conversion/auto-create-twrole/sourcePipeline.ts)
- 候選生成、來源評分與座標正規化：[candidateSearch.ts](../../src/lib/conversion/auto-create-twrole/candidateSearch.ts)
- Alpha 內縮遮罩與兩段式包容檢查：[containment.ts](../../src/lib/conversion/auto-create-twrole/containment.ts)
- Canvas2D 變換光柵化與 LRU 快取：[variantCache.ts](../../src/lib/conversion/auto-create-twrole/variantCache.ts)
- TS 拼貼核心引擎：[collageEngine.ts](../../src/lib/conversion/auto-create-twrole/collageEngine.ts)
- WASM 橋接與記憶體管理：[wasmCollageEngine.ts](../../src/lib/conversion/auto-create-twrole/wasmCollageEngine.ts)、[wasmMemoryBridge.ts](../../src/lib/conversion/auto-create-twrole/wasmMemoryBridge.ts)（`exportWasmExperienceState`、`readWasmExportedTiles`、`restoreWasmEngineState`）
- 常數與預設參數定義：[contracts.ts](../../src/lib/conversion/auto-create-twrole/contracts.ts)
- 空間索引與積分圖文件：[spatial-index.md](spatial-index.md)

### Rust / WASM 模組
- WASM 拼貼核心引擎與 SIMD128 評估：[collage.rs](../../crates/auto-create-wasm/src/collage.rs)
- 數值索引、誤差場與空間雜湊：[numeric.rs](../../crates/auto-create-wasm/src/numeric.rs)
- Mipmap 金字塔、雙線性光柵化與 LRU 快取：[variant_cache.rs](../../crates/auto-create-wasm/src/variant_cache.rs)

---

## 陣列與常見陷阱

### TS 與 WASM 核心對應表

| 元件 / 階段 | TypeScript (`auto-create-twrole/`) | Rust / WASM (`crates/auto-create-wasm/src/`) |
|---|---|---|
| 執行迴圈驅動 | `runner.ts` 逐一呼叫 `tryAdd` / `tryPrune` / `tryReplaceOnce` | `runner.ts` 呼叫 `wasmEngine.runStep()` → Rust `CollageEngine::run_step` |
| 變換光柵化 | `VariantCache.transform`（雙 Canvas2D：`resizeSlot` + `rotateSlot`） | `VariantCache::render_from_mipmap`（預建 `MipmapSource` + 逆向仿射雙線性插值） |
| 誤差計算與評估 | `ColorLearningCollage.evaluateCandidateCore`（純量迴圈） | `CollageEngine::evaluate_candidate_core`（支援 `simd128` `v128` 向量化） |
| 空間與遮罩索引 | `numericCore.ts`（`TileSpatialIndex`、`BinaryMaskIndex`、`TargetMomentIndex`） | `numeric.rs`（對應同名結構） |
| 快照與記憶序列化 | `collageEngine.ts` 直接存取 `ExperienceMemory`（結束時 `saveMemory()` 存至 `localStorage`） | `wasmMemoryBridge.ts` 透過 `wasm_alloc` 緩衝區匯出/還原統計與 tile 陣列（結束時 `syncDiagnostics()`，不寫入 `localStorage`） |

### 記憶體配置與常見陷阱

1. **混合尺度的 Premultiplied 陣列格式**
   - `canvas` 與 `targetPremult`（`Float32Array` / `Vec<f32>`）的 **RGB 通道已預乘 `alpha / 255`**，但 **A 通道保留 `[0, 255]` 尺度**，並非 `[0, 1]`。直接把 `canvas` 當作 straight RGBA 顯示會使半透明區域偏暗，必須經 `premultToStraightImageData`（TS）或 `engine_write_preview_rgba`（WASM）反除 Alpha。
2. **WASM `simd128` 與 `ALPHA_MSE_WEIGHT` 的隱含假設**
   - `collage.rs` 的 `#[cfg(target_feature = "simd128")]` 分支直接計算 4 通道平方和 `hsum_f32x4(sq)`，隱含假設 `ALPHA_MSE_WEIGHT == 1.0`；非 SIMD 分支與 TS 則顯式乘上 `ALPHA_MSE_WEIGHT`。若未來修改此權重不為 `1.0`，必須同步更新 SIMD 程式碼。
3. **TS Scratch 緩衝區與 `Candidate` 重用**
   - `ColorLearningCollage` 重用 `candidateScratch`（雙槽位）、`patchScratch`、`sourceScoreScratch` 等陣列以減少 GC。`recordFromCandidate` 必須複製 `bbox`（`[...candidate.bbox]`）以免後續提案覆寫已接受的 tile；`tryAdd` / `tryReplaceOnce` 結束時於 `finally` 呼叫 `releaseCandidateScratchImages()` 釋放圖像參照。
   - `acquirePatchBuffer(length)` 會回傳 `patchScratch.subarray(0, length)` 或完整陣列，使用時應依 bbox 尺寸計算偏移，不可假設 `patch.length === width * height * 4`。
4. **WASM 線性記憶體視圖失效（Detached Views）**
   - 任何 `wasm_alloc` 或引擎執行都可能觸發 `WebAssembly.Memory` 擴容，使先前建立的 `Uint8Array` / `Float64Array` 視圖失效。`WasmCollageEngine` 規定在每次 WASM 呼叫後重新從 `this.wasm.memory.buffer` 建立視圖，並於 `try / finally` 中配對 `wasm_dealloc`，結束時呼叫 `destroy()` 釋放常駐指標。
5. **圖層 Z-order（繪製順序 vs 編輯器順序）**
   - 引擎內部 `tiles` 陣列與 `exportLegacyDeco()` 皆為**由底到頂**（先放的在底層）；但 `RoleDocument` 的 `DecorationLayer[]` 為**由頂到底**。`exportDecorations()` 與 `exportResultTiles()`（TS 與 WASM 皆然）只會反轉 `decorations`，不會反轉 `legacy`。
6. **連續旋轉快取策略與精度對齊**
   - 連續隨機角度（非 14 個離散角度之一）在提案階段設 `cacheVariant = false`，避免一次性的旋轉變體把可重用的離散變體擠出 LRU；僅當候選被接受或替換採用時，才呼叫 `cache.remember` / `cache.insert` 寫入快取。
   - 所有變換在光柵化前都會先經 `canonicalCandidateTransform` 依 `roleExportScaleForTarget` 對齊匯出精度（scale 4 位小數、rotation 3 位小數），確保評估階段的 `containment` 檢查、Worker 預覽與最終編輯器渲染結果一致。
7. **修剪抽樣對 PRNG 狀態的影響**
   - `tryPruneOnce` 在活動 tile 數大於 `pruneSampleSize` 時，會先對**整個** `active` 索引陣列執行 `rng.shuffle` 再截斷長度，以保持與既有種子（seed）一致的隨機數消耗序列。
