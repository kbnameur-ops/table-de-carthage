-- ═══════════════════════════════════════════════════════════
-- La Table de Carthage — schéma Postgres (Vercel Postgres / Neon)
-- Les montants sont en centimes d'euro (entiers) : jamais de
-- flottant sur de l'argent, 0.1 + 0.2 ne fait pas 0.3.
-- Les dates métier (réservation, retrait, naissance...) restent en
-- texte ISO 'YYYY-MM-DD' / 'HH:MM' plutôt qu'en DATE/TIME natifs :
-- elles sont comparées et affichées comme de simples chaînes partout
-- dans le code JS (ex. date >= aujourdHui), et un DATE natif renvoyé
-- par le pilote sous forme d'objet aurait fallu retraiter à chaque
-- lecture. Seules les horodatages purement techniques (cree_le,
-- expire_le, le) sont en TIMESTAMPTZ.
-- ═══════════════════════════════════════════════════════════

-- ── La carte ──────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS categories (
  id        INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  slug      TEXT    NOT NULL UNIQUE,
  nom       TEXT    NOT NULL,
  accroche  TEXT    NOT NULL DEFAULT '',
  position  INTEGER NOT NULL DEFAULT 0,
  visible   BOOLEAN NOT NULL DEFAULT true
);

CREATE TABLE IF NOT EXISTS plats (
  id           INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  categorie_id INTEGER NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
  nom          TEXT    NOT NULL,
  description  TEXT    NOT NULL DEFAULT '',
  prix_cents   INTEGER NOT NULL CHECK (prix_cents >= 0),
  photo        TEXT,                          -- URL Vercel Blob (ou chemin local en dev)
  vegetarien   BOOLEAN NOT NULL DEFAULT false,
  signature    BOOLEAN NOT NULL DEFAULT false,
  a_emporter   BOOLEAN NOT NULL DEFAULT true,
  position     INTEGER NOT NULL DEFAULT 0,
  visible      BOOLEAN NOT NULL DEFAULT true
);
CREATE INDEX IF NOT EXISTS idx_plats_categorie ON plats(categorie_id, position);

-- ── Services et capacité ──────────────────────────────────
-- jours : chaînes de chiffres 1..7 (1 = lundi), ex. '123456' = lundi au samedi
CREATE TABLE IF NOT EXISTS services (
  id             INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  nom            TEXT    NOT NULL,
  jours          TEXT    NOT NULL,
  debut          TEXT    NOT NULL,            -- 'HH:MM'
  fin            TEXT    NOT NULL,            -- 'HH:MM'
  tables_total   INTEGER NOT NULL CHECK (tables_total   >= 0),
  couverts_total INTEGER NOT NULL CHECK (couverts_total >= 0),
  pas_minutes    INTEGER NOT NULL DEFAULT 30 CHECK (pas_minutes > 0),
  actif          BOOLEAN NOT NULL DEFAULT true,
  position       INTEGER NOT NULL DEFAULT 0
);

-- Fermetures exceptionnelles (congés, jour férié, privatisation)
CREATE TABLE IF NOT EXISTS fermetures (
  id     INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  date   TEXT NOT NULL UNIQUE,                -- 'YYYY-MM-DD'
  motif  TEXT NOT NULL DEFAULT ''
);

