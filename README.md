# Trains SNCB en direct

Carte de Belgique qui montre les trains SNCB en circulation, avec leur retard.

**En ligne :** https://emxxee.github.io/trains-sncb/

**En local :** double-cliquer sur `index.html` (une connexion internet est nécessaire).

## Données

- **Trains :** [API iRail](https://docs.irail.be), gratuite, sans clé, non officielle. La carte lit les départs et arrivées de 76 grandes gares pour trouver les trains, puis l'horaire de chaque train avec ses retards.
- **Voies :** voies principales en service d'[Infrabel Open Data](https://opendata.infrabel.be) (licence CC0). `voies.js` est produit par `outils/reseau_voies.py` : tracé simplifié, voies raccordées aux jonctions, gares posées sur leur voie. Les trains suivent le plus court chemin sur ce réseau entre deux arrêts.
- **Fond de carte :** [CartoWeb.be](https://www.ngi.be/website/fr/conditions-dutilisation-pour-le-service-cartoweb-be/) de l'IGN, version grise. Gratuit pour un usage **non commercial** uniquement (CC BY-NC), tuiles non modifiables : pour une version commerciale, il faudra changer de fond.

## Limites

- Les trains SNCB ne publient pas de position GPS : la position est estimée le long des voies entre deux gares, à vitesse constante, d'après l'horaire et le retard annoncé. Hors de Belgique, faute de tracé des voies, le train avance en ligne droite.
- iRail accepte 3 requêtes par seconde. La carte en envoie au plus 2,6 et met 2 à 3 minutes à trouver tous les trains au démarrage.
- Un train qui ne passe par aucune des 76 gares dans l'heure peut manquer.
- Une partie des trains internationaux (Eurostar, TGV, ICE, Eurocity Direct) n'apparaît pas : iRail ne donne pas leur parcours.
- Les mises à jour s'arrêtent quand l'onglet est caché.

## Régénérer les voies

Télécharger [les voies principales d'Infrabel](https://opendata.infrabel.be/explore/dataset/geosporen/) en GeoJSON et [les gares d'iRail](https://api.irail.be/v1/stations/?format=json&lang=fr), puis :

```bash
python3 -I outils/reseau_voies.py geosporen.geojson stations.json voies.js
```
