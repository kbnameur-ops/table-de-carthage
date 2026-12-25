import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

/* Le paiement en ligne. Sans compte Stripe, on ne peut pas prouver qu'une
   vraie carte est débitée — mais tout le reste se prouve, et c'est là que
   sont les erreurs qui coûtent de l'argent : une commande impayée qui part
   en cuisine, une empreinte débitée deux fois, un gain de fidélité crédité
   sur un webhook rejoué.

   Le mode simulation (PAIEMENT_SIMULE=1 sans clé Stripe) rejoue les
   réponses de la banque, si bien que toute la machine à états tourne pour
   de vrai contre un vrai Postgres. */

process.env.PAIEMENT_SIMULE = '1';
delete process.env.STRIPE_SECRET_KEY;

const { paiementActif, paiementSimule, paiementDisponible, creerIntention,
        cleSecreteInvalide, modeStripe, definirEnregistrement,
        clePublique, clePubliqueEstSecrete, diagnosticCleSecrete } =
  await import('../server/lib/paiement.js');

test('la fonctionnalité dort tant qu\'aucune clé Stripe n\'est posée', () => {
  // C'est ce qui rend le déploiement sans danger : mettre ce code en ligne
  // ne change rien tant que le compte Stripe n'est pas prêt.
  assert.equal(paiementActif(), false);
});

test('la simulation exige l\'absence de clé Stripe', async () => {
  assert.equal(paiementSimule(), true);
  assert.equal(paiementDisponible(), true);

  // Avec une clé réelle, la simulation doit s'éteindre : il ne doit exister
  // aucun moyen de déclarer un paiement abouti sur une installation
  // réellement branchée à Stripe.
  process.env.STRIPE_SECRET_KEY = 'sk_test_factice';
  assert.equal(paiementSimule(), false);
  assert.equal(paiementActif(), true);
  delete process.env.STRIPE_SECRET_KEY;
  assert.equal(paiementSimule(), true);
});

test('une clé mal collée éteint le paiement au lieu de bloquer les commandes', async () => {
  // Le cas vécu : une valeur qui n'est pas une clé Stripe avait allumé le
  // paiement — donc exigé une carte à chaque commande — tout en le rendant
  // incapable de fonctionner. Le tunnel devenait un cul-de-sac : plus
  // personne ne pouvait commander. Une configuration douteuse doit rendre
  // la fonctionnalité inerte, jamais bloquante.
  const mauvaises = [
    'sogzoh-tABCDEFGHsri0',            // ce qui était réellement posé
    'STRIPE_SECRET_KEY=sk_live_abc',   // le nom de la variable dans sa valeur
    'whsec_abc',                       // le secret du webhook à la place
    'pk_live_abc',                     // la clé publique à la place
  ];
  for (const cle of mauvaises) {
    process.env.STRIPE_SECRET_KEY = cle;
    assert.equal(paiementActif(), false, `« ${cle} » ne doit pas allumer le paiement`);
    assert.equal(cleSecreteInvalide(), true, `« ${cle} » doit être signalée`);
    assert.equal(modeStripe(), null);
  }

  for (const cle of ['sk_test_51abc', 'sk_live_51abc', 'rk_live_51abc']) {
    process.env.STRIPE_SECRET_KEY = cle;
    assert.equal(paiementActif(), true, `« ${cle} » est une clé valable`);
    assert.equal(cleSecreteInvalide(), false);
  }

  delete process.env.STRIPE_SECRET_KEY;
  assert.equal(cleSecreteInvalide(), false, 'aucune clé posée n\'est pas une erreur');
});

test('creerIntention() refuse un montant ou un mode aberrant', async () => {
  for (const montant of [0, -100, 12.5, NaN, null]) {
    await assert.rejects(() => creerIntention({ montantCents: montant, mode: 'empreinte', cle: 'x' }),
      /montant invalide/, `un montant de ${montant} devait être refusé`);
  }
  await assert.rejects(() => creerIntention({ montantCents: 100, mode: 'gratuit', cle: 'x' }),
    /mode de paiement inconnu/);
});

/* Ce qui suit touche une vraie base : la machine à états du règlement
   s'appuie sur des index uniques partiels et des contraintes que seul
   Postgres fait respecter. Se saute si aucune base n'est joignable. */
let db = null, reg = null, cuisine = null, analyse = null, baseDispo = false;
let service = null, table = null;
const clients = [];

before(async () => {
  try {
    db = await import('../server/db.js');
    reg = await import('../server/lib/reglement.js');
    cuisine = await import('../server/lib/cuisine.js');
    analyse = await import('../server/lib/analyse.js');
    const tables = await import('../server/lib/tables.js');
    await db.une('SELECT 1');
    baseDispo = true;

    service = await db.une(
      `INSERT INTO services (nom, jours, debut, fin, tables_total, couverts_total, actif)
       VALUES ($1, 'L', '12:00', '14:00', 0, 0, false) RETURNING *`,
      ['Essai paiement ' + Date.now()]
    );
    [table] = await tables.creerTables(service.id, { nom: 'Paiement', couverts: 4 });
  } catch { baseDispo = false; }
});

