# SDA Download UI — Bulk Download Architecture

**Status:** The route is implemented. Its selection format and the layout from the listing come from #124 (`docs/superpowers/specs/2026-12-03-tar-selection-mask-design.md`).
**Companion to:** *Bulk Dataset Download — Decision Meeting Document*.

---

## 1. Context

### 1.1 What we have today

A Next.js proxy in front of the SDA Data Out API that handles session-cookie auth, attaches the Crypt4GH public key to upstream calls, stitches header + content, and supports `Range`/`If-Range` on a stable per-file ETag.

```mermaid
flowchart LR
    B[Browser] -- cookie --> P[Next.js proxy<br/>/api/files/&#123;id&#125;]
    P -- bearer + public key --> S[SDA Data Out API]
    S -- header + content --> P
    P -- bytes --> B
```

### 1.2 What we are adding

A **bulk download** path: one click delivers a whole dataset (or a selected subset) as a single resumable file, with folder structure preserved, no new install, reusing the existing session and key model.

### 1.3 Where this sits

This is a **server-side variant of Option B** in the decision document — zero-install, one-click, no Service Worker. Not a replacement for Option A (`sda-cli`) for multi-day unattended transfers.

---

## 2. Goals and non-goals

**Goals:** one-click bulk download, folder structure preserved, resumable, no new install, reuses existing auth + key, no new persistent server state.

**Non-goals:** unattended multi-day transfers, compression, plaintext re-encryption, intra-stream parallelism.

---

## 3. Working assumptions

1. **Header length.** Without a data edit list, `GET /files/{id}/header` returns exactly 124 bytes (`C4GH_HEADER_LEN`: a 16-byte preamble and one 108-byte packet). The bytes differ on every request, because SDA re-encrypts the header. A header of any other length aborts the stream (§6).
2. **Listing sizes.** `size` in the dataset listing equals the length of `/content`. Together with assumption 1, this lets the route plan the whole TAR from the listing.
3. **Header reuse within an emit.** A header is fetched once per request and emitted whole; we never resume mid-header.
4. **Content stability.** `/content` is byte-stable with `Range` + stable ETag (spec).
5. **Session lifetime** covers the whole transfer.
6. **One concurrent bulk download per user.**
7. **Dataset immutability** for a given `datasetId` (spec). If the listing changes anyway, the fingerprint in the URL no longer matches (§4).

Assumptions 1 and 2 held for all 40,000 files of the seeded dev-stack dataset.

---

## 4. The proposed architecture

New route:

```
GET  /api/datasets/{datasetId}/download.tar?sel=<mask>&v=<fingerprint>
HEAD /api/datasets/{datasetId}/download.tar?sel=<mask>&v=<fingerprint>
```

Streams a **deterministic, store-only POSIX TAR (PAX/USTAR)** containing the selected `.c4gh` files at their original `filePath`s.

The URL names the selection without file IDs:

- **Canonical order.** The dataset listing sorted by `filePath`, then `fileId` (JavaScript string comparison). Client and server sort the same way (`lib/tarSelection.ts`).
- **`sel`** marks positions in that order, in whichever form is shorter: ranges (`r0-4999.5100`, ascending and never adjacent) or a bitmap (`b` + base64url, one bit per file, least significant bit first). The route accepts only these canonical spellings, and at most 8,000 characters (`MAX_SEL_LENGTH`). The UI keeps the whole URL within 8,000 characters, so the request line fits nginx's 8 KB limit. With every file selected, the range form is `r0-<n-1>` (`r0` for a single file); the client sends the bitmap instead when that is shorter.
- **`v`** is FNV-1a 64 over `JSON.stringify([[fileId, filePath], …])` in canonical order, as 16 lowercase hex characters. It proves that the client selected from the same list the server sees.

| Request                                                   | Answer |
| --------------------------------------------------------- | ------ |
| Any `fileIds` parameter                                   | 400, "This download link is outdated. Reload the page and select again." |
| `sel` or `v` missing, repeated, malformed or too long     | 400, "Invalid file selection in the download link." |
| Metadata or listing call fails                            | 502    |
| `v` does not match the current listing                    | 409, "The dataset's file list has changed since the page was loaded. Reload the page and select again." |

### 4.1 Component view

