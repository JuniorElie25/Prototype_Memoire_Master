# Protocoles de tests S1-S6 et test d'usurpation

Ce document décrit les scénarios de test du prototype **sécurisé** (broker TLS 8883 avec
authentification et ACL, jetons JWT), les commandes à lancer et les indicateurs à relever.
Les commandes backend se lancent depuis `backend/` (après `npm install`).

> **Deux niveaux de preuve à ne pas confondre.**
> - `npm test` (43 tests, MongoDB/Redis/`io` simulés par des doubles) valide la **logique** du
>   code : ce n'est **pas** un résultat expérimental.
> - Les scénarios ci-dessous, exécutés sur la VM avec MongoDB, Redis et Mosquitto réels, sont les
>   seuls à présenter comme résultats au chapitre IV. Conserver les sorties brutes (`| tee fichier.txt`)
>   pour l'annexe B.

## Prérequis communs

- Services actifs : `systemctl status mongod redis-server mosquitto`.
- Broker provisionné : `sudo bash scripts/setup-mosquitto.sh` (TLS 8883, comptes, ACL).
- Backend configuré (`backend/.env`, voir « Mise en route sécurisée » du `README.md`) puis
  `cd backend && npm start`. Au démarrage, l'**index unique** `{vehicleId, timestamp}` est créé ; s'il
  ne peut pas l'être, le serveur s'arrête (supprimer les doublons ou purger la collection de test).
- Collection propre avant chaque scénario :
  `mongosh prototype_transport --eval "db.positions.deleteMany({})"`.

### Lancer les véhicules simulés (un compte MQTT par véhicule)

Avec les ACL, un compte ne peut publier que sur **son** topic ; le broker ignore silencieusement
toute autre publication et le simulateur compterait pourtant ces messages comme « émis ». On lance
donc **une instance par véhicule**, avec son compte :

```bash
cd backend
source ../config/mosquitto/credentials.generated.env    # MOSQUITTO_PASSWORD_<compte>=...
for V in V1 V2 V3 V4 V5; do
  PW="MOSQUITTO_PASSWORD_vehicle_$V"
  MQTT_URL=mqtts://localhost:8883 MQTT_CA_FILE=/etc/mosquitto/certs/ca.crt \
  MQTT_USERNAME="vehicle_$V" MQTT_PASSWORD="${!PW}" \
  npm run simulate -- --vehicle-ids $V --interval 10000 --duration-min 60 &
done
wait
```

Le compteur « Émis » du simulateur ne mesure que les accusés de réception du broker : **la preuve
de livraison est le comptage dans MongoDB**, jamais ce compteur.

## S1 — Fonctionnement nominal (latence)

5 véhicules simulés pendant 60 min (commande ci-dessus), puis, dans un second terminal, la sonde :

```bash
PROBE_TOKEN=$(node tools/mint-token.js --role viewer | sed -n 2p) \
MQTT_URL=mqtts://localhost:8883 MQTT_CA_FILE=/etc/mosquitto/certs/ca.crt \
MQTT_USERNAME=probe MQTT_PASSWORD="$MOSQUITTO_PASSWORD_probe" \
npm run latency -- 60 5000
```

Indicateurs : latence moyenne / P50 / P95 / max (MQTT → serveur → Socket.IO).
**Condition de mesure** : par défaut la sonde, le broker et le serveur tournent sur la même machine
(localhost) ; la valeur est alors un temps de traitement local, pas une latence réseau. Pour une
latence de transmission, exécuter la sonde et les simulateurs depuis une autre machine, en 3G/4G
ou avec un lien dégradé (S2), et le préciser dans le mémoire.

## S2 — Réseau dégradé (2G/Edge)

La dégradation doit être appliquée **sur le lien réseau**, pas dans le simulateur : l'option
`--loss` du simulateur abandonne des messages *avant* publication (ils n'atteignent jamais le
broker, donc QoS 1 et reconnexion ne sont pas exercés) et ne doit pas servir pour S2.

Sous Linux, depuis une machine cliente distincte du serveur (interface `<IF>` vers la VM) :

```bash
sudo tc qdisc add dev <IF> root netem delay 400ms 200ms loss 10%     # exemple 2G/Edge
# ... lancer les simulateurs et la sonde (S1) ...
sudo tc qdisc del dev <IF> root
```

Attention : ne pas appliquer ce filtre sur l'interface de votre session SSH, ni sur `lo` si
MongoDB et Redis tournent sur la même machine (ils seraient dégradés aussi).
Indicateurs : latence sous dégradation, positions **enregistrées dans MongoDB** par rapport aux
positions émises, reconnexions (journaux `[mqtt] reconnexion en cours...`).

## S3 — Coupure réseau (store-and-forward)

Deux variantes, à ne pas confondre :

- **Coupure réseau réelle** (preuve à présenter) : `tc netem loss 100%` sur le lien du client
  (voir S2, mêmes précautions) pendant 2 min puis 30 min.
- **Coupure simulée dans l'outil** (`--offline-min`) : l'outil ferme son client et bufferise en
  mémoire ; elle teste la logique de rejeu, pas le comportement réel de la reconnexion MQTT.

```bash
T0=$(date -u +%FT%TZ)
# ... démarrer les simulateurs (commande plus haut), attendre ~2 min ...
sudo tc qdisc add dev <IF> root netem loss 100%
sleep 120            # puis 1800 pour la coupure de 30 min
sudo tc qdisc del dev <IF> root
# ... attendre la fin du rejeu (quelques minutes), arrêter les simulateurs ...
T1=$(date -u +%FT%TZ)
```

