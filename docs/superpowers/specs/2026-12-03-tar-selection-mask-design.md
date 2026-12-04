# Design: TAR selections without file IDs in the URL, laid out from the listing (#124)

**Team:** Owls · **Date:** 2026-12-03 · **Branch:** `owls/124-bulk-download` · **Status:** draft for team approval (v2)
**Background:** [2026-12-03-bulk-download-review.md](2026-12-03-bulk-download-review.md). Numbers such as "finding 9" refer to that review.

## 1. Intent

Firefox and Safari users cannot use the folder download, because neither browser supports the File System Access API and neither vendor plans to (review §6). Their only bulk path is "Download selected as TAR", which is capped at 200 files.

There are two reasons for the cap:
- **The URL.** The selection travels as `?fileIds=…` in a GET URL that must stay under 8 KB.
- **Preparation.** Before the first byte, the route lists the whole dataset and makes two backend calls per selected file. That took 47.6–58.9 s for 40,000 files locally. Proxies in front of the app drop a connection after roughly 50–60 s without bytes, and a resume repeats the preparation.

We want Firefox and Safari users to download large selections as one resumable TAR, with the download starting at once. Issue #124 sets two acceptance criteria: no file IDs as URL parameters, and signed tokens if POST is used.

## 2. Goals, non-goals, anti-goals

**Goals**
- A TAR download whose URL contains no file IDs and does not grow with the number of selected files.
- Time to first byte, on every request including resumes, depends only on listing the dataset, not on the selection size. That means no per-file backend calls before the response.
- The download stays a plain GET, so Firefox can pause and resume it (`HttpBaseChannel.cpp:4456`).
- No file-count cap.

