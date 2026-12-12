# Pin Outline 轉換演算法（Pin Outline to Decoration）

## 目的

將使用者在編輯器中繪製的 Pin 輪廓草稿（`PinOutlineDraft`，由多點座標與各邊模式組成），透過數學公式解析、邊界取樣、多邊形方向正規化、Douglas-Peucker 簡化與凹弧細分、遞迴貼邊配置與嚴格凸包包含檢查，以及邊界缺口修補，轉換為一組完全位於封閉多邊形內部且外緣黑邊連續的 `DecorationLayer[]` 圖層陣列。

---

## 輸入/輸出

### 1. 公式編譯：`compilePinFormula`
- **輸入**：`expression: string`（支援變數 `t` ∈ [0, 1] 與弦長 `L`，常數 `pi`、`e`、`tau`，運算子 `+ - * / ^` 與 23 個內建數學函式）。
- **輸出**：`CompiledPinFormulaResult`
  - 成功：`{ ok: true, evaluate(t: number, chordLength: number): number }`
  - 失敗：`{ ok: false, error: string }`

### 2. 邊界取樣：`samplePinOutlineBoundary`
- **輸入**：
  - `draft: PinOutlineDraft`（含 `pins` 與 `edgesByPinId`）
  - `stepSize?: number`（預設 `0.6`）
- **輸出**：`SampledPinBoundary`
  - `isClosed: boolean`（`pins.length >= 3` 時為 `true`）
  - `edges: SampledPinEdge[]`（每條邊的取樣點、模式、錯誤與端點偏移標記）
  - `polygon: Vec2[]`（正規化為正有號面積的封閉多邊形頂點陣列）
  - `wasReversed: boolean`（原始有號面積為負時反轉頂點順序）
  - `signedArea: number`、`perimeter: number`
  - `edgeErrors: Record<string, string>`、`endpointShiftedEdgeIds: string[]`、`hasSelfIntersection: boolean`

### 3. 裝飾圖層生成：`generatePinOutlineDecos`
- **輸入**：
  - `draft: PinOutlineDraft`
  - `material: PinOutlineMaterialSpec`（含 `flatA`、`flatB`、`flatLength`、`totalSpan`、`edgeAxis`、`borderThickness`、`localHull`）
  - `option: PartOption`（對應的裝飾素材選項）
  - `options: PinOutlineGenerationOptions`（`targetThickness`、`precision`: `'coarse' | 'balanced' | 'fine'`、`maxLayers`）
- **輸出**：`PinOutlineConversionResult`
  - `decorations: DecorationLayer[]`
  - `materialCode: string`
  - `perimeter: number`
  - `coveredRatio: number`（∈ [0, 1]）
  - `truncated: boolean`
  - `warnings: PinOutlineWarning[]`（如自交、端點偏移、預算調整、截斷、跳過尖角或空結果）

---

## 流程

```mermaid
flowchart TD
    A["輸入 PinOutlineDraft 與 PinOutlineGenerationOptions"] --> B{"pins.length >= 3?"}
    B -- "否" --> ERR1["拋出 extra.pinOutline.error.minPins"]
    B -- "是" --> C["samplePinOutlineBoundary() 依 line / curve / formula 取樣各邊"]
    C --> D{"有邊界錯誤或 signedArea < 1?"}
    D -- "是" --> ERR2["拋出邊界錯誤或 degenerate"]
    D -- "否" --> E["正規化多邊形方向 (wasReversed) 並建立 edgeBboxes"]
    E --> F["buildNormalizedSegments()：Douglas-Peucker 簡化 + 凹弧矢高細分"]
    F --> G{"segments.length > targetSegmentBudget?"}
    G -- "是 (最多 5 輪)" --> H["simplifyTol *= 1.8 重新簡化"]
    H --> G
    G -- "否" --> I["逐段呼叫 fitSegmentRecursive()"]
    I --> J["超過 maxSingleLen 則重疊分割；否則嘗試單段或裁切兩端"]
    J --> K["tryPlaceWithOverlap / tryPlaceFlatEdgeOnSegment + 凸包嚴格內含檢查"]
    K --> L["buildPerimeterSamples() + sealRemainingBoundaryGaps() (最多 4 輪)"]
    L --> M["組裝 DecorationLayer[] 與 PinOutlineWarning[] 輸出"]
```