```mermaid
flowchart TB
    subgraph Browser
        DF["DatasetFiles: Download selected as TAR"]
        DM[Browser download manager<br/>pause / resume / save]
        DF --> DM
    end

    subgraph "Next.js (Node runtime)"
        R["/api/datasets/&#123;id&#125;/download.tar"]
        LB["Layout from the listing<br/>(no per-file calls)"]
        RP[Region planner]
        TS[TAR streamer<br/>Node Readable]
        R --> LB --> RP --> TS
    end

    subgraph "SDA Data Out API"
        MD["GET /datasets/&#123;id&#125;"]
        LS["GET /datasets/&#123;id&#125;/files<br/>pageSize=1000"]
        GH["GET /files/&#123;id&#125;/header"]
        GC["GET /files/&#123;id&#125;/content"]
    end

    DM -- cookie + Range/If-Range/If-Match --> R
    TS -- bytes --> DM
    LB -- bearer --> MD
    LB -- bearer --> LS
    TS -- bearer + key, 16 ahead --> GH
    TS -- bearer + Range --> GC
```

### 4.2 Why TAR

Store-only TAR has no trailing index, so byte offsets are a pure function of the manifest — making `Range` resume safe and deterministic. ZIP's central directory at the end makes mid-stream resume effectively impossible.

### 4.3 The resume invariant

For any byte offset `N`:

- **Static regions** (PAX/USTAR blocks, padding, trailer): deterministic from the listing and the selection.
- **Content bytes**: upstream-stable per Assumption 3.
- **Header bytes**: always 124 bytes (Assumption 1) and emitted whole within one request. A range that would split a header is refused (§4.6).

The ETag (§5.4) binds the inputs. If any of them changes, an `If-Range` resume gets a clean 200 and an `If-Match` resume gets 412. A change to the file list itself is caught earlier, by `v` (409, §4).

### 4.4 Archive layout

```mermaid
flowchart LR
    PAX["paxBlock?<br/>(optional, k*512)"] --> UB["ustarBlock<br/>(512)"]
    UB --> CH["c4ghHeader<br/>(124)"]
    CH --> CC["c4ghContent<br/>(size from the listing)"]
    CC --> P["padding<br/>(to 512)"]
```

```
archive := entry[0] | entry[1] | … | entry[N-1] | TRAILER(1024 zero bytes)
```

Entries in canonical order (§4). No directory entries. Fixed `mode=0644`, `uid=gid=0`, `mtime=dataset.date` (0 if the date is invalid).

### 4.5 Response headers

| Header                | Value                                                         |
| --------------------- | ------------------------------------------------------------- |
| `Content-Type`        | `application/x-tar`                                           |
| `Content-Disposition` | `attachment; filename="<datasetId>.tar"…`                     |
| `Content-Length`      | precomputed total, or the range length for a 206              |
| `Accept-Ranges`       | `bytes`                                                       |
| `ETag`                | sha256 over the layout version, key, mtime and entries (§5.4) |
| `Cache-Control`       | `no-store, no-transform`                                      |

`no-transform` keeps compression away: it would break `Content-Length` and the `Range` offsets.

### 4.6 Resume protocol

Standard HTTP: browser download managers and `curl -C -` already speak it.

- With `If-Range`: if it no longer matches the ETag, the route ignores the `Range` and sends a full 200.
- Firefox sends `If-Match`. If it does not match, the route answers 412, so a changed archive fails instead of being joined.
- `curl -C -` sends a bare `Range` with no validator, so it would join a changed archive. Add `-H 'If-Match: <etag>'` to make that fail instead.
- A range may start exactly at the start of a c4gh header, but not inside one, and may not end inside one. Such a range is ignored and the route sends a full 200.
- When the route asks the backend for part of a file, it requires a 206 whose `Content-Range` starts where it asked and covers the requested bytes; a longer answer is trimmed. Anything else aborts the stream instead of sending wrong bytes.

---

## 5. Data flow

### 5.1 Happy path

```mermaid
sequenceDiagram
    autonumber
    participant B as Browser
    participant N as Next.js route
    participant S as SDA API

    B->>N: GET .../download.tar?sel=…&v=…
    N->>S: GET /datasets/{id}
    loop each listing page (pageSize=1000)
        N->>S: GET /datasets/{id}/files
    end
    N->>N: sort, check v, decode sel, plan layout, ETag
    N-->>B: 200 + ETag + Content-Length

    par up to 16 headers ahead, in order
        N->>S: GET /header (per selected file)
    end
    loop per entry
        N-->>B: paxBlock? + ustarBlock
        N-->>B: c4gh header (124 bytes)
        N->>S: GET /content (stream)
        S-->>N: content stream
        N-->>B: content bytes
        N-->>B: padding zeros
    end
    N-->>B: TRAILER + EOF
```

