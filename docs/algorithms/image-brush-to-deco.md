# 圖片與筆刷轉裝飾圖層演算法（Image & Brush Fill to Decoration）

## 目的

說明兩條將平面像素或筆刷範圍轉換為 `DecorationLayer[]` 的管線：
1. **圖片轉裝飾（`imageToDeco.ts`）**：建立各裝飾素材的透明門檻平均色調色盤（具 LRU 與位元組上限快取），將輸入圖片縮放至指定解析度後，依色彩距離演算法為每個不透明像素配對最接近的裝飾素材並配置座標與縮放。
2. **筆刷填滿轉裝飾（`brushFillToDeco.ts`）**：將使用者繪製的圓形筆刷點陣列（`BrushFillMask`）建立二維網格空間索引，依單一指定素材或單一目標色配對出的素材，在筆刷範圍內進行網格取樣並產出裝飾圖層。

---

## 輸入/輸出

### 1. 圖片轉裝飾：`convertImageFileToDecos`
- **輸入**：
  - `file: File`（圖片檔）
  - `decoOptions: PartOption[]`（可用裝飾素材清單）
  - `conversionOptions: ImageToDecoConversionOptions`（含 `maxSize`、`alphaThreshold`、`gapFactor`、`targetScaleMultiplier`、`targetRatio`、`colorAlgorithm`、`maxLayers`、`minSourceOpaquePixels`；內建 `performance`、`balanced`、`detail` 三組預設值）
  - `onProgress?: (progress: ImageToDecoProgress) => void`（回報 `palette`、`image`、`pixels` 階段進度）
- **輸出**：`Promise<ImageToDecoConversionResult>`
  - `decorations: DecorationLayer[]`
  - `sourceWidth` / `sourceHeight` / `outputWidth` / `outputHeight`
  - `opaquePixels` / `generatedPixels` / `skippedPixels` / `paletteSize`
  - `truncated: boolean`、`previewDataUrl: string`、`warnings: string[]`

### 2. 筆刷填滿轉裝飾：`convertBrushFillToDecos`
- **輸入**：
  - `mask: BrushFillMask`（`points: BrushFillPoint[]`，每點含 `x`、`y`、`radius`）
  - `source: BrushFillSource`（`{ type: 'color'; color: string }` 或 `{ type: 'deco'; assetId: string }`）
  - `decoOptions: PartOption[]`
  - `options: ImageToDecoConversionOptions`
- **輸出**：`Promise<BrushFillConversionResult>`
  - `decorations: DecorationLayer[]`
  - `generatedPixels: number`（實際產出圖層數）
  - `sampledPixels: number`（命中筆刷遮罩的取樣點總數）
  - `paletteSize: number`、`truncated: boolean`、`warnings: string[]`

---

## 流程

```mermaid
flowchart TD
    subgraph IMG["圖片轉裝飾 (convertImageFileToDecos)"]
        I1["buildDecoPalette() 讀取素材圖集並快取像素 / Alpha 總計"] --> I2["依 minSourceOpaquePixels 過濾可用色盤"]
        I2 --> I3["loadImageFromFile() 並等比例縮放至 maxSize 畫布"]
        I3 --> I4["逐列掃描 ImageData (每 8ms 讓出動畫幀)"]
        I4 --> I5{"alpha > alphaThreshold?"}
        I5 -- "否" --> I6["skippedPixels += 1"]
        I5 -- "是" --> I7{"decorations.length >= maxLayers?"}
        I7 -- "是" --> I8["truncated = true"]
        I7 -- "否" --> I9["查 rgbKey 快取或呼叫 bestPaletteMatch() 計算最近素材並寫入 DecorationLayer"]
    end

    subgraph BRUSH["筆刷填滿轉裝飾 (convertBrushFillToDecos)"]
        B1["brushMaskBounds() 計算包圍盒"] --> B2["resolveBrushFillOption() 解析指定素材或 hex 配色"]
        B2 --> B3["buildBrushMaskSpatialIndex() 建立網格索引與 widePoints"]
        B3 --> B4{"是否有 widePoints?"}
        B4 -- "是" --> B5["visitSparseWideBrushSamples() 區間掃描或回退全掃描"]
        B4 -- "否" --> B6["僅遍歷有資料的 cellY 與 cellX 欄位"]
        B5 --> B7["命中 pointIsInsideCircle 則依 maxLayers 產出 DecorationLayer"]
        B6 --> B7
    end
```

