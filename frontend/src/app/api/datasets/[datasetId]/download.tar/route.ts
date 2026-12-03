import { NextRequest, NextResponse } from "next/server";
import { Readable } from "node:stream";
import * as crypto from "crypto";
import { getSession } from "@/app/lib/serverToken";
import { getConfig } from "@/app/lib/config";
import {
  fetchDatasetMetadata,
  fetchDatasetFiles,
  fetchAll,
  type DatasetFile,
  type DatasetMetadata,
} from "@/app/actions/datasets";
import {
  errorResponse,
  buildContentDisposition,
  parseRange,
} from "@/app/lib/backendProxy";
import {
  planEntry,
  TAR_BLOCK_SIZE,
  TAR_TRAILER_LEN,
  type PlannedEntry,
} from "@/app/lib/tar";
import {
  C4GH_HEADER_LEN,
  HEADER_PREFETCH,
  MAX_SEL_LENGTH,
} from "@/app/lib/constants";
import {
  canonicalOrder,
  decodeSelection,
  fingerprint,
} from "@/app/lib/tarSelection";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const TRAILER = new Uint8Array(TAR_TRAILER_LEN);
const ZEROS_512 = new Uint8Array(TAR_BLOCK_SIZE);

// Bump if the encoded byte layout for the same inputs would change.
// Invalidates all clients' If-Range validators.
// v2: laid out from the listing with a fixed C4GH_HEADER_LEN (#124).
const TAR_LAYOUT_VERSION = "sda-tar-v2";

const BAD_SELECTION = "Invalid file selection in the download link.";

type ResolvedEntry = {
  file: DatasetFile;
  plan: PlannedEntry;
};

type StaticTag = "pax" | "ustar" | "padding" | "trailer";

type Region =
  | {
      kind: "static";
      tag: StaticTag;
      bytes: Uint8Array;
      start: number;
      len: number;
    }
  // The c4gh header is fetched while streaming: its bytes differ per request.
  | { kind: "header"; entryIndex: number; start: number; len: number }
  | { kind: "content"; entryIndex: number; start: number; len: number };

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ datasetId: string }> },
) {
  return handle(request, await params, "GET");
}

export async function HEAD(
  request: NextRequest,
  { params }: { params: Promise<{ datasetId: string }> },
) {
  return handle(request, await params, "HEAD");
}

