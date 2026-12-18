# TAR selections without file IDs, laid out from the listing: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task by task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let Firefox and Safari users download a selection of any size as one resumable TAR. The URL carries a compact selection mask instead of file IDs, and the response starts right after the dataset listing.

**Architecture:**
- A new shared module `lib/tarSelection.ts` holds the canonical file order, the `sel` mask encoding and the `v` fingerprint. Both the client menu and the TAR route use it.
- The route lays out the whole TAR from the listing, assuming a 124-byte Crypt4GH header per file. It fetches each header just in time during streaming, a few ahead, and checks its length. It makes no per-file calls before the response.

**Tech Stack:** Next.js 16 route handler (Node runtime), TypeScript, Vitest (`environment: "node"`), no new dependencies.

**Spec:** `docs/superpowers/specs/2026-12-03-tar-selection-mask-design.md`. Read it first. Finding numbers refer to `docs/superpowers/specs/2026-12-03-bulk-download-review.md`.

## Global Constraints

- Work in `frontend/`. The verification gate is `npm test && npm run lint && npm run format`, and all three must pass before each commit.
- No new dependencies.
- Branch `owls/124-bulk-download`. One commit per task, Conventional Commits, no `Claude-Session` trailer (repo convention). Stage only the task's files. Never stage `src/app/api/datasets/[datasetId]/download.tar/bench.local.test.ts`.
- Constants in `src/app/lib/constants.ts`, exact values: `C4GH_HEADER_LEN = 124`, `HEADER_PREFETCH = 16`, `CONTENT_CHUNK_BYTES = 64 * 2 ** 20`, `MAX_SEL_LENGTH = 8000`. Each gets a one-line comment giving the why.
- `TAR_LAYOUT_VERSION` becomes `"sda-tar-v2"`.
- Exact error texts:
  - 409: `The dataset's file list has changed since the page was loaded. Reload the page and select again.`
  - 400 for any `fileIds` parameter: `This download link is outdated. Reload the page and select again.`
- Canonical order: sort by `filePath`, then `fileId`, with JS `<`. `sel` and `v` formats exactly as in spec §5.2–5.3.
- Use the existing `errorResponse(status, message)` from `@/app/lib/backendProxy` for every error response.

## Review Focus

Inputs the spec implies but does not test. Each has a test in the task named.

1. **Dataset with zero files:** any `sel` gives 400, never a 200 with an empty TAR. → Task 3
2. **A `filePath` over 100 bytes:** the layout must include its PAX block, so `Content-Length` must equal the bytes streamed. → Task 3
3. **A file with `size: 0`:** no content region and no `/content` fetch; the entry is header plus padding only. → Task 3
4. **The client disconnects mid-stream while headers are prefetched:** every in-flight `/header` fetch gets an aborted signal. → Task 4
5. **`HEAD` with a valid `sel`:** returns the headers and makes no `/files/...` call at all. → Task 3


## PR stack (team decision 2026-12-03)

One idea per draft PR, each based on the previous branch. Execution order: Task 5, then 1–4, then 6–7. Task 8 comes later.

| PR | Branch | Tasks | Base |
|---|---|---|---|
| 0 | `owls/124-bulk-download` | design, review, plan (docs only) | `develop` |
| 1 | `owls/124-1-resume-hardening` | 5, against **today's** route and `fileIds` tests | PR 0 |
| 2 | `owls/124-2-selection` | 1, 2 | PR 1 |
| 3 | `owls/124-3-route-from-listing` | 3, 4; Task 5's tests move to `sel` | PR 2 |
| 4 | `owls/124-4-client` | 6; Task 7's numbers go in the PR text | PR 3 |

- **PR text:** short and plain, at most about 15 lines: problem (one sentence), change (2–3 bullets), how it was tested, where to start reading, and what AI did versus what people checked. Link to the design; don't repeat it.
- **Codex review:** every branch gets `codex review --base <base>` before its PR opens. Real findings are fixed in the same branch.

---

### Task 1: Shared selection module

**Files:**
- Create: `frontend/src/app/lib/tarSelection.ts`
- Create: `frontend/src/app/lib/tarSelection.test.ts`
- Modify: `frontend/src/app/lib/constants.ts` (add `MAX_SEL_LENGTH`; leave `MAX_TAR_SELECTION` until Task 6)

