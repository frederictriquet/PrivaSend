import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { nanoid } from 'nanoid';
import { config } from '$lib/server/config';
import { database } from '$lib/server/database';
import { storage, FileTooLargeError } from '$lib/server/storage';
import { sanitizeFilename } from '$lib/server/security';
import { checkRateLimit } from '$lib/server/ratelimit';
import { AuditService } from '$lib/server/audit';
import { API_MIME_TYPES, apiError, authorizeApiRequest, parseTtl } from '$lib/server/apiv1';

/**
 * Scripted upload: raw body, Bearer token, short ttl [API-2]
 * PUT /api/v1/files?name=<name>&ttl=<ttl>
 */
export const PUT: RequestHandler = async (event) => {
	const { request, url } = event;

	const denied = authorizeApiRequest(event);
	if (denied) return denied;

	if (!config.upload.enabled) {
		return apiError(403, 'File upload is disabled on this server');
	}

	if (!checkRateLimit(event, 'upload').allowed) {
		return apiError(429, 'Too many upload requests. Please try again later.');
	}

	const rawName = url.searchParams.get('name');
	if (!rawName) {
		return apiError(400, 'Query parameter "name" is required');
	}
	const fileName = sanitizeFilename(rawName);

	const contentType = (request.headers.get('content-type') ?? '')
		.split(';')[0]
		.trim()
		.toLowerCase();
	const extension = API_MIME_TYPES[contentType];
	if (!extension) {
		return apiError(
			415,
			`Unsupported Content-Type "${contentType}". Allowed: ${Object.keys(API_MIME_TYPES).join(', ')}`
		);
	}

	const ttlMs = parseTtl(url.searchParams.get('ttl'), config.api.maxTtlHours);
	if (ttlMs === null) {
		return apiError(400, `Invalid ttl. Use 1h to ${config.api.maxTtlHours}h, e.g. ttl=24h`);
	}

	const maxSize = config.storage.maxFileSize;
	const declaredSize = Number(request.headers.get('content-length'));
	if (declaredSize > maxSize) {
		return apiError(413, `File exceeds maximum allowed size of ${maxSize} bytes`);
	}

	if (!request.body) {
		return apiError(400, 'Request body is empty');
	}

	const expiresAt = new Date(Date.now() + ttlMs);
	let metadata;
	try {
		metadata = await storage.saveStream(request.body, fileName, contentType, expiresAt, maxSize);
	} catch (err) {
		// adapter-node aborts the body with status 413 past BODY_SIZE_LIMIT
		const status = (err as { status?: number }).status;
		if (err instanceof FileTooLargeError || status === 413) {
			return apiError(413, err instanceof Error ? err.message : 'File too large');
		}
		console.error('API upload error:', err);
		return apiError(500, `Upload failed: ${err instanceof Error ? err.message : String(err)}`);
	}

	if (metadata.size === 0) {
		await storage.deleteFile(metadata.id);
		return apiError(400, 'Request body is empty');
	}

	const token = nanoid(config.links.tokenLength);
	database.createShareLink(token, metadata.id, expiresAt);

	AuditService.logUpload(
		'create',
		'success',
		metadata.id,
		event.getClientAddress(),
		request.headers.get('user-agent') ?? undefined,
		{ fileName, fileSize: metadata.size, via: 'api-v1' }
	);

	return json(
		{
			id: metadata.id,
			url: `${url.origin}/f/${token}.${extension}`,
			size: metadata.size,
			contentType,
			expiresAt: expiresAt.toISOString()
		},
		{ status: 201 }
	);
};
