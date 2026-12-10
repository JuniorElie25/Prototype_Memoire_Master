# Chapitre III — Prototype : sections III.5, III.6 et III.7

Rédaction proposée pour le mémoire, intégrant les compléments techniques et
l'implémentation effective du prototype. À adapter au style de votre document.

---

## III.5 Développement

Cette section détaille la réalisation technique de chaque couche de
l'architecture. Le développement a été mené de manière incrémentale : chaque
couche a été implémentée puis vérifiée isolément avant son intégration au
pipeline complet (broker MQTT, validation, stockage, diffusion temps réel).

### III.5.1 Couche embarquée : application Android

L'application Android constitue le terminal embarqué du dispositif. Elle
assure trois fonctions : la collecte des positions GPS, leur mise en tampon
locale et leur transmission vers le broker MQTT.

**Collecte GPS.** La localisation est obtenue via le fournisseur
`FusedLocationProviderClient`, configuré par une requête
`LocationRequest.Builder(Priority.PRIORITY_BALANCED_POWER_ACCURACY, 30000)`.
Ce choix correspond à une priorité « équilibrée » (par opposition au mode
haute précision, plus énergivore) associée à un intervalle de relevé de
30 secondes. La collecte nécessite les permissions `ACCESS_FINE_LOCATION` et
`ACCESS_COARSE_LOCATION`, demandées conformément aux règles d'exécution des
permissions d'Android (runtime permissions, y compris sur Android 10 et
supérieur). Afin de se conformer aux contraintes d'exécution en arrière-plan
imposées par Android, la collecte est exécutée au sein d'un service dédié
(*Foreground Service*) ou d'une tâche périodique `WorkManager`, ce qui évite
que le système n'interrompe la remontée des positions en l'absence
d'interaction de l'utilisateur.

> « La collecte GPS est assurée par FusedLocationProviderClient, via une
> requête de localisation configurée avec une priorité équilibrée (Balanced
> Power Accuracy) et un intervalle de 30 secondes. La collecte est déclenchée
> au sein d'un service exécuté en arrière-plan, ce qui permet de maintenir la
> remontée des positions sans interaction du chauffeur, dans le respect des
> contraintes de gestion des tâches en arrière-plan imposées par Android. »

**Buffer local SQLite (store-and-forward).** Chaque position produite est
d'abord insérée dans une table locale `positions_pending` dont la structure
est la suivante :

| Colonne | Type | Rôle |
|---|---|---|
| `id` | INTEGER PK | identifiant auto-incrémenté |
| `vehicleId` | TEXT | identifiant du véhicule |
| `latitude` / `longitude` | REAL | coordonnées géographiques |
| `timestamp` | TEXT (ISO 8601) | horodatage de la mesure |
| `speed` | REAL | vitesse instantanée (km/h) |
| `synced` | INTEGER | 0 = non transmis, 1 = transmis |

La stratégie de remontée est la suivante : au démarrage et à chaque
rétablissement de la connexion, les enregistrements non synchronisés sont
lus dans l'ordre chronologique
(`SELECT * FROM positions_pending WHERE synced = 0 ORDER BY timestamp ASC`),
puis publiés séquentiellement via MQTT. Chaque publication confirmée entraîne
la mise à jour du champ `synced` à `1`, et les entrées trop anciennes sont
purgeées périodiquement afin de limiter l'occupation du stockage.

> « Le buffer local est implémenté sous la forme d'une table SQLite
> `positions_pending` stockant l'ensemble des positions non synchronisées
> (`synced = 0`). Lors du rétablissement de la connexion, les enregistrements
> sont lus dans l'ordre chronologique et publiés séquentiellement via MQTT.
> Chaque publication réussie entraîne la mise à jour du champ `synced` à `1`,
> ce qui permet de conserver une trace des messages effectivement transmis et
> d'éviter les doublons lors des reconnexions successives. »

**Client MQTT.** Le client embarqué repose sur la bibliothèque Eclipse Paho
pour Android (`MqttAndroidClient`). La configuration retenue active la
reconnexion automatique, fixe un intervalle de *keep-alive* à 60 secondes et
utilise `cleanSession = false`, afin de préserver la session côté broker en
cas de déconnexion temporaire. Les publications sont émises sur le topic
`transport/{vehicleId}/position` avec un niveau de QoS 1, ce qui garantit la
livraison au moins une fois et justifie le mécanisme de dédoublonnage côté
serveur. Le payload transmis est un objet JSON comprenant `vehicleId`,
`latitude`, `longitude`, `timestamp`, `speed` et `synced`.

