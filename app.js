"use strict";
/* Trains SNCB en direct sur une carte de Belgique.
 *
 * Les trains SNCB ne publient pas de position GPS. La carte lit d'abord les tableaux
 * des arrivées des grandes gares (API iRail) : chaque train y figure avec sa gare
 * d'origine et son heure d'arrivée, ce qui suffit à le placer tout de suite, de façon
 * approximative, sur les voies. Elle lit ensuite l'horaire complet de chaque train,
 * un par un : le train passe alors à une position précise, recalculée quatre fois par
 * seconde le long des voies Infrabel.
 */

const API = "https://api.irail.be/v1";
const ECART_REQUETES_MS = 350;            // une requête lancée toutes les 350 ms : ≈ 2,9/s, sous la limite d'iRail (3/s)
const SIMULTANEES = 3;                    // requêtes en cours en même temps, pour ne pas attendre chaque réponse
const RECHERCHE_MS = 10 * 60 * 1000;      // relecture des tableaux des gares
const RELECTURE_MS = 5 * 60 * 1000;       // relecture de l'horaire de chaque train
const OUBLI_MS = 12 * 60 * 60 * 1000;     // un train arrivé n'est plus relu pendant 12 h
const MEMOIRE_MS = 2 * 60 * 60 * 1000;    // horaires gardés pour la visite suivante
const CLE_MEMOIRE = "trains-sncb-memoire";
const RETARD_COMPTE = 6 * 60;             // la SNCB compte un train en retard à partir de 6 min
// Vitesse moyenne arrêts compris (km/h), pour placer un train avant d'avoir lu son horaire.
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
const sombre = matchMedia("(prefers-color-scheme: dark)");
const petitEcran = matchMedia("(max-width: 720px)");
const survol = matchMedia("(hover: hover)"); // souris : bulle au survol ; écran tactile : pas de bulle
const VIDE = { type: "FeatureCollection", features: [] };

const trains = new Map();    // identifiant iRail → train
const termines = new Map();  // identifiant iRail → moment de l'arrivée au terminus
const file = [];             // requêtes en attente : tas de [priorité, tâche]
let enCours = 0;
let tableauxEnAttente = 0;
let arriveesEnAttente = 0;
let rechercheFaite = false;  // les tableaux des arrivées ont été lus au moins une fois
let echecs = 0;
let derniereReponse = 0;
let selection = null;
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
    contour: jeton("--contour"), accent: jeton("--accent"), panneau: jeton("--panneau"),
    texte: jeton("--texte"), voie: jeton("--voie"),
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

