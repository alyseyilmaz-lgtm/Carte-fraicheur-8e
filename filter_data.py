#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
filter_data.py
==============
Prépare les données légères pour la "Carte de fraîcheur du 8e arrondissement".

Le fichier national du bâti ("bati_paris.geojson", > 30 Mo) n'est JAMAIS stocké
localement : on récupère uniquement les bâtiments du 8e directement filtrés côté
serveur via l'API Paris Open Data. Les 4 fichiers GeoJSON fournis localement sont
découpés sur le polygone officiel du 8e arrondissement, puis allégés.

Ce script n'a AUCUNE dépendance externe (Python 3 standard uniquement) :
- point-in-polygon (ray casting)
- distances en mètres (projection équirectangulaire à la latitude de Paris)
- index spatial sur grille pour la recherche de voisinage

Sorties (dans ./data/) :
  - arrondissement_8e.geojson     : limite du 8e (affichage + clip)
  - troncon_8e.geojson            : rues du 8e + h_bati (hauteur bâti voisine) + cool/cool_dist
  - espaces_verts_8e.geojson      : parcs et jardins du 8e
  - ilots_fraicheur_8e.geojson    : îlots de fraîcheur du 8e
  - arbres_8e.geojson             : arbres remarquables du 8e
  - meta.json                     : compteurs et paramètres
"""

import gzip
import json
import math
import os
import sys
import urllib.request

# --------------------------------------------------------------------------- #
# Configuration des chemins
# --------------------------------------------------------------------------- #
HERE = os.path.dirname(os.path.abspath(__file__))
DATA_DIR = os.path.join(HERE, "data")

# Dossier contenant les 4 GeoJSON bruts fournis. Adaptez si besoin.
RAW_DIR = os.environ.get(
    "RAW_DIR",
    "/root/.claude/uploads/4c1efdc6-de98-50eb-bb13-aec4e9d28f78",
)

SRC = {
    "troncon": os.path.join(RAW_DIR, "197f7f48-troncon_voie.geojson"),
    "arbres": os.path.join(RAW_DIR, "3cfcbbc2-arbresremarquablesparis.geojson"),
    "ilots": os.path.join(RAW_DIR, "971444da-ilotsdefraicheurespacesvertsfrais.geojson"),
    "espaces_verts": os.path.join(RAW_DIR, "a1fb43ec-espaces_verts.geojson"),
}

# Repli : si un fichier brut local est absent, on télécharge la source officielle.
SRC_URL = {
    "troncon": "troncon_voie",
    "arbres": "arbresremarquablesparis",
    "ilots": "ilots-de-fraicheur-espaces-verts-frais",
    "espaces_verts": "espaces_verts",
}
EXPORT = ("https://opendata.paris.fr/api/explore/v2.1/catalog/datasets/"
          "{ds}/exports/geojson")

# Endpoints Paris Open Data (filtrage côté serveur => téléchargements légers)
URL_ARR = ("https://opendata.paris.fr/api/explore/v2.1/catalog/datasets/"
           "arrondissements/exports/geojson")
URL_BATI = ("https://opendata.paris.fr/api/explore/v2.1/catalog/datasets/"
            "volumesbatisparis/exports/geojson?where=n_ar%3D8&select=nb_pl")
# Équipements municipaux (écoles, crèches, seniors…) du 8e, filtrés côté serveur
URL_LIEUX = ("https://opendata.paris.fr/api/explore/v2.1/catalog/datasets/"
             "lieux-municipaux/exports/geojson?where=address_postcode%3D%2275008%22")

# Classement des catégories "lieux-municipaux" en groupes de population sensible
# à la chaleur. Clé = groupe ; valeurs = catégories exactes du jeu de données.
FACILITY_GROUPS = {
    "ecole_maternelle": ["Ecoles maternelles"],
    "ecole_elementaire": ["Ecoles élémentaires"],
    "petite_enfance": [
        "Crèches municipales", "Crèches associatives",
        "Crèches municipales en gestion externalisée",
        "Crèches familiales municipales", "Crèches familiales associatives",
        "Crèches parentales associatives",
        "Haltes garderies municipales", "Haltes garderies associatives",
        "Haltes garderies municipales en gestion externalisée",
        "Jardins d'enfants municipaux", "Jardins d'enfants associatifs",
    ],
    "seniors": [
        "Clubs seniors", "Résidences autonomie", "Résidences appartements",
        "Restaurants Émeraude",
        "Établissements d'hébergement pour personnes âgées dépendantes (Ehpad)",
        "Maisons des aînés et des aidants -Dispositif d'appui à la coordination (M2A-DAC)",
    ],
}

ARRT = 8                 # arrondissement cible
COOL_DIST_M = 30.0       # rayon de fraîcheur parc/eau (m)
TREE_R_M = 20.0          # rayon de comptage des arbres autour d'une rue (m)
BUFFER_M = 120.0         # marge autour du 8e : capte les espaces frais limitrophes
FLOOR_HEIGHT_M = 3.0     # hauteur estimée par niveau (m)
LAT0 = 48.873            # latitude de référence pour la projection métrique

# Jeux de données "points" (format Opendatasoft : liste d'enregistrements avec
# geo_point_2d). Fichier brut local sinon téléchargement geojson officiel.
POINT_SRC = {
    "fontaines": os.path.join(RAW_DIR, "c8896436-fontaines-a-boire.json"),
    "refuges": os.path.join(RAW_DIR, "f1e7aa7e-ilots-de-fraicheur-equipements-activites.json"),
    "canopee": os.path.join(RAW_DIR, "7acd6963-arbres-plantes-hors-peuplement-forestier.json"),
}
POINT_URL = {
    "fontaines": "fontaines-a-boire",
    "refuges": "ilots-de-fraicheur-equipements-activites",
    "canopee": "arbres-plantes-hors-peuplement-forestier",
}


# --------------------------------------------------------------------------- #
# Géométrie (sans dépendance)
# --------------------------------------------------------------------------- #
M_PER_DEG_LAT = 111_320.0
M_PER_DEG_LON = 111_320.0 * math.cos(math.radians(LAT0))


def to_m(lon, lat):
    """Projection locale (m) approchée autour de Paris."""
    return (lon * M_PER_DEG_LON, lat * M_PER_DEG_LAT)


def iter_rings(geom):
    """Itère sur les anneaux extérieurs d'un (Multi)Polygon."""
    if not geom:
        return
    t = geom.get("type")
    c = geom.get("coordinates")
    if t == "Polygon":
        if c:
            yield c[0]
    elif t == "MultiPolygon":
        for poly in c:
            if poly:
                yield poly[0]


