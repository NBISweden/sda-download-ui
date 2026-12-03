import { describe, it, expect } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import ColumnSettingsMenu from "./ColumnSettingsMenu";

const columns = [
  { key: "fileId", label: "File ID" },
  { key: "filePath", label: "Path" },
];

const noop = () => {};

function checkboxFor(html: string, label: string) {
  const id = html.match(new RegExp(`for="([^"]+)">${label}<`))?.[1];
  return html.match(new RegExp(`<input[^>]*id="${id}"[^>]*>`))?.[0] ?? "";
}

describe("ColumnSettingsMenu", () => {
  it("lists every column as a checked checkbox by default", () => {
    const html = renderToStaticMarkup(
      <ColumnSettingsMenu
        columns={columns}
        hiddenColumns={[]}
        onToggleColumn={noop}
        onReset={noop}
        canReset={false}
      />,
    );

    expect(html).toContain("Columns");
    expect(checkboxFor(html, "File ID")).toContain("checked");
    expect(checkboxFor(html, "Path")).toContain("checked");
    expect(checkboxFor(html, "Path")).not.toContain("disabled");
    expect(html).toMatch(/<button[^>]*disabled[^>]*>Reset columns/);
    expect(html).not.toContain("hidden</span>");
  });

  it("unchecks hidden columns and locks the last visible one", () => {
    const html = renderToStaticMarkup(
      <ColumnSettingsMenu
        columns={columns}
        hiddenColumns={["fileId"]}
        onToggleColumn={noop}
        onReset={noop}
        canReset={true}
      />,
    );

    expect(checkboxFor(html, "File ID")).not.toContain("checked");
    expect(checkboxFor(html, "Path")).toContain("disabled");
    expect(html).toContain('1<span class="visually-hidden"> hidden</span>');
    expect(html).not.toMatch(/<button[^>]*disabled[^>]*>Reset columns/);
  });
});
