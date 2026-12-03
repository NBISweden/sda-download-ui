"use client";

import React, { ReactNode, useLayoutEffect, useRef } from "react";
import {
  DEFAULT_COLUMN_WIDTH,
  clampColumnWidth,
  type ColumnWidths,
} from "../lib/tableColumns";

type CellValue = string | number | ReactNode;

type RowData = Record<string, CellValue>;

// Width of the row selection column once the table uses explicit widths.
const SELECT_COLUMN_WIDTH = 72;
const KEYBOARD_RESIZE_STEP = 10;
const KEYBOARD_RESIZE_STEP_LARGE = 50;

type TableProps<T extends RowData> = {
  data: T[];
  columns?: (keyof T)[];
  headers?: Partial<Record<keyof T, string>>;
  getRowId?: (row: T) => string;
  selectedIds?: Set<string>;
  onToggleRow?: (id: string) => void;
  /** Columns to leave out of the rendered table. */
  hiddenColumns?: readonly (keyof T)[];
  /** Accessible column names, for columns whose header text is blank. */
  columnLabels?: Partial<Record<keyof T, string>>;
  /**
   * Column widths in pixels. When any visible column has a width the table
   * switches to a fixed layout sized to the sum of its columns; otherwise the
   * browser sizes the columns as usual.
   */
  columnWidths?: ColumnWidths;
  /**
   * Enables resize handles on the column headers. Called with the widths of
   * all visible columns when a drag ends or on each arrow key press.
   */
  onColumnWidthsChange?: (widths: ColumnWidths) => void;
};

