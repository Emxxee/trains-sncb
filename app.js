"use strict";
/* Trains SNCB en direct sur une carte de Belgique.
 *
 * Les trains SNCB ne publient pas de position GPS. La carte procède en trois temps :
 * 1. L'horaire officiel SNCB du jour (horaire/AAAA-MM-JJ.js, préparé par
 *    outils/horaire_gtfs.py) donne tous les trains, leurs arrêts et leurs heures : ils
 *    s'affichent tout de suite, à leur position prévue sur les voies Infrabel.
 * 2. Les tableaux des grandes gares (API iRail) donnent en quelques secondes le retard
 *    de la plupart des trains ; l'horaire détaillé de chaque train, lu ensuite un par un,
 *    donne le retard exact à chaque arrêt et la voie.
 * 3. Sans horaire du jour (fichier absent), la carte trouve les trains via les tableaux
 *    des arrivées et les place d'abord de façon approximative, d'après leur gare d'origine.
 * Les positions sont recalculées quatre fois par seconde.
 */

const API = "https://api.irail.be/v1";
const ECART_REQUETES_MS = 350;            // une requête lancée toutes les 350 ms : ≈ 2,9/s, sous la limite d'iRail (3/s)
const SIMULTANEES = 2;                    // requêtes en cours en même temps, pour ne pas attendre chaque réponse
const SILENCE_ALERTE_MS = 45 * 1000;      // iRail muet depuis 45 s : on prévient
const RECHERCHE_MS = 10 * 60 * 1000;      // relecture des tableaux des gares
const RELECTURE_MS = 5 * 60 * 1000;       // relecture de l'horaire de chaque train
const OUBLI_MS = 12 * 60 * 60 * 1000;     // un train arrivé n'est plus relu pendant 12 h
const MEMOIRE_MS = 2 * 60 * 60 * 1000;    // horaires lus gardés pour la visite suivante
const CLE_MEMOIRE = "trains-sncb-memoire-2";
const AVANCE_S = 60 * 60;                 // un train de l'horaire est suivi dès une heure avant son départ
const RETARD_COMPTE = 6 * 60;             // la SNCB compte un train en retard à partir de 6 min
// Vitesse moyenne arrêts compris (km/h), pour placer un train absent de l'horaire avant d'avoir lu son parcours.
const VITESSES = { IC: 80, P: 65, S: 50, L: 50, EC: 100, ECD: 110, EUR: 170, ICE: 170, TGV: 170 };
// Ordre de la file de requêtes : tableaux des arrivées, puis premières lectures, puis relectures.
const NIVEAU_LECTURE = 1e13;
const NIVEAU_RELECTURE = 2e13;

// Grandes gares et terminus : presque tous les trains passent par l'une d'elles dans l'heure.
const GARES = {
  "Bruxelles-Midi": "008814001", "Bruxelles-Central": "008813003", "Bruxelles-Nord": "008812005",
  "Bruxelles-Luxembourg": "008811304", "Schaerbeek": "008811007", "Brussels Airport": "008819406",
  "Anvers-Central": "008821006", "Anvers-Berchem": "008821121", "Malines": "008822004",
  "Louvain": "008833001", "Gand-Saint-Pierre": "008892007", "Liège-Guillemins": "008841004",
  "Namur": "008863008", "Charleroi-Central": "008872009", "Bruges": "008891009",
  "Courtrai": "008896008", "Hasselt": "008831005", "Mons": "008881000",
  "Ottignies": "008811601", "Ostende": "008891702", "Gand-Dampoort": "008893120",
  "Aarschot": "008833209", "Diest": "008831401", "Genk": "008831765",
  "Saint-Trond": "008831807", "Tongres": "008831310", "Landen": "008833605",
  "Lierre": "008821600", "Herentals": "008821717", "Mol": "008832409",
  "Turnhout": "008821907", "Neerpelt": "008832615", "Knokke": "008891660",
  "Blankenberge": "008891405", "La Panne": "008892338", "Roulers": "008896800",
  "Lichtervelde": "008892205", "Ypres": "008896503", "Poperinge": "008896735",
  "Termonde": "008893401", "Saint-Nicolas": "008894508", "Lokeren": "008894201",
  "Alost": "008895000", "Denderleeuw": "008895802", "Ninove": "008895760",
  "Grammont": "008895505", "Audenarde": "008892601", "Renaix": "008892908",
  "Eeklo": "008893708", "Hal": "008814308", "Vilvorde": "008811189",
  "Verviers-Central": "008844008", "Welkenraedt": "008844503", "Eupen": "008844628",
  "Visé": "008846201", "Huy": "008843307", "Wavre": "008811726",
  "Nivelles": "008814209", "Gembloux": "008861200", "La Louvière-Sud": "008882206",
  "Quevy": "008881505", "Tournai": "008885001", "Mouscron": "008885704",
  "Ath": "008886009", "Enghien": "008883311", "Braine-le-Comte": "008883006",
  "Ciney": "008864501", "Dinant": "008863503", "Marloie": "008864345",
  "Rochefort-Jemelle": "008864006", "Libramont": "008865003", "Arlon": "008866001",
  "Virton": "008866407", "Gouvy": "008845005", "Rivage": "008842705",
  "Couvin": "008875127",
};
const PIVOTS = new Set(Object.values(GARES));

