import {
	COMPACT_TRANSFORM_FLAGS,
	LIVE_MOTION_LIMIT,
	MIN_COMPACT_TRANSFORM_ITEMS,
} from "./compactTransformProtocol";
import * as enc from "lib0/encoding";
import * as dec from "lib0/decoding";
import type { Motion } from "./livePresence";
const fields = ["x", "y", "rotation", "scaleX", "scaleY"] as const;
const field = (
	item: NonNullable<Motion["dragPreview"]>["items"][number],
	f: number,
) => item[fields[f]] ?? (f >= 3 ? 1 : 0);
function prefixFor(items: NonNullable<Motion["dragPreview"]>["items"]) {
	const id = items[0].id;
	let n = 0;
	while (n < id.length && id.charCodeAt(n) < 128) n++;
	for (let i = 1; i < items.length && n > 0; i++) {
		const other = items[i].id;
		let j = 0;
		while (j < n && id[j] === other[j]) j++;
		n = j;
	}
	return id.slice(0, n);
}
export function encodeCompact(client: number, motion: Motion) {
	const { sequence, cursor, dragPreview: drag } = motion;
	if (!drag?.transform || drag.items.length < MIN_COMPACT_TRANSFORM_ITEMS)
		return null;
	const items = drag.items,
		first = items[0];
	let mask = 31;
	for (let i = 1; i < items.length && mask; i++)
		for (let f = 0; f < 5; f++)
			if (mask & (1 << f) && !Object.is(field(items[i], f), field(first, f)))
				mask &= ~(1 << f);
	const prefix = prefixFor(items);
	// Prefix is ASCII, so slicing it saves exactly prefix.length UTF-8 bytes per item.
	const commonCount = fields.reduce(
		(n, _, i) => n + Number((mask & (1 << i)) !== 0),
		0,
	);
	const varUintBytes = (n: number) =>
		n < 128 ? 1 : n < 16384 ? 2 : n < 2097152 ? 3 : 4;
	const minimumSaving =
		(items.length - 1) * (prefix.length + 8 * commonCount) -
		1 -
		varUintBytes(prefix.length);
	if (minimumSaving < 32) return null;
	const e = enc.createEncoder();
	enc.writeUint8(e, 3);
	enc.writeVarUint(e, client);
	enc.writeVarUint(e, sequence);
	enc.writeUint8(e, COMPACT_TRANSFORM_FLAGS + Number(Boolean(cursor)));
	if (cursor) {
		enc.writeFloat64(e, cursor.x);
		enc.writeFloat64(e, cursor.y);
	}
	enc.writeVarString(e, drag.dragId);
	enc.writeFloat64(e, drag.dx);
	enc.writeFloat64(e, drag.dy);
	enc.writeVarUint(e, items.length);
	enc.writeUint8(e, mask);
	enc.writeVarString(e, prefix);
	for (let f = 0; f < 5; f++)
		if (mask & (1 << f)) enc.writeFloat64(e, field(first, f));
	for (const item of items) {
		enc.writeVarString(e, item.id.slice(prefix.length));
		for (let f = 0; f < 5; f++)
			if (!(mask & (1 << f))) enc.writeFloat64(e, field(item, f));
	}
	return enc.toUint8Array(e);
}

export function decodeCompactTransform(d: dec.Decoder, flags: number) {
	const val = () => {
		const x = dec.readFloat64(d);
		if (!Number.isFinite(x)) throw new Error("Invalid coordinate");
		return x;
	};
	const cursor = (flags & 1) !== 0 ? { x: val(), y: val() } : null;
	const dragId = dec.readVarString(d),
		dx = val(),
		dy = val(),
		count = dec.readVarUint(d);
	const mask = dec.readUint8(d),
		prefix = dec.readVarString(d);
	if (
		mask > 31 ||
		/[^\x00-\x7f]/.test(prefix) ||
		count < MIN_COMPACT_TRANSFORM_ITEMS ||
		count > Math.floor(LIVE_MOTION_LIMIT / (41 + prefix.length))
	)
		return;
	const common = fields.map((_, f) => (mask & (1 << f) ? val() : undefined));
	const items: {
		id: string;
		x: number;
		y: number;
		rotation: number;
		scaleX: number;
		scaleY: number;
	}[] = [];
	for (let i = 0; i < count; i++) {
		const id = prefix + dec.readVarString(d);
		const item = { id, x: 0, y: 0, rotation: 0, scaleX: 1, scaleY: 1 };
		for (let f = 0; f < 5; f++) item[fields[f]] = common[f] ?? val();
		items.push(item);
	}
	if (dec.hasContent(d)) return;
	return {
		cursor,
		dragPreview: { dragId, dx, dy, transform: true as const, items },
	};
}
