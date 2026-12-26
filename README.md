# Carte de fraîcheur — Paris 8ᵉ

Prototype de **Single Page Application** cartographiant la **chaleur ressentie**
dans le 8ᵉ arrondissement de Paris, en fonction de l'heure de la journée et d'un
scénario météo (Été normal / Canicule / Extrême).

Application 100 % statique : **HTML5 + CSS3 + JavaScript ES6**, cartographie via
**Leaflet.js** (CDN) et fond de carte épuré **Esri World Light Gray Canvas**
(gris clair, sans clé API), avec une couche d'**étiquettes** (noms de rues et
de lieux) affichée au-dessus des rues colorées — de plus en plus de noms
apparaissent en zoomant, activable via la case « Noms de rues ». Aucun framework
ni outil de build.

## 🚀 Lancer l'application

Les données sont chargées par `fetch()` : il faut servir le dossier via HTTP
(le protocole `file://` est bloqué par la politique CORS des navigateurs).

```bash
python3 -m http.server 8000
# puis ouvrir http://localhost:8000
```

## 🧊 Préparation des données (`filter_data.py`)

Les fichiers GeoJSON officiels de Paris (rues, espaces verts, îlots de fraîcheur,
arbres) sont **volumineux** et couvrent tout Paris. Le bâti national
(`bati_paris.geojson`, > 30 Mo) ne doit jamais être stocké tel quel.

Le script `filter_data.py` (Python 3 **sans dépendance**) :

1. récupère le **polygone officiel du 8ᵉ** (Paris Open Data) ;
2. récupère **uniquement le bâti du 8ᵉ**, filtré côté serveur via l'API
   (`where=n_ar=8`) — le fichier lourd n'est jamais téléchargé en entier ;
3. **découpe** les 4 GeoJSON fournis sur le 8ᵉ (attribut d'arrondissement +
   test géométrique point-dans-polygone) ;
4. **précalcule** pour chaque tronçon de rue :
   - `h_bati` : hauteur du bâti voisin (≈ nb. de niveaux × 3 m) ;
   - `cool` / `cool_dist` : proximité (≤ 30 m) d'un parc, d'un îlot de fraîcheur
     ou d'un arbre remarquable ;
5. écrit les fichiers **allégés** dans `data/` (~ 0,8 Mo au total contre ~ 36 Mo
   de sources).

```bash
# RAW_DIR = dossier contenant les 4 GeoJSON bruts fournis
RAW_DIR=/chemin/vers/mes/geojson python3 filter_data.py
```

Le script récupère aussi, filtrés côté serveur sur le code postal `75008`, les
**équipements accueillant des publics sensibles à la chaleur** (jeu de données
`lieux-municipaux`) : écoles maternelles, écoles élémentaires, crèches et
haltes-garderies, et établissements pour personnes âgées / seniors.

> Si un fichier brut local est absent, le script télécharge automatiquement la
> source officielle correspondante : il fonctionne donc même sans les fichiers
> d'origine.

Sont aussi récupérés et filtrés sur le 8e (+ marge, voir ci-dessous) :
la **canopée** (arbres de rue, source `arbres-plantes-hors-peuplement-forestier`),
les **fontaines à boire** (`fontaines-a-boire`) et les **îlots de fraîcheur –
équipements** / refuges (`ilots-de-fraicheur-equipements-activites`).

Sorties dans `data/` : `arrondissement_8e.geojson`, `troncon_8e.geojson`,
`espaces_verts_8e.geojson`, `ilots_fraicheur_8e.geojson`, `arbres_8e.geojson`,
`canopee_8e.geojson`, `fontaines_8e.geojson`, `ilots_equipements_8e.geojson`,
`ecoles_maternelles_8e.geojson`, `ecoles_elementaires_8e.geojson`,
`petite_enfance_8e.geojson`, `seniors_8e.geojson`, `meta.json`.

### Effet de bord : une marge autour du 8e

Les sources de **fraîcheur** (espaces verts, îlots, arbres) ne sont pas limitées
au strict polygone du 8e mais à une **marge de 120 m** autour de sa limite. Sans
cela, un parc du 17e qui borde le 8e n'existerait pas dans le calcul et les rues
de la bordure seraient artificiellement « chaudes ». Les entités situées hors du
8e sont conservées pour le calcul **et** affichées (en plus pâle, marquées
« limitrophe »). Inutile en revanche de charger tout Paris : une marge suffit à
corriger le biais de bordure sans alourdir l'application.

## 🌡️ Modèle de chaleur ressentie

Pour chaque tronçon de rue :

```
T_ressentie = T_base
            + Modificateur_Ombre(heure, h_bati, largeur)
            + Modificateur_Bitume
            + Surcharge_Humidite(humidex)
            - Modificateur_Fraicheur
```

