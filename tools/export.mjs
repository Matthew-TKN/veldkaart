// Haalt alle punten en gebieden uit de gedeelde opslag (Firestore), koppelt ze aan de straten en percelen
// van MI-GLIS en zet alles in export/ plus één zip (bijvoorbeeld om aan ChatGPT te geven):
// veldkaart-magenta.xlsx, punten.csv, per-straat.csv, gebieden.csv, straten.csv, percelen.csv,
// veldkaart-magenta.geojson, percelen.geojson, ruwe-data.json en LEESMIJ.md.
// Gebruik: cd tools && npm install && npm run export      (of: node export.mjs [uitmap])
// Lezen kan zonder inloggen; het activiteitenlogboek en de leden zijn alleen voor beheerders en zitten er niet bij.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const hier = path.dirname(fileURLToPath(import.meta.url));
const uit = path.resolve(process.argv[2] || path.join(hier, "..", "export"));

// Dezelfde openbare sleutel als in index.html; de beveiliging zit in de Firestore-regels.
const KEY = "AIzaSyAnt6rTvFzmPMGipVv2MJTa2HTSsNymG0I";
const BASIS = "https://firestore.googleapis.com/v1/projects/veldkaart-magenta/databases/(default)/documents/";
const MIGLIS = "https://services2.arcgis.com/CK9GXvmosMB7QXv8/arcgis/rest/services/";

/* ---------- ophalen: Firestore ---------- */
const waarde = v => {
  const [t, x] = Object.entries(v)[0];
  if (t === "integerValue") return Number(x);
  if (t === "arrayValue") return (x.values || []).map(waarde);
  if (t === "mapValue") return Object.fromEntries(Object.entries(x.fields || {}).map(([k, i]) => [k, waarde(i)]));
  if (t === "nullValue") return null;
  return x;
};
async function haal(collectie) {
  const docs = []; let tok = "";
  do {
    const r = await fetch(BASIS + collectie + "?pageSize=300&key=" + KEY + (tok ? "&pageToken=" + tok : ""));
    const j = await r.json();
    if (!r.ok) throw new Error(`${collectie}: ${r.status} ${j.error?.status || ""}`);
    for (const d of j.documents || []) docs.push({
      id: d.name.split("/").pop(),
      ...Object.fromEntries(Object.entries(d.fields || {}).map(([k, v]) => [k, waarde(v)])),
      _aangemaakt: d.createTime, _gewijzigd: d.updateTime,
    });
    tok = j.nextPageToken;
  } while (tok);
  return docs;
}

/* ---------- ophalen: MI-GLIS in en rond het onderzoeksgebied ---------- */
// De grens staat in index.html (GRENS: vier randwegen, [lng,lat])
const GRENS = JSON.parse(fs.readFileSync(path.join(hier, "..", "index.html"), "utf8").match(/const GRENS=(\{.*?\});/)[1]);
const RING = [...GRENS.west, ...GRENS.noord.slice(1), ...GRENS.oost.slice(1), ...GRENS.zuid.slice(1, -1)];
const RAND = { west: "Magentakanaalweg", noord: "Nieuw Weergevondenweg", oost: "Santodorpweg / Rambali Mathoeraweg", zuid: "Frederikshoopweg" };
const marge = 0.0012; // ~130 m rond de grens, zodat randwegen en percelen aan de overkant meedoen
const box = [Math.min(...RING.map(p => p[0])) - marge, Math.min(...RING.map(p => p[1])) - marge, Math.max(...RING.map(p => p[0])) + marge, Math.max(...RING.map(p => p[1])) + marge];
async function haalMiglis(laag, velden) {
  const feats = [];
  for (let off = 0; ; off += 1000) {
    let j;
    for (let poging = 1; ; poging++) {
      try {
        const r = await fetch(MIGLIS + laag + "/query?" + new URLSearchParams({ where: "1=1", outFields: velden, returnGeometry: "true", outSR: "4326", geometryPrecision: "6",
          geometry: box.join(","), geometryType: "esriGeometryEnvelope", inSR: "4326", spatialRel: "esriSpatialRelIntersects", orderByFields: "FID",
          resultOffset: String(off), resultRecordCount: "1000", f: "json" }));
        j = await r.json(); if (j.error) throw new Error(JSON.stringify(j.error)); break;
      } catch (e) { if (poging >= 4) throw e; await new Promise(s => setTimeout(s, 2000 * poging)); }
    }
    feats.push(...j.features);
    if (!j.exceededTransferLimit && j.features.length < 1000) break;
  }
  return feats;
}

