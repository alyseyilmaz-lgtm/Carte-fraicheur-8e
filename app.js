/* =============================================================================
 * Carte de fraîcheur — Paris 8e
 * -----------------------------------------------------------------------------
 * Estimation de la chaleur ressentie par rue, en fonction de l'heure et du
 * scénario météo.
 *
 *   T_ressentie = T_base + Modificateur_Ombre(heure, hauteur_bati)
 *                        + Modificateur_Bitume - Modificateur_Fraicheur
 *
 * Les relations spatiales statiques (hauteur du bâti voisin `h_bati`, proximité
 * d'un espace frais `cool`) sont précalculées par filter_data.py et stockées
 * dans les propriétés de chaque tronçon. Le navigateur n'effectue donc que
 * l'arithmétique dépendante de l'heure et du scénario, ce qui garde l'app fluide.
 * ========================================================================== */

"use strict";

/* ----------------------------- Paramètres ------------------------------- */
const SCENARIOS = {
  normal:   { label: "Normal",   tBase: 28 },
  canicule: { label: "Canicule", tBase: 38 },
};

const ALGO = {
  bitume: 2.5,        // malus asphalte (°C), constant sur les rues
  fraicheurMax: 4.5,  // bonus évapotranspiration maxi (°C) au contact d'un espace frais
  coolDistM: 30,      // portée du bonus de fraîcheur (m)
  shadeMin: 2,        // modificateur d'ombre minimal (rue à l'ombre)
  shadeSpan: 10,      // amplitude ombre -> plein soleil (shadeMin+shadeSpan = +12 midi)
  streetWidthM: 16,   // largeur indicative de rue pour la part d'ombre portée
  crossMin: 0.55,     // ombrage résiduel quand le soleil est dans l'axe de la rue
  sunPeakHour: 14,    // midi solaire approx. (été, heure légale)
  sunMaxElevDeg: 62,  // élévation solaire maxi (été à Paris)
  dayWidth: 6.8,      // demi-amplitude de la course solaire (lissage jour)
};

// Échelle de couleurs : du frais (bleu/vert) au très chaud (rouge/violet)
const TEMP_MIN = 26, TEMP_MAX = 53;
const COLOR_STOPS = [
  [0.00, [ 43, 131, 186]], // bleu
  [0.20, [ 90, 196, 196]], // cyan
  [0.40, [120, 198, 121]], // vert
  [0.55, [255, 221, 100]], // jaune
  [0.70, [253, 162,  62]], // orange
  [0.85, [220,  58,  44]], // rouge
  [1.00, [123,  31, 122]], // violet
];

/* ----------------------------- État global ------------------------------ */
const state = {
  hour: 14,
  scenario: "normal",
  troncons: null,
  layers: {},
};

/* =============================== Modèle solaire ========================== */
const DEG = Math.PI / 180;
// Élévation du soleil (degrés), parabole centrée sur le midi solaire.
function sunElevation(hour) {
  const t = (hour - ALGO.sunPeakHour) / ALGO.dayWidth;
  return Math.max(1.5, ALGO.sunMaxElevDeg * (1 - t * t));
}
// Azimut indicatif : Est le matin -> Sud à midi -> Ouest le soir.
function sunAzimuth(hour) {
  return 95 + (hour - 8) * (265 - 95) / 12;
}
// Puissance du rayonnement direct (0..1), proportionnelle à sin(élévation),
// normalisée à 1 au midi solaire. Faible le matin/soir même en plein soleil.
function sunStrength(hour) {
  const s = Math.sin(sunElevation(hour) * DEG) / Math.sin(ALGO.sunMaxElevDeg * DEG);
  return Math.max(0, Math.min(1, s));
}