def iter_coords(geom):
    """Itère sur tous les couples (lon, lat) d'une géométrie quelconque."""
    if not geom:
        return
    t = geom.get("type")
    c = geom.get("coordinates")
    if t == "Point":
        yield c[0], c[1]
    elif t in ("LineString", "MultiPoint"):
        for x in c:
            yield x[0], x[1]
    elif t in ("MultiLineString", "Polygon"):
        for part in c:
            for x in part:
                yield x[0], x[1]
    elif t == "MultiPolygon":
        for poly in c:
            for ring in poly:
                for x in ring:
                    yield x[0], x[1]


def point_in_ring(lon, lat, ring):
    """Ray casting : le point est-il dans l'anneau (liste de [lon,lat]) ?"""
    inside = False
    n = len(ring)
    j = n - 1
    for i in range(n):
        xi, yi = ring[i][0], ring[i][1]
        xj, yj = ring[j][0], ring[j][1]
        if ((yi > lat) != (yj > lat)) and (
            lon < (xj - xi) * (lat - yi) / (yj - yi + 1e-15) + xi
        ):
            inside = not inside
        j = i
    return inside


def point_in_polygon(lon, lat, rings):
    """True si le point est dans l'un des anneaux extérieurs fournis."""
    for ring in rings:
        if point_in_ring(lon, lat, ring):
            return True
    return False


def centroid(geom):
    """Centroïde grossier (moyenne des sommets)."""
    xs = ys = 0.0
    n = 0
    for lon, lat in iter_coords(geom):
        xs += lon
        ys += lat
        n += 1
    if n == 0:
        return None
    return xs / n, ys / n


