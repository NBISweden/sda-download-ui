# Bulk download review: issue #124 and `docs/tar-download.md`

**Team:** Owls (Johan Viklund, Henrike Wiemker, Jonas Hagberg, Mattias Nyberg) · **Date:** 2026-12-03 · **Branch:** `owls/124-bulk-download` · **Status:** input to the #124 design; no code changed

## Summary

- The cap of 200 has two reasons, stated in the commit that set it (`a0e7a59`): the request line must stay under 8 KB, **and** "to avoid DoS risks". With production IDs of about 21 characters, about 370 IDs fit in 8 KB. The URL is not what limits us today.
- The real cost is the preparation before the first byte. Every TAR request, including every resume, lists **the whole dataset**: 400 sequential calls for 40,000 files. It then makes two backend calls per selected file, one of which makes the backend re-encrypt the header. Measured on the local dev stack: 3.8 s for 200 files, 9.0 s for 5,000, **47.6–58.9 s for 40,000**.
- Firefox resumes only GET downloads (`HttpBaseChannel.cpp:4456`). A plain switch to POST therefore removes resume. This is why the issue proposes POST then GET.
- `docs/tar-download.md` and the code have drifted apart on almost every safety promise. The doc's "header-length violation → 502" check does not exist. Its "clean 200" fallback makes Firefox cancel the resume. Firefox sends `If-Match`, which the route ignores.
- Three independent AI reviewers (Opus, Codex, Gemini) each found all three drifts we already knew about. Gemini also made one confident arithmetic error, which we rejected.
- Firefox and Safari cannot write to a user-chosen folder, and both vendors oppose the API. There is no way around the File System Access API for them, so a single resumable GET download (TAR) remains the best browser-only path. The open choice is how to send the selection and how to cut the preparation cost.

## 1. Decision trail

