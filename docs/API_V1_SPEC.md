# API v1: scripted temporary hosting

Contract agreed with the Publipostage client (Instagram publishing). Publipostage uploads a video or a cover image, hands the public URL to the Instagram API, then deletes the file once publishing is over.

## [API-1] Authentication

- Upload and delete require `Authorization: Bearer <token>`. The token is the value of `API_UPLOAD_TOKEN`.
- The check applies whatever `AUTH_ENABLED` says. The admin password and session cookie are not accepted on these routes.
- `API_UPLOAD_TOKEN` unset or shorter than 32 characters: upload and delete answer 503 with an explanatory message. There is no default token.
- The token is never read from the query string.
- Comparison is constant-time (SHA-256 digests compared with `timingSafeEqual`).
- After 10 failed attempts within one minute from the same client, every call from that client gets 429 until the minute is over.
- Downloads (`/f/`) stay anonymous.

## [API-2] Upload: `PUT /api/v1/files?name=<name>&ttl=<ttl>`

- Body: the raw file bytes, streamed to disk (no multipart, no in-memory buffering).
- `Content-Type`: `video/mp4`, `image/jpeg` or `image/png`. Anything else: 415.
- `name`: required, original file name, only used for `Content-Disposition`.
- `ttl`: `<n>h` or `<n>m`, from 1 h to `API_MAX_TTL_HOURS` (default 72). Default 24h. Out of range or malformed: 400.
- Larger than `MAX_FILE_SIZE`: 413, nothing kept on disk. The reverse proxy and `BODY_SIZE_LIMIT` must allow the largest expected file.
- Empty body: 400.
- Success: 201 `{"id", "url", "size", "contentType", "expiresAt"}`. `url` is absolute: `<ORIGIN>/f/<token>.<ext>`, ext being `mp4`, `jpg` or `png`.
- Errors are JSON `{"error": "..."}`.

## [API-3] Download: `GET|HEAD /f/<token>.<ext>`

- Always the file bytes, never an HTML page or a redirect.
- Headers: real `Content-Type`, `Content-Length`, `Accept-Ranges: bytes`, `Content-Disposition: inline` with the original name (RFC 6266/5987).
- `Range: bytes=a-b`, `bytes=a-`, `bytes=-n`: 206 with `Content-Range`. Unsatisfiable: 416 with `Content-Range: bytes */<size>`.
- Unknown token, wrong extension, missing file: 404. Expired link: 410.
- No per-request rate limit. A download is counted (and audited) once per GET that starts at byte 0, not once per range request; HEAD is never counted.

## [API-4] Delete: `DELETE /api/v1/files/<id>`

- Bearer token as in [API-1].
- Deletes the file, its metadata and every share link for it: 204.
- Unknown id: 404.

## [API-5] Configuration

| Variable            | Role                                                          |
| ------------------- | ------------------------------------------------------------- |
| `API_UPLOAD_TOKEN`  | Upload token, at least 32 characters (`openssl rand -hex 32`) |
| `API_MAX_TTL_HOURS` | Longest accepted `ttl`, default 72                            |
| `ORIGIN`            | Public origin for absolute URLs; unset: `https://` + `Host`   |
| `BODY_SIZE_LIMIT`   | Must exceed the largest uploaded file                         |

## [SEC-1] Chunked upload file id

The chunked upload of `POST /api/upload` takes its file id from the client (`x-file-id`). It is used as a directory name, so `../` sequences wrote outside the storage directory. File ids must now match `^[A-Za-z0-9_-]{1,64}$` (the web client sends `nanoid(21)`): the route answers 400 otherwise, and the storage layer refuses any other id.
