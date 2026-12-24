import type { EventEmitter } from 'node:events';
import type { MssqlError } from '../errors/index.js';
import type {
	BulkOptions,
	BulkResult,
	ExecuteRequest,
	PrepareRequest,
	PreparedHandle,
	TxOptions,
} from './requests.js';
import type { ResultEvent } from './result-event.js';

export type ConnectionCloseReason = 'user' | 'remote' | 'error' | 'reset';

export interface ConnectionClosePayload {
	readonly reason: ConnectionCloseReason
	readonly error?: MssqlError
}

export interface ConnectionEvents {
	close: [ConnectionClosePayload]
}

export interface Connection extends EventEmitter<ConnectionEvents> {
	readonly id: string
	/**
	 * Whether the session has an open transaction, as the server last reported
	 * it. It must follow changes that no port call asked for: the server rolls
	 * a transaction back by itself after some errors, and SQL text can contain
	 * `COMMIT` or `ROLLBACK`. The kernel reads it between requests, so that it
	 * never sends a transaction's next query in autocommit mode.
	 */
	readonly inTransaction: boolean
	execute(req: ExecuteRequest, signal?: AbortSignal): AsyncIterable<ResultEvent>
	beginTransaction(opts?: TxOptions): Promise<void>
	commit(): Promise<void>
	rollback(): Promise<void>
	savepoint(name: string): Promise<void>
	rollbackToSavepoint(name: string): Promise<void>
	prepare(req: PrepareRequest): Promise<PreparedHandle>
	bulkLoad(opts: BulkOptions): Promise<BulkResult>
	reset(): Promise<void>
	ping(): Promise<void>
	close(): Promise<void>
}
