export const MAX_RENDER_DIMENSION = 4096;
export const RENDERER_NAME = 'role-editor-react-rebuild';
export const RENDERER_VERSION = 'v1';
export const RENDERER_BROWSER_MODE = 'react-pixi-browser-page';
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
];
export const VALID_SCORE_METRICS = [
    'full_role_rgba_mse_alpha_weighted',
    'full_role_alpha_iou',
    'full_role_alpha_mae',
    'foreground_crop_rgb_l1',
    'bbox_center_error',
    'bbox_size_error',
    'fake_part_score'
];
export function errorMessage(error) {
    return error instanceof Error ? error.message : String(error);
}