const opgehaald = new Date().toISOString();
console.log("ophalen: punten, gebieden, straten en percelen …");
const [ruwePunten, ruweGebieden, straatStukken, perceelVlakken] = await Promise.all([
  haal("punten"), haal("gebieden"),
  haalMiglis("Strpln/FeatureServer/0", "FID,STREETNAME,RESSORTNAM,STREETCLAS"),
  haalMiglis("Percelen_Online/FeatureServer/9", "FID,PerceelID,PerceelNR,PerceelOpp,EenheidOpp,Straat1,Straat2,Ressort,Distrikt,StatusPerc,PerceelOms"),
]);

/* ---------- meetkunde (lokaal plat in meters, ruim nauwkeurig genoeg voor 1 km²) ---------- */
const LAT0 = (box[1] + box[3]) / 2, MX = 111320 * Math.cos(LAT0 * Math.PI / 180), MY = 110574;
const m = ([lng, lat]) => [lng * MX, lat * MY];
function afstandTotLijn(p, lijn) {
  const [px, py] = m(p); let best = Infinity;
  for (let i = 1; i < lijn.length; i++) {
    const [ax, ay] = m(lijn[i - 1]), [bx, by] = m(lijn[i]), dx = bx - ax, dy = by - ay;
    const t = dx || dy ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy))) : 0;
    best = Math.min(best, Math.hypot(px - ax - t * dx, py - ay - t * dy));
  }
  return best;
}
const lengte = lijn => lijn.slice(1).reduce((s, q, i) => { const [ax, ay] = m(lijn[i]), [bx, by] = m(q); return s + Math.hypot(bx - ax, by - ay); }, 0);
function inRing([x, y], ring) {
  let binnen = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) binnen = !binnen;
  }
  return binnen;
}
const inVlak = (p, ringen) => ringen.reduce((b, r) => b !== inRing(p, r), false); // gaten tellen mee

/* ---------- omzetten ---------- */
const ERN = { "1": "Klein", "2": "Matig", "3": "Ernstig" };
const soortNaam = s => s === "Parklocatie" ? "Parkeerplek" : s || "Overig";
// Volgorde zoals in het formulier van de app
const TAGS = ["goot begroeid","afval in goot","afval langs straat","geen goot","goot lijkt goed","duiker dicht","beschadigde/verstopte kokers","water staat stil","water op weg","kuilen","verzakking","zandweg","asfalt","betegeld","grind","grind/zand"];
// Zelfde lijst als AFWATERING_TAGS in index.html: deze kleuren een punt rood
const NEGATIEF = new Set(["goot begroeid","afval in goot","afval langs straat","geen goot","duiker dicht","beschadigde/verstopte kokers","water staat stil","water op weg","kuilen","verzakking"]);
const probleem = p => !!(p.ernst || (p.tags || []).some(t => NEGATIEF.has(t)));
// Suriname = UTC-3, zonder zomertijd
const lokaal = iso => iso ? new Date(Date.parse(iso) - 3 * 3600e3).toISOString().slice(0, 16).replace("T", " ") : "";
const maps = (lat, lng) => `https://www.google.com/maps?q=${lat.toFixed(6)},${lng.toFixed(6)}`;
const r1 = v => Math.round(v * 10) / 10;

