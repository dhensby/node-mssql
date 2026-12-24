import type { ColumnMetadata } from '../driver/index.js';

/**
 * Set `target[key]` as an own property, whatever the key is.
 *
 * Column and output-parameter names come from the server, so they can be
 * any string. A plain assignment to `__proto__` would replace the object's
 * prototype instead of storing the value.
 */
export function setOwn(target: Record<string, unknown>, key: string, value: unknown): void {
	if (key === '__proto__') {
		Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });
		return;
	}
	target[key] = value;
}

/**
 * Build an object row from a positional tuple and its column metadata. When
 * two columns share a name the last one wins (ADR-0007).
 */
export function shapeRow<T>(
	values: readonly unknown[],
	columns: readonly ColumnMetadata[],
): T {
	const row: Record<string, unknown> = {};
	for (const [i, column] of columns.entries()) {
		setOwn(row, column.name, values[i]);
	}
	return row as T;
}
