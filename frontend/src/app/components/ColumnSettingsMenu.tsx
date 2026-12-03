"use client";

import { useId } from "react";

type ColumnOption = {
  key: string;
  label: string;
};

type ColumnSettingsMenuProps = {
  columns: readonly ColumnOption[];
  hiddenColumns: readonly string[];
  onToggleColumn: (key: string) => void;
  onReset: () => void;
  canReset: boolean;
};

/**
 * Dropdown with a checkbox per column to show or hide it. The menu stays
 * open while toggling, and the last visible column cannot be hidden.
 */
export default function ColumnSettingsMenu({
  columns,
  hiddenColumns,
  onToggleColumn,
  onReset,
  canReset,
}: ColumnSettingsMenuProps) {
  const idPrefix = useId();
  const visibleCount = columns.filter(
    (column) => !hiddenColumns.includes(column.key),
  ).length;

  return (
    <div className="dropdown">
      <button
        className="btn btn-outline-primary dropdown-toggle"
        type="button"
        data-bs-toggle="dropdown"
        data-bs-auto-close="outside"
        aria-expanded="false"
      >
        <i className="bi bi-layout-three-columns me-2" aria-hidden="true"></i>
        Columns
        {hiddenColumns.length > 0 && (
          <span className="badge text-bg-secondary ms-2">
            {hiddenColumns.length}
            <span className="visually-hidden"> hidden</span>
          </span>
        )}
      </button>
      <div className="dropdown-menu column-settings-menu p-2">
        <fieldset>
          <legend className="fs-6 fw-semibold px-2 mb-1">Show columns</legend>
          {columns.map((column) => {
            const id = `${idPrefix}-${column.key}`;
            const isVisible = !hiddenColumns.includes(column.key);
            return (
              <div className="form-check py-1 ms-2" key={column.key}>
                <input
                  id={id}
                  type="checkbox"
                  className="form-check-input"
                  checked={isVisible}
                  disabled={isVisible && visibleCount <= 1}
                  onChange={() => onToggleColumn(column.key)}
                  autoComplete="off"
                />
                <label className="form-check-label" htmlFor={id}>
                  {column.label}
                </label>
              </div>
            );
          })}
        </fieldset>
        <hr className="dropdown-divider" />
        <button
          type="button"
          className="dropdown-item rounded"
          onClick={onReset}
          disabled={!canReset}
        >
          Reset columns
        </button>
        <p className="small text-body-secondary px-2 mb-0 mt-1">
          To resize a column, drag the edge of its header, or focus the edge and
          use the arrow keys.
        </p>
      </div>
    </div>
  );
}
