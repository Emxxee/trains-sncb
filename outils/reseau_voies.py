"""Construit le réseau ferré de la carte à partir des voies Infrabel.

- simplifie le tracé (Douglas-Peucker) sans toucher aux points utiles ;
- raccorde chaque bout de ligne à la voie qu'il touche (jonctions) ;
- pose chaque gare belge d'iRail sur la voie la plus proche, et relie par un
  raccord invisible les autres voies qui desservent la même gare.

Usage : python3 -I reseau_voies.py geosporen.geojson stations.json sortie.js [dossier_trains]
Avec un dossier de réponses iRail /vehicle, teste les trajets entre arrêts.
"""
import heapq
import json
import math
import os
import sys
from collections import defaultdict

geo_path, gares_path, sortie = sys.argv[1:4]
dossier_trains = sys.argv[4] if len(sys.argv) > 4 else None
TOL_M, JONCTION_M, GARE_M, QUAI_M, CELL = 15.0, 30.0, 400.0, 150.0, 200.0
M = 111_320.0
KX = math.cos(math.radians(50.5))


def vers_xy(lon, lat):
    return (lon * KX * M, lat * M)


def vers_lonlat(x, y):
    return (round(x / (KX * M), 5), round(y / M, 5))


# 1. Voies en service, en mètres
lignes = []
for f in json.load(open(geo_path, encoding="utf-8"))["features"]:
    if (f.get("properties") or {}).get("status") != "In exploitatie":
        continue
    g = f.get("geometry") or {}
    if g.get("type") == "LineString":
        parties = [g["coordinates"]]
    elif g.get("type") == "MultiLineString":
        parties = g["coordinates"]
    else:
        continue
    for partie in parties:
        pts = []
        for p in partie:
            xy = vers_xy(p[0], p[1])
            if not pts or xy != pts[-1]:
                pts.append(xy)
        if len(pts) >= 2:
            lignes.append(pts)

