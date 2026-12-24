/**
 * Runtime checks for port inputs that the type system cannot guarantee —
 * JavaScript callers and strings built at runtime.
 *
 * The kernel checks a value where the caller supplies it, before a
 * connection is used. A driver checks again where it writes the value to the
 * wire, so that it is safe on its own. Both use these functions, so every
 * driver accepts and rejects the same input. A failure is a `TypeError`: the
 * caller passed the wrong kind of value (ADR-0017).
 */

import type { IsolationLevel } from './requests.js';

// A parameter name becomes `@<name>` in the generated declaration, so only
// characters that can continue a T-SQL identifier are allowed. The `@` holds
// the first position, so a name may start with a digit or `$`. An allow-list
// is used because a list of forbidden characters is easy to leave incomplete.
// Zero-width joiners are the only invisible characters it accepts: SQL Server
// treats a zero-width space as a separator.
const PARAMETER_NAME = /^(?:[\p{L}\p{N}\p{M}\p{Pc}@#$・･]|\u200C|\u200D)+$/u;

// SQL Server's identifier limit is 128 characters and includes the `@`.
const MAX_PARAMETER_NAME_LENGTH = 127;

// For error messages: `String()` throws on some objects, and a name can be
// arbitrarily long.
function describe(value: unknown): string {
	if (typeof value !== 'string') return `a value of type ${value === null ? 'null' : typeof value}`;
	return JSON.stringify(value.length > 64 ? `${value.slice(0, 64)}…` : value);
}

/**
 * Throw a `TypeError` unless `name` is a valid SQL parameter name, without
 * its leading `@`.
 */
export function assertParameterName(name: unknown): asserts name is string {
	if (
		typeof name !== 'string'
		|| name.length > MAX_PARAMETER_NAME_LENGTH
		|| !PARAMETER_NAME.test(name)
		// Valid in SQL, but drivers keep parameters in plain objects by name.
		|| name === '__proto__'
	) {
		throw new TypeError(
			`Invalid parameter name: ${describe(name)}. A name is 1 to ${MAX_PARAMETER_NAME_LENGTH} `
				+ 'letters, digits or the characters _ @ # $, written without the leading "@".',
		);
	}
}

const ISOLATION_LEVELS: ReadonlySet<unknown> = new Set<IsolationLevel>([
	'read uncommitted',
	'read committed',
	'repeatable read',
	'snapshot',
	'serializable',
]);

/** Throw a `TypeError` unless `level` is one of the {@link IsolationLevel} strings. */
export function assertIsolationLevel(level: unknown): asserts level is IsolationLevel {
	if (!ISOLATION_LEVELS.has(level)) {
		throw new TypeError(
			`Invalid isolation level: ${describe(level)}. Use one of: ${[...ISOLATION_LEVELS].join(', ')}.`,
		);
	}
}