---

## 關鍵公式/複雜度

1. **二次貝茲曲線（`curve` 模式）**
   $$B(t) = (1 - t)^2 A + 2(1 - t)t C + t^2 B, \quad t \in [0, 1]$$
   取樣步數 `steps = clamp(ceil(polyLen / max(0.25, stepSize)), 8, 240)`。

2. **公式邊與端點歸零（`formula` 模式）**
   沿弦方向單位向量 $u = (dx, dy) / L$，法向量 $n = (-u_y, u_x)$。為確保曲線起訖點精準接回 Pin 端點，扣除端點值的線性插值：
   $$\text{pinnedV}(t) = v(t) - \big((1 - t) v(0) + t v(1)\big)$$
   $$P(t) = A + (B - A)t + n \cdot \text{pinnedV}(t)$$
   若 $|v(0)| > 10^{-4}$ 或 $|v(1)| > 10^{-4}$，會標記 `endpointShifted = true`。

3. **有號面積與方向正規化（Shoelace 公式）**
   $$\text{signedArea} = \frac{1}{2} \sum_{i=0}^{n-1} (x_i y_{i+1} - x_{i+1} y_i)$$
   當 `rawSignedArea < 0` 時反轉頂點與線段順序，使 Y 軸向下座標系中順時針方向一致，內法向量固定為 $(-t_y, t_x)$。

4. **材料比例與嚴格凸包內含檢查**
   - 依 `material.edgeAxis`（`'x'` 或 `'y'`）決定 `scaleX` 與 `scaleY`，並受限於 `ORIGINAL_DECO_MIN_SCALE`、`ORIGINAL_DECO_MAX_SCALE`、`ORIGINAL_DECO_MIN_RATIO`、`ORIGINAL_DECO_MAX_RATIO`。
   - `transformLocalHull` 將局部凸包依質心外擴 `HULL_SAFETY_PAD = 0.06` 後轉至世界座標。
   - `isConvexHullStrictlyInsidePolygon` 要求凸包所有頂點皆通過射線法 `pointInPolygon`，且任一凸包邊與多邊形邊（經 `edgeBboxes` 過濾）皆不相交或接觸（`segmentsIntersectOrTouch`）。

5. **時間複雜度**
   - `compilePinFormula`：詞法分析與遞迴下降剖析為 $O(|S|)$（限制長度 $\le 256$、深度 $\le 32$）。
   - `simplifyIndicesDouglasPeucker`：平均 $O(k \log k)$，最壞 $O(k^2)$（$k$ 為單邊取樣點數）。
   - `detectSelfIntersection` / `isConvexHullStrictlyInsidePolygon`：以 `edgeBboxes` 進行 AABB 預篩選，最壞情況為 $O(N^2)$（自交檢測）與 $O(M \cdot N)$（凸包頂點/邊對 $N$ 個多邊形邊）。
   - `sealRemainingBoundaryGaps`：最多 4 輪掃描 $n$ 個周長取樣點（步長 `0.5`），每段缺口嘗試弦長覆蓋、角平分線蓋帽、入/出臂與尖角微楔（Candidate 1–4）。

---

## 對應檔案