# 2. Grille des segments pour les recherches de proximité
grille = defaultdict(list)
for li, pts in enumerate(lignes):
    for si in range(len(pts) - 1):
        (x1, y1), (x2, y2) = pts[si], pts[si + 1]
        for cx in range(int(min(x1, x2) // CELL), int(max(x1, x2) // CELL) + 1):
            for cy in range(int(min(y1, y2) // CELL), int(max(y1, y2) // CELL) + 1):
                grille[(cx, cy)].append((li, si))


def proches(x, y, rayon, exclure=-1):
    """Point le plus proche de chaque ligne à moins de `rayon` m : {ligne: (d, si, t, qx, qy)}."""
    res = {}
    n = int(rayon // CELL) + 1
    cx0, cy0 = int(x // CELL), int(y // CELL)
    for cx in range(cx0 - n, cx0 + n + 1):
        for cy in range(cy0 - n, cy0 + n + 1):
            for li, si in grille.get((cx, cy), ()):
                if li == exclure:
                    continue
                (x1, y1), (x2, y2) = lignes[li][si], lignes[li][si + 1]
                dx, dy = x2 - x1, y2 - y1
                l2 = dx * dx + dy * dy
                t = 0.0 if l2 == 0 else max(0.0, min(1.0, ((x - x1) * dx + (y - y1) * dy) / l2))
                qx, qy = x1 + t * dx, y1 + t * dy
                d = math.hypot(x - qx, y - qy)
                if d <= rayon and (li not in res or d < res[li][0]):
                    res[li] = (d, si, t, qx, qy)
    return res


# 3. Points à garder et à partager entre lignes (union-find)
parent, coords = {}, {}


def trouver(a):
    parent.setdefault(a, a)
    while parent[a] != a:
        parent[a] = parent[parent[a]]
        a = parent[a]
    return a


def unir(a, b):
    parent[trouver(a)] = trouver(b)


for li, pts in enumerate(lignes):
    coords[2 * li], coords[2 * li + 1] = pts[0], pts[-1]
    trouver(2 * li)
    trouver(2 * li + 1)

insertions = defaultdict(list)  # ligne -> [(segment, t, point)]
prochain_id = [2 * len(lignes)]


def accrocher(li, si, t, qx, qy):
    """Identifiant du point (si, t) de la ligne li, créé au besoin."""
    n = len(lignes[li])
    if t >= 1 - 1e-9:
        si, t = si + 1, 0.0
    if t <= 1e-9:
        t = 0.0
        if si == 0:
            return 2 * li
        if si == n - 1:
            return 2 * li + 1
        qx, qy = lignes[li][si]
    pid = prochain_id[0]
    prochain_id[0] += 1
    coords[pid] = (qx, qy)
    trouver(pid)
    insertions[li].append((si, t, pid))
    return pid


# Jonctions : chaque bout de ligne se raccorde à la voie la plus proche (moins de 30 m)
for li, pts in enumerate(lignes):
    for bout, (x, y) in ((2 * li, pts[0]), (2 * li + 1, pts[-1])):
        cand = proches(x, y, JONCTION_M, exclure=li)
        if cand:
            lj, (d, si, t, qx, qy) = min(cand.items(), key=lambda kv: kv[1][0])
            unir(bout, accrocher(lj, si, t, qx, qy))

# Gares belges : posées sur la voie la plus proche, raccord invisible vers les autres voies du quai
gares = [g for g in json.load(open(gares_path, encoding="utf-8"))["station"] if g["id"].startswith("BE.NMBS.0088")]
raccords, gares_posees, gares_points = [], 0, []
for g in gares:
    x, y = vers_xy(float(g["locationX"]), float(g["locationY"]))
    cand = sorted(proches(x, y, GARE_M).items(), key=lambda kv: kv[1][0])
    if not cand:
        continue
    gares_posees += 1
    li, (d, si, t, qx, qy) = cand[0]
    principal = accrocher(li, si, t, qx, qy)
    gares_points.append((g["id"][len("BE.NMBS."):], g["name"], principal))
    for lj, (dj, sj, tj, qxj, qyj) in cand[1:]:
        if dj <= d + QUAI_M:
            raccords.append((principal, accrocher(lj, sj, tj, qxj, qyj)))

# Plusieurs points sur le même sommet n'en font qu'un
for li, liste in insertions.items():
    par_sommet = defaultdict(list)
    for si, t, pid in liste:
        if t == 0.0:
            par_sommet[si].append(pid)
    for pids in par_sommet.values():
        for p in pids[1:]:
            unir(p, pids[0])

groupes = defaultdict(list)
for pid in list(parent):
    groupes[trouver(pid)].append(coords[pid])
rep = {r: (sum(p[0] for p in m) / len(m), sum(p[1] for p in m) / len(m)) for r, m in groupes.items()}


def simplifier(seq):
    """Douglas-Peucker entre deux points gardés ; seq = [(x, y, garder)]."""
    gardes = [i for i, p in enumerate(seq) if p[2]]
    sortie_pts = [seq[0][:2]]
    for a, b in zip(gardes, gardes[1:]):
        garder = {a, b}
        pile = [(a, b)]
        while pile:
            i, j = pile.pop()
            (ax, ay), (bx, by) = seq[i][:2], seq[j][:2]
            dx, dy = bx - ax, by - ay
            l2 = dx * dx + dy * dy
            pire, ip = -1.0, -1
            for k in range(i + 1, j):
                px, py = seq[k][0] - ax, seq[k][1] - ay
                t = 0.0 if l2 == 0 else max(0.0, min(1.0, (px * dx + py * dy) / l2))
                d2 = (px - t * dx) ** 2 + (py - t * dy) ** 2
                if d2 > pire:
                    pire, ip = d2, k
            if pire > TOL_M * TOL_M:
                garder.add(ip)
                pile += [(i, ip), (ip, j)]
        sortie_pts += [seq[k][:2] for k in sorted(garder) if k != a]
    return sortie_pts


voies = []
for li, pts in enumerate(lignes):
    n = len(pts)
    au_sommet = {0: 2 * li, n - 1: 2 * li + 1}
    au_milieu = defaultdict(list)
    for si, t, pid in insertions.get(li, ()):
        if t == 0.0:
            au_sommet.setdefault(si, pid)
        else:
            au_milieu[si].append((t, pid))
    seq = []
    for i in range(n):
        if i in au_sommet:
            seq.append((*rep[trouver(au_sommet[i])], True))
        else:
            seq.append((*pts[i], False))
        for t, pid in sorted(au_milieu.get(i, [])):
            seq.append((*rep[trouver(pid)], True))
    ligne = []
    for x, y in simplifier(seq):
        p = vers_lonlat(x, y)
        if not ligne or p != ligne[-1]:
            ligne.append(p)
    if len(ligne) >= 2:
        voies.append([list(p) for p in ligne])

liens = []
for a, b in raccords:
    pa, pb = vers_lonlat(*rep[trouver(a)]), vers_lonlat(*rep[trouver(b)])
    if pa != pb:
        liens.append([list(pa), list(pb)])

gares_carte = [[num, nom, *vers_lonlat(*rep[trouver(pid)])] for num, nom, pid in gares_points]

js = ("// Voies principales en service : Infrabel Open Data (licence CC0), simplifiées et raccordées aux jonctions.\n"
      "// RACCORDS : liaisons invisibles entre voies d'une même gare, pour le calcul des trajets.\n"
      "// GARES_CARTE : gares belges d'iRail posées sur leur voie [numéro, nom, longitude, latitude].\n"
      "window.VOIES = " + json.dumps({"type": "MultiLineString", "coordinates": voies}, separators=(",", ":")) + ";\n"
      "window.RACCORDS = " + json.dumps(liens, separators=(",", ":")) + ";\n"
      "window.GARES_CARTE = " + json.dumps(gares_carte, separators=(",", ":"), ensure_ascii=False) + ";\n")
with open(sortie, "w", encoding="utf-8") as f:
    f.write(js)

# --- Diagnostic : graphe, composantes, trajets réels ------------------------
voisins = defaultdict(dict)


def dist(a, b):
    return math.hypot((a[0] - b[0]) * KX * M, (a[1] - b[1]) * M)


for ligne in voies + liens:
    for a, b in zip(ligne, ligne[1:]):
        a, b = tuple(a), tuple(b)
        d = dist(a, b)
        voisins[a][b] = min(d, voisins[a].get(b, d))
        voisins[b][a] = voisins[a][b]

vus, tailles = set(), []
for depart in voisins:
    if depart in vus:
        continue
    pile, taille = [depart], 0
    vus.add(depart)
    while pile:
        n = pile.pop()
        taille += 1
        for m in voisins[n]:
            if m not in vus:
                vus.add(m)
                pile.append(m)
    tailles.append(taille)
tailles.sort(reverse=True)
print(f"{len(voies)} lignes, {len(liens)} raccords, {sum(map(len, voies))} points, {len(js) // 1024} Ko")
print(f"{gares_posees}/{len(gares)} gares belges posées sur une voie")
print(f"{len(tailles)} morceaux de réseau ; les plus grands : {tailles[:6]}")

if dossier_trains:
    noeuds = list(voisins)
    grille_n = defaultdict(list)
    for p in noeuds:
        grille_n[(int(p[0] / 0.02), int(p[1] / 0.02))].append(p)

    def caler(lon, lat):
        best, bd = None, 1000.0
        cx, cy = int(lon / 0.02), int(lat / 0.02)
        for i in (cx - 1, cx, cx + 1):
            for j in (cy - 1, cy, cy + 1):
                for p in grille_n.get((i, j), ()):
                    d = dist(p, (lon, lat))
                    if d < bd:
                        best, bd = p, d
        return best

    def trajet(a, b, limite):
        d0 = {a: 0.0}
        tas = [(0.0, a)]
        while tas:
            d, n = heapq.heappop(tas)
            if n == b:
                return d
            if d > d0[n] or d > limite:
                continue
            for m, w in voisins[n].items():
                nd = d + w
                if nd < d0.get(m, math.inf):
                    d0[m] = nd
                    heapq.heappush(tas, (nd, m))
        return None

    total = cales = routes = 0
    rapports, suspects = [], []
    for nom in sorted(os.listdir(dossier_trains)):
        stops = json.load(open(os.path.join(dossier_trains, nom), encoding="utf-8"))["stops"]["stop"]
        for s1, s2 in zip(stops, stops[1:]):
            total += 1
            p1 = (float(s1["stationinfo"]["locationX"]), float(s1["stationinfo"]["locationY"]))
            p2 = (float(s2["stationinfo"]["locationX"]), float(s2["stationinfo"]["locationY"]))
            a, b = caler(*p1), caler(*p2)
            if not a or not b:
                suspects.append(f"non calé : {s1['station']} → {s2['station']}")
                continue
            cales += 1
            droit = dist(p1, p2)
            d = trajet(a, b, 3 * droit + 5000)
            if d is None:
                suspects.append(f"sans chemin : {s1['station']} → {s2['station']} ({droit / 1000:.1f} km)")
                continue
            routes += 1
            r = d / max(droit, 1)
            rapports.append(r)
            if r > 1.5:
                suspects.append(f"détour x{r:.2f} : {s1['station']} → {s2['station']} ({droit / 1000:.1f} km)")
    rapports.sort()
    print(f"trajets testés : {total}, gares calées : {cales}, chemins trouvés : {routes}")
    if rapports:
        print(f"rapport voie/ligne droite : médian {rapports[len(rapports) // 2]:.2f}, max {rapports[-1]:.2f}")
    for s in suspects:
        print("  -", s)
