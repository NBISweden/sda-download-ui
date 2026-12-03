import { describe, it, expect } from "vitest";
import {
  DEFAULT_COLUMN_SETTINGS,
  MAX_COLUMN_WIDTH,
  MIN_COLUMN_WIDTH,
  clampColumnWidth,
  hasCustomColumnSettings,
  parseColumnSettings,
  serializeColumnSettings,
  toggleColumnVisibility,
} from "./tableColumns";

const COLUMNS = ["fileId", "filePath", "decryptedSize"] as const;

describe("clampColumnWidth", () => {
  it("rounds and keeps widths within bounds", () => {
    expect(clampColumnWidth(120.6)).toBe(121);
    expect(clampColumnWidth(1)).toBe(MIN_COLUMN_WIDTH);
    expect(clampColumnWidth(1e9)).toBe(MAX_COLUMN_WIDTH);
  });
});

describe("parseColumnSettings", () => {
  it.each([null, "", "not json", "[]", "42", "null", '"text"'])(
    "falls back to defaults for %j",
    (raw) => {
      expect(parseColumnSettings(raw, COLUMNS)).toEqual(
        DEFAULT_COLUMN_SETTINGS,
      );
    },
  );

  it("keeps known hidden columns in table order", () => {
    const raw = JSON.stringify({ hidden: ["decryptedSize", "x", "fileId"] });
    expect(parseColumnSettings(raw, COLUMNS).hidden).toEqual([
      "fileId",
      "decryptedSize",
    ]);
  });

  it("never hides every column", () => {
    const raw = JSON.stringify({ hidden: [...COLUMNS] });
    expect(parseColumnSettings(raw, COLUMNS).hidden).toEqual([]);
  });

  it("drops unknown or invalid widths and clamps the rest", () => {
    const raw = JSON.stringify({
      widths: { fileId: 10, filePath: 300.4, decryptedSize: "wide", x: 200 },
    });
    expect(parseColumnSettings(raw, COLUMNS).widths).toEqual({
      fileId: MIN_COLUMN_WIDTH,
      filePath: 300,
    });
  });
});

describe("serializeColumnSettings", () => {
  it("returns null for default settings", () => {
    expect(serializeColumnSettings(DEFAULT_COLUMN_SETTINGS)).toBeNull();
    expect(hasCustomColumnSettings(DEFAULT_COLUMN_SETTINGS)).toBe(false);
  });

  it("round-trips through parseColumnSettings", () => {
    const settings = { hidden: ["fileId"], widths: { filePath: 420 } };
    const raw = serializeColumnSettings(settings);
    expect(parseColumnSettings(raw, COLUMNS)).toEqual(settings);
    expect(hasCustomColumnSettings(settings)).toBe(true);
  });
});

describe("toggleColumnVisibility", () => {
  it("hides and shows a column", () => {
    const hidden = toggleColumnVisibility(
      DEFAULT_COLUMN_SETTINGS,
      "filePath",
      COLUMNS,
    );
    expect(hidden.hidden).toEqual(["filePath"]);
    expect(toggleColumnVisibility(hidden, "filePath", COLUMNS).hidden).toEqual(
      [],
    );
  });

  it("keeps widths when toggling", () => {
    const settings = { hidden: [], widths: { fileId: 100 } };
    expect(toggleColumnVisibility(settings, "fileId", COLUMNS).widths).toEqual({
      fileId: 100,
    });
  });

  it("refuses to hide the last visible column", () => {
    const settings = { hidden: ["fileId", "filePath"], widths: {} };
    expect(toggleColumnVisibility(settings, "decryptedSize", COLUMNS)).toBe(
      settings,
    );
  });

  it("ignores unknown columns", () => {
    expect(
      toggleColumnVisibility(DEFAULT_COLUMN_SETTINGS, "nope", COLUMNS),
    ).toBe(DEFAULT_COLUMN_SETTINGS);
  });
});
