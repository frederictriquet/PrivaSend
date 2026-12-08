import { describe, it, expect } from 'vitest';
import type { RequestEvent } from '@sveltejs/kit';
import {
	authorizeApiRequest,
	contentDisposition,
	isSafeFileId,
	parseRange,
	parseTtl,
	tokensMatch
} from '$lib/server/apiv1';
import { storage, FileTooLargeError } from '$lib/server/storage';
import { existsSync } from 'fs';

const TOKEN = 'a'.repeat(64);
let ipCounter = 0;

function makeEvent(authorization?: string, ip = `10.0.0.${++ipCounter}`): RequestEvent {
	const headers = new Headers({ 'x-forwarded-for': ip });
	if (authorization !== undefined) headers.set('authorization', authorization);
	return {
		request: new Request('http://localhost/api/v1/files', { method: 'PUT', headers }),
		getClientAddress: () => ip
	} as unknown as RequestEvent;
}

function bodyOf(bytes: number): ReadableStream<Uint8Array> {
	return new ReadableStream({
		start(controller) {
			controller.enqueue(new Uint8Array(bytes).fill(1));
			controller.close();
		}
	});
}

describe('API v1 authentication [API-1]', () => {
	it('accepts the exact Bearer token', () => {
		expect(authorizeApiRequest(makeEvent(`Bearer ${TOKEN}`), TOKEN)).toBeNull();
	});

	it('rejects a missing header with 401', async () => {
		const res = authorizeApiRequest(makeEvent(), TOKEN);
		expect(res?.status).toBe(401);
		expect(await res?.json()).toEqual({ error: 'Missing or invalid API token' });
	});

	it('rejects a wrong token, another scheme and a token prefix', () => {
		for (const header of [
			'Bearer wrong',
			`Basic ${TOKEN}`,
			`Bearer ${TOKEN.slice(0, 63)}`,
			`Bearer ${TOKEN}x`,
			TOKEN
		]) {
			expect(authorizeApiRequest(makeEvent(header), TOKEN)?.status).toBe(401);
		}
	});

	it('is disabled (503) when the server token is unset or too short', () => {
		expect(authorizeApiRequest(makeEvent('Bearer '), '')?.status).toBe(503);
		const short = 'b'.repeat(31);
		expect(authorizeApiRequest(makeEvent(`Bearer ${short}`), short)?.status).toBe(503);
	});

	it('blocks a client after 10 failures, even with the right token', () => {
		const ip = '192.0.2.77';
		for (let i = 0; i < 10; i++) {
			expect(authorizeApiRequest(makeEvent('Bearer nope', ip), TOKEN)?.status).toBe(401);
		}
		expect(authorizeApiRequest(makeEvent(`Bearer ${TOKEN}`, ip), TOKEN)?.status).toBe(429);
		// Other clients are not affected
		expect(authorizeApiRequest(makeEvent(`Bearer ${TOKEN}`), TOKEN)).toBeNull();
	});

	it('compares tokens of different lengths without throwing', () => {
		expect(tokensMatch('short', TOKEN)).toBe(false);
		expect(tokensMatch(TOKEN, TOKEN)).toBe(true);
	});
});

describe('parseTtl [API-2]', () => {
	const hour = 60 * 60 * 1000;
	it('defaults to 24h', () => {
		expect(parseTtl(null, 72)).toBe(24 * hour);
		expect(parseTtl('', 72)).toBe(24 * hour);
	});
	it('accepts hours and minutes within [1h, max]', () => {
		expect(parseTtl('1h', 72)).toBe(hour);
		expect(parseTtl('72h', 72)).toBe(72 * hour);
		expect(parseTtl('90m', 72)).toBe(1.5 * hour);
	});
	it('rejects out of range or malformed values', () => {
		for (const v of ['59m', '0h', '73h', '24', '24H', '1d', '-1h', '1.5h', ' 24h']) {
			expect(parseTtl(v, 72)).toBeNull();
		}
	});
});

describe('parseRange [API-3]', () => {
	it('handles start-end, open and suffix ranges', () => {
		expect(parseRange('bytes=0-2047', 10000)).toEqual({ start: 0, end: 2047 });
		expect(parseRange('bytes=500-', 1000)).toEqual({ start: 500, end: 999 });
		expect(parseRange('bytes=-100', 1000)).toEqual({ start: 900, end: 999 });
		expect(parseRange('bytes=-5000', 1000)).toEqual({ start: 0, end: 999 });
		expect(parseRange('bytes=0-99999', 1000)).toEqual({ start: 0, end: 999 });
	});
	it('reports unsatisfiable ranges', () => {
		expect(parseRange('bytes=1000-', 1000)).toBe('unsatisfiable');
		expect(parseRange('bytes=-0', 1000)).toBe('unsatisfiable');
	});
	it('ignores absent, invalid or multi-range headers', () => {
		expect(parseRange(null, 1000)).toBeNull();
		expect(parseRange('bytes=5-1', 1000)).toBeNull();
		expect(parseRange('bytes=0-1,5-6', 1000)).toBeNull();
		expect(parseRange('items=0-1', 1000)).toBeNull();
	});
});

describe('contentDisposition [API-3]', () => {
	it('keeps an ASCII fallback and the UTF-8 name', () => {
		expect(contentDisposition("Lewy - Aggar'é.mp4")).toBe(
			"inline; filename=\"Lewy - Aggar'_.mp4\"; filename*=UTF-8''Lewy%20-%20Aggar%27%C3%A9.mp4"
		);
	});
});

describe('file id validation [SEC-1]', () => {
	it('accepts nanoid ids and rejects path tricks', () => {
		expect(isSafeFileId('V1StGXR8_Z5jdHi6B-myT')).toBe(true);
		for (const id of ['', '../x', '..', 'a/b', 'a\\b', 'a.b', 'x'.repeat(65)]) {
			expect(isSafeFileId(id)).toBe(false);
		}
	});

	it('storage refuses unsafe ids for chunks', async () => {
		await expect(storage.saveChunk('../../escape', new ArrayBuffer(1), 0)).rejects.toThrow(
			'Invalid file ID'
		);
		await expect(
			storage.finalizeChunkedUpload('../escape', 1, 'a.mp4', 'video/mp4')
		).rejects.toThrow('Invalid file ID');
		expect(await storage.getMetadata('../metadata/x')).toBeNull();
		expect(storage.fileExists('../storage')).toBe(false);
	});
});

describe('storage.saveStream [API-2]', () => {
	it('writes the body and the given expiry', async () => {
		const expiresAt = new Date(Date.now() + 3600_000);
		const meta = await storage.saveStream(bodyOf(1234), 'clip.mp4', 'video/mp4', expiresAt, 10_000);
		expect(meta.size).toBe(1234);
		expect(meta.expiresAt).toEqual(expiresAt);
		expect(existsSync(meta.path)).toBe(true);
		await storage.deleteFile(meta.id);
		expect(existsSync(meta.path)).toBe(false);
	});

	it('rejects a body over the limit and leaves nothing on disk', async () => {
		const before = (await storage.getAllMetadata()).length;
		await expect(
			storage.saveStream(bodyOf(2048), 'big.mp4', 'video/mp4', new Date(), 1024)
		).rejects.toBeInstanceOf(FileTooLargeError);
		expect((await storage.getAllMetadata()).length).toBe(before);
	});
});