- [pinOutlineGeometry.ts](file:///d:/code/role-editor-react-rebuild/src/lib/conversion/pinOutlineGeometry.ts#L75-L108) — `simplifyPolylineDouglasPeucker` 折線簡化
- [pinOutlineGeometry.ts](file:///d:/code/role-editor-react-rebuild/src/lib/conversion/pinOutlineGeometry.ts#L110-L202) — `sampleSingleEdge`（直線、二次貝茲曲線、公式邊取樣）
- [pinOutlineGeometry.ts](file:///d:/code/role-editor-react-rebuild/src/lib/conversion/pinOutlineGeometry.ts#L290-L397) — `samplePinOutlineBoundary`（邊界取樣、去重、方向正規化與自交檢測）
- [pinOutlineGeometry.ts](file:///d:/code/role-editor-react-rebuild/src/lib/conversion/pinOutlineGeometry.ts#L414-L569) — `transformLocalHull`、`isConvexHullStrictlyInsidePolygon` 與 `isEllipseStrictlyInsidePolygon`
- [pinOutlineFormula.ts](file:///d:/code/role-editor-react-rebuild/src/lib/conversion/pinOutlineFormula.ts#L73-L311) — `tokenize` 與 `Parser`（遞迴下降運算式剖析器）
- [pinOutlineFormula.ts](file:///d:/code/role-editor-react-rebuild/src/lib/conversion/pinOutlineFormula.ts#L346-L378) — `compilePinFormula`（安全檢查與五點探針驗證）
- [pinOutlineToDeco.ts](file:///d:/code/role-editor-react-rebuild/src/lib/conversion/pinOutlineToDeco.ts#L146-L224) — `buildNormalizedSegments`（簡化與凹弧矢高細分）
- [pinOutlineToDeco.ts](file:///d:/code/role-editor-react-rebuild/src/lib/conversion/pinOutlineToDeco.ts#L226-L389) — `tryPlaceFlatEdgeOnSegment` 與 `tryPlaceWithOverlap`
- [pinOutlineToDeco.ts](file:///d:/code/role-editor-react-rebuild/src/lib/conversion/pinOutlineToDeco.ts#L428-L646) — `fitSegmentRecursive`（分段重疊、裁切與自適應變薄）
- [pinOutlineToDeco.ts](file:///d:/code/role-editor-react-rebuild/src/lib/conversion/pinOutlineToDeco.ts#L725-L1031) — `trySealSingleGapRun` 與 `sealRemainingBoundaryGaps`
- [pinOutlineToDeco.ts](file:///d:/code/role-editor-react-rebuild/src/lib/conversion/pinOutlineToDeco.ts#L1033-L1154) — `generatePinOutlineDecos` 主進入點

---

## 陣列與常見陷阱

- **陣列與記憶體設計**：
  - Douglas-Peucker 使用 `Uint8Array` 作為保留遮罩（`keep`），`sealRemainingBoundaryGaps` 使用 `Uint8Array` 作為周長取樣覆蓋標記（`covered`），避免大量物件配置。
  - `rawPolygon` 合併相鄰邊時，每條邊僅推入 `0 .. points.length - 2` 並過濾距離 `<= 1e-4` 的重複點，最後再修剪首尾重合點。
  - `maxLayers` 在進入點被夾限於 `[1, 2000]`，且若初始線段數超過 `max(pins.length, floor(maxLayers * 0.72))`，會最多放大 `simplifyTol` 5 次（每次 `*= 1.8`）以符合圖層預算。
- **常見陷阱**：
  - **公式編譯五點探針**：`compilePinFormula` 僅以固定弦長 `L = 20` 與 `t ∈ {0, 0.25, 0.5, 0.75, 1}` 探針檢查非有限值；若公式在中間其他 `t` 值或不同 `L` 才除以零，仍會在 `sampleSingleEdge` 階段回報 `'Formula produces non-finite values'`。
  - **公式端點強制歸零**：`formula` 模式會自動扣除線性端點偏移（`pinnedV`），因此輸入如 `cos(pi * t)` 在端點非零的函式會被平移為直線接回 Pin 端點，並觸發 `endpointShifted` 警告。
  - **凹弧矢高細分上限**：`buildNormalizedSegments` 的細分迴圈設有 `guard < 2000` 保護，極端細碎的高頻公式曲線可能提前停止細分。
  - **圖層截斷與覆蓋率計算**：`isSampleCoveredByBlackEdge` 僅計入 `blackThickness >= 0.25` 且垂直距離 `<= 0.36` 的圖層（微楔回退另以 `blackThickness >= 0.2` 與距離 `<= 0.68` 計入），因此當 `targetThickness` 過小或 `maxLayers` 過低時，`coveredRatio` 會明顯下降。
