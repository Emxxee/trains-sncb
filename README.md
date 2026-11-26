# Trains SNCB en direct

Carte de Belgique qui montre les trains SNCB en circulation, avec leur retard.

**En ligne :** https://emxxee.github.io/trains-sncb/

**En local :** double-cliquer sur `index.html` (une connexion internet est nécessaire).

## Comment ça marche

- **Trains trouvés vite :** la carte lit d'abord les tableaux des arrivées de 76 grandes gares ([API iRail](https://docs.irail.be), gratuite, sans clé, non officielle). Chaque train y figure avec sa gare d'origine et son heure d'arrivée : il apparaît tout de suite, à une position approximative (point pâle).
- **Positions précises :** l'horaire complet de chaque train est lu ensuite (3 requêtes à la fois, jamais plus de 3 lancées par seconde). Le train avance alors le long des voies, d'après l'horaire et le retard annoncé.
- **Mémoire :** les horaires lus sont gardés 2 heures dans le navigateur. À la visite suivante, les trains s'affichent immédiatement, puis sont relus.
- **Voies :** voies principales en service d'[Infrabel Open Data](https://opendata.infrabel.be) (licence CC0). `voies.js` est produit par `outils/reseau_voies.py` : tracé simplifié, voies raccordées aux jonctions, gares posées sur leur voie. Entre deux arrêts, le train suit le plus court chemin sur ce réseau.
- **Fond de carte :** [OpenFreeMap](https://openfreemap.org) (données OpenStreetMap), gratuit et sans clé, en clair ou en sombre selon le réglage de l'appareil. Rendu par [MapLibre GL JS](https://maplibre.org).

## Limites

- Les trains SNCB ne publient pas de position GPS : la position est estimée le long des voies, à vitesse constante entre deux arrêts. Hors de Belgique, faute de tracé des voies, le train avance en ligne droite.
- La position approximative des premières secondes suppose une vitesse moyenne selon le type de train (IC, L, S…). Elle se corrige quand l'horaire complet est lu.
- iRail ne donne pas l'horaire détaillé de certains trains internationaux (Eurostar, TGV, ICE, Eurocity Direct) : ils restent en position approximative jusqu'à leur arrivée dans une grande gare belge.
- Un train qui ne passe par aucune des 76 gares dans l'heure peut manquer.
- Les mises à jour s'arrêtent quand l'onglet est caché.

## Régénérer les voies

Télécharger [les voies principales d'Infrabel](https://opendata.infrabel.be/explore/dataset/geosporen/) en GeoJSON et [les gares d'iRail](https://api.irail.be/v1/stations/?format=json&lang=fr), puis :

```bash
python3 -I outils/reseau_voies.py geosporen.geojson stations.json voies.js
```

Après une mise à jour de `app.js` ou de `voies.js`, augmenter le numéro `?v=` de leurs balises `<script>` dans `index.html`.