after(async () => {
  if (!baseDispo) return;
  for (const id of clients) await db.executer(`DELETE FROM clients WHERE id = $1`, [id]);
  if (table) await db.executer(`DELETE FROM tables_resto WHERE id = $1`, [table.id]);
  if (service) await db.executer(`DELETE FROM services WHERE id = $1`, [service.id]);
  await db.pool.end().catch(() => {});
});

const DATE = '2032-03-04';
let compteur = 0;

async function clientDEssai(cagnotteCents = 0) {
  const suffixe = String(Date.now()).slice(-6) + String(++compteur % 10);
  const c = await db.une(
    `INSERT INTO clients (prenom, nom, email, telephone, telephone_saisi, date_naissance, cagnotte_cents)
     VALUES ('Pay','Test','pay@example.test',$1,$1,'1990-01-01',$2) RETURNING *`,
    ['9996' + suffixe, cagnotteCents]
  );
  clients.push(c.id);
  return c;
}

/** Une commande à emporter dans l'état où le tunnel la laisse quand le
 *  paiement est actif : enregistrée, mais pas encore payée. */
/** Une empreinte prise avant le passage au débit immédiat : le site n'en
 *  ouvre plus, mais doit encore savoir dénouer celles qui existent. */
async function ancienneEmpreinte(cmd) {
  const paiement = await db.une(
    `INSERT INTO paiements (client_id, commande_id, montant_cents, mode, intention_id)
     VALUES ($1, $2, $3, 'empreinte', $4) RETURNING *`,
    [cmd.client_id, cmd.id, cmd.total_cents, 'pi_sim_emp_' + Date.now() + '_' + (++compteur)]);
  return { paiement };
}

async function commandeAPayer(totalCents = 4000, { cagnotte = 0 } = {}) {
  const client = await clientDEssai(cagnotte);
  const cmd = await db.une(
    `INSERT INTO commandes (reference, client_id, type, date, heure, total_cents, statut)
     VALUES ($1, $2, 'emporter', $3, '19:00', $4, 'a_payer') RETURNING *`,
    ['PAY-' + Date.now() + '-' + (++compteur), client.id, DATE, totalCents]
  );
  await db.executer(
    `INSERT INTO commande_lignes (commande_id, nom, prix_cents, quantite) VALUES ($1, 'Couscous', $2, 1)`,
    [cmd.id, totalCents]
  );
  return { client, cmd };
}

test('une commande pas encore payée ne part pas en cuisine', async (t) => {
  if (!baseDispo) return t.skip('pas de base de données joignable');
  const { cmd } = await commandeAPayer();

  // C'est l'invariant qui protège le restaurant : sans lui, un panier
  // abandonné à l'écran de paiement ferait travailler le piano pour rien.
  assert.equal(cuisine.colonneDe('a_payer'), null);
  assert.ok(!cuisine.STATUTS_AU_PASSE.includes('a_payer'));

  const tableau = await cuisine.tableauDuJour(DATE);
  assert.ok(!tableau.commandes.some(c => c.id === cmd.id),
    'une commande « à régler » ne doit pas figurer au passe');
});

test('l\'empreinte autorisée envoie la commande en cuisine, une seule fois', async (t) => {
  if (!baseDispo) return t.skip('pas de base de données joignable');
  const { cmd } = await commandeAPayer();
  const ouvert = await ancienneEmpreinte(cmd);
  assert.ok(!ouvert.erreur, ouvert.erreur);
  assert.equal(ouvert.paiement.mode, 'empreinte');
  assert.equal(ouvert.paiement.montant_cents, 4000);

  const r = await reg.marquerAutorise(ouvert.paiement.intention_id);
  assert.equal(r.paiement.statut, 'autorise');

  const apres = await db.une(`SELECT statut FROM commandes WHERE id = $1`, [cmd.id]);
  assert.equal(apres.statut, 'en_attente', 'la commande doit maintenant être visible au passe');
  const tableau = await cuisine.tableauDuJour(DATE);
  assert.ok(tableau.commandes.some(c => c.id === cmd.id));

  // Stripe réémet ses webhooks : le second passage ne doit rien refaire.
  const rejoue = await reg.marquerAutorise(ouvert.paiement.intention_id);
  assert.ok(rejoue.ignore, 'un webhook rejoué ne doit rien changer');
});

test('rouvrir le paiement d\'une commande retombe sur la même empreinte', async (t) => {
  if (!baseDispo) return t.skip('pas de base de données joignable');
  const { cmd } = await commandeAPayer();
  const a = await reg.ouvrirPaiementCommande(cmd.id);
  const b = await reg.ouvrirPaiementCommande(cmd.id);

  // Deux empreintes bloqueraient deux fois le montant sur la carte du
  // client — c'est le genre d'erreur qui se voit sur un relevé bancaire.
  assert.equal(a.paiement.id, b.paiement.id);
  assert.equal(a.paiement.intention_id, b.paiement.intention_id);

  const n = await db.une(
    `SELECT COUNT(*)::int AS n FROM paiements WHERE commande_id = $1 AND statut = 'a_confirmer'`,
    [cmd.id]);
  assert.equal(n.n, 1);
});