async function handle(
  request: NextRequest,
  { datasetId }: { datasetId: string },
  method: "GET" | "HEAD",
): Promise<Response> {
  const signal = request.signal;

  const sessionData = await getSession();
  if (!sessionData?.token) {
    return new NextResponse(null, {
      status: 307,
      headers: { location: "/userinfo" },
    });
  }
  if (!sessionData.publicKey?.key) {
    return errorResponse(
      400,
      "No Crypt4GH public key configured. Upload your public key on the profile page before downloading files.",
    );
  }

  const query = request.nextUrl.searchParams;
  if (query.has("fileIds")) {
    return errorResponse(
      400,
      "This download link is outdated. Reload the page and select again.",
    );
  }
  const sels = query.getAll("sel");
  const vs = query.getAll("v");
  if (
    sels.length !== 1 ||
    vs.length !== 1 ||
    sels[0].length > MAX_SEL_LENGTH ||
    !/^[0-9a-f]{16}$/.test(vs[0])
  ) {
    return errorResponse(400, BAD_SELECTION);
  }

  const { sdaBaseUrl } = await getConfig();
  const token = sessionData.token;
  const publicKey = sessionData.publicKey.key;

  let dataset: DatasetMetadata;
  let allFiles: DatasetFile[];
  try {
    dataset = await fetchDatasetMetadata(token, datasetId);
    allFiles = await fetchAll(async (pageToken) => {
      const page = await fetchDatasetFiles(token, datasetId, pageToken);
      return { items: page.files, nextPageToken: page.nextPageToken };
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : "Unknown error occurred";
    return errorResponse(502, `Could not reach the download backend: ${msg}`);
  }

  // `sel` holds positions in this order; `v` proves the client saw the same list.
  const ordered = canonicalOrder(allFiles);
  if (fingerprint(ordered) !== vs[0]) {
    return errorResponse(
      409,
      "The dataset's file list has changed since the page was loaded. Reload the page and select again.",
    );
  }
  const indices = decodeSelection(sels[0], ordered.length);
  if (!indices) return errorResponse(400, BAD_SELECTION);
  const files = indices.map((i) => ordered[i]);

  // needed for TAR header "mtime" field; using dataset creation date
  const datasetEpoch = new Date(dataset.date).getTime();
  const mtime =
    Number.isFinite(datasetEpoch) && datasetEpoch >= 0
      ? Math.floor(datasetEpoch / 1000)
      : 0;

  // The whole layout comes from the listing: no per-file call before the response.
  const resolved: ResolvedEntry[] = files.map((file) => ({
    file,
    plan: planEntry(file.filePath, C4GH_HEADER_LEN + file.size, mtime),
  }));

  const totalLen =
    resolved.reduce((sum, r) => sum + r.plan.entryLen, 0) + TAR_TRAILER_LEN;
  const regions = buildRegions(resolved, totalLen);
  const etag = computeTarEtag(
    resolved,
    sessionData.publicKey.pemChecksum,
    mtime,
  );

  // Firefox resumes with If-Match, not If-Range: a changed archive must fail, not splice.
  const ifMatch = request.headers.get("if-match");
  if (
    ifMatch !== null &&
    ifMatch.trim() !== "*" &&
    !ifMatch.split(",").some((t) => t.trim() === etag)
  ) {
    return new Response(null, { status: 412 });
  }

  // If-Range only honors the Range when the validator still matches.
  const ifRange = request.headers.get("if-range");
  const honorRange = !ifRange || ifRange === etag;
  const rangeHeader = honorRange ? request.headers.get("range") : null;
  const range = parseRange(rangeHeader, totalLen);

  if (range === "unsatisfiable") {
    return NextResponse.json(
      { error: "The requested byte range is not satisfiable.", status: 416 },
      {
        status: 416,
        headers: {
          "cache-control": "no-store, no-transform",
          "content-range": `bytes */${totalLen}`,
        },
      },
    );
  }

  // Refuse a range that splits a c4gh header, since header bytes differ on
  // every request. Same rule as the per-file download in the proxy.
  const effectiveRange =
    range && !cutsC4ghHeader(regions, range.start, range.end) ? range : null;

  const isPartial = effectiveRange !== null;
  const start = effectiveRange ? effectiveRange.start : 0;
  const end = effectiveRange ? effectiveRange.end : totalLen - 1;
  const length = end - start + 1;

  const responseHeaders = new Headers({
    "content-type": "application/x-tar",
    "accept-ranges": "bytes",
    // no-transform: compression would break Content-Length and Range offsets.
    "cache-control": "no-store, no-transform",
    etag,
    "content-disposition": buildContentDisposition(`${datasetId}.tar`),
    "content-length": String(length),
  });
  if (isPartial) {
    responseHeaders.set("content-range", `bytes ${start}-${end}/${totalLen}`);
  }

  if (method === "HEAD") {
    return new Response(null, {
      status: isPartial ? 206 : 200,
      headers: responseHeaders,
    });
  }

  // A header of another length (a data edit list) would break the planned layout.
  async function fetchHeader(file: DatasetFile): Promise<Uint8Array> {
    const resp = await fetch(
      `${sdaBaseUrl}/files/${encodeURIComponent(file.fileId)}/header`,
      {
        headers: {
          Authorization: `Bearer ${token}`,
          "X-C4GH-Public-Key": publicKey,
        },
        cache: "no-store",
        signal,
      },
    );
    if (!resp.ok) {
      await resp.body?.cancel().catch(() => {});
      throw new Error(
        `Failed to GET header for ${file.fileId}: ${resp.status}`,
      );
    }
    const bytes = new Uint8Array(await resp.arrayBuffer());
    if (bytes.byteLength !== C4GH_HEADER_LEN) {
      throw new Error(
        `${file.fileId} has a data edit list; not supported in TAR yet`,
      );
    }
    return bytes;
  }

  async function* emitTar(): AsyncGenerator<Buffer> {
    let pos = start;
    let idx = findRegionIndex(regions, pos);
    const endExclusive = end + 1;

    // Prefetch the headers this response will emit, in order, a few ahead.
    const headerEntries = regions
      .slice(idx)
      .flatMap((r) =>
        r.kind === "header" && r.start < endExclusive ? [r.entryIndex] : [],
      );
    const prefetched: Promise<Uint8Array>[] = [];
    let nextHeader = 0;
    const refill = () => {
      while (
        prefetched.length < HEADER_PREFETCH &&
        nextHeader < headerEntries.length
      ) {
        const p = fetchHeader(resolved[headerEntries[nextHeader++]].file);
        p.catch(() => {}); // a failure surfaces when its entry is reached
        prefetched.push(p);
      }
    };

    // Only emit chunks that do not terminate at a c4gh-header boundary.
    // When we'd yield a c4gh header region, we hold it back and concatenate
    // with the next chunk. The consumer never observes a yield boundary mid-header,
    // so the natural pause point can't land inside one. This just avoids ever offering
    // the browser the chance to resume mid-header.
    let pendingHeader: Buffer | null = null;

    while (pos < endExclusive && idx < regions.length) {
      const r = regions[idx];
      const within = pos - r.start;
      const want = Math.min(r.len - within, endExclusive - pos);

      if (r.kind === "header") {
        refill();
        const bytes = await prefetched.shift()!;
        refill();
        const view = bytes.subarray(within, within + want);
        const slice = Buffer.from(
          view.buffer,
          view.byteOffset,
          view.byteLength,
        );
        pendingHeader = pendingHeader
          ? Buffer.concat([pendingHeader, slice])
          : slice;
        pos += want;
        idx++;
        continue;
      }

      if (r.kind === "static") {
        // pax/ustar/padding/trailer are planned up front. Slice for partial regions.
        const view = r.bytes.subarray(within, within + want);
        const slice = Buffer.from(
          view.buffer,
          view.byteOffset,
          view.byteLength,
        );
        yield pendingHeader ? Buffer.concat([pendingHeader, slice]) : slice;
        pendingHeader = null;
        pos += want;
        idx++;
        continue;
      }

      // Stream the content, verify the content length here to ensure data integrity.
      const e = resolved[r.entryIndex];
      const contentUrl = `${sdaBaseUrl}/files/${encodeURIComponent(e.file.fileId)}/content`;
      const reqHeaders: Record<string, string> = {
        Authorization: `Bearer ${token}`,
      };
      const partial = within > 0 || want < r.len;
      if (partial) {
        reqHeaders["Range"] = `bytes=${within}-${within + want - 1}`;
      }
      const contentResp = await fetch(contentUrl, {
        headers: reqHeaders,
        cache: "no-store",
        signal,
      });
      if (!contentResp.ok || !contentResp.body) {
        await contentResp.body?.cancel().catch(() => {});
        throw new Error(
          `Failed to GET content for ${e.file.fileId}: ${contentResp.status}`,
        );
      }
      if (
        partial &&
        !rangeMatches(contentResp, within, within + want - 1, r.len)
      ) {
        await contentResp.body.cancel().catch(() => {});
        throw new Error(
          `Upstream ignored Range for ${e.file.fileId}: ${contentResp.status} ${contentResp.headers.get("content-range")}`,
        );
      }
      const reader = contentResp.body.getReader();
      let streamed = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            const useLen = Math.min(value.byteLength, want - streamed);
            const slice = Buffer.from(value.buffer, value.byteOffset, useLen);
            streamed += useLen;
            if (pendingHeader) {
              yield Buffer.concat([pendingHeader, slice]);
              pendingHeader = null;
            } else {
              yield slice;
            }
            if (streamed >= want) break;
          }
        }
      } finally {
        try {
          await reader.cancel();
        } catch {
          // best-effort
        }
      }
      if (streamed !== want) {
        throw new Error(
          `Content length mismatch for ${e.file.fileId}: expected ${want}, got ${streamed}`,
        );
      }
      pos += want;
      idx++;
    }

    // Flush any pendingHeader bytes (only possible if a c4gh header sits at the very
    // end of the requested range and there's nothing after it to coalesce with).
    if (pendingHeader) yield pendingHeader;
  }

  // Readable.from pulls from the generator on demand. If the browser slows
  // down receiving the TAR, the socket fills up, Node stops asking the
  // generator for more, and the generator stops fetching from upstream.
  // We get end-to-end backpressure without any manual buffering logic.
  // Object mode: highWaterMark counts chunks, not bytes, so keep it small.
  const nodeReadable = Readable.from(emitTar(), {
    objectMode: true,
    highWaterMark: 16,
  });

  // Surface any upstream failure mid-stream by tearing the response down.
  // We can't change the HTTP status by this point but at least the client
  // won't receive a truncated TAR that looks complete.
  nodeReadable.on("error", (err) => {
    if ((err as { name?: string })?.name === "AbortError" || signal.aborted) {
      // Client disconnected mid-stream; not actionable.
      return;
    }
    console.error(`tar:${datasetId}:stream error`, err);
  });

  const webStream = Readable.toWeb(
    nodeReadable,
  ) as unknown as ReadableStream<Uint8Array>;

  return new Response(webStream, {
    status: isPartial ? 206 : 200,
    headers: responseHeaders,
  });
}

