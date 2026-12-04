import { describe, expect, test, vi, beforeEach, afterEach } from "vitest";
import { GET, HEAD } from "./route";
import { Readable } from "node:stream";
import { NextRequest } from "next/server";
import type { SessionData } from "@/app/lib/serverToken";
import { MAX_SEL_LENGTH } from "@/app/lib/constants";
import {
  canonicalOrder,
  encodeSelection,
  fingerprint,
} from "@/app/lib/tarSelection";

const sdaBaseUrl = "http://test.local";

vi.mock(import("next/server"), async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, connection: async () => {} };
});
vi.mock(import("server-only"), () => ({}));
vi.mock("@/app/lib/config", () => ({
  getConfig: async () => ({
    sdaBaseUrl,
  }),
}));

const sessionState: { current: SessionData | null } = { current: null };
vi.mock("@/app/lib/serverToken", () => ({
  getSession: async () => sessionState.current,
  updateServerToken: async () => undefined,
  clearServerToken: async () => undefined,
}));

type MockFile = {
  fileId: string;
  filePath: string;
  size: number;
  decryptedSize: number;
  checksums: never[];
  downloadUrl: string;
};

const datasetState: {
  metadata: { datasetId: string; date: string; files: number; size: number };
  files: MockFile[];
  metadataError: Error | null;
  filesError: Error | null;
} = {
  metadata: {
    datasetId: "ds1",
    date: "2024-01-01T00:00:00Z",
    files: 2,
    size: 30,
  },
  files: [],
  metadataError: null,
  filesError: null,
};

const BASE_METADATA = datasetState.metadata;

vi.mock(import("@/app/actions/datasets"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    fetchDatasetMetadata: async () => {
      if (datasetState.metadataError) throw datasetState.metadataError;
      return datasetState.metadata;
    },
    fetchDatasetFiles: async () => {
      if (datasetState.filesError) throw datasetState.filesError;
      return { files: datasetState.files, nextPageToken: null };
    },
  };
});

const validSession: SessionData = {
  token: "tok",
  publicKey: { key: "PUBKEY", pemChecksum: "pem123" },
};

const F1: MockFile = {
  fileId: "f1",
  filePath: "a/sample1.cram.c4gh",
  size: 10,
  decryptedSize: 5,
  checksums: [],
  downloadUrl: "",
};
const F2: MockFile = {
  fileId: "f2",
  filePath: "b/sample2.cram.c4gh",
  size: 20,
  decryptedSize: 10,
  checksums: [],
  downloadUrl: "",
};

// Re-encrypted headers without an edit list are always 124 bytes.
const F1_HEADER = new Uint8Array(124).fill(1);
const F1_CONTENT = new Uint8Array(10).map((_, i) => 10 + i);
const F2_HEADER = new Uint8Array(124).fill(2);
const F2_CONTENT = new Uint8Array(20).map((_, i) => 50 + i);

// Per file the layout is: ustar(512) + c4ghHeader + content + pad → 1024 each.
// Two files + 1024-byte trailer = 3072.
const TRAILER_START = 2048;
const TOTAL = 3072;
// Region offsets, derived from the fixtures above.
const F1_HDR = 512;
const F1_BODY = F1_HDR + F1_HEADER.length;
const F1_END = F1_BODY + F1_CONTENT.length;
const F2_HDR = 1536;
const F2_BODY = F2_HDR + F2_HEADER.length;
const F2_LAST = F2_BODY + F2_CONTENT.length - 1;

async function readChunks(stream: ReadableStream<Uint8Array> | null) {
  if (!stream) return [];
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) chunks.push(value);
  }
  return chunks;
}

function defaultUpstream(
  url: string,
  method: string,
  range: string | null = null,
): Response {
  function rangeSlice(buf: Uint8Array) {
    if (!range) return new Response(new Uint8Array(buf), { status: 200 });
    const m = range.match(/^bytes=(\d+)-(\d+)$/);
    if (!m) return new Response("bad range", { status: 400 });
    const s = parseInt(m[1], 10);
    const e = parseInt(m[2], 10);
    return new Response(new Uint8Array(buf.subarray(s, e + 1)), {
      status: 206,
      headers: { "content-range": `bytes ${s}-${e}/${buf.length}` },
    });
  }
  if (url.endsWith("/files/f1/header") && method === "GET")
    return new Response(F1_HEADER, {
      status: 200,
      headers: { "content-length": String(F1_HEADER.length) },
    });
  if (url.endsWith("/files/f2/header") && method === "GET")
    return new Response(F2_HEADER, {
      status: 200,
      headers: { "content-length": String(F2_HEADER.length) },
    });
  if (url.endsWith("/files/f1/content") && method === "GET")
    return rangeSlice(F1_CONTENT);
  if (url.endsWith("/files/f2/content") && method === "GET")
    return rangeSlice(F2_CONTENT);
  return new Response("unmocked " + url, { status: 500 });
}

function installDefaultFetch() {
  return vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : (input as Request).url;
    const method = (init?.method || "GET").toUpperCase();
    const range = new Headers(init?.headers).get("range");
    return Promise.resolve(defaultUpstream(url, method, range));
  });
}

// Selects every file in datasetState.files, as the client would.
function selAll() {
  const ordered = canonicalOrder(datasetState.files);
  return {
    sel: encodeSelection(ordered, new Set(ordered.map((f) => f.fileId))) ?? "",
    v: fingerprint(ordered),
  };
}

function tarUrl(query: Record<string, string> = selAll()) {
  const url = new URL("http://localhost/api/datasets/ds1/download.tar");
  for (const [k, val] of Object.entries(query)) url.searchParams.append(k, val);
  return url;
}

function rangeReq(range: string, extra: Record<string, string> = {}) {
  return {
    req: new NextRequest(tarUrl(), { headers: { range, ...extra } }),
    params: Promise.resolve({ datasetId: "ds1" }),
  };
}

