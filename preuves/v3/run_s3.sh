#!/usr/bin/env bash
set -u
cd ~/val_run/backend
P=~/preuves_session
broker_up() { sudo systemctl start mosquitto; sleep 2; sudo systemctl is-active mosquitto; }
trap 'echo "$(date -Is) INTERRUPTION DETECTEE -> broker relance"; broker_up' EXIT
{
echo "===== S3 - coupure reelle 30 min - lance $(date -Is) ====="
mongosh prototype_val --quiet --eval 'db.positions.deleteMany({}); print("restantes="+db.positions.countDocuments({}))'
. /home/sysprobs/memoire/config/mosquitto/credentials.generated.env
date -Is | tee $P/T4_t0.txt
for V in V1 V2 V3 V4 V5; do
  eval "PW=\$MOSQUITTO_PASSWORD_vehicle_$V"
  MQTT_URL=mqtts://localhost:8883 MQTT_CA_FILE=/etc/mosquitto/certs/ca.crt \
  MQTT_USERNAME="vehicle_$V" MQTT_PASSWORD="$PW" \
  nohup node tools/simulate.js --vehicle-ids $V --interval 10000 --duration-min 40 > $P/T4_sim_$V.log 2>&1 &
done
echo "2 min nominal avant coupure..."; sleep 120
sudo systemctl stop mosquitto
date -Is | tee $P/T4_coupure_debut.txt
echo "COUPURE $(cat $P/T4_coupure_debut.txt) - mosquitto: $(sudo systemctl is-active mosquitto)"
nslookup localhost >/dev/null 2>&1; sudo ss -ltn | grep 8883 || echo "8883 ferme"
echo "attente 30 min..."; sleep 1800
sudo systemctl start mosquitto
date -Is | tee $P/T4_coupure_fin.txt
echo "RETABLISSEMENT $(cat $P/T4_coupure_fin.txt) - mosquitto: $(sudo systemctl is-active mosquitto)"
sudo ss -ltn | grep 8883
echo "attente fin sims..."; wait
date -Is | tee $P/T4_fin.txt
CUT_DEB=$(cat $P/T4_coupure_debut.txt); CUT_FIN=$(cat $P/T4_coupure_fin.txt)
mongosh prototype_val --quiet --eval "
const deb=new Date('$CUT_DEB'), fin=new Date('$CUT_FIN');
print('fenetre coupure: '+deb.toISOString()+' -> '+fin.toISOString()+' = '+((fin-deb)/60000)+' min');
print('documents totaux='+db.positions.countDocuments({}));
['V1','V2','V3','V4','V5'].forEach(v=>{
  const n=db.positions.countDocuments({vehicleId:v});
  const dans=db.positions.countDocuments({vehicleId:v, timestamp:{\$gte:deb,\$lte:fin}});
  const distinct=db.positions.distinct('timestamp',{vehicleId:v}).length;
  const rejoue=db.positions.countDocuments({vehicleId:v, timestamp:{\$gte:deb,\$lte:fin}, receivedAt:{\$gt:fin}});
  const ts=db.positions.find({vehicleId:v,timestamp:{\$gte:deb,\$lte:fin}},{timestamp:1}).sort({timestamp:1}).toArray().map(r=>r.timestamp.getTime());
  let g=0; for(let i=1;i<ts.length;i++){const d=ts[i]-ts[i-1]; if(d>g)g=d;}
  print('  '+v+': total='+n+' | fenetre='+dans+' (attendu ~180) | rejouees='+rejoue+' | doublons='+(n-distinct)+' | ecart_max_ms='+g);
});
const arr=db.positions.find({},{receivedAt:1,timestamp:1}).toArray().map(r=>r.receivedAt-r.timestamp).sort((a,b)=>a-b);
const q=p=>arr[Math.floor(p*(arr.length-1))];
print('latence globale ms: n='+arr.length+' p50='+q(0.5)+' p95='+q(0.95)+' max='+arr[arr.length-1]);
print('anomalie (fenetre recue avant fin coupure)='+db.positions.countDocuments({timestamp:{\$gte:deb,\$lte:fin}, receivedAt:{\$lte:fin}}));
" | tee $P/T4_synthese.txt
grep -h -E "reconnect|flush|fin de simulation" $P/T4_sim_*.log | tail -n 15 | tee $P/T4_sims_tail.txt
echo "===== S3 TERMINE $(date -Is) ====="
} 2>&1
