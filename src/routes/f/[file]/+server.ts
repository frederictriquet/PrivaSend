import type { RequestHandler } from './$types';
import { createReadStream, statSync } from 'fs';
import { Readable } from 'stream';
import { database } from '$lib/server/database';
import { storage } from '$lib/server/storage';
import { AuditService } from '$lib/server/audit';
import { API_MIME_TYPES, apiError, contentDisposition, parseRange } from '$lib/server/apiv1';

const FILE_PARAM = /^([A-Za-z0-9_-]{1,64})\.(mp4|jpg|png)$/;

/**
 * Raw public download for scripted consumers (Instagram fetcher) [API-3]
 * GET|HEAD /f/<token>.<ext> - never an HTML page, no per-request rate limit
 */
export const GET: RequestHandler = async (event) => {
	const { params, request } = event;

	const match = FILE_PARAM.exec(params.file);
	if (!match) return apiError(404, 'Not found');
	const [, token, extension] = match;

	const link = database.getShareLink(token);
	if (!link || link.sourceType !== 'upload') return apiError(404, 'Not found');
	if (!database.isLinkValid(link)) return apiError(410, 'Link has expired');

	const metadata = await storage.getMetadata(link.fileId);
	if (
		!metadata ||
		!storage.fileExists(link.fileId) ||
		API_MIME_TYPES[metadata.mimeType] !== extension
	) {
		return apiError(404, 'Not found');
	}

	const size = statSync(metadata.path).size;
	const range = parseRange(request.headers.get('range'), size);
	if (range === 'unsatisfiable') {
		return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
	}

	const isHead = request.method === 'HEAD';

	// One download per read, not one per range request; HEAD is never counted
	if (!isHead && (range === null || range.start === 0)) {
		database.incrementDownloadCount(token);
		AuditService.logDownload(
			'read',
			'success',
			token,
			event.getClientAddress(),
			request.headers.get('user-agent') ?? undefined,
			{ fileName: metadata.originalName, via: 'raw' }
		);
	}

	const headers: Record<string, string> = {
		'Content-Type': metadata.mimeType,
		'Accept-Ranges': 'bytes',
		'Content-Disposition': contentDisposition(metadata.originalName),
		'Cache-Control': 'no-cache'
	};

	const start = range ? range.start : 0;
	const end = range ? range.end : size - 1;
	headers['Content-Length'] = String(size === 0 ? 0 : end - start + 1);
	if (range) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
	const status = range ? 206 : 200;

	if (isHead || size === 0) {
		return new Response(null, { status, headers });
	}

	const stream = createReadStream(metadata.path, { start, end });
	return new Response(Readable.toWeb(stream) as ReadableStream, { status, headers });
};