### 5.2 Resume path

```mermaid
sequenceDiagram
    autonumber
    participant B as Browser
    participant N as Next.js route
    participant S as SDA API

    B->>N: GET Range: bytes=N-<br/>If-Range or If-Match: <etag>
    N->>S: metadata + listing again
    S-->>N: same listing
    N->>N: same layout, same ETag

    alt If-Match does not match
        N-->>B: 412
    else If-Range does not match
        N-->>B: 200 full body
    else the range splits a c4gh header
        N-->>B: 200 full body (refuse range)
    else
        N-->>B: 206 + Content-Range
        N->>S: GET /content with Range: bytes=within-…
        S-->>N: 206 partial content stream
        N-->>B: bytes
    end
```

### 5.3 Layout from the listing

The route makes no per-file call before it answers. From the listing it computes `plan[i]` (with a 124-byte header and the listed `size` for each file), the prefix sums `entryStart[i]`, `totalLen` and the ETag. For 40,000 files that is 1 metadata call and 40 listing calls.

### 5.4 ETag

```
sha256(
  "sda-tar-v2\n" + pemChecksum + "\n" + mtime + "\n" + 124 + "\n" +
  for each entry: fileId \t size \t filePath \n
)
```

Header *bytes* are deliberately excluded: only their length matters (Assumption 1). The ETag is stable across process restarts.

### 5.5 Streamer state

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> DrainContent: active reader & bytes left
    Idle --> CheckEnd: no reader
    CheckEnd --> EOF: pos >= end
    CheckEnd --> EmitStatic: region is static
    CheckEnd --> EmitHeader: region is header
    CheckEnd --> OpenContent: region is content
    EmitStatic --> Idle: push chunk, advance
    EmitHeader --> Idle: await next prefetched header, hold it with the next chunk
    OpenContent --> DrainContent: reader opened
    DrainContent --> Idle: push chunk; if region drained, advance
    EOF --> [*]
```

### 5.6 Header prefetch

While it streams, the route keeps up to 16 header requests in flight (`HEADER_PREFETCH`), in the order the entries are emitted. The scan stops at the end of the requested range, so a resume near the end fetches only the headers it needs. A failed or wrong-length header surfaces when its entry is reached. The streamer holds a header back and sends it together with the next chunk. That makes a pause inside a header less likely, but the browser decides how many bytes it has saved: if a resume starts inside a header, the route refuses the range and the download starts over (§4.6).

### 5.7 Memory and concurrency

- ~2 KB per file for tar planning; 124 B per prefetched header.
- Pre-stream: the metadata call and the listing pages, one at a time. No per-file calls.
- Stream-time: one content read at a time and up to 16 header requests. The Node stream buffers at most 16 chunks.

---

## 6. Trade-offs and known limits

- **Pre-stream latency** is one metadata call and one listing pass, paid again on every resume. On the local dev stack: 1.0–1.8 s for 200 to 40,000 files, with no network latency between the app and the backend. Caching the listing is a future option.
- **Tab lifecycle:** pause/resume in the download manager works; closing the browser entirely is browser-specific. Power users use `curl -C -`.
- **Selection size:** no file-count cap. `sel` may be at most 8,000 characters.
- **No intra-stream parallelism:** content is one serial stream; only headers are prefetched.
- **Stale links:** adding, removing or renaming any file in the dataset changes `v`, so an old link answers 409 before any validator is checked. The user has to reload the page and select again.
- **Resume identity:** with the same file list, a change to a selected file's size, the dataset date or `pemChecksum` changes the ETag: a clean 200 with `If-Range`, 412 with `If-Match`. A size change in an unselected file changes neither. Header byte drift changes nothing.
- **Data edit lists:** a header with a data edit list is longer than 124 bytes. When the stream reaches such a file it aborts with "<fileId> has a data edit list; not supported in TAR yet", and the browser shows a failed download. SDA stores such headers as uploaded; only `crypt4gh rearrange --range` writes them. Support is a follow-up (design §9).
- **Long files:** each file's content is one backend request. A file that takes longer than the backend's 30-minute write timeout to stream fails. Fetching content in 64 MiB chunks is a planned follow-up.

---

## 7. Comparison with the other options

```mermaid
flowchart TB
    Q1{Selection size?} -- "30-50 files" --> C[Option C: per-file clicks]
    Q1 -- "large / full" --> Q2{Unattended<br/>hours or days?}
    Q2 -- yes --> A[Option A: sda-cli]
    Q2 -- no --> Q3{Install allowed?}
    Q3 -- yes --> T["This proposal:<br/>TAR route"]
    Q3 -- no --> Bopt[Option B: browser-only]
