// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import DatasetFiles from "./DatasetFiles";
import type { DatasetFile } from "@/app/actions/datasets";

vi.mock("./DownloadOptionsMenu", () => ({ DownloadOptionsMenu: () => null }));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function files(): DatasetFile[] {
  return Array.from({ length: 200 }, (_, i) => ({
    fileId: `f${i}`,
    filePath: `${i < 40 ? "match" : "other"}/file${i}.c4gh`,
    size: 1,
    decryptedSize: 1,
    checksums: [],
    downloadUrl: "",
  }));
}

let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = "";
});

function render() {
  const container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root!.render(<DatasetFiles files={files()} datasetId="ds1" />));
  return container;
}

function search(container: HTMLElement, term: string) {
  const input = container.querySelector<HTMLInputElement>("#file-filter")!;
  const setValue = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value",
  )!.set!;
  act(() => {
    setValue.call(input, term);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function button(container: HTMLElement, label: string) {
  return Array.from(container.querySelectorAll("button")).find((b) =>
    b.textContent?.includes(label),
  );
}

describe("DatasetFiles selection", () => {
  it("selects all files matching the search, across pages", () => {
    const container = render();
    search(container, "match/");
    const selectAll = button(container, "Select all 40 matching files");
    expect(selectAll).toBeDefined();
    act(() => selectAll!.click());
    expect(container.textContent).toContain("40 files selected");
  });

  it("hides the button when every match is on the current page", () => {
    const container = render();
    search(container, "match/file1.c4gh");
    expect(button(container, "matching files")).toBeUndefined();
  });
});