/* =============================== Algorithme ============================== */
/**
 * Modificateur d'ombre — modèle CONTINU, orienté (rue-canyon).
 *
 * 1. Ombre portée par le bâti voisin : `h / tan(élévation)`.
 * 2. Facteur d'orientation `cross` ∈ [crossMin, 1] : part de cette ombre qui
 *    tombe EN TRAVERS de la rue. Dépend de l'angle entre l'axe de la rue et
 *    l'azimut du soleil — soleil perpendiculaire à la rue -> ombre en travers
 *    maximale (1) ; soleil dans l'axe -> la lumière s'engouffre dans le canyon,
 *    ombrage résiduel seulement (crossMin).
 * 3. Part de soleil `exposure` ∈ [0,1] = 1 − (ombre_en_travers / largeur).
 * 4. Puissance du rayonnement `strength` ∈ [0,1] : hauteur du soleil.
 *
 * modificateur = shadeMin + shadeSpan · exposure · strength
 *   -> rue à l'ombre : +2 °C ; rue ouverte en plein midi : +12 °C.
 * Tous les facteurs varient continûment avec l'heure : pas de saut brutal.
 */
function shadeModifier(hour, hBati, bearing) {
  const elevDeg = sunElevation(hour);
  const shadowLen = hBati > 0 ? hBati / Math.tan(elevDeg * DEG) : 0;

  // Angle aigu (0-90°) entre l'axe de la rue et la direction du soleil.
  let align = Math.abs(sunAzimuth(hour) - (bearing || 0)) % 180;
  if (align > 90) align = 180 - align;
  const cross = ALGO.crossMin + (1 - ALGO.crossMin) * Math.sin(align * DEG);

  const exposure = Math.max(0, Math.min(1, 1 - (shadowLen * cross) / ALGO.streetWidthM));
  const strength = sunStrength(hour);
  const value = ALGO.shadeMin + ALGO.shadeSpan * exposure * strength;
  return { value, exposure, elevDeg, align, sunlit: exposure * strength > 0.45 };
}

/** Libellé d'orientation d'une rue (axe non orienté) à partir de son cap. */
function orientationLabel(bearing) {
  if (bearing == null) return "—";
  const b = ((bearing % 180) + 180) % 180;
  const dirs = [[0, "Nord-Sud"], [45, "NE-SO"], [90, "Est-Ouest"], [135, "NO-SE"], [180, "Nord-Sud"]];
  let best = dirs[0];
  for (const d of dirs) if (Math.abs(b - d[0]) < Math.abs(b - best[0])) best = d;
  return best[1];
}

/** Bonus de fraîcheur, dégradé selon la distance à l'espace frais le + proche. */
function fraicheurBonus(props) {
  if (!props.cool || props.cool_dist == null) return 0;
  const f = 1 - props.cool_dist / ALGO.coolDistM;
  return ALGO.fraicheurMax * Math.max(0, Math.min(1, f));
}

/** Température ressentie d'un tronçon + détail des composantes. */
function feltTemperature(props, hour, scenario) {
  const tBase = SCENARIOS[scenario].tBase;
  const shade = shadeModifier(hour, props.h_bati || 0, props.bearing);
  const bitume = ALGO.bitume;
  const fraicheur = fraicheurBonus(props);
  const temp = tBase + shade.value + bitume - fraicheur;
  return { temp, tBase, shade, bitume, fraicheur };
}

/* =============================== Couleurs ================================ */
function lerp(a, b, t) { return a + (b - a) * t; }

function colorForTemp(temp) {
  let f = (temp - TEMP_MIN) / (TEMP_MAX - TEMP_MIN);
  f = Math.max(0, Math.min(1, f));
  for (let i = 1; i < COLOR_STOPS.length; i++) {
    const [p0, c0] = COLOR_STOPS[i - 1];
    const [p1, c1] = COLOR_STOPS[i];
    if (f <= p1) {
      const t = (f - p0) / (p1 - p0);
      const r = Math.round(lerp(c0[0], c1[0], t));
      const g = Math.round(lerp(c0[1], c1[1], t));
      const b = Math.round(lerp(c0[2], c1[2], t));
      return `rgb(${r},${g},${b})`;
    }
  }
  const last = COLOR_STOPS[COLOR_STOPS.length - 1][1];
  return `rgb(${last[0]},${last[1]},${last[2]})`;
}