const carte = new maplibregl.Map({
  container: "carte",
  style: styleCarte(),
  bounds: [[2.54, 49.5], [6.4, 51.5]],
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
carte.addControl(new maplibregl.AttributionControl({
  compact: true,
  customAttribution: 'Voies <a href="https://opendata.infrabel.be">Infrabel</a> · trains <a href="https://irail.be">iRail</a>',
}), "bottom-right");

const GARES_CARTE = {
  type: "FeatureCollection",
  features: (window.GARES_CARTE ?? []).map(([numero, nom, lon, lat]) => ({
    type: "Feature",
    geometry: { type: "Point", coordinates: [lon, lat] },
    properties: { nom, pivot: PIVOTS.has(numero) ? 1 : 0 },
  })),
};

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
  carte.addLayer({
    id: "gares", type: "circle", source: "gares", minzoom: 9,
    paint: {
      "circle-color": couleurs.panneau,
      "circle-stroke-color": couleurs.voie,
      "circle-radius": ["interpolate", ["linear"], ["zoom"], 9, 2, 13, 4, 16, 6],
      "circle-stroke-width": ["interpolate", ["linear"], ["zoom"], 9, 1, 14, 1.6],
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
      "circle-opacity": ["case", ["==", ["get", "provisoire"], 1], 0.45, 1],
      "circle-stroke-color": couleurs.contour,
      "circle-stroke-opacity": ["case", ["==", ["get", "provisoire"], 1], 0.6, 1],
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

// --- Requêtes iRail : jamais plus de 3 lancées par seconde ------------------

function ajouterTache(priorite, tache) {
  ajouter(file, [priorite, tache]);
}

async function traiterFile() {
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
    // Les arrivées d'abord : elles donnent la gare d'origine, donc une position approximative immédiate.
    ajouterTache(i, () => lireTableau(gare, "arrival"));
    // Les départs ensuite, pour les trains qui partent d'une grande gare vers un petit terminus.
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
      const id = passage.vehicle;
      if (passage.canceled === "1" || trains.has(id) || Date.now() - (termines.get(id) ?? 0) < OUBLI_MS) continue;
      const heure = nombre(passage.time) + nombre(passage.delay);
      trains.set(id, {
        id,
        nom: passage.vehicleinfo?.shortname || id,
        type: (passage.vehicleinfo?.type || "").replace(/\d+$/, ""),
        arrets: [],
        version: 0,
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

async function lireTrain(id) {
  const train = trains.get(id);
  if (!train) return;
  let prochaine = RELECTURE_MS;
  try {
    const donnees = await lireJson(`/vehicle/?id=${encodeURIComponent(id)}`);
    train.nom = donnees.vehicleinfo?.shortname || train.nom;
    train.type ||= (donnees.vehicleinfo?.type || "").replace(/\d+$/, "");
    train.arrets = (donnees.stops?.stop ?? [])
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
    train.version++;
    train.lu = Date.now();
    train.approche = null;
    const arrets = train.arrets;
    if (arrets.length < 2 || Date.now() / 1000 >= arrets.at(-1).arrivee) return terminer(id);
    // Un train pas encore parti est relu juste avant son départ, pas toutes les 5 minutes.
    prochaine = Math.max(RELECTURE_MS, (arrets[0].depart - 90) * 1000 - Date.now());
  } catch (erreur) {
    if (erreur.statut === 404) {
      // iRail ignore l'horaire de certains trains internationaux : on garde leur position approximative.
      if (train.approche) train.sansHoraire = true;
      else terminer(id);
      return;
    }
    if (train.version === 0) prochaine = 20 * 1000; // première lecture ratée : on réessaie vite
    throw erreur;
  } finally {
    if (trains.has(id) && !train.sansHoraire) {
      setTimeout(() => ajouterTache(NIVEAU_RELECTURE + Date.now(), () => lireTrain(id)), prochaine);
    }
  }
}

function terminer(id) {
  if (selection?.id === id) deselectionner();
  trains.delete(id);
  termines.set(id, Date.now());
}

// --- Mémoire : les horaires déjà lus s'affichent tout de suite à la visite suivante ----

function memoriser() {
  try {
    const maintenant = Date.now() / 1000;
    const liste = [];
    for (const t of trains.values()) {
      if (t.version === 0 || t.arrets.at(-1).arrivee <= maintenant) continue;
      liste.push([t.id, t.nom, t.type, t.lu, t.arrets.map((a) => [a.gare, a.lat, a.lon, a.arrivee, a.depart, a.retardArrivee, a.retardDepart, a.voie])]);
    }
    localStorage.setItem(CLE_MEMOIRE, JSON.stringify({ version: 1, moment: Date.now(), trains: liste }));
  } catch {
    // Stockage indisponible (navigation privée, quota) : la carte s'en passe.
  }
}

function restaurer() {
  try {
    const memoire = JSON.parse(localStorage.getItem(CLE_MEMOIRE) || "null");
    if (memoire?.version !== 1 || Date.now() - memoire.moment > MEMOIRE_MS) return;
    const maintenant = Date.now() / 1000;
    for (const [id, nom, type, lu, arrets] of memoire.trains) {
      if (arrets.at(-1)[3] <= maintenant) continue;
      trains.set(id, {
        id, nom, type, lu, version: 1, approche: null,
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

// Position précise, d'après l'horaire complet du train.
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

// Position approximative, d'après la gare d'origine et l'heure d'arrivée dans une grande gare.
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
  const points = [];
  let enRetard = 0;
  let lus = 0;
  let approximatifs = 0;
  for (const train of trains.values()) {
    if (train.version > 0) {
      lus++;
      if (t >= train.arrets.at(-1).arrivee) {
        terminer(train.id);
        continue;
      }
    } else if (train.sansHoraire && t > train.approche.heure + 120) {
      terminer(train.id);
      continue;
    }
    const ici = train.version > 0 ? position(train.arrets, t) : train.approche ? positionApprochee(train, t) : null;
    train.ici = ici;
    if (!ici) {
      if (train === selection) deselectionner();
      continue;
    }
    const provisoire = train.version === 0;
    if (provisoire) approximatifs++;
    if (ici.retard >= RETARD_COMPTE) enRetard++;
    points.push({
      type: "Feature",
      geometry: { type: "Point", coordinates: [ici.lon, ici.lat] },
      properties: {
        id: train.id,
        couleur: couleurRetard(ici.retard),
        provisoire: provisoire ? 1 : 0,
        choisi: train === selection ? 1 : 0,
        ordre: train === selection ? 2 : provisoire ? 0 : 1,
      },
    });
  }
  donneesTrains = { type: "FeatureCollection", features: points };
  carte.getSource("trains")?.setData(donneesTrains);
  majPanneau(points.length, enRetard, lus, approximatifs);
  if (selection?.ici) afficherDetail(selection);
}

// --- Panneau -------------------------------------------------------------------

function ecrire(id, texte) {
  const noeud = $(id);
  const valeur = String(texte);
  if (noeud.textContent !== valeur) noeud.textContent = valeur;
}

function majPanneau(surCarte, enRetard, lus, approximatifs) {
  ecrire("nb-trains", surCarte);
  ecrire("nb-retard", enRetard);
  const total = trains.size;
  let message = "";
  let progression = null;
  if (total === 0) {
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
  $("legende-approx").hidden = approximatifs === 0;
  $("alerte").hidden = echecs < 5; // iRail renvoie parfois une erreur isolée : on n'alerte qu'au-delà
  ecrire("maj", derniereReponse ? `Données reçues à ${formatSecondes.format(derniereReponse)}.` : "");
}

function element(balise, classe, texte) {
  const noeud = document.createElement(balise);
  if (classe) noeud.className = classe;
  noeud.textContent = texte;
  return noeud;
}

function pastille(retard) {
  const noeud = element("span", "pastille", retard < 60 ? "À l'heure" : `+${Math.round(retard / 60)} min`);
  const point = element("i", "point", "");
  point.style.setProperty("--c", couleurRetard(retard));
  noeud.prepend(point);
  return noeud;
}

function libelle(train) {
  if (train.version > 0) return `${train.nom} → ${train.arrets.at(-1).gare}`;
  return train.approche ? `${train.nom} · depuis ${train.approche.origine.gare}` : train.nom;
}

function ligneArret(arret, i, ici, saut) {
  const quitte = i < ici.suivant;
  const enGare = i === ici.suivant && ici.aQuai;
  const instant = quitte || enGare ? arret.depart : arret.arrivee;
  const retard = quitte || enGare ? arret.retardDepart : arret.retardArrivee;
  const ligne = document.createElement("li");
  if (quitte) ligne.classList.add("passe");
  if (enGare) ligne.classList.add("ici");
  else if (i === ici.suivant) ligne.classList.add("suivant");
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
  const cle = `${train.id}|${train.version}|${ici.suivant}|${ici.aQuai}|${Math.round(ici.retard / 60)}|${train.sansHoraire}`;
  if (cle === detailCle) return;
  const nouveauTrace = !detailCle.startsWith(`${train.id}|${train.version}|`);
  detailCle = cle;
  if (nouveauTrace) tracer();
  $("d-choix").hidden = true;
  ecrire("d-nom", train.nom);
  if (train.version === 0) {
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
  const gare = arrets[ici.suivant].gare;
  ecrire("d-direction", `vers ${arrets.at(-1).gare}`);
  $("d-statut").replaceChildren(element("span", "", ici.aQuai ? `À quai à ${gare}` : `En route vers ${gare}`), pastille(ici.retard));
  $("d-remarque").hidden = true;
  const premier = Math.max(0, ici.suivant - 1);
  const dernier = Math.min(arrets.length - 1, ici.suivant + 5);
  const lignes = [];
  for (let i = premier; i <= dernier; i++) lignes.push(ligneArret(arrets[i], i, ici, false));
  if (dernier < arrets.length - 1) lignes.push(ligneArret(arrets.at(-1), arrets.length - 1, ici, true));
  $("d-arrets").replaceChildren(...lignes);
}

// --- Train sélectionné -----------------------------------------------------------

function donneesTrace() {
  const train = selection;
  let arrets;
  let points;
  if (train?.version > 0) {
    arrets = train.arrets;
    points = arrets.slice(1).flatMap((b, i) => trajet(arrets[i], b).points);
  } else if (train?.approche) {
    arrets = [train.approche.origine, train.approche.arrivee];
    points = trajet(arrets[0], arrets[1]).points;
  } else {
    return VIDE;
  }
  const approx = train.version > 0 ? 0 : 1;
  return {
    type: "FeatureCollection",
    features: [
      { type: "Feature", geometry: { type: "LineString", coordinates: points.map(([lat, lon]) => [lon, lat]) }, properties: { approx } },
      ...arrets.map((a) => ({ type: "Feature", geometry: { type: "Point", coordinates: [a.lon, a.lat] }, properties: { approx } })),
    ],
  };
}

function tracer() {
  carte.getSource("trace")?.setData(donneesTrace());
}

function selectionner(train) {
  if (!train) return;
  infobulle?.remove();
  selection = train;
  detailCle = "";
  $("detail").hidden = false;
  $("detail").scrollTop = 0;
  if (train.version === 0 && !train.sansHoraire && !train.prioritaire) {
    train.prioritaire = true;
    ajouterTache(-1, () => lireTrain(train.id)); // son horaire complet passe devant
  }
  actualiser();
  tracer();
  if (petitEcran.matches && train.ici) degager(train.ici);
}

function deselectionner() {
  $("detail").hidden = true; // ferme aussi la liste de choix
  if (!selection) return;
  selection = null;
  detailCle = "";
  carte.getSource("trace")?.setData(VIDE);
}

// Sur téléphone, recentre le train s'il est caché par le résumé ou par la fiche.
function degager({ lat, lon }) {
  requestAnimationFrame(() => {
    const haut = $("panneau").getBoundingClientRect().bottom;
    const bas = $("detail").getBoundingClientRect().top;
    const y = carte.project([lon, lat]).y;
    if (y > haut + 24 && y < bas - 24) return;
    carte.easeTo({ center: [lon, lat], offset: [0, (haut + bas - carte.getContainer().clientHeight) / 2], duration: 500 });
  });
}

// Plusieurs trains au même endroit (souvent en gare) : la fiche propose de choisir, les plus proches d'abord.
function proposerChoix(ids) {
  deselectionner();
  infobulle?.remove();
  const boutons = [];
  for (const id of ids.slice(0, 12)) {
    const train = trains.get(id);
    if (!train) continue;
    const bouton = element("button", "", "");
    bouton.type = "button";
    const point = element("i", "point", "");
    point.style.setProperty("--c", couleurRetard(train.ici?.retard ?? 0));
    bouton.append(point, element("span", "", libelle(train)));
    bouton.addEventListener("click", () => selectionner(train));
    boutons.push(bouton);
  }
  ecrire("d-nom", `${ids.length} trains ici`);
  ecrire("d-direction", "Choisissez un train :");
  $("d-statut").replaceChildren();
  $("d-remarque").hidden = true;
  $("d-arrets").replaceChildren();
  $("d-choix").replaceChildren(...boutons);
  $("d-choix").hidden = false;
  $("detail").hidden = false;
  $("detail").scrollTop = 0;
}

carte.on("click", (e) => {
  if (!carte.getLayer("trains")) return;
  const r = petitEcran.matches ? 16 : 8;
  const distances = new Map();
  for (const f of carte.queryRenderedFeatures([[e.point.x - r, e.point.y - r], [e.point.x + r, e.point.y + r]], { layers: ["trains"] })) {
    const p = carte.project(f.geometry.coordinates);
    const d = Math.hypot(p.x - e.point.x, p.y - e.point.y);
    if (d < (distances.get(f.properties.id) ?? Infinity)) distances.set(f.properties.id, d);
  }
  const ids = [...distances].sort((a, b) => a[1] - b[1]).map(([id]) => id);
  if (ids.length === 0) deselectionner();
  else if (ids.length === 1) selectionner(trains.get(ids[0]));
  else proposerChoix(ids);
});

carte.on("mousemove", "trains", (e) => {
  const train = trains.get(e.features[0]?.properties.id);
  if (!train || !survol.matches) return;
  carte.getCanvas().style.cursor = "pointer";
  const contenu = element("div", "", "");
  contenu.append(element("span", "", libelle(train)));
  if (train.version === 0) contenu.append(element("small", "", "position approximative"));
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
chercherTrains();
traiterFile();
setInterval(chercherTrains, RECHERCHE_MS);
setInterval(memoriser, 30 * 1000);
setInterval(() => {
  if (!document.hidden) actualiser();
}, 250);
actualiser();