**Interfaces:**
- Produces:
  - `type OrderKey = { fileId: string; filePath: string }`
  - `canonicalOrder<T extends OrderKey>(files: readonly T[]): T[]`: a new array; the input is not mutated
  - `fingerprint(ordered: readonly OrderKey[]): string`: 16 lowercase hex characters
  - `encodeSelection(ordered: readonly OrderKey[], selectedIds: ReadonlySet<string>): string | null`: the shorter of the ranges and bitmap encodings; `null` when nothing in `ordered` is selected
  - `decodeSelection(sel: string, count: number): number[] | null`: strictly increasing indices; `null` when invalid or empty
  - `buildTarDownloadUrl(datasetId: string, ordered: readonly OrderKey[], selectedIds: ReadonlySet<string>, v: string): string | null`: `/api/datasets/${encodeURIComponent(datasetId)}/download.tar?sel=…&v=…`; `null` when nothing is selected

- [ ] **Step 1: Write the failing tests** in `tarSelection.test.ts`:
  - `canonicalOrder sorts by filePath then fileId and does not mutate`: `[{fileId:"b",filePath:"x"},{fileId:"a",filePath:"x"},{fileId:"c",filePath:"a"}]` gives IDs `["c","a","b"]`.
  - `fingerprint matches FNV-1a 64 test vectors`: for a hashed string `s`, the test uses `fnv1a64Hex(s)`, exported for tests; `""` → `"cbf29ce484222325"`, `"a"` → `"af63dc4c8601ec8c"`.
  - `fingerprint changes on add, remove, id change and path change`: four assertions against a base list of 3 files.
  - `fingerprint framing is unambiguous`: `[{fileId:"A",filePath:"a"},{fileId:"B",filePath:"b\nC\tc"}]` and `[{fileId:"A",filePath:"a\nB\tb"},{fileId:"C",filePath:"c"}]` give different fingerprints.
  - `round trip`: for count 13 (not a multiple of 8), `decodeSelection(encodeSelection(...), 13)` returns the selected indices for each of these selections: `{0}`, `{12}`, all 13, `{0,2,4,5,6,11}`.
  - `picks ranges for contiguous selections`: 5,000 contiguous of 40,000 gives `"r0-4999"`.
  - `picks bitmap for scattered selections and stays within budget`: every second file of 40,000 starts with `"b"` and has length ≤ 6,700.
  - `rejects invalid sel`: `decodeSelection` returns `null` for each of `""`, `"x1"`, `"r"`, `"r5-3"`, `"r3.3"`, `"r2.1"`, `"r0-13"` (count 13), `"r01"`, `"r99999999999999999999"`, a bitmap of the wrong byte length, a bitmap with a file bit set past `count`, and a non-canonical bitmap (for count 8, `"bAR"`, which Node decodes like `"bAQ"`).
  - `encodeSelection returns null for an empty selection`.
  - `buildTarDownloadUrl contains no file ID`: for 3 files with IDs `EGAF00000000001…3` selected, the URL matches `/\?sel=r0-2&v=[0-9a-f]{16}$/` and does not contain `"EGAF"`.

- [ ] **Step 2: Run and confirm the tests fail**
  `npx vitest run src/app/lib/tarSelection.test.ts` → FAIL (module not found).

- [ ] **Step 3: Implement `tarSelection.ts`.** `fingerprint` hashes the UTF-8 of `JSON.stringify(ordered.map(f => [f.fileId, f.filePath]))` with FNV-1a 64:

  ```ts
  let h = 0xcbf29ce484222325n;
  for (const b of new TextEncoder().encode(s)) {
    h ^= BigInt(b);
    h = (h * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return h.toString(16).padStart(16, "0");
  ```

  - **Ranges:** `r` + `a` or `a-b` joined with `.`, decimal, with no leading zeros.
  - **Bitmap:** `b` + base64url (no padding) of `ceil(count/8)` bytes, LSB-first. Use `Buffer`-free base64url so it works in the browser (`btoa` plus character replacement).
  - **Decoding rejects:** any non-canonical form (leading zeros, overlap, non-increasing), an index ≥ `count` (check bounds before expanding a range), a wrong bitmap length, set bits past `count`, and a bitmap that does not re-encode to exactly the input.

- [ ] **Step 4: Run and confirm the tests pass.** The same command → PASS.

- [ ] **Step 5: Run the gate, then commit**
  `git add frontend/src/app/lib/tarSelection.ts frontend/src/app/lib/tarSelection.test.ts frontend/src/app/lib/constants.ts`
  `git commit -m "feat(download): add selection mask and fingerprint for TAR downloads"`

### Task 2: List with `pageSize=1000`

**Files:**
- Modify: `frontend/src/app/actions/datasets.ts:81-104` (`fetchDatasetFiles`)
- Modify: `frontend/src/app/actions/datasets.test.ts:89`