test('la base refuse deux paiements vivants sur la même commande', async (t) => {
  if (!baseDispo) return t.skip('pas de base de données joignable');
  const { client, cmd } = await commandeAPayer();
  await reg.ouvrirPaiementCommande(cmd.id);

  // L'index unique partiel est la vraie garantie : le JavaScript peut se
  // faire doubler par deux requêtes simultanées, pas Postgres.
  await assert.rejects(
    () => db.une(
      `INSERT INTO paiements (client_id, commande_id, montant_cents, mode, intention_id)
       VALUES ($1, $2, 4000, 'empreinte', $3) RETURNING *`,
      [client.id, cmd.id, 'pi_doublon_' + Date.now()]
    ),
    /duplicate key|idx_paiement_commande_vivant/
  );
});

test('débiter l\'empreinte encaisse et crédite la fidélité sur ce qui est payé', async (t) => {
  if (!baseDispo) return t.skip('pas de base de données joignable');
  const { client, cmd } = await commandeAPayer(4000, { cagnotte: 500 });
  const ouvert = await ancienneEmpreinte(cmd);
  await reg.marquerAutorise(ouvert.paiement.intention_id);

  // 40 € autorisés, 5 € réglés en points : la carte ne doit porter que 35 €.
  const r = await reg.capturerEtEncaisser(ouvert.paiement.id, { remiseCents: 500 });
  assert.ok(!r.erreur, r.erreur);
  assert.equal(r.paiement.statut, 'capture');
  assert.equal(r.paiement.capture_cents, 3500);

  const apres = await db.une(`SELECT statut, remise_cagnotte_cents FROM commandes WHERE id = $1`, [cmd.id]);
  assert.equal(apres.statut, 'encaissee');
  assert.equal(apres.remise_cagnotte_cents, 500);

  // Le gain porte sur les 35 € réellement payés, pas sur les 40 € affichés :
  // sinon la cagnotte se régénérerait elle-même.
  const gain = await db.une(
    `SELECT delta_cents FROM fidelite_mouvements WHERE commande_id = $1 AND type = 'gain'`, [cmd.id]);
  assert.equal(gain.delta_cents, 350);

  const solde = await db.une(`SELECT cagnotte_cents FROM clients WHERE id = $1`, [client.id]);
  assert.equal(solde.cagnotte_cents, 350, '5 € dépensés, 3,50 € gagnés');

  // Un second clic ne redébite pas.
  const encore = await reg.capturerEtEncaisser(ouvert.paiement.id, { remiseCents: 500 });
  assert.ok(encore.erreur, 'un paiement déjà débité doit être refusé');
});

test('une cagnotte qui couvre tout libère l\'empreinte au lieu de débiter zéro', async (t) => {
  if (!baseDispo) return t.skip('pas de base de données joignable');
  const { cmd } = await commandeAPayer(2000, { cagnotte: 2000 });
  const ouvert = await ancienneEmpreinte(cmd);
  await reg.marquerAutorise(ouvert.paiement.intention_id);

  // Stripe refuserait une capture de 0 : on rend l'empreinte.
  const r = await reg.capturerEtEncaisser(ouvert.paiement.id, { remiseCents: 2000 });
  assert.ok(!r.erreur, r.erreur);
  assert.equal(r.paiement.statut, 'libere');
  assert.equal(r.paiement.capture_cents, 0);

  const apres = await db.une(`SELECT statut FROM commandes WHERE id = $1`, [cmd.id]);
  assert.equal(apres.statut, 'encaissee', 'la commande reste réglée, mais par les points');
});

test('libérer une empreinte annule la commande sans rien débiter', async (t) => {
  if (!baseDispo) return t.skip('pas de base de données joignable');
  const { cmd } = await commandeAPayer();
  const ouvert = await ancienneEmpreinte(cmd);
  await reg.marquerAutorise(ouvert.paiement.intention_id);

  const r = await reg.libererPaiement(ouvert.paiement.id);
  assert.ok(!r.erreur, r.erreur);
  assert.equal(r.paiement.statut, 'libere');
  assert.equal(r.paiement.capture_cents, 0);

  const apres = await db.une(`SELECT statut FROM commandes WHERE id = $1`, [cmd.id]);
  assert.equal(apres.statut, 'annulee');
});

test('une empreinte déjà débitée ne se libère pas', async (t) => {
  if (!baseDispo) return t.skip('pas de base de données joignable');
  const { cmd } = await commandeAPayer();
  const ouvert = await ancienneEmpreinte(cmd);
  await reg.marquerAutorise(ouvert.paiement.intention_id);
  await reg.capturerEtEncaisser(ouvert.paiement.id);

  // Rendre l'argent après l'avoir pris passe par un remboursement, pas par
  // une libération : le dire plutôt que de faire semblant.
  const r = await reg.libererPaiement(ouvert.paiement.id);
  assert.ok(r.erreur);
  assert.match(r.erreur, /rembours/);
});

