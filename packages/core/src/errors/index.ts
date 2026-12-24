export { MssqlError, type MssqlErrorOptions } from './base.js';
export { ConnectionError, CredentialError } from './connection.js';
export {
	QueryError,
	type QueryErrorOptions,
	ConstraintError,
	type ConstraintErrorOptions,
	type ServerErrorDetails,
	type ConstraintKind,
	constraintKindFromNumber,
	MultipleRowsetsError,
} from './query.js';
export { TransactionError } from './transaction.js';
export {
	PoolError,
	PoolClosedError,
	type PoolClosedErrorOptions,
	type PoolClosedState,
} from './pool.js';
export {
	ClientClosedError,
	type ClientClosedErrorOptions,
	ClientNotConnectedError,
} from './client.js';
export { StateError } from './state.js';
export {
	AbortError,
	TimeoutError,
	abortErrorFromSignal,
	type AbortErrorOptions,
	type AbortPhase,
} from './abort.js';
export { DriverError } from './driver.js';