// Straten: stukken samenvoegen per naam (MI-GLIS schrijft ze in hoofdletters)
const mooi = s => String(s || "").trim().toLowerCase().replace(/(^|[\s\-'(./])([a-zà-ÿ])/g, (x, a, b) => a + b.toUpperCase()).replace(/ (Van|De|Der|Den|Naar|En|Het|Ten|Ter|Op) /g, w => w.toLowerCase());
const straten = new Map();
for (const f of straatStukken) {
  const naam = mooi(f.attributes.STREETNAME); if (!naam) continue;
  const s = straten.get(naam) || { naam, ressort: mooi(f.attributes.RESSORTNAM), lijnen: [], lengteInGebied: 0 };
  for (const lijn of f.geometry?.paths || []) {
    s.lijnen.push(lijn);
    // lengte binnen de grens: per stukje lijn, midden binnen de ring of op de grens zelf (randwegen, binnen 25 m)
    for (let i = 1; i < lijn.length; i++) {
      const mid = [(lijn[i - 1][0] + lijn[i][0]) / 2, (lijn[i - 1][1] + lijn[i][1]) / 2];
      if (inRing(mid, RING) || afstandTotLijn(mid, [...RING, RING[0]]) < 25) s.lengteInGebied += lengte([lijn[i - 1], lijn[i]]);
    }
  }
  straten.set(naam, s);
}
const percelen = perceelVlakken.filter(f => f.geometry?.rings).map(f => ({ ...f.attributes, ringen: f.geometry.rings }));

const punten = ruwePunten.filter(p => typeof p.lat === "number" && typeof p.lng === "number").sort((a, b) => a.nr - b.nr);
for (const p of punten) {
  const q = [p.lng, p.lat];
  const afst = [...straten.values()].map(s => ({ s, d: Math.min(...s.lijnen.map(l => afstandTotLijn(q, l))) })).sort((a, b) => a.d - b.d);
  p._straat = afst[0]?.s.naam || ""; p._straatAfstand = afst[0] ? r1(afst[0].d) : "";
  p._straat2 = afst[1] && afst[1].d < 40 ? afst[1].s.naam : ""; // kruising: tweede straat binnen 40 m
  // Perceel waarop het punt ligt; ligt het op de weg of in de goot, dan het dichtstbijzijnde perceel (tot 30 m)
  const per = percelen.find(x => inVlak(q, x.ringen));
  if (per) { p._perceel = per; p._perceelAfstand = 0; }
  else {
    const dicht = percelen.map(x => ({ x, d: Math.min(...x.ringen.map(r => afstandTotLijn(q, r))) })).sort((a, b) => a.d - b.d)[0];
    p._perceel = dicht && dicht.d <= 30 ? dicht.x : null; p._perceelAfstand = p._perceel ? r1(dicht.d) : "";
  }
  p._inGebied = inRing(q, RING);
}
const alleTags = [...TAGS, ...new Set(punten.flatMap(p => p.tags || []).filter(t => !TAGS.includes(t)))];

const rijPunt = p => ({
  "Nr": p.nr,
  "Soort": soortNaam(p.soort),
  "Ernst": ERN[p.ernst] || "",
  "Probleem": probleem(p) ? "ja" : "",
  "Kenmerken": (p.tags || []).join(", "),
  "Notitie": p.notitie || "",
  "Straat (dichtstbij)": p._straat,
  "Afstand tot straat (m)": p._straatAfstand,
  "Kruisende straat (<40 m)": p._straat2,
  "Perceel-ID": p._perceel?.PerceelID || "",
  "Perceelnr": p._perceel?.PerceelNR || "",
  "Afstand tot perceel (m)": p._perceelAfstand,
  "Perceel aan straat": [p._perceel?.Straat1, p._perceel?.Straat2].map(s => String(s || "").trim()).filter(Boolean).join(" / "),
  "In onderzoeksgebied": p._inGebied ? "ja" : "nee",
  "Breedtegraad": p.lat,
  "Lengtegraad": p.lng,
  "Nauwkeurigheid (m)": p.nauwkeurigheid ?? "",
  "Opgenomen door": p.door || "",
  "Tijdstip (Suriname)": lokaal(p.tijd),
  "Laatst gewijzigd (Suriname)": lokaal(p._gewijzigd),
  "Google Maps": maps(p.lat, p.lng),
  ...Object.fromEntries(alleTags.map(t => [t, (p.tags || []).includes(t) ? "x" : ""])),
  "ID": p.id,
});

// Per straat: hoeveel punten en welke problemen (basis voor een afwateringsplan)
const perStraat = [...straten.values()].map(s => {
  const ps = punten.filter(p => p._straat === s.naam);
  const tel = t => ps.filter(p => (p.tags || []).includes(t)).length;
  return {
    "Straat": s.naam,
    "Ressort": s.ressort,
    "Randweg": Object.entries(RAND).find(([k, n]) => n.includes(s.naam))?.[1] ? "ja" : "",
    "Lengte in gebied (m)": Math.round(s.lengteInGebied),
    "Punten": ps.length,
    "Afwatering-punten": ps.filter(p => p.soort === "Afwatering / water").length,
    "Wegdek-punten": ps.filter(p => p.soort === "Wegdek").length,
    "Met probleem": ps.filter(probleem).length,
    "Ernstig": ps.filter(p => p.ernst === "3").length, "Matig": ps.filter(p => p.ernst === "2").length, "Klein": ps.filter(p => p.ernst === "1").length,
    ...Object.fromEntries(alleTags.map(t => [t, tel(t)])),
    "Puntnummers": ps.map(p => p.nr).join(", "),
  };
}).filter(r => r.Punten || r["Lengte in gebied (m)"] > 0).sort((a, b) => b["Met probleem"] - a["Met probleem"] || b.Punten - a.Punten || a.Straat.localeCompare(b.Straat));

// De ring van een gebied staat plat als [lng,lat,lng,lat,…]
const ring = g => { const r = []; for (let i = 0; i + 1 < (g.ring || []).length; i += 2) r.push([g.ring[i], g.ring[i + 1]]); return r; };
const KLEUR = { groen: "Gecheckt (groen)", geel: "Nog te checken (geel)" };
const gebieden = ruweGebieden.filter(g => ring(g).length >= 3).sort((a, b) => a.nr - b.nr);
const rijGebied = g => {
  const r = ring(g), ps = punten.filter(p => inRing([p.lng, p.lat], r));
  return {
    "Nr": g.nr,
    "Status": KLEUR[g.kleur] || g.kleur || "",
    "Notitie": g.notitie || "",
    "Vlak meegeteld": g.vlak === false ? "nee" : "ja",
    "Straten": (g.namen || []).join(", "),
    "Straten uitgevinkt": (g.uit || []).join(", "),
    "Oppervlakte (m²)": Math.round(Math.abs(r.reduce((s, q, i) => { const [ax, ay] = m(q), [bx, by] = m(r[(i + 1) % r.length]); return s + ax * by - bx * ay; }, 0)) / 2),
    "Punten erin": ps.map(p => p.nr).join(", "),
    "Opgenomen door": g.door || "",
    "Tijdstip (Suriname)": lokaal(g.tijd),
    "Hoekpunten (lng lat)": r.map(([x, y]) => `${x.toFixed(6)} ${y.toFixed(6)}`).join("; "),
    "ID": g.id,
  };
};
const rijStraat = s => ({ "Straat": s.naam, "Ressort": s.ressort, "Lengte in gebied (m)": Math.round(s.lengteInGebied), "Lengte totaal in uitsnede (m)": Math.round(s.lijnen.reduce((t, l) => t + lengte(l), 0)) });
const rijPerceel = x => {
  const ps = punten.filter(p => p._perceel?.FID === x.FID);
  return {
    "Perceel-ID": x.PerceelID || "", "Perceelnr": x.PerceelNR || "", "Oppervlakte": x.PerceelOpp ?? "", "Eenheid": String(x.EenheidOpp || "").trim(),
    "Straat 1": String(x.Straat1 || "").trim(), "Straat 2": String(x.Straat2 || "").trim(), "Ressort": x.Ressort || "", "District": x.Distrikt || "",
    "Status": String(x.StatusPerc || "").trim(), "Omschrijving": String(x.PerceelOms || "").trim(),
    "In onderzoeksgebied": x.ringen.some(r => r.some(q => inRing(q, RING))) ? "ja" : "nee",
    "Punten erop": ps.map(p => p.nr).join(", "),
  };
};

/* ---------- wegschrijven ---------- */
fs.mkdirSync(uit, { recursive: true });
const bestanden = {};
const schrijf = (naam, inhoud) => { fs.writeFileSync(path.join(uit, naam), inhoud); bestanden[naam] = path.join(uit, naam); };

// Gewone CSV (komma, punt als decimaalteken, UTF-8): leest goed in ChatGPT, Python en Google Sheets.
// Voor Belgische Excel is het .xlsx-bestand handiger.
const csv = rijen => {
  const kol = Object.keys(rijen[0] || {});
  const cel = v => { const s = String(v ?? ""); return /[,"\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  return "﻿" + [kol.join(","), ...rijen.map(r => kol.map(k => cel(r[k])).join(","))].join("\r\n") + "\r\n";
};
const rP = punten.map(rijPunt), rG = gebieden.map(rijGebied), rS = [...straten.values()].sort((a, b) => a.naam.localeCompare(b.naam)).map(rijStraat), rPc = percelen.map(rijPerceel);
schrijf("punten.csv", csv(rP));
schrijf("per-straat.csv", csv(perStraat));
schrijf("gebieden.csv", csv(rG.length ? rG : [{ Nr: "" }]));
schrijf("straten.csv", csv(rS));
schrijf("percelen.csv", csv(rPc));

// GeoJSON voor QGIS / Google Earth / geojson.io
const geo = {
  type: "FeatureCollection",
  features: [
    { type: "Feature", geometry: { type: "Polygon", coordinates: [[...RING, RING[0]]] }, properties: { laag: "onderzoeksgebied", naam: "Onderzoeksgebied Magenta", randwegen: Object.values(RAND).join(", ") } },
    ...punten.map(p => ({ type: "Feature", geometry: { type: "Point", coordinates: [p.lng, p.lat] },
      properties: { laag: "punt", nr: p.nr, soort: soortNaam(p.soort), ernst: ERN[p.ernst] || "", probleem: probleem(p), kenmerken: (p.tags || []).join(", "), notitie: p.notitie || "",
        straat: p._straat, perceel: p._perceel?.PerceelID || "", door: p.door || "", tijd: p.tijd, nauwkeurigheid: p.nauwkeurigheid ?? null, id: p.id } })),
    ...gebieden.map(g => { const r = ring(g); return { type: "Feature", geometry: { type: "Polygon", coordinates: [[...r, r[0]]] },
      properties: { laag: "gebied", gebied: g.nr, status: KLEUR[g.kleur] || g.kleur, notitie: g.notitie || "", straten: (g.namen || []).join(", "), door: g.door || "", tijd: g.tijd, id: g.id } }; }),
    ...[...straten.values()].map(s => ({ type: "Feature", geometry: { type: "MultiLineString", coordinates: s.lijnen }, properties: { laag: "straat", naam: s.naam, ressort: s.ressort, bron: "MI-GLIS" } })),
  ],
};
schrijf("veldkaart-magenta.geojson", JSON.stringify(geo));
schrijf("percelen.geojson", JSON.stringify({ type: "FeatureCollection", features: percelen.map((x, i) => ({ type: "Feature", geometry: { type: "Polygon", coordinates: x.ringen }, properties: { ...rPc[i], bron: "MI-GLIS Percelen Online" } })) }));
schrijf("ruwe-data.json", JSON.stringify({ opgehaald, punten: ruwePunten, gebieden: ruweGebieden }, null, 1));

/* ---------- LEESMIJ: uitleg voor wie (of welke AI) de gegevens leest ---------- */
const datums = punten.map(p => p.tijd).filter(Boolean).sort();
const telTags = alleTags.map(t => [t, punten.filter(p => (p.tags || []).includes(t)).length]).filter(x => x[1]).sort((a, b) => b[1] - a[1]);
const leesmij = `# Veldkaart Magenta – veldgegevens

Opgehaald op ${lokaal(opgehaald)} (Suriname-tijd, UTC−3) uit de gedeelde veldkaart https://matthew-tkn.github.io/veldkaart/

## Context
Inventarisatie van het onderzoeksgebied **Magenta** in Koewarasan (district Wanica), Paramaribo-zuid, Suriname,
voor Praktisch Werken 1 (Citylab Car Project, PTC Infrastructuur). Doel: de toestand van de **afwatering** (goten,
duikers, kokers, stilstaand water) en het **wegdek** in kaart brengen, als basis voor een plan om de afwatering te verbeteren.

Het gebied wordt begrensd door ${Object.entries(RAND).map(([k, n]) => `${n} (${k})`).join(", ")}.

Studenten liepen of reden door het gebied en legden met hun telefoon **punten** vast: een plek met een soort,
vinkjes (kenmerken), eventueel een ernst en een vrije notitie. Daarnaast tekenden ze **gebieden** (blokken die zijn
gecontroleerd of nog moeten worden). Straten en percelen komen van **MI-GLIS** (Suriname, openbare kaartdiensten).

## Cijfers
- ${punten.length} punten (${punten.filter(p => p._inGebied).length} binnen de grens), ${punten.filter(probleem).length} met een probleem, ${punten.filter(p => p.notitie).length} met een notitie
- Opgenomen tussen ${lokaal(datums[0])} en ${lokaal(datums[datums.length - 1])}
- Per soort: ${Object.entries(punten.reduce((o, p) => (o[soortNaam(p.soort)] = (o[soortNaam(p.soort)] || 0) + 1, o), {})).map(([k, v]) => `${k} ${v}`).join(", ")}
- Vinkjes: ${telTags.map(([t, n]) => `${t} ${n}`).join(", ")}
- ${gebieden.length} getekende gebied(en), ${straten.size} straten en ${percelen.length} percelen van MI-GLIS in en rond het gebied

## Bestanden
| Bestand | Inhoud |
|---|---|
| \`punten.csv\` | Eén rij per punt, met de dichtstbijzijnde straat, het perceel waarop het ligt en één kolom per vinkje ("x" = aangevinkt) |
| \`per-straat.csv\` | Per straat: lengte binnen het gebied, aantal punten, aantal problemen, ernst en hoe vaak elk vinkje voorkomt; gesorteerd op aantal problemen |
| \`gebieden.csv\` | De getekende gebieden met status, notitie, straten en welke punten erin liggen |
| \`straten.csv\` | Straten van MI-GLIS in en rond het gebied, met lengte binnen de grens |
| \`percelen.csv\` | Percelen van MI-GLIS (kadaster) in en rond het gebied, met de punten die erop liggen |
| \`veldkaart-magenta.xlsx\` | Alles hierboven in één Excel-bestand, plus een tabblad Overzicht |
| \`veldkaart-magenta.geojson\` | Kaartlagen: grens, punten, gebieden en straten (veld \`laag\`), coördinaten WGS84 [lengtegraad, breedtegraad] |
| \`percelen.geojson\` | De perceelvlakken |
| \`ruwe-data.json\` | De punten en gebieden precies zoals ze in de database staan |

CSV's: komma als scheidingsteken, punt als decimaalteken, UTF-8.

## Betekenis van de velden
- **Soort**: Afwatering / water, Wegdek, Parkeerplek of Overig.
- **Ernst**: Klein, Matig of Ernstig; leeg = niet ingevuld (dus niet: "geen probleem").
- **Probleem** = "ja" als er een ernst is gekozen of minstens één negatief vinkje is gezet. Zo kleurt de kaart een punt rood.
- **Negatieve vinkjes** (probleem): ${[...NEGATIEF].join(", ")}.
- **Neutrale of positieve vinkjes** (beschrijving): ${TAGS.filter(t => !NEGATIEF.has(t)).join(", ")}.
- **Notitie**: vrije tekst van de student; sommige notities beginnen met "Luchtfoto:" en zijn dan vanaf de luchtfoto
  ingevuld en nog niet ter plekke gecontroleerd.
- **Straat (dichtstbij)** en **Afstand tot straat** zijn berekend: de kortste afstand van het punt tot de straatlijn
  van MI-GLIS. **Kruisende straat** staat er als een tweede straat binnen 40 m ligt (kruispunt).
- **Perceel-ID / Perceelnr** = het MI-GLIS-perceel waarop het punt ligt (**Afstand tot perceel** = 0). De meeste
  punten liggen op de weg of in de goot; dan staat hier het dichtstbijzijnde perceel en de afstand tot de perceelgrens.
  Leeg = geen perceel binnen 30 m.
- **Lengte in gebied** van een straat telt ook de randwegen mee (de straten óp de grens, binnen 25 m).
- **Nauwkeurigheid (m)** = GPS-nauwkeurigheid bij het vastleggen; leeg = punt met de hand op de kaart gezet.
- Tijden zijn Suriname-tijd.

## Let op
- Dit is een momentopname; de veldkaart wordt nog aangevuld.
- Niet elk punt heeft een ernst; prioriteren op ernst alleen is dus onvolledig. Het aantal negatieve vinkjes per
  straat (per-straat.csv) geeft een tweede maat.
- Straat en perceel zijn automatisch toegekend op afstand; bij punten midden tussen twee straten kan dat afwijken.
`;
schrijf("LEESMIJ.md", leesmij);

// Excel alleen als exceljs geïnstalleerd is (npm install in tools/)
let ExcelJS = null;
try { ExcelJS = (await import("exceljs")).default; } catch (e) { console.log("exceljs ontbreekt: geen .xlsx. Draai eerst 'npm install' in tools/."); }
if (ExcelJS) {
  const wb = new ExcelJS.Workbook();
  const blad = (naam, rijen, breed) => {
    const ws = wb.addWorksheet(naam, { views: [{ state: "frozen", ySplit: 1 }] });
    const kol = Object.keys(rijen[0] || {});
    ws.columns = kol.map(k => ({ header: k, key: k, width: breed[k] || Math.min(Math.max(k.length + 2, 6), 18) }));
    rijen.forEach(r => ws.addRow(r));
    ws.getRow(1).font = { bold: true };
    if (kol.length) ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: kol.length } };
    for (const k of ["Notitie", "Omschrijving"]) if (kol.includes(k)) ws.getColumn(k).alignment = { wrapText: true, vertical: "top" };
    if (kol.includes("Google Maps")) ws.getColumn("Google Maps").eachCell((c, i) => { if (i > 1) c.value = { text: "kaart", hyperlink: c.value }; });
  };
  const ov = wb.addWorksheet("Overzicht");
  const tel = f => { const mp = new Map(); punten.forEach(p => [].concat(f(p)).forEach(v => mp.set(v, (mp.get(v) || 0) + 1))); return [...mp].sort((a, b) => b[1] - a[1]); };
  const sectie = (titel, paren) => { ov.addRow([titel]).font = { bold: true }; paren.forEach(r => ov.addRow(r)); ov.addRow([]); };
  ov.addRow([`Veldkaart Magenta, opgehaald ${lokaal(opgehaald)} (Suriname-tijd)`]).font = { bold: true, size: 13 };
  ov.addRow([`${punten.length} punten, ${punten.filter(probleem).length} met probleem, ${punten.filter(p => p.notitie).length} met notitie, ${gebieden.length} gebied(en)`]);
  ov.addRow([]);
  sectie("Per soort", tel(p => soortNaam(p.soort)));
  sectie("Per straat (punten)", tel(p => p._straat || "onbekend"));
  sectie("Per persoon", tel(p => p.door || "onbekend"));
  sectie("Per ernst", tel(p => ERN[p.ernst] || "geen ernst gekozen"));
  sectie("Per kenmerk (vinkje)", tel(p => p.tags || []));
  ov.getColumn(1).width = 38; ov.getColumn(2).width = 8;
  blad("Punten", rP, { "Notitie": 60, "Kenmerken": 34, "Soort": 18, "Straat (dichtstbij)": 24, "Kruisende straat (<40 m)": 20, "Perceel aan straat": 20, "Tijdstip (Suriname)": 17, "Laatst gewijzigd (Suriname)": 17, "Breedtegraad": 11, "Lengtegraad": 11, "ID": 22 });
  blad("Per straat", perStraat, { "Straat": 28, "Puntnummers": 40 });
  blad("Gebieden", rG.length ? rG : [{ Nr: "" }], { "Notitie": 30, "Straten": 50, "Hoekpunten (lng lat)": 60, "Status": 20, "ID": 22 });
  blad("Straten", rS, { "Straat": 30 });
  blad("Percelen", rPc, { "Omschrijving": 50, "Straat 1": 22, "Straat 2": 18 });
  const xlsx = path.join(uit, "veldkaart-magenta.xlsx");
  await wb.xlsx.writeFile(xlsx); bestanden["veldkaart-magenta.xlsx"] = xlsx;
}

// Alles in één zip
let JSZip = null;
try { JSZip = (await import("jszip")).default; } catch (e) { console.log("jszip ontbreekt: geen zip. Draai eerst 'npm install' in tools/."); }
if (JSZip) {
  const zip = new JSZip(), map = `veldkaart-magenta-${lokaal(opgehaald).slice(0, 10)}`;
  for (const [naam, pad] of Object.entries(bestanden)) zip.file(`${map}/${naam}`, fs.readFileSync(pad));
  const zipPad = path.join(uit, `${map}.zip`);
  fs.writeFileSync(zipPad, await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE", compressionOptions: { level: 9 } }));
  console.log(`zip: ${zipPad} (${(fs.statSync(zipPad).size / 1024).toFixed(0)} kB)`);
}
console.log(`${punten.length} punten, ${gebieden.length} gebied(en), ${straten.size} straten en ${percelen.length} percelen geschreven naar ${uit}`);
