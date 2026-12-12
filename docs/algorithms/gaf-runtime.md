# GAF Runtime 演算法

## 目的

把 `.gaf` 動畫資產轉成瀏覽器可預覽的資料與 Pixi 顯示物件，分兩段：

1. **建置期**：`generateGafManifest.mjs` 解析 GAF 二進位，輸出輕量 metadata 與延後載入的 runtime manifest。runtime 以「共享矩陣表 + 緊湊陣列」儲存每幀 instance，縮小 JSON。
2. **執行期**：`GafMovieClip` 依 `gotoAndStop(frame)` 解碼該幀、依 zIndex 排序後建立 Pixi `Sprite` / 巢狀 `GafMovieClip`。`ActorClip` 再把身體、手、腳、頭、披風與武器組成角色階層。

## 輸入 / 輸出

| 階段 | 輸入 | 輸出 |
| --- | --- | --- |
| 建置 | `public/assets/gaf/{decorations,twactor,twassests}.gaf`（可為 ZIP 容器）與對應 `.png`；缺檔或 `SKIP_GAF_GENERATE=1` 時用 `scripts/gafManifest.fallback.json` | `src/generated/gafManifest.json`（metadata）、`gafRuntimeManifest.json`（啟動用）、`gafWeaponRuntimeManifest.json`（武器，延後載入）、`gafDecorationRuntimeManifest.json`（decoration，格式不變） |
| 解碼 | `GafRuntimeManifest`、`GafTimeline`、幀編號字串 | `GafFrameInstanceSerialized[]`（`objectId, zIndex, alpha, maskId, colorTransform, matrix`） |
| 渲染 | manifest、timeline id 或 linkage、texture URL、選項 | Pixi `Container`（`GafMovieClip`）；或 `resolveGafFrameOneDisplayList` 回傳的 renderer-neutral `GafTextureDisplayItem[]` |

## 流程

### 建置期

```mermaid
flowchart TD
  A["main()"] --> B{"SKIP_GAF_GENERATE=1<br/>或缺 .gaf?"}
  B -- "是" --> F["copyFallback: 讀 fallback JSON"]
  B -- "否" --> C["loadGafPayload (ZIP 取最大 .bin)"]
  C --> D["parseGafBinary + extract*Slice/Runtime"]
  D --> E["validateAtlasAgainstPng (PNG 存在時)"]
  E --> G["writeGeneratedManifests"]
  F --> G
  G --> H["splitGafManifestPayload → metadata / runtime"]
  H --> I["packGafRuntimeManifest: frames → packedFrames + matrixPool"]
  I --> J["encodeActorFloat32MatrixPool (僅 actor, 可精確表示時)"]
  J --> K["splitPackedWeaponRuntime: assetsRuntime 另存為 weapon JSON"]
  K --> L["writeIfChanged 寫出 4 個 JSON"]
```

### 執行期：一幀的渲染

```mermaid
flowchart TD
  A["gotoAndStop(frame | label)"] --> B["_resolveFrame: label→sequence.startFrame"]
  B --> C["_clampNumericFrame: 1..framesCount"]
  C --> D["_renderTimelineFrame: 先銷毀舊子物件"]
  D --> E{"frameOneDisplayList 且 frame=1?"}
  E -- "是" --> F["resolveGafFrameOneGeometry → 逐項 Sprite"]
  E -- "否" --> G["gafFrameInstances 解碼 (有快取)"]
  G --> H["timelineRenderOrder: zIndex 排序 (WeakMap 快取)"]
  H --> I{"animationObject 類型"}
  I -- "texture" --> J["Sprite: world = instance ∘ pivot"]
  I -- "timeline" --> K["new GafMovieClip 遞迴 + gotoAndStop(_nestedFrameForChild)"]
  I -- "mask / 缺資料" --> L["略過"]
```

## 關鍵公式 / 複雜度