// ETag bound to everything the layout depends on: encoder version, recipient key,
// mtime, header length, and per-entry id + size + path. c4gh header bytes are
// excluded: they differ per request, so ranges may never split a header.
function computeTarEtag(
  entries: ResolvedEntry[],
  pemChecksum: string,
  mtime: number,
): string {
  const h = crypto.createHash("sha256");
  h.update(
    `${TAR_LAYOUT_VERSION}\n${pemChecksum}\n${mtime}\n${C4GH_HEADER_LEN}\n`,
  );
  for (const e of entries) {
    h.update(`${e.file.fileId}\t${e.file.size}\t${e.file.filePath}\n`);
  }
  return `"${h.digest("hex").slice(0, 32)}"`;
}

// Build the byte layout map: each region is either an in-memory `static`
// block (pax/ustar/c4gh-header/padding/trailer) or a `content` placeholder
// that streams from /content.
function buildRegions(entries: ResolvedEntry[], totalLen: number): Region[] {
  const regions: Region[] = [];
  let cursor = 0;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (e.plan.paxBlock) {
      regions.push({
        kind: "static",
        tag: "pax",
        bytes: e.plan.paxBlock,
        start: cursor,
        len: e.plan.paxBlock.length,
      });
      cursor += e.plan.paxBlock.length;
    }
    regions.push({
      kind: "static",
      tag: "ustar",
      bytes: e.plan.ustarBlock,
      start: cursor,
      len: TAR_BLOCK_SIZE,
    });
    cursor += TAR_BLOCK_SIZE;
    regions.push({
      kind: "header",
      entryIndex: i,
      start: cursor,
      len: C4GH_HEADER_LEN,
    });
    cursor += C4GH_HEADER_LEN;
    if (e.file.size > 0) {
      regions.push({
        kind: "content",
        entryIndex: i,
        start: cursor,
        len: e.file.size,
      });
      cursor += e.file.size;
    }
    if (e.plan.paddingLen > 0) {
      // Pad the entry to a 512-byte boundary so the next entry's header
      // block starts on a clean offset (TAR requirement).
      regions.push({
        kind: "static",
        tag: "padding",
        bytes: ZEROS_512.subarray(0, e.plan.paddingLen),
        start: cursor,
        len: e.plan.paddingLen,
      });
      cursor += e.plan.paddingLen;
    }
  }
  // TAR trailer: two zero blocks
  regions.push({
    kind: "static",
    tag: "trailer",
    bytes: TRAILER,
    start: cursor,
    len: TAR_TRAILER_LEN,
  });
  cursor += TAR_TRAILER_LEN;
  if (cursor !== totalLen) {
    throw new Error(
      `Internal error: region cursor ${cursor} !== totalLen ${totalLen}`,
    );
  }
  return regions;
}

