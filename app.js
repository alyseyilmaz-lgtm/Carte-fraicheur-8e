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
// rh = humidité relative représentative du scénario (%). Le ressenti (humidex)
// dépend de la température de l'air ET de l'humidité. Références station
// Montsouris : été normal ≈ moyenne des maximales estivales (25 °C) ;
// canicule marquée (35 °C) ; extrême = record du 25/07/2019 (42,6 °C).
const SCENARIOS = {
  ete:      { label: "Été normal", tBase: 25, rh: 55 },
  canicule: { label: "Canicule",   tBase: 35, rh: 40 },
  extreme:  { label: "Extrême",    tBase: 42, rh: 30 },
};

const ALGO = {
  bitume: 2.5,        // malus asphalte (°C), constant sur les rues
  fraicheurMax: 4.5,  // bonus maxi (°C) au contact d'un parc / point d'eau
  coolDistM: 30,      // portée du bonus parc (m)
  treeUnit: 0.45,     // bonus par arbre proche (°C)
  treeCapN: 5,        // nb d'arbres au-delà duquel le bonus arbres plafonne
  fraicheurCap: 5.5,  // bonus de fraîcheur total maxi (°C)
  shadeMin: 2,        // modificateur d'ombre minimal (rue à l'ombre)
  shadeSpan: 10,      // amplitude ombre -> plein soleil (shadeMin+shadeSpan = +12 midi)
  streetWidthM: 16,   // largeur de rue par défaut si inconnue (m)
  crossMin: 0.55,     // ombrage résiduel quand le soleil est dans l'axe de la rue
  humidexCap: 6,      // surcharge d'humidité maxi ajoutée au ressenti (°C)
  sunPeakHour: 14,    // midi solaire approx. (été, heure légale)
  sunMaxElevDeg: 62,  // élévation solaire maxi (été à Paris)
  dayWidth: 6.8,      // demi-amplitude de la course solaire (lissage jour)
};

// Pondération de vulnérabilité à la chaleur des publics sensibles (0..1).
const VULN_WEIGHT = {
  senior: 1.0,        // personnes âgées : surmortalité la plus forte en canicule
  petiteEnfance: 0.9, // nourrissons / très jeunes enfants
  maternelle: 0.75,
  elementaire: 0.6,
};

// Échelle de couleurs : du frais (bleu/vert) au très chaud (rouge/violet).
// Plage élargie (28→60 °C) pour couvrir les 3 scénarios — d'un après-midi d'été
// ombragé (~29 °C) à une rue en plein soleil lors du record (~62 °C) — tout en
// gardant des couleurs discriminantes dans chaque scénario.
const TEMP_MIN = 28, TEMP_MAX = 60;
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
  scenario: "ete",
  mode: "heat",       // "heat" = chaleur ressentie | "shade" = ombre/soleil
  troncons: null,
  layers: {},
  facilityMarkers: [], // { marker, kind, latlng } pour le score de vulnérabilité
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
function shadeModifier(hour, hBati, bearing, width) {
  const elevDeg = sunElevation(hour);
  const shadowLen = hBati > 0 ? hBati / Math.tan(elevDeg * DEG) : 0;
  const w = width && width > 0 ? width : ALGO.streetWidthM;

  // Angle aigu (0-90°) entre l'axe de la rue et la direction du soleil.
  let align = Math.abs(sunAzimuth(hour) - (bearing || 0)) % 180;
  if (align > 90) align = 180 - align;
  const cross = ALGO.crossMin + (1 - ALGO.crossMin) * Math.sin(align * DEG);

  // Part de soleil = 1 − (ombre en travers / largeur réelle de la rue).
  // Une avenue large reste au soleil ; une ruelle étroite s'ombrage vite.
  const exposure = Math.max(0, Math.min(1, 1 - (shadowLen * cross) / w));
  const strength = sunStrength(hour);
  const value = ALGO.shadeMin + ALGO.shadeSpan * exposure * strength;
  return { value, exposure, strength, elevDeg, align, sunlit: exposure * strength > 0.45 };
}

/**
 * Surcharge d'humidité (humidex). On calcule le point de rosée (Magnus) à partir
 * de la température de l'air du scénario et de son humidité relative, puis
 * l'humidex ; la surcharge = humidex − T_air, bornée (ALGO.humidexCap).
 * Calculée sur l'air du scénario (pas sur la chaleur radiative des rues) pour
 * ne pas compter deux fois le rayonnement.
 */