### III.5.2 Couche transmission : broker Mosquitto

Le broker MQTT est assuré par Mosquitto 2.x. Il n'écoute que sur le port 8883
(MQTT sur TLS) ; le port 1883 en clair est fermé. L'accès anonyme est désactivé
(`allow_anonymous false`) : chaque client s'authentifie par identifiant et mot
de passe (`password_file`), et une liste de contrôle d'accès (`acl_file`)
applique le principe du moindre privilège. Chaque véhicule dispose de son
propre compte (`vehicle_V1` à `vehicle_V5`) et ne peut publier que sur son
topic `transport/{vehicleId}/position` ; le compte du serveur (`backend`) peut
lire toutes les positions, relayer celles du terminal chauffeur web et publier
les annonces opérateur. Les certificats sont auto-signés en développement ; il
n'y a pas de certificat client : l'identité repose sur le couple identifiant /
mot de passe, ce qui constitue une limite assumée du prototype. La
persistance est activée afin de conserver les messages en attente pour les
clients disposant d'une session persistante (`cleanSession = false`). Les
journaux sont écrits dans `/var/log/mosquitto/mosquitto.log`. L'infrastructure
de transmission fonctionne ainsi comme un relais fiable entre la couche
embarquée et la couche de traitement ; le contrôle d'accès du broker borne le
topic sur lequel un client peut publier, mais pas le contenu du message, qui
est vérifié par le serveur (section III.5.3).

### III.5.3 Couche de traitement : serveur Node.js

Le serveur Node.js centralise la réception, la validation, le stockage et la
diffusion des positions. Il est abonné au topic `transport/+/position` avec
un niveau de QoS 1 via la bibliothèque `mqtt`.

**Subscriber MQTT.** À chaque message reçu, le payload JSON est désérialisé
puis soumis aux contrôles de validation avant d'être stocké dans MongoDB et
mis à jour dans Redis. Le flux traité est le suivant : réception → validation
(y compris la cohérence entre le `vehicleId` du message et celui du topic) →
écriture dans MongoDB avec dédoublonnage par index unique → mise à jour du
cache (Redis) et diffusion temps réel (Socket.IO) uniquement si la position est
plus récente que la dernière connue.

> « Côté traitement, un client MQTT Node.js est abonné au topic
> `transport/+/position` avec un niveau de QoS 1. À chaque message reçu, le
> payload JSON est désérialisé, puis soumis aux contrôles de validation avant
> d'être stocké dans MongoDB et mis à jour dans Redis. »

**Module de validation.** Les contrôles systématiques portent sur :
- la présence des champs obligatoires (`vehicleId`, `latitude`, `longitude`,
  `timestamp`) ;
- la validité des plages géographiques (latitude ∈ [-90, +90], longitude ∈
  [-180, +180]) ;
- le format du timestamp (parsing ISO 8601) et la cohérence de la vitesse
  (`speed ≥ 0`) ;
- le rejet explicite des coordonnées `(0, 0)`, correspondant à un GPS non
  fixé et non à une position réelle ;
- la fenêtre d'horodatage acceptée : rejet d'un timestamp à plus de 60 s dans
  le futur ou à plus de 24 h dans le passé (une longue coupure légitime reste
  rejouable, l'injection de positions historiques lointaines est refusée) ;
- la cohérence du topic (`transport/{vehicleId}/position`, trois segments) et
  l'égalité entre le `vehicleId` du message et celui du topic, afin qu'un
  véhicule authentifié ne puisse pas enregistrer de positions au nom d'un autre.

La détection des doublons s'appuie sur un index unique MongoDB sur le couple
`(vehicleId, timestamp)` : une retransmission consécutive au QoS 1 ou un rejeu
produit une erreur de clé dupliquée, ignorée et comptabilisée
(`stats.duplicates`). Cet index est obligatoire : si sa création échoue au
démarrage, le serveur s'arrête, car sans lui l'écriture systématique créerait
des doublons. Toute position valide est écrite dans l'historique, y compris
lorsqu'elle arrive en retard (rejeu d'un tampon après une coupure) ; seuls le
cache Redis et la diffusion temps réel sont réservés à la position la plus
récente, un message plus ancien étant compté dans `stats.reordered` sans être
perdu. Les messages non conformes sont rejetés et comptabilisés dans
`stats.rejected`, exposé via l'API, ce qui permet de quantifier la qualité du
flux entrant.