---

## 關鍵公式/複雜度

1. **圖片縮放與裝飾座標/縮放**
   $$\text{scale} = \min\left(1,\ \frac{\max(1, \text{maxSize})}{\max(\text{sourceWidth}, \text{sourceHeight})}\right)$$
   $$\text{itemScale} = \frac{\text{gapFactor}}{\text{visualWidth}} \times \text{targetScaleMultiplier}$$
   其中 `visualWidth = max(1, atlas?.runtimeDisplayWidth ?? atlas?.width ?? 50)`，圖片模式座標以 `(outputWidth - 1) / 2`、`(outputHeight - 1) / 2` 為中心乘以 `gapFactor`；筆刷模式取樣步長 `step = max(0.5, options.gapFactor)`。

2. **七種色彩距離演算法（`bestPaletteMatch`）**
   - `cielab`：經 sRGB 線性化轉 XYZ（D65 參考白）再轉 $L^*a^*b^*$，計算歐氏平方距離 $(\Delta L)^2 + (\Delta a)^2 + (\Delta b)^2$。
   - `weighted-rgb`：$2(\Delta r)^2 + 4(\Delta g)^2 + 3(\Delta b)^2$。
   - `rgb`：$(\Delta r)^2 + (\Delta g)^2 + (\Delta b)^2$。
   - `luminance`：$|\text{lum}_1 - \text{lum}_2|$，其中 $\text{lum} = 0.2126 r + 0.7152 g + 0.0722 b$。
   - `hsv`：$1800 \cdot (s_1 s_2) h_d^2 + 400(\Delta s)^2 + 250(\Delta v)^2$（$h_d = \min(|h_1 - h_2|, 360 - |h_1 - h_2|) / 180$）。
   - `hsl`：$1200 \cdot (s_1 s_2) h_d^2 + 500(\Delta s)^2 + 350(\Delta l)^2$。
   - `brightness-color`：$6(\Delta \text{lum})^2 + 0.25 \cdot \text{weightedRgb}$。

3. **筆刷空間索引與稀疏寬筆刷最佳化**
   - 網格大小 `cellSize = max(step, 2 * positiveRadiusMedian(points), 1)`。
   - 單點覆蓋超過 `64` 格或超出安全整數範圍時歸入 `widePoints`。
   - 當矩形取樣數 $\ge 16{,}384$、寬度 $\le 131{,}072$ 且估算佔用面積小於總面積一半（`isSparseWideBrush`）時，改以 `wideCircleSpan` 二分搜尋計算每列有效 `x` 區間並合併重疊區間，跳過空白區域。

4. **時間複雜度**
   - `buildDecoPalette`：$O(\sum \text{atlasPixels})$，透過 `paletteOptionCache` 與 `Float64Array` 壓縮總計避免重複讀回畫布。
   - `convertImageFileToDecos`：像素處理為 $O(W_{\text{out}} \cdot H_{\text{out}} + U \cdot |\text{palette}|)$，其中 $U$ 為不重複 RGB 鍵數量。
   - `convertBrushFillToDecos`：一般筆刷僅走訪非空網格與欄位，近似 $O(\text{coveredSamples} \cdot \bar{b})$（$\bar{b}$ 為單格平均點數）；稀疏寬筆刷對每個 `widePoint` 每列以 $O(\log W)$ 找區間。

---

## 對應檔案