- [ ] **Step 1: Update the test.** The expected URL becomes `${sdaBaseUrl}/datasets/ds1/files?pageSize=1000`. Add a case with a page token that expects `?pageSize=1000&pageToken=<token>`.
- [ ] **Step 2: Run and confirm the test fails:** `npx vitest run src/app/actions/datasets.test.ts` → FAIL on the URL.
- [ ] **Step 3: Implement.** Always set `pageSize` to `"1000"` in the existing `URLSearchParams`, before `pageToken`. Comment: API maximum (`pagination.go:46`); 40 calls instead of 400 for 40,000 files.
- [ ] **Step 4: Run and confirm it passes.** Same command → PASS.
- [ ] **Step 5: Run the gate, then commit:** `perf(datasets): request the maximum listing page size`.

### Task 3: Route lays out the TAR from the listing

**Files:**
- Modify: `frontend/src/app/api/datasets/[datasetId]/download.tar/route.ts`
- Modify: `frontend/src/app/api/datasets/[datasetId]/download.tar/route.test.ts`
- Modify: `frontend/src/app/lib/constants.ts` (add `C4GH_HEADER_LEN`)

**Interfaces:**
- Consumes: `canonicalOrder`, `fingerprint` and `decodeSelection` from Task 1; `planEntry` and `TAR_TRAILER_LEN` from `@/app/lib/tar`.
- Produces: the route contract `GET|HEAD …/download.tar?sel=<sel>&v=<v>`.
- Internally, `ResolvedEntry` becomes `{ file: DatasetFile; plan: PlannedEntry }`. The header bytes are no longer part of it; header regions are filled during streaming.

**Behaviour to build** (spec §5.4, phase 1):
- Order of checks: session and public key as today → `fileIds` present → 400 (outdated link) → not exactly one `sel` and one `v`, `sel` longer than `MAX_SEL_LENGTH`, or `v` not matching `/^[0-9a-f]{16}$/` → 400 → metadata + `fetchAll` listing (502 on failure, as today) → `canonicalOrder` → `fingerprint` ≠ `v` → 409 → `decodeSelection` returns `null` → 400.
- **Layout:** `planEntry(file.filePath, C4GH_HEADER_LEN + file.size, mtime)`. `buildRegions` takes the c4gh header length from `C4GH_HEADER_LEN`. The header region becomes a placeholder, filled during streaming, instead of carrying bytes.
- **ETag:** SHA-256 over `sda-tar-v2\n`, `pemChecksum\n`, `mtime\n` and `C4GH_HEADER_LEN\n`, then a line `fileId\tsize\tfilePath\n` per entry. Truncate as today.
- **Streaming:** when the generator reaches a c4gh-header region, it GETs that file's `/header` with the public key, as `probeOne` does today, and checks `byteLength === C4GH_HEADER_LEN`. On a mismatch it throws `Error("<fileId> has a data edit list; not supported in TAR yet")`. A non-OK `/header` throws too. Content regions use `file.size`; the existing exact-length check stays. Fetch headers one at a time in this task.
- **Keep Task 5's behaviour** (PR 1): its tests move to `sel` and still pass.
- **Delete:** `probeAll`, `probeOne`, the content HEAD, the no-parameter whole-dataset branch, and `MAX_TAR_SELECTION` (both checks).

- [ ] **Step 1: Update the fixtures and helpers in `route.test.ts`.**
  - `F1_HEADER = new Uint8Array(124).fill(1)`, `F2_HEADER = new Uint8Array(124).fill(2)`. `TOTAL` stays 3072 and `TRAILER_START` stays 2048; update any comment that lists the offsets. F1 content starts at 636, F2 content at 1660.
  - `makeReq({ sel?, v?, fileIds? })`.
  - Add a helper `selAll()` that returns `{ sel, v }` for `datasetState.files` via Task 1's functions.
  - Remove the HEAD `/content` mocks.
- [ ] **Step 2: Delete or rewrite the tests that assume the old contract.**
  - Delete these by name:
    - `400 when fileIds query parameter is empty / whitespace-only`
    - `400 when fileIds exceeds the per-request maximum`
    - `400 when the whole dataset exceeds the per-request maximum`
    - `400 when fileIds selection matches no files in dataset`
    - `fileIds selection filters the archive to a single entry`
    - `forwards the upstream status when /content HEAD fails during preflight`
    - `ETag is stable across preflights for the same recipient + selection`
  - Rewrite `forwards the upstream status when /header GET fails during preflight` as `aborts the stream when /header fails mid-stream`.
  - Rewrite `502 when the preflight fetch itself rejects` as `aborts the stream when the /header fetch rejects`.
  - Rewrite `aborts the stream when /content delivers fewer bytes than HEAD advertised` so that the listing `size` is the expected length.
  - Rewrite `aborts preflight upstream fetches when the client disconnects` to disconnect mid-stream.
  - Switch every other test to `selAll()` or an explicit `sel`.
