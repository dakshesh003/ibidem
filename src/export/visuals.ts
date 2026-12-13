import type { ClaimRecord, EntityRecord, LinkRecord } from "../ledger/types.js";

function esc(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export function exportTimelineHtml(claims: ClaimRecord[], title = "Research Timeline"): string {
  const dated = claims.filter((c) => c.date?.original_text);
  const rows = dated
    .map(
      (c) =>
        `<div class="item ${esc(c.status)}"><span class="date">${esc(c.date!.original_text)} (${esc(c.date!.calendar)})</span> <span class="badge">${esc(c.status)}</span><p>${esc(c.statement)}</p><small>${esc(c.source_id)} · ${esc(c.location)}</small></div>`,
    )
    .join("\n");
  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)}</title>
<style>body{font-family:system-ui,sans-serif;max-width:860px;margin:2rem auto;padding:0 1rem}.item{border-left:4px solid #7c2d12;padding:.6rem 1rem;margin:1rem 0;background:#faf7f2}.item.verified{border-color:#15803d}.date{font-weight:700}.badge{font-size:12px;text-transform:uppercase;padding:2px 6px;background:#e5e7eb;border-radius:4px}</style>
</head><body><h1>${esc(title)}</h1>${rows || "<p>No dated claims recorded.</p>"}</body></html>`;
}

export function exportGeoJsonAndMap(
  claims: ClaimRecord[],
  title = "Place Map",
): {
  geojson: string;
  html: string;
} {
  const geoClaims = claims.filter((c) => typeof c.lat === "number" && typeof c.lon === "number");
  const fc = {
    type: "FeatureCollection",
    features: geoClaims.map((c) => ({
      type: "Feature",
      geometry: { type: "Point", coordinates: [c.lon!, c.lat!] },
      properties: {
        id: c.id,
        place: c.place ?? "",
        statement: c.statement,
        status: c.status,
      },
    })),
  };
  const pointsSvg = geoClaims
    .map((c) => {
      const x = ((c.lon! + 180) / 360) * 720;
      const y = ((90 - c.lat!) / 180) * 360;
      return `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="5" fill="${c.status === "verified" ? "#15803d" : "#991b1b"}"><title>${esc(c.place ?? c.id)}: ${esc(c.statement)}</title></circle>`;
    })
    .join("");
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)}</title></head>
<body><h1>${esc(title)}</h1><svg viewBox="0 0 720 360" width="720" height="360" style="border:1px solid #ccc;background:#f8fafc">${pointsSvg}</svg></body></html>`;
  return { geojson: JSON.stringify(fc, null, 2), html };
}

export function exportGraphMlAndNetwork(
  claims: ClaimRecord[],
  entities: EntityRecord[],
  links: LinkRecord[],
  title = "Entity & Claim Network",
): { graphml: string; html: string } {
  const nodesXml = entities
    .map((e) => `    <node id="${esc(e.id)}"><data key="label">${esc(e.name)}</data></node>`)
    .join("\n");
  const edgesXml = links
    .map(
      (l) =>
        `    <edge id="${esc(l.id)}" source="${esc(l.from_entity_id)}" target="${esc(l.to_entity_id)}"><data key="rel">${esc(l.relation)}:${esc(l.status)}</data></edge>`,
    )
    .join("\n");
  const xmlProlog = '<?xml version="1.0" ' + 'encoding="UTF-8"?>';
  const graphml = `${xmlProlog}
<graphml xmlns="http://graphml.graphdrawing.org/xmlns">
  <key id="label" for="node" attr.name="label" attr.type="string"/>
  <key id="rel" for="edge" attr.name="rel" attr.type="string"/>
  <graph id="ibidem" edgedefault="directed">
${nodesXml}
${edgesXml}
  </graph>
</graphml>`;
  const svgNodes = entities
    .map((e, i) => {
      const angle = (2 * Math.PI * i) / Math.max(1, entities.length);
      const cx = 300 + 180 * Math.cos(angle);
      const cy = 220 + 140 * Math.sin(angle);
      return `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="16" fill="#7c2d12"/><text x="${cx.toFixed(1)}" y="${(cy + 28).toFixed(1)}" text-anchor="middle" font-size="11">${esc(e.name)}</text>`;
    })
    .join("");
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)}</title></head>
<body><h1>${esc(title)}</h1><p>${entities.length} entities, ${links.length} links, ${claims.length} claims</p><svg viewBox="0 0 600 440" width="600" height="440" style="border:1px solid #ccc">${svgNodes}</svg></body></html>`;
  return { graphml, html };
}
