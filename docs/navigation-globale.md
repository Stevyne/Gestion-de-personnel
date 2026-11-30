# Navigation et préchargement initial complet

> **Mode actuel :** le préchargement est désactivé par défaut. La navigation
> lit les pages à la demande et les modifications ne reconstruisent pas
> d’instantané. La description de l’instantané ci-dessous concerne uniquement
> une réactivation explicite avec `PRELOAD_ENABLED=true`.

## Comportement livré

Après la connexion ou le rechargement du document, TeamSphere prépare une **copie
privée en mémoire de toutes les lectures autorisées au compte**. Le voile initial
reste affiché pendant la réception et la préparation de cet ensemble. La copie
ne devient utilisable qu'après réception du marqueur final de succès : une
interruption ou un dépassement de budget ne valide jamais une première page ou
un ensemble partiel.

Une fois cette préparation terminée :

- les pages, fiches, formulaires de lecture, popups et panneaux d'activité se
  montent depuis la copie, sans nouveau GET de page, script, style ou avatar ;
- recherche globale, filtres, tri et pagination utilisent les ensembles complets
  déjà reçus, et non seulement les lignes de la première pagination ;
- le calendrier et les soldes acceptent aussi des années non proposées dans le
  sélecteur initial ; le calcul conserve les règles et arrondis du serveur ;
- une **action POST** reste envoyée au serveur pour contrôle et enregistrement.
  Sa réponse met à jour la copie avec les seuls changements de cette action ;
- les écritures d'autres utilisateurs restent invisibles dans la copie jusqu'au
  bouton **Actualiser les données** ou à un rechargement explicite du document ;
- aucun polling de messages/notifications ne resynchronise silencieusement les
  données. Leurs compteurs changent avec les actions propres ou une actualisation.

L'en-tête, le tiroir mobile, les confirmations et le panneau d'activité restent
en place ; seul `<main id="appMain">` change. Titres, focus, ancres,
Précédent/Suivant et défilement sont conservés par le contrôleur de navigation.
Les onglets du dashboard restent locaux et ne déclenchent aucun voile.

**Hors ligne**, les lectures de la copie déjà chargée restent possibles. Les
écritures ne sont pas mises en file d'attente : une erreur de POST est signalée,
sans repli GET ni resoumission automatique. Ce n'est pas une application installée
hors ligne : il faut le réseau pour ouvrir une nouvelle session ou un nouveau
document, actualiser la copie, enregistrer une action ou télécharger un fichier.

## Périmètre et exceptions explicites

La liste blanche `READ_ENDPOINTS` comprend les écrans de lecture et leurs
formulaires : employés et fiches, départements, contrats et départs ; présences,
historique, absences et justificatifs ; congés, permissions, soldes et calendrier ;
espace personnel, documents, recherche et rapports HTML ; stock, exemplaires,
inventaires, maintenance et prestataires ; compétences et objectifs ; recrutement ;
comptes, profil, messagerie, notifications et les quatre entrées du dashboard.
Les raccourcis redirigeant vers une liste, y compris les résultats de recherche
« département → matériels », sont résolus dans la copie.

Les limites de pagination des listes, de notifications, de messages, de documents
et de mouvements sont levées **uniquement pendant la construction interne**.
Les blocs volontairement synthétiques des dashboards et de l'accueil personnel
restent des aperçus ; leurs listes complètes liées sont également préparées.
L'index global contient tous les résultats des catégories de la recherche
existante. L'autocomplétion n'en affiche que quatre par groupe ; la page complète
filtre l'index entier. Chaque résultat possède une identité stable, même quand
plusieurs documents ou comptes partagent la même URL de destination.

Ne sont pas transformés en lectures locales :

- connexion/déconnexion, ouvertures explicites d'un nouveau document/onglet et
  liens marqués `data-native-navigation` ;
- exports PDF/Excel, pièces jointes, téléchargements et impressions dédiées.
  Ils restent des demandes explicites au serveur, recontrôlent les droits et
  peuvent donc refléter la base courante ; leurs fichiers ne sont pas tous
  téléchargés au démarrage ;
- endpoints techniques ou nouvelles routes non auditées pour l'instantané.

L'aperçu HTML personnalisé d'un reçu de paie est, lui, local : montant, lettres,
sections et dates proviennent des données figées et de la saisie. Le bouton PDF
reste un export serveur explicite.

Sans JavaScript, les liens et formulaires Flask classiques restent disponibles.
`PRELOAD_ENABLED=false` est le **mode par défaut** : il active la
navigation progressive antérieure, avec GET à chaque visite. Il ne fournit pas
les garanties de copie figée décrites ici et ne s'active pas automatiquement en
cas d'erreur de préchargement.

## Construction serveur et publication atomique

