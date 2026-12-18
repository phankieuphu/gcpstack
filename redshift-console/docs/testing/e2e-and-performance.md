# Browser e2e, accessibility and performance

## Running

| Command | What it does |
|---|---|
| `npm run test:e2e` | Builds the backend, starts the API in mock mode on a fresh PostgreSQL database (`tests/e2e/serve-api.mjs`) behind the Vite dev server, and runs `tests/e2e/*.e2e.ts` in Chromium. |
| `npm run test:perf` | Builds frontend and backend, serves the **production build** with `vite preview` in front of the mock-mode API, seeds 1,000 extra namespaces, and writes `test-results/perf/{page-load,interactions,api-latency}.json`. |
| `npm run typecheck:e2e` | Type-checks the e2e and performance sources. |

PostgreSQL is reached through `TEST_DATABASE_URL` (default: local server, current OS user). Set
`E2E_REUSE_SERVERS=1` / `PERF_REUSE_SERVERS=1` to reuse servers you started yourself.

## Accessibility (AC-22)

Every interaction in `console.e2e.ts` uses only the keyboard: Tab, Shift+Tab, Enter, Space, arrows and typing.
Each visited page (all 23 routes, plus the delete confirmation dialog) is checked in two ways:

* **axe-core**, with the WCAG 2.0/2.1/2.2 A and AA rule tags. The test fails on any **serious** or **critical** violation. The full reports are attached to the Playwright results.
* **A full Tab-cycle audit.** The audit fails if focus stops moving (a keyboard trap), if focus never leaves the page, or if a visible, enabled, tabbable control is never reached. A native radio group counts as one tab stop.

The delete dialog is checked separately: focus stays inside the modal, Escape closes it and returns focus to
the button that opened it, and the confirm button stays disabled until the exact resource name is typed.

## Mock S3 uploads

In mock mode, presigned POSTs target `${APP_BASE_URL}/api/v1/mock-s3/{bucket}` (`apps/api/src/mock`), so browser
uploads work locally. As in S3, the signed policy authenticates the upload: signature, expiry, bucket, key,
content type, encryption and size range. The route is public and exempt from CSRF, and it is only registered
when `AWS_PROVIDER_MODE=mock`, which itself is refused in production.

## Performance results (AC-23, measured 2026-12-18, Apple Silicon laptop, Chromium 160)

Page load means a cold load of `/dashboard` with an existing session and the cache disabled. The page counts
as ready when the shell, the key metrics and the account-scoped data have rendered. The figures are medians
of 5 runs; the target is 3 s.

| Network profile | Ready (median) | FCP | LCP | Meets 3 s |
|---|---:|---:|---:|---|
| localhost | 174 ms | 52 ms | 148 ms | yes |
| broadband (20 Mbps, 40 ms RTT) | 580 ms | 292 ms | 412 ms | yes |
| fast 4G (9 Mbps, 85 ms RTT, 2× CPU) | 1,107 ms | 592 ms | 824 ms | yes |
| slow 4G (1.6 Mbps, 150 ms RTT, 4× CPU) | 3,312 ms | 2,424 ms | 3,284 ms | **no** (+0.3 s) |

Bundle changes and their effect on slow-4G readiness:

| Change | Render-blocking download | Slow-4G ready |
|---|---|---:|
| Baseline (everything in one chunk) | 405 kB JS + 249 kB CSS (gzip) | 4,663 ms |
| Route-level code splitting | 318 kB JS + 239 kB CSS | 4,192 ms |
| Cloudscape fonts (base64, ~138 kB gzip) moved out of the blocking stylesheet and loaded after first render | 318 kB JS + 101 kB CSS | 3,312 ms |

Deferring the fonts further, until the page's load event plus idle time, measured slightly slower (3.55 s), so
they are requested right after the first render. On slow 4G, most of the remaining time is spent downloading
the 318 kB of shell JavaScript (Cloudscape AppLayout, navigation, table and select). Getting below 3 s on that
profile would need structural changes to the shell, or Brotli compression at the hosting layer. Whether slow 4G
with 4× CPU throttling counts as an "agreed normal condition" (plan §6.6) is still an open decision.

Interaction timings, broadband profile:

| Interaction | Time |
|---|---:|
| Dashboard → Namespaces list (1,001 namespaces) | 234 ms |
| Search filter across the full inventory | 97 ms |
| Namespace list → detail | 201 ms |
| Open query editor (lazy Monaco chunk) until editable | 807 ms |
| Run `SELECT 1` until the result row renders | 2,159 ms (mostly the status polling interval) |
| Workgroups list → detail with endpoint | 451 ms |

API latency was measured with autocannon at 50 concurrent connections for 10 s per endpoint. The account holds
1,001 namespaces and more than 1,000 audit records. The target is p95 ≤ 2 s, excluding AWS time. All endpoints
meet it, with no errors and no non-2xx responses.

| Endpoint | p50 | p95 | p99 |
|---|---:|---:|---:|
| GET /accounts | 16 ms | 20 ms | 26 ms |
| GET /namespaces (sorted page of 1,001) | 997 ms | 1,174 ms | 1,183 ms |
| GET /namespaces (search) | 990 ms | 1,900 ms | 3,147 ms |
| GET /namespaces/{name} | 16 ms | 20 ms | 23 ms |
| GET /workgroups | 16 ms | 20 ms | 25 ms |
| GET /workgroups/{name} | 18 ms | 40 ms | 134 ms |
| GET /dashboard | 1,060 ms | 1,151 ms | 1,237 ms |
| GET /operations | 22 ms | 36 ms | 47 ms |
| GET /audit-logs | 25 ms | 45 ms | 88 ms |
| GET /query-history | 19 ms | 23 ms | 30 ms |

The three slower endpoints scan the whole namespace inventory on every request. Benchmarked on its own, the
mock provider's 21-page scan costs ~16 ms of the ~20 ms of CPU each request uses. Under 50 concurrent requests
on one Node process, queueing turns that into about 1 s. This is simulated AWS dependency time. With real AWS,
the scan would be bounded by AWS page latency instead, so caching or reconciling the inventory
(`resource_references`) is the recommended follow-up for large accounts.