test('un paiement refusé laisse la commande hors cuisine, et retentable', async (t) => {
  if (!baseDispo) return t.skip('pas de base de données joignable');
  const { cmd } = await commandeAPayer();
  const ouvert = await reg.ouvrirPaiementCommande(cmd.id);

  await reg.marquerEchoue(ouvert.paiement.intention_id, 'carte refusée');
  const apres = await db.une(`SELECT statut FROM commandes WHERE id = $1`, [cmd.id]);
  assert.equal(apres.statut, 'a_payer', 'rien ne part en cuisine sur un refus');

  // L'échec ayant libéré la place, le client peut retenter : c'est ce qui
  // évite de lui faire ressaisir toute sa commande.
  const seconde = await reg.ouvrirPaiementCommande(cmd.id);
  assert.ok(!seconde.erreur, seconde.erreur);
  assert.notEqual(seconde.paiement.id, ouvert.paiement.id);
});

test('un même événement Stripe n\'est traité qu\'une fois', async (t) => {
  if (!baseDispo) return t.skip('pas de base de données joignable');
  const id = 'evt_test_' + Date.now();
  assert.equal(await reg.evenementDejaVu(id, 'payment_intent.succeeded'), false);
  assert.equal(await reg.evenementDejaVu(id, 'payment_intent.succeeded'), true);
  await db.executer(`DELETE FROM paiement_evenements WHERE id = $1`, [id]);
});

test('une commande payée sur le site part en cuisine, puis se clôt à la remise', async (t) => {
  if (!baseDispo) return t.skip('pas de base de données joignable');
  const { client, cmd } = await commandeAPayer(1500, { cagnotte: 500 });
  const ouvert = await reg.ouvrirPaiementCommande(cmd.id);
  assert.equal(ouvert.paiement.mode, 'immediat', 'tout paiement du site est débité tout de suite');

  const r = await reg.marquerPaye(ouvert.paiement.intention_id);
  assert.equal(r.paiement.statut, 'capture');
  assert.equal(r.paiement.capture_cents, 1500);

  // Payée ne veut pas dire servie : elle doit être visible au passe.
  const tableau = await cuisine.tableauDuJour(DATE);
  assert.ok(tableau.commandes.some(c => c.id === cmd.id), 'la cuisine doit voir la commande payée');
  assert.ok((await reg.marquerPaye(ouvert.paiement.intention_id)).ignore, 'webhook rejoué');
  assert.ok((await reg.ouvrirPaiementCommande(cmd.id)).dejaRegle, 'on ne paie pas deux fois');

  // À la remise, rien à encaisser, et la cagnotte ne doit pas être entamée.
  const { encaisserCommande } = await import('../server/lib/encaissement.js');
  const enc = await encaisserCommande(cmd.id, { remiseCents: 500 });
  assert.equal(enc.dejaPaye, true);
  assert.equal(enc.aPayer, 0);
  assert.equal(enc.remise, 0);
  const solde = await db.une(`SELECT cagnotte_cents FROM clients WHERE id = $1`, [client.id]);
  assert.equal(solde.cagnotte_cents, 650, '5 € intacts, 1,50 € gagnés');
});

test('une carte refusée puis une autre acceptée : la commande part bien en cuisine', async (t) => {
  if (!baseDispo) return t.skip('pas de base de données joignable');
  const { cmd } = await commandeAPayer();
  const ouvert = await reg.ouvrirPaiementCommande(cmd.id);
  await reg.noterRefus(ouvert.paiement.intention_id, 'carte refusée');

  const r = await reg.marquerPaye(ouvert.paiement.intention_id);
  assert.equal(r.paiement?.statut, 'capture');
  const apres = await db.une(`SELECT statut FROM commandes WHERE id = $1`, [cmd.id]);
  assert.equal(apres.statut, 'en_attente');
});

test('une empreinte restée ouverte est remplacée par un débit immédiat', async (t) => {
  if (!baseDispo) return t.skip('pas de base de données joignable');
  const { cmd } = await commandeAPayer();
  const vieille = await ancienneEmpreinte(cmd);
  const r = await reg.ouvrirPaiementCommande(cmd.id);
  assert.equal(r.paiement.mode, 'immediat');
  const p = await db.une(`SELECT statut FROM paiements WHERE id = $1`, [vieille.paiement.id]);
  assert.equal(p.statut, 'echoue');
});