```

| Aspect                     | This proposal (TAR)             | Option A (sda-cli)       | Option B (browser)            | Option C (per-file clicks) |
| -------------------------- | ------------------------------- | ------------------------ | ----------------------------- | -------------------------- |
| Best for                   | Full dataset / large selection  | Full dataset, unattended | Full dataset, no install      | 30–50 files                |
| Install required           | None                            | `sda-cli`                | None                          | None                       |
| Output                     | One `.tar`                      | Native folder tree       | Folder (Chromium) / `.zip`    | Files in Downloads         |
| Folder structure preserved | Yes (inside TAR)                | Yes                      | Yes                           | No                         |
| Whole-archive resume       | Yes                             | n/a                      | No                            | n/a                        |
| Tab lifecycle              | Pause/resume OK; close brittle  | Browser can close        | Tab must stay open            | Tab must stay open         |
| Multi-day unattended       | No                              | Yes                      | No                            | No                         |
| New backend deps           | None                            | None                     | None                          | Service Worker             |

The TAR route's sweet spot: from a few hundred to tens of thousands of files, one resumable download, zero install.

---

## 8. UI integration

The TAR entry point is "Download selected as TAR" in the file list's *Download options* menu. It appears when the browser does not offer the File System Access directory picker (`window.showDirectoryPicker`), as in Firefox and Safari. Where the picker exists, the menu offers "Download selected files to folder" instead. The item is a plain `<a download>` click, with no client-side download machinery.

```mermaid
flowchart LR
    subgraph DatasetFiles
        SEL["Select visible files<br/>Select all N matching files"]
        BS["Download options:<br/>Download selected as TAR"]
    end
    SEL --> BS
    BS --> URL["/api/datasets/&#123;id&#125;/download.tar?sel=…&v=…"]
```

The client sorts the listing it already has into canonical order, encodes the selection and fingerprints the list (`buildTarDownloadUrl` in `lib/tarSelection.ts`). It does this only when the TAR item can be used and something is selected.

"Select all N matching files" adds every search match, across pages, to the current selection; files selected earlier stay selected. The TAR item is disabled when no public key is configured, when nothing is selected, or when the URL would be longer than 8,000 characters. That takes a very scattered selection in a dataset of more than about 47,000 files: up to that size, even a bitmap over every file fits.

Docs/tooltips should mention browser pause/resume, `curl -C -` for power users, and the `sda-cli` path for huge unattended transfers.

---

## 9. Backend prerequisites

| Requirement                                          | Status                                 |
| ---------------------------------------------------- | -------------------------------------- |
| Per-file `/header` and `/content`                    | already used                           |
| `Range` on `/content` answered with a matching 206   | required; checked on every request     |
| `/header` is 124 bytes without a data edit list      | required; holds on the dev stack       |
| Listing `size` equals the `/content` length          | required; holds on the dev stack       |
| Listing `pageSize` up to 1000                        | used                                   |
| New persistent state                                 | none                                   |
| New auth surface                                     | none                                   |
| Service Worker                                       | not used                               |

---

## 10. Recommendation

**Short term:** TAR route as the default "Download dataset" / "Download selected" action. Option C remains the right tool for small-batch native-file UX. Option A documented and linked for unattended multi-day workflows.

**Long term:** consider caching the listing per dataset; support headers with data edit lists; fetch content in chunks; revisit Option B if browser capabilities improve; keep the per-file proxy as the foundation.

---

## 11. Open questions

1. Does a positional mask meet #124's "no file IDs in the URL"? (design §11)
2. Is the pre-stream time acceptable in staging, where the listing calls have network latency?
3. Right header prefetch depth (16 today)? Per-user limiting?
4. Cache the listing server-side, or accept the per-resume cost?
5. Dedicated docs page for power-user resume workflows?
