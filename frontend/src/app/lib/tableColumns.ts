// Per-browser settings for which table columns are hidden and how wide they
// are. Settings are stored as JSON (see useTableColumnSettings) and everything
// read back is treated as untrusted: unknown columns, invalid widths and
// malformed JSON are dropped so a stale entry can never break a table.

export type ColumnWidths = Record<string, number>;

export type TableColumnSettings = {
  hidden: string[];
  widths: ColumnWidths;
};

export const MIN_COLUMN_WIDTH = 60;
export const MAX_COLUMN_WIDTH = 1600;
// Width given to a column without a stored width once a table has switched to
// explicit widths, e.g. a column that is shown again after resizing others.
export const DEFAULT_COLUMN_WIDTH = 160;

export const DEFAULT_COLUMN_SETTINGS: TableColumnSettings = Object.freeze({
  hidden: [],
  widths: {},
}) as TableColumnSettings;

export function clampColumnWidth(width: number): number {
  return Math.min(
    MAX_COLUMN_WIDTH,
    Math.max(MIN_COLUMN_WIDTH, Math.round(width)),
  );
}

/**
 * Parse a stored settings string against the columns the table knows about.
 * If every known column would be hidden, the hidden list is ignored so the
 * table always shows at least one column.
 */
export function parseColumnSettings(
  raw: string | null,
  knownColumns: readonly string[],
): TableColumnSettings {
  if (!raw) return DEFAULT_COLUMN_SETTINGS;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return DEFAULT_COLUMN_SETTINGS;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return DEFAULT_COLUMN_SETTINGS;
  }

  const known = new Set(knownColumns);
  const { hidden, widths } = parsed as Record<string, unknown>;

  let hiddenColumns = Array.isArray(hidden)
    ? knownColumns.filter((column) => hidden.includes(column))
    : [];
  if (hiddenColumns.length >= knownColumns.length) hiddenColumns = [];

  const columnWidths: ColumnWidths = {};
  if (typeof widths === "object" && widths !== null && !Array.isArray(widths)) {
    for (const [column, width] of Object.entries(widths)) {
      if (known.has(column) && typeof width === "number" && isFinite(width)) {
        columnWidths[column] = clampColumnWidth(width);
      }
    }
  }

  return { hidden: hiddenColumns, widths: columnWidths };
}

/** Serialize settings, or return null when they equal the defaults. */
export function serializeColumnSettings(
  settings: TableColumnSettings,
): string | null {
  if (
    settings.hidden.length === 0 &&
    Object.keys(settings.widths).length === 0
  ) {
    return null;
  }
  return JSON.stringify(settings);
}

/**
 * Show a hidden column or hide a visible one, keeping the hidden list in the
 * table's column order. Hiding the last visible column is a no-op.
 */
export function toggleColumnVisibility(
  settings: TableColumnSettings,
  column: string,
  knownColumns: readonly string[],
): TableColumnSettings {
  if (!knownColumns.includes(column)) return settings;

  const isHidden = settings.hidden.includes(column);
  const nextHidden = knownColumns.filter((c) =>
    c === column ? !isHidden : settings.hidden.includes(c),
  );
  if (nextHidden.length >= knownColumns.length) return settings;

  return { ...settings, hidden: nextHidden };
}

export function hasCustomColumnSettings(settings: TableColumnSettings) {
  return serializeColumnSettings(settings) !== null;
}
