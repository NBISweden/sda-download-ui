# Design: TAR selections without file IDs in the URL (#124)

**Team:** Owls · **Date:** 2026-12-03 · **Branch:** `owls/124-bulk-download` · **Status:** draft for team approval
**Background:** [2026-12-03-bulk-download-review.md](2026-12-03-bulk-download-review.md). Numbers such as "finding 9" refer to that review.

## 1. Intent

Firefox and Safari users cannot use the folder download, because neither browser supports the File System Access API and neither vendor plans to (review §6). Their only bulk path is "Download selected as TAR", which is capped at 200 files. The cap exists because the selection travels as `?fileIds=…` in a GET URL that must stay under 8 KB, and "to avoid DoS risks" (commit `a0e7a59`).

We want these users to download much larger selections as one resumable TAR. Issue #124 sets two acceptance criteria: no file IDs as URL parameters, and signed tokens if POST is used.

## 2. Goals, non-goals, anti-goals

**Goals**
- A TAR download whose URL does not contain file IDs, and whose length does not grow with the number of selected files.
- Firefox can still pause and resume it. The download stays a plain GET (`HttpBaseChannel.cpp:4456`: Firefox cannot resume a non-GET).
- Raise the cap from 200 to a limit based on measured preparation time.
- Lower the preparation cost that every request and every resume pays.