// Repères numériques affichés sous la barre de couleur.
const LEGEND_TICKS = [26, 30, 34, 38, 42, 46, 50, 53];

function buildLegendGradient() {
  const stops = COLOR_STOPS.map(([p, c]) =>
    `rgb(${c[0]},${c[1]},${c[2]}) ${Math.round(p * 100)}%`).join(", ");
  document.getElementById("legendBar").style.background =
    `linear-gradient(90deg, ${stops})`;

  // Graduation chiffrée positionnée sur l'échelle de température.
  const box = document.getElementById("legendTicks");
  box.innerHTML = LEGEND_TICKS.map((t) => {
    const pct = ((t - TEMP_MIN) / (TEMP_MAX - TEMP_MIN)) * 100;
    const label = t === TEMP_MAX ? `${t}+` : `${t}`;
    return `<span class="tick" style="left:${pct}%"><i></i>${label}</span>`;
  }).join("");
}

/* =============================== Carte =================================== */
const map = L.map("map", { zoomControl: true, preferCanvas: true })
  .setView([48.8718, 2.3120], 14);

L.tileLayer("https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}{r}.png", {
  attribution:
    '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> ' +
    '&copy; <a href="https://carto.com/attributions">CARTO</a>',
  subdomains: "abcd",
  maxZoom: 20,
}).addTo(map);

/* ----------------------------- Styles couches --------------------------- */
function streetStyle(feature) {
  const { temp } = feltTemperature(feature.properties, state.hour, state.scenario);
  feature.properties._temp = temp;
  return { color: colorForTemp(temp), weight: 5, opacity: 0.9, lineCap: "round" };
}

function streetPopup(feature) {
  const p = feature.properties;
  const d = feltTemperature(p, state.hour, state.scenario);
  const expoPct = Math.round(d.shade.exposure * 100);
  const tag = d.shade.sunlit
    ? '<span class="tag sun">Ensoleillée</span>'
    : (d.shade.exposure < 0.25
        ? '<span class="tag shade">Ombragée</span>'
        : '<span class="tag part">Mi-ombre</span>');
  const cool = d.fraicheur > 0 ? ' <span class="tag cool">Près d\'un espace frais</span>' : "";
  return `
    <div class="popup-title">Tronçon de rue ${tag}${cool}</div>
    <div class="popup-temp" style="color:${colorForTemp(d.temp)}">${d.temp.toFixed(1)} °C ressentis</div>
    <div class="popup-row"><span class="k">Base météo</span><span>${d.tBase} °C</span></div>
    <div class="popup-row"><span class="k">Ombre / soleil</span><span>+${d.shade.value.toFixed(1)} °C <small>(${expoPct}% au soleil)</small></span></div>
    <div class="popup-row"><span class="k">Bitume</span><span>+${d.bitume.toFixed(1)} °C</span></div>
    <div class="popup-row"><span class="k">Fraîcheur</span><span>${d.fraicheur ? "-" + d.fraicheur.toFixed(1) : "0.0"} °C</span></div>
    <hr style="border:none;border-top:1px solid #ddd;margin:6px 0" />
    <div class="popup-row"><span class="k">Orientation de la rue</span><span>${orientationLabel(p.bearing)}</span></div>
    <div class="popup-row"><span class="k">Hauteur bâti voisin</span><span>${(p.h_bati || 0).toFixed(0)} m</span></div>
    ${p.cool_dist != null ? `<div class="popup-row"><span class="k">Espace frais le + proche</span><span>${p.cool_dist} m</span></div>` : ""}
  `;
}

/* -------------------- Équipements sensibles à la chaleur ---------------- */
// Enfants et personnes âgées sont les publics les plus vulnérables aux fortes
// chaleurs : on les localise pour repérer les sites exposés.
const FACILITY_KINDS = {
  maternelle:    { emoji: "🧸", color: "#e76f51", label: "École maternelle" },
  elementaire:   { emoji: "🏫", color: "#e9924f", label: "École élémentaire" },
  petiteEnfance: { emoji: "👶", color: "#c86fb0", label: "Crèche / halte-garderie" },
  senior:        { emoji: "👵", color: "#6a5acd", label: "Personnes âgées / seniors" },
};

