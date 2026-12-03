"use client";

import { useCallback, useMemo, useSyncExternalStore } from "react";
import {
  parseColumnSettings,
  serializeColumnSettings,
  toggleColumnVisibility,
  type ColumnWidths,
  type TableColumnSettings,
} from "../lib/tableColumns";

// Raw stored strings, keyed by storage key. localStorage is the backing
// store, but it can be missing or throw (private windows, blocked site data),
// so writes also land here and the settings still work for the current page.
const memory = new Map<string, string | null>();
const listeners = new Set<() => void>();

function readStored(key: string): string | null {
  if (memory.has(key)) return memory.get(key) ?? null;
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStored(key: string, value: string | null) {
  memory.set(key, value);
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
  } catch {
    // Keep the in-memory value only.
  }
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void) {
  // Pick up changes made in other tabs of the same browser.
  const onStorage = (event: StorageEvent) => {
    if (event.key === null) memory.clear();
    else memory.delete(event.key);
    listener();
  };
  listeners.add(listener);
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}

/**
 * Hidden columns and column widths for a table, remembered per browser under
 * `storageKey`. The server render and hydration use the defaults, and the
 * stored settings are applied right after.
 *
 * `columns` should be a stable (module-level) array.
 */
export function useTableColumnSettings(
  storageKey: string,
  columns: readonly string[],
) {
  const raw = useSyncExternalStore(
    subscribe,
    () => readStored(storageKey),
    () => null,
  );
  const settings = useMemo(
    () => parseColumnSettings(raw, columns),
    [raw, columns],
  );

  const save = useCallback(
    (next: TableColumnSettings) =>
      writeStored(storageKey, serializeColumnSettings(next)),
    [storageKey],
  );

  const toggleColumn = useCallback(
    (column: string) => save(toggleColumnVisibility(settings, column, columns)),
    [save, settings, columns],
  );

  const setColumnWidths = useCallback(
    (widths: ColumnWidths) =>
      save({ ...settings, widths: { ...settings.widths, ...widths } }),
    [save, settings],
  );

  const resetColumns = useCallback(
    () => writeStored(storageKey, null),
    [storageKey],
  );

  return { settings, toggleColumn, setColumnWidths, resetColumns };
}
