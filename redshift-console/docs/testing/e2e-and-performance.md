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

| Network profile | Ready (median) | FCP | LCP | Transferred | Meets 3 s |
|---|---:|---:|---:|---:|---|
| localhost | 165 ms | 40 ms | 140 ms | 549 kB | yes |
| broadband (20 Mbps, 40 ms RTT) | 618 ms | 348 ms | 420 ms | 549 kB | yes |
| fast 4G (9 Mbps, 85 ms RTT, 2× CPU) | 1,192 ms | 696 ms | 836 ms | 549 kB | yes |
| slow 4G (1.6 Mbps, 150 ms RTT, 4× CPU) | 4,192 ms | 3,052 ms | 3,324 ms | 549 kB | **no** |

Route-level code splitting reduced the entry JavaScript from 1,417 kB to 1,116 kB (405 → 318 kB gzip) and cut
slow-4G readiness from 4.66 s to 4.19 s. Of the remaining transfer, the largest single item is the Cloudscape
global stylesheet (~239 kB gzip). Whether slow 4G counts as an "agreed normal condition" is still an open decision.

API latency was measured with autocannon at 50 concurrent connections for 10 s per endpoint. The account holds
1,001 namespaces and more than 1,000 audit records. The target is p95 ≤ 2 s, excluding AWS time.

| Endpoint | p50 | p95 | p99 |
|---|---:|---:|---:|
| GET /accounts | 15 ms | 18 ms | 21 ms |
| GET /namespaces (sorted page of 1,001) | 978 ms | 995 ms | 1,109 ms |
| GET /namespaces (search) | 979 ms | 1,971 ms | 3,542 ms |
| GET /namespaces/{name} | 16 ms | 19 ms | 24 ms |
| GET /workgroups | 16 ms | 19 ms | 21 ms |
| GET /workgroups/{name} | 16 ms | 19 ms | 23 ms |
| GET /dashboard | 972 ms | 1,094 ms | 1,376 ms |
| GET /operations | 21 ms | 24 ms | 27 ms |
| GET /audit-logs | 23 ms | 29 ms | 32 ms |
| GET /query-history | 19 ms | 22 ms | 24 ms |

The three slower endpoints scan the whole namespace inventory on every request. Benchmarked on its own, the
mock provider's 21-page scan costs ~16 ms of the ~20 ms of CPU each request uses. Under 50 concurrent requests
on one Node process, queueing turns that into about 1 s. This is simulated AWS dependency time. With real AWS,
the scan would be bounded by AWS page latency instead, so caching or reconciling the inventory
(`resource_references`) is the recommended follow-up for large accounts.