function facilityIcon(kind) {
  const k = FACILITY_KINDS[kind];
  return L.divIcon({
    className: "fac-marker",
    html: `<span class="fac-pin" style="--c:${k.color}"><i>${k.emoji}</i></span>`,
    iconSize: [26, 26],
    iconAnchor: [13, 13],
    popupAnchor: [0, -12],
  });
}

function facilityLayer(fc, kind) {
  const k = FACILITY_KINDS[kind];
  return L.geoJSON(fc, {
    pointToLayer: (f, latlng) => L.marker(latlng, {
      icon: facilityIcon(kind), riseOnHover: true,
    }),
    onEachFeature: (f, l) => {
      const p = f.properties;
      l.bindPopup(
        `<div class="popup-title">${k.emoji} ${p.nom || k.label}</div>
         <div style="color:${k.color};font-weight:600">${p.categorie || k.label}</div>
         ${p.adresse ? `<div>${p.adresse}</div>` : ""}
         ${p.url ? `<div><a href="${p.url}" target="_blank" rel="noopener">Fiche Paris.fr ↗</a></div>` : ""}`);
      l.bindTooltip(p.nom || k.label, { direction: "top", offset: [0, -12] });
    },
  });
}

/* ----------------------------- Chargement ------------------------------- */
async function loadGeoJSON(path) {
  const r = await fetch(path);
  if (!r.ok) throw new Error(`${path}: ${r.status}`);
  return r.json();
}

async function init() {
  buildLegendGradient();
  try {
    const [bound, troncons, verts, ilots, arbres,
           maternelles, elementaires, petiteEnfance, seniors, meta] =
      await Promise.all([
        loadGeoJSON("data/arrondissement_8e.geojson"),
        loadGeoJSON("data/troncon_8e.geojson"),
        loadGeoJSON("data/espaces_verts_8e.geojson"),
        loadGeoJSON("data/ilots_fraicheur_8e.geojson"),
        loadGeoJSON("data/arbres_8e.geojson"),
        loadGeoJSON("data/ecoles_maternelles_8e.geojson"),
        loadGeoJSON("data/ecoles_elementaires_8e.geojson"),
        loadGeoJSON("data/petite_enfance_8e.geojson"),
        loadGeoJSON("data/seniors_8e.geojson"),
        loadGeoJSON("data/meta.json"),
      ]);

    state.troncons = troncons;

    // Limite de l'arrondissement
    const boundary = L.geoJSON(bound, {
      style: { color: "#5a6b7b", weight: 2, dashArray: "6 5", fill: false },
      interactive: false,
    }).addTo(map);
    map.fitBounds(boundary.getBounds(), { padding: [20, 20] });

    // Espaces verts (parcs / jardins)
    state.layers.green = L.geoJSON(verts, {
      style: { color: "#2e9e5b", weight: 1, fillColor: "#86d6a3", fillOpacity: 0.45 },
      onEachFeature: (f, l) => l.bindPopup(
        `<div class="popup-title">${f.properties.nom_ev || "Espace vert"}</div>
         <div>${f.properties.type_ev || ""}</div>`),
    }).addTo(map);

    // Îlots de fraîcheur
    state.layers.ilot = L.geoJSON(ilots, {
      style: { color: "#1f8fb0", weight: 1, fillColor: "#79d0e6", fillOpacity: 0.35 },
      onEachFeature: (f, l) => l.bindPopup(
        `<div class="popup-title">${f.properties.nom || "Îlot de fraîcheur"}</div>
         <div>${f.properties.type || ""}</div>`),
    }).addTo(map);

    // Rues colorées par chaleur ressentie (au-dessus des zones)
    state.layers.heat = L.geoJSON(troncons, {
      style: streetStyle,
      onEachFeature: (f, l) => l.bindPopup(() => streetPopup(f)),
    }).addTo(map);

    // Arbres remarquables
    state.layers.tree = L.geoJSON(arbres, {
      pointToLayer: (f, latlng) => L.circleMarker(latlng, {
        radius: 5, color: "#1b7a3d", fillColor: "#34c759", fillOpacity: 0.9, weight: 1.5,
      }),
      onEachFeature: (f, l) => l.bindPopup(
        `<div class="popup-title">🌳 ${f.properties.com_nom_usuel || f.properties.arbres_libellefrancais || "Arbre remarquable"}</div>
         <div><i>${f.properties.com_nom_latin || ""}</i></div>
         ${f.properties.arbres_hauteurenm ? `<div>Hauteur : ${f.properties.arbres_hauteurenm} m</div>` : ""}`),
    }).addTo(map);

    // Équipements sensibles à la chaleur (écoles, crèches, seniors)
    state.layers.maternelle = facilityLayer(maternelles, "maternelle").addTo(map);
    state.layers.elementaire = facilityLayer(elementaires, "elementaire").addTo(map);
    state.layers.petiteEnfance = facilityLayer(petiteEnfance, "petiteEnfance").addTo(map);
    state.layers.senior = facilityLayer(seniors, "senior").addTo(map);

    renderStats(meta);
    updateSunInfo();
  } catch (err) {
    document.getElementById("stats").innerHTML =
      `<b>Erreur de chargement.</b><br />${err.message}<br /><br />` +
      `Servez le dossier via un serveur local :<br /><code>python3 -m http.server</code> ` +
      `puis ouvrez <code>http://localhost:8000</code>.`;
    console.error(err);
  }
}

