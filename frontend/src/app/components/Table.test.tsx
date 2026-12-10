import { describe, it, expect } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { Table } from "./Table";

const rows = [
  { id: "f1", name: "a.txt", size: 10, actions: "x" },
  { id: "f2", name: "b.txt", size: 20, actions: "y" },
];

describe("Table", () => {
  it("renders all columns and no resize handles by default", () => {
    const html = renderToStaticMarkup(<Table data={rows} />);

    expect(html).toContain('<th scope="col">ID</th>');
    expect(html).toContain("a.txt");
    expect(html).not.toContain("column-resize-handle");
    expect(html).not.toContain("<colgroup>");
  });

  it("leaves out hidden columns from headers and cells", () => {
    const html = renderToStaticMarkup(
      <Table
        data={rows}
        columns={["id", "name", "size"]}
        hiddenColumns={["id"]}
      />,
    );

    expect(html).not.toContain(">ID<");
    expect(html).not.toContain("f1");
    expect(html).toContain("NAME");
    expect(html).toContain("a.txt");
  });

  it("adds a labelled resize handle per visible column when resizable", () => {
    const html = renderToStaticMarkup(
      <Table
        data={rows}
        columns={["id", "name", "actions"]}
        headers={{ actions: " " }}
        columnLabels={{ actions: "Download" }}
        hiddenColumns={["id"]}
        onToggleRow={() => {}}
        getRowId={(row) => row.id}
        onColumnWidthsChange={() => {}}
      />,
    );

    expect(html).toContain('class="table table-resizable"');
    expect(html.match(/<col[ />]/g)).toHaveLength(3); // select + 2 visible
    expect(html.match(/role="separator"/g)).toHaveLength(2);
    expect(html).toContain('aria-label="Resize NAME column"');
    expect(html).toContain('aria-label="Resize Download column"');
    expect(html).not.toContain("Resize ID column");
    expect(html).not.toContain("style=");
  });

  it("exposes stored widths on the resize handles", () => {
    const html = renderToStaticMarkup(
      <Table
        data={rows}
        columns={["id", "name"]}
        columnWidths={{ name: 300 }}
        onColumnWidthsChange={() => {}}
      />,
    );

    expect(html).toContain('aria-valuenow="300"');
    // Columns without a stored width fall back to the default width.
    expect(html).toContain('aria-valuenow="160"');
  });
});
