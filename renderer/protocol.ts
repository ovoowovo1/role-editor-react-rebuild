export const MAX_RENDER_DIMENSION = 4096;
export const RENDERER_NAME = 'role-editor-react-rebuild' as const;
export const RENDERER_VERSION = 'v1' as const;
export const RENDERER_BROWSER_MODE = 'react-pixi-browser-page' as const;

export const RENDER_MODES = [
  'full',
  'without_head',
  'without_hand',
  'without_foot',
  'without_cape',
  'without_decorations',
  'without_head_layer',
  'only_decorations',
  'only_head'
] as const;

export type RenderMode = (typeof RENDER_MODES)[number];

export const VALID_SCORE_METRICS = [
  'full_role_rgba_mse_alpha_weighted',
  'full_role_alpha_iou',
  'full_role_alpha_mae',
  'foreground_crop_rgb_l1',
  'bbox_center_error',
  'bbox_size_error',
  'fake_part_score'
] as const;

export type ScoreMetricName = (typeof VALID_SCORE_METRICS)[number];

export type EvaluateMethod =
  | 'renderRole'
  | 'renderRoleBatch'
  | 'scoreRole'
  | 'renderAblation'
  | 'getRendererInfo';

export interface RendererInfo {
  ok: true;
  renderer: typeof RENDERER_NAME;
  version: typeof RENDERER_VERSION;
  pixiReady: boolean;
  assetsReady: boolean;
  assetManifestHash: string;
  canvasSize: { width: number; height: number };
  renderMode: typeof RENDERER_BROWSER_MODE;
}

export interface TwroleBrowserRenderer<
  TRenderOptions = unknown,
  TRenderResult = unknown,
  TRenderRoleReq = unknown,
  TRenderRoleRes = unknown,
  TBatchReq = unknown,
  TBatchRes = unknown,
  TScoreReq = unknown,
  TScoreRes = unknown,
  TAblationReq = unknown,
  TAblationRes = unknown
> {
  ready: boolean;
  render(role: unknown, options?: TRenderOptions): Promise<TRenderResult>;
  renderRole(request: TRenderRoleReq): Promise<TRenderRoleRes>;
  renderRoleBatch(request: TBatchReq): Promise<TBatchRes>;
  scoreRole(request: TScoreReq): Promise<TScoreRes>;
  renderAblation(request: TAblationReq): Promise<TAblationRes>;
  getRendererInfo(): RendererInfo;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