Mesure (côté **serveur**, dans MongoDB, par véhicule) :

```js
// mongosh prototype_transport
const T0 = ISODate("<T0>"), T1 = ISODate("<T1>");
const ts = db.positions.find({ vehicleId: "V1", timestamp: { $gte: T0, $lte: T1 } },
                             { timestamp: 1, _id: 0 }).sort({ timestamp: 1 })
             .toArray().map(d => d.timestamp.getTime());
let maxGap = 0; for (let i = 1; i < ts.length; i++) maxGap = Math.max(maxGap, ts[i] - ts[i-1]);
print("positions:", ts.length, " écart max (ms):", maxGap);
db.positions.aggregate([{ $group: { _id: { v: "$vehicleId", t: "$timestamp" }, n: { $sum: 1 } } },
                        { $match: { n: { $gt: 1 } } }]).toArray().length;   // doublons : attendu 0
```

Attendu : nombre de positions ≈ durée / période (± 1), écart max ≈ période (pas de trou pendant
la coupure), 0 doublon. Côté serveur, le compteur `stats.reordered` augmente du nombre de messages
rejoués **sans que `stats.rejected` n'augmente**. Un taux de conservation ne se calcule que sur
ce comptage serveur, jamais sur les messages « bufferisés / renvoyés » de l'émetteur.
La valeur cible porte sur une coupure de **30 min** : la variante de 2 min n'est qu'une validation
rapide.

## S4 — Montée en charge

`config/vehicles.json` ne déclare que **5 véhicules** (V1–V5), avec un compte MQTT et une ACL par
véhicule : des paliers à 10 ou 20 véhicules ne sont pas réalisables en l'état. Pour les atteindre,
il faut étendre `config/vehicles.json`, relancer `scripts/setup-mosquitto.sh` (comptes) et mettre à
jour `config/mosquitto/acl`, ou utiliser un générateur de charge dédié (compte de test à usage
unique, à décrire comme tel). À 5 véhicules toutes les 10 s le débit est inférieur à 1 message/s :
ce n'est pas une montée en charge. Pour en produire une, raccourcir la période (`--interval 1000`
ou moins) et relever la saturation (latence, `htop`, `mongostat`, `redis-cli INFO stats`, volume
`db.positions.countDocuments()`), avec des valeurs mesurées (médiane, P95), pas des ordres de grandeur.

## S5 — Terminal limité (PWA sur smartphone modeste)

Un Service Worker ne s'enregistre qu'en **HTTPS** (ou `localhost`) : servir la PWA en HTTPS
(certificat local ou tunnel), pas en `http://<IP_LAN>:8000`. Mesurer en **3G simulée** (limitation
réseau des outils de développement), cache vidé entre les essais, sur le smartphone cible (préciser
le modèle). Indicateurs : temps de chargement initial (3 essais), fluidité de la carte, mémoire,
fonctionnement hors ligne (mode avion). Rappel : renseigner `VIEWER_TOKEN` (voir `README.md`),
sinon Socket.IO est refusé.

## S6 — Disponibilité 48 h

```bash
systemctl status mongod redis-server mosquitto --no-pager
watch -n 60 'curl -s localhost:3001/api/system/status'
```

Indicateurs : uptime des services et du backend, continuité du flux (pas d'interruption > 60 s),
RSS stable (`htop`). La disponibilité n'est démontrée que par une mesure de cette durée.

## Test d'usurpation (sécurité)

Quatre vecteurs : (1) publication MQTT anonyme, (2) Socket.IO sans jeton, (3) `POST /message` sans
`Authorization`, (4) client MQTT **authentifié** V1 publiant sur son topic avec `vehicleId: V2`.

```bash
cd backend
# APRÈS (prototype sécurisé) : les 4 vecteurs doivent être REFUSÉS (code de sortie 0)
node tools/test-spoofing.js --mode after --ca /etc/mosquitto/certs/ca.crt \
     --username vehicle_V1 --password "$MOSQUITTO_PASSWORD_vehicle_V1" | tee ../spoofing_after.txt

# AVANT : sur l'ancienne version non sécurisée (broker 1883 anonyme, sans jetons)
git worktree add ../proto-before e19b0f3     # état antérieur aux corrections
#   ... démarrer ce prototype et son broker non sécurisé (arrêter le prototype sécurisé), puis,
#   depuis le dossier backend du prototype SÉCURISÉ (qui contient le script de test) :
node tools/test-spoofing.js --mode before | tee ../spoofing_before.txt
```

Un vecteur « NON EXÉCUTÉ » donne le code de sortie 2 : le résultat est alors incomplet. Le mode
`before` laisse une position de V2 dans MongoDB (purger avant S3). Le test s'exécute contre le
vrai broker et le vrai serveur ; les sorties brutes vont en annexe.

## Récapitulatif des hypothèses

| Test | Hypothèse vérifiée | Verdict attendu |
|------|--------------------|-----------------|
| S1   | H1 architecture modulaire | Latence < 5 s, flux continu |
| S2   | H2 continuité en réseau dégradé | Pertes faibles, reconnexions OK |
| S3   | H2 store-and-forward | Aucune perte d'historique, 0 doublon (comptage MongoDB) |
| S4   | H1 passage à l'échelle | Latence stable quand la charge augmente |
| S5   | H3 accessibilité terminaux modestes | PWA fonctionnelle sur 2-4 Go RAM (HTTPS, 3G) |
| S6   | H2 disponibilité | Uptime 48 h, flux sans coupure |

Les hypothèses H1 à H3 doivent être formulées de façon réfutable dans l'introduction du mémoire ;
ce tableau n'en est que le rappel.