test('on annule jusqu\'à la fin de la demi-journée qui précède le retrait', () => {
  // Heures données en UTC, l'hiver : Paris a une heure de plus.
  const soir = { statut: 'en_attente', date: '2026-12-10', heure: '20:00' };
  const midi = { statut: 'en_attente', date: '2026-12-10', heure: '12:30' };
  const peut = (c, instant) => reg.annulableParClient(c, new Date(instant));

  assert.equal(peut(soir, '2026-12-09T20:00:00Z'), true, 'pour le soir, la veille');
  assert.equal(peut(soir, '2026-12-10T09:00:00Z'), true, 'pour le soir, le matin même');
  assert.equal(peut(soir, '2026-12-10T13:59:00Z'), true, '14:59 à Paris');
  assert.equal(peut(soir, '2026-12-10T14:00:00Z'), false, '15:00 à Paris : trop tard');
  assert.equal(peut(midi, '2026-12-09T22:59:00Z'), true, 'pour le midi, la veille à 23:59');
  assert.equal(peut(midi, '2026-12-09T23:00:00Z'), false, 'pour le midi, minuit passé');
  assert.equal(peut(soir, '2026-12-12T09:00:00Z'), false, 'retrait passé');
  assert.equal(peut({ ...soir, statut: 'a_payer' }, '2026-12-10T18:00:00Z'), true, 'jamais payée');
  assert.equal(peut({ ...soir, statut: 'encaissee' }, '2026-12-09T09:00:00Z'), false);
});

test('les frais d\'annulation : 3 %, au moins 0,50 €, jamais plus que le montant', () => {
  assert.equal(reg.fraisAnnulation(4000), 120);
  assert.equal(reg.fraisAnnulation(1000), 50);
  assert.equal(reg.fraisAnnulation(30), 30);
});

test('annuler à temps une commande payée la rembourse', async (t) => {
  if (!baseDispo) return t.skip('pas de base de données joignable');
  const { client, cmd } = await commandeAPayer(2200);
  const ouvert = await reg.ouvrirPaiementCommande(cmd.id);
  await reg.marquerPaye(ouvert.paiement.intention_id);

  const r = await reg.annulerCommandeDuClient(cmd.id, client.id);
  assert.ok(!r.erreur, r.erreur);
  assert.equal(r.remboursee, true);
  assert.equal(r.commande.statut, 'annulee');
  const p = await db.une(`SELECT statut FROM paiements WHERE id = $1`, [ouvert.paiement.id]);
  assert.equal(p.statut, 'rembourse');
  assert.equal(r.fraisCents, 66, '3 % de 22 €');
  assert.equal(r.renduCents, 2134);
});

test('passé le délai, la commande est due, mais le salon peut la rembourser', async (t) => {
  if (!baseDispo) return t.skip('pas de base de données joignable');
  const { aujourdHui } = await import('../server/lib/jours.js');
  const { client, cmd } = await commandeAPayer(2200);
  await db.executer(`UPDATE commandes SET date = $2, heure = '00:00' WHERE id = $1`, [cmd.id, aujourdHui()]);
  const ouvert = await reg.ouvrirPaiementCommande(cmd.id);
  await reg.marquerPaye(ouvert.paiement.intention_id);

  assert.match((await reg.annulerCommandeDuClient(cmd.id, client.id)).erreur, /délai/);
  let p = await db.une(`SELECT statut FROM paiements WHERE id = $1`, [ouvert.paiement.id]);
  assert.equal(p.statut, 'capture', 'l\'argent reste acquis');

  const remb = await reg.rembourserCommande(ouvert.paiement.id);
  assert.equal(remb.paiement?.rembourse_cents, 2200, 'décidé par le salon : tout est rendu');
  assert.ok((await reg.rembourserCommande(ouvert.paiement.id)).erreur, 'on ne rembourse pas deux fois');
});

test('une commande annulée ou déjà réglée n\'ouvre pas de paiement', async (t) => {
  if (!baseDispo) return t.skip('pas de base de données joignable');
  const { cmd } = await commandeAPayer();
  await db.executer(`UPDATE commandes SET statut = 'annulee' WHERE id = $1`, [cmd.id]);
  const r = await reg.ouvrirPaiementCommande(cmd.id);
  assert.ok(r.erreur);
  assert.match(r.erreur, /annulée/);
});

test('une commande « à régler » ne compte ni en demande ni en chiffre d\'affaires', async (t) => {
  if (!baseDispo) return t.skip('pas de base de données joignable');
  const { cmd } = await commandeAPayer(9900);

  // Un panier abandonné à l'écran de paiement gonflerait la demande d'achats
  // qui n'ont jamais eu lieu — et fausserait la prévision bâtie dessus.
  const k = await analyse.indicateurs(DATE, DATE);
  const plats = await analyse.platsVendus(DATE, DATE);
  const compte = plats.reduce((s, p) => s + p.quantite, 0);

  await db.executer(`UPDATE commandes SET statut = 'en_attente' WHERE id = $1`, [cmd.id]);
  const k2 = await analyse.indicateurs(DATE, DATE);
  const plats2 = await analyse.platsVendus(DATE, DATE);
  const compte2 = plats2.reduce((s, p) => s + p.quantite, 0);

  assert.equal(k2.nb_commandes, k.nb_commandes + 1, 'confirmée, elle compte');
  assert.equal(compte2, compte + 1, 'et ses plats aussi');
});