`services/prechargement.py` redispatche les vues Flask dans leurs contrôles
habituels de session, rôle et département. Il n'utilise ni compte technique,
ni appel HTTP serveur→serveur, ni contexte Jinja brut sérialisé.

La requête initiale porte :

```text
X-App-Navigation: 1
X-App-Snapshot: build
X-App-Identity: identifiant:rôle
X-App-Version: empreinte-du-code
```

Le cookie signé et les gardes serveur restent indispensables ; ces en-têtes ne
sont pas des justificatifs d'autorisation. Le contexte privé
`teamsphere.prechargement` n'est pas activable par un en-tête HTTP client.

Une transaction PostgreSQL **READ ONLY / REPEATABLE READ** garantit une vue
cohérente de toutes les lectures du chargement. Les vues internes empruntent la
même connexion. Pendant cette construction, les GET n'écrivent ni lectures de
conversations, ni membres d'annonces, ni audit de consultation de paie, ni soldes,
ni activité de session. Visiter ensuite une page locale n'envoie pas ces effets
au serveur ; les actions POST explicites, dont « marquer comme lu », restent
opérantes.

Le flux privé NDJSON contient pages, alias, fragments, index et ressources. Les
scripts, CSS et images de présentation autorisés sont incorporés en mémoire ;
les URL de ressources CSS sont incorporées côté serveur. Le client prépare un
nouvel ensemble à part, vérifie son identité, sa version et son achèvement,
puis publie cet ensemble d'un seul coup. Le HTML est analysé dans des éléments
`template` inertes afin de ne pas déclencher prématurément un chargement d'image.

## Actions propres et isolation d'autres sessions

Une action suivie porte `X-App-Snapshot-Action: 1`, l'identité et la version de la
copie. CSRF et les contrôles métier existants restent appliqués.

`services/instantane_action.py` :

1. revalide rôle, compte actif, session révoquée et portée avant l'action ;
2. ouvre une transaction **REPEATABLE READ** et construit un inventaire AVANT ;
3. exécute l'action avec une façade qui diffère les commits métier ;
4. construit l'inventaire APRÈS dans la même transaction et calcule le delta ;
5. ne commet la transaction SQL qu'après construction complète du résultat.

Les écritures étrangères déjà présentes sont identiques dans AVANT et APRÈS ;
celles commises ensuite ne sont pas visibles dans cette transaction. Le client
fusionne donc sa base figée avec **APRÈS − AVANT**, au lieu de remplacer ses pages
par le dernier rendu global. Listes/index utilisent des identifiants stables,
champs et classes/styles une fusion à trois voies, compteurs et graphiques des
différences, moyennes leurs sommes et dénominateurs. Les nouvelles collections
vides sont reconstruites sans reprendre les lignes étrangères.

Un échec d'inventaire provoque un rollback SQL et aucune publication partielle.
Cette atomicité concerne PostgreSQL : elle n'est pas une transaction distribuée
avec un stockage de fichiers/objets ou un service externe. Une coupure réseau
après réception d'un POST peut laisser son résultat inconnu côté navigateur :
**actualiser pour vérifier avant de soumettre à nouveau**.

## Sécurité et durée de vie

