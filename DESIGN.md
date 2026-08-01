# DESIGN.md — Système de design « SuiviBus »

Prototype académique de suivi temps réel de 5 véhicules de transport urbain.

Deux identités, une seule cartographie :

| | PWA usager | Dashboard opérateur |
|---|---|---|
| Moment | Jour, depuis la rue | Nuit, depuis le poste |
| Humeur | Claire, lisible au soleil, épurée | Sombre, dense, orientée exceptions |
| Mot-clé | Propre | Moderne / contrôle |

Le teal de l'app publique et le cyan de la salle de contrôle sont **la même
intention à deux moments de la journée**.

---

## 1. Principes

1. **Le statut d'abord.** L'état d'un véhicule (conforme / retard / coupure)
   prime sur toute autre information. Feux sémantiques vert/ambre/rouge partout.
2. **Une seule source de vérité visuelle.** Couleurs de ligne, seuils d'état et
   fraîcheur sont partagés entre les deux identités (définis dans
   `config/vehicles.json` et `dashboard-operateur/src/config.js`).
3. **Les chiffres ne « tremblent » pas.** `font-variant-numeric: tabular-nums`
   sur toutes les valeurs numériques, `JetBrains Mono` pour les IDs et horodatages.
4. **L'exception attire l'œil.** Dans le dashboard, la couleur ne décore pas :
   elle signale un écart (retard 🟠, coupure 🔴).
5. **Toujours dire depuis quand.** Chaque véhicule affiche
   « mis à jour il y a X s » — la fraîcheur est un indicateur aussi important que la position.

---

## 2. Données partagées (source de vérité)

- Couleurs de ligne :
  - L1 « Centre-Ville » : `#0B7A3B` (vert)
  - L2 « Aéroport » : `#1A5FB4` (bleu)
- Seuils d'état (configurables, `config.js`) :
  - `< 45 s` → **conforme** (vert)
  - `45 s – 180 s` → **retard modéré** (ambre)
  - `> 180 s` → **coupure** (rouge)
- Vocabulaire d'état : `conforme` / `retard modéré` / `coupure` (jamais de jargon technique dans l'UI).

---

## 3. Identité A — PWA usager (jour, lumineux)

### Palette

| Rôle | Couleur |
|---|---|
| Accent (émeraude) | `#00A693` |
| Accent encre (texte sur accent clair) | `#007F73` |
| Sur accent | `#FFFFFF` |
| Fond | `#F6F8FB` |
| Surface | `#FFFFFF` |
| Surface 2 | `#EEF1F5` |
| Bordure | `#E4E7EC` |
| Texte | `#101828` |
| Atténué | `#667085` |
| OK | `#16A34A` |
| Retard | `#F59E0B` |
| Coupure | `#DC2626` |
| Info | `#2563EB` |

### Typographie

- **Outfit** — display/titres (700), corps/UI (400–500).
- **JetBrains Mono** — IDs véhicules, horodatages, chiffres d'instrument.
- Chargées via Google Fonts (`Outfit` + `JetBrains Mono`).

### Composants clés

- **Carte plein écran** avec légende de lignes en chips (couleur + numéro mono).
- **Carte-bas (bottom-sheet)** : ligne (pastille L1/L2), ID véhicule, ligne+destination,
  vitesse `km/h`, état, « mis à jour il y a X s ».
- **Bouton primaire** émeraude sur fond blanc ; secondaire = bordure émeraude, texte encre ;
  fantôme = bordure neutre, texte atténué.
- **Pill d'état** : pastille + libellé, fond teinté à 12 % de la couleur sémantique.
- **Indicateur EN DIRECT** : point pulsant vert + label.

---

## 4. Identité B — Dashboard opérateur (nuit, contrôle)

### Palette

| Rôle | Couleur |
|---|---|
| Accent (cyan) | `#38BDF8` |
| Sur accent | `#06202E` |
| Fond | `#0E1116` |
| Surface | `#151A22` |
| Surface 2 | `#1B212B` |
| Bordure | `#232B37` |
| Texte | `#E6EAF0` |
| Atténué | `#9AA4B2` |
| OK | `#22C55E` |
| Retard | `#F59E0B` |
| Coupure | `#EF4444` |

### Typographie

- **Geist** — titres (700), corps/UI (400–500). Chargée via `@fontsource-variable/geist`.
- **JetBrains Mono** — IDs véhicules, retards, mesures.

### Composants clés

- **Rangée de KPIs** : total véhicules, en service, retards, coupures —
  le nombre colore selon l'état.
- **Carte + rail latéral** : carte à gauche, liste triable/filtrable à droite.
- **Filtres** : par ligne, par état (Normal / Retard / Coupure).
- **Ligne de véhicule** : bordure gauche colorée par état, ID mono, ligne+vitesse,
  dernière mise à jour, statut.
- **Sélecteur carte** : en cas de coupure, encart au coin de la carte
  (ID · état · « dernière position il y a X »).
- **Statut de chaîne** : badges broker UP / socket connecté en tête.

---

## 5. Composants partagés

| Composant | Spéc |
|---|---|
| Pill d'état | Pastille 8 px + libellé, fond teinté, texte sémantique |
| Badge de ligne | `JetBrains Mono`, fond teinté 13 %, couleur de ligne |
| Fraîcheur | « mis à jour il y a X s » · `JetBrains Mono` · tabular-nums |
| Alerte | Icône sémantique + titre en gras + détail (seuil atteint, attente store-and-forward) |
| Marqueur carte | Pastille ligne/état, bord blanc, ID en dessous |

---

## 6. Livrables

- Maquette interactive : `docs/design-preview.html` (bascule jour/nuit).
- Application PWA : `pwa-usager/` (identité A).
- Dashboard : `dashboard-operateur/src/` (identité B).

## 7. Changelog

- **v1 (2026-07-31)** : création du système, identités A/B, données partagées, preview.
