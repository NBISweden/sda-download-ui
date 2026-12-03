import { describe, expect, test } from "vitest";
import {
  buildTarDownloadUrl,
  canonicalOrder,
  decodeSelection,
  encodeSelection,
  fingerprint,
  fnv1a64Hex,
  type OrderKey,
} from "./tarSelection";

function files(n: number): OrderKey[] {
  return Array.from({ length: n }, (_, i) => ({
    fileId: `id${i}`,
    filePath: `p/${String(i).padStart(6, "0")}`,
  }));
}

function idsAt(ordered: OrderKey[], indices: number[]): Set<string> {
  return new Set(indices.map((i) => ordered[i].fileId));
}

function b64url(bytes: number[]): string {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

describe("canonicalOrder", () => {
  test("sorts by filePath then fileId and does not mutate", () => {
    const input = [
      { fileId: "b", filePath: "x" },
      { fileId: "a", filePath: "x" },
      { fileId: "c", filePath: "a" },
    ];
    const copy = structuredClone(input);
    expect(canonicalOrder(input).map((f) => f.fileId)).toEqual(["c", "a", "b"]);
    expect(input).toEqual(copy);
  });
});

describe("fingerprint", () => {
  test("fingerprint matches FNV-1a 64 test vectors", () => {
    expect(fnv1a64Hex("")).toBe("cbf29ce484222325");
    expect(fnv1a64Hex("a")).toBe("af63dc4c8601ec8c");
  });

  test("fingerprint changes on add, remove, id change and path change", () => {
    const base = files(3);
    const v = fingerprint(base);
    expect(v).toMatch(/^[0-9a-f]{16}$/);
    expect(fingerprint([...base, { fileId: "x", filePath: "z" }])).not.toBe(v);
    expect(fingerprint(base.slice(0, 2))).not.toBe(v);
    expect(
      fingerprint([{ ...base[0], fileId: "other" }, ...base.slice(1)]),
    ).not.toBe(v);
    expect(
      fingerprint([{ ...base[0], filePath: "other" }, ...base.slice(1)]),
    ).not.toBe(v);
  });

  test("fingerprint framing is unambiguous", () => {
    const a = [
      { fileId: "A", filePath: "a" },
      { fileId: "B", filePath: "b\nC\tc" },
    ];
    const b = [
      { fileId: "A", filePath: "a\nB\tb" },
      { fileId: "C", filePath: "c" },
    ];
    expect(fingerprint(a)).not.toBe(fingerprint(b));
  });
});

describe("selection mask", () => {
  test("round trip", () => {
    const ordered = files(13);
    const cases = [
      [0],
      [12],
      Array.from({ length: 13 }, (_, i) => i),
      [0, 2, 4, 5, 6, 11],
    ];
    for (const indices of cases) {
      const sel = encodeSelection(ordered, idsAt(ordered, indices));
      expect(sel).not.toBeNull();
      expect(decodeSelection(sel!, 13)).toEqual(indices);
    }
  });

  test("picks ranges for contiguous selections", () => {
    const ordered = files(40_000);
    const indices = Array.from({ length: 5000 }, (_, i) => i);
    expect(encodeSelection(ordered, idsAt(ordered, indices))).toBe("r0-4999");
  });

  test("picks bitmap for scattered selections and stays within budget", () => {
    const ordered = files(40_000);
    const indices = Array.from({ length: 20_000 }, (_, i) => i * 2);
    const sel = encodeSelection(ordered, idsAt(ordered, indices))!;
    expect(sel.startsWith("b")).toBe(true);
    expect(sel.length).toBeLessThanOrEqual(6700);
    expect(decodeSelection(sel, 40_000)).toEqual(indices);
  });

  test("rejects invalid sel", () => {
    const invalid13 = [
      "",
      "x1",
      "r",
      "r5-3",
      "r3.3",
      "r2.1",
      "r0-13",
      "r01",
      "r99999999999999999999",
      "b" + b64url([1]), // wrong byte length for 13 files
      "b" + b64url([1, 0x20]), // bit 13 set, past count
    ];
    for (const sel of invalid13) expect(decodeSelection(sel, 13)).toBeNull();
    expect(decodeSelection("bAQ", 8)).toEqual([0]);
    expect(decodeSelection("bAR", 8)).toBeNull(); // decodes like bAQ, not canonical
  });

  test("encodeSelection returns null for an empty selection", () => {
    expect(encodeSelection(files(5), new Set())).toBeNull();
    expect(encodeSelection(files(5), new Set(["not-in-list"]))).toBeNull();
  });

  test("buildTarDownloadUrl contains no file ID", () => {
    const ordered = [1, 2, 3].map((i) => ({
      fileId: `EGAF0000000000${i}`,
      filePath: `f${i}`,
    }));
    const ids = new Set(ordered.map((f) => f.fileId));
    const url = buildTarDownloadUrl(
      "EGAD1",
      ordered,
      ids,
      fingerprint(ordered),
    )!;
    expect(url).toMatch(
      /^\/api\/datasets\/EGAD1\/download\.tar\?sel=bBw&v=[0-9a-f]{16}$/,
    );
    expect(url).not.toContain("EGAF");
  });
});