def line_bearing(pts):
    """Orientation moyenne (cap 0-180°, non orientée) d'une polyligne.

    On moyenne les directions des segments (pondérées par leur longueur) via la
    technique de l'angle doublé, car une rue et son inverse ont le même axe.
    0° = Nord-Sud, 90° = Est-Ouest.
    """
    sx = sy = 0.0
    for i in range(len(pts) - 1):
        ax, ay = to_m(pts[i][0], pts[i][1])
        bx, by = to_m(pts[i + 1][0], pts[i + 1][1])
        dx, dy = bx - ax, by - ay
        length = math.hypot(dx, dy)
        if length == 0:
            continue
        ang = math.atan2(dx, dy)          # 0 = Nord, 90° = Est
        sx += length * math.cos(2 * ang)
        sy += length * math.sin(2 * ang)
    if sx == 0 and sy == 0:
        return 0.0
    bearing = math.degrees(math.atan2(sy, sx)) / 2.0
    return bearing % 180.0


def convex_hull(points):
    """Enveloppe convexe (monotone chain) d'une liste de (lon, lat).
    Retourne les sommets en sens anti-horaire, sans dupliquer le dernier."""
    pts = sorted(set(points))
    if len(pts) <= 2:
        return pts
    def cross(o, a, b):
        return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])
    lower = []
    for p in pts:
        while len(lower) >= 2 and cross(lower[-2], lower[-1], p) <= 0:
            lower.pop()
        lower.append(p)
    upper = []
    for p in reversed(pts):
        while len(upper) >= 2 and cross(upper[-2], upper[-1], p) <= 0:
            upper.pop()
        upper.append(p)
    return lower[:-1] + upper[:-1]


def ring_area_m2(ring):
    """Aire (m²) d'un anneau (lon, lat) via Gauss, projection locale."""
    s = 0.0
    n = len(ring)
    for i in range(n):
        x1, y1 = to_m(ring[i][0], ring[i][1])
        x2, y2 = to_m(ring[(i + 1) % n][0], ring[(i + 1) % n][1])
        s += x1 * y2 - x2 * y1
    return abs(s) / 2.0


def dist_point_seg_m(px, py, ax, ay, bx, by):
    """Distance (m) d'un point P au segment AB, le tout en coordonnées projetées (m)."""
    dx, dy = bx - ax, by - ay
    if dx == 0 and dy == 0:
        return math.hypot(px - ax, py - ay)
    t = ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)
    t = max(0.0, min(1.0, t))
    cx, cy = ax + t * dx, ay + t * dy
    return math.hypot(px - cx, py - cy)