/* ----------------------------- Mises à jour ----------------------------- */
function refreshHeat() {
  if (state.layers.heat) {
    state.layers.heat.setStyle(streetStyle);
  }
  updateSunInfo();
}

function updateSunInfo() {
  document.getElementById("sunElev").textContent = `${sunElevation(state.hour).toFixed(0)}°`;
  document.getElementById("sunAz").textContent = `${sunAzimuth(state.hour).toFixed(0)}°`;
}

function renderStats(meta) {
  const c = meta.counts;
  document.getElementById("stats").innerHTML =
    `<b>${c.troncons}</b> tronçons de rue · <b>${c.troncons_frais}</b> à proximité d'un espace frais<br />` +
    `<b>${c.espaces_verts}</b> espaces verts · <b>${c.ilots_fraicheur}</b> îlots de fraîcheur · <b>${c.arbres}</b> arbres remarquables<br />` +
    `🧸 <b>${c.ecoles_maternelles}</b> maternelles · 🏫 <b>${c.ecoles_elementaires}</b> élémentaires · 👶 <b>${c.petite_enfance}</b> crèches/haltes · 👵 <b>${c.seniors}</b> seniors<br />` +
    `Hauteur moyenne du bâti : <b>${meta.h_bati.mean} m</b> (max ${meta.h_bati.max} m, ${c.batiments_indexes.toLocaleString("fr")} bâtiments analysés)`;
}

/* ------------------------------ Interface ------------------------------- */
const hourInput = document.getElementById("hour");
hourInput.addEventListener("input", (e) => {
  state.hour = +e.target.value;
  document.getElementById("hourValue").textContent = state.hour;
  refreshHeat();
});

document.querySelectorAll('input[name="scenario"]').forEach((r) =>
  r.addEventListener("change", (e) => {
    if (e.target.checked) { state.scenario = e.target.value; refreshHeat(); }
  }));

const toggles = {
  layHeat: "heat", layGreen: "green", layIlot: "ilot", layTree: "tree",
  layMaternelle: "maternelle", layElementaire: "elementaire",
  layPetiteEnfance: "petiteEnfance", laySenior: "senior",
};
Object.entries(toggles).forEach(([id, key]) => {
  document.getElementById(id).addEventListener("change", (e) => {
    const layer = state.layers[key];
    if (!layer) return;
    if (e.target.checked) layer.addTo(map);
    else map.removeLayer(layer);
  });
});

init();
