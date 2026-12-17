// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import DatasetFiles from "./DatasetFiles";

vi.mock("./DownloadOptionsMenu", () => ({
  DownloadOptionsMenu: () => null,
}));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const longPath = "project/shared/prefix/sample-001/reads.fastq.gz.c4gh";

let root: Root | undefined;
let container: HTMLDivElement | undefined;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
});

function render() {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() =>
    root!.render(
      <DatasetFiles
        datasetId="ds1"
        files={[
          {
            fileId: "f1",
            filePath: longPath,
            size: 20,
            decryptedSize: 10,
            checksums: [],
            downloadUrl: "",
          },
        ]}
      />,
    ),
  );
  return container;
}

describe("DatasetFiles path column", () => {
  it("toggles between truncated and full file paths", () => {
    const el = render();
    const pathSpan = () =>
      [...el.querySelectorAll("td span[tabindex]")].find(
        (s) => s.textContent === longPath,
      )!;
    const button = el.querySelector<HTMLButtonElement>(
      "th button[aria-expanded]",
    )!;

    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(pathSpan().className).toBe("clipboard-value-truncate");

    act(() => button.click());
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(button.getAttribute("aria-label")).toBe("Truncate file paths");
    expect(pathSpan().className).toBe("clipboard-value-wrap");

    act(() => button.click());
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(pathSpan().className).toBe("clipboard-value-truncate");
  });
});
