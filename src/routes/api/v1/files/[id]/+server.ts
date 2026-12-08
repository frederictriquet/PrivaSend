import type { RequestHandler } from './$types';
import { database } from '$lib/server/database';
import { storage } from '$lib/server/storage';
import { AuditService } from '$lib/server/audit';
import { apiError, authorizeApiRequest, isSafeFileId } from '$lib/server/apiv1';

/**
 * Delete an uploaded file and its links [API-4]
 * DELETE /api/v1/files/<id>
 */
export const DELETE: RequestHandler = async (event) => {
	const denied = authorizeApiRequest(event);
	if (denied) return denied;

	const { id } = event.params;
	if (!isSafeFileId(id) || !(await storage.getMetadata(id))) {
		return apiError(404, 'File not found');
	}

	await storage.deleteFile(id);
	database.deleteShareLinksByFileId(id);

	// deleteFile only logs unlink failures: report them to the caller
	if (storage.fileExists(id)) {
		return apiError(500, 'File could not be removed from disk');
	}

	AuditService.logUpload(
		'delete',
		'success',
		id,
		event.getClientAddress(),
		event.request.headers.get('user-agent') ?? undefined,
		{ via: 'api-v1' }
	);

	return new Response(null, { status: 204 });
};