**Non-goals**
- Token refresh for long downloads (#103).
- Fetching headers lazily during streaming. That needs the backend to publish header length in the listing.
- POST with a server-stored manifest (approach B), Service Worker archives, and `sda-cli` list export.
- Duplicate `filePath`s and path sanitising (findings 14–15). These need their own issue.

**Anti-goals** (failure even if the code works)
- An old or changed URL silently delivers different files than the user selected.
- A user's data is reachable through another user's link. Access must stay with the backend's per-file check.
- Any new storage: no database, no Redis, no state that must survive a restart.

## 3. Constraints

- The browser already holds the full file list of the dataset (`datasets/[datasetId]/page.tsx:50` → `DatasetDetails` → `DatasetFiles` → `DownloadOptionsMenu` prop `files`).
- The SDA Data Out API has no lookup of many files by ID. It offers full listing, exact `filePath`, or `pathPrefix` (`swagger_v2.yml:194-238`). `pageSize` max is 1000 (`swagger_v2.yml:1177-1179`).
- The listing's `size` equals the `/content` length (`swagger_v2.yml:864-870`; checked in dev).
- File content is immutable per `fileId` (`swagger_v2.yml:59-62`). Dataset membership is not promised to be immutable.
- Measured locally on the 40,000-file dataset: listing 4.0 s at 100 per page and 0.7 s at 1000 per page. Per-file preparation is about 1.1 ms per file (review §5).

## 4. Approaches considered

| Approach | Trade-off | Decision |
|---|---|---|
| **A. Compact selection mask in the GET URL**, positions in a locked order plus a fingerprint of the file list | No IDs, no POST, no state, resume unchanged. URL grows with dataset size, not selection size: about 48,000 files before a worst-case scattered selection passes 8 KB. A changed dataset invalidates old links, with a clear error. | **Chosen by the team** |
| B. POST the selection, server stores a manifest, short GET link | Any size, can pin everything. Needs shared storage the app does not have; an in-memory store loses resumes on restart or on another replica. | rejected |
| C. Split into several TARs of ≤ 200 files | Smallest change, but many downloads instead of one archive. | rejected |

## 5. Design

### 5.1 Canonical order (shared)

A new module `frontend/src/app/lib/tarSelection.ts` is used by both the client and the route.

- `canonicalOrder(files)`: sort by `filePath`, then by `fileId`, with plain JavaScript string comparison (`<`). The route already sorts by `filePath` with `<` (`route.ts:138-140`). Adding `fileId` as tie-breaker only changes the order when two files share a path, which the spec allows (`swagger_v2.yml:214`).
- Index `i` means "the i-th file in canonical order".

### 5.2 Selection parameter `sel`

Two encodings. The client produces both and sends the shorter one.

- **Ranges:** `r` followed by ranges separated by `.`, each either `a` or `a-b` (inclusive), in strictly increasing, non-overlapping order. Example: `r0-4999.5100.5200-5300`. Only unreserved URL characters, so nothing gets percent-encoded.
- **Bitmap:** `b` followed by base64url (no padding) of `ceil(count / 8)` bytes. Bit `i` is file `i`, least significant bit first within each byte. Bits past `count` must be zero.

Worst case for 40,000 files: 5,000 bytes → 6,667 characters. Typical selections (pages, "select all", a folder's files in a row) are a few ranges, a few dozen characters.

*Shortcut: no compression. If datasets above about 48,000 files with scattered selections appear, add deflate before base64url.*

### 5.3 Fingerprint parameter `v`

`v` = the first 16 hex characters of SHA-256 over the canonical-order `fileId`s joined with `\n` (UTF-8). It is implemented once in `tarSelection.ts` with `globalThis.crypto.subtle.digest`, which exists in browsers (secure contexts, including `localhost`) and in Node 24.

Because the IDs are sorted before hashing, the backend's paging order and page size do not affect `v`.

`v` locks the order. If the dataset's file list differs from what the user's page had, the server sees a different fingerprint and refuses. `v` is not a security control: access stays with the backend's per-file token check.

### 5.4 Route: `GET`/`HEAD /api/datasets/{datasetId}/download.tar`

New query form: `?sel=<sel>&v=<v>`.

1. List the dataset (as today, but with `pageSize=1000`, §5.6), apply `canonicalOrder`, compute the fingerprint.
2. Fingerprint differs from `v` → **409** "The dataset's file list has changed since the page was loaded. Reload the page and select again." Any change to the list, even one added file, gives 409 until the user reloads. This is inherent in a positional mask: a looser check could deliver different files than the user selected (anti-goal).
3. Decode `sel` against `count`. Malformed, out of range, not increasing, wrong bitmap length, non-zero padding bits, or empty → **400**. Reject a `sel` longer than 8,000 characters before decoding.
4. Selected file count above `MAX_TAR_FILES` (§5.7) → **400** with the same text as the UI.
5. Continue exactly as today from the probe step, using the selected files in canonical order.

**Old form `?fileIds=` is kept**, capped at 200 as today, for one release. This is our call: browsers resuming a download that started before the deploy re-request the old URL. Phase 1 ships on its own and keeps the ETag byte-identical for old URLs (the new `fileId` tie-breaker changes order only for duplicate paths). Phase 2 changes the layout version on purpose, so partial downloads from before phase 2 restart. Remove `fileIds` in the release after phase 1.

**No parameters** (whole dataset) keeps working, ordered with `canonicalOrder` and capped by `MAX_TAR_FILES`. This is a backend change only; no new UI. "Select all" in the table goes through `sel` as `r0-<count-1>`.

The ETag is unchanged in phase 1. It already hashes every selected `fileId` in order, so the same selection gives the same ETag whether it came in as `fileIds` or as `sel`.

### 5.5 Client: `DownloadOptionsMenu.tsx`

- When `files` changes, compute the canonical order and the fingerprint once (`useMemo` for the order, an effect for the async digest). The TAR menu item stays disabled until the fingerprint is ready.
- `startTarDownload` builds `…/download.tar?sel=<shorter encoding>&v=<v>` synchronously and clicks the anchor as today. Building synchronously keeps the click inside the user's gesture.
- `tooManyForTar` uses `MAX_TAR_FILES`. Above the cap the item is disabled with a reason, as today; the route's 400 is only a backstop. No new UI.
- URL building lives in a pure function `buildTarDownloadUrl(datasetId, orderedFiles, selectedIds, v)` in `tarSelection.ts`, so it can be unit-tested in the Node test environment (Node 24 has `crypto.subtle`).

### 5.6 Listing page size

`fetchDatasetFiles` (`actions/datasets.ts:81-104`) sends `pageSize=1000`. This also speeds up the dataset page itself, which makes the same calls.

### 5.7 The cap

`MAX_TAR_SELECTION = 200` becomes `MAX_TAR_FILES = 5000` in `lib/constants.ts`, used by both client and route. Comment the why: preparation time, not URL length.

*Our call, final for this PR:* 5,000 files took 8.8–9.0 s to the first byte locally. Production is slower, and a common proxy read timeout is 60 s. Raise the cap after measuring preparation in staging. Changing the number is a one-line change.

### 5.8 Phase 2: drop the per-file content HEAD

- Take `contentLen` from the listing's `size` instead of `HEAD /files/{id}/content`. This halves backend calls in the preparation.
- The ETag entry becomes `fileId`, `size`, header length and `filePath`. Header length is added because it shifts the layout (finding 5). `TAR_LAYOUT_VERSION` becomes `sda-tar-v2`, so partial downloads from before the change restart instead of being spliced wrongly.
- If the listing's `size` ever disagrees with the real content length, the existing length check (`route.ts:331-335`) fails the stream. That is late but loud.

### 5.9 Phase 3: Firefox resume hardening

These are independent of the mask but make the bigger downloads it enables work in Firefox:
- **`If-Match` (finding 6):** answer 412 when it does not match the ETag.
- **Header start (finding 9):** resuming exactly at a header start is allowed (`pos > r.start` in `isInsideC4ghHeader`).
- **Compression (finding 11):** add `no-transform` to `Cache-Control`.
- **Read-ahead (finding 12):** bound the `Readable.from` read-ahead by object count or turn off object mode.
- **Upstream ranges (finding 13):** when the route sends `Range` upstream, require 206 and a matching `Content-Range`.

## 6. Acceptance criteria and checks

Verification gate, from `frontend/`: `npm test`, `npm run lint`, `npm run format`.

**Phase 1**
- Unit tests for `tarSelection.ts`:
  - encode/decode round trip for: one file, all files, first and last index, scattered, and a count that is not a multiple of 8;
  - the shorter encoding is picked;
  - malformed inputs are rejected;
  - the worst-case bitmap for 40,000 files is ≤ 6,700 characters;
  - the fingerprint changes when one ID is changed, added or removed.
- Route tests:
  - `sel` + `v` and `fileIds` for the same selection give byte-identical TAR bodies and the same ETag (with fixed header bytes, as the existing tests use);
  - a wrong `v` gives 409;
  - malformed `sel` gives 400;
  - over `MAX_TAR_FILES` gives 400;
  - `fileIds` above 200 still gives 400.
- A unit test of `buildTarDownloadUrl`: the URL contains no `fileId` from the dataset.
- Measured on the dev stack (`bench.local.test.ts` pattern, throwaway): a 5,000-file selection via `sel` returns 200, and its time to first byte is recorded next to the old 8.8–9.0 s.

**Phase 2:** route tests show no `HEAD /content` calls; the ETag changes when header length changes; measured time recorded for 5,000 and 40,000 files.

**Phase 3:** one route test per item in §5.9.

**Not checkable locally:** a real Firefox pause and resume, and behaviour behind the production ingress. The dev frontend needs the `sda-auth` profile to log in. Do these in staging.

## 7. Demo for Day 2

1. The URL for 5,000 selected files, before (`fileIds`, about 110 KB with 21-character IDs, rejected) and after (`sel` + `v`, a few dozen characters).
2. Time to first byte before and after `pageSize=1000`, from the dev stack.
3. Resume inside content: 206, and the joined TAR lists every file.
4. The 409 when the file list changed.

## 8. Left to the builder

- Module, function and test names beyond those above.
- How the UI shows that the fingerprint is still being computed (spinner, or just disabled).
- Exact error texts, apart from the 409 meaning.
- Whether the bitmap or ranges encoder lives in one function or two.

## 9. Open question for the room

Does a positional mask count as "no file IDs in the URL" in #124's sense, or does it only meet the letter of it?