# --------------------------------------------------------------------------- #
# Index spatial sur grille (pour le voisinage bâti)
# --------------------------------------------------------------------------- #
class Grid:
    def __init__(self, cell_m):
        self.cell = cell_m
        self.cells = {}

    def _key(self, xm, ym):
        return (int(xm // self.cell), int(ym // self.cell))

    def add(self, xm, ym, payload):
        self.cells.setdefault(self._key(xm, ym), []).append((xm, ym, payload))

    def near(self, xm, ym, radius_m):
        r = int(math.ceil(radius_m / self.cell))
        cx, cy = self._key(xm, ym)
        for i in range(cx - r, cx + r + 1):
            for j in range(cy - r, cy + r + 1):
                for item in self.cells.get((i, j), ()):
                    yield item


# --------------------------------------------------------------------------- #
# Chargement
# --------------------------------------------------------------------------- #
def load_json(path):
    with open(path, "r", encoding="utf-8") as fh:
        return json.load(fh)


def get_source(key):
    """Charge une source : fichier brut local si présent, sinon API officielle."""
    path = SRC[key]
    if os.path.exists(path):
        print(f"  (fichier local : {os.path.basename(path)})")
        return load_json(path)
    url = EXPORT.format(ds=SRC_URL[key])
    print(f"  (fichier local absent -> téléchargement source {SRC_URL[key]})")
    return fetch_json(url, timeout=300)


def get_points(key):
    """Charge une source "points" -> liste de (lon, lat, props).

    Fichier brut local (format ODS : liste d'enregistrements avec geo_point_2d)
    si présent, sinon téléchargement geojson officiel (FeatureCollection).
    """
    path = POINT_SRC[key]
    out = []
    if os.path.exists(path):
        print(f"  (fichier local : {os.path.basename(path)})")
        for rec in load_json(path):
            gp = rec.get("geo_point_2d") or {}
            lon, lat = gp.get("lon"), gp.get("lat")
            if lon is not None and lat is not None:
                rec.pop("geo_shape", None)
                out.append((lon, lat, rec))
    else:
        url = EXPORT.format(ds=POINT_URL[key])
        print(f"  (fichier local absent -> téléchargement source {POINT_URL[key]})")
        fc = fetch_json(url, timeout=300)
        for f in fc.get("features", []):
            g = f.get("geometry") or {}
            if g.get("type") == "Point":
                lon, lat = g["coordinates"][0], g["coordinates"][1]
                out.append((lon, lat, f.get("properties", {})))
    return out


def fetch_json(url, timeout=180):
    print(f"  -> téléchargement {url[:70]}...")
    req = urllib.request.Request(url, headers={"Accept-Encoding": "gzip"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        raw = resp.read()
    if raw[:2] == b"\x1f\x8b" or resp.headers.get("Content-Encoding") == "gzip":
        raw = gzip.decompress(raw)
    return json.loads(raw.decode("utf-8"))


def write_fc(name, features):
    fc = {"type": "FeatureCollection", "features": features}
    path = os.path.join(DATA_DIR, name)
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(fc, fh, ensure_ascii=False, separators=(",", ":"))
    size_kb = os.path.getsize(path) / 1024
    print(f"  [ok] {name:32s} {len(features):6d} entités  ({size_kb:8.1f} Ko)")
    return len(features)


def slim(props, keep):
    return {k: props.get(k) for k in keep if k in props}


# --------------------------------------------------------------------------- #
# Programme principal
# --------------------------------------------------------------------------- #
def main():
    os.makedirs(DATA_DIR, exist_ok=True)
    print("== Filtrage des données pour le 8e arrondissement ==\n")

    # 1) Limite du 8e (polygone officiel) -----------------------------------
    print("1) Limite de l'arrondissement")
    arr = fetch_json(URL_ARR)
    feat8 = None
    for f in arr["features"]:
        if f["properties"].get("c_ar") == ARRT:
            feat8 = f
            break
    if feat8 is None:
        sys.exit("Polygone du 8e introuvable.")
    rings8 = list(iter_rings(feat8["geometry"]))
    boundary = {
        "type": "Feature",
        "properties": {"arrondissement": "75008", "nom": "Paris 8e"},
        "geometry": feat8["geometry"],
    }
    write_fc("arrondissement_8e.geojson", [boundary])

    def in_8e_point(lon, lat):
        return point_in_polygon(lon, lat, rings8)

    # Arêtes de la limite (en m) + index, pour tester la proximité de la bordure.
    bnd_edges = []
    for ring in rings8:
        pm = [to_m(p[0], p[1]) for p in ring]
        for i in range(len(pm) - 1):
            bnd_edges.append((pm[i][0], pm[i][1], pm[i + 1][0], pm[i + 1][1]))
    bnd_grid = Grid(BUFFER_M)
    for e in bnd_edges:
        bnd_grid.add((e[0] + e[2]) / 2, (e[1] + e[3]) / 2, e)

    def near_8e(lon, lat, buf=BUFFER_M):
        """Dans le 8e, ou à moins de `buf` mètres de sa limite (effet de bord)."""
        if in_8e_point(lon, lat):
            return True
        xm, ym = to_m(lon, lat)
        for _, _, e in bnd_grid.near(xm, ym, buf + BUFFER_M):
            if dist_point_seg_m(xm, ym, e[0], e[1], e[2], e[3]) <= buf:
                return True
        return False

    def feat_near_8e(geom, buf=BUFFER_M):
        """Garde un polygone/ligne si un de ses sommets est dans le 8e+marge."""
        for lon, lat in iter_coords(geom):
            if near_8e(lon, lat, buf):
                return True
        return False

    # 2) Bâti du 8e (API, déjà filtré n_ar=8) -> hauteurs + façades ----------
    print("\n2) Bâti du 8e (récupéré filtré, jamais stocké en entier)")
    bati = fetch_json(URL_BATI)
    grid = Grid(60.0)       # hauteurs (par centroïde) pour h_bati
    bedges = Grid(45.0)     # segments de façade (pour la largeur des rues)
    shadow_feats = []       # empreintes convexes + hauteur (ombres portées)
    SHADOW_MIN_AREA = 70.0  # m² : on ignore les petites emprises (cours, annexes)
    SHADOW_MIN_H = 9.0      # m : >= 3 niveaux (seuls comptent vraiment pour l'ombre)
    nb = nseg = 0
    for f in bati["features"]:
        g = f.get("geometry")
        c = centroid(g)
        if not c:
            continue
        nb_pl = f["properties"].get("nb_pl") or 0
        h = max(FLOOR_HEIGHT_M, float(nb_pl) * FLOOR_HEIGHT_M)
        xm, ym = to_m(c[0], c[1])
        grid.add(xm, ym, h)
        nb += 1
        # Segments de façade projetés (m), indexés par leur milieu.
        for ring in iter_rings(g):
            for i in range(len(ring) - 1):
                ax, ay = to_m(ring[i][0], ring[i][1])
                bx, by = to_m(ring[i + 1][0], ring[i + 1][1])
                bedges.add((ax + bx) / 2.0, (ay + by) / 2.0, (ax, ay, bx, by, h))
                nseg += 1
        # Empreinte convexe simplifiée pour les ombres portées (niveau 2).
        if h >= SHADOW_MIN_H:
            allpts = [(round(lon, 6), round(lat, 6))
                      for ring in iter_rings(g) for lon, lat in ring]
            hull = convex_hull(allpts)
            if len(hull) >= 3 and ring_area_m2(hull) >= SHADOW_MIN_AREA:
                shadow_feats.append({
                    "type": "Feature",
                    "geometry": {"type": "Polygon", "coordinates": [hull + [hull[0]]]},
                    "properties": {"h": round(h)},
                })
    print(f"  {nb} bâtiments indexés ({nseg} segments de façade) "
          f"(hauteur ~ nb_niveaux x {FLOOR_HEIGHT_M} m)")
    n_shadow = write_fc("bati_8e.geojson", shadow_feats)
    print(f"  {n_shadow} emprises retenues pour les ombres portées")

    # Largeur façade-à-façade d'une rue : on échantillonne des points le long de
    # l'axe, et de chaque côté (gauche/droite) on cherche la façade la plus proche
    # perpendiculairement. largeur = distance_gauche + distance_droite (médiane).
    def street_width_m(pts):
        samples = []
        acc = 0.0
        prev = None
        for lon, lat in pts:
            x, y = to_m(lon, lat)
            if prev is not None:
                acc += math.hypot(x - prev[0], y - prev[1])
            samples.append((x, y))
            prev = (x, y)
        if len(samples) < 2:
            return None
        widths = []
        for i in range(len(samples) - 1):
            ax, ay = samples[i]
            bx, by = samples[i + 1]
            mx, my = (ax + bx) / 2.0, (ay + by) / 2.0
            dx, dy = bx - ax, by - ay
            seglen = math.hypot(dx, dy)
            if seglen < 1e-6:
                continue
            # normale unitaire (perpendiculaire à l'axe de la rue)
            nx, ny = -dy / seglen, dx / seglen
            d_pos = d_neg = float("inf")
            for _cx, _cy, (ex, ey, fx, fy, _h) in bedges.near(mx, my, 45.0):
                d = dist_point_seg_m(mx, my, ex, ey, fx, fy)
                if d > 45.0:
                    continue
                # côté : signe de la projection du milieu de façade sur la normale
                side = ((ex + fx) / 2.0 - mx) * nx + ((ey + fy) / 2.0 - my) * ny
                if side >= 0:
                    d_pos = min(d_pos, d)
                else:
                    d_neg = min(d_neg, d)
            if d_pos == float("inf") and d_neg == float("inf"):
                continue
            # un seul côté bâti -> rue probablement en bordure (parc, place) :
            # on suppose l'autre côté au moins aussi dégagé.
            if d_pos == float("inf"):
                d_pos = d_neg
            if d_neg == float("inf"):
                d_neg = d_pos
            widths.append(d_pos + d_neg)
        if not widths:
            return None
        widths.sort()
        w = widths[len(widths) // 2]  # médiane
        return max(6.0, min(60.0, w))

    # 3) Espaces verts du 8e ------------------------------------------------
    print("\n3) Espaces verts")
    ev = get_source("espaces_verts")
    ev_feats = []
    for f in ev["features"]:
        props = f["properties"]
        cp = str(props.get("adresse_codepostal") or "")
        g = f.get("geometry")
        c = centroid(g)
        inside = cp == "75008" or (c and in_8e_point(c[0], c[1]))
        if inside or feat_near_8e(g):
            f["properties"] = slim(props, [
                "nom_ev", "type_ev", "categorie", "surface_totale_reelle",
            ])
            f["properties"]["in_8e"] = bool(inside)
            ev_feats.append(f)
    write_fc("espaces_verts_8e.geojson", ev_feats)

    # 4) Îlots de fraîcheur du 8e -------------------------------------------
    print("\n4) Îlots de fraîcheur")
    il = get_source("ilots")
    il_feats = []
    for f in il["features"]:
        props = f["properties"]
        ar = str(props.get("arrondissement") or "")
        g = f.get("geometry")
        c = centroid(g)
        inside = ar == "75008" or (c and in_8e_point(c[0], c[1]))
        if inside or feat_near_8e(g):
            f["properties"] = slim(props, [
                "nom", "type", "categorie", "statut_ouverture",
                "proportion_vegetation_haute",
            ])
            f["properties"]["in_8e"] = bool(inside)
            il_feats.append(f)
    write_fc("ilots_fraicheur_8e.geojson", il_feats)

    # 5) Arbres remarquables du 8e ------------------------------------------
    print("\n5) Arbres remarquables")
    ar = get_source("arbres")
    ar_feats = []
    for f in ar["features"]:
        props = f["properties"]
        a = str(props.get("com_arrondissement") or "")
        g = f.get("geometry")
        c = centroid(g)
        keep = a == "8" or (c and near_8e(c[0], c[1]))
        if keep:
            f["properties"] = slim(props, [
                "com_nom_usuel", "com_nom_latin", "arbres_hauteurenm",
                "arbres_libellefrancais", "com_adresse",
            ])
            ar_feats.append(f)
    write_fc("arbres_8e.geojson", ar_feats)

    # 5b) Canopée (arbres de rue) : source de fraîcheur + couche d'affichage --
    print("\n5b) Canopée (arbres)")
    tree_m = []           # positions des arbres (m) : canopée + remarquables
    canopee_feats = []
    for lon, lat, props in get_points("canopee"):
        if not near_8e(lon, lat):
            continue
        tree_m.append(to_m(lon, lat))
        canopee_feats.append({
            "type": "Feature",
            "geometry": {"type": "Point", "coordinates": [lon, lat]},
            "properties": {
                "espece": props.get("libellefrancais") or props.get("espece"),
                "hauteur": props.get("hauteurenm"),
            },
        })
    for f in ar_feats:    # les arbres remarquables comptent aussi
        for lon, lat in iter_coords(f["geometry"]):
            tree_m.append(to_m(lon, lat))
    write_fc("canopee_8e.geojson", canopee_feats)

    # 5c) Fontaines à boire (affichage : points de rafraîchissement) ---------
    print("\n5c) Fontaines à boire")
    font_feats = []
    for lon, lat, props in get_points("fontaines"):
        if not near_8e(lon, lat):
            continue
        font_feats.append({
            "type": "Feature",
            "geometry": {"type": "Point", "coordinates": [lon, lat]},
            "properties": {
                "voie": props.get("voie"), "modele": props.get("modele"),
                "dispo": props.get("dispo"), "type": props.get("type_objet"),
            },
        })
    write_fc("fontaines_8e.geojson", font_feats)

    # 5d) Îlots de fraîcheur - équipements (refuges : piscines, lieux frais) --
    print("\n5d) Îlots de fraîcheur - équipements")
    ref_feats = []
    for lon, lat, props in get_points("refuges"):
        if not near_8e(lon, lat):
            continue
        ref_feats.append({
            "type": "Feature",
            "geometry": {"type": "Point", "coordinates": [lon, lat]},
            "properties": {
                "nom": props.get("nom"), "type": props.get("type"),
                "adresse": props.get("adresse"),
                "canicule": props.get("canicule_ouverture"),
                "statut": props.get("statut_ouverture"),
                "payant": props.get("payant"),
            },
        })
    write_fc("ilots_equipements_8e.geojson", ref_feats)

    # --- Index de proximité : contours parcs/ilots (eau/verdure) + arbres ----
    park_edges = []

    def add_polygon_edges(geom):
        for ring in iter_rings(geom):
            pm = [to_m(p[0], p[1]) for p in ring]
            for i in range(len(pm) - 1):
                park_edges.append((pm[i][0], pm[i][1], pm[i + 1][0], pm[i + 1][1]))

    for f in ev_feats:
        add_polygon_edges(f["geometry"])
    for f in il_feats:
        add_polygon_edges(f["geometry"])

    park_grid = Grid(COOL_DIST_M)
    for idx, e in enumerate(park_edges):
        park_grid.add((e[0] + e[2]) / 2, (e[1] + e[3]) / 2, idx)
    tree_grid = Grid(TREE_R_M)
    for idx, p in enumerate(tree_m):
        tree_grid.add(p[0], p[1], idx)

    def park_distance_m(xm, ym):
        best = float("inf")
        for _, _, idx in park_grid.near(xm, ym, COOL_DIST_M * 2):
            e = park_edges[idx]
            d = dist_point_seg_m(xm, ym, e[0], e[1], e[2], e[3])
            if d < best:
                best = d
        return best

    # 6) Tronçons de voie du 8e + hauteur bâti + fraîcheur ------------------
    print("\n6) Tronçons de voie (rues) + calculs spatiaux")
    tv = get_source("troncon")
    tv_feats = []
    for f in tv["features"]:
        g = f.get("geometry")
        if not g or g.get("type") not in ("LineString", "MultiLineString"):
            continue
        pts = list(iter_coords(g))
        if not pts:
            continue
        # Garder la rue si un de ses sommets (ou son milieu) est dans le 8e
        mid = pts[len(pts) // 2]
        inside = in_8e_point(mid[0], mid[1]) or any(in_8e_point(p[0], p[1]) for p in pts)
        if not inside:
            continue

        # Hauteur bâti voisine = max des bâtiments à < ~35 m des sommets ;
        # park_dist = distance au parc/eau le + proche ; tree_ids = arbres < 20 m.
        h_max = 0.0
        park_d = float("inf")
        tree_ids = set()
        for lon, lat in pts:
            xm, ym = to_m(lon, lat)
            for bxm, bym, bh in grid.near(xm, ym, 35.0):
                if math.hypot(xm - bxm, ym - bym) <= 35.0 and bh > h_max:
                    h_max = bh
            d = park_distance_m(xm, ym)
            if d < park_d:
                park_d = d
            for tx, ty, tid in tree_grid.near(xm, ym, TREE_R_M):
                if math.hypot(xm - tx, ym - ty) <= TREE_R_M:
                    tree_ids.add(tid)

        width = street_width_m(pts)
        props = f["properties"]
        f["properties"] = {
            "nom": props.get("c_tvniv1") or props.get("n_sq_vo") or "",
            "h_bati": round(h_max, 1),
            "bearing": round(line_bearing(pts), 1),
            "width_m": round(width, 1) if width is not None else None,
            "park_dist": round(park_d, 1) if park_d != float("inf") else None,
            "tree_n": len(tree_ids),
        }
        tv_feats.append(f)
    n_tv = write_fc("troncon_8e.geojson", tv_feats)

    # 7) Équipements sensibles à la chaleur (écoles, crèches, seniors) ------
    print("\n7) Équipements municipaux du 8e (écoles, crèches, seniors)")
    cat_to_group = {}
    for grp, cats in FACILITY_GROUPS.items():
        for c in cats:
            cat_to_group[c] = grp
    lieux = fetch_json(URL_LIEUX)
    fac = {g: [] for g in FACILITY_GROUPS}
    for f in lieux["features"]:
        props = f.get("properties", {})
        grp = cat_to_group.get(props.get("categorie"))
        if not grp:
            continue
        # géométrie : certains enregistrements n'ont que latitude/longitude
        geom = f.get("geometry")
        if not geom or not geom.get("coordinates"):
            lon, lat = props.get("longitude"), props.get("latitude")
            if lon is None or lat is None:
                continue
            geom = {"type": "Point", "coordinates": [float(lon), float(lat)]}
        addr = " ".join(str(props.get(k) or "").strip()
                        for k in ("address_street", "address_postcode", "address_city")).strip()
        fac[grp].append({
            "type": "Feature",
            "geometry": geom,
            "properties": {
                "nom": props.get("name"),
                "categorie": props.get("categorie"),
                "adresse": addr,
                "url": props.get("url"),
                "group": grp,
            },
        })
    FAC_FILES = {
        "ecole_maternelle": "ecoles_maternelles_8e.geojson",
        "ecole_elementaire": "ecoles_elementaires_8e.geojson",
        "petite_enfance": "petite_enfance_8e.geojson",
        "seniors": "seniors_8e.geojson",
    }
    fac_counts = {}
    for grp, fname in FAC_FILES.items():
        fac_counts[grp] = write_fc(fname, fac[grp])

    # 8) meta ---------------------------------------------------------------
    n_cool = sum(1 for f in tv_feats
                 if (f["properties"]["park_dist"] is not None
                     and f["properties"]["park_dist"] <= COOL_DIST_M)
                 or f["properties"]["tree_n"] >= 3)
    heights = [f["properties"]["h_bati"] for f in tv_feats]
    widths = [f["properties"]["width_m"] for f in tv_feats
              if f["properties"]["width_m"] is not None]
    meta = {
        "arrondissement": "75008",
        "center": [48.8718, 2.3120],
        "params": {
            "cool_dist_m": COOL_DIST_M,
            "tree_r_m": TREE_R_M,
            "buffer_m": BUFFER_M,
            "floor_height_m": FLOOR_HEIGHT_M,
        },
        "counts": {
            "troncons": n_tv,
            "troncons_frais": n_cool,
            "espaces_verts": len(ev_feats),
            "ilots_fraicheur": len(il_feats),
            "arbres": len(ar_feats),
            "canopee": len(canopee_feats),
            "fontaines": len(font_feats),
            "ilots_equipements": len(ref_feats),
            "batiments_indexes": nb,
            "ecoles_maternelles": fac_counts["ecole_maternelle"],
            "ecoles_elementaires": fac_counts["ecole_elementaire"],
            "petite_enfance": fac_counts["petite_enfance"],
            "seniors": fac_counts["seniors"],
        },
        "h_bati": {
            "max": max(heights) if heights else 0,
            "mean": round(sum(heights) / len(heights), 1) if heights else 0,
        },
        "width_m": {
            "min": round(min(widths), 1) if widths else 0,
            "max": round(max(widths), 1) if widths else 0,
            "mean": round(sum(widths) / len(widths), 1) if widths else 0,
            "n": len(widths),
        },
    }
    with open(os.path.join(DATA_DIR, "meta.json"), "w", encoding="utf-8") as fh:
        json.dump(meta, fh, ensure_ascii=False, indent=2)
    print("\n== Terminé ==")
    print(json.dumps(meta["counts"], indent=2, ensure_ascii=False))


if __name__ == "__main__":
    main()
