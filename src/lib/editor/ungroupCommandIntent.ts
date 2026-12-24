import type { RoleDocument } from '../../types/role';

const explicitUngroups = new WeakMap<RoleDocument, string>();

export function rememberExplicitUngroup(role: RoleDocument, groupId: string): RoleDocument {
  explicitUngroups.set(role, groupId);
  return role;
}

export function explicitlyUngroupedId(role: RoleDocument): string | undefined {
  return explicitUngroups.get(role);
}

const draggedLayers = new WeakMap<RoleDocument, string>();

export function rememberDraggedLayer(role: RoleDocument, layerId: string): RoleDocument {
  draggedLayers.set(role, layerId);
  return role;
}

export function explicitlyDraggedLayerId(role: RoleDocument): string | undefined {
  return draggedLayers.get(role);
}