**Non-goals**
- **Files whose archived Crypt4GH header has a data edit list.** These fail with a clear error. This is a regression: today's route measures each header, so such files work. Accepted by the team; support is a follow-up (§9).
- **Token refresh for long downloads** (#103).
- **POST with a server-stored manifest, Service Worker archives, `sda-cli` list export.**
- **Duplicate `filePath`s and path sanitising** (findings 14–15). These get their own issue.

**Anti-goals** (failure even if the code works)
- An old or changed URL silently delivers different files or bytes than the user selected.
- A user's data becomes reachable through another user's link. Access stays with the backend's per-file token check.
- Any new storage: no database, no Redis, no state that must survive a restart.

## 3. Facts the design relies on

From the SDA Data Out API, `neicnordic/sensitive-data-archive` `main` at `d31a2497`, also checked against v3.1.55. Paths are under `sda/`.
- **Re-encrypted header length** is 124 bytes: a 16-byte preamble plus one 108-byte packet.
  - The bytes change on every call; the length does not.
  - Download v2 never adds an edit list (`cmd/download/handlers/files.go:165`).
  - The length differs only when the archived header already holds a data-edit-list packet: +76+8n bytes (crypt4gh `model/headers/headers.go:592, 623-629`).
  - Dev stack: three files sampled, all 124 bytes.
- **Content length.** The listing's `size` and `HEAD /files/{id}/content`'s `Content-Length` come from the same column, `archive_file_size` (`cmd/download/database/database.go:41, 94`). The per-file HEAD is redundant.
- **Content stability.** `/content` is immutable per `fileId` and supports `Range` (`swagger_v2.yml:25-27, 59-62`). A header from any call decrypts it.
- **Listing.** There is no lookup of many files by ID. The listing returns `fileId`, `filePath`, `size`, `decryptedSize`, `checksums` and `downloadUrl`. `pageSize` max is 1000 (`cmd/download/handlers/pagination.go:46`). Page tokens expire after 1 h.
- **Per-response limit.** Download v2 cuts every response after 30 min (`WriteTimeout`, `cmd/download/main.go:239`).
- **Auth timing.** Auth runs only at request start (`middleware/auth.go:544-728`).
- **Re-encryption load.** Every header call is one re-encryption gRPC call over a single shared connection, with a 10 s timeout. The database pool has 10 connections per replica.

In this app:
- The browser already holds the full file list (`datasets/[datasetId]/page.tsx:50` → … → `DownloadOptionsMenu` prop `files`).
- `lib/tar.ts` `planEntry(path, size, mtime)` plans one entry from a path and a total size.

## 4. Approaches considered

| Approach | Trade-off | Decision |
|---|---|---|
| **A. Compact selection mask in the GET URL, TAR laid out from the listing** | No IDs, no POST, no state. Resume unchanged and cheap. First byte after the listing only. URL grows with dataset size: about 48,000 files before a worst-case scattered selection passes 8 KB. A changed dataset invalidates old links with a clear error. Edit-list files fail. | **Chosen by the team** |
| B. POST the selection, server stores a manifest, short GET link | Any size and pins everything, but needs shared storage the app does not have. | rejected |
| C. Several TARs of ≤ 200 files | Smallest change, but many downloads instead of one archive. | rejected |

## 5. Design

### 5.1 Canonical order (shared)

New module `frontend/src/app/lib/tarSelection.ts`, used by both the client and the route.
- `canonicalOrder(files)` sorts by `filePath`, then by `fileId`, with plain JavaScript string comparison (`<`).
- Index `i` means the i-th file in canonical order.

### 5.2 Selection parameter `sel`

There are two encodings. The client produces both and sends the shorter one.
- **Ranges:** `r` followed by ranges separated by `.`. Each range is `a` or `a-b` (inclusive), and the ranges are strictly increasing and non-overlapping. Example: `r0-4999.5100.5200-5300`. Only unreserved URL characters are used.
- **Bitmap:** `b` followed by base64url (no padding) of `ceil(count / 8)` bytes. Bit `i` is file `i`, least significant bit first within each byte. Bits past `count` are zero.
- **Canonical only.** Decimal numbers have no leading zeros and are bounds-checked before any range is expanded. A bitmap must re-encode to exactly the input (Node decodes both `AQ` and `AR` to `0x01`).

The worst case for 40,000 files is 6,667 characters. Typical selections need a few dozen.

*Shortcut: no compression. If datasets above about 48,000 files with scattered selections appear, add deflate before base64url.*

### 5.3 Fingerprint parameter `v`

`v` is a 64-bit FNV-1a hash, as 16 lowercase hex characters, over the UTF-8 of `JSON.stringify` of the canonical-order list as `[fileId, filePath]` pairs. JSON framing is unambiguous; a tab and newline join is not, because paths may contain those characters (Codex review).
- It is implemented once in `tarSelection.ts` as a synchronous pure function, and used by both client and route.
- The hash input is the canonical order itself. Any change that could move a position therefore changes `v`: an added, removed or renamed file, or a different ID. Paging order and page size do not.
- *Our call:* FNV-1a instead of SHA-256. `v` detects accidental change; it is not a security control. A synchronous hash works in any browser context, including plain HTTP where `crypto.subtle` is missing, and needs no async step in the client.

### 5.4 Route: `GET`/`HEAD /api/datasets/{datasetId}/download.tar?sel=…&v=…`

Before the response, the route makes **no per-file backend calls**:

1. Require exactly one `sel` and one `v`. `sel` longer than 8,000 characters, or `v` not 16 lowercase hex characters → 400.
2. Fetch dataset metadata (for `mtime`, as today) and list the dataset with `pageSize=1000` (§5.8). Apply `canonicalOrder` and compute the fingerprint.
3. Fingerprint differs from `v` → **409**: "The dataset's file list has changed since the page was loaded. Reload the page and select again." Any change gives 409 until reload. This is inherent in a positional mask.
4. Decode `sel` against `count`. Malformed, out of range, not increasing, wrong bitmap length, non-zero padding bits, or empty → **400**.
5. **Lay out the TAR from the listing.** Each entry uses `planEntry(filePath, C4GH_HEADER_LEN + size, mtime)`, with `C4GH_HEADER_LEN = 124` as a named constant. The regions are the same as today: PAX, USTAR, c4gh header, content, padding, trailer. Total length and offsets follow.
6. **ETag** = SHA-256 over `sda-tar-v2`, the recipient `pemChecksum`, `mtime`, `C4GH_HEADER_LEN`, and for each entry `fileId`, `size` and `filePath`. It is truncated as today. Unlike v1, it covers everything the layout depends on (finding 5). The new layout version means partial downloads from before the deploy restart.
7. Range handling, `If-Range` and the 200/206 responses work as today, using the new regions.

**While streaming:**
- **Headers are fetched just in time,** with a prefetch window: up to `HEADER_PREFETCH = 16` header requests in flight ahead of the stream position, in order. The memory used is negligible. A Range request that starts mid-archive fetches headers only from its start entry onwards.
- **Every header is checked.** A header whose length is not `C4GH_HEADER_LEN` aborts the stream. The route logs the `fileId` and says "has a data edit list; not supported in TAR yet". The response has already started, so the user sees a failed download. That is the accepted limitation until §9.
- **Every ranged upstream response must be 206 with a matching `Content-Range`.** Anything else aborts the stream (finding 13). Otherwise an upstream that ignores `Range` would deliver the wrong bytes at the right length. The existing exact-length check stays.
- **Content is fetched in chunks** (phase 2): `Range` requests of at most `CONTENT_CHUNK_BYTES = 64 MiB`. Download v2 cuts every response after 30 min, so a chunk must finish even for a slow client: 64 MiB in 30 min is 0.3 Mbit/s (1 GiB would need 4.8 Mbit/s).

**Removed:**
- **`?fileIds=`.** It now answers 400 with "This download link is outdated. Reload the page and select again." Old resumes could not have continued anyway, because the layout version changed.
- **`probeAll`, `probeOne` and the per-file `HEAD /content`.**
- **The no-parameter whole-dataset path.** "Select all" goes through `sel` as `r0-<count-1>`.

### 5.5 Client: `DownloadOptionsMenu.tsx`

- When `files` changes, compute the canonical order and the fingerprint in one `useMemo`. Both are synchronous.
- URL building is a pure function in `tarSelection.ts`: `buildTarDownloadUrl(datasetId, orderedFiles, selectedIds, v)`. It is called synchronously in the click handler, which then clicks the anchor as today, so the click stays inside the user's gesture.
- **There is no file-count cap.** If the built URL would exceed 8,000 characters, the item is disabled with the reason "Selection too scattered for a dataset this large: select fewer, contiguous ranges or a folder." The route's 400 is only a backstop.

### 5.6 Constants (`lib/constants.ts`)

- `MAX_TAR_SELECTION` is removed.
- New: `C4GH_HEADER_LEN = 124`, `HEADER_PREFETCH = 16`, `CONTENT_CHUNK_BYTES = 64 * 2 ** 20`, `MAX_SEL_LENGTH = 8000`. Each has a one-line comment giving the why.

### 5.7 What still limits a download

- **Listing time.** This is now the only work before the first byte. It took 0.7 s locally for 40,000 files with `pageSize=1000`. It must stay well under the proxy inactivity timeout (about 50 s) for the largest datasets. Measure it in staging.
- **Throughput for many tiny files.** One header call per file happens during streaming. The prefetch window hides its latency.
- **Token lifetime** (#103). Every chunk is a new upstream request, so an expired token fails the next chunk. This is unchanged from today, and out of scope.

### 5.8 Listing page size

`fetchDatasetFiles` (`actions/datasets.ts:81-104`) sends `pageSize=1000`. This also speeds up the dataset page itself.

### 5.9 Resume hardening (phase 1, before the cap is lifted)

These fix today's route too. They must ship with the cap removal: large downloads are the ones that get paused, and an unbounded read-ahead lets one slow client hold gigabytes.
- Answer 412 on an `If-Match` that does not match (finding 6).
- Allow resuming exactly at a header start (`pos > r.start` in `isInsideC4ghHeader`, finding 9).
- Set `Cache-Control: no-store, no-transform`, so Next.js compression cannot gzip the TAR (finding 11).
- Bound the `Readable.from` read-ahead by object count or turn off object mode (finding 12).

## 6. Phases

1. **Selection, layout and resume hardening (the #124 core and the demo):** §5.1–5.6, §5.8, §5.9 and the 206/`Content-Range` check. The cap is removed last.
2. **Content chunks** (§5.4).

## 7. Acceptance criteria and checks

Verification gate, from `frontend/`: `npm test`, `npm run lint`, `npm run format`.

**Phase 1**
- Unit tests, `tarSelection.ts`:
  - encode/decode round trip for one file, all files, first and last index, scattered, and a count that is not a multiple of 8;
  - the shorter encoding is picked;
  - malformed inputs are rejected;
  - the worst-case bitmap for 40,000 files is ≤ 6,700 characters;
  - the fingerprint changes when one file is added or removed, an ID changes, or a `filePath` changes;
  - `buildTarDownloadUrl` contains no `fileId`.
- Route tests, with `fetch` mocked:
  - **no `/header` or `/content` call happens before the handler returns its `Response`** (the core property);
  - the `Content-Length` equals the bytes streamed;
  - the same selection gives the same ETag on two requests, and the ETag changes when a `size`, `filePath` or `mtime` changes;
  - a wrong `v` gives 409, a malformed `sel` gives 400, and `fileIds` gives 400;
  - a header of 216 bytes aborts the stream, and no bytes of later entries are sent;
  - a Range request inside content gives 206 and fetches headers only from its start entry on;
  - at most `HEADER_PREFETCH` header requests are in flight.
- **Dev stack sanity check** (throwaway): for every file of the 40,000-file dataset, listing `size` = `HEAD /content` `Content-Length` and the `/header` length = 124. The backend code already says both (§3); this confirms the dev data, and no runtime fallback is planned.
- **Dev stack measurement** (throwaway `bench.local.test.ts` pattern): time to first byte for 200, 5,000 and 40,000 files via `sel`, recorded next to the old 3.4 / 8.8 / 47.6 s. Expected: about equal across sizes, close to the listing time. A resume inside content returns 206, and the joined TAR lists every file (`tar -tf`).

Also in phase 1: one route test per item in §5.9, and an upstream 200 to a ranged request aborts the stream.

**Phase 2:** route tests for chunk boundaries (a file larger than `CONTENT_CHUNK_BYTES`, with the constant lowered in the test).

**Not checkable locally:** a real Firefox pause and resume, and behaviour behind the staging proxies. Do these in staging. The dev fixture stores one body and header for all 40,000 files, so it cannot catch swapped payloads; the route tests use distinct files for that.

**Known limitation, not fixed here:** a resume whose saved offset falls inside a Crypt4GH header gets a 200, and Firefox cancels it. SDA re-encrypts with a fresh ephemeral key on every call, so header bytes differ between requests and the route cannot splice them. The chance is the header share of the archive (124 bytes per file): negligible for large files, real for many tiny ones. A fix needs deterministic re-encryption from SDA.

## 8. Demo for Day 2

1. The URL for 5,000 selected files before (`fileIds`, about 110 KB with 21-character IDs) and after (`sel` + `v`, a few dozen characters).
2. Time to first byte for 200, 5,000 and 40,000 files, before and after.
3. A resume inside content returns 206, and the joined TAR lists every file.
4. The 409 when the file list has changed.

## 9. Follow-up: files with data edit lists

Today such files abort the TAR. Two ways to support them, to be decided later:
- **Backend:** the listing returns each file's re-encrypted header length. The listing query does not select the header today (`cmd/download/database/database.go:40-51`), so this is an SDA issue.
- **App:** on a header-length mismatch, fall back to probing each file's header before the response, as the code does today. Only datasets known to contain edit lists would pay for it.

How likely they are (SDA source, `main` @ `d31a2497`):
- Ingest stores the submitter's header unchanged, edit list included (`sda/cmd/ingest/ingest.go:572-591`).
- sda-cli and the Go `crypt4gh encrypt` never write one. Python `crypt4gh rearrange --range` does. No SDA test uploads one.
- Which archived files have one cannot be told from the database without decrypting with the archive key.
- Fixing the length during streaming does not work: `Content-Length` and every offset have already been sent.

## 10. Left to the builder

- Module, function and test names beyond those above.
- Exact error texts, apart from the meaning of the 409 and 400.
- Whether the prefetch window is a small queue or a lookahead over the region list.

## 11. Open question for the room

Does a positional mask count as "no file IDs in the URL" in #124's sense, or does it only meet the letter of it?

## 12. Codex review of this design (2026-12-03)

Codex (`gpt-6.2-astra`, xhigh) said "not ready to plan as written". How we handled it:
- **Fixed here:** ambiguous fingerprint framing (§5.3); wire grammar and canonical bitmaps (§5.2, §5.4); upstream 206 check, bounded read-ahead, `If-Match`, `no-transform` moved into phase 1 (§5.9, §6); chunk size 1 GiB → 64 MiB.
- **Accepted as known:** edit-list regression (§2, §9); resume inside a header (§7); about 20 MiB of planned TAR headers per 40,000-file request.
- **For the room:** the UI selects one page at a time (at most 120 visible files per click), so 5,000 files take 42 clicks; and whether a reversible positional mask meets #124 (§11).
- **Not adopted:** a POST that issues a signed cookie scoped to the GET path. It keeps the selection out of the URL, but adds signing keys and cookie limits; revisit if the room reads #124 as selection privacy.
