export { createRoleProjection } from './role-yjs/projection';
export { yDocToRoleDocument } from './role-yjs/read';
export {
  getRoleYRoots,
  isYDocInitialized,
  LOCAL_YJS_ORIGIN,
  retainYjsDecorationIds,
  Y_ROOT_DECOS,
  Y_ROOT_GROUPS,
  Y_ROOT_META
} from './role-yjs/roots';
export {
  applyRoleDiffToYDoc,
  applyRolePatchToYDoc,
  replaceYDocFromRole
} from './role-yjs/write';