- [imageToDeco.ts](file:///d:/code/role-editor-react-rebuild/src/lib/conversion/imageToDeco.ts#L78-L109) — `IMAGE_TO_DECO_PRESETS` 預設品質參數
- [imageToDeco.ts](file:///d:/code/role-editor-react-rebuild/src/lib/conversion/imageToDeco.ts#L115-L150) — `paletteOptionCache` LRU 與記憶體上限管理
- [imageToDeco.ts](file:///d:/code/role-editor-react-rebuild/src/lib/conversion/imageToDeco.ts#L222-L292) — 色彩空間轉換（`rgbToLab`、`rgbToHsv`、`rgbToHsl`、`luminanceForRgb`）
- [imageToDeco.ts](file:///d:/code/role-editor-react-rebuild/src/lib/conversion/imageToDeco.ts#L351-L418) — `cachedPaletteEntry` 與 `buildDecoPalette`
- [imageToDeco.ts](file:///d:/code/role-editor-react-rebuild/src/lib/conversion/imageToDeco.ts#L420-L528) — `bestPaletteMatch`
- [imageToDeco.ts](file:///d:/code/role-editor-react-rebuild/src/lib/conversion/imageToDeco.ts#L530-L644) — `convertImageFileToDecos`
- [brushFillToDeco.ts](file:///d:/code/role-editor-react-rebuild/src/lib/conversion/brushFillToDeco.ts#L59-L138) — `buildBrushMaskSpatialIndex` 與 `createBrushMaskPointTester`
- [brushFillToDeco.ts](file:///d:/code/role-editor-react-rebuild/src/lib/conversion/brushFillToDeco.ts#L158-L241) — `isSparseWideBrush`、`wideCircleSpan` 與 `visitSparseWideBrushSamples`
- [brushFillToDeco.ts](file:///d:/code/role-editor-react-rebuild/src/lib/conversion/brushFillToDeco.ts#L249-L313) — `visitBrushSamples`
- [brushFillToDeco.ts](file:///d:/code/role-editor-react-rebuild/src/lib/conversion/brushFillToDeco.ts#L337-L447) — `parseHexColor` 與 `convertBrushFillToDecos`

---

## 陣列與常見陷阱

- **陣列與快取設計**：
  - `paletteOptionCache` 最多保留 `512` 個 `PartOption` 且總位元組上限為 `8 MiB`（`8 * 1024 * 1024`）；初次只為單一 `alphaThreshold` 保留原始 `Uint8ClampedArray`，若同一選項以不同門檻再次查詢，會轉為精簡的 `Float64Array`（`buildAlphaPaletteTotals`）並釋放原始像素陣列，每選項最多快取 `4` 個門檻結果。
  - 圖片像素配對使用 `paletteMatches = new Map<number, DecoPaletteEntry>()`，以 24-bit `rgbKey` 作為鍵值快取；同色不透明像素不會重複掃描整個色盤。
  - `visitBrushSamples` 在無 `widePoints` 時預先建立 `xsByColumn` 與 `columnsByRow`，並依 `cellY` 切換快取該列的 `spans` 陣列，以保持與全矩陣掃描完全相同的行優先（row-major）取樣順序。
- **常見陷阱**：
  - **浮點數累進誤差**：`visitBrushSamples` 與 `visitSparseWideBrushSamples` 故意以重複加法 `x += step`、`y += step` 遞進（而非 `start + i * step`），因為改變算術順序會讓邊界取樣點掉入或移出圓形半徑。若 `start + step === start`（步長過小失去精度），`canVisitAxis` 會直接回傳 `false` 並跳過取樣。
  - **負半徑與無效點**：`buildBrushMaskSpatialIndex` 沿用平方距離檢查 `dx*dx + dy*dy <= radius*radius`，故負半徑行為等同於 `Math.abs(point.radius)`；`NaN` 或非有限座標點會被略過。
  - **CORS 與圖集讀取失敗**：`loadImage` 對非 `data:`/`blob:` 來源設定 `crossOrigin = 'anonymous'`，若圖片載入或讀取失敗，`buildDecoPalette` 會靜默跳過該素材而非中斷整批轉換。
  - **幀預算讓步**：`buildDecoPalette` 與 `convertImageFileToDecos` 透過 `createFrameYieldBudget()`（預算 `8 ms`）以 `requestAnimationFrame` 讓出主執行緒，在非瀏覽器或背景分頁環境可能影響耗時。
