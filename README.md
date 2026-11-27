# Trains SNCB en direct

Carte de Belgique qui montre les trains SNCB en circulation, avec leur retard.

**En ligne :** https://emxxee.github.io/trains-sncb/

**En local :** double-cliquer sur `index.html` (une connexion internet est nécessaire).

## Comment ça marche

1. **Tous les trains d'un coup :** la carte charge l'horaire officiel SNCB du jour (`horaire/AAAA-MM-JJ.js`). Elle sait ainsi où chaque train doit être et l'affiche tout de suite, en gris tant que son retard n'est pas connu.
2. **Les retards en direct :** les tableaux de 76 grandes gares ([API iRail](https://docs.irail.be), gratuite, sans clé, non officielle) donnent en quelques secondes le retard de la plupart des trains. L'horaire détaillé de chaque train, lu ensuite un par un, donne le retard exact à chaque arrêt et la voie. Deux requêtes à la fois, jamais plus de 3 lancées par seconde.
3. **Sans horaire du jour** (fichier absent), la carte trouve les trains via les tableaux des arrivées et les place d'abord de façon approximative, d'après leur gare d'origine.

Les trains avancent le long des voies, à vitesse constante entre deux arrêts. Les horaires détaillés lus sont gardés 2 heures dans le navigateur, pour la visite suivante.

**Toucher un train** ouvre ses arrêts, avec les heures, les voies et les retards. **Toucher une gare** (les grandes dès le zoom 7, les autres à partir du zoom 9) affiche ses prochains départs : heure, destination, train, voie (en orange si elle a changé), retard ou suppression. La liste est relue chaque minute, et un départ dont le train roule déjà s'ouvre sur la carte. Quand un train et une gare se touchent, la fiche propose de choisir.

## Données

- **Horaire :** NMBS-SNCB – Open Data ([portail data.belgianmobility.io](https://data.belgianmobility.io), licence CC BY 4.0), allégé par `outils/horaire_gtfs.py` en un fichier par jour, de la veille à 3 semaines. La date de l'horaire est citée en bas de la carte.
- **Trains en direct :** API iRail.
- **Voies :** voies principales en service d'[Infrabel Open Data](https://opendata.infrabel.be) (licence CC0). `voies.js` est produit par `outils/reseau_voies.py` : tracé simplifié, voies raccordées aux jonctions, gares posées sur leur voie.
- **Fond de carte :** [OpenFreeMap](https://openfreemap.org) (données OpenStreetMap), gratuit et sans clé, en clair ou en sombre selon l'appareil. Rendu par [MapLibre GL JS](https://maplibre.org).

## Mise à jour de l'horaire

Chaque lundi, l'action GitHub `.github/workflows/horaire.yml` télécharge l'horaire SNCB, refait les fichiers du dossier `horaire/` et les publie. On peut aussi la lancer à la main, depuis l'onglet **Actions** du dépôt (« Horaire SNCB », puis « Run workflow »), ou sur l'ordinateur :

```bash
curl -sSfL -o sncb.zip "https://api-management-discovery-production.azure-api.net/api/gtfs/feed/nmbssncb/static"
```

```bash
python3 -I outils/horaire_gtfs.py sncb.zip horaire
```

GitHub met en pause les actions planifiées d'un dépôt resté 60 jours sans activité. Comme l'action publie un nouvel horaire presque chaque semaine, cela ne devrait pas arriver. Si c'est le cas, la réactiver dans l'onglet Actions.

## Limites

- Les trains SNCB ne publient pas de position GPS : la position est estimée le long des voies, d'après l'horaire et le retard annoncé. Hors de Belgique, faute de tracé des voies, le train avance en ligne droite.
- Tant que son horaire détaillé n'est pas lu, un train garde le retard annoncé dans une grande gare, appliqué à tout son trajet.
- iRail ne donne pas le retard de certains trains (souvent internationaux) : ils restent sur l'horaire prévu, ou en position approximative s'ils sont absents de l'horaire officiel.
- Les mises à jour s'arrêtent quand l'onglet est caché.

## Régénérer les voies

Télécharger [les voies principales d'Infrabel](https://opendata.infrabel.be/explore/dataset/geosporen/) en GeoJSON et [les gares d'iRail](https://api.irail.be/v1/stations/?format=json&lang=fr), puis :

```bash
python3 -I outils/reseau_voies.py geosporen.geojson stations.json voies.js
```

Après une mise à jour de `app.js` ou de `voies.js`, augmenter le numéro `?v=` de leurs balises `<script>` dans `index.html`.
