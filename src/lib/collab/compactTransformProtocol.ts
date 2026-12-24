// Live presence only. These flags do not change the persistent CRDT schema.
export const COMPACT_TRANSFORM_FLAGS = 28;
export const LIVE_MOTION_LIMIT = 1_048_576;
export const MIN_COMPACT_TRANSFORM_ITEMS = 32;

export function isCompactTransformFlags(flags: number): boolean {
	return (
		flags === COMPACT_TRANSFORM_FLAGS || flags === COMPACT_TRANSFORM_FLAGS + 1
	);
}