function makeReq(query?: Record<string, string>) {
  return {
    req: new NextRequest(tarUrl(query)),
    params: Promise.resolve({ datasetId: "ds1" }),
  };
}

async function readAll(stream: ReadableStream<Uint8Array> | null) {
  if (!stream) return new Uint8Array(0);
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) chunks.push(value);
  }
  const total = chunks.reduce((a, c) => a + c.byteLength, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.byteLength;
  }
  return out;
}

function readOctal(buf: Uint8Array, offset: number, len: number): number {
  let end = offset + len;
  for (let i = offset; i < offset + len; i++) {
    if (buf[i] === 0 || buf[i] === 0x20) {
      end = i;
      break;
    }
  }
  return parseInt(
    new TextDecoder().decode(buf.subarray(offset, end)) || "0",
    8,
  );
}

describe("GET /api/datasets/[datasetId]/download.tar", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    sessionState.current = null;
    datasetState.metadataError = null;
    datasetState.metadata = BASE_METADATA;
    datasetState.filesError = null;
    datasetState.files = [F1, F2];
  });
  afterEach(async () => {
    // Tests that don't drain a body leave a stream running. Let it settle
    // against this test's mocks, so it can't fetch through the next test's.
    await new Promise((r) => setTimeout(r, 25));
    vi.restoreAllMocks();
  });

  // --- Auth / input validation (no upstream fetch happens) ---

  test("redirects to /userinfo when no session", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const { req, params } = makeReq();
    const resp = await GET(req, { params });
    expect(resp.status).toBe(307);
    expect(resp.headers.get("location")).toMatch(/\/userinfo$/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test("redirects to /userinfo when HEAD has no session", async () => {
    const url = tarUrl();
    const resp = await HEAD(new NextRequest(url), {
      params: Promise.resolve({ datasetId: "ds1" }),
    });
    expect(resp.status).toBe(307);
    expect(resp.headers.get("location")).toMatch(/\/userinfo$/);
  });

  test("400 when session has no public key", async () => {
    sessionState.current = { token: "tok", publicKey: null };
    const { req, params } = makeReq();
    const resp = await GET(req, { params });
    expect(resp.status).toBe(400);
    await expect(resp.json()).resolves.toMatchObject({ status: 400 });
  });

  test("400 for any fileIds parameter", async () => {
    sessionState.current = validSession;
    for (const query of [{ fileIds: "f1" }, { ...selAll(), fileIds: "f1" }]) {
      const resp = await GET(makeReq(query).req, { params: makeReq().params });
      expect(resp.status).toBe(400);
      await expect(resp.json()).resolves.toMatchObject({
        error:
          "This download link is outdated. Reload the page and select again.",
      });
    }
  });

  test("400 when sel is missing, malformed or longer than MAX_SEL_LENGTH", async () => {
    sessionState.current = validSession;
    const { v } = selAll();
    const queries: Record<string, string>[] = [
      { v },
      { sel: "x1", v },
      { sel: "r0-5", v },
      { sel: "r" + "1".repeat(MAX_SEL_LENGTH), v },
    ];
    for (const query of queries) {
      const resp = await GET(makeReq(query).req, { params: makeReq().params });
      expect(resp.status).toBe(400);
    }
  });

  test("400 when v is malformed", async () => {
    sessionState.current = validSession;
    for (const v of ["", "XYZ", "ABCDEF0123456789", "0".repeat(17)]) {
      const resp = await GET(makeReq({ sel: "r0-1", v }).req, {
        params: makeReq().params,
      });
      expect(resp.status).toBe(400);
    }
  });

  test("400 when sel is given twice", async () => {
    sessionState.current = validSession;
    const url = tarUrl();
    url.searchParams.append("sel", "r0");
    const resp = await GET(new NextRequest(url), { params: makeReq().params });
    expect(resp.status).toBe(400);
  });

  test("409 when v does not match", async () => {
    sessionState.current = validSession;
    const { sel } = selAll();
    const resp = await GET(makeReq({ sel, v: "0123456789abcdef" }).req, {
      params: makeReq().params,
    });
    expect(resp.status).toBe(409);
    await expect(resp.json()).resolves.toMatchObject({
      error:
        "The dataset's file list has changed since the page was loaded. Reload the page and select again.",
    });
  });

  test("400 when the dataset has no files", async () => {
    sessionState.current = validSession;
    datasetState.files = [];
    const resp = await GET(makeReq({ sel: "r0", v: fingerprint([]) }).req, {
      params: makeReq().params,
    });
    expect(resp.status).toBe(400);
  });
  // --- Pre-stream upstream failures translate cleanly ---

  test("502 when dataset metadata fetch fails before streaming starts", async () => {
    sessionState.current = validSession;
    datasetState.metadataError = new Error("backend down");
    const { req, params } = makeReq();
    const resp = await GET(req, { params });
    expect(resp.status).toBe(502);
    await expect(resp.json()).resolves.toMatchObject({
      error: expect.stringContaining("backend down"),
      status: 502,
    });
  });

  test("502 when dataset files fetch fails before streaming starts", async () => {
    sessionState.current = validSession;
    datasetState.filesError = new Error("files unavailable");
    const { req, params } = makeReq();
    const resp = await GET(req, { params });
    expect(resp.status).toBe(502);
    await expect(resp.json()).resolves.toMatchObject({ status: 502 });
  });

  // --- Happy path: full archive layout ---

  test("returns 200 with the right response headers", async () => {
    sessionState.current = validSession;
    installDefaultFetch();
    const { req, params } = makeReq();
    const resp = await GET(req, { params });
    expect(resp.status).toBe(200);
    expect(resp.headers.get("content-type")).toBe("application/x-tar");
    expect(resp.headers.get("cache-control")).toBe("no-store, no-transform");
    expect(resp.headers.get("content-disposition")).toContain(
      'filename="ds1.tar"',
    );
  });

  test("streams a deterministic full archive with c4gh header + content at known offsets", async () => {
    sessionState.current = validSession;
    installDefaultFetch();
    const { req, params } = makeReq();
    const resp = await GET(req, { params });
    const body = await readAll(resp.body);

    expect(body.byteLength).toBe(TOTAL);

    // f1: ustar | c4ghHeader | content | pad to 1024
    expect(body.subarray(F1_HDR, F1_BODY)).toEqual(F1_HEADER);
    expect(body.subarray(F1_BODY, F1_END)).toEqual(F1_CONTENT);
    expect(body[F1_END]).toBe(0);
    expect(body[1023]).toBe(0);

    // f2: ustar | c4ghHeader | content | pad to 2048
    expect(body.subarray(F2_HDR, F2_BODY)).toEqual(F2_HEADER);
    expect(body.subarray(F2_BODY, F2_LAST + 1)).toEqual(F2_CONTENT);

    // trailer: 1024 zero bytes
    expect(body.subarray(TRAILER_START)).toEqual(new Uint8Array(1024));
  });

  test("ustar headers carry the correct file path and combined (header+content) size", async () => {
    sessionState.current = validSession;
    installDefaultFetch();
    const { req, params } = makeReq();
    const resp = await GET(req, { params });
    const body = await readAll(resp.body);

    const f1Name = new TextDecoder().decode(
      body.subarray(0, F1.filePath.length),
    );
    expect(f1Name).toBe(F1.filePath);
    expect(readOctal(body, 124, 12)).toBe(F1_HEADER.length + F1_CONTENT.length);

    const f2Name = new TextDecoder().decode(
      body.subarray(1024, 1024 + F2.filePath.length),
    );
    expect(f2Name).toBe(F2.filePath);
    expect(readOctal(body, 1024 + 124, 12)).toBe(
      F2_HEADER.length + F2_CONTENT.length,
    );
  });

  test("ustar mtime is derived from dataset.date", async () => {
    sessionState.current = validSession;
    installDefaultFetch();
    const { req, params } = makeReq();
    const resp = await GET(req, { params });
    const body = await readAll(resp.body);
    const expectedMtime = Math.floor(
      new Date(datasetState.metadata.date).getTime() / 1000,
    );
    expect(readOctal(body, 136, 12)).toBe(expectedMtime);
    expect(readOctal(body, 1024 + 136, 12)).toBe(expectedMtime);
  });

  // --- Determinism & selection ---

  test("entries are emitted in alphabetical order by filePath regardless of upstream order", async () => {
    sessionState.current = validSession;
    datasetState.files = [F2, F1]; // reversed in mock
    installDefaultFetch();
    const { req, params } = makeReq();
    const resp = await GET(req, { params });
    const body = await readAll(resp.body);

    // f1 ("a/...") must precede f2 ("b/...") in the emitted archive.
    expect(body.subarray(F1_HDR, F1_BODY)).toEqual(F1_HEADER);
    expect(body.subarray(F2_HDR, F2_BODY)).toEqual(F2_HEADER);
  });

  test("repeated invocations produce byte-identical archives", async () => {
    sessionState.current = validSession;
    installDefaultFetch();
    const first = await readAll(
      (await GET(makeReq().req, { params: makeReq().params })).body,
    );
    const second = await readAll(
      (await GET(makeReq().req, { params: makeReq().params })).body,
    );
    expect(first).toEqual(second);
  });

  // --- Outgoing request shape ---

  test("sends the recipient public key only on /header requests", async () => {
    sessionState.current = validSession;
    const spy = installDefaultFetch();
    const { req, params } = makeReq();
    await readAll((await GET(req, { params })).body);

    const calls = spy.mock.calls.map(([input, init]) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : (input as Request).url;
      return {
        url,
        method: (init?.method || "GET").toUpperCase(),
        headers: new Headers(init?.headers),
      };
    });

    const headerCalls = calls.filter((c) => c.url.endsWith("/header"));
    expect(headerCalls.length).toBeGreaterThan(0);
    for (const c of headerCalls) {
      expect(c.headers.get("authorization")).toBe("Bearer tok");
      expect(c.headers.get("x-c4gh-public-key")).toBe("PUBKEY");
    }

    const contentCalls = calls.filter((c) => c.url.endsWith("/content"));
    expect(contentCalls.length).toBeGreaterThan(0);
    for (const c of contentCalls) {
      expect(c.headers.get("authorization")).toBe("Bearer tok");
      expect(c.headers.get("x-c4gh-public-key")).toBeNull();
    }
  });

  // --- Content-Length (advertised total) -----------------------------------

  test("advertises Content-Length equal to the full archive size", async () => {
    sessionState.current = validSession;
    installDefaultFetch();
    const { req, params } = makeReq();
    const resp = await GET(req, { params });
    expect(resp.headers.get("content-length")).toBe(String(TOTAL));

    // And the body actually delivers that many bytes.
    const body = await readAll(resp.body);
    expect(body.byteLength).toBe(TOTAL);
  });

  // --- Preflight surfaces real upstream status, not a blanket 502 ----------

  test("aborts the stream when /header fails mid-stream", async () => {
    sessionState.current = validSession;
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      const method = (init?.method || "GET").toUpperCase();
      if (url.endsWith("/files/f1/header"))
        return Promise.resolve(new Response("forbidden", { status: 403 }));
      return Promise.resolve(defaultUpstream(url, method));
    });
    const { req, params } = makeReq();
    const resp = await GET(req, { params });
    expect(resp.status).toBe(200);
    await expect(readAll(resp.body)).rejects.toThrow();
  });
  test("aborts the stream when the /header fetch rejects", async () => {
    sessionState.current = validSession;
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      const method = (init?.method || "GET").toUpperCase();
      if (url.endsWith("/header"))
        return Promise.reject(new Error("ECONNREFUSED"));
      return Promise.resolve(defaultUpstream(url, method));
    });
    const { req, params } = makeReq();
    const resp = await GET(req, { params });
    expect(resp.status).toBe(200);
    await expect(readAll(resp.body)).rejects.toThrow();
  });
  // --- Mid-stream content shortfall is treated as a failure ----------------

  test("aborts the stream when /content delivers fewer bytes than the listing size", async () => {
    sessionState.current = validSession;
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : (input as Request).url;
      const method = (init?.method || "GET").toUpperCase();

      // The listing says F1_CONTENT.length, but the GET delivers half.
      if (url.endsWith("/files/f1/content") && method === "GET") {
        return Promise.resolve(
          new Response(F1_CONTENT.subarray(0, F1_CONTENT.length / 2), {
            status: 200,
          }),
        );
      }
      return Promise.resolve(defaultUpstream(url, method));
    });

    const { req, params } = makeReq();
    const resp = await GET(req, { params });
    // Status/headers already flushed when the mismatch was detected.
    expect(resp.status).toBe(200);
    expect(resp.headers.get("content-length")).toBe(String(TOTAL));
    // …but the stream is torn down, so the consumer sees an error.
    await expect(readAll(resp.body)).rejects.toThrow();

    expect(consoleError).toHaveBeenCalledWith(
      expect.stringContaining("tar:ds1:stream error"),
      expect.any(Error),
    );
  });

  test("aborts upstream fetches when the client disconnects mid-stream", async () => {
    sessionState.current = validSession;
    vi.spyOn(console, "error").mockImplementation(() => {});

    const ac = new AbortController();
    const seenSignals: AbortSignal[] = [];

    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      if (init?.signal) seenSignals.push(init.signal);
      return new Promise<Response>((_, reject) => {
        const signal = init?.signal;
        if (!signal) return; // never resolves; fails loudly if a fetch has no signal
        const onAbort = () => {
          const err = new Error("aborted") as Error & { name: string };
          err.name = "AbortError";
          reject(err);
        };
        if (signal.aborted) return onAbort();
        signal.addEventListener("abort", onAbort, { once: true });
      });
    });

    const req = new NextRequest(tarUrl(), { signal: ac.signal });
    const resp = await GET(req, {
      params: Promise.resolve({ datasetId: "ds1" }),
    });
    expect(resp.status).toBe(200);

    const reading = readAll(resp.body);
    await vi.waitFor(() => expect(seenSignals.length).toBeGreaterThan(0));
    ac.abort();
    await expect(reading).rejects.toThrow();

    for (const s of seenSignals) {
      expect(s).toBeInstanceOf(AbortSignal);
      expect(s.aborted).toBe(true);
    }
  });
  // --- Layout from the listing: no per-file calls before the response ---

  test("returns headers while every /header request is still pending", async () => {
    sessionState.current = validSession;
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.endsWith("/header")) await released;
      return defaultUpstream(url, (init?.method || "GET").toUpperCase());
    });
    const { req, params } = makeReq();
    const resp = await GET(req, { params });
    expect(resp.status).toBe(200);
    expect(resp.headers.get("content-length")).toBe(String(TOTAL));
    // Let the headers through and drain, so no fetch outlives this test.
    release();
    expect((await readAll(resp.body)).byteLength).toBe(TOTAL);
  });

  test("HEAD with sel makes no /files calls", async () => {
    sessionState.current = validSession;
    const spy = installDefaultFetch();
    const { req, params } = makeReq();
    const resp = await HEAD(req, { params });
    expect(resp.status).toBe(200);
    const urls = spy.mock.calls.map(([input]) => String(input));
    expect(urls.filter((u) => u.includes("/files/"))).toEqual([]);
  });

  test("selects only the masked file", async () => {
    sessionState.current = validSession;
    installDefaultFetch();
    const { v } = selAll();
    const resp = await GET(makeReq({ sel: "r1", v }).req, {
      params: makeReq().params,
    });
    // single entry (1024) + trailer (1024) = 2048
    expect(resp.headers.get("content-length")).toBe("2048");
    const body = await readAll(resp.body);
    expect(body.byteLength).toBe(2048);
    expect(new TextDecoder().decode(body.subarray(0, F2.filePath.length))).toBe(
      F2.filePath,
    );
    expect(body.subarray(512, 512 + 124)).toEqual(F2_HEADER);
    expect(body.subarray(636, 656)).toEqual(F2_CONTENT);
  });

  test("aborts when a header is not 124 bytes", async () => {
    sessionState.current = validSession;
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      const method = (init?.method || "GET").toUpperCase();
      // A header with a data edit list is 76 + 8n bytes longer (216 for n=2).
      if (url.endsWith("/files/f2/header"))
        return Promise.resolve(new Response(new Uint8Array(216).fill(2)));
      return Promise.resolve(defaultUpstream(url, method));
    });
    const { req, params } = makeReq();
    const resp = await GET(req, { params });
    expect(resp.status).toBe(200);

    const reader = resp.body!.getReader();
    let received = 0;
    await expect(
      (async () => {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) return;
          received += value?.byteLength ?? 0;
        }
      })(),
    ).rejects.toThrow();
    expect(received).toBeLessThan(TRAILER_START);
  });

  test("ETag changes when size, filePath or mtime changes", async () => {
    sessionState.current = validSession;
    installDefaultFetch();
    const etag = async () =>
      (await HEAD(makeReq().req, { params: makeReq().params })).headers.get(
        "etag",
      );
    const base = await etag();

    datasetState.files = [F1, { ...F2, size: 21 }];
    expect(await etag()).not.toBe(base);

    datasetState.files = [F1, { ...F2, filePath: "b/renamed.cram.c4gh" }];
    expect(await etag()).not.toBe(base);

    datasetState.files = [F1, F2];
    datasetState.metadata = { ...datasetState.metadata, date: "2025-01-01" };
    expect(await etag()).not.toBe(base);
  });

  test("long path gets a PAX block and Content-Length matches the body", async () => {
    sessionState.current = validSession;
    installDefaultFetch();
    datasetState.files = [{ ...F1, filePath: "d/".repeat(75) + "x.c4gh" }];
    const resp = await GET(makeReq().req, { params: makeReq().params });
    const body = await readAll(resp.body);
    expect(body.byteLength).toBe(Number(resp.headers.get("content-length")));
    // typeflag of the first block: "x" = PAX extended header
    expect(String.fromCharCode(body[156])).toBe("x");
  });

  test("empty file has no content fetch", async () => {
    sessionState.current = validSession;
    const spy = installDefaultFetch();
    datasetState.files = [{ ...F1, size: 0 }];
    const resp = await GET(makeReq().req, { params: makeReq().params });
    const body = await readAll(resp.body);
    expect(body.byteLength).toBe(Number(resp.headers.get("content-length")));
    const urls = spy.mock.calls.map(([input]) => String(input));
    expect(urls.filter((u) => u.endsWith("/content"))).toEqual([]);
  });

  test("Range from F2's header fetches only F2's header", async () => {
    sessionState.current = validSession;
    const spy = installDefaultFetch();
    const { req, params } = rangeReq(`bytes=${F2_HDR}-`);
    const resp = await GET(req, { params });
    expect(resp.status).toBe(206);
    await readAll(resp.body);
    const headers = spy.mock.calls
      .map(([input]) => String(input))
      .filter((u) => u.endsWith("/header"));
    expect(headers).toEqual([`${sdaBaseUrl}/files/f2/header`]);
  });

  // --- Header prefetch while streaming ---

  function manyFiles(n: number): MockFile[] {
    return Array.from({ length: n }, (_, i) => ({
      fileId: `h${i}`,
      filePath: `p/${String(i).padStart(2, "0")}.c4gh`,
      size: 1,
      decryptedSize: 1,
      checksums: [],
      downloadUrl: "",
    }));
  }

  // /header for file h<i> answers 124 bytes of value i after a short delay.
  function fetchManyFiles(onHeader?: (signal: AbortSignal) => void) {
    let inFlight = 0;
    const stats = { maxInFlight: 0, headers: 0 };
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      const i = Number(/\/files\/h(\d+)\//.exec(url)?.[1]);
      if (url.endsWith("/content"))
        return Promise.resolve(new Response(new Uint8Array([i])));
      stats.headers++;
      if (onHeader) {
        onHeader(init!.signal!);
        return new Promise<Response>((_, reject) =>
          init!.signal!.addEventListener("abort", () =>
            reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
          ),
        );
      }
      stats.maxInFlight = Math.max(stats.maxInFlight, ++inFlight);
      return new Promise<Response>((resolve) =>
        setTimeout(() => {
          inFlight--;
          resolve(new Response(new Uint8Array(124).fill(i)));
        }, 1),
      );
    });
    return stats;
  }

  test("keeps at most HEADER_PREFETCH header requests in flight", async () => {
    sessionState.current = validSession;
    datasetState.files = manyFiles(40);
    const stats = fetchManyFiles();
    const resp = await GET(makeReq().req, { params: makeReq().params });
    const body = await readAll(resp.body);

    expect(stats.headers).toBe(40);
    expect(stats.maxInFlight).toBeGreaterThan(1);
    expect(stats.maxInFlight).toBeLessThanOrEqual(16);
    // Entry i occupies 1024 bytes; its header follows its 512-byte ustar block.
    for (let i = 0; i < 40; i++) {
      const at = i * 1024 + 512;
      expect(body.subarray(at, at + 124)).toEqual(new Uint8Array(124).fill(i));
      expect(body[at + 124]).toBe(i);
    }
  });

  test("aborts in-flight header fetches on client disconnect", async () => {
    sessionState.current = validSession;
    vi.spyOn(console, "error").mockImplementation(() => {});
    datasetState.files = manyFiles(40);
    const signals: AbortSignal[] = [];
    fetchManyFiles((signal) => signals.push(signal));

    const ac = new AbortController();
    const req = new NextRequest(tarUrl(), { signal: ac.signal });
    const resp = await GET(req, { params: makeReq().params });
    const reader = resp.body!.getReader();
    await reader.read(); // the first ustar block needs no header
    await vi.waitFor(() => expect(signals.length).toBeGreaterThan(1));
    ac.abort();
    await expect(
      (async () => {
        for (;;) if ((await reader.read()).done) return;
      })(),
    ).rejects.toThrow();
    for (const s of signals) expect(s.aborted).toBe(true);
  });

  // new ETag behavior for resume support
  test("returns an ETag bound to the recipient key", async () => {
    sessionState.current = validSession;
    installDefaultFetch();
    const { req, params } = makeReq();
    const resp = await GET(req, { params });
    expect(resp.headers.get("etag")).toMatch(/^".+"$/);
    expect(resp.headers.get("accept-ranges")).toBe("bytes");
  });

  test("ETag changes when the recipient public key changes", async () => {
    sessionState.current = validSession;
    installDefaultFetch();
    const r1 = await GET(makeReq().req, { params: makeReq().params });
    sessionState.current = {
      token: "tok",
      publicKey: { key: "OTHER", pemChecksum: "different-pem" },
    };
    const r2 = await GET(makeReq().req, { params: makeReq().params });
    expect(r1.headers.get("etag")).not.toBe(r2.headers.get("etag"));
  });

  // HEAD and Range tests for resume support
  test("HEAD returns total size and tar headers, no body", async () => {
    sessionState.current = validSession;
    installDefaultFetch();
    const url = tarUrl();
    const resp = await HEAD(new NextRequest(url), {
      params: Promise.resolve({ datasetId: "ds1" }),
    });
    expect(resp.status).toBe(200);
    expect(resp.headers.get("content-length")).toBe(String(TOTAL));
    expect(resp.headers.get("accept-ranges")).toBe("bytes");
    expect(resp.headers.get("etag")).toMatch(/^".+"$/);
    expect(resp.headers.get("content-type")).toBe("application/x-tar");
    expect((await readAll(resp.body)).byteLength).toBe(0);
  });

  test("Range strictly inside f2 content returns 206 with translated bytes", async () => {
    sessionState.current = validSession;
    installDefaultFetch();
    const start = F2_BODY + 5;
    const end = F2_BODY + 9;
    const url = tarUrl();
    const req = new NextRequest(url, {
      headers: { range: `bytes=${start}-${end}` },
    });
    const resp = await GET(req, {
      params: Promise.resolve({ datasetId: "ds1" }),
    });
    expect(resp.status).toBe(206);
    expect(resp.headers.get("content-range")).toBe(
      `bytes ${start}-${end}/${TOTAL}`,
    );
    expect(await readAll(resp.body)).toEqual(F2_CONTENT.subarray(5, 10));
  });

  test("Range spanning f1 padding + f2 ustar header stitches static regions", async () => {
    sessionState.current = validSession;
    installDefaultFetch();
    const url = tarUrl();
    const req = new NextRequest(url, { headers: { range: "bytes=1021-1027" } });
    const resp = await GET(req, {
      params: Promise.resolve({ datasetId: "ds1" }),
    });
    expect(resp.status).toBe(206);
    const body = await readAll(resp.body);
    expect(body.byteLength).toBe(7);
    expect(body.subarray(0, 3)).toEqual(new Uint8Array(3));
    expect(new TextDecoder().decode(body.subarray(3))).toBe("b/sa");
  });

  test("Open-ended range starting in the trailer returns trailer zeros", async () => {
    sessionState.current = validSession;
    installDefaultFetch();
    const url = tarUrl();
    const req = new NextRequest(url, { headers: { range: "bytes=2048-" } });
    const resp = await GET(req, {
      params: Promise.resolve({ datasetId: "ds1" }),
    });
    expect(resp.status).toBe(206);
    expect(await readAll(resp.body)).toEqual(new Uint8Array(1024));
  });

  test("Range past end → 416 with Content-Range total", async () => {
    sessionState.current = validSession;
    installDefaultFetch();
    const url = tarUrl();
    const req = new NextRequest(url, {
      headers: { range: `bytes=${TOTAL + 10}-` },
    });
    const resp = await GET(req, {
      params: Promise.resolve({ datasetId: "ds1" }),
    });
    expect(resp.status).toBe(416);
    expect(resp.headers.get("content-range")).toBe(`bytes */${TOTAL}`);
  });

  test("If-Range mismatch → ignore Range, return 200 full archive", async () => {
    sessionState.current = validSession;
    installDefaultFetch();
    const url = tarUrl();
    const req = new NextRequest(url, {
      headers: { range: "bytes=1024-1123", "if-range": '"stale-tar-etag"' },
    });
    const resp = await GET(req, {
      params: Promise.resolve({ datasetId: "ds1" }),
    });
    expect(resp.status).toBe(200);
    expect(resp.headers.get("content-length")).toBe(String(TOTAL));
    expect(resp.headers.get("content-range")).toBeNull();
  });

  // Refuse ranges that start in the middle of a c4gh header
  test("Range whose start lands inside entry 1's c4gh header → 200 full archive", async () => {
    sessionState.current = validSession;
    installDefaultFetch();
    const url = tarUrl();
    const req = new NextRequest(url, {
      headers: { range: `bytes=${F1_HDR + 1}-700` },
    });
    const resp = await GET(req, {
      params: Promise.resolve({ datasetId: "ds1" }),
    });
    expect(resp.status).toBe(200);
    expect(resp.headers.get("content-range")).toBeNull();
    expect((await readAll(resp.body)).byteLength).toBe(TOTAL);
  });

  test("Range starting at the first byte of content (just past a c4gh header) → 206", async () => {
    sessionState.current = validSession;
    installDefaultFetch();
    const url = tarUrl();
    const req = new NextRequest(url, {
      headers: { range: `bytes=${F2_BODY}-${F2_LAST}` },
    });
    const resp = await GET(req, {
      params: Promise.resolve({ datasetId: "ds1" }),
    });
    expect(resp.status).toBe(206);
    expect(resp.headers.get("content-range")).toBe(
      `bytes ${F2_BODY}-${F2_LAST}/${TOTAL}`,
    );
    expect(await readAll(resp.body)).toEqual(F2_CONTENT);
  });

  // Always emit a c4gh header together with the following bytes, never terminate a chunk on header bytes alone.
  test("emits each c4gh header together with following bytes (atomic)", async () => {
    sessionState.current = validSession;
    installDefaultFetch();
    const { req, params } = makeReq();
    const resp = await GET(req, { params });
    const chunks = await readChunks(resp.body);

    // Walk chunks and compute their absolute [start, end) ranges.
    type Span = { start: number; end: number };
    const spans: Span[] = [];
    let offset = 0;
    for (const c of chunks) {
      spans.push({ start: offset, end: offset + c.byteLength });
      offset += c.byteLength;
    }

    function chunkContaining(byte: number): Span {
      const span = spans.find((s) => s.start <= byte && byte < s.end);
      if (!span) throw new Error(`No chunk contains byte ${byte}`);
      return span;
    }

    // Property: any chunk containing a c4gh-header byte must also contain
    // the first byte of the following region. The body covers two c4gh
    // header regions, each followed by a content region.
    const c4ghHeaders = [
      { start: F1_HDR, end: F1_BODY, firstByteAfter: F1_BODY },
      { start: F2_HDR, end: F2_BODY, firstByteAfter: F2_BODY },
    ];

    for (const h of c4ghHeaders) {
      for (let b = h.start; b < h.end; b++) {
        const span = chunkContaining(b);
        expect(span.end).toBeGreaterThan(h.firstByteAfter);
      }
    }
  });

  // Good to have tests.

  // Scenario where backend API misbehaves. But we can only defend against backend API
  // returning more bytes than asked for, not fewer.
  function fetchWithF2Content(respond: () => Response) {
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      const method = (init?.method || "GET").toUpperCase();
      const range = new Headers(init?.headers).get("range");
      if (url.endsWith("/files/f2/content") && method === "GET" && range)
        return Promise.resolve(respond());
      return Promise.resolve(defaultUpstream(url, method, range));
    });
  }

  test("aborts when a ranged upstream request returns 200", async () => {
    sessionState.current = validSession;
    vi.spyOn(console, "error").mockImplementation(() => {});
    // Upstream ignores Range and sends the whole file from byte 0.
    fetchWithF2Content(
      () => new Response(new Uint8Array(F2_CONTENT), { status: 200 }),
    );
    const { req, params } = rangeReq(`bytes=${F2_BODY + 5}-${F2_BODY + 9}`);
    const resp = await GET(req, { params });
    expect(resp.status).toBe(206);
    await expect(readAll(resp.body)).rejects.toThrow();
  });

  test("aborts when Content-Range does not match the request", async () => {
    sessionState.current = validSession;
    vi.spyOn(console, "error").mockImplementation(() => {});
    // Upstream answers 206 but for a different start offset.
    fetchWithF2Content(
      () =>
        new Response(new Uint8Array(F2_CONTENT.subarray(0, 5)), {
          status: 206,
          headers: { "content-range": "bytes 0-4/20" },
        }),
    );
    const { req, params } = rangeReq(`bytes=${F2_BODY + 5}-${F2_BODY + 9}`);
    const resp = await GET(req, { params });
    await expect(readAll(resp.body)).rejects.toThrow();
  });

  test("aborts when Content-Range does not cover the requested end", async () => {
    sessionState.current = validSession;
    vi.spyOn(console, "error").mockImplementation(() => {});
    fetchWithF2Content(
      () =>
        new Response(new Uint8Array(F2_CONTENT.subarray(5, 10)), {
          status: 206,
          headers: { "content-range": "bytes 5-6/20" },
        }),
    );
    const { req, params } = rangeReq(`bytes=${F2_BODY + 5}-${F2_BODY + 9}`);
    const resp = await GET(req, { params });
    await expect(readAll(resp.body)).rejects.toThrow();
  });

  test("aborts when the Content-Range total differs from the file size", async () => {
    sessionState.current = validSession;
    vi.spyOn(console, "error").mockImplementation(() => {});
    fetchWithF2Content(
      () =>
        new Response(new Uint8Array(F2_CONTENT.subarray(5, 10)), {
          status: 206,
          headers: { "content-range": "bytes 5-9/30" },
        }),
    );
    const { req, params } = rangeReq(`bytes=${F2_BODY + 5}-${F2_BODY + 9}`);
    const resp = await GET(req, { params });
    await expect(readAll(resp.body)).rejects.toThrow();
  });

  test("cancels the upstream body when the range is rejected", async () => {
    sessionState.current = validSession;
    vi.spyOn(console, "error").mockImplementation(() => {});
    const cancel = vi.fn();
    fetchWithF2Content(
      () =>
        new Response(
          new ReadableStream({
            pull: (c) => c.enqueue(new Uint8Array(F2_CONTENT)),
            cancel,
          }),
          { status: 200 },
        ),
    );
    const { req, params } = rangeReq(`bytes=${F2_BODY + 5}-${F2_BODY + 9}`);
    const resp = await GET(req, { params });
    await expect(readAll(resp.body)).rejects.toThrow();
    expect(cancel).toHaveBeenCalled();
  });

  test("Range ending inside a c4gh header → 200 full archive", async () => {
    sessionState.current = validSession;
    installDefaultFetch();
    // Starts at F2's header but stops before its last byte.
    const { req, params } = rangeReq(`bytes=${F2_HDR}-${F2_HDR + 1}`);
    const resp = await GET(req, { params });
    expect(resp.status).toBe(200);
    expect((await readAll(resp.body)).byteLength).toBe(TOTAL);
  });

  test("412 when If-Match is present but empty", async () => {
    sessionState.current = validSession;
    installDefaultFetch();
    const { req, params } = rangeReq(`bytes=${F2_BODY}-${F2_LAST}`, {
      "if-match": "",
    });
    const resp = await GET(req, { params });
    expect(resp.status).toBe(412);
  });

  test("412 when If-Match does not match the ETag", async () => {
    sessionState.current = validSession;
    installDefaultFetch();
    const { req, params } = rangeReq(`bytes=${F2_BODY}-${F2_LAST}`, {
      "if-match": '"stale"',
    });
    const resp = await GET(req, { params });
    expect(resp.status).toBe(412);
    expect(resp.body).toBeNull();
  });

  test("If-Match equal to the ETag honours the Range", async () => {
    sessionState.current = validSession;
    installDefaultFetch();
    const first = await GET(makeReq().req, { params: makeReq().params });
    const etag = first.headers.get("etag")!;
    const { req, params } = rangeReq(`bytes=${F2_BODY}-${F2_LAST}`, {
      "if-match": etag,
    });
    const resp = await GET(req, { params });
    expect(resp.status).toBe(206);
    expect(await readAll(resp.body)).toEqual(F2_CONTENT);
  });

  test("Range starting exactly at a c4gh header start returns 206", async () => {
    sessionState.current = validSession;
    installDefaultFetch();
    const { req, params } = rangeReq(`bytes=${F2_HDR}-${F2_LAST}`);
    const resp = await GET(req, { params });
    expect(resp.status).toBe(206);
    expect(resp.headers.get("content-range")).toBe(
      `bytes ${F2_HDR}-${F2_LAST}/${TOTAL}`,
    );
    const body = await readAll(resp.body);
    expect(body.subarray(0, F2_HEADER.length)).toEqual(F2_HEADER);
    expect(body.subarray(F2_HEADER.length)).toEqual(F2_CONTENT);
  });

  test("responses carry Cache-Control no-store, no-transform", async () => {
    sessionState.current = validSession;
    installDefaultFetch();
    const get = await GET(makeReq().req, { params: makeReq().params });
    const head = await HEAD(makeReq().req, { params: makeReq().params });
    expect(get.headers.get("cache-control")).toBe("no-store, no-transform");
    expect(head.headers.get("cache-control")).toBe("no-store, no-transform");
  });

  test("stream read-ahead is bounded", async () => {
    sessionState.current = validSession;
    installDefaultFetch();
    const from = vi.spyOn(Readable, "from");
    const resp = await GET(makeReq().req, { params: makeReq().params });
    await readAll(resp.body);
    expect(from).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ objectMode: true, highWaterMark: 16 }),
    );
  });

  test("clamps upstream content when upstream returns more bytes than asked for", async () => {
    sessionState.current = validSession;

    // Override the default mock: upstream honours the Range's start position
    // but returns trailing bytes beyond the requested end.
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : (input as Request).url;
      const method = (init?.method || "GET").toUpperCase();
      const range = new Headers(init?.headers).get("range");

      if (url.endsWith("/files/f2/content") && method === "GET" && range) {
        const m = range.match(/^bytes=(\d+)-(\d+)$/);
        if (m) {
          const s = parseInt(m[1], 10);
          // Return from `s` to the end of the content body, regardless of the
          // requested end. This simulates an upstream that honours the start
          // of the range but doesn't bother trimming the tail.
          return Promise.resolve(
            new Response(new Uint8Array(F2_CONTENT.subarray(s)), {
              status: 206,
              headers: {
                "content-length": String(F2_CONTENT.length - s),
                "content-range": `bytes ${s}-${F2_CONTENT.length - 1}/${F2_CONTENT.length}`,
              },
            }),
          );
        }
      }
      return Promise.resolve(defaultUpstream(url, method, range));
    });

    // Ask for a 5-byte slice strictly inside f2 content.
    const start = F2_BODY + 5;
    const end = F2_BODY + 9;
    const url = tarUrl();
    const req = new NextRequest(url, {
      headers: { range: `bytes=${start}-${end}` },
    });
    const resp = await GET(req, {
      params: Promise.resolve({ datasetId: "ds1" }),
    });

    expect(resp.status).toBe(206);
    expect(resp.headers.get("content-length")).toBe("5");
    expect(resp.headers.get("content-range")).toBe(
      `bytes ${start}-${end}/${TOTAL}`,
    );

    const body = await readAll(resp.body);
    // The 5 bytes the client asked for.
    expect(body).toEqual(F2_CONTENT.subarray(5, 10));
    expect(body.byteLength).toBe(5);
  });

  test("Range ending inside a c4gh header flushes pending at end-of-loop", async () => {
    sessionState.current = validSession;
    installDefaultFetch();
    // 1 byte from the tail of f1's ustar block + all of f1's c4gh-header.
    // The header bytes go into `pending` and the loop exits at F1_BODY with
    // no further region to coalesce with. The final
    // `if (pending) yield pending;` is what delivers them.
    const url = tarUrl();
    const req = new NextRequest(url, {
      headers: { range: `bytes=511-${F1_BODY - 1}` },
    });
    const resp = await GET(req, {
      params: Promise.resolve({ datasetId: "ds1" }),
    });
    expect(resp.status).toBe(206);
    expect(resp.headers.get("content-length")).toBe(String(F1_BODY - 511));
    expect(resp.headers.get("content-range")).toBe(
      `bytes 511-${F1_BODY - 1}/${TOTAL}`,
    );

    const body = await readAll(resp.body);
    expect(body.byteLength).toBe(F1_BODY - 511);
    // First byte: ustar tail (zero-padded field).
    expect(body[0]).toBe(0);
    // Remaining bytes: f1's c4gh-header verbatim.
    expect(body.subarray(1)).toEqual(F1_HEADER);
  });

  test("HEAD with Range returns 206 + Content-Range, no body", async () => {
    sessionState.current = validSession;
    installDefaultFetch();
    const url = tarUrl();
    const start = F2_BODY + 5;
    const end = F2_BODY + 9;
    const resp = await HEAD(
      new NextRequest(url, { headers: { range: `bytes=${start}-${end}` } }),
      { params: Promise.resolve({ datasetId: "ds1" }) },
    );
    expect(resp.status).toBe(206);
    expect(resp.headers.get("content-length")).toBe("5");
    expect(resp.headers.get("content-range")).toBe(
      `bytes ${start}-${end}/${TOTAL}`,
    );
    expect(resp.headers.get("etag")).toMatch(/^".+"$/);
    expect(resp.headers.get("accept-ranges")).toBe("bytes");
    // No body — same Content-Length but zero bytes delivered.
    expect((await readAll(resp.body)).byteLength).toBe(0);
  });

  test("HEAD with unsatisfiable Range returns 416", async () => {
    sessionState.current = validSession;
    installDefaultFetch();
    const url = tarUrl();
    const resp = await HEAD(
      new NextRequest(url, { headers: { range: `bytes=${TOTAL + 10}-` } }),
      { params: Promise.resolve({ datasetId: "ds1" }) },
    );
    expect(resp.status).toBe(416);
    expect(resp.headers.get("content-range")).toBe(`bytes */${TOTAL}`);
  });

  test("If-Range with a weak validator falls back to 200 even if the body matches", async () => {
    sessionState.current = validSession;
    installDefaultFetch();
    // Get the current strong ETag.
    const r0 = await GET(makeReq().req, { params: makeReq().params });
    const strongEtag = r0.headers.get("etag")!;
    await readAll(r0.body);

    // Replay the same ETag value but as a weak validator.
    const weakEtag = `W/${strongEtag}`;
    const url = tarUrl();
    const req = new NextRequest(url, {
      headers: { range: `bytes=${F2_BODY}-${F2_LAST}`, "if-range": weakEtag },
    });
    const resp = await GET(req, {
      params: Promise.resolve({ datasetId: "ds1" }),
    });
    // Weak validator: per spec, refuse the Range. Fall back to a full 200.
    expect(resp.status).toBe(200);
    expect(resp.headers.get("content-length")).toBe(String(TOTAL));
    expect(resp.headers.get("content-range")).toBeNull();
  });
});
