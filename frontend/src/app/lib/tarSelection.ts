// Selection of files for a TAR download, sent as a compact mask over the
// dataset's canonical file order instead of a list of file IDs (#124).
// Shared by the client (builds the URL) and the route (decodes it).

export type OrderKey = { fileId: string; filePath: string };

export function canonicalOrder<T extends OrderKey>(files: readonly T[]): T[] {
  return [...files].sort((a, b) =>
    a.filePath < b.filePath
      ? -1
      : a.filePath > b.filePath
        ? 1
        : a.fileId < b.fileId
          ? -1
          : a.fileId > b.fileId
            ? 1
            : 0,
  );
}

// BigInt() rather than 123n literals: the project targets ES2017.
const FNV_OFFSET = BigInt("0xcbf29ce484222325");
const FNV_PRIME = BigInt("0x100000001b3");
const MASK_64 = BigInt("0xffffffffffffffff");

export function fnv1a64Hex(s: string): string {
  let h = FNV_OFFSET;
  for (const b of new TextEncoder().encode(s)) {
    h ^= BigInt(b);
    h = (h * FNV_PRIME) & MASK_64;
  }
  return h.toString(16).padStart(16, "0");
}

// Detects a changed file list, so a position cannot silently mean another file.
// Not a security control: access is still checked per file by the backend.
export function fingerprint(ordered: readonly OrderKey[]): string {
  return fnv1a64Hex(JSON.stringify(ordered.map((f) => [f.fileId, f.filePath])));
}

function toBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function encodeRanges(indices: number[]): string {
  const parts: string[] = [];
  for (let i = 0; i < indices.length; ) {
    let j = i;
    while (j + 1 < indices.length && indices[j + 1] === indices[j] + 1) j++;
    parts.push(i === j ? `${indices[i]}` : `${indices[i]}-${indices[j]}`);
    i = j + 1;
  }
  return "r" + parts.join(".");
}

function encodeBitmap(indices: number[], count: number): string {
  const bytes = new Uint8Array(Math.ceil(count / 8));
  for (const i of indices) bytes[i >> 3] |= 1 << (i & 7);
  return "b" + toBase64Url(bytes);
}

export function encodeSelection(
  ordered: readonly OrderKey[],
  selectedIds: ReadonlySet<string>,
): string | null {
  const indices: number[] = [];
  ordered.forEach((f, i) => {
    if (selectedIds.has(f.fileId)) indices.push(i);
  });
  if (indices.length === 0) return null;
  const ranges = encodeRanges(indices);
  const bitmap = encodeBitmap(indices, ordered.length);
  return bitmap.length < ranges.length ? bitmap : ranges;
}

// Each encoding accepts only its canonical spelling; the encoder alone picks
// the shorter one, so the route also accepts the longer, valid spelling.
// Returns strictly increasing indices, or null.
export function decodeSelection(sel: string, count: number): number[] | null {
  const body = sel.slice(1);
  if (sel[0] === "r") return decodeRanges(body, count);
  if (sel[0] === "b") return decodeBitmap(body, count);
  return null;
}

function decodeRanges(body: string, count: number): number[] | null {
  if (!body) return null;
  const out: number[] = [];
  let prev = -2;
  for (const part of body.split(".")) {
    const m = /^(0|[1-9]\d*)(?:-(0|[1-9]\d*))?$/.exec(part);
    if (!m) return null;
    const a = Number(m[1]);
    const b = m[2] === undefined ? a : Number(m[2]);
    // Bounds before expanding; adjacent or overlapping ranges are not canonical.
    if (b >= count || a <= prev + 1 || (m[2] !== undefined && b <= a)) {
      return null;
    }
    for (let i = a; i <= b; i++) out.push(i);
    prev = b;
  }
  return out;
}

function decodeBitmap(body: string, count: number): number[] | null {
  if (!/^[A-Za-z0-9_-]+$/.test(body)) return null;
  let bin: string;
  try {
    bin = atob(body.replace(/-/g, "+").replace(/_/g, "/"));
  } catch {
    return null;
  }
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  if (bytes.length !== Math.ceil(count / 8) || toBase64Url(bytes) !== body) {
    return null;
  }
  const out: number[] = [];
  for (let i = 0; i < bytes.length * 8; i++) {
    if (bytes[i >> 3] & (1 << (i & 7))) {
      if (i >= count) return null;
      out.push(i);
    }
  }
  return out.length > 0 ? out : null;
}

export function buildTarDownloadUrl(
  datasetId: string,
  ordered: readonly OrderKey[],
  selectedIds: ReadonlySet<string>,
  v: string,
): string | null {
  const sel = encodeSelection(ordered, selectedIds);
  if (sel === null) return null;
  return `/api/datasets/${encodeURIComponent(datasetId)}/download.tar?sel=${sel}&v=${v}`;
}