-- ── Clients ───────────────────────────────────────────────
-- L'accès se fait par téléphone + date de naissance. Le téléphone
-- est stocké normalisé (chiffres uniquement) pour que 06 12 34 56 78,
-- 0612345678 et +33612345678 désignent bien la même personne.
CREATE TABLE IF NOT EXISTS clients (
  id               INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  prenom           TEXT NOT NULL,
  nom              TEXT NOT NULL,
  email            TEXT NOT NULL,
  telephone        TEXT NOT NULL UNIQUE,      -- normalisé
  telephone_saisi  TEXT NOT NULL,             -- tel que tapé, pour l'affichage
  date_naissance   TEXT NOT NULL,             -- 'YYYY-MM-DD'
  notes            TEXT NOT NULL DEFAULT '',
  cree_le          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_clients_email ON clients(email);

-- ── Réservations ──────────────────────────────────────────
CREATE TABLE IF NOT EXISTS reservations (
  id          INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  reference   TEXT    NOT NULL UNIQUE,
  client_id   INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  service_id  INTEGER REFERENCES services(id) ON DELETE SET NULL,
  date        TEXT    NOT NULL,               -- 'YYYY-MM-DD'
  heure       TEXT    NOT NULL,               -- 'HH:MM'
  couverts    INTEGER NOT NULL CHECK (couverts > 0),
  motif       TEXT    NOT NULL DEFAULT 'Réservation',
  message     TEXT    NOT NULL DEFAULT '',
  statut      TEXT    NOT NULL DEFAULT 'en_attente'
              CHECK (statut IN ('en_attente','confirmee','honoree','annulee','absente')),
  cree_le     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_resa_date ON reservations(date, heure);
CREATE INDEX IF NOT EXISTS idx_resa_client ON reservations(client_id, date);

-- ── Commandes à emporter ──────────────────────────────────
CREATE TABLE IF NOT EXISTS commandes (
  id          INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  reference   TEXT    NOT NULL UNIQUE,
  client_id   INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  date        TEXT    NOT NULL,               -- retrait : 'YYYY-MM-DD'
  heure       TEXT    NOT NULL,               -- retrait : 'HH:MM'
  total_cents INTEGER NOT NULL CHECK (total_cents >= 0),
  message     TEXT    NOT NULL DEFAULT '',
  statut      TEXT    NOT NULL DEFAULT 'en_attente'
              CHECK (statut IN ('en_attente','confirmee','prete','retiree','annulee')),
  cree_le     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_cmd_date ON commandes(date, heure);
CREATE INDEX IF NOT EXISTS idx_cmd_client ON commandes(client_id, date);

-- Le nom et le prix sont recopiés : une commande passée doit rester
-- lisible même si le plat est renommé ou retiré de la carte ensuite.
CREATE TABLE IF NOT EXISTS commande_lignes (
  id          INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  commande_id INTEGER NOT NULL REFERENCES commandes(id) ON DELETE CASCADE,
  plat_id     INTEGER REFERENCES plats(id) ON DELETE SET NULL,
  nom         TEXT    NOT NULL,
  prix_cents  INTEGER NOT NULL CHECK (prix_cents >= 0),
  quantite    INTEGER NOT NULL CHECK (quantite > 0)
);
CREATE INDEX IF NOT EXISTS idx_lignes_commande ON commande_lignes(commande_id);

-- ── Comptes du salon ──────────────────────────────────────
CREATE TABLE IF NOT EXISTS admins (
  id            INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE,
  mot_de_passe  TEXT NOT NULL,                -- scrypt : sel:empreinte
  nom           TEXT NOT NULL DEFAULT '',
  cree_le       TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ── Sessions ──────────────────────────────────────────────
-- Une ligne par navigateur, dès la première visite (role='invite').
-- La connexion client ou salon met à jour role/sujet_id sur la même ligne :
-- le jeton CSRF reste valable, pas besoin de le régénérer à la connexion.
CREATE TABLE IF NOT EXISTS sessions (
  id         TEXT    PRIMARY KEY,
  role       TEXT    NOT NULL DEFAULT 'invite' CHECK (role IN ('invite','client','admin')),
  sujet_id   INTEGER,
  csrf_token TEXT    NOT NULL,
  expire_le  TIMESTAMPTZ NOT NULL,
  cree_le    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_sessions_expire ON sessions(expire_le);

-- ── Anti-force brute et anti-abus ──────────────────────────
CREATE TABLE IF NOT EXISTS tentatives (
  id  INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  cle TEXT NOT NULL,                          -- 'client:0612345678' ou 'admin:ip'
  le  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_tentatives_cle ON tentatives(cle, le);

-- ── Réglages ──────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS reglages (
  cle    TEXT PRIMARY KEY,
  valeur TEXT NOT NULL
);

-- ═══════════════════════════════════════════════════════════
-- v2 — Capacité par tables réelles, et gestion d'équipe
-- Ces blocs sont idempotents (IF NOT EXISTS) : le même fichier
-- s'applique à une base neuve comme à une base déjà en service.
-- ═══════════════════════════════════════════════════════════

-- ── Les tables de la salle ─────────────────────────────────
-- Rattachées à un service : la salle peut être découpée autrement
-- le midi et le soir (terrasse fermée, tables rapprochées...).
CREATE TABLE IF NOT EXISTS tables_resto (
  id         INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  service_id INTEGER NOT NULL REFERENCES services(id) ON DELETE CASCADE,
  nom        TEXT    NOT NULL,                    -- 'T1', 'Terrasse 3'
  couverts   INTEGER NOT NULL CHECK (couverts > 0),
  position   INTEGER NOT NULL DEFAULT 0,
  actif      BOOLEAN NOT NULL DEFAULT true
);
CREATE INDEX IF NOT EXISTS idx_tables_service ON tables_resto(service_id, position);

-- Une réservation occupe une table précise, assignée à la confirmation.
ALTER TABLE reservations ADD COLUMN IF NOT EXISTS table_id INTEGER REFERENCES tables_resto(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_resa_table ON reservations(table_id, date, heure);

-- L'autre façon d'occuper une table : le salon la coche occupée
-- (client sans réservation, table réservée au personnel, service en cours).
CREATE TABLE IF NOT EXISTS occupations (
  id        INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  table_id  INTEGER NOT NULL REFERENCES tables_resto(id) ON DELETE CASCADE,
  date      TEXT    NOT NULL,                     -- 'YYYY-MM-DD'
  heure     TEXT    NOT NULL,                     -- 'HH:MM'
  couverts  INTEGER NOT NULL DEFAULT 0 CHECK (couverts >= 0),
  note      TEXT    NOT NULL DEFAULT '',
  cree_le   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (table_id, date, heure)
);
CREATE INDEX IF NOT EXISTS idx_occupations_jour ON occupations(date, heure);

-- La capacité vient désormais de la somme des tables : ces deux colonnes
-- ne sont plus lues nulle part, mais restent en base pour ne pas perdre
-- la configuration d'origine d'un service déjà créé.
ALTER TABLE services ALTER COLUMN tables_total   SET DEFAULT 0;
ALTER TABLE services ALTER COLUMN couverts_total SET DEFAULT 0;

-- ── Équipe : planning prévisionnel et présence réelle ──────
CREATE TABLE IF NOT EXISTS employes (
  id        INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  prenom    TEXT    NOT NULL,
  nom       TEXT    NOT NULL,
  poste     TEXT    NOT NULL DEFAULT '',          -- 'Salle', 'Cuisine', 'Plonge'
  telephone TEXT    NOT NULL DEFAULT '',
  email     TEXT    NOT NULL DEFAULT '',
  actif     BOOLEAN NOT NULL DEFAULT true,
  cree_le   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Un shift prévu. Une même personne peut en avoir deux le même jour
-- (coupure midi/soir), d'où l'absence de contrainte d'unicité par date.
CREATE TABLE IF NOT EXISTS plannings (
  id         INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  employe_id INTEGER NOT NULL REFERENCES employes(id) ON DELETE CASCADE,
  date       TEXT    NOT NULL,                    -- 'YYYY-MM-DD'
  debut      TEXT    NOT NULL,                    -- 'HH:MM'
  fin        TEXT    NOT NULL,                    -- 'HH:MM'
  note       TEXT    NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_plannings_jour ON plannings(date, debut);
CREATE INDEX IF NOT EXISTS idx_plannings_employe ON plannings(employe_id, date);

-- La présence constatée, saisie en un clic depuis le planning du jour.
-- Séparée du planning : on veut pouvoir comparer prévu et réalisé, et
-- pointer quelqu'un qui n'était pas prévu.
CREATE TABLE IF NOT EXISTS pointages (
  id         INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  employe_id INTEGER NOT NULL REFERENCES employes(id) ON DELETE CASCADE,
  date       TEXT    NOT NULL,
  arrivee    TEXT,                                -- 'HH:MM', NULL tant qu'absent
  depart     TEXT,
  statut     TEXT    NOT NULL DEFAULT 'present'
             CHECK (statut IN ('present','absent','conge','maladie')),
  note       TEXT    NOT NULL DEFAULT '',
  UNIQUE (employe_id, date)
);
CREATE INDEX IF NOT EXISTS idx_pointages_jour ON pointages(date);

-- ── Notifications du salon ─────────────────────────────────
-- Un événement à signaler à l'équipe : nouvelle réservation, nouvelle
-- commande, annulation par un client. Écrites au moment où l'événement se
-- produit, marquées lues depuis le salon. `lien` évite de reconstruire
-- l'URL de destination à l'affichage.
CREATE TABLE IF NOT EXISTS notifications (
  id      INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  type    TEXT    NOT NULL
          CHECK (type IN ('reservation','commande','annulation_reservation','annulation_commande')),
  titre   TEXT    NOT NULL,
  detail  TEXT    NOT NULL DEFAULT '',
  lien    TEXT    NOT NULL DEFAULT '/salon',
  lue     BOOLEAN NOT NULL DEFAULT false,
  cree_le TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Le badge compte les non-lues à chaque page du salon : l'index porte sur
-- `lue` en premier pour que ce COUNT reste immédiat quand l'historique grossit.
CREATE INDEX IF NOT EXISTS idx_notifications_lue ON notifications(lue, cree_le DESC);

-- ═══════════════════════════════════════════════════════════
-- v3 — Service à table : QR code, tablées, commandes sur place
-- ═══════════════════════════════════════════════════════════

-- Le code du QR collé sur la table. Aléatoire et non devinable : avec
-- l'identifiant de la table, n'importe qui pourrait ouvrir une tablée sur
-- une table qu'il n'occupe pas.
ALTER TABLE tables_resto ADD COLUMN IF NOT EXISTS code_qr TEXT;
UPDATE tables_resto SET code_qr = substr(replace(gen_random_uuid()::text, '-', ''), 1, 16) WHERE code_qr IS NULL;
ALTER TABLE tables_resto ALTER COLUMN code_qr SET NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_tables_code_qr ON tables_resto(code_qr);

-- Une tablée : des clients installés à une table, du moment où ils s'y
-- posent jusqu'à l'encaissement. C'est à elle que se rattachent les
-- commandes sur place, y compris celles ajoutées en cours de repas.
CREATE TABLE IF NOT EXISTS tablees (
  id             INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  table_id       INTEGER NOT NULL REFERENCES tables_resto(id) ON DELETE CASCADE,
  client_id      INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  reservation_id INTEGER REFERENCES reservations(id) ON DELETE SET NULL,
  date           TEXT    NOT NULL,            -- 'YYYY-MM-DD', pour les vues par jour
  statut         TEXT    NOT NULL DEFAULT 'ouverte' CHECK (statut IN ('ouverte','fermee')),
  ouverte_le     TIMESTAMPTZ NOT NULL DEFAULT now(),
  fermee_le      TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_tablees_jour ON tablees(date, statut);
CREATE INDEX IF NOT EXISTS idx_tablees_client ON tablees(client_id, statut);

-- Une table ne peut porter qu'une tablée ouverte à la fois : sans cette
-- garantie, deux clients scannant le même QR ouvriraient deux additions
-- concurrentes sur la même table.
CREATE UNIQUE INDEX IF NOT EXISTS idx_tablee_ouverte_unique
  ON tablees(table_id) WHERE statut = 'ouverte';

-- Une commande est soit à emporter, soit servie à une tablée. Les deux ne
-- se mélangent jamais : une commande à emporter reste détachée de toute
-- table, même passée depuis la salle.
ALTER TABLE commandes ADD COLUMN IF NOT EXISTS type TEXT NOT NULL DEFAULT 'emporter';
ALTER TABLE commandes ADD COLUMN IF NOT EXISTS tablee_id INTEGER REFERENCES tablees(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_commandes_tablee ON commandes(tablee_id);

DO $$ BEGIN
  ALTER TABLE commandes ADD CONSTRAINT commandes_type_coherent CHECK (
    (type = 'emporter'  AND tablee_id IS NULL) OR
    (type = 'sur_place' AND tablee_id IS NOT NULL)
  );
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- ═══════════════════════════════════════════════════════════
-- v4 — Cagnotte de fidélité, encaissement, comptes serveurs
-- ═══════════════════════════════════════════════════════════

-- ── La cagnotte ────────────────────────────────────────────
-- Le solde est une colonne dénormalisée, tenue dans la même transaction
-- que le mouvement qui la fait bouger. Un SUM() sur l'historique donnerait
-- la même valeur, mais ne permettrait pas au CHECK ci-dessous de refuser
-- un découvert : deux transferts simultanés pourraient chacun lire un
-- solde suffisant et vider la cagnotte deux fois.
ALTER TABLE clients ADD COLUMN IF NOT EXISTS cagnotte_cents INTEGER NOT NULL DEFAULT 0;
DO $$ BEGIN
  ALTER TABLE clients ADD CONSTRAINT clients_cagnotte_positive CHECK (cagnotte_cents >= 0);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- L'historique, en mouvements signés. Le client doit pouvoir répondre à
-- « d'où vient ce solde ? », et le restaurant à « qui a envoyé quoi ».
CREATE TABLE IF NOT EXISTS fidelite_mouvements (
  id              INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  client_id       INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  delta_cents     INTEGER NOT NULL CHECK (delta_cents <> 0),
  type            TEXT    NOT NULL CHECK (type IN
                    ('gain','depense','transfert_envoye','transfert_recu','ajustement')),
  commande_id     INTEGER REFERENCES commandes(id) ON DELETE SET NULL,
  contrepartie_id INTEGER REFERENCES clients(id) ON DELETE SET NULL,
  libelle         TEXT    NOT NULL DEFAULT '',
  cree_le         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_fidelite_client ON fidelite_mouvements(client_id, cree_le DESC);

-- Un gain et un seul par commande. C'est ce qui rend l'encaissement
-- rejouable sans risque : un double clic sur « encaisser », ou une
-- requête réémise par un réseau capricieux, ne crédite pas deux fois.
CREATE UNIQUE INDEX IF NOT EXISTS idx_fidelite_gain_unique
  ON fidelite_mouvements(commande_id) WHERE type = 'gain';

-- Ce que la cagnotte a payé sur cette commande. Nécessaire pour que le
-- gain porte sur ce qui a réellement été payé, et non sur le montant
-- affiché : sans quoi la cagnotte se regénérerait elle-même.
ALTER TABLE commandes ADD COLUMN IF NOT EXISTS remise_cagnotte_cents INTEGER NOT NULL DEFAULT 0;
DO $$ BEGIN
  ALTER TABLE commandes ADD CONSTRAINT commandes_remise_positive CHECK (remise_cagnotte_cents >= 0);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- Le statut 'encaissee' rejoint la liste : jusqu'ici une commande à
-- emporter s'arrêtait à 'retiree', et une commande sur place n'avait pas
-- d'état final du tout. C'est cet état qui déclenche le gain.
--
-- La contrainte elle-même est déclarée plus bas, dans le bloc v5 : deux
-- blocs qui la redéfinissent chacun de leur côté se contredisent, et le
-- premier fait échouer tout le fichier dès qu'une ligne porte un statut
-- que lui seul ignore. Un seul endroit fait foi, le dernier.

-- ── Comptes serveurs ───────────────────────────────────────
-- Un employé peut recevoir un accès à l'interface de prise de commande.
-- L'identifiant est court et sans arobase : il se tape au clavier tactile
-- d'une tablette, en salle, entre deux services.
ALTER TABLE employes ADD COLUMN IF NOT EXISTS identifiant   TEXT;
ALTER TABLE employes ADD COLUMN IF NOT EXISTS mot_de_passe  TEXT;
ALTER TABLE employes ADD COLUMN IF NOT EXISTS acces_service BOOLEAN NOT NULL DEFAULT false;
CREATE UNIQUE INDEX IF NOT EXISTS idx_employes_identifiant
  ON employes(identifiant) WHERE identifiant IS NOT NULL;

-- Le rôle 'serveur' rejoint les sessions.
DO $$ BEGIN
  ALTER TABLE sessions DROP CONSTRAINT IF EXISTS sessions_role_check;
  ALTER TABLE sessions ADD CONSTRAINT sessions_role_check CHECK (role IN
    ('invite','client','admin','serveur'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- Le taux est un réglage et non une constante : 10 % est un choix
-- commercial, qui se révise sans redéploiement.
INSERT INTO reglages (cle, valeur) VALUES ('fidelite_taux_pourcent', '10')
  ON CONFLICT (cle) DO NOTHING;

-- Un transfert de cagnotte est un mouvement d'argent entre deux comptes :
-- le salon doit le voir passer comme il voit passer une commande.
DO $$ BEGIN
  ALTER TABLE notifications DROP CONSTRAINT IF EXISTS notifications_type_check;
  ALTER TABLE notifications ADD CONSTRAINT notifications_type_check CHECK (type IN
    ('reservation','commande','annulation_reservation','annulation_commande','fidelite'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- ═══════════════════════════════════════════════════════════
-- v5 — Cuisine : cycle de vie d'une commande, accès dédié
-- ═══════════════════════════════════════════════════════════

-- Deux états s'intercalent entre la prise de commande et le plat prêt.
-- 'confirmee' devient donc « nouvelle, pas encore vue » du point de vue de
-- la cuisine. 'vue' dit qu'elle a été lue, 'en_preparation' qu'elle est
-- au feu. Sans ces deux-là, une commande restait « confirmée » de son
-- enregistrement jusqu'à sa sortie, et personne en salle ne savait où elle
-- en était.
--
-- Ce bloc n'agit que si la contrainte est absente, et c'est la règle pour
-- toute contrainte redéfinie plus bas : seule sa DERNIÈRE version a le
-- droit de remplacer les précédentes.
--
-- Un `DROP ... IF EXISTS` suivi d'un `ADD` réimpose la liste de cette
-- version-ci à chaque passage. Tant que le schéma n'était appliqué qu'à la
-- main, ça ne se voyait pas. Depuis qu'il est rejoué à chaque déploiement,
-- ce bloc redonnait la liste d'avant la v7 — sans 'a_payer' — et le
-- déploiement échouait dès qu'une seule commande portait ce statut.
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'commandes_statut_check'
       AND conrelid = 'commandes'::regclass
  ) THEN
    ALTER TABLE commandes ADD CONSTRAINT commandes_statut_check CHECK (statut IN (
      'en_attente','confirmee','vue','en_preparation','prete',
      'retiree','encaissee','annulee'));
  END IF;
END $$;

-- L'horodatage de chaque passage, pour afficher un temps d'attente réel
-- plutôt que l'ancienneté de la commande : ce qui compte au passe, c'est
-- depuis combien de temps le plat est au feu, ou prêt et non servi.
ALTER TABLE commandes ADD COLUMN IF NOT EXISTS vue_le           TIMESTAMPTZ;
ALTER TABLE commandes ADD COLUMN IF NOT EXISTS preparation_le   TIMESTAMPTZ;
ALTER TABLE commandes ADD COLUMN IF NOT EXISTS prete_le         TIMESTAMPTZ;

-- L'accès à l'écran de cuisine se donne comme celui de la salle, sur la
-- fiche employé. Les deux sont indépendants : un chef de rang peut avoir
-- les deux, un commis seulement la cuisine.
ALTER TABLE employes ADD COLUMN IF NOT EXISTS acces_cuisine BOOLEAN NOT NULL DEFAULT false;

-- ═══════════════════════════════════════════════════════════
-- v6 — Analyse : qui a pris la commande, pour le chiffre d'affaires par
--      serveur
-- ═══════════════════════════════════════════════════════════

-- Nul quand personne du personnel n'est en cause : une commande passée par
-- le client lui-même (tunnel à emporter, QR de table) n'a pas de serveur à
-- créditer. Le nom est recopié, comme les lignes recopient celui du plat :
-- une fiche employé supprimée plus tard ne doit pas effacer de qui vient un
-- chiffre d'affaires déjà réalisé.
ALTER TABLE commandes ADD COLUMN IF NOT EXISTS pris_par_id  INTEGER REFERENCES employes(id) ON DELETE SET NULL;
ALTER TABLE commandes ADD COLUMN IF NOT EXISTS pris_par_nom TEXT;
CREATE INDEX IF NOT EXISTS idx_commandes_pris_par ON commandes(pris_par_id);

-- ═══════════════════════════════════════════════════════════
-- v7 — Paiement en ligne (Stripe) : empreinte à emporter, règlement
--      depuis l'espace client
-- ═══════════════════════════════════════════════════════════

-- Un statut de plus, avant tous les autres : la commande existe (rien n'est
-- perdu si le client abandonne au moment de payer) mais n'est pas encore
-- payée, donc pas encore envoyée en cuisine. Sans lui, une commande non
-- réglée tomberait au passe dès son enregistrement — 'en_attente' est déjà
-- lu par la cuisine depuis la v5.
-- Dernière version de cette contrainte : c'est donc ce bloc-ci, et lui
-- seul, qui la remplace sans condition. Le jour où un statut s'ajoute, le
-- nouveau bloc prend ce rôle et celui-ci passe sous condition d'absence.
DO $$ BEGIN
  ALTER TABLE commandes DROP CONSTRAINT IF EXISTS commandes_statut_check;
  ALTER TABLE commandes ADD CONSTRAINT commandes_statut_check CHECK (statut IN (
    'a_payer','en_attente','confirmee','vue','en_preparation','prete',
    'retiree','encaissee','annulee'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- Le journal des paiements. Une ligne par intention Stripe, qu'elle
-- aboutisse ou non : une empreinte refusée est une information, et
-- l'effacer priverait la caisse de toute explication.
--
-- `montant_cents` est ce qui a été AUTORISÉ, `capture_cents` ce qui a été
-- réellement débité. Les deux diffèrent dès qu'une empreinte est capturée
-- pour moins que son montant — c'est précisément ce qui permet de déduire
-- la cagnotte au comptoir sur une commande déjà pré-autorisée en ligne.
CREATE TABLE IF NOT EXISTS paiements (
  id             INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  client_id      INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  commande_id    INTEGER REFERENCES commandes(id) ON DELETE CASCADE,
  tablee_id      INTEGER REFERENCES tablees(id) ON DELETE CASCADE,
  montant_cents  INTEGER NOT NULL CHECK (montant_cents > 0),
  capture_cents  INTEGER NOT NULL DEFAULT 0 CHECK (capture_cents >= 0),
  -- 'empreinte' : autorisée maintenant, débitée au retrait (capture
  -- manuelle Stripe). 'immediat' : débitée tout de suite.
  mode           TEXT NOT NULL CHECK (mode IN ('empreinte','immediat')),
  statut         TEXT NOT NULL DEFAULT 'a_confirmer'
                 CHECK (statut IN ('a_confirmer','autorise','capture','libere','echoue')),
  intention_id   TEXT UNIQUE,
  echec_motif    TEXT NOT NULL DEFAULT '',
  cree_le        TIMESTAMPTZ NOT NULL DEFAULT now(),
  autorise_le    TIMESTAMPTZ,
  capture_le     TIMESTAMPTZ,
  libere_le      TIMESTAMPTZ,

  -- Un paiement règle une commande à emporter ou une addition de table,
  -- jamais les deux ni aucune des deux.
  CONSTRAINT paiements_cible_unique CHECK (
    (commande_id IS NOT NULL AND tablee_id IS NULL) OR
    (commande_id IS NULL AND tablee_id IS NOT NULL)
  ),
  -- On ne débite jamais plus que ce qui a été autorisé.
  CONSTRAINT paiements_capture_bornee CHECK (capture_cents <= montant_cents)
);
CREATE INDEX IF NOT EXISTS idx_paiements_commande ON paiements(commande_id);
CREATE INDEX IF NOT EXISTS idx_paiements_tablee   ON paiements(tablee_id);
CREATE INDEX IF NOT EXISTS idx_paiements_client   ON paiements(client_id, cree_le DESC);

-- Une commande, une addition : un seul paiement vivant à la fois. Deux
-- onglets ouverts sur la même commande créeraient sinon deux empreintes,
-- et le client verrait deux fois le montant bloqué sur son relevé.
CREATE UNIQUE INDEX IF NOT EXISTS idx_paiement_commande_vivant
  ON paiements(commande_id) WHERE commande_id IS NOT NULL AND statut IN ('a_confirmer','autorise','capture');
CREATE UNIQUE INDEX IF NOT EXISTS idx_paiement_tablee_vivant
  ON paiements(tablee_id) WHERE tablee_id IS NOT NULL AND statut IN ('a_confirmer','autorise','capture');

-- Les événements Stripe déjà traités. Stripe réémet un webhook jusqu'à ce
-- qu'il reçoive un 2xx, et peut le livrer deux fois même après : sans ce
-- garde-fou, un même paiement créditerait deux fois la cagnotte.
CREATE TABLE IF NOT EXISTS paiement_evenements (
  id        TEXT PRIMARY KEY,
  type      TEXT NOT NULL,
  recu_le   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ─────────────────────────────────────────────────────────────────────────
-- v8 — Moyens de paiement : portefeuilles (Apple Pay, Google Pay) et carte
-- enregistrée sur demande du client.
--
-- Stripe ne peut garder une carte pour plus tard que si elle est rattachée
-- à un « customer » : c'est l'objet qui porte les moyens de paiement d'une
-- personne. On en crée un par client, à sa première tentative de paiement,
-- et on garde son identifiant ici pour ne pas en fabriquer un nouveau à
-- chaque commande — ce qui éparpillerait ses cartes enregistrées entre
-- plusieurs fiches et les rendrait introuvables.
-- ─────────────────────────────────────────────────────────────────────────

ALTER TABLE clients ADD COLUMN IF NOT EXISTS stripe_client_id TEXT;

-- Deux clients ne peuvent pas partager la même fiche Stripe : ce serait
-- proposer à l'un la carte enregistrée de l'autre.
CREATE UNIQUE INDEX IF NOT EXISTS idx_clients_stripe
  ON clients(stripe_client_id) WHERE stripe_client_id IS NOT NULL;

-- Ce que le client a demandé pour CE paiement. Rien n'est déduit d'un
-- paiement précédent : cocher la case une fois ne vaut pas consentement
-- pour toujours, et la trace de ce qui a été coché doit rester lisible.
ALTER TABLE paiements ADD COLUMN IF NOT EXISTS carte_enregistree BOOLEAN NOT NULL DEFAULT false;

-- ─────────────────────────────────────────────────────────────────────────
-- v9 — Les événements : soirées à thème, concerts, dîners de fête.
--
-- Ce n'est ni un plat ni une formule : on ne le commande pas, on y prend
-- une place. D'où des tables à part plutôt qu'une catégorie de la carte —
-- un événement a une date, un nombre de places, et se paie à la
-- réservation.
-- ─────────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS evenements (
  id          INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  slug        TEXT    NOT NULL UNIQUE,          -- l'adresse publique : /evenements/nuit-andalouse
  titre       TEXT    NOT NULL,
  accroche    TEXT    NOT NULL DEFAULT '',      -- une ligne, celle qu'on lit en passant
  texte       TEXT    NOT NULL DEFAULT '',      -- le récit, en paragraphes séparés par une ligne vide
  date        TEXT    NOT NULL,                 -- 'YYYY-MM-DD'
  heure       TEXT    NOT NULL,                 -- 'HH:MM'
  prix_cents  INTEGER NOT NULL CHECK (prix_cents >= 0),   -- par personne
  places      INTEGER NOT NULL CHECK (places > 0),
  visible     BOOLEAN NOT NULL DEFAULT false,   -- on prépare une soirée avant de l'annoncer
  position    INTEGER NOT NULL DEFAULT 0,
  cree_le     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_evenements_date ON evenements(date, heure);

-- Les photos qui défilent. L'ordre est choisi au salon : la première donne
-- le ton, et c'est elle qu'on retrouve en vignette.
CREATE TABLE IF NOT EXISTS evenement_photos (
  id           INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  evenement_id INTEGER NOT NULL REFERENCES evenements(id) ON DELETE CASCADE,
  url          TEXT    NOT NULL,
  legende      TEXT    NOT NULL DEFAULT '',
  position     INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_evenement_photos ON evenement_photos(evenement_id, position);

-- Une place vendue. `ON DELETE RESTRICT` sur l'événement : une soirée qui a
-- vendu des places ne s'efface pas d'un clic, comme une table qui a servi
-- ne se supprime pas — ce sont des ventes, pas de la configuration.
CREATE TABLE IF NOT EXISTS evenement_reservations (
  id           INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  reference    TEXT    NOT NULL UNIQUE,
  evenement_id INTEGER NOT NULL REFERENCES evenements(id) ON DELETE RESTRICT,
  client_id    INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  places       INTEGER NOT NULL CHECK (places > 0),
  total_cents  INTEGER NOT NULL CHECK (total_cents >= 0),
  statut       TEXT    NOT NULL DEFAULT 'a_payer'
               CHECK (statut IN ('a_payer','confirmee','annulee','honoree')),
  cree_le      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_evenement_resa ON evenement_reservations(evenement_id, statut);
CREATE INDEX IF NOT EXISTS idx_evenement_resa_client ON evenement_reservations(client_id, cree_le DESC);

-- Une troisième cible pour un paiement. La contrainte d'origine n'en
-- acceptait que deux (commande ou tablée) ; elle est remplacée ici par un
-- décompte, qui exige toujours une cible et une seule. C'est la dernière
-- version de cette contrainte : c'est donc ce bloc, et lui seul, qui la
-- redéfinit sans condition.
ALTER TABLE paiements ADD COLUMN IF NOT EXISTS evenement_reservation_id
  INTEGER REFERENCES evenement_reservations(id) ON DELETE CASCADE;

DO $$ BEGIN
  ALTER TABLE paiements DROP CONSTRAINT IF EXISTS paiements_cible_unique;
  ALTER TABLE paiements ADD CONSTRAINT paiements_cible_unique CHECK (
    (commande_id IS NOT NULL)::int
  + (tablee_id IS NOT NULL)::int
  + (evenement_reservation_id IS NOT NULL)::int = 1
  );
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- Comme pour les commandes : un seul paiement vivant à la fois, sans quoi
-- deux onglets bloqueraient deux fois le montant sur la carte.
CREATE UNIQUE INDEX IF NOT EXISTS idx_paiement_evenement_vivant
  ON paiements(evenement_reservation_id)
  WHERE evenement_reservation_id IS NOT NULL AND statut IN ('a_confirmer','autorise','capture');

-- ═══════════════════════════════════════════════════════════
-- v10 — L'accès admin, une compétence de plus sur la fiche employé
-- ═══════════════════════════════════════════════════════════
-- Jusqu'ici, ouvrir le salon exigeait un compte à part (table `admins`),
-- créé hors de l'application par un e-mail et un mot de passe. Coché
-- depuis /salon/equipe comme la prise de commande et la cuisine, avec le
-- même identifiant et le même mot de passe déjà posés sur la fiche : plus
-- besoin de sortir de l'application pour donner l'accès au salon à
-- quelqu'un qui a déjà un accès personnel.
ALTER TABLE employes ADD COLUMN IF NOT EXISTS acces_admin BOOLEAN NOT NULL DEFAULT false;

-- ═══════════════════════════════════════════════════════════
-- v11 — Un prix de soirée qui peut être un texte
-- ═══════════════════════════════════════════════════════════
-- Certaines soirées n'ont pas de prix d'entrée : on y dîne « à la carte ».
-- Le champ prix accepte alors un texte, rangé ici ; `prix_cents` reste à 0.
-- Une soirée à prix texte (ou à 0 €) ne passe pas par le paiement en ligne :
-- la place est réservée tout de suite, et l'addition se règle sur place.
ALTER TABLE evenements ADD COLUMN IF NOT EXISTS prix_texte TEXT NOT NULL DEFAULT '';

-- ═══════════════════════════════════════════════════════════
-- v12 — Un délai de préparation avant le premier retrait possible
-- ═══════════════════════════════════════════════════════════
-- Sans lui, à 22 h 10 on pouvait commander à emporter pour 22 h 15. Chaque
-- service fixe le délai minimum entre la commande et le retrait ; les
-- créneaux plus proches ne sont plus proposés. 30 min par défaut, y compris
-- pour les services existants. 0 = pas de délai.
ALTER TABLE services ADD COLUMN IF NOT EXISTS delai_retrait_minutes INTEGER NOT NULL DEFAULT 30;
DO $$ BEGIN
  ALTER TABLE services ADD CONSTRAINT services_delai_retrait_borne
    CHECK (delai_retrait_minutes BETWEEN 0 AND 1440);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- ═══════════════════════════════════════════════════════════
-- v13 — Débit immédiat de tout paiement fait sur le site
-- ═══════════════════════════════════════════════════════════
-- Les commandes à emporter ne passent plus par une empreinte débitée au
-- retrait : la carte est débitée à la commande. Annuler une commande payée
-- veut donc dire rembourser, d'où ce nouvel état. Le mode 'empreinte' reste
-- accepté pour les paiements pris avant ce changement.
ALTER TABLE paiements DROP CONSTRAINT IF EXISTS paiements_statut_check;
ALTER TABLE paiements ADD CONSTRAINT paiements_statut_check
  CHECK (statut IN ('a_confirmer','autorise','capture','libere','echoue','rembourse'));
ALTER TABLE paiements ADD COLUMN IF NOT EXISTS rembourse_le TIMESTAMPTZ;
-- Ce qui a été rendu : moins que le débit quand le client annule lui-même,
-- la différence étant les frais d'annulation.
ALTER TABLE paiements ADD COLUMN IF NOT EXISTS rembourse_cents INTEGER NOT NULL DEFAULT 0;

-- ═══════════════════════════════════════════════════════════
-- v14 — Soirées : le client demande l'annulation, le salon décide
-- ═══════════════════════════════════════════════════════════
-- Une soirée se remplit surtout la semaine qui précède : une place rendue
-- à deux jours de la date a peu de chances d'être revendue. La réservation
-- reste donc valable, et sa place prise, tant que le salon n'a pas tranché.
ALTER TABLE evenement_reservations ADD COLUMN IF NOT EXISTS annulation_demandee_le TIMESTAMPTZ;
ALTER TABLE evenement_reservations ADD COLUMN IF NOT EXISTS annulation_refusee_le  TIMESTAMPTZ;
ALTER TABLE evenement_reservations ADD COLUMN IF NOT EXISTS annulation_motif TEXT NOT NULL DEFAULT '';