> « Le module de traitement applique une série de contrôles systématiques sur
> chaque message : présence des champs obligatoires (`vehicleId`, `latitude`,
> `longitude`, `timestamp`), vérification de la plage valide des coordonnées
> géographiques (latitude entre -90 et +90, longitude entre -180 et +180) et
> détection des doublons à partir du couple `(vehicleId, timestamp)`. Les
> messages non conformes sont rejetés et consignés dans un journal d'erreurs. »

**Stockage.** Deux supports complémentaires sont exploités :
- **MongoDB** conserve l'historique complet des trajectoires dans une
  collection `positions`, où chaque document est structuré en GeoJSON
  (`location: { type: "Point", coordinates: [...] }`) enrichi de la vitesse,
  du timestamp et de l'horodatage de réception. La collection est indexée
  géospatially (`2dsphere`) et par couple `(vehicleId, timestamp)`, ce qui
  permet d'exploiter ultérieurement les données de trajectoire et d'interroger
  efficacement les historiques.
- **Redis** stocke la dernière position connue de chaque véhicule sous une
  clé de la forme `vehicle:last:{vehicleId}`, sérialisée en JSON, avec une
  durée de vie longue (12 h). Ce cache offre un accès temps réel à faible
  latence pour les interfaces de présentation, sans solliciter la base
  historique.

> « L'historique complet des trajectoires est stocké dans MongoDB dans une
> collection `positions` indexée géospatially, ce qui permet d'exploiter
> ultérieurement les données de trajectoire. La dernière position connue de
> chaque véhicule est stockée dans Redis sous des clés de la forme
> `vehicle:last:<vehicleId>`, offrant un accès temps réel à faible latence
> pour les interfaces de présentation. »

### III.5.4 API REST et Socket.IO

**API REST.** Une interface HTTP (Express) expose les états du système :

| Méthode | Route | Rôle |
|---|---|---|
| GET | `/api/vehicles` | métadonnées (lignes, véhicules) |
| GET | `/api/vehicles/positions` | dernières positions (cache Redis) |
| GET | `/api/vehicles/:id/position` | dernière position d'un véhicule |
| GET | `/api/vehicles/:id/history` | historique de trajectoire (MongoDB) |
| GET | `/api/system/status` | état broker et compteurs par véhicule |
| GET | `/api/health` | healthcheck |

L'endpoint `/api/vehicles/positions` illustre le rôle du cache temps réel : il
interroge Redis pour récupérer les dernières positions des véhicules en
service et les retourne sous forme de liste JSON, sans solliciter la base
historique MongoDB.

> « L'endpoint `/api/vehicles/positions` interroge Redis pour récupérer les
> dernières positions des véhicules en service et les retourne sous forme de
> liste JSON. Cette logique permet de servir les interfaces à partir du cache
> temps réel, sans solliciter systématiquement la base historique MongoDB. »

**Socket.IO.** La diffusion temps réel est assurée par Socket.IO. À chaque
message MQTT validé — c'est-à-dire après validation, dédoublonnage et
stockage — le serveur émet un événement `position:update` contenant la
nouvelle position du véhicule, enrichie de la ligne et de la latence de
transit. Un événement `system:status` est émis périodiquement (toutes les
30 s) et à chaque changement d'état du broker, fournissant aux clients des
indicateurs globaux (nombre de véhicules en service, en retard, en coupure,
état de la connexion au broker). Les clients connectés — PWA usager et
tableau de bord opérateur — reçoivent ces événements et actualisent leur
affichage sans rechargement de page.

> « À chaque message MQTT validé, le serveur Node.js émet un événement
> `position:update` via Socket.IO, contenant la nouvelle position du véhicule
> concerné. Les clients connectés — PWA usager et tableau de bord opérateur —
> reçoivent cet événement et mettent à jour leur affichage en temps réel,
> sans rechargement de page. »

---

## III.6 Résilience

La résilience du prototype repose sur quatre mécanismes complémentaires,
dont la validation expérimentale est détaillée au chapitre IV (scénarios
S1 à S6).

### III.6.1 Store-and-forward côté embarqué