const $ = (id) => document.getElementById(id);
const nombre = (valeur) => Number(valeur) || 0;
const attendre = (ms) => new Promise((fin) => setTimeout(fin, Math.max(0, ms)));
const formatHeure = new Intl.DateTimeFormat("fr-BE", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Brussels" });
const formatSecondes = new Intl.DateTimeFormat("fr-BE", { timeStyle: "medium", timeZone: "Europe/Brussels" });
const formatJour = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Brussels", year: "numeric", month: "2-digit", day: "2-digit" });
const jourBruxelles = (ms) => formatJour.format(ms); // « AAAA-MM-JJ », date en Belgique
const sombre = matchMedia("(prefers-color-scheme: dark)");
const petitEcran = matchMedia("(max-width: 720px)");
const survol = matchMedia("(hover: hover)"); // souris : bulle au survol ; écran tactile : pas de bulle
const VIDE = { type: "FeatureCollection", features: [] };

/* Un train : { id, numero, type, nom, vehicule (identifiant iRail), arrets, prevu (horaire officiel),
 * etat, version, lu, approche }. Son état dit d'où vient sa position :
 *   "prevu"    horaire officiel, retard pas encore connu ;
 *   "estime"   horaire officiel décalé du retard annoncé sur un tableau de gare ;
 *   "lu"       horaire détaillé lu sur iRail (retard exact à chaque arrêt) ;
 *   "approche" absent de l'horaire : position approximative d'après sa gare d'origine. */
const trains = new Map();      // identifiant → train
const parNumero = new Map();   // numéro du train → trains (un même numéro peut servir deux fois par jour)
const termines = new Map();    // identifiant → moment de l'arrivée au terminus
const file = [];               // requêtes en attente : tas de [priorité, tâche]
const entreesHoraire = [];     // trains de l'horaire pas encore suivis, du départ le plus tardif au plus proche
const numerosHoraire = new Set();
const dejaSuivis = new Set();
const joursCharges = new Map();
let sourceHoraire = "";        // date de mise à jour de l'horaire officiel chargé
let enCours = 0;
let tableauxEnAttente = 0;
let arriveesEnAttente = 0;
let rechercheFaite = false;    // les tableaux des arrivées ont été lus au moins une fois
let echecs = 0;
let derniereReponse = 0;
let selection = null;         // train dont la fiche est ouverte
let gareChoisie = null;       // gare dont les départs sont affichés : { id, nom, lat, lon, departs, moment, erreur }
let detailCle = "";
let donneesTrains = VIDE;
let infobulle = null;

// --- Réseau ferré : les trains avancent sur les voies -----------------------
// Les voies sont raccordées aux jonctions et aux gares par outils/reseau_voies.py.
// Entre deux arrêts, le train suit le plus court chemin sur les rails, à vitesse constante.

const RAYON_TERRE = 6371000;
const RAD = Math.PI / 180;
const CASE = 0.02; // côté des cases de la grille de recherche, en degrés

function metres(lat1, lon1, lat2, lon2) {
  const x = (lon2 - lon1) * RAD * Math.cos(((lat1 + lat2) / 2) * RAD);
  return RAYON_TERRE * Math.hypot(x, (lat2 - lat1) * RAD);
}

const reseau = { lat: [], lon: [], voisins: [], grille: new Map() };
{
  const index = new Map(); // "lon,lat" → numéro du nœud
  const noeud = ([lon, lat]) => {
    const cle = `${lon},${lat}`;
    let n = index.get(cle);
    if (n === undefined) {
      n = reseau.lat.length;
      index.set(cle, n);
      reseau.lat.push(lat);
      reseau.lon.push(lon);
      reseau.voisins.push([]);
      const c = `${Math.floor(lon / CASE)},${Math.floor(lat / CASE)}`;
      if (reseau.grille.has(c)) reseau.grille.get(c).push(n);
      else reseau.grille.set(c, [n]);
    }
    return n;
  };
  for (const ligne of [...window.VOIES.coordinates, ...(window.RACCORDS ?? [])]) {
    let a = noeud(ligne[0]);
    for (const point of ligne.slice(1)) {
      const b = noeud(point);
      const d = metres(reseau.lat[a], reseau.lon[a], reseau.lat[b], reseau.lon[b]);
      reseau.voisins[a].push(b, d);
      reseau.voisins[b].push(a, d);
      a = b;
    }
  }
}

// Pose une gare sur le point de voie le plus proche (à moins d'1 km) ; sinon, elle reste où elle est.
function surLesVoies(lat, lon) {
  let noeud = -1;
  let plusProche = 1000;
  const cx = Math.floor(lon / CASE);
  const cy = Math.floor(lat / CASE);
  for (let i = cx - 1; i <= cx + 1; i++) {
    for (let j = cy - 1; j <= cy + 1; j++) {
      for (const n of reseau.grille.get(`${i},${j}`) ?? []) {
        const d = metres(lat, lon, reseau.lat[n], reseau.lon[n]);
        if (d < plusProche) {
          plusProche = d;
          noeud = n;
        }
      }
    }
  }
  return noeud < 0 ? { noeud, lat, lon } : { noeud, lat: reseau.lat[noeud], lon: reseau.lon[noeud] };
}

// File de priorité (tas binaire), pour le plus court chemin et pour les requêtes.
function ajouter(tas, element) {
  tas.push(element);
  for (let i = tas.length - 1; i > 0;) {
    const p = (i - 1) >> 1;
    if (tas[p][0] <= tas[i][0]) break;
    [tas[p], tas[i]] = [tas[i], tas[p]];
    i = p;
  }
}

function retirer(tas) {
  const haut = tas[0];
  const dernier = tas.pop();
  if (tas.length) {
    tas[0] = dernier;
    for (let i = 0; ;) {
      const g = 2 * i + 1;
      let m = i;
      if (g < tas.length && tas[g][0] < tas[m][0]) m = g;
      if (g + 1 < tas.length && tas[g + 1][0] < tas[m][0]) m = g + 1;
      if (m === i) break;
      [tas[m], tas[i]] = [tas[i], tas[m]];
      i = m;
    }
  }
  return haut;
}

// Plus court chemin sur les rails (A*, guidé par la distance à vol d'oiseau), abandonné au-delà de `limite` mètres.
function cheminSurVoies(depart, arrivee, limite) {
  const latB = reseau.lat[arrivee];
  const lonB = reseau.lon[arrivee];
  const reste = (n) => metres(reseau.lat[n], reseau.lon[n], latB, lonB);
  const distance = new Map([[depart, 0]]);
  const avant = new Map();
  const tas = [[reste(depart), depart]];
  while (tas.length) {
    const [f, n] = retirer(tas);
    if (n === arrivee) break;
    const d = distance.get(n);
    if (f > d + reste(n) + 1e-6) continue; // entrée périmée
    const v = reseau.voisins[n];
    for (let i = 0; i < v.length; i += 2) {
      const m = v[i];
      const nd = d + v[i + 1];
      if (nd <= limite && nd < (distance.get(m) ?? Infinity)) {
        distance.set(m, nd);
        avant.set(m, n);
        ajouter(tas, [nd + reste(m), m]);
      }
    }
  }
  if (depart !== arrivee && !avant.has(arrivee)) return null;
  const noeuds = [arrivee];
  while (noeuds.at(-1) !== depart) noeuds.push(avant.get(noeuds.at(-1)));
  return noeuds.reverse();
}

// Tracé entre deux points (gares) : par les voies si possible, sinon en ligne droite (hors de Belgique).
const trajets = new Map();
function trajet(a, b) {
  const cle = `${a.lat},${a.lon}>${b.lat},${b.lon}`;
  if (!trajets.has(cle)) {
    const droit = metres(a.lat, a.lon, b.lat, b.lon);
    const noeuds = a.noeud >= 0 && b.noeud >= 0 ? cheminSurVoies(a.noeud, b.noeud, 2.5 * droit + 3000) : null;
    const points = noeuds ? noeuds.map((n) => [reseau.lat[n], reseau.lon[n]]) : [[a.lat, a.lon], [b.lat, b.lon]];
    const cumul = [0];
    for (let i = 1; i < points.length; i++) cumul.push(cumul[i - 1] + metres(...points[i - 1], ...points[i]));
    trajets.set(cle, { points, cumul });
  }
  return trajets.get(cle);
}

// Point situé à la fraction f (0 à 1) de la longueur d'un tracé.
function pointSur({ points, cumul }, f) {
  if (points.length < 2) return points[0];
  const cible = f * cumul.at(-1);
  let i = 1;
  while (i < points.length - 1 && cumul[i] < cible) i++;
  const longueur = cumul[i] - cumul[i - 1];
  const g = longueur > 0 ? Math.min(1, Math.max(0, (cible - cumul[i - 1]) / longueur)) : 0;
  const [la1, lo1] = points[i - 1];
  const [la2, lo2] = points[i];
  return [la1 + (la2 - la1) * g, lo1 + (lo2 - lo1) * g];
}

// --- Carte -----------------------------------------------------------------

let couleurs = lireCouleurs();

function lireCouleurs() {
  const style = getComputedStyle(document.documentElement);
  const jeton = (nom) => style.getPropertyValue(nom).trim();
  return {
    ok: jeton("--ok"), leger: jeton("--leger"), moyen: jeton("--moyen"), fort: jeton("--fort"),
    inconnu: jeton("--inconnu"), contour: jeton("--contour"), accent: jeton("--accent"),
    panneau: jeton("--panneau"), texte: jeton("--texte"), voie: jeton("--voie"),
  };
}

function couleurRetard(secondes) {
  if (secondes < 120) return couleurs.ok;
  if (secondes < 360) return couleurs.leger;
  if (secondes <= 900) return couleurs.moyen;
  return couleurs.fort;
}

const styleCarte = () => `https://tiles.openfreemap.org/styles/${sombre.matches ? "dark" : "positron"}`;

// La Belgique, cadrée à côté du panneau (ordinateur) ou sous lui (téléphone).
function marges() {
  const panneau = $("panneau").getBoundingClientRect();
  return petitEcran.matches
    ? { top: panneau.bottom + 12, bottom: 24, left: 16, right: 16 }
    : { top: 32, bottom: 32, left: panneau.right + 24, right: 48 };
}

const BELGIQUE = [[2.54, 49.5], [6.4, 51.5]];
const carte = new maplibregl.Map({
  container: "carte",
  style: styleCarte(),
  bounds: BELGIQUE,
  fitBoundsOptions: { padding: marges() },
  minZoom: 5.5,
  maxZoom: 17,
  dragRotate: false,
  pitchWithRotate: false,
  touchPitch: false,
  attributionControl: false,
  locale: {
    "NavigationControl.ZoomIn": "Zoomer",
    "NavigationControl.ZoomOut": "Dézoomer",
    "AttributionControl.ToggleAttribution": "Afficher les sources",
  },
});
carte.touchZoomRotate.disableRotation();
carte.keyboard.disableRotation();
carte.addControl(new maplibregl.NavigationControl({ showCompass: false }), "bottom-right");

// La carte suit la taille de sa zone (rotation du téléphone, page affichée après coup…) ;
// tant qu'on ne l'a pas déplacée soi-même, elle reste cadrée sur la Belgique.
let carteDeplacee = false;
carte.on("movestart", (e) => {
  if (e.originalEvent) carteDeplacee = true;
});
new ResizeObserver(() => {
  carte.resize();
  if (!carteDeplacee) carte.fitBounds(BELGIQUE, { padding: marges(), duration: 0 });
}).observe($("carte"));

// Sources citées sur la carte ; l'horaire officiel s'y ajoute une fois chargé (licence CC BY 4.0).
let controleSources = null;
function majSources() {
  if (controleSources) carte.removeControl(controleSources);
  const sources = ['Voies <a href="https://opendata.infrabel.be">Infrabel</a> · trains <a href="https://irail.be">iRail</a>'];
  if (sourceHoraire) {
    const [a, m, j] = sourceHoraire.split("-");
    sources.push(`horaire <a href="https://data.belgianmobility.io">NMBS-SNCB – Open Data – ${j}/${m}/${a}</a>`);
  }
  controleSources = new maplibregl.AttributionControl({ compact: true, customAttribution: sources.join(" · ") });
  carte.addControl(controleSources, "bottom-right");
}
majSources();

const GARES_CARTE = {
  type: "FeatureCollection",
  features: (window.GARES_CARTE ?? []).map(([numero, nom, lon, lat]) => ({
    type: "Feature",
    geometry: { type: "Point", coordinates: [lon, lat] },
    properties: { id: numero, nom, pivot: PIVOTS.has(numero) ? 1 : 0 },
  })),
};
const COUCHES_GARES = ["gares-pivots", "gares-autres", "gares-noms-pivots", "gares-noms"];

// Couches ajoutées au fond de carte, à chaque chargement de style (et au passage clair/sombre).
function ajouterCouches() {
  couleurs = lireCouleurs();
  const couches = carte.getStyle().layers;
  // Les voies du fond de carte (OpenStreetMap) feraient doublon avec celles d'Infrabel.
  for (const couche of couches) if (/rail/i.test(couche.id)) carte.setLayoutProperty(couche.id, "visibility", "none");
  const premierTexte = couches.find((couche) => couche.type === "symbol")?.id;
  const selon = (choisi, autre) => ["case", ["==", ["get", "choisi"], 1], choisi, autre];

  carte.addSource("voies", { type: "geojson", data: { type: "Feature", geometry: window.VOIES, properties: {} } });
  carte.addLayer({
    id: "voies", type: "line", source: "voies",
    layout: { "line-cap": "round", "line-join": "round" },
    paint: { "line-color": couleurs.voie, "line-opacity": 0.9, "line-width": ["interpolate", ["linear"], ["zoom"], 6, 0.7, 9, 1.2, 12, 2, 15, 3.2] },
  }, premierTexte);

  carte.addSource("trace", { type: "geojson", data: donneesTrace() });
  carte.addLayer({
    id: "trace", type: "line", source: "trace", filter: ["==", ["geometry-type"], "LineString"],
    layout: { "line-cap": "round", "line-join": "round" },
    paint: {
      "line-color": couleurs.accent,
      "line-opacity": ["case", ["==", ["get", "approx"], 1], 0.4, 0.85],
      "line-width": ["interpolate", ["linear"], ["zoom"], 6, 3, 12, 5, 15, 7],
    },
  });

  carte.addSource("gares", { type: "geojson", data: GARES_CARTE });
  // Les grandes gares dès le zoom 7, les autres à partir de 9 ; toutes s'ouvrent d'un toucher.
  const gares = (id, pivot, minzoom) => ({
    id, type: "circle", source: "gares", minzoom, filter: ["==", ["get", "pivot"], pivot],
    paint: {
      "circle-color": couleurs.panneau,
      "circle-stroke-color": couleurs.voie,
      "circle-radius": ["interpolate", ["linear"], ["zoom"], 7, 2.5, 9, pivot ? 3.5 : 2, 13, pivot ? 5 : 4, 16, 6],
      "circle-stroke-width": ["interpolate", ["linear"], ["zoom"], 7, 1, 14, 1.6],
    },
  });
  carte.addLayer(gares("gares-autres", 0, 9));
  carte.addLayer(gares("gares-pivots", 1, 7));
  carte.addSource("gare-choisie", { type: "geojson", data: donneesGareChoisie() });
  carte.addLayer({
    id: "gare-choisie", type: "circle", source: "gare-choisie",
    paint: {
      "circle-opacity": 0, "circle-stroke-color": couleurs.accent, "circle-stroke-width": 3,
      "circle-radius": ["interpolate", ["linear"], ["zoom"], 6, 7, 12, 10, 15, 13],
    },
  });
  carte.addLayer({
    id: "trace-arrets", type: "circle", source: "trace", filter: ["==", ["geometry-type"], "Point"],
    paint: {
      "circle-color": couleurs.panneau,
      "circle-stroke-color": couleurs.accent,
      "circle-stroke-width": 2,
      "circle-radius": ["interpolate", ["linear"], ["zoom"], 6, 2.5, 12, 4.5, 15, 6],
    },
  });
  const noms = (id, pivot, minzoom, taille) => ({
    id, type: "symbol", source: "gares", minzoom, filter: ["==", ["get", "pivot"], pivot],
    layout: {
      "text-field": ["get", "nom"], "text-font": ["Noto Sans Regular"], "text-size": taille,
      "text-anchor": "top", "text-offset": [0, 0.6], "text-max-width": 9, "text-optional": true,
    },
    paint: { "text-color": couleurs.texte, "text-halo-color": couleurs.panneau, "text-halo-width": 1.5 },
  });
  carte.addLayer(noms("gares-noms-pivots", 1, 9.5, 12));
  carte.addLayer(noms("gares-noms", 0, 12, 11));

  carte.addSource("trains", { type: "geojson", data: donneesTrains });
  carte.addLayer({
    id: "trains-halo", type: "circle", source: "trains", filter: ["==", ["get", "choisi"], 1],
    paint: { "circle-color": couleurs.accent, "circle-opacity": 0.22, "circle-radius": ["interpolate", ["linear"], ["zoom"], 6, 10, 12, 15, 15, 19] },
  });
  carte.addLayer({
    id: "trains", type: "circle", source: "trains",
    layout: { "circle-sort-key": ["get", "ordre"] },
    paint: {
      "circle-color": ["to-color", ["get", "couleur"]],
      "circle-opacity": ["case", ["==", ["get", "provisoire"], 1], 0.6, 1],
      "circle-stroke-color": couleurs.contour,
      "circle-stroke-opacity": ["case", ["==", ["get", "provisoire"], 1], 0.8, 1],
      "circle-stroke-width": ["interpolate", ["linear"], ["zoom"], 6, 1, 12, 1.8],
      "circle-radius": ["interpolate", ["linear"], ["zoom"], 6, selon(5, 2.8), 9, selon(7, 4.5), 12, selon(9, 6.5), 15, selon(12, 9)],
    },
  });
}
carte.on("style.load", ajouterCouches);
sombre.addEventListener("change", () => {
  detailCle = ""; // la fiche du train se redessine aux nouvelles couleurs
  carte.setStyle(styleCarte(), { diff: false });
});

// --- Liste des trains ------------------------------------------------------------

function ajouterTrain(train) {
  trains.set(train.id, train);
  if (!parNumero.has(train.numero)) parNumero.set(train.numero, new Set());
  parNumero.get(train.numero).add(train);
}

function terminer(id) {
  const train = trains.get(id);
  if (!train) return;
  if (train === selection) deselectionner();
  trains.delete(id);
  parNumero.get(train.numero)?.delete(train);
  termines.set(id, Date.now());
}

// Le train de ce numéro qui roule autour de cette heure (un numéro peut servir deux fois dans la journée).
function trouver(numero, heure) {
  for (const train of parNumero.get(numero) ?? []) {
    const a = train.arrets;
    if (!a?.length || (a[0].depart - 7200 <= heure && heure <= a.at(-1).arrivee + 7200)) return train;
  }
  return null;
}

// --- Horaire officiel du jour ----------------------------------------------------

function chargerJour(jour) {
  if (!joursCharges.has(jour)) {
    joursCharges.set(jour, new Promise((fin) => {
      const script = document.createElement("script");
      script.src = `horaire/${jour}.js`;
      script.onload = () => fin(integrerHoraire(window.HORAIRES?.[jour]));
      script.onerror = () => fin(false); // pas d'horaire pour ce jour : la carte s'en passe
      document.head.append(script);
    }));
  }
  return joursCharges.get(jour);
}

// Heures de départ et d'arrivée (minutes) d'un train codé dans le fichier d'horaire.
function bornes(flux) {
  let t = 0;
  let debut = 0;
  let fin = 0;
  for (let i = 0; i < flux.length; i += 3) {
    const arrivee = i === 0 ? flux[1] : t + flux[i + 1];
    t = arrivee + Math.max(0, flux[i + 2]);
    if (i === 0) debut = t;
    fin = arrivee;
  }
  return [debut, fin];
}

function integrerHoraire(donnees) {
  if (!donnees) return false;
  sourceHoraire = donnees.source;
  const gares = donnees.gares.map(([uic, nom, lat, lon]) => ({ uic, gare: nom, ...surLesVoies(lat, lon) }));
  for (const [numero, type, flux] of donnees.trains) {
    const [debut, fin] = bornes(flux);
    const depart = donnees.origine + debut * 60;
    entreesHoraire.push({ cle: `${numero}@${depart}`, numero, type, flux, gares, origine: donnees.origine, debut: depart, fin: donnees.origine + fin * 60 });
    numerosHoraire.add(numero);
  }
  entreesHoraire.sort((a, b) => b.debut - a.debut);
  majSources();
  return true;
}

function arretsHoraire(entree) {
  const { flux, gares, origine } = entree;
  const arrets = [];
  let t = 0;
  for (let i = 0; i < flux.length; i += 3) {
    const g = gares[flux[i]];
    const arrivee = i === 0 ? flux[1] : t + flux[i + 1];
    const passage = flux[i + 2] < 0; // le train passe sans s'arrêter
    t = arrivee + (passage ? 0 : flux[i + 2]);
    arrets.push({
      gare: g.gare, noeud: g.noeud, lat: g.lat, lon: g.lon, passage,
      arrivee: origine + arrivee * 60, depart: origine + t * 60, retardArrivee: 0, retardDepart: 0, voie: "",
    });
  }
  return arrets;
}

// Met en suivi les trains de l'horaire qui partent dans l'heure (ou roulent déjà).
function suivreHoraire(maintenant) {
  while (entreesHoraire.length && entreesHoraire.at(-1).debut - AVANCE_S <= maintenant) {
    const entree = entreesHoraire.pop();
    if (entree.fin <= maintenant || dejaSuivis.has(entree.cle) || trains.has(entree.cle)) continue;
    dejaSuivis.add(entree.cle);
    const prevu = arretsHoraire(entree);
    const train = {
      id: entree.cle, numero: entree.numero, type: entree.type, nom: `${entree.type} ${entree.numero}`,
      vehicule: `BE.NMBS.${entree.numero}`, prevu, arrets: prevu, etat: "prevu", version: 1, lu: 0, approche: null,
    };
    ajouterTrain(train);
    // Son horaire détaillé (retards, voies) est lu dix minutes avant le départ, ou tout de suite s'il roule.
    const depart = prevu[0].depart * 1000;
    setTimeout(() => ajouterTache(NIVEAU_LECTURE + depart, () => lireTrain(train.id)), Math.max(0, depart - 10 * 60 * 1000 - Date.now()));
  }
}

// Retard annoncé sur un tableau de gare : en attendant l'horaire détaillé, il décale tout le trajet prévu.
function decaler(train, retard) {
  if (train.etat === "estime" && train.retard === retard) return;
  train.retard = retard;
  train.arrets = train.prevu.map((a) => ({ ...a, arrivee: a.arrivee + retard, depart: a.depart + retard, retardArrivee: retard, retardDepart: retard }));
  train.etat = "estime";
  train.version++;
}

// --- Requêtes iRail : jamais plus de 3 lancées par seconde ------------------

function ajouterTache(priorite, tache) {
  ajouter(file, [priorite, tache]);
}

async function traiterFile(horairePret) {
  await horairePret; // l'horaire d'abord, pour reconnaître ses trains sur les tableaux des gares
  for (;;) {
    if (document.hidden || file.length === 0 || enCours >= SIMULTANEES) {
      await attendre(100);
      continue;
    }
    const tache = retirer(file)[1];
    enCours++;
    tache()
      .then(() => {
        echecs = 0;
        derniereReponse = Date.now();
      })
      .catch((erreur) => {
        echecs++;
        console.warn(erreur);
      })
      .finally(() => enCours--);
    await attendre(ECART_REQUETES_MS);
  }
}

async function lireJson(chemin) {
  for (let essai = 1; ; essai++) {
    const reponse = await fetch(`${API}${chemin}&format=json&lang=fr`);
    if (reponse.status === 429 && essai < 4) {
      await attendre(2000 * essai); // trop de requêtes : on patiente avant de réessayer
      continue;
    }
    if (!reponse.ok) {
      throw Object.assign(new Error(`iRail : erreur ${reponse.status} sur ${chemin}`), { statut: reponse.status });
    }
    return reponse.json();
  }
}

function chercherTrains() {
  if (tableauxEnAttente > 0 || document.hidden) return;
  const maintenant = Date.now();
  Object.values(GARES).forEach((gare, i) => {
    tableauxEnAttente += 2;
    arriveesEnAttente++;
    // Les arrivées d'abord : retards des trains qui roulent, et gare d'origine des trains absents de l'horaire.
    ajouterTache(i, () => lireTableau(gare, "arrival"));
    // Les départs ensuite : trains qui partent d'une grande gare.
    ajouterTache(NIVEAU_LECTURE + maintenant + 20 * 60 * 1000 + i, () => lireTableau(gare, "departure"));
  });
}

async function lireTableau(gare, sens) {
  tableauxEnAttente--;
  if (sens === "arrival") arriveesEnAttente--;
  try {
    const tableau = await lireJson(`/liveboard/?id=BE.NMBS.${gare}&arrdep=${sens}`);
    const ici = surLesVoies(nombre(tableau.stationinfo?.locationY), nombre(tableau.stationinfo?.locationX));
    const passages = sens === "arrival" ? tableau.arrivals?.arrival : tableau.departures?.departure;
    for (const passage of passages ?? []) {
      const numero = passage.vehicleinfo?.number || passage.vehicle.match(/\d+$/)?.[0] || passage.vehicle;
      const supprime = passage.canceled === "1";
      const connu = trouver(numero, nombre(passage.time));
      if (connu) {
        connu.vehicule = passage.vehicle;
        if (supprime) lireVite(connu); // supprimé ici : son horaire détaillé dira ce qui roule encore
        else if (connu.etat === "prevu" || connu.etat === "estime") decaler(connu, nombre(passage.delay));
        continue;
      }
      // Les trains de l'horaire pas encore suivis le seront à temps.
      if (supprime || numerosHoraire.has(numero)) continue;
      const id = passage.vehicle;
      if (trains.has(id) || Date.now() - (termines.get(id) ?? 0) < OUBLI_MS) continue;
      const heure = nombre(passage.time) + nombre(passage.delay);
      ajouterTrain({
        id,
        numero,
        nom: passage.vehicleinfo?.shortname || id,
        type: (passage.vehicleinfo?.type || "").replace(/\d+$/, ""),
        vehicule: id,
        arrets: null,
        etat: "approche",
        version: 1,
        lu: 0,
        // Sur un tableau des arrivées, `station` est la gare d'origine du train.
        approche: sens === "arrival" ? {
          origine: { gare: passage.station, ...surLesVoies(nombre(passage.stationinfo?.locationY), nombre(passage.stationinfo?.locationX)) },
          arrivee: { gare: tableau.station, ...ici },
          heure,
          retard: nombre(passage.delay),
        } : null,
      });
      ajouterTache(NIVEAU_LECTURE + heure * 1000, () => lireTrain(id));
    }
  } finally {
    if (sens === "arrival" && arriveesEnAttente === 0) rechercheFaite = true;
  }
}

function lireVite(train) {
  if (train.prioritaire || train.sansHoraire) return;
  train.prioritaire = true;
  ajouterTache(-1, () => lireTrain(train.id));
}

async function lireTrain(id) {
  const train = trains.get(id);
  if (!train || train.sansHoraire) return;
  train.prioritaire = false;
  let prochaine = RELECTURE_MS;
  try {
    const donnees = await lireJson(`/vehicle/?id=${encodeURIComponent(train.vehicule)}`);
    const arrets = (donnees.stops?.stop ?? [])
      .filter((s) => s.canceled !== "1" && nombre(s.stationinfo?.locationY) !== 0)
      .map((s) => ({
        gare: s.station,
        ...surLesVoies(nombre(s.stationinfo.locationY), nombre(s.stationinfo.locationX)),
        arrivee: nombre(s.scheduledArrivalTime || s.time) + nombre(s.arrivalDelay),
        depart: nombre(s.scheduledDepartureTime || s.time) + nombre(s.departureDelay),
        retardArrivee: nombre(s.arrivalDelay),
        retardDepart: nombre(s.departureDelay),
        voie: s.platform && s.platform !== "?" ? s.platform : "",
      }));
    // Un même numéro peut servir deux fois dans la journée : on vérifie qu'iRail parle bien de ce trajet-là.
    if (train.prevu && arrets.length && Math.abs(arrets[0].depart - arrets[0].retardDepart - train.prevu[0].depart) > 2 * 3600) {
      train.sansHoraire = true; // on garde l'horaire officiel et les retards des tableaux
      return;
    }
    train.nom = donnees.vehicleinfo?.shortname || train.nom;
    train.type ||= (donnees.vehicleinfo?.type || "").replace(/\d+$/, "");
    train.arrets = arrets;
    train.etat = "lu";
    train.version++;
    train.lu = Date.now();
    train.approche = null;
    if (arrets.length < 2 || Date.now() / 1000 >= arrets.at(-1).arrivee) return terminer(id); // supprimé, ou arrivé
    // Un train pas encore parti est relu juste avant son départ, pas toutes les 5 minutes.
    prochaine = Math.max(RELECTURE_MS, (arrets[0].depart - 90) * 1000 - Date.now());
  } catch (erreur) {
    if (erreur.statut === 404) {
      // iRail ignore certains trains (souvent internationaux) : on garde l'horaire officiel ou la position approximative.
      if (train.prevu || train.approche) train.sansHoraire = true;
      else terminer(id);
      return;
    }
    if (train.etat !== "lu") prochaine = 20 * 1000; // première lecture ratée : on réessaie vite
    throw erreur;
  } finally {
    if (trains.has(id) && !train.sansHoraire) {
      setTimeout(() => ajouterTache(NIVEAU_RELECTURE + Date.now(), () => lireTrain(id)), prochaine);
    }
  }
}

// --- Mémoire : les horaires détaillés déjà lus servent tout de suite à la visite suivante ----

function memoriser() {
  try {
    const maintenant = Date.now() / 1000;
    const liste = [];
    for (const t of trains.values()) {
      if (t.etat !== "lu" || t.arrets.at(-1).arrivee <= maintenant) continue;
      liste.push([t.id, t.numero, t.nom, t.type, t.vehicule, t.lu,
        t.arrets.map((a) => [a.gare, a.lat, a.lon, a.arrivee, a.depart, a.retardArrivee, a.retardDepart, a.voie])]);
    }
    localStorage.setItem(CLE_MEMOIRE, JSON.stringify({ moment: Date.now(), trains: liste }));
  } catch {
    // Stockage indisponible (navigation privée, quota) : la carte s'en passe.
  }
}

function restaurer() {
  try {
    const memoire = JSON.parse(localStorage.getItem(CLE_MEMOIRE) || "null");
    if (!memoire || Date.now() - memoire.moment > MEMOIRE_MS) return;
    const maintenant = Date.now() / 1000;
    for (const [id, numero, nom, type, vehicule, lu, arrets] of memoire.trains) {
      if (arrets.at(-1)[3] <= maintenant) continue;
      ajouterTrain({
        id, numero, nom, type, vehicule, lu, etat: "lu", version: 1, approche: null,
        arrets: arrets.map(([gare, lat, lon, arrivee, depart, retardArrivee, retardDepart, voie]) => (
          { gare, ...surLesVoies(lat, lon), arrivee, depart, retardArrivee, retardDepart, voie })),
      });
      setTimeout(() => ajouterTache(NIVEAU_RELECTURE + lu, () => lireTrain(id)), Math.max(0, lu + RELECTURE_MS - Date.now()));
    }
  } catch {
    // Mémoire illisible : on repart de zéro.
  }
}

// --- Position des trains -----------------------------------------------------

// Position d'après les arrêts du train (horaire officiel ou détaillé).
function position(arrets, t) {
  if (arrets.length < 2 || t < arrets[0].depart || t >= arrets.at(-1).arrivee) return null;
  for (let i = 0; i < arrets.length - 1; i++) {
    const a = arrets[i];
    const b = arrets[i + 1];
    if (t < a.depart) return { lat: a.lat, lon: a.lon, retard: a.retardDepart, suivant: i, aQuai: true };
    if (t < b.arrivee) {
      const [lat, lon] = pointSur(trajet(a, b), (t - a.depart) / Math.max(1, b.arrivee - a.depart));
      return { lat, lon, retard: b.retardArrivee, suivant: i + 1, aQuai: false };
    }
  }
  return null;
}

// Position approximative d'un train absent de l'horaire, d'après sa gare d'origine et son heure d'arrivée.
function positionApprochee(train, t) {
  const { origine, arrivee, heure, retard } = train.approche;
  const reste = heure - t; // secondes avant l'arrivée dans la grande gare
  if (reste < -120) return null;
  if (reste <= 0) return { lat: arrivee.lat, lon: arrivee.lon, retard, aQuai: true };
  const chemin = trajet(origine, arrivee);
  const longueur = chemin.cumul.at(-1);
  const parcouru = longueur - (reste / 3600) * (VITESSES[train.type] ?? 60) * 1000;
  if (longueur <= 0 || parcouru < 0) return null; // pas encore parti de sa gare d'origine
  const [lat, lon] = pointSur(chemin, parcouru / longueur);
  return { lat, lon, retard, aQuai: false };
}

function actualiser() {
  const t = Date.now() / 1000;
  suivreHoraire(t);
  const points = [];
  const compte = { surCarte: 0, enRetard: 0, connus: 0, inconnus: 0, approximatifs: 0, lus: 0 };
  for (const train of trains.values()) {
    const avecArrets = train.arrets?.length >= 2;
    if (avecArrets && t >= train.arrets.at(-1).arrivee) {
      terminer(train.id);
      continue;
    }
    if (!avecArrets && train.sansHoraire && t > train.approche.heure + 120) {
      terminer(train.id);
      continue;
    }
    if (train.etat === "lu") compte.lus++;
    const ici = avecArrets ? position(train.arrets, t) : train.approche ? positionApprochee(train, t) : null;
    train.ici = ici;
    if (!ici) {
      if (train === selection) deselectionner();
      continue;
    }
    const inconnu = train.etat === "prevu";
    const provisoire = inconnu || train.etat === "approche";
    compte.surCarte++;
    if (inconnu) compte.inconnus++;
    else compte.connus++;
    if (train.etat === "approche") compte.approximatifs++;
    if (!inconnu && ici.retard >= RETARD_COMPTE) compte.enRetard++;
    points.push({
      type: "Feature",
      geometry: { type: "Point", coordinates: [ici.lon, ici.lat] },
      properties: {
        id: train.id,
        couleur: inconnu ? couleurs.inconnu : couleurRetard(ici.retard),
        provisoire: provisoire ? 1 : 0,
        choisi: train === selection ? 1 : 0,
        ordre: train === selection ? 2 : provisoire ? 0 : 1,
      },
    });
  }
  donneesTrains = { type: "FeatureCollection", features: points };
  carte.getSource("trains")?.setData(donneesTrains);
  majPanneau(compte);
  if (selection?.ici) afficherDetail(selection);
}

// --- Panneau -------------------------------------------------------------------

function ecrire(id, texte) {
  const noeud = $(id);
  const valeur = String(texte);
  if (noeud.textContent !== valeur) noeud.textContent = valeur;
}

function majPanneau({ surCarte, enRetard, connus, inconnus, approximatifs, lus }) {
  ecrire("nb-trains", surCarte);
  ecrire("nb-retard", enRetard);
  const total = trains.size;
  let message = "";
  let progression = null;
  if (sourceHoraire) {
    // Avec l'horaire officiel, tous les trains sont là : on suit l'arrivée de leurs retards.
    if (surCarte === 0) {
      message = "Aucun train en circulation pour le moment.";
    } else if (inconnus >= 5 || (!rechercheFaite && inconnus > 0)) {
      message = `Retards reçus : ${connus} sur ${surCarte} trains`;
      progression = connus / surCarte;
    }
  } else if (total === 0) {
    message = rechercheFaite ? "Aucun train en circulation pour le moment." : `Recherche des trains dans ${PIVOTS.size} gares…`;
    if (!rechercheFaite) progression = 0;
  } else if (total - lus >= 5 || (!rechercheFaite && lus < total)) {
    message = `Horaires lus : ${lus} sur ${total} trains`;
    progression = lus / total;
  } else if (surCarte === 0) {
    message = "Aucun train en circulation pour le moment.";
  }
  $("chargement").hidden = !message;
  ecrire("etat", message);
  $("barre-cadre").hidden = progression === null;
  if (progression !== null) $("barre").style.width = `${Math.max(4, Math.round(progression * 100))}%`;
  $("legende-inconnu").hidden = inconnus === 0;
  $("legende-approx").hidden = approximatifs === 0;
  // iRail renvoie souvent des erreurs isolées aux heures chargées : on ne prévient que s'il ne répond plus du tout.
  $("alerte").hidden = echecs < 5 || Date.now() - derniereReponse < SILENCE_ALERTE_MS;
  ecrire("maj", derniereReponse ? `Données reçues à ${formatSecondes.format(derniereReponse)}.` : "");
}

function element(balise, classe, texte) {
  const noeud = document.createElement(balise);
  if (classe) noeud.className = classe;
  noeud.textContent = texte;
  return noeud;
}

function pastille(retard, inconnu = false) {
  const noeud = element("span", "pastille", inconnu ? "retard inconnu" : retard < 60 ? "À l'heure" : `+${Math.round(retard / 60)} min`);
  const point = element("i", "point", "");
  point.style.setProperty("--c", inconnu ? couleurs.inconnu : couleurRetard(retard));
  noeud.prepend(point);
  return noeud;
}

function libelle(train) {
  if (train.arrets?.length >= 2) return `${train.nom} → ${train.arrets.at(-1).gare}`;
  return train.approche ? `${train.nom} · depuis ${train.approche.origine.gare}` : train.nom;
}

function ligneArret(arret, i, ici, prochain, saut) {
  const quitte = i < ici.suivant;
  const enGare = i === ici.suivant && ici.aQuai;
  const instant = quitte || enGare ? arret.depart : arret.arrivee;
  const retard = quitte || enGare ? arret.retardDepart : arret.retardArrivee;
  const ligne = document.createElement("li");
  if (quitte) ligne.classList.add("passe");
  if (enGare) ligne.classList.add("ici");
  else if (i === prochain) ligne.classList.add("suivant");
  if (saut) ligne.classList.add("saut");
  const rail = element("span", "rail", "");
  rail.setAttribute("aria-hidden", "true");
  const infos = element("span", "infos", arret.voie ? `voie ${arret.voie}` : "");
  if (retard >= 60) infos.append(pastille(retard));
  ligne.append(element("time", "", formatHeure.format(instant * 1000)), rail, element("span", "gare", arret.gare), infos);
  return ligne;
}

function afficherDetail(train) {
  const ici = train.ici;
  const cle = `${train.id}|${train.etat}|${train.version}|${ici.suivant}|${ici.aQuai}|${Math.round(ici.retard / 60)}|${train.sansHoraire}`;
  if (cle === detailCle) return;
  const nouveauTrace = !detailCle.startsWith(`${train.id}|${train.etat}|${train.version}|`);
  detailCle = cle;
  if (nouveauTrace) tracer();
  $("d-choix").hidden = true;
  $("d-departs").hidden = true;
  ecrire("d-nom", train.nom);
  if (train.etat === "approche") {
    const { origine, arrivee, heure, retard } = train.approche;
    ecrire("d-direction", `depuis ${origine.gare}`);
    $("d-statut").replaceChildren(element("span", "", `Arrivée à ${arrivee.gare} vers ${formatHeure.format(heure * 1000)}`), pastille(retard));
    ecrire("d-remarque", train.sansHoraire
      ? "Position approximative : iRail ne donne pas l'horaire détaillé de ce train."
      : "Position approximative : lecture de l'horaire complet…");
    $("d-remarque").hidden = false;
    $("d-arrets").replaceChildren();
    return;
  }
  const arrets = train.arrets;
  // Les gares où le train passe sans s'arrêter ne figurent pas dans la liste.
  const visibles = arrets.flatMap((a, i) => (a.passage ? [] : [i]));
  let k = visibles.findIndex((i) => i >= ici.suivant);
  if (k < 0) k = visibles.length - 1;
  const prochain = visibles[k];
  ecrire("d-direction", `vers ${arrets.at(-1).gare}`);
  const gare = arrets[prochain].gare;
  const inconnu = train.etat === "prevu";
  $("d-statut").replaceChildren(element("span", "", ici.aQuai ? `À quai à ${gare}` : `En route vers ${gare}`), pastille(ici.retard, inconnu));
  $("d-remarque").hidden = !inconnu;
  if (inconnu) {
    ecrire("d-remarque", train.sansHoraire
      ? "Horaire prévu : iRail ne donne pas le retard de ce train."
      : "Horaire prévu : le retard de ce train arrive dans un instant.");
  }
  const premier = Math.max(0, k - 1);
  const dernier = Math.min(visibles.length - 1, k + 5);
  const lignes = visibles.slice(premier, dernier + 1).map((i) => ligneArret(arrets[i], i, ici, prochain, false));
  if (dernier < visibles.length - 1) lignes.push(ligneArret(arrets[visibles.at(-1)], visibles.at(-1), ici, prochain, true));
  $("d-arrets").replaceChildren(...lignes);
}

// --- Train sélectionné -----------------------------------------------------------

function donneesTrace() {
  const train = selection;
  let arrets;
  let points;
  if (train?.arrets?.length >= 2) {
    arrets = train.arrets;
    points = arrets.slice(1).flatMap((b, i) => trajet(arrets[i], b).points);
  } else if (train?.approche) {
    arrets = [train.approche.origine, train.approche.arrivee];
    points = trajet(arrets[0], arrets[1]).points;
  } else {
    return VIDE;
  }
  const approx = train.etat === "approche" ? 1 : 0;
  return {
    type: "FeatureCollection",
    features: [
      { type: "Feature", geometry: { type: "LineString", coordinates: points.map(([lat, lon]) => [lon, lat]) }, properties: { approx } },
      ...arrets.filter((a) => !a.passage).map((a) => ({ type: "Feature", geometry: { type: "Point", coordinates: [a.lon, a.lat] }, properties: { approx } })),
    ],
  };
}

function tracer() {
  carte.getSource("trace")?.setData(donneesTrace());
}

function selectionner(train) {
  if (!train) return;
  infobulle?.remove();
  fermerGare();
  selection = train;
  detailCle = "";
  $("detail").hidden = false;
  $("detail").scrollTop = 0;
  if (train.etat === "approche" || train.etat === "prevu") lireVite(train); // son retard passe devant
  actualiser();
  tracer();
  if (train.ici) degager(train.ici);
}

function deselectionner() {
  $("detail").hidden = true; // ferme aussi la liste de choix et les départs d'une gare
  fermerGare();
  if (!selection) return;
  selection = null;
  detailCle = "";
  carte.getSource("trace")?.setData(VIDE);
}

// --- Départs d'une gare --------------------------------------------------------

const donneesGareChoisie = () => (gareChoisie
  ? { type: "Feature", geometry: { type: "Point", coordinates: [gareChoisie.lon, gareChoisie.lat] }, properties: {} }
  : VIDE);

function fermerGare() {
  if (!gareChoisie) return;
  gareChoisie = null;
  carte.getSource("gare-choisie")?.setData(VIDE);
}

function ouvrirGare(gare) {
  deselectionner();
  infobulle?.remove();
  gareChoisie = { ...gare, departs: null, moment: 0, erreur: false };
  carte.getSource("gare-choisie")?.setData(donneesGareChoisie());
  afficherGare();
  $("detail").hidden = false;
  $("detail").scrollTop = 0;
  lireDeparts();
  degager(gare);
}

// Tableau des départs (iRail), en tête de file : il s'affiche dans la seconde.
function lireDeparts() {
  const gare = gareChoisie;
  if (!gare || gare.enLecture) return;
  gare.enLecture = true;
  ajouterTache(-2, async () => {
    try {
      const tableau = await lireJson(`/liveboard/?id=BE.NMBS.${gare.id}&arrdep=departure`);
      gare.departs = tableau.departures?.departure ?? [];
      gare.erreur = false;
      gare.moment = Date.now();
    } catch (erreur) {
      gare.erreur = true;
      gare.moment = Date.now() - 45 * 1000; // nouvel essai dans 15 s
      throw erreur;
    } finally {
      gare.enLecture = false;
      if (gareChoisie === gare) {
        const premiereFois = !gare.affichee && gare.departs;
        afficherGare();
        if (premiereFois) {
          gare.affichee = true;
          degager(gare); // la liste agrandit la fiche : la gare ne doit pas passer dessous
        }
      }
    }
  });
}

function afficherGare() {
  const gare = gareChoisie;
  ecrire("d-nom", gare.nom);
  ecrire("d-direction", gare.departs && !gare.erreur ? `Prochains départs · mis à jour à ${formatHeure.format(gare.moment)}` : "Prochains départs");
  $("d-statut").replaceChildren();
  $("d-choix").hidden = true;
  $("d-arrets").replaceChildren();
  let remarque = "";
  if (!gare.departs) {
    remarque = gare.erreur
      ? "Les départs de cette gare ne sont pas disponibles pour le moment. Nouvel essai dans un instant."
      : "Chargement des départs…";
  } else if (gare.departs.length === 0) {
    remarque = "Aucun départ dans l'heure.";
  }
  ecrire("d-remarque", remarque);
  $("d-remarque").hidden = !remarque;
  $("d-departs").replaceChildren(...(gare.departs ?? []).slice(0, 20).map(ligneDepart));
  $("d-departs").hidden = !gare.departs?.length;
}

function ligneDepart(depart) {
  const numero = depart.vehicleinfo?.number || depart.vehicle?.match(/\d+$/)?.[0];
  const heure = nombre(depart.time);
  const train = numero ? trouver(numero, heure) : null;
  const surLaCarte = Boolean(train?.ici);
  const supprime = depart.canceled === "1";
  const ligne = document.createElement("li");
  if (supprime) ligne.classList.add("supprime");
  if (depart.left === "1") ligne.classList.add("parti");
  // Un départ dont le train roule déjà s'ouvre sur la carte.
  const contenu = element(surLaCarte ? "button" : "div", "depart", "");
  if (surLaCarte) {
    contenu.type = "button";
    contenu.addEventListener("click", () => selectionner(train));
  }
  const nomTrain = depart.vehicleinfo?.shortname || "";
  const infos = element("span", "infos", "");
  if (depart.platform && depart.platform !== "?") {
    const modifiee = depart.platforminfo?.normal === "0";
    const voie = element("span", modifiee ? "voie modifiee" : "voie", `voie ${depart.platform}`);
    if (modifiee) voie.title = "Voie modifiée";
    infos.append(voie);
  }
  infos.append(supprime ? element("span", "pastille annule", "Supprimé") : pastille(nombre(depart.delay)));
  contenu.append(
    element("time", "", formatHeure.format(heure * 1000)),
    element("span", "destination", depart.station),
    element("span", "train", surLaCarte ? `${nomTrain} · voir sur la carte ›` : nomTrain),
    infos,
  );
  ligne.append(contenu);
  return ligne;
}

// Les départs affichés sont relus chaque minute.
setInterval(() => {
  if (gareChoisie && !document.hidden && Date.now() - gareChoisie.moment > 60 * 1000) lireDeparts();
}, 5 * 1000);

// Recentre la carte sur un train ou une gare s'il est caché par les fiches
// (sur téléphone : le résumé en haut et la fiche en bas ; sur ordinateur : la colonne de gauche).
function degager({ lat, lon }) {
  const p = carte.project([lon, lat]);
  if (petitEcran.matches) {
    const haut = $("panneau").getBoundingClientRect().bottom;
    const bas = $("detail").getBoundingClientRect().top; // mesure la fiche telle qu'elle vient d'être remplie
    if (p.y > haut + 24 && p.y < bas - 24) return;
    carte.easeTo({ center: [lon, lat], offset: [0, (haut + bas - carte.getContainer().clientHeight) / 2], duration: 500 });
  } else {
    const gauche = document.querySelector(".interface").getBoundingClientRect().right;
    if (p.x > gauche + 24) return;
    carte.easeTo({ center: [lon, lat], offset: [gauche / 2, 0], duration: 500 });
  }
}

// Plusieurs trains au même endroit (souvent en gare) : la fiche propose de choisir, la gare puis les trains les plus proches.
function proposerChoix(ids, gare) {
  deselectionner();
  infobulle?.remove();
  const boutons = [];
  if (gare) {
    const bouton = element("button", "", "");
    bouton.type = "button";
    const de = /^[aeiouyàâéèêëîïôûü]/i.test(gare.nom) ? "d'" : "de "; // « d'Ottignies », « de Namur »
    bouton.append(element("i", "point gare", ""), element("span", "", `Départs ${de}${gare.nom}`));
    bouton.addEventListener("click", () => ouvrirGare(gare));
    boutons.push(bouton);
  }
  for (const id of ids.slice(0, 12)) {
    const train = trains.get(id);
    if (!train) continue;
    const bouton = element("button", "", "");
    bouton.type = "button";
    const point = element("i", "point", "");
    point.style.setProperty("--c", train.etat === "prevu" ? couleurs.inconnu : couleurRetard(train.ici?.retard ?? 0));
    bouton.append(point, element("span", "", libelle(train)));
    bouton.addEventListener("click", () => selectionner(train));
    boutons.push(bouton);
  }
  ecrire("d-nom", ids.length > 1 ? `${ids.length} trains ici` : gare ? gare.nom : "1 train ici");
  ecrire("d-direction", "Que voulez-vous voir ?");
  $("d-statut").replaceChildren();
  $("d-remarque").hidden = true;
  $("d-arrets").replaceChildren();
  $("d-departs").hidden = true;
  $("d-choix").replaceChildren(...boutons);
  $("d-choix").hidden = false;
  $("detail").hidden = false;
  $("detail").scrollTop = 0;
}

// Un toucher ouvre le train ou la gare visés ; s'il y en a plusieurs, la fiche propose de choisir.
carte.on("click", (e) => {
  if (!carte.getLayer("trains") || !COUCHES_GARES.every((c) => carte.getLayer(c))) return;
  const r = petitEcran.matches ? 16 : 8;
  const zone = [[e.point.x - r, e.point.y - r], [e.point.x + r, e.point.y + r]];
  const distance = (f) => {
    const p = carte.project(f.geometry.coordinates);
    return Math.hypot(p.x - e.point.x, p.y - e.point.y);
  };
  const distances = new Map();
  for (const f of carte.queryRenderedFeatures(zone, { layers: ["trains"] })) {
    const d = distance(f);
    if (d < (distances.get(f.properties.id) ?? Infinity)) distances.set(f.properties.id, d);
  }
  const ids = [...distances].sort((a, b) => a[1] - b[1]).map(([id]) => id);
  const gares = carte.queryRenderedFeatures(zone, { layers: COUCHES_GARES }).sort((a, b) => distance(a) - distance(b));
  const gare = gares[0] && {
    id: gares[0].properties.id, nom: gares[0].properties.nom,
    lon: gares[0].geometry.coordinates[0], lat: gares[0].geometry.coordinates[1],
  };
  if (ids.length === 0 && !gare) deselectionner();
  else if (ids.length === 0) ouvrirGare(gare);
  else if (ids.length === 1 && !gare) selectionner(trains.get(ids[0]));
  else proposerChoix(ids, gare);
});

carte.on("mousemove", COUCHES_GARES, (e) => {
  if (!survol.matches || carte.queryRenderedFeatures(e.point, { layers: ["trains"] }).length) return;
  carte.getCanvas().style.cursor = "pointer";
  const contenu = element("div", "", "");
  contenu.append(element("span", "", e.features[0].properties.nom), element("small", "", "voir les départs"));
  infobulle ??= new maplibregl.Popup({ closeButton: false, closeOnClick: false, offset: 12, className: "bulle", maxWidth: "300px" });
  infobulle.setLngLat(e.features[0].geometry.coordinates).setDOMContent(contenu).addTo(carte);
});
carte.on("mouseleave", COUCHES_GARES, () => {
  carte.getCanvas().style.cursor = "";
  infobulle?.remove();
});

carte.on("mousemove", "trains", (e) => {
  const train = trains.get(e.features[0]?.properties.id);
  if (!train || !survol.matches) return;
  carte.getCanvas().style.cursor = "pointer";
  const contenu = element("div", "", "");
  contenu.append(element("span", "", libelle(train)));
  if (train.etat === "approche") contenu.append(element("small", "", "position approximative"));
  else if (train.etat === "prevu") contenu.append(element("small", "", "retard pas encore connu"));
  infobulle ??= new maplibregl.Popup({ closeButton: false, closeOnClick: false, offset: 12, className: "bulle", maxWidth: "300px" });
  infobulle.setLngLat(e.features[0].geometry.coordinates).setDOMContent(contenu).addTo(carte);
});
carte.on("mouseleave", "trains", () => {
  carte.getCanvas().style.cursor = "";
  infobulle?.remove();
});

$("d-fermer").addEventListener("click", deselectionner);
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") deselectionner();
});
document.addEventListener("visibilitychange", () => {
  if (document.hidden) memoriser();
  else chercherTrains();
});
window.addEventListener("pagehide", memoriser);

// --- Démarrage ---------------------------------------------------------------

restaurer();
const horairePret = chargerJour(jourBruxelles(Date.now()));
horairePret.then(actualiser);
chercherTrains();
traiterFile(horairePret);
setInterval(chercherTrains, RECHERCHE_MS);
setInterval(memoriser, 30 * 1000);
// Le fichier du lendemain est chargé deux heures avant minuit, pour les trains de nuit et du petit matin.
setInterval(() => chargerJour(jourBruxelles(Date.now() + 2 * 3600 * 1000)), 5 * 60 * 1000);
setInterval(() => {
  if (!document.hidden) actualiser();
}, 250);
actualiser();
