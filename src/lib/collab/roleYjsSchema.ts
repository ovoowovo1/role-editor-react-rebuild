export {
  LOCAL_YJS_ORIGIN,
  Y_ROOT_DECOS,
  Y_ROOT_GROUPS,
  Y_ROOT_META,
  getRoleYRoots,
  isYDocInitialized,
  retainYjsDecorationIds
} from './role-yjs/roots';
export { yDocToRoleDocument } from './role-yjs/read';
export { createRoleProjection } from './role-yjs/projection';
export {
  applyRoleDiffToYDoc,
  applyRolePatchToYDoc,
  replaceYDocFromRole
} from './role-yjs/write';