**緊湊編碼**（`packRuntime`）：每個 instance 存成 `[objectId, zIndex, alpha, matrixIndex]`；有 `colorTransform` 時追加 `maskId ?? null, colorTransform`；只有 `maskId` 時追加 `maskId`。矩陣以 `JSON.stringify([a,b,c,d,tx,ty])` 為 key 去重，進 `matrixPool`。對 actor，若所有值滿足 `Math.fround(v) === v`，改存為 Float32 little-endian 的 base64（`matrixPoolFloat32LE`），每個矩陣 24 bytes（`BYTES_PER_PACKED_MATRIX`）；否則維持 JSON。

**解碼**（`gafFrameInstances`）：依矩陣索引讀取；Float32 路徑 `offset = index × 24`。結果以 `WeakMap<manifest> → WeakMap<timeline> → Map<frame>` 快取，每幀只解碼一次。池長度不是 24 的倍數會丟錯。

**元素 pivot 矩陣**（`elementPivotMatrix`，|scale| ≤ 1e-8 時視為 1）：

$$M_{pivot} = \begin{pmatrix} 1/s_x & 0 & -p_x/s_x \\ 0 & 1/s_y & -p_y/s_y \end{pmatrix}$$

**texture 世界矩陣**：`world = instanceMatrix ∘ pivot`（Pixi：`world.copyFrom(pivot); world.prepend(instance)`）。`timelineScale ≠ 1` 時只縮放 instance 的 `tx, ty`，不縮放 a/b/c/d。

**矩陣相乘**（`multiplyGafMatrices(left, right)`，先 right 後 left）：

$$a=l_a r_a + l_c r_b,\; b=l_b r_a + l_d r_b,\; c=l_a r_c + l_c r_d,\; d=l_b r_c + l_d r_d$$
$$t_x = l_a r_{tx} + l_c r_{ty} + l_{tx},\; t_y = l_b r_{tx} + l_d r_{ty} + l_{ty}$$

**Display list 累積**：alpha 沿巢狀層級相乘（每層 `clamp01`）；矩陣為 `parentMatrix ∘ localMatrix`；子 timeline 的容器矩陣不乘 `timelineScale`。

**巢狀幀選擇**（`nestedTimelineFrame`）：`current` → 目前幀；`first` → 1；`sequence-relative` → `currentFrame − activeSequence.startFrame + 1`（無作用中 sequence 時退回 current）。

**複雜度**：令某幀 instance 數為 n。排序 O(n log n)，但已排序時只做 O(n) 檢查，且結果被快取。`resolveGafFrameOneDisplayList` 每個 timeline 層級都重新排序；總成本約為展開後所有 instance 的 Σ O(nₖ log nₖ)，深度上限 `maxDepth`（預設 64），並以 `activeTimelineIds` 擋循環引用。

## 對應檔案

