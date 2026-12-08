import { createHash, timingSafeEqual } from 'crypto';
import { json, type RequestEvent } from '@sveltejs/kit';
import { config } from './config';
import { getClientId, rateLimiter } from './ratelimit';

/** Accepted upload types and the extension used in public URLs [API-2] */
export const API_MIME_TYPES: Record<string, string> = {
	'video/mp4': 'mp4',
	'image/jpeg': 'jpg',
	'image/png': 'png'
};

export const MIN_TOKEN_LENGTH = 32;
export const DEFAULT_TTL_HOURS = 24;
const AUTH_FAILURE_LIMIT = 10;
const AUTH_FAILURE_WINDOW_MS = 60 * 1000;
const SAFE_FILE_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** File ids are used as path segments: only allow the nanoid alphabet [SEC-1] */
export function isSafeFileId(id: string): boolean {
	return SAFE_FILE_ID.test(id);
}

/** JSON error body shared by the v1 routes [API-2] */
export function apiError(status: number, message: string, headers?: Record<string, string>) {
	return json({ error: message }, { status, headers });
}

/** Constant-time comparison; hashing first makes both buffers the same length [API-1] */
export function tokensMatch(provided: string, expected: string): boolean {
	const a = createHash('sha256').update(provided).digest();
	const b = createHash('sha256').update(expected).digest();
	return timingSafeEqual(a, b);
}

/**
 * Check the Bearer token of a v1 request [API-1].
 * Returns null when authorized, otherwise the error response to send.
 */
export function authorizeApiRequest(
	event: RequestEvent,
	expectedToken: string = config.api.uploadToken
): Response | null {
	if (expectedToken.length < MIN_TOKEN_LENGTH) {
		return apiError(
			503,
			`API upload disabled: API_UPLOAD_TOKEN is not set or shorter than ${MIN_TOKEN_LENGTH} characters`
		);
	}

	const key = `apiauth:${getClientId(event)}`;
	if (rateLimiter.isBlocked(key, AUTH_FAILURE_LIMIT)) {
		return apiError(429, 'Too many failed authentication attempts. Please try again later.');
	}

	const header = event.request.headers.get('authorization') ?? '';
	const match = /^Bearer\s+(\S+)\s*$/.exec(header);
	if (match && tokensMatch(match[1], expectedToken)) {
		return null;
	}

	rateLimiter.check(key, AUTH_FAILURE_LIMIT, AUTH_FAILURE_WINDOW_MS);
	return apiError(401, 'Missing or invalid API token', { 'WWW-Authenticate': 'Bearer' });
}

/**
 * Parse a ttl such as "24h" or "90m" into milliseconds [API-2].
 * Returns null when malformed or outside [1 h, maxHours].
 */
export function parseTtl(value: string | null, maxHours: number): number | null {
	if (value === null || value === '') {
		return Math.min(DEFAULT_TTL_HOURS, maxHours) * 60 * 60 * 1000;
	}
	const match = /^(\d{1,6})([mh])$/.exec(value);
	if (!match) return null;
	const minutes = Number(match[1]) * (match[2] === 'h' ? 60 : 1);
	if (minutes < 60 || minutes > maxHours * 60) return null;
	return minutes * 60 * 1000;
}

export interface ByteRange {
	start: number;
	end: number;
}

/**
 * Parse a single-range Range header [API-3].
 * Returns null to serve the whole file (no header, or a form we do not handle such as
 * multiple ranges), 'unsatisfiable' for a 416, or the inclusive byte range.
 */
export function parseRange(
	header: string | null,
	size: number
): ByteRange | 'unsatisfiable' | null {
	if (!header) return null;
	const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
	if (!match) return null;
	const [, startText, endText] = match;
	if (startText === '' && endText === '') return null;

	if (startText === '') {
		// Suffix range: the last N bytes
		const length = Number(endText);
		if (length === 0 || size === 0) return 'unsatisfiable';
		return { start: Math.max(0, size - length), end: size - 1 };
	}

	const start = Number(startText);
	if (endText !== '' && Number(endText) < start) return null; // Invalid range: ignore header
	if (start >= size) return 'unsatisfiable';
	const end = endText === '' ? size - 1 : Math.min(Number(endText), size - 1);
	return { start, end };
}

/** Inline disposition with an ASCII fallback and the UTF-8 name (RFC 6266/5987) [API-3] */
export function contentDisposition(fileName: string): string {
	const ascii = fileName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
	const encoded = encodeURIComponent(fileName).replace(
		/['()*]/g,
		(c) => '%' + c.charCodeAt(0).toString(16).toUpperCase()
	);
	return `inline; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}