| Composante | Règle |
|---|---|
| **T_base** | Été normal **25 °C** (moyenne des maximales estivales), Canicule **35 °C**, Extrême **42 °C** (record Montsouris du 25/07/2019 : 42,6 °C) |
| **Ombre / soleil** | Modèle **continu et orienté** (rue-canyon, sans bascule brutale). On combine : (1) l'**ombre portée** par le bâti voisin = `hauteur ÷ tan(élévation)` ; (2) un **facteur d'orientation** = part de cette ombre qui tombe *en travers* de la rue, selon l'angle entre l'axe de la rue et l'**azimut du soleil** (soleil perpendiculaire → ombre maximale ; soleil dans l'axe → la lumière s'engouffre, ombrage résiduel) ; (3) la **part de soleil** 0→100 % = 1 − (ombre_en_travers ÷ **largeur réelle de la rue**) ; (4) une **puissance du rayonnement** ∝ sin(élévation). `modificateur = +2 °C + 10 × part_soleil × puissance`, soit **+2 °C** à l'ombre et jusqu'à **+12 °C** sur une rue ouverte en plein midi. Conséquence réaliste : à midi (soleil au Sud) les rues **Nord-Sud** chauffent plus que les rues **Est-Ouest**, une **avenue large** reste au soleil là où une **ruelle étroite** s'ombrage vite, et les rues ensoleillées changent au fil des heures. |
| **Bitume** | **+2,5 °C** constant sur toutes les rues (asphalte). |
| **Humidité (humidex)** | Surcharge de ressenti liée à l'humidité, calculée par l'**humidex** à partir de la température de l'air et de l'humidité relative du scénario (Été ~55 % HR, Canicule ~40 % HR, Extrême ~30 % HR). Bornée à **+6 °C**. Calculée sur l'air (pas sur la chaleur radiative) pour ne pas compter deux fois le rayonnement. C'est pourquoi un après-midi d'été ne descend pas au bleu : 25 °C à 55 % d'humidité se *ressent* déjà autour de 29 °C. |
| **Fraîcheur** | somme de deux effets, plafonnée à **−5,5 °C** : (a) **parc / point d'eau** proche, jusqu'à **−4,5 °C** dégradé selon la distance (−4,5 °C au contact, 0 au-delà de 30 m) ; (b) **arbres de rue** : −0,45 °C par arbre présent dans un rayon de 20 m, jusqu'à 5 arbres (ombrage + évapotranspiration). |

### Largeur réelle des rues

La largeur de chaque rue est estimée **géométriquement** à partir des empreintes
des bâtiments : le long de l'axe de la voie, on mesure de chaque côté la distance
à la façade la plus proche ; `largeur = distance_gauche + distance_droite`
(médiane, bornée 6–60 m). Médiane observée ≈ 26 m, des ruelles (~8 m) aux grandes
avenues (Champs-Élysées, clampé à 60 m). Cette largeur conditionne l'ombrage.

### Mode « Ombre » (soleil / ombre par rue)

Un bouton **Chaleur / Ombre** bascule la coloration des rues : en mode *Ombre*,
chaque rue est teintée de l'**ardoise** (à l'ombre) au **jaune** (plein soleil)
selon sa part de soleil effective. En déplaçant le curseur d'heure, on voit
l'ombre **progresser rue par rue** au fil de la course du soleil.

### Ombres portées des bâtiments (niveau 2)

Un calque optionnel **« Ombres portées des bâtiments »** projette au sol la
**vraie ombre géométrique** de chaque immeuble du 8e. Pour une emprise de
hauteur `h`, à un azimut solaire `A` et une élévation `E`, l'ombre est
l'**enveloppe convexe** de l'emprise et de sa copie décalée dans la direction
opposée au soleil, d'une longueur `h ÷ tan(E)`. En déplaçant l'heure, on voit
les zones d'ombre **balayer le quartier** comme un cadran solaire : longues le
matin et le soir (soleil rasant), courtes et serrées à midi.

- Les emprises des ~5 000 immeubles (≥ 3 niveaux) sont **pré-filtrées et
  simplifiées** (enveloppe convexe) par `filter_data.py` → `bati_8e.geojson`.
- Le rendu se fait sur un **canvas dédié**, sous les rues colorées, en un seul
  tracé (alpha uniforme, pas de surcouche). Projection mise en cache par niveau
  de zoom + lissage `requestAnimationFrame` pour rester fluide malgré le nombre.
- **Approximations assumées** : sol plat, pas d'occlusion mutuelle fine, hauteurs
  estimées (nb de niveaux × 3 m), ombres bornées à 140 m, trajectoire solaire
  simulée (été). C'est une **visualisation**, pas un calcul d'ensoleillement
  certifié. Calque **désactivé par défaut** (coûteux).