export function Table<T extends RowData>({
  data,
  columns,
  headers,
  getRowId,
  selectedIds,
  onToggleRow,
  hiddenColumns,
  columnLabels,
  columnWidths,
  onColumnWidthsChange,
}: TableProps<T>) {
  const tableColumns =
    columns ?? (data.length > 0 ? (Object.keys(data[0]) as (keyof T)[]) : []);
  const visibleColumns = hiddenColumns?.length
    ? tableColumns.filter((column) => !hiddenColumns.includes(column))
    : tableColumns;
  const visibleKeys = visibleColumns.map(String);

  const isSelectable = Boolean(onToggleRow);
  const isResizable = Boolean(onColumnWidthsChange);
  const hasExplicitWidths =
    isResizable && visibleKeys.some((key) => columnWidths?.[key] !== undefined);

  const tableRef = useRef<HTMLTableElement>(null);
  const colRefs = useRef(new Map<string, HTMLTableColElement>());
  const headerRefs = useRef(new Map<string, HTMLTableCellElement>());

  // Widths are applied through the CSSOM rather than `style` props so that no
  // inline style attributes are rendered (see the CSP notes in globals.scss).
  const applyWidths = (widths: ColumnWidths | null) => {
    const table = tableRef.current;
    if (!table) return;

    let total = isSelectable ? SELECT_COLUMN_WIDTH : 0;
    for (const key of visibleKeys) {
      const col = colRefs.current.get(key);
      const width = widths?.[key];
      if (col) col.style.width = width === undefined ? "" : `${width}px`;
      total += width ?? 0;
    }
    table.classList.toggle("table-layout-fixed", widths !== null);
    table.style.width = widths ? `${total}px` : "";
  };

  const explicitWidths = (): ColumnWidths =>
    Object.fromEntries(
      visibleKeys.map((key) => [
        key,
        columnWidths?.[key] ?? DEFAULT_COLUMN_WIDTH,
      ]),
    );

  // Current widths of all visible columns: the stored ones, or what the
  // browser laid out if the user has not resized anything yet.
  const currentWidths = (): ColumnWidths => {
    if (hasExplicitWidths) return explicitWidths();
    return Object.fromEntries(
      visibleKeys.map((key) => [
        key,
        clampColumnWidth(
          headerRefs.current.get(key)?.getBoundingClientRect().width ??
            DEFAULT_COLUMN_WIDTH,
        ),
      ]),
    );
  };

  useLayoutEffect(() => {
    if (!isResizable) return;
    applyWidths(hasExplicitWidths ? explicitWidths() : null);
  });

  const handleResizePointerDown =
    (key: string) => (event: React.PointerEvent<HTMLElement>) => {
      if (event.button !== 0) return;
      event.preventDefault();

      const handle = event.currentTarget;
      const startX = event.clientX;
      const startWidths = currentWidths();
      let widths = startWidths;

      const onMove = (moveEvent: PointerEvent) => {
        widths = {
          ...startWidths,
          [key]: clampColumnWidth(
            startWidths[key] + moveEvent.clientX - startX,
          ),
        };
        applyWidths(widths);
      };
      const onEnd = () => {
        handle.removeEventListener("pointermove", onMove);
        handle.removeEventListener("pointerup", onEnd);
        handle.removeEventListener("pointercancel", onEnd);
        handle.classList.remove("is-resizing");
        onColumnWidthsChange?.(widths);
      };

      handle.setPointerCapture?.(event.pointerId);
      handle.classList.add("is-resizing");
      handle.addEventListener("pointermove", onMove);
      handle.addEventListener("pointerup", onEnd);
      handle.addEventListener("pointercancel", onEnd);
      applyWidths(startWidths);
    };

  const handleResizeKeyDown =
    (key: string) => (event: React.KeyboardEvent<HTMLElement>) => {
      const direction =
        event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
      if (direction === 0) return;
      event.preventDefault();

      const step = event.shiftKey
        ? KEYBOARD_RESIZE_STEP_LARGE
        : KEYBOARD_RESIZE_STEP;
      const widths = currentWidths();
      onColumnWidthsChange?.({
        ...widths,
        [key]: clampColumnWidth(widths[key] + direction * step),
      });
    };

  const formatHeader = (key: keyof T): string => {
    if (headers?.[key]) return headers[key]!;

    return String(key).toUpperCase();
  };

  const columnLabel = (key: keyof T): string =>
    columnLabels?.[key] ?? (formatHeader(key).trim() || String(key));

  const renderCell = (value: CellValue): ReactNode => {
    if (React.isValidElement(value)) {
      return value;
    }

    if (typeof value === "number") {
      return value.toString();
    }

    return value;
  };

  return (
    <div className="table-responsive">
      <table
        ref={tableRef}
        className={isResizable ? "table table-resizable" : "table"}
      >
        {isResizable && (
          <colgroup>
            {isSelectable && <col className="col-w-select-fixed" />}
            {visibleKeys.map((key) => (
              <col
                key={key}
                ref={(element) => {
                  if (element) colRefs.current.set(key, element);
                  else colRefs.current.delete(key);
                }}
              />
            ))}
          </colgroup>
        )}
        <thead>
          <tr>
            {isSelectable && <th scope="col">Select</th>}
            {visibleColumns.map((column) => {
              const key = String(column);
              return (
                <th
                  key={key}
                  scope="col"
                  ref={(element) => {
                    if (element) headerRefs.current.set(key, element);
                    else headerRefs.current.delete(key);
                  }}
                >
                  {formatHeader(column)}
                  {isResizable && (
                    <span
                      className="column-resize-handle"
                      role="separator"
                      aria-orientation="vertical"
                      aria-label={`Resize ${columnLabel(column)} column`}
                      aria-valuenow={
                        hasExplicitWidths
                          ? (columnWidths?.[key] ?? DEFAULT_COLUMN_WIDTH)
                          : undefined
                      }
                      tabIndex={0}
                      onPointerDown={handleResizePointerDown(key)}
                      onKeyDown={handleResizeKeyDown(key)}
                    />
                  )}
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {data.map((row, rowIndex) => {
            const rowId = getRowId?.(row);
            const isSelected = rowId ? selectedIds?.has(rowId) : false;
            return (
              <tr key={rowId ?? rowIndex}>
                {isSelectable && (
                  <td>
                    <input
                      type="checkbox"
                      className="form-check-input file-selection-checkbox"
                      checked={isSelected}
                      onChange={() => {
                        if (rowId) {
                          onToggleRow?.(rowId);
                        }
                      }}
                      aria-label="Select file"
                      autoComplete="off"
                    />
                  </td>
                )}
                {visibleColumns.map((column) => (
                  <td key={String(column)}>{renderCell(row[column])}</td>
                ))}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