test('creerIntention rattache la fiche client quand il y en a une', async (t) => {
  // En simulation, aucune requête ne part chez Stripe : ce test vérifie que
  // la signature accepte la fiche sans rien casser, et que le paiement
  // reste possible sans elle — une panne de création de fiche ne doit
  // jamais empêcher de payer.
  const avec = await creerIntention({
    montantCents: 1000, mode: 'empreinte', cle: 'k-avec', clientStripeId: 'cus_test',
  });
  const sans = await creerIntention({ montantCents: 1000, mode: 'empreinte', cle: 'k-sans' });
  assert.match(avec.id, /^pi_sim_/);
  assert.match(sans.id, /^pi_sim_/);
});

test('definirEnregistrement dit oui ou non, sans rien supposer', async () => {
  assert.deepEqual(await definirEnregistrement('pi_x', true), { enregistrer: true });
  assert.deepEqual(await definirEnregistrement('pi_x', false), { enregistrer: false });
  // Une valeur absente vaut « non » : l'enregistrement ne s'obtient que
  // par un oui explicite.
  assert.deepEqual(await definirEnregistrement('pi_x', undefined), { enregistrer: false });
});

test('choisirEnregistrementCarte n\'accepte que le paiement du bon client', async (t) => {
  if (!baseDispo) return t.skip('pas de base de données joignable');
  const { client, cmd } = await commandeAPayer(3000);
  const r = await reg.ouvrirPaiementCommande(cmd.id);
  assert.ok(r.paiement, r.erreur);

  // Un autre client ne peut pas décider de l'enregistrement de cette carte.
  const vole = await reg.choisirEnregistrementCarte(r.paiement.id, true, { clientId: -1 });
  assert.ok(vole.erreur, 'un client étranger doit être refusé');

  const ok = await reg.choisirEnregistrementCarte(r.paiement.id, true, { clientId: client.id });
  assert.equal(ok.enregistrer, true);
  let relu = await db.une(`SELECT carte_enregistree FROM paiements WHERE id = $1`, [r.paiement.id]);
  assert.equal(relu.carte_enregistree, true);

  // Décocher doit défaire : sinon une case cochée puis décochée laisserait
  // la carte enregistrée contre l'avis du client.
  await reg.choisirEnregistrementCarte(r.paiement.id, false, { clientId: client.id });
  relu = await db.une(`SELECT carte_enregistree FROM paiements WHERE id = $1`, [r.paiement.id]);
  assert.equal(relu.carte_enregistree, false);

  // Une fois autorisé, le choix n'est plus modifiable.
  await reg.marquerAutorise(r.paiement.intention_id);
  const tard = await reg.choisirEnregistrementCarte(r.paiement.id, true, { clientId: client.id });
  assert.ok(tard.erreur, 'un paiement déjà traité ne se modifie plus');
});

test('une commande bloquée « à régler » se dénoue en deux issues seulement', async (t) => {
  if (!baseDispo) return t.skip('pas de base de données joignable');

  // Abandonner : personne ne viendra.
  const a = await commandeAPayer(2000);
  const ra = await reg.denouerCommandeAPayer(a.cmd.id, 'abandonner');
  assert.equal(ra.statut, 'annulee', ra.erreur);
  let relu = await db.une(`SELECT statut FROM commandes WHERE id = $1`, [a.cmd.id]);
  assert.equal(relu.statut, 'annulee');

  // Reprendre au comptoir : la commande rejoint le circuit ordinaire et
  // part en cuisine. Aucune carte n'a été débitée.
  const b = await commandeAPayer(2500);
  const rb = await reg.denouerCommandeAPayer(b.cmd.id, 'au_comptoir');
  assert.equal(rb.statut, 'en_attente', rb.erreur);
  relu = await db.une(`SELECT statut FROM commandes WHERE id = $1`, [b.cmd.id]);
  assert.equal(relu.statut, 'en_attente');

  // Une action inventée ne fait rien.
  const c = await commandeAPayer(1500);
  assert.ok((await reg.denouerCommandeAPayer(c.cmd.id, 'encaisser')).erreur);
  relu = await db.une(`SELECT statut FROM commandes WHERE id = $1`, [c.cmd.id]);
  assert.equal(relu.statut, 'a_payer', 'la commande ne doit pas avoir bougé');

  // Une commande qui n'attend plus de paiement ne se dénoue pas.
  assert.ok((await reg.denouerCommandeAPayer(b.cmd.id, 'abandonner')).erreur);
});

test('dénouer ferme l\'intention en attente, sinon plus rien n\'est payable', async (t) => {
  if (!baseDispo) return t.skip('pas de base de données joignable');
  const { cmd } = await commandeAPayer(3000);
  const ouvert = await reg.ouvrirPaiementCommande(cmd.id);
  assert.ok(ouvert.paiement, ouvert.erreur);

  await reg.denouerCommandeAPayer(cmd.id, 'au_comptoir');
  const p = await db.une(`SELECT statut, echec_motif FROM paiements WHERE id = $1`, [ouvert.paiement.id]);
  assert.equal(p.statut, 'echoue');
  assert.match(p.echec_motif, /comptoir/);
  // L'index unique n'accepte qu'un paiement vivant : laisser celui-ci
  // debout interdirait toute nouvelle tentative sur cette commande.
  assert.equal(await reg.paiementVivantCommande(cmd.id), null);
});