function findRegionIndex(regions: Region[], pos: number): number {
  let lo = 0;
  let hi = regions.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const r = regions[mid];
    if (r.start + r.len <= pos) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

// Returns true if the range starts inside a c4gh header or ends before its last byte.
// Starting exactly at the header start is safe: the whole header is re-sent.
function cutsC4ghHeader(
  regions: Region[],
  start: number,
  end: number,
): boolean {
  const isHeader = (r: Region) => r.kind === "header";
  const s = regions[findRegionIndex(regions, start)];
  const e = regions[findRegionIndex(regions, end)];
  return (
    (isHeader(s) && start > s.start) ||
    (isHeader(e) && end < e.start + e.len - 1)
  );
}

// A ranged upstream answer must be a 206 for this file covering what we asked;
// a 200 would send the file from byte 0 at the right length. A longer tail is clamped.
function rangeMatches(
  resp: Response,
  start: number,
  end: number,
  size: number,
): boolean {
  const m = /^bytes (\d+)-(\d+)\/(\d+|\*)$/i.exec(
    resp.headers.get("content-range")?.trim() ?? "",
  );
  return (
    resp.status === 206 &&
    m !== null &&
    Number(m[1]) === start &&
    Number(m[2]) >= end &&
    (m[3] === "*" || Number(m[3]) === size)
  );
}
