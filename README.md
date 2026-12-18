# @blckdvc/homebridge-diagral-eone

Plugin Homebridge pour les alarmes **Diagral e-One** (box **DIAG56AAX**), exposées dans Apple Maison comme un système de sécurité. Portage du plugin Jeedom, mais basé sur l'**API cloud officielle** Diagral (la même que `pydiagral`), pas sur l'ancienne API PHP non officielle.

> Projet indépendant, non affilié à Diagral. Une alarme est un équipement de sécurité : l'utilisation se fait à vos risques.

## Prérequis
- Box Diagral DIAG56AAX et compte Diagral.
- Numéro de série de la box (14 caractères, étiquette QR code à l'intérieur de la box).
- Code PIN maître.

## Configuration
Dans Homebridge UI : renseigner `serialId`, `pinCode`, puis **une seule fois** `username` / `password`. Le plugin crée une clé API, la stocke dans `diagral-eone-keys.json` (droits 600, dossier de stockage Homebridge). Vous pouvez ensuite retirer email et mot de passe de la configuration.

| Mode HomeKit | Défaut | Action Diagral |
|---|---|---|
| Domicile | présence | `presence` |
| Absent | marche totale | `start` |
| Nuit | marche partielle 1 | `partial_start_1` |
| Désarmé | — | `stop` |

Chaque mode est réassignable ou désactivable.

## Fonctionnement
- Authentification : HMAC-SHA256 de `timestamp.serial.apiKey` (en-têtes `X-HMAC`, `X-TIMESTAMP`, `X-APIKEY`, `X-PIN-CODE`).
- Mise à jour d'état par **polling** (60 s par défaut, 15 s minimum). Le cloud Diagral limite les requêtes : ne descendez pas trop bas.
- `TEMPO_GROUP` (temporisation de sortie) : la cible passe en armé, l'état courant ne change qu'à la fin du délai.

## Hors périmètre actuel
Webhooks (push), anomalies, capteurs, activation par groupes : l'API les permet (voir `diagralApi.ts`), à ajouter selon besoin.

## Licence
GPL-3.0-or-later (protocole et logique dérivés de `pydiagral`, GPL-3.0).