Le mécanisme central de continuité de service est le buffer local
store-and-forward décrit en III.5.1. En cas d'indisponibilité du réseau,
l'application Android continue de collecter les positions GPS à leur rythme
nominal et les insère dans la table SQLite `positions_pending` avec
`synced = 0`. À la reconnexion, les enregistrements sont rejoués dans leur
ordre chronologique d'origine. Le timestamp initial est conservé, ce qui
permet de reconstituer une trajectoire temporelle cohérente côté serveur, le
champ `synced` passant à `1` après chaque publication confirmée. Ce mécanisme
rend le système insensible aux interruptions de courte ou moyenne durée : il
n'y a pas de perte de données, uniquement un report de leur transmission.

Côté serveur, le rejeu des anciens messages est traité de manière à préserver
à la fois l'historique et l'état temps réel : les positions rejouées sont
archivées dans MongoDB (complétude de la trajectoire) mais ne remplacent pas
la dernière position dans le cache Redis, qui n'est actualisé que par les
messages plus récents. Les interfaces affichent donc un état continu sans
régressions cartographiques lors d'un flush.

### III.6.2 Reconnexion automatique et persistance de session

- **Côté Android (Paho)** : reconnexion automatique activée
  (`setAutomaticReconnect(true)`), intervalle de reconnexion de 10 s,
  `cleanSession = false`. La session est préservée côté broker : les messages
  publiés pendant la déconnexion sont conservés en file d'attente par
  Mosquitto (persistance activée) et délivrés à la reconnexion.
- **Côté serveur (Node.js)** : le subscriber MQTT est configuré avec une
  reconnexion automatique de 10 s et une session persistante. L'état de la
  liaison broker/serveur est exposé via l'événement `system:status` et
  l'API `/api/system/status`.
- **Côté interfaces (Socket.IO)** : les clients PWA et dashboard activent la
  reconnexion automatique et l'indiquent explicitement (indicateur d'état de
  connexion), garantissant la reprise du flux temps réel après une coupure.

### III.6.3 Cache temps réel Redis et continuité de service

Le cache Redis assure une continuité de service à deux niveaux. D'une part,
il fournit aux interfaces les dernières positions connues avec une latence
d'accès minimale, y compris en cas de pic de charge sur MongoDB. D'autre part,
il permet de détecter les véhicules en retard ou en coupure : un véhicule
dont la dernière position reçue est antérieure aux seuils de vigilance
(45 s pour le retard modéré, 180 s pour la coupure) est signalé comme tel,
ce qui rend visible une dégradation de la transmission avant même la
reconnexion du terminal. Le TTL des clés évite l'accumulation de données
obsolètes sans pénaliser la restitution de l'état courant.

### III.6.4 Gestion des erreurs

Les défaillances sont traitées à chaque niveau :

- **Embarqué** : publication avec QoS 1 et confirmation asynchrone ; en cas
  d'échec, le message reste dans le buffer et sera retenté à la reconnexion.
- **Serveur** : messages non conformes rejetés et comptabilisés
  (`stats.rejected`), doublons ignorés (`stats.duplicates`), positions arrivées
  en retard enregistrées et comptabilisées (`stats.reordered`), échecs de
  connexion aux services journalisés sans interruption du processus (à
  l'exception de l'impossibilité de créer l'index unique, qui arrête le
  serveur).
- **Interfaces** : gestion des erreurs de chargement initial (repli sur les
  données disponibles), indicateur d'état de connexion permanent, et
  marquage visuel des véhicules devenus inactifs.

### III.6.5 Scénarios de validation