- [ ] **Step 3: Write the new failing tests:**
  - `returns headers while every /header request is still pending`: `/header` mocks return a never-resolving promise; `GET` resolves with status 200 and `content-length: 3072`.
  - `HEAD with sel makes no /files calls` (Review Focus 5): the fetch spy shows zero URLs containing `/files/`.
  - `400 for any fileIds parameter` with the exact outdated-link text.
  - `400 when sel is missing, malformed or longer than MAX_SEL_LENGTH`, `400 when v is malformed`, `400 when sel is given twice`.
  - `409 when v does not match` with the exact text.
  - `400 when the dataset has no files` (Review Focus 1): files `[]`, `sel=r0`.
  - `selects only the masked file`: `sel=r1` gives one entry, F2's path in the USTAR header, and `Content-Length` 2048.
  - `aborts when a header is not 124 bytes`: F2's header is 216 bytes; the stream errors and no byte of the trailer is delivered.
  - `ETag changes when size, filePath or mtime changes`: three assertions.
  - `long path gets a PAX block and Content-Length matches the body` (Review Focus 2): a `filePath` of 150 characters.
  - `empty file has no content fetch` (Review Focus 3): `size: 0`; no `/content` call, and the body length equals `Content-Length`.
  - `Range inside F2 content returns 206 and fetches only F2's header`: the fetch spy shows no `/files/f1/header`.
- [ ] **Step 4: Run and confirm the new tests fail:** `npx vitest run 'src/app/api/datasets/[datasetId]/download.tar/route.test.ts'` → the new tests FAIL.
- [ ] **Step 5: Implement the behaviour above** in `route.ts`, and add `C4GH_HEADER_LEN` to `constants.ts`. Keep `MAX_TAR_SELECTION` in `constants.ts` for now, because `DownloadOptionsMenu.tsx` still uses it until Task 6.
- [ ] **Step 6: Run and confirm everything passes.** Same command → PASS. Then run the full gate.
- [ ] **Step 7: Commit:** `feat(download): lay out TAR from the listing and select files by mask (#124)`.

### Task 4: Header prefetch window

**Files:** `route.ts`, `route.test.ts`, `constants.ts` (add `HEADER_PREFETCH`)

**Interfaces:**
- Consumes: Task 3's streaming generator.
- Produces: no new exports.

- [ ] **Step 1: Write the failing tests:**
  - `keeps at most HEADER_PREFETCH header requests in flight`: 40 files, a `/header` mock that counts concurrent calls; the maximum is 16, all 40 are fetched, and the body is byte-identical to the unprefetched order.
  - `aborts in-flight header fetches on client disconnect` (Review Focus 4): abort the request's signal after the first chunk; every captured `/header` `init.signal` is aborted.
- [ ] **Step 2: Run and confirm they fail.** The first test also asserts that the in-flight maximum is greater than 1, so it fails against Task 3's one-at-a-time fetching.
- [ ] **Step 3: Implement** a lookahead over the remaining entries from the stream's start entry. Keep up to `HEADER_PREFETCH` promises in a FIFO, refill as each one is consumed, and pass the request `signal` to every fetch. A rejected promise surfaces when its entry is reached.
- [ ] **Step 4: Run and confirm the tests pass**, then run the gate.
- [ ] **Step 5: Commit:** `perf(download): prefetch c4gh headers while streaming TAR`.

### Task 5: Resume hardening (before the cap is lifted)

**Files:** `route.ts`, `route.test.ts`

These fix today's route too, and must land before Task 6 lifts the cap. For each item: write a failing test, implement, then confirm it passes.
- **Strict upstream ranges:**
  - tests: `aborts when a ranged upstream request returns 200`; `aborts when Content-Range does not match the request`
  - change: a ranged `/content` response must be 206 with `content-range` starting `bytes <s>-<e>/` for the requested `s` and `e`
- **`If-Match`:**
  - test: `412 when If-Match does not match the ETag`
  - change: when `if-match` is present and is neither `*` nor the ETag, return 412 with no body
- **Header start:**
  - test: `Range starting exactly at a c4gh header start returns 206`
  - change: `isInsideC4ghHeader` uses `pos > r.start`
  - also update `Range whose start lands inside entry 1's c4gh header → 200 full archive` to start one byte inside