function humidexSurcharge(tAir, rh) {
  const a = 17.27, b = 237.7;
  const alpha = Math.log(Math.max(1, rh) / 100) + (a * tAir) / (b + tAir);
  const dew = (b * alpha) / (a - alpha);
  const e = 6.11 * Math.exp(5417.7530 * (1 / 273.16 - 1 / (273.15 + dew)));
  const humidex = tAir + 0.5555 * (e - 10);
  return Math.max(0, Math.min(ALGO.humidexCap, humidex - tAir));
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

/**
 * Bonus de fraîcheur = fraîcheur d'un parc/point d'eau proche (dégradée selon
 * la distance) + ombrage/évapotranspiration des arbres de rue (selon leur
 * nombre à proximité). Plafonné.
 */
function fraicheurBonus(props) {
  const pd = props.park_dist;
  const parkB = pd == null ? 0
    : ALGO.fraicheurMax * Math.max(0, Math.min(1, 1 - pd / ALGO.coolDistM));
  const treeB = ALGO.treeUnit * Math.min(props.tree_n || 0, ALGO.treeCapN);
  return Math.min(ALGO.fraicheurCap, parkB + treeB);
}

/** Température ressentie d'un tronçon + détail des composantes. */
function feltTemperature(props, hour, scenario) {
  const sc = SCENARIOS[scenario];
  const tBase = sc.tBase;
  let shade = shadeModifier(hour, props.h_bati || 0, props.bearing, props.width_m);
  // Scénario « ombrière » : une voile tendue bloque le soleil direct -> la rue
  // bascule en ombre (modificateur minimal), quelle que soit l'heure.
  const ombriere = !!(state.ombrieres && props._id != null && state.ombrieres.has(props._id));
  if (ombriere) shade = { ...shade, value: ALGO.shadeMin, exposure: 0, sunlit: false, ombriere: true };
  const bitume = ALGO.bitume;
  const fraicheur = fraicheurBonus(props);
  const humidity = humidexSurcharge(tBase, sc.rh);
  const temp = tBase + shade.value + bitume - fraicheur + humidity;
  return { temp, tBase, shade, bitume, fraicheur, humidity, rh: sc.rh, ombriere };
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

// Mode « ombre » : du bleu ardoise (rue à l'ombre) au jaune (plein soleil).
// L'intensité suit la part de soleil effective (exposition × puissance du soleil).
const SHADE_SHADOW = [44, 62, 88];   // ombragé (bleu ardoise foncé)
const SHADE_SUN = [247, 208, 70];    // plein soleil (jaune)
function shadeColorFor(sunFraction) {
  const f = Math.max(0, Math.min(1, sunFraction));
  const r = Math.round(lerp(SHADE_SHADOW[0], SHADE_SUN[0], f));
  const g = Math.round(lerp(SHADE_SHADOW[1], SHADE_SUN[1], f));
  const b = Math.round(lerp(SHADE_SHADOW[2], SHADE_SUN[2], f));
  return `rgb(${r},${g},${b})`;
}

// Repères numériques affichés sous la barre de couleur.
const LEGEND_TICKS = [30, 36, 42, 48, 54, 60];

function buildLegend() {
  const label = document.getElementById("legendLabel");
  const bar = document.getElementById("legendBar");
  const ticks = document.getElementById("legendTicks");
  const cats = document.getElementById("legendCats");

  if (state.mode === "shade") {
    label.textContent = "Légende — ombre / soleil";
    bar.style.background =
      `linear-gradient(90deg, rgb(${SHADE_SHADOW.join(",")}), rgb(${SHADE_SUN.join(",")}))`;
    ticks.innerHTML = "";
    cats.innerHTML = "<span>À l'ombre</span><span>Mi-ombre</span><span>Plein soleil</span>";
    return;
  }

  label.textContent = "Légende — chaleur ressentie (°C)";
  const stops = COLOR_STOPS.map(([p, c]) =>
    `rgb(${c[0]},${c[1]},${c[2]}) ${Math.round(p * 100)}%`).join(", ");
  bar.style.background = `linear-gradient(90deg, ${stops})`;
  ticks.innerHTML = LEGEND_TICKS.map((t) => {
    const pct = ((t - TEMP_MIN) / (TEMP_MAX - TEMP_MIN)) * 100;
    const txt = t === TEMP_MAX ? `${t}+` : `${t}`;
    return `<span class="tick" style="left:${pct}%"><i></i>${txt}</span>`;
  }).join("");
  cats.innerHTML =
    "<span>Frais</span><span>Confortable</span><span>Chaud</span>" +
    "<span>Très chaud</span><span>Extrême</span>";
}

/* =============================== Carte =================================== */
const map = L.map("map", { zoomControl: true, preferCanvas: true })
  .setView([48.8718, 2.3120], 14);

// Fond de carte épuré, gris clair, sans clé API (Esri World Light Gray Canvas).
L.tileLayer(
  "https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Light_Gray_Base/MapServer/tile/{z}/{y}/{x}",
  {
    attribution:
      'Fond &copy; <a href="https://www.esri.com/">Esri</a>, HERE, Garmin, ' +
      '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    maxZoom: 19,
    maxNativeZoom: 16,
  },
).addTo(map);

// Ombres portées des bâtiments : pane AU-DESSUS du fond mais SOUS les rues
// colorées (on voit donc les rues par-dessus les zones d'ombre).
map.createPane("shadows");
map.getPane("shadows").style.zIndex = 350;
map.getPane("shadows").style.pointerEvents = "none";

// Liseré des rues équipées d'ombrières : juste SOUS les rues colorées.
map.createPane("ombrieres");
map.getPane("ombrieres").style.zIndex = 390;
map.getPane("ombrieres").style.pointerEvents = "none";

// Noms de rues / lieux : calque d'étiquettes au-dessus des rues colorées mais
// sous les marqueurs. Esri affiche de plus en plus de noms à mesure qu'on zoome.
map.createPane("labels");
map.getPane("labels").style.zIndex = 450;
map.getPane("labels").style.pointerEvents = "none";
state.layers.labels = L.tileLayer(
  "https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Light_Gray_Reference/MapServer/tile/{z}/{y}/{x}",
  { pane: "labels", maxZoom: 19, maxNativeZoom: 16, opacity: 0.9 },
).addTo(map);

/* ----------------------------- Styles couches --------------------------- */
function streetStyle(feature) {
  const d = feltTemperature(feature.properties, state.hour, state.scenario);
  feature.properties._temp = d.temp;
  // Rue équipée d'une ombrière : trait pointillé par-dessus la couleur.
  const dash = d.ombriere ? { dashArray: "1 7" } : {};
  if (state.mode === "shade") {
    // Couleur = part de soleil effective ; au soleil = trait plus marqué.
    const sun = d.shade.exposure * d.shade.strength;
    return {
      color: shadeColorFor(sun),
      weight: 3 + 3 * sun,
      opacity: 0.95,
      lineCap: "round",
      ...dash,
    };
  }
  return { color: colorForTemp(d.temp), weight: 5, opacity: 0.9, lineCap: "round", ...dash };
}

function streetPopup(feature) {
  const p = feature.properties;
  const d = feltTemperature(p, state.hour, state.scenario);
  const expoPct = Math.round(d.shade.exposure * 100);
  const tag = d.ombriere
    ? '<span class="tag ombr">☂️ Ombrière posée</span>'
    : (d.shade.sunlit
        ? '<span class="tag sun">Ensoleillée</span>'
        : (d.shade.exposure < 0.25
            ? '<span class="tag shade">Ombragée</span>'
            : '<span class="tag part">Mi-ombre</span>'));
  const cool = d.fraicheur > 0 ? ' <span class="tag cool">Près d\'un espace frais</span>' : "";
  // Gain potentiel d'une ombrière = ressenti actuel - ressenti sous voile.
  const gain = ombriereGain(p);
  const btn = d.ombriere
    ? `<button class="ombr-btn on" onclick="toggleOmbriere(${p._id})">✕ Retirer l'ombrière</button>`
    : `<button class="ombr-btn" onclick="toggleOmbriere(${p._id})">☂️ Poser une ombrière ici${gain > 0.3 ? ` <small>(−${gain.toFixed(1)} °C)</small>` : ""}</button>`;
  return `
    <div class="popup-title">Tronçon de rue ${tag}${cool}</div>
    <div class="popup-temp" style="color:${colorForTemp(d.temp)}">${d.temp.toFixed(1)} °C ressentis</div>
    <div class="popup-row"><span class="k">Base météo</span><span>${d.tBase} °C</span></div>
    <div class="popup-row"><span class="k">Ombre / soleil</span><span>+${d.shade.value.toFixed(1)} °C <small>(${d.ombriere ? "sous voile" : expoPct + "% au soleil"})</small></span></div>
    <div class="popup-row"><span class="k">Bitume</span><span>+${d.bitume.toFixed(1)} °C</span></div>
    <div class="popup-row"><span class="k">Humidité (humidex)</span><span>+${d.humidity.toFixed(1)} °C <small>(${d.rh}% HR)</small></span></div>
    <div class="popup-row"><span class="k">Fraîcheur</span><span>${d.fraicheur ? "-" + d.fraicheur.toFixed(1) : "0.0"} °C</span></div>
    <hr style="border:none;border-top:1px solid #ddd;margin:6px 0" />
    <div class="popup-row"><span class="k">Orientation de la rue</span><span>${orientationLabel(p.bearing)}</span></div>
    <div class="popup-row"><span class="k">Largeur de la rue</span><span>${p.width_m != null ? p.width_m + " m" : "—"}</span></div>
    <div class="popup-row"><span class="k">Hauteur bâti voisin</span><span>${(p.h_bati || 0).toFixed(0)} m</span></div>
    <div class="popup-row"><span class="k">Parc / eau le + proche</span><span>${p.park_dist != null ? p.park_dist + " m" : "> 30 m"}</span></div>
    <div class="popup-row"><span class="k">Arbres à proximité</span><span>${p.tree_n || 0}</span></div>
    ${btn}
  `;
}

// Gain (°C) qu'apporte (ou qu'apporterait) une ombrière sur ce tronçon, à
// l'heure/scénario courants : écart entre l'ensoleillement réel et l'ombre.
function ombriereGain(props) {
  const sun = shadeModifier(state.hour, props.h_bati || 0, props.bearing, props.width_m);
  return Math.max(0, sun.value - ALGO.shadeMin);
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

function facilityIcon(kind, tier) {
  const k = FACILITY_KINDS[kind];
  const pri = tier ? ` pri-${tier}` : "";
  return L.divIcon({
    className: "fac-marker",
    html: `<span class="fac-pin${pri}" style="--c:${k.color}"><i>${k.emoji}</i></span>`,
    iconSize: [26, 26],
    iconAnchor: [13, 13],
    popupAnchor: [0, -12],
  });
}

function facilityLayer(fc, kind) {
  const k = FACILITY_KINDS[kind];
  return L.geoJSON(fc, {
    pointToLayer: (f, latlng) => {
      const m = L.marker(latlng, { icon: facilityIcon(kind), riseOnHover: true });
      // Mémorisé pour le score de vulnérabilité (chaleur locale × public).
      state.facilityMarkers.push({ marker: m, kind, latlng, props: f.properties });
      return m;
    },
    onEachFeature: (f, l) => {
      const p = f.properties;
      const key = facilityKey(p);
      state.facilityByKey[key] = { marker: l, kind, props: p };
      l.bindPopup(() => facilityPopup(p, kind, key));
      l.bindTooltip(p.nom || k.label, { direction: "top", offset: [0, -12] });
    },
  });
}

// Clé stable d'un équipement (nom + adresse).
function facilityKey(p) { return `${p.nom || ""}|${p.adresse || ""}`; }

function facilityPopup(p, kind, key) {
  const k = FACILITY_KINDS[kind];
  // Un établissement senior climatisé est lui-même un refuge : on peut le
  // sortir des priorités « canicule » (clic). Donnée non fournie par la source
  // -> choix laissé à l'utilisateur.
  let acBtn = "";
  if (kind === "senior") {
    const excluded = state.excludedFacilities && state.excludedFacilities.has(key);
    acBtn = excluded
      ? `<button class="ombr-btn on" onclick="toggleFacilityExcluded('${cssEsc(key)}')">↩︎ Réintégrer aux priorités</button>`
      : `<button class="ombr-btn" onclick="toggleFacilityExcluded('${cssEsc(key)}')">❄️ Marquer « climatisé » <small>(hors priorités)</small></button>`;
  }
  return `<div class="popup-title">${k.emoji} ${p.nom || k.label}</div>
    <div style="color:${k.color};font-weight:600">${p.categorie || k.label}</div>
    ${p.adresse ? `<div>${p.adresse}</div>` : ""}
    ${p.url ? `<div><a href="${p.url}" target="_blank" rel="noopener">Fiche Paris.fr ↗</a></div>` : ""}
    ${acBtn}`;
}

function cssEsc(s) { return String(s).replace(/\\/g, "\\\\").replace(/'/g, "\\'"); }

// Exclut / réintègre un établissement (ex. senior climatisé) des priorités.
function toggleFacilityExcluded(key) {
  if (!state.excludedFacilities) return;
  if (state.excludedFacilities.has(key)) state.excludedFacilities.delete(key);
  else state.excludedFacilities.add(key);
  computeVulnerability();
  const fm = state.facilityByKey[key];
  if (fm && fm.marker.isPopupOpen && fm.marker.isPopupOpen())
    fm.marker.setPopupContent(facilityPopup(fm.props, fm.kind, key));
}
window.toggleFacilityExcluded = toggleFacilityExcluded;

/* -------------------- Points d'intérêt « fraîcheur » -------------------- */
// Marqueur rond (fontaines, refuges) distinct des équipements en goutte.
function poiLayer(fc, opt) {
  return L.geoJSON(fc, {
    pointToLayer: (f, latlng) => L.marker(latlng, {
      riseOnHover: true,
      icon: L.divIcon({
        className: "poi-marker",
        html: `<span class="poi-pin" style="--c:${opt.color}"><i>${opt.emoji}</i></span>`,
        iconSize: [22, 22], iconAnchor: [11, 11], popupAnchor: [0, -11],
      }),
    }),
    onEachFeature: (f, l) => {
      const p = f.properties;
      const lines = (opt.lines(p) || []).filter(Boolean)
        .map((t) => `<div>${t}</div>`).join("");
      l.bindPopup(`<div class="popup-title">${opt.emoji} ${opt.title(p)}</div>${lines}`);
    },
  });
}

/* ---------------------- Ombres portées (niveau 2) ---------------------- */
// Enveloppe convexe (monotone chain) d'une liste de [lon, lat].
function convexHullLL(points) {
  const pts = points.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (pts.length < 3) return pts;
  const cross = (o, a, b) =>
    (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower = [];
  for (const p of pts) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper = [];
  for (let i = pts.length - 1; i >= 0; i--) {
    const p = pts[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
    upper.push(p);
  }
  lower.pop(); upper.pop();
  return lower.concat(upper);
}

// Calque canvas des ombres portées : pour chaque emprise de bâtiment, l'ombre
// au sol = enveloppe convexe de l'emprise ∪ emprise décalée dans la direction
// opposée au soleil, d'une longueur `hauteur / tan(élévation)`. Toutes les
// ombres sont peintes en UN seul tracé -> alpha uniforme (pas de surcouche).
const EARTH_CIRC = 40075016.686;
const ShadowLayer = L.Layer.extend({
  initialize(buildings) {
    this._b = buildings;      // [{ hull:[[lon,lat]...], h }]
    this._basePx = null;      // emprises projetées en pixels (recalées au zoom)
    this._shadows = [];       // polygones d'ombre en points « layer » (pixels)
    this._hour = 14;
  },
  onAdd(map) {
    this._map = map;
    const c = this._canvas = L.DomUtil.create("canvas", "shadow-canvas", map.getPane("shadows"));
    c.style.position = "absolute";
    this._ctx = c.getContext("2d");
    map.on("moveend", this._redraw, this);
    map.on("zoomend viewreset resize", this._rebuild, this);
    map.on("movestart zoomstart", this._hide, this);
    this._rebuild();
    return this;
  },
  onRemove(map) {
    map.off("moveend", this._redraw, this);
    map.off("zoomend viewreset resize", this._rebuild, this);
    map.off("movestart zoomstart", this._hide, this);
    if (this._raf) { cancelAnimationFrame(this._raf); this._raf = null; }
    L.DomUtil.remove(this._canvas);
  },
  setHour(h) {
    this._hour = h;
    if (!this._map || !this._map.hasLayer(this)) return;
    // Coalescence via rAF : un glissement rapide du curseur ne recalcule qu'une
    // fois par frame (au lieu d'empiler un calcul lourd par pas d'heure).
    this._pending = true;
    if (this._raf) return;
    this._raf = requestAnimationFrame(() => {
      this._raf = null;
      if (this._pending) { this._pending = false; this._recompute(); this._redraw(); }
    });
  },
  _hide() {
    if (this._ctx) this._ctx.clearRect(0, 0, this._canvas.width, this._canvas.height);
  },
  // Projette les emprises en pixels « layer » une fois par niveau de zoom
  // (seule étape trigonométrique coûteuse), puis recompose les ombres.
  _rebuild() {
    const map = this._map;
    this._basePx = this._b.map((b) => {
      const pts = b.hull.map((v) => {
        const p = map.latLngToLayerPoint([v[1], v[0]]);
        return [p.x, p.y];
      });
      return { pts, h: b.h };
    });
    const lat = map.getCenter().lat;
    const mPerPx = EARTH_CIRC * Math.cos(lat * DEG) / (256 * Math.pow(2, map.getZoom()));
    this._scale = 1 / mPerPx;   // pixels par mètre
    this._recompute();
    this._redraw();
  },
  // Par heure : simple arithmétique (décalage + enveloppe), aucune projection.
  _recompute() {
    this._shadows = [];
    const E = sunElevation(this._hour);
    const strength = sunStrength(this._hour);
    this._strength = strength;
    if (E <= 2 || strength <= 0.02 || !this._basePx) return;  // soleil trop bas
    const tanE = Math.tan(E * DEG);
    const A = sunAzimuth(this._hour) * DEG;
    const dirE = -Math.sin(A), dirN = -Math.cos(A);           // direction de l'ombre
    const sc = this._scale;
    for (const b of this._basePx) {
      const L = Math.min(b.h / tanE, 140);                    // longueur bornée
      const ox = L * dirE * sc, oy = -L * dirN * sc;          // décalage pixels (N = -y)
      const pts = [];
      for (const p of b.pts) { pts.push(p); pts.push([p[0] + ox, p[1] + oy]); }
      const hull = convexHullLL(pts);
      if (hull.length >= 3) this._shadows.push(hull);
    }
  },
  _redraw() {
    if (!this._map) return;
    const map = this._map, size = map.getSize(), c = this._canvas, ctx = this._ctx;
    const o = map.containerPointToLayerPoint([0, 0]);
    L.DomUtil.setPosition(c, o);
    c.width = size.x; c.height = size.y;
    ctx.clearRect(0, 0, size.x, size.y);
    if (!this._shadows.length) return;
    ctx.beginPath();
    for (const poly of this._shadows) {
      ctx.moveTo(poly[0][0] - o.x, poly[0][1] - o.y);
      for (let i = 1; i < poly.length; i++) ctx.lineTo(poly[i][0] - o.x, poly[i][1] - o.y);
      ctx.closePath();
    }
    ctx.fillStyle = `rgba(22, 40, 58, ${0.20 + 0.18 * (this._strength || 0)})`;
    ctx.fill();
  },
});

/* ----------------------------- Chargement ------------------------------- */
async function loadGeoJSON(path) {
  const r = await fetch(path);
  if (!r.ok) throw new Error(`${path}: ${r.status}`);
  return r.json();
}

async function init() {
  buildLegend();
  try {
    const [bound, troncons, verts, ilots, arbres, canopee, fontaines, refuges,
           maternelles, elementaires, petiteEnfance, seniors, bati, meta] =
      await Promise.all([
        loadGeoJSON("data/arrondissement_8e.geojson"),
        loadGeoJSON("data/troncon_8e.geojson"),
        loadGeoJSON("data/espaces_verts_8e.geojson"),
        loadGeoJSON("data/ilots_fraicheur_8e.geojson"),
        loadGeoJSON("data/arbres_8e.geojson"),
        loadGeoJSON("data/canopee_8e.geojson"),
        loadGeoJSON("data/fontaines_8e.geojson"),
        loadGeoJSON("data/ilots_equipements_8e.geojson"),
        loadGeoJSON("data/ecoles_maternelles_8e.geojson"),
        loadGeoJSON("data/ecoles_elementaires_8e.geojson"),
        loadGeoJSON("data/petite_enfance_8e.geojson"),
        loadGeoJSON("data/seniors_8e.geojson"),
        loadGeoJSON("data/bati_8e.geojson"),
        loadGeoJSON("data/meta.json"),
      ]);

    state.troncons = troncons;
    // Identifiant stable par tronçon (pour les ombrières) + index des couches.
    troncons.features.forEach((f, i) => { f.properties._id = i; });
    state.ombrieres = new Set();   // ids des tronçons équipés d'une ombrière
    state.ombriereMode = false;    // mode « pose » : clic rue = pose directe
    state.streetLayers = {};       // _id -> couche Leaflet (pour MAJ du popup)
    state.excludedFacilities = new Set(); // établissements climatisés exclus
    state.facilityByKey = {};      // clé -> marqueur d'équipement (pour MAJ popup)
    // Point représentatif (milieu) de chaque tronçon, pour retrouver vite la
    // rue la plus proche d'un équipement (score de vulnérabilité).
    state.tronconPts = troncons.features.map((f) => {
      const c = midCoord(f.geometry);
      return c ? { lat: c[1], lng: c[0], props: f.properties } : null;
    }).filter(Boolean);

    // Limite de l'arrondissement
    const boundary = L.geoJSON(bound, {
      style: { color: "#5a6b7b", weight: 2, dashArray: "6 5", fill: false },
      interactive: false,
    }).addTo(map);
    map.fitBounds(boundary.getBounds(), { padding: [20, 20] });

    // Les entités limitrophes (hors 8e) sont dessinées en plus pâle.
    const borderMark = (p) => p.in_8e === false
      ? ' <span class="tag border">limitrophe</span>' : "";

    // Espaces verts (parcs / jardins) — y compris ceux qui bordent le 8e
    state.layers.green = L.geoJSON(verts, {
      style: (f) => ({
        color: "#2e9e5b", weight: 1, fillColor: "#86d6a3",
        fillOpacity: f.properties.in_8e === false ? 0.22 : 0.45,
        dashArray: f.properties.in_8e === false ? "3 3" : null,
      }),
      onEachFeature: (f, l) => l.bindPopup(
        `<div class="popup-title">${f.properties.nom_ev || "Espace vert"}${borderMark(f.properties)}</div>
         <div>${f.properties.type_ev || ""}</div>`),
    }).addTo(map);

    // Îlots de fraîcheur
    state.layers.ilot = L.geoJSON(ilots, {
      style: (f) => ({
        color: "#1f8fb0", weight: 1, fillColor: "#79d0e6",
        fillOpacity: f.properties.in_8e === false ? 0.18 : 0.35,
        dashArray: f.properties.in_8e === false ? "3 3" : null,
      }),
      onEachFeature: (f, l) => l.bindPopup(
        `<div class="popup-title">${f.properties.nom || "Îlot de fraîcheur"}${borderMark(f.properties)}</div>
         <div>${f.properties.type || ""}</div>`),
    }).addTo(map);

    // Canopée : arbres de rue (petits points, sous les rues). Masqué par défaut.
    state.layers.canopee = L.geoJSON(canopee, {
      pointToLayer: (f, latlng) => L.circleMarker(latlng, {
        radius: 2.2, color: "#2f9e4f", fillColor: "#43c463", fillOpacity: 0.85, weight: 0,
      }),
      onEachFeature: (f, l) => l.bindPopup(
        `<div class="popup-title">🌿 ${f.properties.espece || "Arbre"}</div>
         ${f.properties.hauteur ? `<div>Hauteur : ${f.properties.hauteur} m</div>` : ""}`),
    });

    // Ombres portées des bâtiments (niveau 2) — masqué par défaut (coûteux).
    const buildings = bati.features.map((f) => {
      const ring = f.geometry.coordinates[0];
      const hull = ring.length > 1 && ring[0][0] === ring[ring.length - 1][0] &&
                   ring[0][1] === ring[ring.length - 1][1] ? ring.slice(0, -1) : ring;
      return { hull, h: f.properties.h };
    });
    state.layers.shadow = new ShadowLayer(buildings);

    // Liseré cyan sous les rues équipées d'ombrières (réseau « parcours frais »).
    state.layers.ombriereCasing = L.layerGroup([], { pane: "ombrieres" }).addTo(map);

    // Rues colorées par chaleur ressentie (au-dessus des zones)
    state.layers.heat = L.geoJSON(troncons, {
      style: streetStyle,
      onEachFeature: (f, l) => {
        state.streetLayers[f.properties._id] = l;
        l.bindPopup(() => streetPopup(f));
        // En mode « pose », un clic sur la rue pose/retire directement l'ombrière.
        l.on("click", () => { if (state.ombriereMode) toggleOmbriere(f.properties._id); });
      },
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

    // Fontaines à boire (points de rafraîchissement)
    state.layers.fontaine = poiLayer(fontaines, {
      emoji: "💧", color: "#2b83ba",
      title: (p) => "Fontaine à boire" + (p.modele ? ` — ${p.modele}` : ""),
      lines: (p) => [p.voie, p.dispo ? `Disponibilité : ${p.dispo}` : ""],
    }).addTo(map);

    // Îlots de fraîcheur — équipements (refuges : piscines, lieux frais)
    state.layers.refuge = poiLayer(refuges, {
      emoji: "❄️", color: "#5a9fd4",
      title: (p) => p.nom || "Îlot de fraîcheur",
      lines: (p) => [p.type, p.adresse,
        p.canicule && p.canicule !== "Non" ? `Ouverture canicule : ${p.canicule}` : ""],
    }).addTo(map);

    renderStats(meta);
    updateSunInfo();
    computeVulnerability();
  } catch (err) {
    document.getElementById("stats").innerHTML =
      `<b>Erreur de chargement.</b><br />${err.message}<br /><br />` +
      `Servez le dossier via un serveur local :<br /><code>python3 -m http.server</code> ` +
      `puis ouvrez <code>http://localhost:8000</code>.`;
    console.error(err);
  }
}

/* -------------------- Score de vulnérabilité à la chaleur --------------- */
// Milieu géométrique d'une (Multi)LineString -> [lon, lat].
function midCoord(geom) {
  if (!geom) return null;
  let line = null;
  if (geom.type === "LineString") line = geom.coordinates;
  else if (geom.type === "MultiLineString") line = geom.coordinates[0];
  if (!line || !line.length) return null;
  return line[Math.floor(line.length / 2)];
}

// Rue la plus proche d'un point (recherche linéaire sur les milieux de tronçon).
function nearestStreetProps(lat, lng) {
  let best = null, bd = Infinity;
  const kx = Math.cos(lat * DEG);
  for (const t of state.tronconPts) {
    const dx = (t.lng - lng) * kx, dy = t.lat - lat;
    const d = dx * dx + dy * dy;
    if (d < bd) { bd = d; best = t; }
  }
  return best ? best.props : null;
}

// Normalise une température ressentie en indice 0..1, calée sur l'échelle de
// couleurs (TEMP_MIN..TEMP_MAX). Plage large -> le score reste discriminant
// selon l'emplacement même en canicule, sans saturer tout en haut.
function heatNorm(temp) {
  return Math.max(0, Math.min(1, (temp - TEMP_MIN) / (TEMP_MAX - TEMP_MIN)));
}

/**
 * Pour chaque équipement sensible : chaleur ressentie de la rue la plus proche
 * (heure + scénario courants) × poids de vulnérabilité du public = score 0..100.
 * Met à jour l'anneau de priorité des marqueurs et la liste « Priorités canicule ».
 */
function computeVulnerability() {
  if (!state.tronconPts || !state.facilityMarkers.length) return;
  const scored = [];
  for (const fm of state.facilityMarkers) {
    // Établissement marqué « climatisé » (refuge) -> hors priorités.
    const excluded = state.excludedFacilities &&
      state.excludedFacilities.has(facilityKey(fm.props));
    const props = nearestStreetProps(fm.latlng.lat, fm.latlng.lng);
    const temp = props ? feltTemperature(props, state.hour, state.scenario).temp : 0;
    const score = Math.round(heatNorm(temp) * (VULN_WEIGHT[fm.kind] || 0.5) * 100);
    fm.score = score; fm.temp = temp; fm.excluded = excluded;
    const tier = excluded ? null : (score >= 60 ? "high" : score >= 40 ? "med" : "low");
    fm.marker.setIcon(facilityIcon(fm.kind, tier));
    if (!excluded) scored.push(fm);
  }
  scored.sort((a, b) => b.score - a.score);

  const list = document.getElementById("vulnList");
  list.innerHTML = scored.slice(0, 8).map((fm) => {
    const k = FACILITY_KINDS[fm.kind];
    const tier = fm.score >= 60 ? "high" : fm.score >= 40 ? "med" : "low";
    const name = (fm.props && fm.props.nom) || k.label;
    return `<li class="vuln-item pri-${tier}">
      <span class="v-rank" style="--c:${k.color}">${k.emoji}</span>
      <span class="v-name" title="${name}">${name}</span>
      <span class="v-score">${fm.score}</span>
      <span class="v-temp">${fm.temp.toFixed(0)}°</span>
    </li>`;
  }).join("");
}

/* ----------------------------- Mises à jour ----------------------------- */
function refreshHeat() {
  if (state.layers.heat) {
    state.layers.heat.setStyle(streetStyle);
  }
  if (state.layers.shadow) state.layers.shadow.setHour(state.hour);
  updateSunInfo();
  computeVulnerability();
  updateOmbriereReadout();
}

/* ----------------------- Ombrières (test « et si ? ») ------------------- */
// Pose / retire une voile d'ombrage sur un tronçon et recalcule tout.
function toggleOmbriere(id) {
  if (!state.ombrieres) return;
  if (state.ombrieres.has(id)) state.ombrieres.delete(id);
  else state.ombrieres.add(id);
  rebuildOmbriereCasing();
  refreshHeat();
  // Rafraîchit le popup ouvert du tronçon concerné (mode info uniquement).
  const l = state.streetLayers[id];
  if (l && l.isPopupOpen && l.isPopupOpen()) l.setPopupContent(streetPopup(l.feature));
}
window.toggleOmbriere = toggleOmbriere;

// Mode « pose » : on entre dans le mode, puis chaque clic sur une rue pose ou
// retire une ombrière (pas de popup). Plus simple, surtout sur mobile.
function setOmbriereMode(on) {
  state.ombriereMode = !!on;
  // En mode pose, on retire les popups des rues (le clic doit poser, pas ouvrir).
  Object.values(state.streetLayers).forEach((l) => {
    if (state.ombriereMode) l.unbindPopup();
    else l.bindPopup(() => streetPopup(l.feature));
  });
  map.closePopup();
  const mapEl = document.getElementById("map");
  if (mapEl) mapEl.classList.toggle("placing", state.ombriereMode);
  const b = document.getElementById("ombrModeBtn");
  if (b) {
    b.textContent = state.ombriereMode
      ? "✓ Mode pose actif — cliquez les rues (terminer)"
      : "✏️ Activer le mode pose";
    b.classList.toggle("on", state.ombriereMode);
  }
}
window.setOmbriereMode = setOmbriereMode;

// Redessine le liseré cyan sous les rues équipées.
function rebuildOmbriereCasing() {
  const g = state.layers.ombriereCasing;
  if (!g) return;
  g.clearLayers();
  if (!state.ombrieres.size) return;
  for (const f of state.troncons.features) {
    if (!state.ombrieres.has(f.properties._id)) continue;
    g.addLayer(L.geoJSON(f, {
      pane: "ombrieres",
      interactive: false,
      style: { color: "#36d6e6", weight: 11, opacity: 0.55, lineCap: "round" },
    }));
  }
}

// Panneau de synthèse : nb d'ombrières + baisse moyenne du ressenti.
function updateOmbriereReadout() {
  const box = document.getElementById("ombrInfo");
  if (!box) return;
  const ids = state.ombrieres ? [...state.ombrieres] : [];
  if (!ids.length) {
    box.innerHTML = '<span class="ombr-empty">Activez le mode pose, puis cliquez les rues à ombrager.</span>';
    return;
  }
  let sum = 0;
  for (const id of ids) {
    const pt = state.tronconPts.find((t) => t.props._id === id);
    if (pt) sum += ombriereGain(pt.props);
  }
  const avg = sum / ids.length;
  box.innerHTML =
    `<b>${ids.length}</b> ombrière${ids.length > 1 ? "s" : ""} posée${ids.length > 1 ? "s" : ""} · ` +
    `baisse moyenne du ressenti <b>−${avg.toFixed(1)} °C</b> ` +
    `<small>(à ${state.hour} h, scénario courant)</small> ` +
    `<button class="ombr-reset" onclick="resetOmbrieres()">Tout retirer</button>`;
}

function resetOmbrieres() {
  if (!state.ombrieres) return;
  state.ombrieres.clear();
  rebuildOmbriereCasing();
  refreshHeat();
  map.closePopup();
}
window.resetOmbrieres = resetOmbrieres;

function updateSunInfo() {
  document.getElementById("sunElev").textContent = `${sunElevation(state.hour).toFixed(0)}°`;
  document.getElementById("sunAz").textContent = `${sunAzimuth(state.hour).toFixed(0)}°`;
}

function renderStats(meta) {
  const c = meta.counts;
  document.getElementById("stats").innerHTML =
    `<b>${c.troncons}</b> tronçons de rue · <b>${c.troncons_frais}</b> à proximité d'un espace frais<br />` +
    `<b>${c.espaces_verts}</b> espaces verts · <b>${c.ilots_fraicheur}</b> îlots · 🌿 <b>${c.canopee}</b> arbres · 💧 <b>${c.fontaines}</b> fontaines · ❄️ <b>${c.ilots_equipements}</b> refuges<br />` +
    `🧸 <b>${c.ecoles_maternelles}</b> maternelles · 🏫 <b>${c.ecoles_elementaires}</b> élémentaires · 👶 <b>${c.petite_enfance}</b> crèches/haltes · 👵 <b>${c.seniors}</b> seniors<br />` +
    `Bâti : hauteur moy. <b>${meta.h_bati.mean} m</b> (max ${meta.h_bati.max} m) · ` +
    `largeur de rue moy. <b>${meta.width_m ? meta.width_m.mean : "—"} m</b> · ` +
    `${c.batiments_indexes.toLocaleString("fr")} bâtiments analysés`;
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

document.querySelectorAll('input[name="mode"]').forEach((r) =>
  r.addEventListener("change", (e) => {
    if (e.target.checked) { state.mode = e.target.value; buildLegend(); refreshHeat(); }
  }));

const toggles = {
  layLabels: "labels", layShadow: "shadow",
  layHeat: "heat", layGreen: "green", layIlot: "ilot", layTree: "tree",
  layCanopee: "canopee", layFontaine: "fontaine", layRefuge: "refuge",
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
