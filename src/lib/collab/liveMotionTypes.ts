import type { CollabCursorPoint, DragPreview } from '../../types/collab';

export interface Motion {
  sequence: number;
  cursor: CollabCursorPoint | null;
  dragPreview: DragPreview | null;
}