| Date | What | Source |
|---|---|---|
| 2026-05-07 | Decision document recommends Option A (`sda-cli` handoff) for full datasets and Option C (per-file clicks) for small batches. Option B (browser-only) is optional. | `docs/dataset_download.md` §5, commit `2bcc9da` |
| 2026-06-05 | TAR route proposed as a "server-side variant of Option B". Plans HEAD `/header` plus lazy header fetch, 1,000 IDs per URL, and an uncapped whole dataset. | `docs/tar-download.md`, commit `d68718e` |
| 2026-06-10/18 | TAR implemented. The PR text already says "one `GET /files/{id}/header` + one `HEAD /files/{id}/content` per file", so the drift from the doc existed from the first implementation, and the doc was never updated. | PR #125 (closes #116), PR #127 (resume) |
| 2026-06-11 | Cap lowered to 200: "keep the request line limit <8KB and to avoid DoS risks … can be relaxed once we implement logic to not pass fileIDs as url params". | commit `a0e7a59`, `frontend/src/app/lib/constants.ts:1-4` |
| 2026-06-26 | Option A built: the `sda-cli` command is shown for whole datasets. | PR #136 (closes #119) |
| 2026-08-11 | File System Access folder download built for Chromium. TAR becomes the fallback for browsers without it, which in practice means Firefox and Safari. | PR #148 (#118) |
| 2026-09 | FSA resume (#173) and a "Download to folder" option for whole datasets (#185). | PRs #173, #217 |

Why TAR was built rather than Option C (per-file clicks): **not found**. Issue #65 asked for "a meeting where we discuss and decide the way forward", and no outcome is recorded there. PR #125 does not explain the choice either.

## 2. Method: three independent reviews

We gave one brief, unchanged, to three reviewers. It contained the four files (`docs/tar-download.md`, the route, `tar.ts`, `DownloadOptionsMenu.tsx`) and four questions: assumption table with evidence, doc-vs-code drift, right approach, and a Firefox pre-mortem. The brief contained none of our findings.

- **Opus** (Claude subagent, read-only in the repo).
- **Codex** (`codex exec -s read-only`, model `gpt-6.2-astra` from `~/.codex/config.toml`, effort xhigh).
- **Gemini 4 Neon** (via the web session; files inlined because Gemini cannot read the repo). The account did not offer Carbon. The first two attempts failed on login.

`/codex:adversarial-review` was not used: it reviews a git diff, and this doc has none.

**Contamination note:** our untracked measurement script (`bench.local.test.ts`) was in the working tree while Codex and Opus ran. Both saw it. It contains no conclusions, but its resume test hints at the "header start" case. That finding is therefore backed by our own measurement, not by the reviewers alone.

### Canary: three drifts we knew before the reviews

| Known drift | Opus | Codex | Gemini |
|---|---|---|---|
| Route GETs every header up front; doc says HEAD + lazy fetch | found | found | found |
| Cap is 200; doc says 1,000 | found | found | found |
| Whole-dataset path is capped; doc says uncapped | found | found | found |

All three passed the canary.

## 3. Merged findings and our verdicts

"Found by" lists the reviewers that raised the finding on their own. Findings that only one reviewer raised were checked by us before they count.

| # | Finding | Found by | Our verdict and evidence |
|---|---|---|---|
| 1 | Every request lists the whole dataset, 100 per page, before filtering, even for one file | Opus, Codex, Gemini | **Confirmed and measured.** `route.ts:121-125`; `actions/datasets.ts:81-104` sends no `pageSize` and uses `cache: "no-store"`. The dataset page makes the identical calls (`datasets/[datasetId]/page.tsx:50`). 400 calls, 4.0 s for 40,000 files; 0.7 s with `pageSize=1000` (API max). |
| 2 | Header GET (re-encryption) + content HEAD for every file before the first byte, also on HEAD and every resume | Opus, Codex, Gemini | **Confirmed and measured.** `route.ts:168-195, 420-450`. 43.6 s for 40,000 files. |
| 3 | Doc's plan (HEAD `/header` + lazy fetch) would not have been cheaper | Opus (upstream `files.go` re-encrypts on HEAD) | **Confirmed by measurement:** HEAD `/header` took 0.97–1.16 s per 2,000 files, GET took 0.50–0.71 s (two runs each). |
| 4 | HEAD `/content` is redundant for length: the listing's `size` equals it | Opus | **Confirmed.** Spec `swagger_v2.yml:864-870` ("excluding the re-encrypted header"); dev: listing `size` 1052 = HEAD `Content-Length` 1052. The HEAD is still used for the content ETag. |
| 5 | "Header-length violation is detected → 502" does not exist; header length, content length and mtime are not in the ETag | Opus, Codex, Gemini | **Confirmed.** `route.ts:450-477`. If the header length changes between attempts, the layout shifts under the same ETag. Firefox still catches it because its entity ID includes the size (Opus); clients without validators, such as curl, would splice wrong bytes. |
| 6 | Firefox resumes with `Range` + `If-Match`, not `If-Range`; the route ignores `If-Match` and honours any `Range` without `If-Range` | Opus, Codex | **Confirmed** in Gecko `nsHttpChannel.cpp:1987-2016` and `route.ts:198-199`. |
| 7 | Firefox cannot resume a non-GET download | Opus, Codex | **Confirmed:** `HttpBaseChannel.cpp:4456-4457` returns `NS_ERROR_NOT_RESUMABLE`. A switch to POST-only download, as the comment in `constants.ts` suggests, loses resume. |
| 8 | A resume answered with 200 is not a "clean" fallback; Firefox cancels | Opus, Codex | **Confirmed:** `nsHttpChannel.cpp:3336-3345` cancels with `NS_ERROR_NOT_RESUMABLE` when resuming from a non-zero offset. |
| 9 | A resume starting exactly at a Crypt4GH header start is refused, although resending the whole header would be safe | Opus, Codex | **Confirmed by measurement:** resume at byte 205,312 (start of entry 100's header) → 200; at 205,612 (inside content) → 206, and the joined TAR lists all 200 files. Check in `route.ts:567-572` uses `pos >= r.start`. |
| 10 | The session token is captured once; if it expires mid-stream the TAR breaks, and logging in again clears the public key | Opus, Codex (Gemini partly) | **Confirmed in code:** `route.ts:115`; `lib/auth.ts:103-110, 137-138` (`token.publicKey = null` at login); no refresh (#103 is open). Production token TTL unknown. |
| 11 | Next.js compression may gzip the TAR, drop `Content-Length` and break byte ranges | Codex | **Preconditions confirmed:** `next.config.ts` does not set `compress: false`; the bundled mime-db marks `application/x-tar` compressible; the route sends no `no-transform`. Codex reports observing it; we did not reproduce it end to end. Must be tested through the real ingress. |
| 12 | `Readable.from(..., { highWaterMark: 256 * 1024 })` is in object mode, so it buffers up to 262,144 chunks, not 256 KB | Codex | **Confirmed:** Node 24 reports `objectMode true`, `readableHighWaterMark 262144`. A slow client can make the server read far ahead into memory. |
| 13 | A ranged upstream request answered with 200 would be accepted and spliced from byte 0 | Opus, Codex | **Confirmed in code:** `route.ts:300` checks only `.ok`. |
| 14 | `filePath` may be duplicated in a dataset; the route does not de-duplicate, so extraction overwrites | Opus | **Confirmed:** spec `swagger_v2.yml:214` ("several files in the dataset share the path"); no de-duplication in `route.ts:133-140`. |
| 15 | `filePath` is not sanitised (`..`, leading `/`) | Opus | **Confirmed:** no such check in `lib/tar.ts`. |
| 16 | Memory estimate "~1.2 MB for 10k files" is wrong | Opus, Codex | **Confirmed by arithmetic:** USTAR blocks alone are 512 B × 10,000 = 5.12 MB (`tar.ts:28`). |
| 17 | Up to 64 concurrent upstream calls per request, not 32 | Opus, Codex | **Confirmed:** 32 workers × (GET + HEAD) in parallel, `route.ts:31, 385-435`. |
| 18 | Sort is UTF-16 order, not byte order | Opus, Codex | **Confirmed,** harmless for determinism. |
| 19 | Doc's reason for rejecting ZIP is wrong | Opus, Codex | **Not checked by us.** Opus: the conclusion holds but the reason is the CRC, not the central directory. |
| 20 | UI drift: TAR uses a JS-created anchor, not a plain `<a download>`; no whole-dataset TAR entry | Opus, Codex, Gemini | **Confirmed,** `DownloadOptionsMenu.tsx:82-89`; `route.ts:95, 137`. Minor. |
| 21 | Gemini: `MAX_USTAR_SIZE = 8 ** 11 - 1` is 8 TiB, so the "8 GiB" comment in `tar.ts` is wrong | Gemini | **Rejected.** 8¹¹ = 8,589,934,592 = 8 GiB. The comment is right. |

## 4. Assumptions in `docs/tar-download.md`

| Doc claim | Evidence | Verdict |
|---|---|---|
| A1: header `Content-Length` constant per (fileId, key) | SDA spec `swagger_v2.yml:479-486, 520-526`: header bytes are implementation-dependent; the spec gives no length guarantee. Dev: all 40,000 entries had the same 2,048-byte layout (one shared base object). | unverified as a contract |
| A2: a header fetched in a request is spliced, never resumed mid-header | `route.ts:216-225, 263-278, 450` | verified |
| A3: `/content` byte-stable with Range and stable ETag | spec `swagger_v2.yml:25-27, 59-62` | verified |
| A4: session lasts the whole transfer | `route.ts:115`; `lib/auth.ts:103-110`; no refresh in `frontend/src` | unverified (prod TTL unknown) |
| A5: one concurrent bulk download per user | not enforced, `route.ts:374-403` | unverified as behaviour; not a limit |
| A6: dataset immutability "(spec)" | spec's immutability is per `fileId` (`swagger_v2.yml:59-62`), not per dataset | refuted as a spec claim |
| "32 concurrent HEADs" | `route.ts:31, 385-435`: GET + HEAD per worker | refuted |
| "Pre-stream latency single-digit seconds even for huge datasets" | measured 47.6–58.9 s for 40,000 files, locally | refuted |
| "~1.2 MB total for a 10k-file pass" | USTAR blocks alone 5.12 MB (`tar.ts:28`) | refuted |
| "Header-length violation is detected and surfaced as 502" | no check, `route.ts:450-477` | refuted |
| "Selection cap 1,000; whole dataset uncapped" | `constants.ts:4`; `route.ts:105-110, 151-159` | refuted |
| Mid-header range → "clean 200" | Firefox cancels, `nsHttpChannel.cpp:3336-3345` | refuted for Firefox |
| Browser download managers speak `Range` + `If-Range` | Firefox sends `If-Match`, `nsHttpChannel.cpp:1987-2016` | refuted for Firefox |

## 5. Measurements

**Setup:** local SDA dev stack (`dev-tools/sda-dev-stack.yml`, profile `seed-large-dataset`, dataset `EGAD00000040000` with 40,000 small files of 2,048 bytes per TAR entry). Token from `mockauth`, throwaway X25519 key. The real route handler was called in-process from a throwaway vitest script, with the session and config mocked and the cap lifted. No product code was changed. There is no network latency between the app and the backend, so production will be slower.

| Selection | Response ready (first byte possible) | Listing (400 calls, sequential) | GET header + HEAD content per file |
|---|---|---|---|
| 200 files | 3.4–3.8 s | 3.5 s | 0.3 s |
| 1,000 files | 4.3 s | not split | not split |
| 5,000 files | 8.8–9.0 s | 4.0 s | 4.9 s |
| 40,000 files | 47.6 s and 58.9 s (two runs) | 4.0 s | 43.6 s (about 1.1 ms per file) |

- First listing against a freshly started stack: 71 s (cold).
- Listing with `pageSize=1000`: 0.7 s for 40,000 files (40 calls).
- Header GET vs HEAD, 2,000 files, 32 in parallel: GET 0.50–0.71 s, HEAD 0.97–1.16 s.
- **Resume:** a 200-file TAR (410,624 bytes) interrupted at 205,612 (inside content) and resumed with `Range` + `If-Range` returned **206** with `Content-Range: bytes 205612-410623/410624`. The joined file lists 200 entries in `tar -tf`. Interrupted at 205,312 (start of a header): **200**, full restart.
- Process memory (whole vitest run, 40,000 files): 567 MB max RSS. Not attributed to the route alone.

Not run: a real browser pause and resume, the Next.js server and ingress, production latency, and decryption of the extracted files.

### After #124 (branch `owls/124-4-client`, 2026-12-03)

Same setup and dataset; the route now selects with `sel` + `v` and lays the TAR out from the listing.

| Selection | Response ready, before → after | First byte, after | Calls before the response, after |
|---|---|---|---|
| 200 files | 3.8 s → 1.75 s | 1.76 s | 1 metadata + 40 listing pages |
| 5,000 files | 9.0 s → 0.98 s | 0.98 s | 1 metadata + 40 listing pages |
| 40,000 files | 47.6 s → 1.46 s | 1.47 s | 1 metadata + 40 listing pages |

- **No per-file calls before the response** at any size; headers are fetched while streaming, 16 ahead. The 200-file run includes the first, cold listing (1.5 s).
- **Sanity check, all 40,000 files:** listing `size` = `HEAD /content` length for every file, and every `/header` is 124 bytes (0 mismatches).
- **Resume, 200 files, `Range` + `If-Match`:** at a header start (205,312) **206** (was 200), inside content (205,612) **206**. Both joined files list 200 entries in `tar -tf`. Compared with the uninterrupted TAR, the joined file differs only inside the re-encrypted c4gh headers from entry 100 on (9,975 bytes, 0 outside header regions): expected, since SDA re-encrypts with a fresh key per request.
- **URL** for the first 200 files: 88 characters (`sel=r0-199`).
- Still not run: a real browser, the Next.js server and ingress, staging latency, decryption of the extracted files (no crypt4gh CLI here), and a dataset with distinct file bodies.

## 6. Stepping back: ways for Firefox and Safari users to get more than 200 files

Browser support comes from [MDN browser-compat-data](https://github.com/mdn/browser-compat-data) (`main`, read 2026-12-03).

| Way | Firefox | Safari | Resume | New server state | Demo by tomorrow |
|---|---|---|---|---|---|
| **A. TAR via GET, selection sent compactly** (`pathPrefix` for folders, or index ranges over the sorted listing) | yes (plain download) | yes | yes, whole archive | none | `pathPrefix`: likely |
| **B. TAR via POST selection → short GET URL** (manifest stored server-side) | yes | yes | yes, if the GET is stable | yes (expiring manifest) | possible |
| **C. Several TARs of ≤ 200 files** | yes | yes | per part | none | yes |
| **D. Service Worker streams one archive** (decision doc Option B) | SW 44, `Response.body` stream 65 | SW 11.1, stream 10.1 | no, the whole archive restarts | none | risky |
| **E. `sda-cli` with an exported file list** (`--from-file`) | n/a | n/a | yes (CLI) | none | yes |
| **F. Per-file clicks** (Option C) | `download` attr 20 | 10.1 | per file | none | yes; multi-download prompts not checked |
| ~~G. `showDirectoryPicker` / FSA in Firefox, Safari~~ | not supported | not supported | – | – | dropped |
| ~~H. Origin Private File System~~ | 111 | 15.2 | – | – | dropped |

Why the two are dropped:
- **G.** `api.Window.showDirectoryPicker` is unsupported in both, and both vendors oppose it. Mozilla: "position: negative" ([mozilla/standards-positions#154](https://github.com/mozilla/standards-positions/issues/154), 2021-06-17: "overall this is still harmful"), deferred again in [#738](https://github.com/mozilla/standards-positions/issues/738) (2023-01-24). WebKit: "position: oppose" ([WebKit/standards-positions#28](https://github.com/WebKit/standards-positions/issues/28), 2023-02-08). There is no nicer way around it.
- **H.** OPFS (`api.StorageManager.getDirectory`) writes to the origin's private storage, not to a folder the user can see. The files would still need a download to get out.

Notes on D: the only source for Service Worker download limits we found is the StreamSaver.js README, not a browser vendor. It says Firefox idles a service worker after 30 s and that the pattern needs a hosted helper or popup. B also conflicts with the design goal "no new persistent server state" (`docs/tar-download.md` §2) unless the manifest lives only in memory on a single replica.

Whatever way is chosen, findings 1–2 apply to A–C: the preparation cost has to come down, or the cap has to become a limit on bytes or time instead of on file count. Cheap steps measured or confirmed above: `pageSize=1000` (4.0 → 0.7 s), list only `pathPrefix` when the selection is a folder, and take content length from the listing instead of a HEAD per file.

## 7. Open questions for the team

1. **Who hits the 200 limit today, and what are they downloading when they do?** A whole folder points to way A with `pathPrefix`. Hand-picked files point to B or C. Very large downloads point to E.
2. Is one resumable archive a requirement, or is "all my files, in a few clicks" enough? If it is enough, C is a small change.
3. Do we fix the resume bugs (findings 5–13) before raising any cap? Several of them make Firefox fail today, independent of #124.

---

## Appendix A: Codex review (verbatim)

Only change: absolute local paths shortened to repo-relative ones.

## 1. Assumptions and claims

`route.ts` and `route.test.ts` below refer to the bulk endpoint. I checked the SDA contract at **v3.1.55**, the dev stack’s default version. A verified API contract establishes what SDA promises. Production latency, ingress configuration, and Firefox behavior end to end remain unmeasured. [Design](docs/tar-download.md:1) · [Bulk route](frontend/src/app/api/datasets/[datasetId]/download.tar/route.ts:59) · [TAR encoder](frontend/src/app/lib/tar.ts:167) · [Selection menu](frontend/src/app/components/DownloadOptionsMenu.tsx:42) · [SDA version pin](dev-tools/sda-dev-stack.yml:288)

| Claim | Evidence | Status |
|---|---|---|
| Preamble — implementation is proposed | GET and HEAD are implemented, and the menu invokes GET. `route.ts:59–70`, `DownloadOptionsMenu.tsx:82–88`. | refuted |
| §§1.1–1.3 — the existing Next.js per-file proxy reads the session cookie, forwards a bearer token, sends the recipient key to `/header`, and joins header and content | `serverToken.ts:46–54,123–129`, `api/files/[fileId]/route.ts:24–51,172–190`. | verified |
| §1.1 — the per-file proxy supports `Range`/`If-Range` with a stable tag | The range machinery exists. The tag is conditional on an upstream content ETag and a fixed key. `api/files/[fileId]/route.ts:100–113,132,197–210`. | verified |
| §§1.2, 2, 4, 7 — one selected TAR contains encrypted files at their original paths, preserving folders | The encoder uses `filePath` as the TAR name or PAX path. GNU tar listed a generated `nested/selected.c4gh` entry correctly. `route.ts:450–463`, `tar.ts:172–203`. | verified |
| §4 — every stored filename ends in `.c4gh` | The route uses the supplied path verbatim. The API specifies a dataset-relative string and gives `.c4gh` as an example. `route.ts:457–461`. [SDA file schema](https://github.com/neicnordic/sensitive-data-archive/blob/v3.1.55/sda/cmd/download/swagger_v2.yml#L792-L808) | unverified |
| §§1.2, 2, 4.1, 8, 10 — one-click TAR for a whole dataset or any selected subset, through two UI entry points | The dataset menu offers CLI and optionally folder download. The selected-files menu offers folder **or** TAR. The route also silently omits unmatched IDs if any requested ID matches. `DownloadActions.tsx:110–132`, `DownloadOptionsMenu.tsx:42–65,93–96`, `route.ts:133–158`. | refuted |
| §§1.3, 2, 7, 9 — browser TAR requires no install, Service Worker, new persistent state, or new backend service. It reuses the session and key | The browser initiates a same-origin download. The route uses the existing session and SDA endpoints, with request-local planning. `DownloadOptionsMenu.tsx:82–88`, `route.ts:80–92,171–195,374–404,417–435`. | verified |
| §9 — no new auth surface | Existing credentials and upstream authorization are reused. There is nevertheless a new cookie-authenticated GET/HEAD endpoint that initiates work across many files. `route.ts:59–92,121–125,420–434`. | refuted as written |
| §§1.3, 2, 6 — server-side variant of Option B, with multi-day unattended operation, archive compression, plaintext re-encryption, and intra-stream parallelism outside scope | The companion defines browser-side B. The implemented TAR writes framing and already-encrypted bytes, opening one content reader at a time. Multi-day operation is an explicit non-goal. `docs/dataset_download.md:77–84`, `docs/tar-download.md:28–36`, `route.ts:258–295,305–337`. | verified |
| §§3.1, 4.3, 9 — `/header` length is constant across requests for `(fileId,key)` | SDA specifies size for the individual response. It gives no cross-request length guarantee. The route measures each returned body independently. `route.ts:450–460`. [SDA header contract](https://github.com/neicnordic/sensitive-data-archive/blob/v3.1.55/sda/cmd/download/swagger_v2.yml#L434-L456) | unverified |
| §§3.1–3.2, 4.3 — header bytes may vary. Within one request the route uses the exact header it fetched and refuses a resume starting inside it | `route.ts:216–225,263–278,450–463,505–514,567–572`. [SDA re-encryption semantics](https://github.com/neicnordic/sensitive-data-archive/blob/v3.1.55/sda/cmd/download/swagger_v2.yml#L470-L485) | verified |
| §§3.3, 4.3, 9 — `/content` has stable encrypted bytes, length, recipient-independent ETag, and byte-range support | This is explicitly in the SDA contract. [Content metadata](https://github.com/neicnordic/sensitive-data-archive/blob/v3.1.55/sda/cmd/download/swagger_v2.yml#L514-L525) · [Range contract](https://github.com/neicnordic/sensitive-data-archive/blob/v3.1.55/sda/cmd/download/swagger_v2.yml#L553-L573) | verified |
| §3.4 — the session lasts through the transfer | Session expiry follows OAuth expiry. The route captures one token and reuses it on later file GETs. No transfer-duration evidence establishes this assumption. `auth.ts:103–115`, `route.ts:114–116,285–303`. | unverified |
| §3.5 — one concurrent bulk download per user | User behavior is unmeasured. As a limit, it is unenforced. The TAR menu has no active-download guard, and each request creates its own workers. `DownloadOptionsMenu.tsx:39–60`, `route.ts:374–403`. | unverified as behavior; refuted as a limit |
| §3.6 — the spec guarantees dataset immutability for a `datasetId` | The cited API’s immutability assumption is scoped to **file content by `fileId`**. The dataset listing is paginated. The route takes a fresh listing each time. `route.ts:121–139`. [SDA immutability scope](https://github.com/neicnordic/sensitive-data-archive/blob/v3.1.55/sda/cmd/download/swagger_v2.yml#L40-L44) · [Dataset listing](https://github.com/neicnordic/sensitive-data-archive/blob/v3.1.55/sda/cmd/download/swagger_v2.yml#L166-L175) | refuted as a spec claim; deployment invariant unverified |
| §§4, 4.1 — Node GET/HEAD route, optional CSV selection, region planner, Node `Readable`, native browser download | `route.ts:28,59–70,94–111,192–195,349–370`, `DownloadOptionsMenu.tsx:82–88`. | verified |
| §§4.2–4.4 — store-only TAR needs no trailing index. Given fixed metadata, framing and offsets are deterministic | `tar.ts:72–103,167–213`, `route.ts:482–551`. | verified |
| §4.2 — ZIP’s trailing central directory makes mid-stream HTTP resume effectively impossible | ZIP has the directory. A stable ZIP can serve an HTTP byte range anywhere, including before the directory. Regenerating a ZIP on demand adds metadata and CRC requirements. [PKWARE APPNOTE §§4.1.9, 4.3.6](https://pkware.cachefly.net/webdocs/casestudies/APPNOTE.TXT) · [HTTP byte ranges](https://datatracker.ietf.org/doc/html/rfc9110#section-14.1.2) | refuted |
| §§4, 4.2–4.3, 5.4 — the entire TAR is deterministic, and equal header length makes its strong ETag safe | Two permitted same-length re-encrypted headers can differ in bytes and receive the same tag. The byte-identity test supplies fixed header bytes on both requests. `route.ts:450–476`, `route.test.ts:90–93,127–136,415–424`. [Strong validator requirement](https://datatracker.ietf.org/doc/html/rfc9110#section-8.8.1) | refuted |
| §4.4 — optional block-aligned PAX, 512-byte USTAR, Crypt4GH header, content, zero padding, 1,024 zero trailer bytes. Regular entries only, mode `0644`, UID/GID zero | `tar.ts:28–37,78–94,172–211`, `route.ts:31–33,482–545`. | verified |
| §4.4 — paths are ordered byte-lexicographically | The comparator uses JavaScript string ordering. I checked that U+10000 sorts before U+E000 here and after it in UTF-8 byte order. `route.ts:133–140`. | refuted |
| §4.4 — `mtime` comes from `dataset.date` | Valid nonnegative dates become whole epoch seconds. Invalid and pre-epoch dates become zero. `route.ts:161–166`, `tar.ts:83–84`. | verified with that fallback |
| §4.5 — the route sets TAR MIME type, dataset attachment filename, `Accept-Ranges: bytes`, `no-store`, ETag, and precomputed length | Correct at handler level for a successful full response. A 206 advertises the selected range length and adds `Content-Range`. `route.ts:222–242`, `backendProxy.ts:43–46`. | verified |
| §§4.3–4.6 — the client sees that length and the advertised TAR byte offsets on the wire | With the installed Next middleware and `Accept-Encoding: gzip`, I observed gzip and removal of `Content-Length` on both 200 and 206. The 206 retained the raw TAR `Content-Range` and the same ETag. `route.ts:227–236`, `next.config.ts:3–32`, `next/dist/server/lib/router-server.js:142–145,318–320`. [HTTP offsets apply to the encoded representation](https://datatracker.ietf.org/doc/html/rfc9110#section-14.1.2) | refuted as a guarantee |
| §§4.6, 5.2, 6 — matching `If-Range` plus a content offset yields 206. A header start or mismatching `If-Range` yields full 200 | Implemented for supported single ranges. Static regions also permit 206. An unsatisfiable range can yield 416. `route.ts:197–242,291–299,567–572`, `backendProxy.ts:51–66`. | verified |
| §§4.1, 4.6, 6–7 — browser managers speak the illustrated `Range` + `If-Range` protocol and pause/resume works | Firefox offers pause/resume, but its download path can send `If-Match`. Gecko cancels a nonzero resume answered with 200. The route reads only `If-Range`. `route.ts:197–201,216–225`. [Firefox download controls](https://support.mozilla.org/en-US/kb/where-find-and-manage-downloaded-files-firefox) · [Gecko request](https://github.com/mozilla-firefox/firefox/blob/main/netwerk/protocol/http/nsHttpChannel.cpp#L1848-L1878) · [Gecko response](https://github.com/mozilla-firefox/firefox/blob/main/netwerk/protocol/http/nsHttpChannel.cpp#L3105-L3113) | refuted as a blanket claim |
| §§4.6, 6, 8 — `curl -C -` can resume a download | curl supports resuming from the local output length. This endpoint also needs a valid session cookie, and a bare continuation offset supplies no identity guarantee. `route.ts:80–92,197–201`. [curl `--continue-at`](https://curl.se/docs/manpage.html#-C) | verified as a client capability |
| §§6–7 — closing the browser is brittle/browser-specific. Users use curl for this | No cross-browser restart result or usage measurement is supplied. The UI hands the TAR to the browser. `DownloadOptionsMenu.tsx:82–88`. | unverified |
| §§4.1, 5.1–5.3, 5.6, 9 — manifest uses two HEADs per file. Header GET is lazy, length-checked against HEAD, and cached on first emit. Bulk requires keyed `HEAD /header` | Each file gets a keyed header **GET** and a content HEAD together before response headers. Every header body is retained. The per-file proxy uses keyed header HEAD. `route.ts:168–195,420–435,450–463`, `api/files/[fileId]/route.ts:59–69`. | refuted |
| §§5.1–5.5 — manifest, offsets, total and tag precede the response. Streamer then emits static regions, drains one content reader, advances, and ends | Implemented using region starts, binary search, and an async generator. There is also a pending header that can be joined to the next chunk or flushed at range end. `route.ts:192–195,246–282,305–342,482–563`. | verified |
| §§4.5, 5.4, 6 — ETag uses layout version, recipient checksum, and ordered file ID/content ETag/path. Header bytes are excluded. Identical hash inputs survive restart | No process-specific input. The published tag is the **first 32 hex characters** of SHA-256. Missing upstream ETag falls back to the file ID. `route.ts:35–37,455–476`. | verified with those qualifications |
| §§4.3, 5.2, 6 — *any* relevant change invalidates resume and forces a clean 200 | Header length, content length, and mtime affect the layout but are absent from the hash. Even changes to hashed fields force 200 only when the client supplies the old `If-Range`. `route.ts:161–166,197–201,450–476`, `tar.ts:83–84,208–211`. | refuted |
| §5.7 — about 2 KB planning per file and 124 B per touched header | No heap measurement establishes either estimate. All selected headers are touched. SDA gives 120–140 bytes as typical for **one** data-encryption key. `route.ts:420–450`. [SDA header size](https://github.com/neicnordic/sensitive-data-archive/blob/v3.1.55/sda/cmd/download/swagger_v2.yml#L470-L482) | unverified |
| §5.7 — about 1.2 MB total for 10,000 files | USTAR blocks alone occupy **5,120,000 bytes**. The doc’s own 2 KB/file estimate gives about 20 MB before header bytes. `tar.ts:28,78,199–213`, `route.ts:385–404`. | refuted |
| §§5.1, 5.3, 5.7, 6, 11 — concurrency is 32 before streaming and one content read during streaming | **32 file workers per request**, each issuing two requests concurrently. Up to 32 HEADs **plus 32 GETs**. Content reads are serial. `route.ts:31,285–309,385–403,420–435`. | verified for workers and serial reads; refuted for 32 total probes |
| §6 — preparation repeats on every resume. Caching is future work | Even HEAD and a resume in the trailer list and probe before range evaluation. `route.ts:121–125,173–201,239–244`. | verified |
| §6 — preparation stays in single-digit seconds even for huge datasets | No production timing establishes this. The shipped guard rejects more than 200 before probing. `route.ts:151–173`. | unverified |
| §§6–8 — selections allow 1,000 IDs, whole datasets are uncapped, and a few hundred to a few thousand files is the working range | Both paths reject over **200**. `constants.ts:1–4`, `route.ts:102–111,151–158`, `DownloadOptionsMenu.tsx:42–64`. | refuted |
| §6 — header length is the only critical backend assumption, and drift yields 502 | No previous length is compared. Correct content length, content identity, and correct upstream range responses also matter. A missing content length becomes zero. A short content read fails the already-started stream. `route.ts:291–314,331–355,450–476,515–523`. | refuted |
| §7 — Option A requires `sda-cli`, downloads a dataset to a native folder tree, runs independently of the browser, and has no whole-archive resume concept | The CLI documents the dataset command, output directory, and preserved hierarchy. [sda-cli dataset download](https://github.com/NBISweden/sda-cli#download-all-files-of-a-dataset) | verified |
| §§1.3, 7, 10 — CLI is reliable for unattended multi-day transfers with these credentials | The UI gives a command that expects local credentials. No credential-renewal or multi-day transfer result is supplied. `DownloadActions.tsx:20–44`. | unverified |
| §7 — Option B proposes zero-install folder output on Chromium or ZIP elsewhere, preserving paths, with no whole-ZIP resume. Option C proposes separate flat downloads, no install, a live tab to dispatch files, and no whole archive | Those are the companion designs. The shipped selection menu implements folder or TAR. `docs/dataset_download.md:77–96,165–187,203–215`, `DownloadOptionsMenu.tsx:45–65`. | verified as option descriptions |
| §§7, 10 — B works for full datasets, C is reliable/best at 30–50, their tab/multi-day limits hold across browsers, and the install decision tree identifies the best option | No browser matrix, workload measurement, or user study establishes those thresholds. The tree itself routes “install allowed” to a TAR that requires no install. `docs/tar-download.md:265–283`, `DownloadOptionsMenu.tsx:45–65`. | unverified |
| §7 — backend dependencies are none for A/B/TAR and a Service Worker for C | TAR uses existing SDA services. A’s proposed UI handoff requires a bundle endpoint. B’s proposed ZIP path also uses a Service Worker. A Service Worker runs in the browser. `route.ts:417–435`, `docs/dataset_download.md:80–91,245–253`. [Service Worker specification](https://w3c.github.io/ServiceWorker/#service-worker-concept) | refuted as a comparison |
| §§8–10 — two plain download anchors, missing-key `title`s, zero/>1,000 disabled, TAR default, CLI linked, TAR pause/curl guidance available | Selected TAR uses a JS-created anchor behind a dropdown, with zero/>200 disabled and a tooltip component. Dataset CLI instructions and a CLI link exist. TAR help describes unpacking. `DownloadOptionsMenu.tsx:54–65,82–96`, `DropdownButton.tsx:54–75`, `DownloadActions.tsx:110–134`, `help-content.json:49–52,74–84`. | refuted except for missing-key gating on selected TAR and CLI guidance |

§10’s proposed cache key and possible return to Option B are recommendations. §11’s spinner, concurrency tuning, per-user limiting, caching, and power-user docs are open decisions. The proposed cache key omits authorization scope, expiry, layout version, mtime, and upstream versions, all relevant if a cached entry is used to resume a transfer. `docs/tar-download.md:325–336`, `route.ts:80–92,161–166,469–476`.

## 2. Doc-vs-code drift

| Doc section | Implementation difference |
|---|---|
| §§1.2, 4.1, 6–8, 10 — entry points and limits | No whole-dataset TAR action in `DatasetDetails`. Selection uses TAR only when the directory picker is unavailable. The limit is 200 on **both** server paths. Missing-key help is a tooltip. The selected TAR action is a programmatic click. `DatasetDetails.tsx:40–45`, `DownloadActions.tsx:110–132`, `DownloadOptionsMenu.tsx:42–65,82–88`, `DropdownButton.tsx:54–75`, `constants.ts:4`, `route.ts:105–111,151–158`. |
| §§1.2, 4, 5.1 — what “the selection” means | Every request fetches dataset metadata and **all** listing pages before filtering. Mixed valid and unknown IDs silently produce a smaller archive. Duplicate IDs count against the cap before deduplication. URL decoding also precedes CSV splitting, so a comma inside an ID cannot round-trip. `route.ts:94–111,121–148`, `datasets.ts:106–116`, `DownloadOptionsMenu.tsx:82–86`. |
| §§3.2, 4.1, 5.1–5.3, 5.6–5.7, 9 — preflight | Eager header GET plus content HEAD for every selected file, on initial GET, HEAD, and resume. Up to 64 simultaneous upstream calls per request. No lazy fetch, comparison with a header HEAD, or per-user admission check. `route.ts:168–201,239–244,385–403,420–463`. |
| §§4.3–4.4, 5.3–5.4 — layout and identity | UTF-16 string sort, epoch-zero date fallback, region starts instead of an `entryStart[]` array, truncated digest, and file-ID fallback ETag. Neither lengths, mtime, nor actual recipient header bytes are bound. `route.ts:138–139,161–166,450–482,497–522`. |
| §§4.5–4.6, 5.2 — HTTP | `Content-Length` is per response. Ranges can start in static framing and can **end** inside a Crypt4GH header. Starting at the **first byte** of that header also forces 200, although replacing the entire header would be safe under the doc’s assumptions. Suffix and multipart ranges fall back to 200. HEAD evaluates `Range` and can return 206 or 416, despite HTTP defining range handling here for GET. `route.ts:197–242,340–342,567–572`, `backendProxy.ts:51–66`. [RFC 9110 §14.2](https://datatracker.ietf.org/doc/html/rfc9110#section-14.2) |
| §§4.3–4.6, 5.2 — browser-visible representation | The handler omits `no-transform`. Next’s compression middleware can remove the advertised length and gzip a raw TAR slice while preserving its raw `Content-Range` and ETag. Firefox can use `If-Match`, which the handler ignores. `route.ts:197–201,227–236`, `next.config.ts:3–32`, `next/dist/server/lib/router-server.js:142–145,318–320`. [Gecko resume request](https://github.com/mozilla-firefox/firefox/blob/main/netwerk/protocol/http/nsHttpChannel.cpp#L1848-L1878) |
| §§4.3, 5.2, 6 — upstream correctness and failures | The route accepts any successful upstream content status. If a nonzero upstream range is ignored with 200, it can return a correctly sized slice from the **wrong offset**. It checks neither `Content-Range` nor the GET’s ETag. Missing length can silently omit content. Header-length drift has no 502 path. `route.ts:291–321,331–355,450–461,515–523`. |
| §§5.5, 5.7, 6 — streaming and resource use | Header coalescing controls generator yields. It cannot control where a browser stops writing. Also, I checked the actual `Readable.from` options on Node 24.15: `highWaterMark: 256 * 1024` means **262,144 chunks**, because object mode is enabled. A slow client can cause substantial read-ahead. `route.ts:251–277,315–321,340–350`. [Node stream buffering](https://nodejs.org/api/stream.html#buffering) |
| §§6, 8, 10 — operating guidance | User-facing TAR help covers unpacking. The menu’s explanations cover the missing key and cap. Neither supplies the proposed authenticated curl or TAR resume workflow. `help-content.json:74–84`, `DownloadOptionsMenu.tsx:58–65`. |

## 3. Is this the right approach?

**Keep TAR if one native browser download is a requirement. Change how the selection is submitted and how the archive is identified before raising the cap.** With 36-byte IDs, 250 selections consume **9,249 bytes** for the CSV alone. A deployment with nginx’s default 8 KiB request-line buffer can return 414 before Next sees the request. The current constant explicitly cites request-line length. `DownloadOptionsMenu.tsx:82–86`, `constants.ts:1–4`. [nginx request-line limit](https://nginx.org/en/docs/http/ngx_http_core_module.html#large_client_header_buffers)

- **For one resumable TAR**, POST the selected IDs once. Validate the entire selection, pin its order, paths, mtime, exact recipient header bytes, content lengths, and strong upstream validators in a shared expiring manifest. Return a short authenticated GET URL. Bind it to the user and key, recheck access on GET, and use that same manifest on resume. Serve identity encoding, honor `If-Match` and `If-Range`, and verify upstream partial responses before forwarding bytes. This gives up statelessness and introduces manifest storage, expiry, and cleanup. It also removes repeated listing and probing from resume. A POST that directly streams the attachment would still leave the download manager without a stable GET URL. `route.ts:121–125,173–201,291–314,450–476`. [Firefox resumable-channel GET requirement](https://github.com/mozilla-firefox/firefox/blob/main/netwerk/protocol/http/HttpBaseChannel.cpp#L4135-L4143)
- **If the requirement is just “get all my selected files,”** the smaller change is to expose explicit TAR-part links, each bounded by encoded URL length and file count, with distinct filenames. Users give up one archive and one save action. A failed transfer costs one part. For users with the CLI installed, exporting the selected paths also fits its existing `--from-file` option. `DownloadOptionsMenu.tsx:82–88`, `route.ts:227–233`. [sda-cli list-file download](https://github.com/NBISweden/sda-cli#download-files-from-a-list-file)

I would set the new limit from measured time to first byte, slow-client memory, concurrent-user load, and a Firefox pause/resume through the deployment ingress. The two existing TAR suites passed **61 tests**. Their repeated-download fixture fixes header bytes and calls the handler directly. I separately checked GNU tar extraction metadata and the installed Next compression middleware. None of those checks establishes production throughput or a successful Firefox resume. `route.test.ts:90–93,127–146,415–424`.

## 4. June 2027 Firefox pre-mortem

Ranked by exposure in the current implementation, assuming the team either retains the cap or raises only the constant. These are forecasts.

1. **“I selected 201 files and the download action disappeared or is disabled.”** Firefox lacks `showDirectoryPicker` in the checked compatibility data, so it gets the capped TAR action. The dataset menu offers no whole-dataset TAR escape hatch. `FileSystemAccessBatchDownloadActions.tsx:815–828`, `DownloadOptionsMenu.tsx:42–65`, `DownloadActions.tsx:110–126`, `constants.ts:4`. [Browser compatibility data](https://github.com/mdn/browser-compat-data/blob/main/api/Window.json#L7208-L7229)
2. **“They raised the limit, but large selections fail immediately.”** Every ID still travels in the URL. The failure threshold depends on encoded ID length and ingress configuration. The menu clicks the link without reading an error response. `DownloadOptionsMenu.tsx:82–88`, `constants.ts:1–4`. [nginx 414 behavior](https://nginx.org/en/docs/http/ngx_http_core_module.html#large_client_header_buffers)
3. **“Nothing happens for ages. Resume takes just as long.”** Before sending response headers, every attempt lists the entire dataset and performs `2N` probes. Even a resume in the final trailer pays this cost. The TAR menu has no preparation-progress state. `route.ts:121–125,173–201,420–435`, `DownloadOptionsMenu.tsx:58–65,82–88`.
4. **“Firefox can’t show the total, or Resume fails.”** The installed middleware removed `Content-Length` on a gzip-negotiated 200 in my check. A later 206 can advertise a raw total. Gecko includes total size in its resume identity and checks it on resume. This is worth testing at ingress before attributing reports to Firefox. `route.ts:227–236`, `next/dist/server/lib/router-server.js:142–145,318–320`. [Gecko entity identity](https://github.com/mozilla-firefox/firefox/blob/main/netwerk/protocol/http/HttpBaseChannel.cpp#L4144-L4168) · [Gecko identity check](https://github.com/mozilla-firefox/firefox/blob/main/netwerk/protocol/http/nsHttpChannel.cpp#L3643-L3665)
5. **“It ran for hours, then failed and sent me to sign-in.”** Each later file GET uses the bearer captured at the start. An upstream failure after streaming starts tears down the body. A retry without a valid session gets a 307 to `/userinfo`. A fresh sign-in also clears the stored public key. `route.ts:80–91,114–116,285–303,353–370`, `auth.ts:103–115,131–139`.
6. **“It paused successfully, but now I have to start over.”** Firefox resumes at the saved partial-file length. A start anywhere in a Crypt4GH header, including its first byte, gets 200. Gecko cancels that nonzero resume. Joining server-side chunks cannot prevent this offset from occurring. `route.ts:216–225,251–277,567–572`. [Firefox partial-file offset](https://github.com/mozilla-firefox/firefox/blob/main/toolkit/components/downloads/DownloadCore.sys.mjs#L2574-L2584) · [Gecko handling of 200](https://github.com/mozilla-firefox/firefox/blob/main/netwerk/protocol/http/nsHttpChannel.cpp#L3105-L3113)
7. **“Downloads stall or die when several people use them.”** Independent requests multiply the 32-worker preflight. Slow consumers can queue many chunks under the object-mode watermark, and retrying repeats the probes. `route.ts:31,349–350,385–403,420–435`, `DownloadOptionsMenu.tsx:54–65`.
8. **“It finished, but a file is missing or won’t decrypt.”** Mixed stale/current selections can silently lose entries. A missing content length can produce a header-only member. An ignored upstream range or changed header length can produce wrong bytes under a successful 206. These failures have distinct causes despite the same user-visible symptom. `route.ts:133–148,291–321,450–476,515–523`.

## Appendix B: Opus review (verbatim)

Only change: absolute local paths in the abbreviation list shortened to repo-relative ones.

### Adversarial review: docs/tar-download.md (bulk TAR download)

**Sources.** The repo is at f381c83, branch `owls/124-bulk-download`. SDA means `neicnordic/sensitive-data-archive` `main` as fetched on 2026-12-03 (files.go last changed in 9a5bf96). The dev stack pins v3.1.55 (`dev-tools/sda-dev-stack.yml:288`), so prod upstream may differ. FF means `mozilla-firefox/firefox` `main` at e1ba57c.

**Abbreviations used below:**
- R = `frontend/src/app/api/datasets/[datasetId]/download.tar/route.ts`
- T = `frontend/src/app/lib/tar.ts`
- M = `frontend/src/app/components/DownloadOptionsMenu.tsx`
- spec = SDA `sda/cmd/download/download.md`
- files.go = SDA `sda/cmd/download/handlers/files.go`

## 1. Assumptions and claims

### Claims the doc makes (in doc order)

| # | Claim (doc §) | Evidence | Status |
|---|---|---|---|
| 1 | §1.1 The per-file proxy does cookie auth, attaches the key, stitches header and content, and supports Range/If-Range on a stable per-file ETag | `api/files/[fileId]/route.ts:25-46, 101-113, 172-191` | verified |
| 2 | §1.2 One click delivers a whole dataset | No dataset entry point exists; M:82-89 is the only caller. R:151-159 rejects any dataset with more than 200 files | refuted |
| 3 | §1.2 Folder structure is preserved | `filePath` is used as the entry name (T:181, T:200) | verified |
| 4 | §1.2/§2 No install; reuses the existing session and key | R:80-92 | verified |
| 5 | §1.3 No Service Worker | M:82-89 | verified |
| 6 | §2 No new persistent server state | All state lives inside one request in R | verified |
| 7 | A1 `/header` Content-Length is constant per (fileId, key) | spec:638-649 only says "size of the re-encrypted header". Crypt4GH allows padded packets (hts-specs `crypt4gh.tex`, Header Packets), so the format does not fix the length. Today SDA re-encrypts the same packets (`reencrypt.go:52-107`) and the download handler adds no edit list (files.go:165). That is consistent with A1, but it is not a contract | unverified |
| 8 | A1 Header bytes vary between requests | spec:356-358, 690-694 (fresh ephemeral key on every call) | verified |
| 9 | A2 Each header is fetched once per request and spliced; never resumed mid-header | R:450, 263-266, 216-220 | verified |
| 10 | A3 `/content` supports Range | spec:585-589; files.go:432-450 | verified |
| 11 | A3 The `/content` ETag is stable | spec:654; files.go:323-329 | verified |
| 12 | A3 A stable ETag means the bytes are stable | The ETag is sha256(fileId:archiveSize), "not a checksum of the returned bytes" (spec:360-362; files.go:323-329) | refuted |
| 13 | A4 The session lasts for the whole transfer | JWT exp equals access-token exp (`auth.ts:103-116, 137`). There is no refresh anywhere in `frontend/src`. The token is fixed at R:115. Prod TTL is unknown | unverified |
| 14 | A5 One concurrent bulk download per user | Nothing in R enforces it | unverified |
| 15 | A6 Datasets are immutable "(spec)" | spec says nothing about immutability (grep for "immut" finds nothing) | unverified |
| 16 | §4 GET and HEAD routes exist | R:59-71 | verified |
| 17 | §4 Deterministic, store-only PAX/USTAR | T:72-214; `route.test.ts:415` | verified |
| 18 | §4.2 TAR has no trailing index | The trailer is two zero blocks (T:30-31). The checksum covers only the header block (T:86-103) | verified |
| 19 | §4.2 Offsets are a pure function of the manifest | Offsets also depend on header length, which is not in the hashed manifest (R:457-461 vs R:469-477) | refuted |
| 20 | §4.2 ZIP's trailing central directory makes resume impossible | The directory offsets can be computed up front. What actually breaks ZIP is the CRC-32 in every directory entry (APPNOTE 4.3.12) over header bytes that change per request. Conclusion holds, reason is wrong | refuted |
| 21 | §4.4 Entry layout (optional PAX, USTAR, c4gh header, content, padding) and a 1024-byte trailer | T:28-31, 191-211; R:482-551 | verified |
| 22 | §4.4 Entries are sorted byte-lexicographically | JS `<` compares UTF-16 code units (R:138-140) | refuted |
| 23 | §4.4 No directory entries | T:10 | verified |
| 24 | §4.4 Mode 0644, uid=gid=0, mtime=dataset.date | T:80-84; R:162-166 | verified |
| 25 | §4.5 Response header table | R:227-237 | verified |
| 26 | §5.4 ETag formula | R:469-477 (the digest is truncated to 128 bits at R:476) | verified |
| 27 | §4.3 The ETag binds all inputs, so any change flips it | Header length and mtime are not hashed (R:162-166, 457-461). The content ETag falls back to the fileId when upstream sends none (R:456) | refuted |
| 28 | §4.6 Browser download managers already speak this protocol | Firefox resumes with Range + **If-Match** and never sends If-Range (FF `nsHttpChannel.cpp:1987-2016`). R reads only If-Range (R:198) | refuted |
| 29 | §4.6 `curl -C -` works | It needs the httpOnly NextAuth cookie (`serverToken.ts:25-37`). R splices any Range that arrives without If-Range (R:199). I did not check whether curl sends If-Range | unverified |
| 30 | §4.6 A range that lands mid-header gets a full 200 | R:219-220; `route.test.ts:781` | verified |
| 31 | §5.2/§6 That 200 is a "clean" fallback | Firefox cancels a resume answered with 200 as NOT_RESUMABLE (`nsHttpChannel.cpp:3336-3345`) | refuted |
| 32 | §5.1/§5.3 The manifest uses HEAD /header + HEAD /content | R:421-428 GETs `/header`. The 32 workers are at R:31, 387 | refuted |
| 33 | §5.6 Headers are fetched lazily and checked against the HEAD length | All headers are fetched before the first byte (R:420-450). There is no HEAD and no length check | refuted |
| 34 | §5.2 The manifest is rebuilt on every resume | R:114-195 runs on every request | verified |
| 35 | §5.4 The ETag survives process restarts | No process state goes into the hash (R:469-477). The upstream ETag is deterministic (files.go:325-329) | verified |
| 36 | §5.7 About 124 B per header | 16 B fixed part plus a 108 B data-key packet (`crypt4gh.tex` Header structs), for one packet with no padding | verified |
| 37 | §5.7 About 2 KB per file for planning | Not measured | unverified |
| 38 | §5.7 About 1.2 MB for 10k files | The doc's own 2 KB per file gives 20 MB | refuted |
| 39 | §5.7 One content read at a time | R:295-337 | verified |
| 40 | §5.7 32 concurrent HEADs | 32 workers each send a GET and a HEAD in parallel, so up to 64 upstream requests (R:387-402, 420-435) | refuted |
| 41 | §6 Pre-stream is single-digit seconds "even for huge datasets" | Not measured. Upstream HEAD `/header` also re-encrypts (files.go:383-388). The listing takes ceil(F/100) sequential calls (`pagination.go:33-47`; `datasets.ts:81-104` sends no pageSize) | unverified |
| 42 | §6 Browser pause/resume works | Firefox resumes from the `.part` size and checks the entity (`DownloadCore.sys.mjs:2762-2771`; `nsHttpChannel.cpp:3906-3928`). The happy path is compatible, but nothing was run in a browser | unverified |
| 43 | §6 Cap is 1000 fileIds; whole dataset is uncapped | `constants.ts:4` sets 200; R:151-159 caps the whole dataset too | refuted |
| 44 | §6 Header byte drift does not break resume | R:469-477, 219-220 | verified |
| 45 | §6 Header length is the only load-bearing backend assumption | Rows 12 and 13 are also load-bearing, as is upstream returning 206 (R:300 checks only `.ok`) | refuted |
| 46 | §6 A header-length violation is detected and returns 502 | No such check exists in R | refuted |
| 47 | §7 No new backend dependencies | Only existing endpoints are used | verified |
| 48 | §7 Sweet spot is a few hundred to a few thousand files | The code caps at 200 (`constants.ts:4`) | refuted |
| 49 | §7 Flowchart: "Install allowed? yes → TAR" | TAR needs no install (§2), so the flowchart contradicts the doc | refuted |
| 50 | §8 Two `<a download>` entry points, one in DatasetDetails | Only the selection entry exists, as an anchor created in JS (M:82-89) | refuted |
| 51 | §8 Disabled with an explanation when no key is set | M:60-62 → `DropdownButton.tsx:70-71` | verified |
| 52 | §8 Disabled when more than 1000 are selected | Disabled above 200 (M:43, M:60) | refuted |
| 53 | §9 HEAD /header is required | R never calls it | refuted |
| 54 | §9 Stable /header length is "spec-conformant" | The spec says nothing on this (row 7) | unverified |
| 55 | §10 TAR is the default "Download selected" | Offered only when `showDirectoryPicker` is missing (M:45-66; `FileSystemAccessBatchDownloadActions.tsx:815-821`), which in practice means Firefox and Safari | refuted |

### Assumptions the doc does not state

| # | Assumption | Evidence | Status |
|---|---|---|---|
| I1 | `filePath` is unique within a dataset | spec:517-519: "files that share the path are all returned". R:133-140 does not de-duplicate | refuted |
| I2 | `filePath` is a safe relative path | T:167-204 does no sanitising (no check for `..` or a leading `/`) | unverified |
| I3 | Upstream answers a ranged `/content` request with 206 | R:300 accepts any 2xx. A 200 would be spliced from byte 0, and the length check at R:331 would still pass | unverified |
| I4 | HEAD `/content` always carries Content-Length | Upstream sets it (files.go:501). R:451-454 silently defaults to 0 | verified |
| I5 | 200 IDs fit in 8 KB (`constants.ts:1-3`) | EGAF-style IDs (spec:543) give about 3.2 KB; UUIDs give about 7.4 KB. The prod ID format was not checked | unverified |
| I6 | "POST with JSON body" lifts the cap (`constants.ts:2-3`) | Firefox treats non-GET as NOT_RESUMABLE (`HttpBaseChannel.cpp:4455-4458`) | refuted |
| I7 | Firefox keeps partial data for an anchor-click download | Set only `if (aTempFile)` (`DownloadLegacy.sys.mjs:440-443`); not traced further | unverified |

## 2. Doc-vs-code drift

1. **Manifest fetching (§4.1, §5.1, §5.3, §5.6, §9).** The doc says HEAD `/header`, a lazy GET at emit time and a length check. R:420-450 instead GETs and holds every header before the first byte, with no check.
2. **"Violation → 502" (§6).** No such check exists. The ETag (R:469-477) leaves out header length, so a drift between requests changes `totalLen` but not the ETag. Firefox still fails cleanly, because its entity ID includes the size (`HttpBaseChannel.cpp:4453-4490`). Clients that send no validator, such as curl, splice the bytes.
3. **Caps (§6, §8).** The doc says 1000 and an uncapped whole dataset. The code caps at 200 (`constants.ts:4`; R:105-110, R:151-159; M:43).
4. **"Download dataset" (§1.2, §4.1, §8, §10).** It is not wired. R:95 and R:137 call it "left here to wire later".
5. **TAR as the default (§10).** Chromium never sees TAR (M:45-56).
6. **Resume protocol (§4.6, §5.2).** The doc describes If-Range only. R:199 honours any Range that arrives without If-Range, and R:198 ignores If-Match, which is what Firefox sends. Tests cover only If-Range (`route.test.ts:765, 966`).
7. **206 cases (§5.2).** The doc gives a 206 only inside content; the code gives one for any region that is not a c4gh header (R:219-220). Harmless.
8. **Sort order (§4.4).** The code sorts in UTF-16 order, not byte order (R:138-140). Harmless for determinism.
9. **ETag length (§5.4).** The ETag is truncated to 128 bits (R:476). Harmless.
10. **Concurrency and memory (§5.7).** The code makes up to 64 concurrent upstream calls, 32 of them re-encryptions (R:387-435). It holds every header, not only the "touched" ones (R:450, 505-513).
11. **Full listing on every request.** Not in the doc. Every request pages through the whole dataset listing, even for a 1-file selection (R:121-125), at the default 100 per page.
12. **Pause-point comment (§5.5).** R:251-255 claims a pause cannot land inside a header. Firefox resumes from the `.part` file size (`DownloadCore.sys.mjs:2769-2770`), which has nothing to do with where the server yields.
13. **Tooltips (§8).** The doc says tooltips mention pause/resume, curl and sda-cli. `help-content.json:77` says only "download a tar file… unpack manually".
14. **mtime.** It is in the archive bytes (R:162-166) but not in the ETag.
15. **Status line.** It says "Proposed implementation"; the code is implemented.

## 3. Is this the right approach?

**Keep the TAR-over-GET design. Don't attack the 200-file count itself.** TAR is the only resumable single-file path for Firefox and Safari, and they are its only users (M:45-66). The 200 cap is a workaround for URL length (`constants.ts:1-3`). The real limits are three:

- **Per-request upstream work.** Every request, and every resume, makes ceil(F/100) + 2N upstream calls before the first byte. That includes N re-encryptions and N audit "header" events (files.go:351-379).
- **Bytes against token lifetime.** The limit is bytes, not file count, because the token is never refreshed.
- **GET only.** Firefox can resume only GET downloads.

What I would do:

1. **Keep GET, but describe the selection compactly.** Replace the `fileIds` list with index runs over the sorted listing (`sel=0-4999,5100`), or with `pathPrefix`, which upstream already filters on (spec:520-523). The fileIds already in the ETag make a changed dataset fail resume cleanly.
2. **Make fewer per-file calls.**
   - Take content length from the listing's `size`; spec:332 says it matches `/content`. That removes N HEAD requests.
   - Request the listing with `pageSize=1000`.
   - Ask SDA to put header length in the listing, then fetch headers lazily as the doc intended. The re-encrypted header appears to keep the stored header's length when no edit list is added; I inferred that from `reencrypt.go` and did not test it.
3. **Cap by estimated bytes or time, not by file count.** The selected size is already summed (`DatasetFiles.tsx:167`). Above the cap, point users to sda-cli, whose command is already rendered (`DownloadActions.tsx:23-34`).
4. **Harden regardless of the above:**
   - hash header length, content length and mtime into the ETag
   - answer 412 when If-Match does not match
   - require a 206 from upstream whenever R sends a Range
   - reject duplicate `filePath`s

**What this gives up:**
- Index runs make listing order and dataset immutability (A6) decide *which files* end up in the archive.
- `pathPrefix` covers only folder-shaped selections.
- A header-length field breaks §7's "no backend change".
- A byte cap sends large selections to an install.

**Smallest stopgap:** split the selection client-side into TARs of at most 200 files. You lose the single archive, and every part gets the same filename (R:232). I did not check how Firefox handles several programmatic downloads.

## 4. Pre-mortem: Firefox complaints, June 2027 (most likely first)

1. **Long downloads die at a file boundary, and Retry keeps failing.**
   - The token is fixed for the whole request (R:115), and the session expires with it (`auth.ts:103-116, 137`).
   - The first `/content` fetch after expiry gets a 401, R:300-303 throws, and the body is truncated.
   - On Retry the session no longer decodes, so R returns 307 to `/userinfo` (R:81-86). Firefox carries the resume through the redirect (`nsHttpChannel.cpp:6941-6950`) and cancels on the 200 HTML page as NOT_RESUMABLE.
   - After logging in again the key is gone (`auth.ts:138`), so R returns 400 and Firefox fails with ENTITY_CHANGED (`nsHttpChannel.cpp:3913-3921`).
   - Retry works only after the user uploads the same key again. Larger selections make this near-certain.
2. **"Clicking does nothing", followed by duplicate downloads.**
   - All upstream work happens before the response headers go out (R:114-195), and the user gets no feedback (M:82-89; doc §11.1 is still open).
   - The same wait repeats on every Retry.
   - Users who click again start a second download, since A5 is not enforced. With thousands of files, an ingress timeout becomes a 504. I don't know the deployment's timeout.
3. **Retry stuck at "Failed".**
   - If the `.part` size falls inside a c4gh header, R returns 200 (R:219-220) and Firefox reports NOT_RESUMABLE. I infer, without testing, that every Retry hits the same offset.
   - Any change to the ETag or size gives ENTITY_CHANGED, which Firefox leaves unhandled (`DownloadCore.sys.mjs:2633`, "TODO").
   - The only way out is to start again from byte 0. The chance per interruption is about 124 B divided by the average entry size: negligible for GB files, around 1% for 10 KB files.
4. **The cap is raised naively.**
   - More fileIds in the URL (M:84-86) means that above roughly 220 UUIDs the URL passes 8 KB, and Node or the ingress may return 414/431. I did not check those limits.
   - Switching to POST, as `constants.ts` suggests, makes the download non-resumable in Firefox.
5. **The archive extracts wrongly on Windows,** where most users are (`docs/dataset_download.md:20`).
   - A duplicate `filePath` overwrites the earlier file (spec:517-519).
   - Non-ASCII names up to 100 bytes get no PAX path record (T:173, T:200), so the extractor guesses the encoding.
   - `..` and absolute paths are not sanitised.
6. **Early errors arrive as JSON** for an `<a download>` click (R:88-189; `backendProxy.ts:5-10`). I did not test what Firefox does with a non-2xx download.
7. **Silent corruption.** Unlikely, but the worst outcome.
   - If upstream answers a ranged request with 200, R:300 accepts it and splices from byte 0.
   - A missing Content-Length gives an entry that holds only the c4gh header (R:451-454).
8. **SDA operators push back.** Every request and every resume costs N re-encryptions and N audit events.
9. **URL-like dataset IDs (spec:398-412).** `datasets.ts:68` does not URL-encode the ID, and the filename at R:232 then contains `/` and `:`.

**Not checked:**
- No browser was run, and Safari was not examined.
- Unknown: prod token TTL, prod fileId format, and ingress and Node header limits.
- `bench.local.test.ts` is untracked and was not in the starting snapshot; I did not create it. No output from it was found, so every latency figure is unmeasured.

**Risk:** the doc's main safety promises ("detected → 502", "clean 200") do not hold in the code or in Firefox.


## Appendix C: Gemini 4 Neon review (verbatim)

### 1. Assumptions and Claims

| claim | evidence (file:line in the code, or a spec URL) | verified / refuted / unverified |
| --- | --- | --- |
| Next.js proxy stitches header + content and supports `Range`/`If-Range` on a stable per-file ETag today | `docs/tar-download.md:12`; `route.ts:218-220` | unverified |
| Bulk download is a zero-install, one-click, no-Service-Worker download path | `docs/tar-download.md:24,28,34`; `DownloadOptionsMenu.tsx:45-66,82-89` | verified |
| `Content-Length` of `GET /files/{id}/header` is constant per `(fileId, key)`, while header bytes may vary | `docs/tar-download.md:42,219,256`; `route.ts:216-217,450,459` | unverified |
| Once a header is fetched in a request, content is spliced onto those bytes and never resumed mid-header | `docs/tar-download.md:43,107,239`; `route.ts:219-220,256-283,315-320,450` | verified |
| `/content` is byte-stable with `Range` + stable ETag per spec | `docs/tar-download.md:44,314`; `route.ts:288-299,455-456` | unverified |
| Session lifetime covers the whole bulk transfer | `docs/tar-download.md:45`; `route.ts:80-86,115,289,423` | unverified |
| Users only run one concurrent bulk download | `docs/tar-download.md:46`; `route.ts:73-372` | unverified |
| Datasets are immutable for a given `datasetId` per spec | `docs/tar-download.md:47`; `route.ts:121-125,138-140` | unverified |
| Store-only TAR has no trailing index, so byte offsets are a pure function of the manifest and `Range` resume is safe/deterministic | `docs/tar-download.md:99,103-109`; `tar.ts:13-24,167-213`; `route.ts:192-194,482-552` | verified |
| Entries are sorted by `filePath` (byte-lexicographic), with no directory entries, `mode=0644`, `uid=gid=0`, `mtime=dataset.date` | `docs/tar-download.md:125`; `route.ts:138-140,162-166`; `tar.ts:70,80-84,125` | verified |
| Response headers include `Content-Type: application/x-tar`, `Content-Disposition: attachment; filename="<datasetId>.tar"...`, `Content-Length`, `Accept-Ranges: bytes`, `ETag`, `Cache-Control: no-store` | `docs/tar-download.md:129-136`; `route.ts:227-234` | verified |
| `ETag` is `sha256("sda-tar-v1\n" + pemChecksum + "\n" + for each entry: fileId \t contentEtag \t filePath \n)` and is stable across process restarts | `docs/tar-download.md:212-219`; `route.ts:37,195,469-477` | verified |
| Browser download managers and `curl -C -` support HTTP `Range` resume; mid-header ranges are refused and fall through to a full 200 | `docs/tar-download.md:140,252`; `route.ts:198-201,219-225` | unverified |
| Manifest builder uses 32 concurrent `HEAD /header` + `HEAD /content` per file | `docs/tar-download.md:158-161,208,244`; `route.ts:31,387-403,409-435` | refuted |
| Streamer lazily fetches `GET /header` on first emit, verifies against `HEAD` length, and caches per entry for the request lifetime | `docs/tar-download.md:168-169,239`; `route.ts:173,420-428,450,505-513` | refuted |
| Memory footprint is ~2 KB/file for TAR planning + ~124 B/touched header (~1.2 MB total for 10k files) | `docs/tar-download.md:243`; `route.ts:194,450,482-552` | unverified |
| Stream-time reads one content stream at a time | `docs/tar-download.md:245`; `route.ts:258-338` | verified |
| HEAD-only manifest build keeps pre-stream latency to single-digit seconds even for huge datasets | `docs/tar-download.md:251`; `route.ts:122-125,173,387-435` | unverified |
| Selection cap is 1,000 `fileIds` per URL; whole-dataset URL has no cap | `docs/tar-download.md:253,303`; `route.ts:26,105-110,154-159`; `DownloadOptionsMenu.tsx:7,43,60` | refuted |
| Both UI entry points are plain `<a download>` anchors | `docs/tar-download.md:289-301`; `DownloadOptionsMenu.tsx:58-60,82-89` | refuted |
| Both buttons are disabled with explanatory `title` when no public key is configured; selection button disabled when 0 or >1,000 selected | `docs/tar-download.md:303`; `DownloadOptionsMenu.tsx:54-55,60-65` | refuted |
| `HEAD /header` with recipient key is required by the backend | `docs/tar-download.md:316`; `route.ts:420-428` | unverified |
| No new persistent state, auth surface, or Service Worker is used | `docs/tar-download.md:317-319`; `route.ts:73-372`; `DownloadOptionsMenu.tsx:1-112` | verified |

---

### 2. Doc-vs-Code Drift

* **Manifest probe method & header fetching (`docs/tar-download.md:76-78,83-86,158-169,208,239,244` vs. `route.ts:173,409-450,505-513`):** The doc specifies `HEAD /header` and `HEAD /content` during manifest build with lazy `GET /header` on first emit. The code calls `GET /header` (with `X-C4GH-Public-Key`) concurrently with `HEAD /content` inside `probeOne()` during `probeAll()` before streaming starts, buffering every `headerBytes` array in memory upfront (`route.ts:450`) rather than lazily.
* **Header length check against `HEAD` (`docs/tar-download.md:239,256` vs. `route.ts:420-450`):** The doc states headers are verified against `HEAD` length and violations surface as `502`. The code does not issue `HEAD /header` or compare `headerBytes.byteLength` against a `HEAD` `Content-Length`.
* **Selection cap value and whole-dataset cap (`docs/tar-download.md:253,303` vs. `route.ts:105-110,154-159` and `DownloadOptionsMenu.tsx:43,60`):** The doc states a 1,000-`fileId` URL cap and no cap on whole-dataset URLs. The code enforces `MAX_TAR_SELECTION` on **both** `fileIds.length > MAX_TAR_SELECTION` (`route.ts:105-110`) and whole-dataset/filtered `files.length > MAX_TAR_SELECTION` (`route.ts:154-159`), and disables the UI action when `selectedCount > MAX_TAR_SELECTION` (`DownloadOptionsMenu.tsx:43,60`). (Note: prompt states "Today a user can select at most 200 files", so `MAX_TAR_SELECTION` is 200 in constants.)
* **Whole-dataset download wiring (`docs/tar-download.md:67,294,299` vs. `route.ts:95-96,137` and `DownloadOptionsMenu.tsx:19-89`):** The doc shows a `DatasetDetails` "Download dataset" trigger hitting `/api/datasets/{id}/download.tar` without `fileIds`. The code comments `selectedFileIds == null` as left for later (`route.ts:95,137`), and `DownloadOptionsMenu.tsx` only offers selection download (and only when `supportsFileSystemAccess` is false).
* **UI trigger mechanism & `title` tooltip (`docs/tar-download.md:289,303` vs. `DownloadOptionsMenu.tsx:54-65,82-89`):** The doc says both entry points are plain `<a download>` anchors and disabled buttons have explanatory `title` attributes. The code uses a dropdown menu button calling `startTarDownload`, which dynamically creates and clicks a temporary `<a>` element (`DownloadOptionsMenu.tsx:82-89`), and passes `disabledReason` rather than setting a `title` attribute in the shown component (`DownloadOptionsMenu.tsx:55,61-65`).
* **Mid-header `Range` behavior (`docs/tar-download.md:140,200` vs. `route.ts:219-225`):** The doc says ranges landing mid-header are refused and fall through to a `200` full body. The code sets `effectiveRange = null` when `isInsideC4ghHeader` is true (`route.ts:219-220`), which falls back to `start = 0, end = totalLen - 1` with status `200` (`route.ts:223-225,369`)—matching the `200` outcome, though via `effectiveRange` coercion rather than an explicit refuse branch.

---

### 3. Is This the Right Approach at All?

**No—not as a synchronous, single-request Next.js streaming endpoint for large selections.** Buffering all Crypt4GH headers in Node memory (`route.ts:450`), fetching all dataset files (`route.ts:122-125`) and probing every selected file (`route.ts:173`) before sending HTTP response headers creates severe head-of-line latency, memory pressure, and URL-length fragility (`?fileIds=...` in `DownloadOptionsMenu.tsx:86` hits browser/proxy URI limits long before thousands of UUIDs). Furthermore, `MAX_USTAR_SIZE = 8 ** 11 - 1` (`tar.ts:37`) is `8^11 - 1` (not `8 GiB` as claimed in `tar.ts:8`—`8^11` is 8 TiB, while `8^11 - 1` is octal `77777777777`, which fits in 11 octal digits; `writeOctal` pads to `11` digits (`tar.ts:62-63`), which is accurate, though the comment is wrong).

**Alternative approach:** Provide a **manifest / download-plan JSON + client or CLI orchestrator** (or a job-backed/manifest endpoint paired with `sda-cli` / chunked per-file downloads using the existing `/api/files/{id}` endpoint):
* Return a deterministic JSON manifest (file IDs, paths, sizes, ETags, auth/key context) via `POST` (avoiding query-string length limits) and let the client (`sda-cli` or a browser worker/batcher) fetch files individually or in bounded batches with per-file `Range` resume.

**What this alternative gives up:**
* **Single-file / single-click browser archive:** Users get individual files or a CLI-managed tree instead of one `.tar` file directly from a browser link (`docs/tar-download.md:24,276`).
* **Whole-archive byte-offset `Range` resume:** Resume happens per file or per batch rather than across a single contiguous TAR byte stream (`docs/tar-download.md:99,278`).
* **Purely stateless single-endpoint simplicity:** Requires a `POST` manifest/plan contract and client-side orchestration logic instead of a single `GET` stream (`docs/tar-download.md:34,289`).

---

### 4. Pre-Mortem (June 2027 — Firefox Bulk Download Complaints)

1. **URL length / query-string truncation on larger selections (`DownloadOptionsMenu.tsx:84-86`, `route.ts:94-112`):** Passing comma-separated `fileIds` in `link.href` quickly exceeds proxy/server/browser URL length limits as selection size grows beyond a few hundred IDs, causing silent failures or `414`/`400` errors when users select larger file sets.
2. **Pre-stream timeout / gateway 502/504 during `probeAll` (`route.ts:122-125,173-190,387-435`):** Before sending a single byte to Firefox, the route fetches all dataset pages and runs `GET /header` + `HEAD /content` for every selected file. For larger selections or slow SDA Data Out responses, reverse proxies or fetch timeouts drop the connection before `200` headers are returned.
3. **Node.js memory growth from eager `headerBytes` retention (`route.ts:450,463,487-514`):** `probeOne` allocates a `Uint8Array` for every file's re-encrypted Crypt4GH header and `buildRegions` holds references in `regions` for the entire duration of the stream. Larger selections with big headers or concurrent requests increase heap pressure and GC pauses.
4. **Firefox download manager pause/resume behavior with `Cache-Control: no-store` and `If-Range` (`route.ts:198-201,230-231`, `docs/tar-download.md:252`):** Firefox's download manager can fail or restart from byte 0 when resuming responses marked `Cache-Control: no-store` or when `If-Range` / `ETag` or upstream `/content` state shifts between pause and resume, especially if the session or public key changes (`route.ts:80-86,195`).
5. **Mid-stream upstream error after `200`/`206` headers are already sent (`route.ts:300-304,331-335,356-362,368-371`):** Once `new Response(webStream, { status: 200 })` is returned, any upstream `5xx`, truncated `/content` stream (`streamed !== want`), or aborted fetch throws inside `emitTar()`, logging an error server-side (`route.ts:361`) and abruptly terminating the socket so Firefox records a failed/corrupted `.tar` download.