### Score de vulnérabilité à la chaleur

Pour chaque établissement accueillant un public sensible (écoles, crèches,
seniors), on prend la **chaleur ressentie de la rue la plus proche** (heure +
scénario courants) et on la pondère par la **vulnérabilité du public**
(seniors 1,0 ; petite enfance 0,9 ; maternelle 0,75 ; élémentaire 0,6) →
**score 0–100**. Les marqueurs les plus exposés reçoivent un **anneau rouge /
orange** et un classement **« Priorités canicule »** s'affiche dans le panneau.

> **Établissements seniors climatisés.** La source (équipements municipaux)
> n'indique pas la climatisation. Or un club / une résidence senior **climatisé
> est lui-même un refuge** : ses occupants sont protégés, il ne devrait donc pas
> peser dans les priorités *extérieures*. On peut donc, d'un clic sur le marqueur,
> le **marquer « climatisé »** → il sort du classement « Priorités canicule »
> (choix laissé à l'utilisateur, faute de donnée automatique).

### Ombrières — test « et si ? » (aide à la décision)

On peut **poser une voile d'ombrage** (ombrière) sur n'importe quel tronçon.
On active le **mode pose** (bouton dédié), puis **chaque clic sur une rue** pose
ou retire une ombrière (idéal sur mobile) ; hors mode, le clic ouvre la fiche de
la rue avec un bouton « Poser une ombrière ». Le tronçon bascule alors
en **ombre** (le soleil direct est bloqué, comme sous une voile) et la carte
**recalcule le ressenti** — rue, classement de vulnérabilité des écoles/crèches
proches, et une synthèse **« baisse moyenne −X °C »**. Les rues équipées sont
soulignées d'un **liseré cyan** (réseau de « parcours frais »). Inspiré de
l'expérimentation **rue Jomard (19e)** : la bonne cible est une rue **large,
exposée, pauvre en arbres**, et surtout **sur le trajet des enfants** vers une
école ou une crèche — l'outil aide à chaîner des tronçons en parcours continu
plutôt qu'à ombrager des points isolés. C'est une **estimation** : l'ombrière
apporte l'ombre, pas l'évapotranspiration d'un arbre.

> **Pourquoi un modèle continu ?** La version initiale classait chaque rue en
> « ensoleillée » (+12 °C) ou « ombragée » (+2 °C) de façon binaire : quand le
> soleil baissait d'une heure à l'autre, des rues basculaient d'un coup d'une
> catégorie à l'autre, provoquant des sauts de ~10 °C (visibles entre 14 h et
> 15 h). Le modèle continu ci-dessus lisse ces transitions : l'écart maximal
> d'une rue entre deux heures consécutives passe d'environ **9,8 °C à 2,9 °C**.

Les relations spatiales statiques (`h_bati`, `cool`) sont précalculées par le
script ; le navigateur n'effectue que l'arithmétique dépendante de l'heure et du
scénario, ce qui garde l'interface fluide même sur ~ 1 000 tronçons.

Les rues sont colorées sur un dégradé **bleu/vert (frais) → rouge/violet (très
chaud)**. Un clic sur une rue détaille le calcul.

## 🎛️ Interface

- **Slider Heure** : 08 h → 20 h (pas de 1 h).
- **Scénario météo** : Été normal (25 °C) / Canicule (35 °C) / Extrême (42 °C).
- **Position du soleil** simulée (élévation, azimut).
- **Calques — environnement** : rues (chaleur), espaces verts, îlots de
  fraîcheur, arbres remarquables.
- **Calques — publics sensibles à la chaleur** : 🧸 écoles maternelles,
  🏫 écoles élémentaires, 👶 crèches / haltes-garderies, 👵 personnes âgées /
  seniors. Enfants et personnes âgées étant les plus vulnérables aux fortes
  chaleurs, ces repères permettent de croiser les sites exposés avec la carte
  thermique.
- **Légende** et statistiques de l'arrondissement.

## ⚠️ Avertissement

Modèle **simplifié et pédagogique** : il s'agit d'une *approximation* destinée à
la visualisation, et non d'une mesure micro-climatique réelle.

## 📁 Structure

```
index.html          # structure (sidebar + carte)
style.css           # mise en forme
app.js              # carte Leaflet, modèle thermique, interactions
filter_data.py      # préparation / allègement des données
data/               # GeoJSON filtrés (générés par le script)
```

## Sources

[Paris Open Data](https://opendata.paris.fr) — tronçons de voie, espaces verts,
îlots de fraîcheur, arbres remarquables, volumes bâtis, arrondissements.