- **No transform:**
  - test: `responses carry Cache-Control no-store, no-transform`
- **Read-ahead:**
  - test: `stream read-ahead is bounded`; assert that `Readable.from` is created with `objectMode: true` and `highWaterMark: 16`
  - change: replace `256 * 1024` with `16` chunks, with a comment that this counts objects, not bytes
- [ ] **Then:** run the gate and commit: `fix(download): harden TAR resume and bound read-ahead`.
### Task 6: Client builds the masked URL and lifts the cap

**Files:**
- Modify: `frontend/src/app/components/DownloadOptionsMenu.tsx`
- Modify: `frontend/src/app/components/DatasetFiles.tsx`
- Create: `frontend/src/app/components/DatasetFiles.test.tsx`
- Modify: `frontend/src/app/lib/constants.ts` (remove `MAX_TAR_SELECTION` and its comment)

**Interfaces:**
- Consumes: `canonicalOrder`, `fingerprint` and `buildTarDownloadUrl` from Task 1; `MAX_SEL_LENGTH`.

- [ ] **Step 1: Implement.**
  - Compute `const { ordered, v } = useMemo(() => { const ordered = canonicalOrder(files); return { ordered, v: fingerprint(ordered) }; }, [files])`.
  - Compute `const tarUrl = useMemo(() => buildTarDownloadUrl(datasetId, ordered, selectedFileIds, v), [...])`.
  - Disable the TAR item when `tarUrl === null` or `tarUrl.length > MAX_SEL_LENGTH`. The second case shows the reason `Selection too scattered for a dataset this large: select fewer, contiguous ranges or a folder.`
  - `startTarDownload` uses `tarUrl` and keeps the synchronous anchor click.
  - Remove `MAX_TAR_SELECTION` from the import and from `constants.ts`.
- [ ] **Step 1b: "Select all matching" in `frontend/src/app/components/DatasetFiles.tsx`** (team decision 2026-12-03). Next to "Select visible files", add a button `Select all {filteredFiles.length} matching files`. It adds every `filteredFiles` ID to `selectedFileIds`, and is hidden when `filteredFiles.length <= currentFiles.length`. Test: new `DatasetFiles.test.tsx` (pattern: `Header.test.tsx`). With 200 files, 15 per page, and a search matching 40, clicking the button shows `40 files selected`.
- [ ] **Step 2: Verify.** `grep -rn "MAX_TAR_SELECTION\|fileIds=" frontend/src` returns only `route.test.ts`'s outdated-link test. Then run the gate.
- [ ] **Step 3: Commit:** `feat(download): request TAR with a selection mask instead of file IDs (#124)`.

### Task 7: Measure on the dev stack (no product code)

**Files:**
- Throwaway: `bench.local.test.ts` (never committed)
- Modify: `docs/superpowers/specs/2026-12-03-bulk-download-review.md` (§5, add an "After #124" table)

- [ ] **Step 1: Sanity check.** For all 40,000 files of `EGAD00000040000`, listing `size` equals `HEAD /files/{id}/content` `Content-Length`, and the `/header` body length is 124. Expected: 0 mismatches.
- [ ] **Step 2: Time to first byte via `sel`** for 200, 5,000 and 40,000 files, with per-endpoint call counts. Expected: no `/header` or `/content` call before the response, and times about equal across sizes, near the listing time.
- [ ] **Step 3: Resume.** Interrupt a 200-file TAR inside content and resume with `Range` + `If-Range`. Expected: 206, and `tar -tf` on the joined file lists 200 entries.
- [ ] **Step 4: Write the numbers** into the review doc next to the old 3.4 / 8.8 / 47.6 s, then commit the doc only: `docs(download): record TAR timings after the #124 change`.

### Task 8 (phase 2): Content in chunks

**Files:** `route.ts`, `route.test.ts`, `constants.ts` (add `CONTENT_CHUNK_BYTES`)

- [ ] **Step 1: Write the failing tests.** Mock `@/app/lib/constants` with `CONTENT_CHUNK_BYTES: 8`.
  - `fetches content in chunks`: F2's 20 bytes are fetched with the ranges `0-7`, `8-15` and `16-19`.
- [ ] **Step 2: Run and confirm they fail.**
- [ ] **Step 3: Implement.** Each content region is fetched as consecutive `Range` requests of at most `CONTENT_CHUNK_BYTES`. Task 5's 206 check applies to each chunk.
- [ ] **Step 4: Run and confirm the tests pass**, then run the gate.
- [ ] **Step 5: Commit:** `fix(download): fetch TAR content in 64 MiB chunks`.