Les mécanismes précédents sont éprouvés par les scénarios S1 à S6 décrits au
chapitre IV : fonctionnement nominal (S1), réseau dégradé 2G/Edge avec
latence et pertes ajoutées (S2), coupure complète de 30 minutes avec
vérification du store-and-forward (S3), montée en charge de 5 à 20 véhicules
simulés (S4), accessibilité sur terminal modeste (S5) et disponibilité sur
48 heures (S6). Ces scénarios mobilisent un simulateur de véhicules émettant
sur le topic `transport/{vehicleId}/position` et un outil de mesure de la
latence de bout en bout (horodatage à l'émission, à la réception serveur et à
l'affichage).

---

## III.7 Interfaces

Deux interfaces de présentation complémentaires ont été développées : une PWA
destinée au grand public (usagers) et un tableau de bord destiné aux
opérateurs. Toutes deux s'appuient sur Leaflet et les tuiles OpenStreetMap,
et se connectent au serveur via Socket.IO pour le flux temps réel.

### III.7.1 PWA usager

La PWA est développée en HTML/CSS/JavaScript natif afin d'assurer une
compatibilité maximale avec les terminaux d'entrée de gamme et une empreinte
mémoire réduite. Elle affiche une carte Leaflet centrée sur la zone de
service, sur laquelle chaque véhicule est représenté par un marqueur initialisé
à partir des dernières positions connues (API `/api/vehicles/positions`).

> « Côté PWA, chaque véhicule est représenté par un marqueur Leaflet
> initialisé à partir des dernières positions connues. Les mises à jour en
> temps réel reçues via Socket.IO déclenchent un simple déplacement du
> marqueur (`setLatLng`), sans recréation de l'élément graphique, ce qui
> limite les recalculs et améliore la fluidité sur les terminaux d'entrée de
> gamme. »

Les fonctionnalités offertes sont :
- la mise à jour temps réel des positions via l'événement `position:update` ;
- une fenêtre d'information au clic sur un marqueur (identifiant du véhicule,
  ligne, vitesse instantanée, dernière mise à jour) ;
- un indicateur d'état de la connexion au serveur (connecté / déconnecté) ;
- un marquage visuel des véhicules devenus inactifs ;
- le fonctionnement hors ligne des ressources statiques via un *service
  worker* qui met en cache `index.html`, `style.css` et `app.js`.

> « Un service worker met en cache les ressources statiques de l'application
> afin de réduire le temps de chargement en contexte de connexion 3G. »

La légende des lignes est générée dynamiquement à partir de la configuration
transmise par l'API, chaque ligne étant associée à une couleur propre.

### III.7.2 Tableau de bord opérateur

Le tableau de bord est développé en Vue.js 3 (assemblé avec Vite), associant
une carte Leaflet et un panneau latéral de supervision. Il offre une lecture
synthétique de l'état de la flotte en combinant deux canaux d'information
complémentaires.

**Code couleur.** L'état de chaque véhicule est déterminé à partir du délai
écoulé depuis la dernière position reçue :
- 🟢 **vert** — service conforme (position reçue depuis moins de 45 s) ;
- 🟠 **orange** — retard modéré (45 s à 180 s) ;
- 🔴 **rouge** — retard significatif ou coupure de transmission (plus de
  180 s).

Les seuils sont paramétrables dans un module de configuration unique
(`config.js`). Cette codification s'applique à la fois aux marqueurs
cartographiques et aux lignes du panneau latéral.

> « Le tableau de bord opérateur associe la carte Leaflet à un panneau latéral
> listant l'ensemble des véhicules. Les marqueurs cartographiques et les
> lignes du panneau sont colorés en fonction du niveau de retard — vert pour
> un service conforme, orange pour un retard modéré, rouge pour un retard
> significatif ou une coupure de transmission. Cette redondance visuelle
> permet une lecture rapide de l'état de la flotte sans consultation détaillée
> des données. »

**Panneau latéral.** Chaque entrée présente l'identifiant du véhicule, sa
ligne, sa vitesse instantanée, le retard calculé et son état de transmission.
Le panneau est rafraîchi à chaque `position:update` et à chaque
`system:status`. Un clic sur une entrée recentre la carte sur le véhicule
(`flyTo`).

**Indicateurs globaux.** L'en-tête du tableau de bord agrège des compteurs
mis à jour périodiquement : nombre total de véhicules, nombre en service, en
retard, en coupure, ainsi que l'état de la liaison broker MQTT et de la
connexion Socket.IO.

**Filtrage.** Des filtres par ligne et par état (normal / retard / coupure)
permettent à l'opérateur de restreindre l'affichage aux véhicules présentant
un intérêt opérationnel.

### III.7.3 Synthèse des choix d'interfaces

Les deux interfaces partagent le même flux de données (Socket.IO) et les mêmes
primitives cartographiques (Leaflet + OpenStreetMap), mais diffèrent dans leur
granularité : la PWA privilégie la simplicité et la légèreté à destination du
grand public, tandis que le tableau de bord privilégie la densité
informationnelle et les outils d'analyse à destination des opérateurs. Cette
segmentation répond à l'hypothèse H3 (accessibilité sur terminaux modestes)
tout en préservant un socle technique unique.
