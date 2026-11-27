"""Prépare l'horaire officiel SNCB (GTFS) pour la carte : un petit fichier JS par jour.

Source : NMBS-SNCB – Open Data (licence CC BY 4.0), portail data.belgianmobility.io.

Usage : python3 -I horaire_gtfs.py sncb_gtfs.zip dossier_sortie [nombre_de_jours]

Écrit dossier_sortie/AAAA-MM-JJ.js pour hier, aujourd'hui et les jours suivants (22 jours
par défaut), et supprime les fichiers de jours sortis de cette fenêtre.

Chaque fichier contient les trains qui roulent ce jour-là (heure belge), trains partis la
veille et roulant après minuit compris. Format, pour garder le fichier léger :
  gares  : [[numéro UIC, nom, latitude, longitude], ...]
  trains : [[numéro, type, flux], ...] où flux = [gare, heure, arrêt, gare, trajet, arrêt, ...]
           - « heure » : minutes depuis minuit du jour (première gare seulement, peut être négative) ;
           - « trajet » : minutes depuis le départ de la gare précédente ;
           - « arrêt » : minutes à quai, ou -1 quand le train passe sans s'arrêter.
"""
import csv
import io
import json
import os
import re
import sys
import zipfile
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

BRUXELLES = ZoneInfo("Europe/Brussels")
JOURS_SEMAINE = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]

source, dossier = sys.argv[1], sys.argv[2]
nombre_jours = int(sys.argv[3]) if len(sys.argv) > 3 else 22
archive = zipfile.ZipFile(source)


def lire(nom):
    return csv.DictReader(io.TextIOWrapper(archive.open(nom), encoding="utf-8-sig", newline=""))


def secondes(heure):
    h, m, s = map(int, heure.split(":"))
    return h * 3600 + m * 60 + s


def uic(stop_id):
    """« gs:nmbssncb:8814001_5 » ou « gs:nmbssncb:S8814001 » → « 8814001 »."""
    return re.sub(r"\D", "", stop_id.rsplit(":", 1)[-1].split("_")[0])


def minuit(jour):
    return int(datetime(jour.year, jour.month, jour.day, tzinfo=BRUXELLES).timestamp())


def reference(jour):
    """Origine des horaires GTFS d'un jour de service : midi, heure locale, moins 12 heures."""
    return int(datetime(jour.year, jour.month, jour.day, 12, tzinfo=BRUXELLES).timestamp()) - 12 * 3600


version = next(lire("feed_info.txt"))["feed_version"].strip()
premier = datetime.now(BRUXELLES).date() - timedelta(days=1)
jours = [premier + timedelta(days=i) for i in range(nombre_jours)]
jours_service = [premier - timedelta(days=1)] + jours  # la veille du premier jour, pour les trains après minuit
bit = {j.strftime("%Y%m%d"): i for i, j in enumerate(jours_service)}

# Jours de circulation de chaque service, en bits sur jours_service.
masques = {}
for c in lire("calendar.txt"):
    m = 0
    for i, j in enumerate(jours_service):
        texte = j.strftime("%Y%m%d")
        if c["start_date"] <= texte <= c["end_date"] and c[JOURS_SEMAINE[j.weekday()]] == "1":
            m |= 1 << i
    masques[c["service_id"]] = m
for c in lire("calendar_dates.txt"):
    i = bit.get(c["date"])
    if i is not None:
        m = masques.get(c["service_id"], 0)
        masques[c["service_id"]] = m | (1 << i) if c["exception_type"] == "1" else m & ~(1 << i)

routes = {r["route_id"]: r for r in lire("routes.txt")}
trajets = {}
for t in lire("trips.txt"):
    route = routes[t["route_id"]]
    masque = masques.get(t["service_id"], 0)
    if route["route_type"] == "2" and masque:  # trains seulement (les bus de remplacement sont exclus)
        trajets[t["trip_id"]] = (t["trip_short_name"].strip(), route["route_short_name"].strip(), masque)

gares = {}
for s in sorted(lire("stops.txt"), key=lambda s: s["location_type"] != "1"):  # les gares avant les quais
    gares.setdefault(uic(s["stop_id"]), (s["stop_name"].strip(), round(float(s["stop_lat"]), 5), round(float(s["stop_lon"]), 5)))

arrets = {}
for s in lire("stop_times.txt"):
    if s["trip_id"] in trajets:
        arrets.setdefault(s["trip_id"], []).append((
            int(s["stop_sequence"]), uic(s["stop_id"]), secondes(s["arrival_time"]), secondes(s["departure_time"]),
            s["pickup_type"] == "1" and s["drop_off_type"] == "1",
        ))
for liste in arrets.values():
    liste.sort()

os.makedirs(dossier, exist_ok=True)
attendus = set()
for jour in jours:
    origine = minuit(jour)
    lendemain = minuit(jour + timedelta(days=1))
    index_gares, liste_gares, liste_trains, vus = {}, [], [], set()
    for trip_id, (numero, type_train, masque) in trajets.items():
        liste = arrets.get(trip_id, [])
        if len(liste) < 2:
            continue
        for service in (jour - timedelta(days=1), jour):
            if not masque >> bit[service.strftime("%Y%m%d")] & 1:
                continue
            base = reference(service)
            debut, fin = base + liste[0][3], base + liste[-1][2]
            if fin <= origine or debut >= lendemain:
                continue  # ne roule pas ce jour-là
            flux, precedent = [], None
            for k, (_, code, arrivee, depart, passage) in enumerate(liste):
                if code not in index_gares:
                    index_gares[code] = len(liste_gares)
                    nom, lat, lon = gares.get(code, (code, 0, 0))
                    liste_gares.append([code, nom, lat, lon])
                a = (base + arrivee - origine + 30) // 60
                d = (base + depart - origine + 30) // 60
                intermediaire = 0 < k < len(liste) - 1
                flux += [index_gares[code], a if precedent is None else a - precedent, -1 if passage and intermediaire else d - a]
                precedent = a if passage and intermediaire else d
            cle = (numero, type_train, tuple(flux))
            if cle not in vus:
                vus.add(cle)
                liste_trains.append([numero, type_train, flux])
    nom_fichier = f"{jour.isoformat()}.js"
    attendus.add(nom_fichier)
    donnees = {"source": version, "origine": origine, "gares": liste_gares, "trains": liste_trains}
    with open(os.path.join(dossier, nom_fichier), "w", encoding="utf-8") as f:
        f.write(f"// Horaire SNCB du {jour.isoformat()} : NMBS-SNCB – Open Data – {version} (CC BY 4.0), allégé pour la carte.\n")
        f.write(f'(window.HORAIRES ??= {{}})["{jour.isoformat()}"] = ')
        f.write(json.dumps(donnees, separators=(",", ":"), ensure_ascii=False))
        f.write(";\n")
    print(f"{nom_fichier} : {len(liste_trains)} trains, {len(liste_gares)} gares, {os.path.getsize(os.path.join(dossier, nom_fichier)) // 1024} Ko")

for nom in os.listdir(dossier):
    if re.fullmatch(r"\d{4}-\d{2}-\d{2}\.js", nom) and nom not in attendus:
        os.remove(os.path.join(dossier, nom))
        print(f"{nom} : supprimé (hors de la fenêtre)")
