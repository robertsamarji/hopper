export type TableCellValue = string | number | boolean | null | undefined;

export const formatTable = (data: Record<string, TableCellValue>[]): string => {
  const [firstRow] = data;

  if (firstRow === undefined) {
    return "";
  }

  const headers = Object.keys(firstRow);
  const rows = data.map((item) => headers.map((h) => String(item[h] ?? "")));

  // Calculate column widths
  const widths = headers.map((h, i) => {
    const headerWidth = h.length;
    const maxDataWidth = Math.max(...rows.map((r) => (r[i] ?? "").length));

    return Math.max(headerWidth, maxDataWidth);
  });

  // Build table
  const lines: string[] = [];

  // Header
  lines.push(
    headers.map((h, i) => h.padEnd(widths[i] ?? 0)).join("  "),
    widths.map((w) => "-".repeat(w)).join("  ")
  );

  // Rows
  for (const row of rows) {
    lines.push(row.map((cell, i) => cell.padEnd(widths[i] ?? 0)).join("  "));
  }

  return lines.join("\\n");
};
