/** One CSV cell: quoted, with spreadsheet formulas neutralised. */
export const csvCell = (v: unknown) => {
    const s = String(v ?? '');
    const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
    return `"${safe.replace(/"/g, '""')}"`;
};

/** Rows to CSV text (Excel-friendly line endings). */
export const toCsv = (header: unknown[], rows: unknown[][]) =>
    [header, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
