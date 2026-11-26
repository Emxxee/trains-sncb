"use strict";
/* Trains SNCB en direct sur une carte de Belgique.
 *
 * Les trains SNCB ne publient pas de position GPS. La carte trouve les trains en
 * circulation dans les tableaux des grandes gares (API iRail), lit l'horaire de
 * chacun avec ses retards, puis le fait avancer sur les voies Infrabel entre la
 * gare qu'il vient de quitter et la suivante, recalculé chaque seconde.
 */

const API = "https://api.irail.be/v1";
const ECART_REQUETES_MS = 380;            // ≈ 2,6 requêtes/s, sous la limite d'iRail (3/s)
const RECHERCHE_MS = 10 * 60 * 1000;      // relecture des tableaux des gares
const RELECTURE_MS = 5 * 60 * 1000;       // relecture de l'horaire de chaque train
const OUBLI_MS = 12 * 60 * 60 * 1000;     // un train arrivé n'est plus relu pendant 12 h
const RETARD_COMPTE = 6 * 60;             // la SNCB compte un train en retard à partir de 6 min

// Gares dont on lit les départs et les arrivées : presque tous les trains passent par l'une d'elles dans l'heure.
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

const $ = (id) => document.getElementById(id);
const jeton = (nom) => getComputedStyle(document.documentElement).getPropertyValue(nom).trim();
const nombre = (valeur) => Number(valeur) || 0;
const attendre = (ms) => new Promise((fin) => setTimeout(fin, Math.max(0, ms)));
const formatHeure = new Intl.DateTimeFormat("fr-BE", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Brussels" });
const formatSecondes = new Intl.DateTimeFormat("fr-BE", { timeStyle: "medium", timeZone: "Europe/Brussels" });

const trains = new Map();    // identifiant iRail → train
const termines = new Map();  // identifiant iRail → moment de l'arrivée au terminus
const file = [];             // requêtes en attente, les plus urgentes devant
let recherchesEnAttente = 0;
let echecs = 0;
let derniereReponse = 0;
let selection = null;
let trace = null;
let detailCle = "";
const couleurs = {
  ok: jeton("--ok"), leger: jeton("--leger"), moyen: jeton("--moyen"), fort: jeton("--fort"),
  contour: jeton("--contour"), accent: jeton("--accent"), panneau: jeton("--panneau"),
};

// --- Carte ---------------------------------------------------------------

const BELGIQUE = [[49.45, 2.5], [51.55, 6.45]];
const carte = L.map("carte", { zoomControl: false, minZoom: 7, zoomSnap: 0.5, preferCanvas: true });
// Sur grand écran, la Belgique est centrée à droite du panneau.
carte.fitBounds(BELGIQUE, innerWidth > 720 ? { paddingTopLeft: [$("panneau").offsetWidth + 12, 0] } : {});
L.control.zoom({ position: "bottomright", zoomInTitle: "Zoomer", zoomOutTitle: "Dézoomer" }).addTo(carte);

// Fond gris de l'IGN (CartoWeb.be, gratuit pour un usage non commercial) : pays voisins puis Belgique.
const IGN = "https://cartoweb.wmts.ngi.be/1.0.0/{couche}/default_bw/3857/{z}/{y}/{x}.png";
L.tileLayer(IGN, { couche: "crossborder", maxZoom: 9 }).addTo(carte);
L.tileLayer(IGN, {
  couche: "topo",
  bounds: BELGIQUE, // hors de Belgique, ces tuiles n'existent pas
  maxNativeZoom: 17,
  maxZoom: 18,
  attribution: 'Fond © <a href="https://www.ngi.be">IGN</a> CartoWeb.be, © EuroGeographics, © TomTom'
    + ' · voies <a href="https://opendata.infrabel.be">Infrabel</a> · trains <a href="https://irail.be">iRail</a>',
}).addTo(carte);
L.geoJSON(window.VOIES, { interactive: false, style: { color: jeton("--voie"), weight: 1.3, opacity: 0.75 } }).addTo(carte);

carte.createPane("trains").style.zIndex = 450;
const rendu = L.canvas({ pane: "trains", tolerance: 6 });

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

// File de priorité (tas binaire) pour le plus court chemin.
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

// Plus court chemin sur les rails (Dijkstra), abandonné au-delà de `limite` mètres.
function cheminSurVoies(depart, arrivee, limite) {
  const distance = new Map([[depart, 0]]);
  const avant = new Map();
  const tas = [[0, depart]];
  while (tas.length) {
    const [d, n] = retirer(tas);
    if (n === arrivee) break;
    if (d > distance.get(n)) continue;
    const v = reseau.voisins[n];
    for (let i = 0; i < v.length; i += 2) {
      const m = v[i];
      const nd = d + v[i + 1];
      if (nd <= limite && nd < (distance.get(m) ?? Infinity)) {
        distance.set(m, nd);
        avant.set(m, n);
        ajouter(tas, [nd, m]);
      }
    }
  }
  if (depart !== arrivee && !avant.has(arrivee)) return null;
  const noeuds = [arrivee];
  while (noeuds.at(-1) !== depart) noeuds.push(avant.get(noeuds.at(-1)));
  return noeuds.reverse();
}

// Tracé entre deux arrêts : par les voies si possible, sinon en ligne droite (hors de Belgique).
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

function couleurRetard(secondes) {
  if (secondes < 120) return couleurs.ok;
  if (secondes < 360) return couleurs.leger;
  if (secondes <= 900) return couleurs.moyen;
  return couleurs.fort;
}

function rayon(train) {
  const zoom = carte.getZoom();
  return (zoom < 9 ? 3.5 : zoom < 11 ? 5 : 6.5) + (train === selection ? 2.5 : 0);
}

// --- Requêtes iRail : une à la fois, jamais plus de 3 par seconde ----------

async function traiterFile() {
  for (;;) {
    if (document.hidden || file.length === 0) {
      await attendre(500);
      continue;
    }
    const debut = performance.now();
    try {
      await file.shift()();
      echecs = 0;
      derniereReponse = Date.now();
    } catch (erreur) {
      echecs++;
      console.warn(erreur);
    }
    await attendre(ECART_REQUETES_MS - (performance.now() - debut));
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
  if (recherchesEnAttente > 0 || document.hidden) return;
  for (const id of Object.values(GARES)) {
    for (const sens of ["departure", "arrival"]) {
      recherchesEnAttente++;
      file.push(async () => {
        recherchesEnAttente--;
        const tableau = await lireJson(`/liveboard/?id=BE.NMBS.${id}&arrdep=${sens}`);
        const passages = sens === "departure" ? tableau.departures?.departure : tableau.arrivals?.arrival;
        for (const passage of passages ?? []) {
          const vehicule = passage.vehicle;
          if (passage.canceled === "1" || trains.has(vehicule)) continue;
          if (Date.now() - (termines.get(vehicule) ?? 0) < OUBLI_MS) continue;
          trains.set(vehicule, { id: vehicule, nom: passage.vehicleinfo?.shortname || vehicule, arrets: [], version: 0 });
          file.unshift(() => lireTrain(vehicule));
        }
      });
    }
  }
}

async function lireTrain(id) {
  const train = trains.get(id);
  if (!train) return;
  let prochaine = RELECTURE_MS;
  try {
    const donnees = await lireJson(`/vehicle/?id=${encodeURIComponent(id)}`);
    train.nom = donnees.vehicleinfo?.shortname || train.nom;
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
    const arrets = train.arrets;
    if (arrets.length < 2 || Date.now() / 1000 >= arrets.at(-1).arrivee) return terminer(id);
    // Un train pas encore parti est relu juste avant son départ, pas toutes les 5 minutes.
    prochaine = Math.max(RELECTURE_MS, (arrets[0].depart - 90) * 1000 - Date.now());
  } catch (erreur) {
    if (erreur.statut === 404) return terminer(id); // train inconnu d'iRail
    if (train.version === 0) prochaine = 20 * 1000; // première lecture ratée : on réessaie vite
    throw erreur;
  } finally {
    if (trains.has(id)) setTimeout(() => file.push(() => lireTrain(id)), prochaine);
  }
}

function terminer(id) {
  const train = trains.get(id);
  if (train === selection) deselectionner();
  train?.marqueur?.remove();
  trains.delete(id);
  termines.set(id, Date.now());
}

// --- Position estimée -------------------------------------------------------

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

function actualiser() {
  const maintenant = Date.now() / 1000;
  let surCarte = 0;
  let enRetard = 0;
  let lus = 0;
  for (const train of trains.values()) {
    if (train.version === 0) continue;
    lus++;
    if (maintenant >= train.arrets.at(-1).arrivee) {
      terminer(train.id);
      continue;
    }
    const ici = position(train.arrets, maintenant);
    train.ici = ici;
    if (!ici) {
      if (train === selection) deselectionner();
      train.marqueur?.remove();
      train.marqueur = null;
      continue;
    }
    surCarte++;
    if (ici.retard >= RETARD_COMPTE) enRetard++;
    const couleur = couleurRetard(ici.retard);
    if (!train.marqueur) {
      train.marqueur = L.circleMarker([ici.lat, ici.lon], {
        renderer: rendu, radius: rayon(train), weight: 1.5, color: couleurs.contour,
        fillColor: couleur, fillOpacity: 1, bubblingMouseEvents: false,
      })
        .bindTooltip(() => element("span", "", `${train.nom} → ${train.arrets.at(-1).gare}`), {
          direction: "top", offset: [0, -4], className: "infobulle",
        })
        .on("click", () => selectionner(train))
        .addTo(carte);
      train.couleur = couleur;
    } else {
      train.marqueur.setLatLng([ici.lat, ici.lon]);
      if (train.couleur !== couleur) {
        train.marqueur.setStyle({ fillColor: couleur });
        train.couleur = couleur;
      }
    }
  }

  $("nb-trains").textContent = surCarte;
  $("nb-retard").textContent = enRetard;
  const connus = trains.size;
  const enLecture = connus === 0 || lus < connus;
  $("chargement").hidden = !enLecture;
  if (enLecture) {
    $("etat").textContent = connus === 0
      ? `Recherche des trains dans ${Object.keys(GARES).length} gares…`
      : `Lecture des horaires : ${lus} sur ${connus} trains`;
    $("barre").style.width = `${connus ? Math.max(4, (100 * lus) / connus) : 4}%`;
  }
  $("alerte").hidden = echecs < 5; // iRail renvoie parfois une erreur isolée : on n'alerte qu'au-delà
  $("maj").textContent = derniereReponse ? `Données reçues à ${formatSecondes.format(derniereReponse)}.` : "";
  if (selection?.ici) afficherDetail(selection, selection.ici);
}

// --- Train sélectionné ------------------------------------------------------

function element(balise, classe, texte) {
  const noeud = document.createElement(balise);
  if (classe) noeud.className = classe;
  noeud.textContent = texte;
  return noeud;
}

function pastille(retard) {
  const noeud = element("span", "pastille", retard < 60 ? "À l'heure" : `+${Math.round(retard / 60)} min`);
  const point = document.createElement("i");
  point.style.setProperty("--c", couleurRetard(retard));
  noeud.prepend(point);
  return noeud;
}

function ligneArret(arret, i, ici, saut) {
  const quitte = i < ici.suivant;
  const enGare = i === ici.suivant && ici.aQuai;
  const instant = quitte || enGare ? arret.depart : arret.arrivee;
  const retard = quitte || enGare ? arret.retardDepart : arret.retardArrivee;
  const ligne = document.createElement("li");
  if (quitte) ligne.classList.add("passe");
  if (saut) ligne.classList.add("saut");
  const infos = element("span", "infos", arret.voie ? `voie ${arret.voie}` : "");
  if (retard >= 60) infos.append(pastille(retard));
  ligne.append(element("time", "", formatHeure.format(instant * 1000)), element("span", "gare", arret.gare), infos);
  return ligne;
}

function afficherDetail(train, ici) {
  const cle = `${train.id}|${train.version}|${ici.suivant}|${ici.aQuai}`;
  if (cle === detailCle) return;
  detailCle = cle;
  const arrets = train.arrets;
  $("d-nom").textContent = train.nom;
  $("d-direction").textContent = `vers ${arrets.at(-1).gare}`;
  const gare = arrets[ici.suivant].gare;
  $("d-statut").replaceChildren(element("span", "", ici.aQuai ? `À quai à ${gare}` : `En route vers ${gare}`), pastille(ici.retard));
  const premier = Math.max(0, ici.suivant - 1);
  const dernier = Math.min(arrets.length - 1, ici.suivant + 5);
  const lignes = [];
  for (let i = premier; i <= dernier; i++) lignes.push(ligneArret(arrets[i], i, ici, false));
  if (dernier < arrets.length - 1) lignes.push(ligneArret(arrets.at(-1), arrets.length - 1, ici, true));
  $("d-arrets").replaceChildren(...lignes);
}

function tracer(train) {
  trace?.remove();
  const arrets = train.arrets;
  const parcours = arrets.slice(1).flatMap((b, i) => trajet(arrets[i], b).points);
  trace = L.layerGroup([
    L.polyline(parcours, { color: couleurs.accent, weight: 3, opacity: 0.9, interactive: false }),
    ...arrets.map((a) => L.circleMarker([a.lat, a.lon], {
      radius: 3, weight: 1.5, color: couleurs.accent, fillColor: couleurs.panneau, fillOpacity: 1, interactive: false,
    })),
  ]).addTo(carte);
}

function selectionner(train) {
  const ancien = selection;
  selection = train;
  detailCle = "";
  tracer(train);
  $("detail").hidden = false;
  ancien?.marqueur?.setRadius(rayon(ancien));
  train.marqueur?.setRadius(rayon(train));
  actualiser();
}

function deselectionner() {
  const ancien = selection;
  if (!ancien) return;
  selection = null;
  trace?.remove();
  trace = null;
  $("detail").hidden = true;
  ancien.marqueur?.setRadius(rayon(ancien));
}

// --- Démarrage --------------------------------------------------------------

carte.on("click", deselectionner);
carte.on("zoomend", () => {
  for (const train of trains.values()) train.marqueur?.setRadius(rayon(train));
});
$("d-fermer").addEventListener("click", deselectionner);
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") deselectionner();
});
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) chercherTrains();
});

chercherTrains();
traiterFile();
setInterval(chercherTrains, RECHERCHE_MS);
setInterval(actualiser, 1000);
actualiser();