- Préchargements, fragments et réponses d'action : `Cache-Control: private,
  no-store`, avec `Vary` sur cookie et en-têtes de représentation appropriés.
- Pas de `localStorage`, `sessionStorage`, IndexedDB, Service Worker ni cache
  partagé de données privées. Fermer/recharger le document abandonne sa copie.
- Pas de remplacement global de `fetch`, d'`eval`, de `new Function` ni de CDN.
  La CSP, les ACL, les règles d'avatars et le masquage de liens sont conservés.
- `configurer_navigation(app)` reste enregistré **avant le masqueur de liens**
  (les `after_request` s'exécutent dans l'ordre inverse).
- Identité/version incompatible, retrait de droits, désactivation ou révocation
  détectés lors d'une action donnent un refus 409 et l'effacement de la copie.
  Une déconnexion ou un changement de compte signalé par un autre onglet de
  même origine efface aussi le contenu privé, via `BroadcastChannel`.
- Sans aucune nouvelle requête, le serveur ne peut pas retirer à distance les
  données déjà reçues : la révocation est vérifiée au prochain échange serveur.
  Une restauration BFCache conserve sa copie mémoire sans GET automatique.
- La version inclut templates, JS, CSS et code serveur. Déployer les fichiers
  ensemble, redémarrer **tous les workers**, puis actualiser les navigateurs.

## Configuration et capacité

| Variable | Défaut | Effet |
|---|---:|---|
| `PRELOAD_ENABLED` | `false` | Activer explicitement pour utiliser le préchargement complet. |
| `PRELOAD_MAX_BYTES` | `134217728` | Budget du flux sérialisé, soit 128 Mio. |
| `PRELOAD_MAX_SECONDS` | `600` | Délai maximal d'un inventaire serveur. |

Un dépassement produit une erreur visible, **jamais une copie réduite**. Le budget
du flux n'est pas une limite du tas JavaScript : DOM, représentations sources et
modèles préparés consomment davantage de mémoire. Le navigateur attend au plus
660 secondes pour le préchargement ; augmenter le budget serveur au-delà exige
aussi d'adapter ce délai client et les limites des intermédiaires.

Le coût est volontairement payé au démarrage, puis deux inventaires sont
construits pour chaque action suivie. Ce coût croît avec le nombre de fiches et
la taille du compte ; il faut le mesurer avec les données réelles. Les mesures
locales de la livraison ne sont pas un test de charge ni une garantie de délai
en production. Les réglages Render restent à deux workers/quatre threads ; les
timeouts du proxy et du serveur doivent être vérifiés pour les gros comptes.
Aucune dépendance applicative ni migration de schéma supplémentaire n'est requise.

## Erreurs, chargement et API cliente

Le voile couvre la préparation initiale, les actualisations explicites et les
écritures. Les visites, filtres et panneaux locaux n'en ouvrent pas. Toutes les
fins suivies sont idempotentes et libérées dans `finally`.

- Flux interrompu/incomplet : erreur persistante avec réessai et actualisation.
- Fiche absente de la copie ou erreur locale : message, sans GET caché de repli.
- Action échouée : pas de resoumission automatique et copie non resynchronisée.
- Réponse obsolète d'une navigation annulée : elle n'est pas montée à la place
  de la nouvelle page.

Les APIs internes `AppNavigation.visit(url)` et `AppPage.ready/onCleanup` gardent
leur contrat. Le cycle `app:page-before-change` / `app:page-ready` démonte et
rebranche les scripts de page, sans faux événement global `DOMContentLoaded`.
Chart.js reste chargé une fois, ses instances étant détruites à la sortie.

`AppSnapshot` expose notamment `ready`, `loading`, `stats`, `refresh()`,
`resolve(url)`, `read(url)`, `mutate(url, options)` et `clear()`. Ajouter une vue
exige d'auditer son accès, les effets de ses GET, ses liens de détail et ses
ressources ; ajouter des filtres exige des métadonnées et un traitement local.
Utiliser `requestSubmit()`, non `form.submit()`, pour conserver confirmations,
validation et interception des actions. Ne pas ajouter de fetch de lecture ni de
polling à un script de vue sous préchargement.

## Vérifications

Les tests livrés couvrent notamment les périmètres de cinq rôles, l'absence
d'écriture au préchargement, les jeux au-delà des anciennes limites, le refus
d'une copie incomplète, les transactions/deltas, les gardes de session et les
calculs locaux. Commandes sur une **base PostgreSQL de test distincte** :

```sh
python -m pytest -q
node --test tests/js/*.test.cjs
```

Les fixtures vident leurs tables : **ne jamais pointer `DATABASE_URL` ou
`TEST_DATABASE_URL` sur les données réelles**. Les scénarios Chromium de validation
utilisent une deuxième base isolée ; résultats effectifs dans `VERIFICATIONS.json`
de la livraison. Pas de validation distante, charge multiworker, Firefox/Safari
ou téléphone physique prétendus par ces rapports.

### Diagnostic d'un flux interrompu sur Render

Le serveur journalise désormais l'issue (`termine`, `erreur` ou `interrompu`),
la phase, le nombre de pages, les octets et la durée, sans journaliser les pages
ou données personnelles. Une erreur Python produit aussi une trace « Préchargement
privé interrompu ». Un arrêt brutal du processus (OOM, SIGKILL) peut empêcher
l'écriture de ces messages : examiner également les événements Render, la mémoire
et les messages Gunicorn. Côté navigateur, une fin de flux sans `complete` reste
un échec, même si des pages ont déjà été reçues.

Le Blueprint allonge le délai de renouvellement gracieux des workers à 675 s et
le timeout de vivacité Gunicorn à 720 s : cela évite qu'un renouvellement pendant
un long flux ne le coupe après 30 s. Avec `--threads 4`, `--timeout` n'est pas
une limite normale de durée d'une requête. Cette modification peut aussi retarder
la détection d'un worker bloqué et les redémarrages ; les limites imposées par
Render ou un autre intermédiaire restent indépendantes. Elle ne remédie pas à
un manque de mémoire ou une coupure réseau. `autoDeployTrigger: 'off'` : déployer
manuellement et vérifier la configuration effective du service pour appliquer le
changement. Si les budgets du préchargement sont modifiés, adapter ces valeurs.
