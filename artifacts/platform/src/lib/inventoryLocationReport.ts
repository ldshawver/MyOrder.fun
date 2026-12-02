type InventoryReportRow = {
  number: number;
  name: string;
  quantity: string | number | null;
  par: string | number | null;
};

export type InventoryLocationReport = {
  generatedAt: string;
  locations: {
    name: string;
    id: number;
    inventory: InventoryReportRow[];
    operational: InventoryReportRow[];
  }[];
};

const entities: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const escape = (value: string | number) => String(value).replace(/[&<>"']/g, character => entities[character]);
const quantity = (value: string | number | null, fallback: string) =>
  value === null ? fallback : escape(String(value).replace(/(\.\d*?[1-9])0+$|\.0+$/, "$1"));

export function renderInventoryLocationReport(report: InventoryLocationReport, allLocations: boolean): string {
  const printer = allLocations ? "Brother laser · US Letter (8.5 × 11 in) · Black and white" : "Brightek POS80 · 80 mm roll";
  const layout = allLocations ? "letter portrait; margin: 0.5in" : "auto; margin: 0";
  const rows = (items: InventoryReportRow[]) => items.map(item => `
    <tr><td><strong>#${escape(item.number)}</strong> ${escape(item.name)}</td>
      <td><strong>${quantity(item.quantity, "Not counted")}</strong></td><td class="par">${quantity(item.par, "—")}</td></tr>`).join("");
  const table = (title: string, items: InventoryReportRow[]) => items.length ? `
    <h3>${title}</h3><table><thead><tr><th>Item</th><th>On hand</th><th class="par">PAR</th></tr></thead><tbody>${rows(items)}</tbody></table>` : "";
  const content = report.locations.map(location => `
    <section><h2>${escape(location.name)}</h2>
    ${table("Catalogue inventory", location.inventory)}${table("Operational supplies", location.operational)}
    ${location.inventory.length || location.operational.length ? "" : "<p>No inventory recorded.</p>"}</section>`).join("");
  const timestamp = new Intl.DateTimeFormat(undefined, {
    year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short",
  }).format(new Date(report.generatedAt));
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Inventory by location</title>
    <style>
      @page { size: ${layout}; }
      * { box-sizing: border-box; }
      body { color: #000; background: #fff; font: ${allLocations ? "11" : "9"}pt Arial, sans-serif; margin: 0 auto; ${allLocations ? "max-width: 7.5in;" : "width: 72mm; padding: 2mm 0;"} }
      h1, h2, h3 { margin: .6em 0 .25em; break-after: avoid; }
      p { margin: .25em 0 .65em; }
      section + section { margin-top: 1.2em; }
      table { border-collapse: collapse; width: 100%; }
      th, td { padding: .28em .2em; text-align: left; vertical-align: top; border-bottom: 1px solid #888; overflow-wrap: anywhere; }
      th:not(:first-child), td:not(:first-child) { text-align: right; }
      tr { break-inside: avoid; }
      .par { font-size: .82em; font-weight: normal; }
      @media print { .screen-only { display: none; } }
    </style></head><body><h1>Inventory by location</h1>
    <p class="screen-only">Print destination: ${printer}</p><p>Run: ${escape(timestamp)}</p>
    ${content || "<p>No active inventory locations.</p>"}</body></html>`;
}

export function exportInventoryLocationCsv(report: InventoryLocationReport): string {
  const cell = (value: string | number | null) => {
    const text = String(value ?? "");
    const safe = typeof value === "string" && /^(?:[\t\r\n]|\s*[=+@-])/.test(text) ? "'" + text : text;
    return '"' + safe.replace(/"/g, '""') + '"';
  };
  const rows = report.locations.flatMap(location =>
    [...location.inventory, ...location.operational].map(item =>
      [location.name, item.number, item.name, item.quantity, item.par].map(cell).join(","),
    ),
  );
  return ["Location,Item number,Item,On hand,PAR", ...rows].join("\r\n");
}