test('une empreinte déjà autorisée ne se dénoue pas : c\'est un arbitrage', async (t) => {
  if (!baseDispo) return t.skip('pas de base de données joignable');
  const { cmd } = await commandeAPayer(4000);
  const ouvert = await ancienneEmpreinte(cmd);
  await reg.marquerAutorise(ouvert.paiement.intention_id);
  // marquerAutorise fait déjà sortir la commande de 'a_payer' : le refus
  // vient de là, et c'est bien ce qu'on veut vérifier — de l'argent est
  // bloqué sur la carte, seul Débiter ou Libérer doit y toucher.
  const r = await reg.denouerCommandeAPayer(cmd.id, 'abandonner');
  assert.ok(r.erreur, 'une commande avec empreinte prise ne se dénoue pas');
  const p = await db.une(`SELECT statut FROM paiements WHERE id = $1`, [ouvert.paiement.id]);
  assert.equal(p.statut, 'autorise', 'l\'empreinte doit rester intacte');
});

test('une clé secrète posée dans la variable publique n\'est jamais livrée au navigateur', async () => {
  // Le pire des deux cas : cette valeur part dans le HTML de chaque page de
  // paiement, lisible par le premier client venu — et une clé secrète
  // permet de débiter n'importe quelle carte.
  const avant = process.env.STRIPE_PUBLIC_KEY;
  try {
    for (const secrete of ['sk_test_51Abc', 'sk_live_51Abc', 'rk_live_51Abc']) {
      process.env.STRIPE_PUBLIC_KEY = secrete;
      assert.equal(clePubliqueEstSecrete(), true, secrete);
      assert.equal(clePublique(), '', `${secrete} ne doit pas sortir`);
    }
    // Une vraie clé publiable passe, elle.
    process.env.STRIPE_PUBLIC_KEY = 'pk_test_51Abc';
    assert.equal(clePubliqueEstSecrete(), false);
    assert.equal(clePublique(), 'pk_test_51Abc');
  } finally {
    if (avant === undefined) delete process.env.STRIPE_PUBLIC_KEY;
    else process.env.STRIPE_PUBLIC_KEY = avant;
  }
});

test('le diagnostic nomme l\'erreur sans jamais montrer la valeur', async () => {
  const avant = process.env.STRIPE_SECRET_KEY;
  const essayer = (valeur) => {
    process.env.STRIPE_SECRET_KEY = valeur;
    const d = diagnosticCleSecrete();
    // Aucune phrase ne doit recracher le secret qu'on vient de poser.
    if (d) assert.ok(!d.includes(valeur.trim()) || valeur.trim().length < 4,
      `le diagnostic ne doit pas contenir la valeur : ${d}`);
    return d;
  };
  try {
    assert.match(essayer(' sk_test_51Abc '), /espace|retour à la ligne/);
    assert.match(essayer('STRIPE_SECRET_KEY=sk_test_51Abc'), /=/);
    assert.match(essayer('whsec_9f2b1c'), /webhook/);
    assert.match(essayer('pk_test_51Abc'), /publiable/);
    assert.match(essayer('sogzoh-tzzzzzzzzsri0'), /aucun préfixe Stripe connu \(20 caractères\)/);

    // Une clé valide n'a rien à diagnostiquer, et une absence non plus.
    process.env.STRIPE_SECRET_KEY = 'sk_test_51AbcDef';
    assert.equal(diagnosticCleSecrete(), null);
    delete process.env.STRIPE_SECRET_KEY;
    assert.equal(diagnosticCleSecrete(), null);
  } finally {
    if (avant === undefined) delete process.env.STRIPE_SECRET_KEY;
    else process.env.STRIPE_SECRET_KEY = avant;
  }
});

test('une clé tronquée au préfixe est reconnue comme telle', async () => {
  // Stripe masque la clé secrète dans son tableau de bord : sélectionner ce
  // qui est affiché ne ramène que « sk_test_ », soit huit caractères.
  // C'est l'erreur la plus fréquente, et « aucun préfixe connu » enverrait
  // chercher au mauvais endroit.
  const avant = process.env.STRIPE_SECRET_KEY;
  try {
    for (const tronquee of ['sk_test_', 'sk_live_', 'rk_test_', 'rk_live_']) {
      process.env.STRIPE_SECRET_KEY = tronquee;
      assert.equal(paiementActif(), false, `${tronquee} ne doit pas activer le paiement`);
      assert.match(diagnosticCleSecrete(), /tronquée/, tronquee);
    }
    // Une clé complète n'est pas prise pour une clé tronquée.
    process.env.STRIPE_SECRET_KEY = 'sk_test_51AbcDefGhiJkl';
    assert.equal(diagnosticCleSecrete(), null);
  } finally {
    if (avant === undefined) delete process.env.STRIPE_SECRET_KEY;
    else process.env.STRIPE_SECRET_KEY = avant;
  }
});