- 解碼與緊湊格式讀取：[gafFrameInstances.ts](file:///d:/code/role-editor-react-rebuild/src/lib/runtime/gafFrameInstances.ts#L12-L81)
- Pixi 渲染、frame 解析、巢狀幀：[gafMovieClip.ts](file:///d:/code/role-editor-react-rebuild/src/lib/runtime/gafMovieClip.ts#L176-L428)（排序快取 [L22-L41](file:///d:/code/role-editor-react-rebuild/src/lib/runtime/gafMovieClip.ts#L22-L41)；pivot/world 矩陣 [L94-L109](file:///d:/code/role-editor-react-rebuild/src/lib/runtime/gafMovieClip.ts#L94-L109)）
- renderer-neutral 第一幀 display list：[gafFrameDisplayList.ts](file:///d:/code/role-editor-react-rebuild/src/lib/runtime/gafFrameDisplayList.ts#L59-L202)
- 角色階層與武器 clip：[actorClip.ts](file:///d:/code/role-editor-react-rebuild/src/lib/runtime/actorClip.ts#L317-L482)
- 建置腳本：[generateGafManifest.mjs](file:///d:/code/role-editor-react-rebuild/scripts/generateGafManifest.mjs#L60-L196)
- 打包/編碼：[gafRuntimePacking.mjs](file:///d:/code/role-editor-react-rebuild/scripts/lib/gafRuntimePacking.mjs#L5-L83)
- 文件說明：[README.md GAF Assets](file:///d:/code/role-editor-react-rebuild/README.md#L120-L153)

## ActorClip 組裝重點

- 階層：`footContainer`（左右腳 slot）→ `capeClip.container` → `body`（`actor01_body`，`dedupeNamedParts: true`、`nestedTimelineFrame: 'sequence-relative'`）。手與頭掛到 body 動畫中具名的 `rightHand / leftHand / headClip` 節點（來源為 `namedParts`，由 `_assignNamedChild` 指派為 Container 屬性）。
- `setBodyFrame`：先 `detachBodyParts` → `body.gotoAndStop` → `attachBodyParts` → `attachWeaponParts`，因為換幀會銷毀並重建子物件。
- 武器：依 label 去掉 `IDLE_/FIRE_/RELOAD_` 前綴後，用 `WEAPON_PREVIEW_CONFIGS` 的 `frameName` 前綴比對；名稱以 `weaponReload` / `weapon` 開頭的子節點各自掛 clip。優先序為 assets（武器 runtime）再 actor，除非 config 指定 `'actor'`。`actorAnimationUsesWeaponAtlas` 用來判斷是否需要載入武器圖集。
- 披風位置：`syncCapeToHead` 把頭部容器原點轉成 ActorClip 座標後寫入披風 position。

## 陣列與常見陷阱

- **packed instance 長度可變**：索引 4、5 是選用欄位；只有 `maskId` 時長度為 5，有 `colorTransform` 時長度為 6，且 `maskId` 以 `null` 補位。新增欄位時須同步改 `packRuntime` 與 `gafFrameInstances` 的解構。
- **Float32 池只套用在 actor**：`encodeActorFloat32MatrixPool` 只處理 `actorRuntime`；decoration/assets 仍是 JSON `matrixPool`。任一值無法被 float32 精確表示就整個退回 JSON。`-0` 會被寫成 `0`。
- **幀編號是字串 key**：`packedFrames` 以字串為 key，並用 `hasOwnProperty` 判斷；`gafFrameInstances` 對缺幀、空陣列或缺矩陣池都回傳共享的空陣列，呼叫端不得修改。
- **排序是 zIndex 升冪**：display list 以 zIndex 再以來源順序打破平手（穩定）；`GafMovieClip` 的 `toSorted` 同樣穩定。快取以 frame 陣列物件為 key，不可就地修改 manifest。
- **frame 夾取**：非數字或 ≤ 0 → 1；其餘四捨五入後夾在 `[1, framesCount]`。字串 frame 若不是 sequence label 則 `Number(frame)`，可能得到 NaN → 1。
- **`play()` / `stop()` 是空操作**，`gotoAndPlay` 等同 `gotoAndStop`；沒有時間推進。
- **`frameOneDisplayList` 實際走 `resolveGafFrameOneGeometry`**（`gafFrameOneGeometry.ts`），而非 `resolveGafFrameOneDisplayList`；後者目前在 `gafMovieClip.ts` 中沒有被引用（以 import 為依據，兩者語意相近但勿假設等價）。另外該路徑只在 `currentFrame === 1` 時啟用，且不套用 `hiddenNamedParts` / `dedupeNamedParts` 等過濾。
- **mask 物件被略過**：`animationObject.mask` 為真時不渲染（兩條路徑一致）；`maskId` 僅被保留在 display item 中。
- **紋理失敗**：`failedTextures` 含該 texture URL 時整個 clip 不畫；`_makeTextureSprite` 例外會回傳 null 而非丟出。
- **巢狀 clip 的選項傳遞**：子 `GafMovieClip` 不繼承 `alphaMask`，也不繼承 `frameOneDisplayList`（建構時未傳入）。
- **fallback manifest**：沒有 `.gaf` 檔時建置不會失敗但資料來自 fallback；若 fallback 檔也不存在才會丟錯。
- **`ActorHead.setDisguise`** 會隱藏原 clip（`visible = false`），`removeDisguise` 才還原。
