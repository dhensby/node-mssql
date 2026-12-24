/**
 * `tediousDriver()` — `Driver` factory for the tedious adapter (ADR-0010).
 *
 * Supports the password credential and every portable Transport field except
 * `serverCertificate`. The other credential kinds, `serverCertificate` and
 * the `native` escape hatch land in later commits; until then they are
 * rejected, never ignored, because ignoring one could connect with weaker
 * security than the caller asked for.
 *
 * Native tedious errors are translated to the core `MssqlError` taxonomy
 * at this port boundary (ADR-0010 / ADR-0017): connect failures map to
 * `ConnectionError` / `CredentialError` via `mapConnectError` (see
 * `errors.ts`), with the native error preserved on `.cause`. Request,
 * transaction, and reset errors are translated in `connection.ts`.
 */

import { Connection as TediousConnection, type ConnectionConfiguration } from 'tedious';
import {
	type Connection,
	CredentialError,
	type Credential,
	type Driver,
	type DriverOptions,
	nextId,
	type Transport,
} from '@tediousjs/mssql-core';
import { TediousConnectionWrapper } from './connection.js';
import { mapConnectError } from './errors.js';

export function tediousDriver(): Driver {
	return {
		name: 'tedious',
		// Type registry will populate when ADR-0019's SqlType<T> system lands.
		types: {},
		async open(opts: DriverOptions): Promise<Connection> {
			// Resolve the id up-front so a connect failure can carry it as
			// `connectionId` on the produced `ConnectionError` (ADR-0016).
			const id = opts.id ?? nextId('conn');
			const config = translateOptions(opts);
			const conn = await openTedious(config, id);
			return new TediousConnectionWrapper(conn, id);
		},
	};
}

// Exported for unit tests; not part of the package's public surface.
export function translateOptions(opts: DriverOptions): ConnectionConfiguration {
	return {
		server: opts.transport.host,
		authentication: translateCredential(opts.credential),
		options: translateTransportOptions(opts.transport),
	};
}

function translateCredential(credential: Credential): NonNullable<ConnectionConfiguration['authentication']> {
	switch (credential.kind) {
		case 'password':
			return {
				type: 'default',
				options: {
					userName: credential.userName,
					password: credential.password,
				},
			};
		case 'integrated':
		case 'accessToken':
		case 'tokenProvider':
		case 'driverNative':
			throw new CredentialError(
				`@tediousjs/mssql-tedious only supports the 'password' credential kind so far, not '${credential.kind}'.`,
			);
	}
}

const UNSUPPORTED_TRANSPORT_FIELDS = ['serverCertificate', 'native'] as const;

function translateTransportOptions(transport: Transport): NonNullable<ConnectionConfiguration['options']> {
	for (const field of UNSUPPORTED_TRANSPORT_FIELDS) {
		if (transport[field] !== undefined) {
			throw new TypeError(`@tediousjs/mssql-tedious does not support the transport field "${field}" yet.`);
		}
	}
	if (transport.port !== undefined && transport.instance !== undefined) {
		throw new TypeError('Set either "port" or "instance" in the transport, not both: an instance name is resolved to its port.');
	}
	const { encrypt } = transport;
	const options: NonNullable<ConnectionConfiguration['options']> = {
		// tedious stops a request after 15 seconds by default. The kernel owns
		// timeouts (ADR-0013), so a query has no limit unless the caller sets one.
		requestTimeout: 0,
	};
	if (transport.port !== undefined) options.port = transport.port;
	if (transport.instance !== undefined) options.instanceName = transport.instance;
	if (transport.database !== undefined) options.database = transport.database;
	if (encrypt !== undefined) {
		options.encrypt = typeof encrypt === 'object' ? (encrypt.strict === true ? 'strict' : true) : encrypt;
	}
	if (transport.trustServerCertificate !== undefined) {
		options.trustServerCertificate = transport.trustServerCertificate;
	}
	if (transport.appName !== undefined) options.appName = transport.appName;
	if (transport.workstationId !== undefined) options.workstationId = transport.workstationId;
	if (transport.applicationIntent !== undefined) {
		options.readOnlyIntent = transport.applicationIntent === 'readOnly';
	}
	if (transport.multiSubnetFailover !== undefined) options.multiSubnetFailover = transport.multiSubnetFailover;
	if (transport.packetSize !== undefined) options.packetSize = transport.packetSize;
	return options;
}

async function openTedious(
	config: ConnectionConfiguration,
	connectionId: string,
): Promise<TediousConnection> {
	const conn = new TediousConnection(config);
	return new Promise<TediousConnection>((resolve, reject) => {
		// `connect(callback)` is the canonical tedious shape — no race
		// between `connect` / `error` event listeners, and the callback
		// fires exactly once. A login failure surfaces as `CredentialError`,
		// any other connect failure as `ConnectionError` (mapConnectError).
		conn.connect((err: Error | undefined) => {
			if (err !== undefined && err !== null) {
				reject(mapConnectError(err, { connectionId }));
				return;
			}
			resolve(conn);
		});
	});
}