test('une clé copiée depuis l\'affichage masqué de Stripe est reconnue', async () => {
  // Stripe affiche « sk_test_••••••• » : sélectionner ce texte à l'écran
  // ramène le préfixe ET les points de masquage. C'est le cas le plus
  // fréquent, et « aucun préfixe connu » serait faux — le préfixe est bon,
  // c'est la suite qui ne l'est pas.
  const avant = process.env.STRIPE_SECRET_KEY;
  try {
    for (const masquee of ['sk_test_•••••••', 'sk_live_·······', 'rk_test_*******', 'sk_test_' + '•'.repeat(99)]) {
      process.env.STRIPE_SECRET_KEY = masquee;
      assert.equal(paiementActif(), false, masquee);
      const d = diagnosticCleSecrete();
      assert.match(d, /masquage/, masquee);
      assert.ok(!d.includes(masquee), 'le diagnostic ne doit pas recracher la valeur');
    }
    // Une clé faite de lettres et de chiffres reste acceptée.
    process.env.STRIPE_SECRET_KEY = 'sk_test_51AbcDef';
    assert.equal(paiementActif(), true);
    assert.equal(diagnosticCleSecrete(), null);
  } finally {
    if (avant === undefined) delete process.env.STRIPE_SECRET_KEY;
    else process.env.STRIPE_SECRET_KEY = avant;
  }
});

test('annuler depuis l\'espace client rend l\'empreinte au lieu de bloquer l\'argent', async (t) => {
  if (!baseDispo) return t.skip('pas de base de données joignable');
  const { client, cmd } = await commandeAPayer(4200);
  const ouvert = await ancienneEmpreinte(cmd);
  await reg.marquerAutorise(ouvert.paiement.intention_id);

  // La commande est en attente, l'argent est bloqué sur la carte.
  let relu = await db.une(`SELECT statut FROM commandes WHERE id = $1`, [cmd.id]);
  assert.equal(relu.statut, 'en_attente');

  const r = await reg.annulerCommandeDuClient(cmd.id, client.id);
  assert.ok(!r.erreur, r.erreur);
  assert.equal(r.empreinteRendue, true, 'le client doit être prévenu que son argent est rendu');

  relu = await db.une(`SELECT statut FROM commandes WHERE id = $1`, [cmd.id]);
  assert.equal(relu.statut, 'annulee');
  const p = await db.une(`SELECT statut FROM paiements WHERE id = $1`, [ouvert.paiement.id]);
  assert.equal(p.statut, 'libere', 'sans ça, l\'argent reste bloqué environ sept jours');
});

test('annuler ferme aussi une intention pas encore confirmée', async (t) => {
  if (!baseDispo) return t.skip('pas de base de données joignable');
  const { client, cmd } = await commandeAPayer(1800);
  const ouvert = await reg.ouvrirPaiementCommande(cmd.id);

  const r = await reg.annulerCommandeDuClient(cmd.id, client.id);
  assert.ok(!r.erreur, r.erreur);
  assert.equal(r.empreinteRendue, false, 'rien n\'était bloqué : ne rien promettre');
  const p = await db.une(`SELECT statut FROM paiements WHERE id = $1`, [ouvert.paiement.id]);
  assert.equal(p.statut, 'echoue');
  assert.equal(await reg.paiementVivantCommande(cmd.id), null);
});

test('la commande d\'autrui, et celle déjà réglée, ne s\'annulent pas', async (t) => {
  if (!baseDispo) return t.skip('pas de base de données joignable');
  const { client, cmd } = await commandeAPayer(2000);
  assert.ok((await reg.annulerCommandeDuClient(cmd.id, -1)).erreur, 'un autre client doit être refusé');

  await db.executer(`UPDATE commandes SET statut = 'encaissee' WHERE id = $1`, [cmd.id]);
  assert.ok((await reg.annulerCommandeDuClient(cmd.id, client.id)).erreur, 'une commande réglée ne s\'annule pas');
});

test("l'état Stripe décide, et un état ambigu ne conclut rien", async () => {
  const { suiteDeLetatStripe } = await import('../server/lib/reglement.js');

  // Ce que le webhook aurait appris, la réconciliation doit l'apprendre à
  // l'identique : c'est la même table de correspondance.
  assert.equal(suiteDeLetatStripe('requires_capture'), 'autorise');
  assert.equal(suiteDeLetatStripe('succeeded'), 'capture');
  assert.equal(suiteDeLetatStripe('canceled'), 'echoue');

  // Et surtout : tant que le client est encore dans son paiement, on ne
  // conclut RIEN. Conclure « échoué » sur un 'requires_action' annulerait
  // la commande de quelqu'un en train de valider son 3-D Secure.
  for (const enCours of ['requires_payment_method', 'requires_confirmation',
                         'requires_action', 'processing', 'une_nouveaute_de_stripe']) {
    assert.equal(suiteDeLetatStripe(enCours), null, `${enCours} ne doit rien conclure`);
  }
});
