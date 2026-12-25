import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

/** Les soirées. Ce qui compte ici tient en une phrase : on ne vend jamais
 *  deux fois la dernière place. Le reste — l'affichage, le texte — se
 *  rattrape ; une place vendue deux fois, non. */

process.env.PAIEMENT_SIMULE = '1';
delete process.env.STRIPE_SECRET_KEY;

let db, ev, reg, baseDispo = false;
let client, compteur = 0;

// Un seul hook : node:test lance les `before()` de tête de fichier en
// PARALLÈLE, pas l'un après l'autre. Deux hooks se marcheraient dessus.
before(async () => {
  try {
    db = await import('../server/db.js');
    ev = await import('../server/lib/evenements.js');
    reg = await import('../server/lib/reglement.js');
    await db.query('SELECT 1');
    baseDispo = true;
  } catch {
    return;
  }
  const suffixe = String(Date.now()).slice(-6);
  client = await db.une(
    `INSERT INTO clients (prenom, nom, email, telephone, telephone_saisi, date_naissance)
     VALUES ('Soir','Test','soir@example.test',$1,$1,'1990-01-01') RETURNING *`,
    ['9997' + suffixe]
  );
});

after(async () => {
  if (!baseDispo) return;
  await db.executer(`DELETE FROM evenement_reservations WHERE client_id = $1`, [client.id]);
  await db.executer(`DELETE FROM evenements WHERE slug LIKE 'test-soiree-%'`);
  await db.executer(`DELETE FROM clients WHERE id = $1`, [client.id]);
  await db.pool.end();
});

/** Une soirée neuve, visible, dans trois semaines. */
async function soiree(places = 10, prixCents = 4500) {
  const slug = `test-soiree-${Date.now()}-${++compteur}`;
  return db.une(
    `INSERT INTO evenements (slug, titre, accroche, texte, date, heure, prix_cents, places, visible)
     VALUES ($1, 'Soirée d''essai', 'Une accroche.', 'Un paragraphe.\n\nUn autre.',
             (CURRENT_DATE + 21)::text, '20:00', $2, $3, true) RETURNING *`,
    [slug, prixCents, places]
  );
}

test('le total est recalculé depuis le prix en base, jamais reçu du navigateur', async (t) => {
  if (!baseDispo) return t.skip('pas de base de données joignable');
  const e = await soiree(10, 4500);
  const r = await ev.reserverPlaces(e.id, client.id, 3);
  assert.ok(r.reservation, r.erreur);
  assert.equal(r.reservation.total_cents, 13500, '3 × 45 €');
  assert.equal(r.reservation.statut, 'a_payer');
});

test('on ne vend pas plus de places qu\'il n\'en reste', async (t) => {
  if (!baseDispo) return t.skip('pas de base de données joignable');
  const e = await soiree(4);
  assert.ok((await ev.reserverPlaces(e.id, client.id, 3)).reservation);
  const trop = await ev.reserverPlaces(e.id, client.id, 3);
  assert.match(trop.erreur, /pas assez de places/);
  // Et le refus ne doit pas dire combien il en reste : la capacité d'une
  // soirée regarde le restaurant, pas le client.
  assert.doesNotMatch(trop.erreur, /\d/, 'le message ne doit contenir aucun chiffre');
  assert.ok((await ev.reserverPlaces(e.id, client.id, 1)).reservation);
  assert.match((await ev.reserverPlaces(e.id, client.id, 1)).erreur, /complète/);
});

test('deux réservations simultanées ne vendent pas deux fois la dernière place', async (t) => {
  if (!baseDispo) return t.skip('pas de base de données joignable');
  // Le cas qu'on ne peut pas rattraper : deux clients cliquent à la même
  // seconde. La transaction verrouille la soirée, donc le second lit le
  // décompte APRÈS l'écriture du premier.
  const e = await soiree(1);
  const [a, b] = await Promise.all([
    ev.reserverPlaces(e.id, client.id, 1),
    ev.reserverPlaces(e.id, client.id, 1),
  ]);
  const reussies = [a, b].filter(x => x.reservation).length;
  assert.equal(reussies, 1, 'une seule des deux doit aboutir');
  const { vendues } = await ev.placesRestantes(e.id);
  assert.equal(vendues, 1, 'jamais plus que la capacité');
});

test('une soirée invisible ou passée n\'accepte rien', async (t) => {
  if (!baseDispo) return t.skip('pas de base de données joignable');
  const cachee = await soiree(10);
  await db.executer(`UPDATE evenements SET visible = false WHERE id = $1`, [cachee.id]);
  assert.match((await ev.reserverPlaces(cachee.id, client.id, 1)).erreur, /pas ouvert/);

  const passee = await soiree(10);
  await db.executer(`UPDATE evenements SET date = '2020-01-01' WHERE id = $1`, [passee.id]);
  assert.match((await ev.reserverPlaces(passee.id, client.id, 1)).erreur, /passé/);
});

test('un nombre de places absurde est refusé', async (t) => {
  if (!baseDispo) return t.skip('pas de base de données joignable');
  const e = await soiree(100);
  for (const n of [0, -3, 'deux', 21]) {
    assert.ok((await ev.reserverPlaces(e.id, client.id, n)).erreur, `refus attendu pour ${n}`);
  }
});

test('une réservation non payée rend sa place au bout d\'un moment', async (t) => {
  if (!baseDispo) return t.skip('pas de base de données joignable');
  // Sans cette péremption, un panier abandonné à l'écran de carte bancaire
  // rendrait une soirée complète sans avoir rien vendu.
  const e = await soiree(2);
  const r = await ev.reserverPlaces(e.id, client.id, 2);
  assert.equal((await ev.placesRestantes(e.id)).restantes, 0);

  await db.executer(
    `UPDATE evenement_reservations SET cree_le = now() - interval '2 hours' WHERE id = $1`,
    [r.reservation.id]);
  assert.equal((await ev.placesRestantes(e.id)).restantes, 2, 'la place est rendue à la vente');

  // Une réservation PAYÉE, elle, ne se périme jamais.
  const p = await ev.reserverPlaces(e.id, client.id, 1);
  await ev.confirmerReservation(p.reservation.id);
  await db.executer(
    `UPDATE evenement_reservations SET cree_le = now() - interval '2 hours' WHERE id = $1`,
    [p.reservation.id]);
  assert.equal((await ev.placesRestantes(e.id)).restantes, 1, 'une place payée reste acquise');
});

test('le paiement d\'une place se rattache bien à sa réservation', async (t) => {
  if (!baseDispo) return t.skip('pas de base de données joignable');
  const e = await soiree(10, 3200);
  const r = await ev.reserverPlaces(e.id, client.id, 2);
  const ouvert = await reg.ouvrirPaiementEvenement(r.reservation.id);
  assert.ok(ouvert.paiement, ouvert.erreur);
  assert.equal(ouvert.paiement.montant_cents, 6400);
  assert.equal(ouvert.paiement.mode, 'immediat', 'une place se paie, elle ne se réserve pas sur empreinte');
  assert.equal(ouvert.paiement.evenement_reservation_id, r.reservation.id);

  // Rouvrir ne crée pas un second paiement : deux onglets bloqueraient
  // sinon deux fois le montant.
  const encore = await reg.ouvrirPaiementEvenement(r.reservation.id);
  assert.equal(encore.paiement.id, ouvert.paiement.id);

  // Le webhook confirme la place.
  const fait = await reg.marquerPaye(ouvert.paiement.intention_id);
  assert.equal(fait.reservation.statut, 'confirmee');
});

/** Une réservation payée en ligne, prête à être annulée. */
async function placePayee(e, places = 2) {
  const { reservation } = await ev.reserverPlaces(e.id, client.id, places);
  const { paiement } = await reg.ouvrirPaiementEvenement(reservation.id);
  await reg.marquerPaye(paiement.intention_id);
  return { reservation, paiement };
}

test('une demande d\'annulation ne libère rien tant que le salon n\'a pas tranché', async (t) => {
  if (!baseDispo) return t.skip('pas de base de données joignable');
  const e = await soiree(5, 4500);
  const { reservation, paiement } = await placePayee(e, 4);

  assert.ok((await ev.demanderAnnulation(reservation.id, -1)).erreur, 'pas la réservation d\'autrui');
  assert.ok((await reg.accepterAnnulationEvenement(reservation.id)).erreur, 'rien à accepter sans demande');

  const d = await ev.demanderAnnulation(reservation.id, client.id, ' Malade ');
  assert.equal(d.reservation.annulation_motif, 'Malade');
  assert.equal(d.reservation.statut, 'confirmee');
  assert.equal((await ev.placesRestantes(e.id)).restantes, 1, 'la place reste prise');
  assert.ok((await ev.demanderAnnulation(reservation.id, client.id)).erreur, 'une seule demande');

  const a = await reg.accepterAnnulationEvenement(reservation.id);
  assert.equal(a.renduCents, 18000, 'tout est rendu');
  assert.equal((await ev.placesRestantes(e.id)).restantes, 5, 'la place revient à la vente');
  const p = await db.une(`SELECT statut FROM paiements WHERE id = $1`, [paiement.id]);
  assert.equal(p.statut, 'rembourse');
  assert.ok((await reg.accepterAnnulationEvenement(reservation.id)).erreur, 'on ne rembourse pas deux fois');
});

test('accepter avec frais retient 3 %, refuser ne rend rien', async (t) => {
  if (!baseDispo) return t.skip('pas de base de données joignable');
  const e = await soiree(10, 5000);
  const un = await placePayee(e, 2);
  await ev.demanderAnnulation(un.reservation.id, client.id);
  assert.equal((await reg.accepterAnnulationEvenement(un.reservation.id, { avecFrais: true })).renduCents, 9700);

  const deux = await placePayee(e, 2);
  await ev.demanderAnnulation(deux.reservation.id, client.id);
  assert.ok(!(await ev.refuserAnnulation(deux.reservation.id)).erreur);
  const p = await db.une(`SELECT statut FROM paiements WHERE id = $1`, [deux.paiement.id]);
  assert.equal(p.statut, 'capture', 'l\'argent reste acquis');
  assert.equal((await ev.placesRestantes(e.id)).restantes, 8);
  assert.ok((await ev.demanderAnnulation(deux.reservation.id, client.id)).erreur, 'pas de relance après un refus');
  assert.ok((await reg.accepterAnnulationEvenement(deux.reservation.id)).erreur, 'un refus est définitif');
});

test('une soirée à la carte : on demande aussi, sans rien à rembourser', async (t) => {
  if (!baseDispo) return t.skip('pas de base de données joignable');
  const e = await soiree(5, 0);
  await db.executer(`UPDATE evenements SET prix_texte = 'À la carte' WHERE id = $1`, [e.id]);
  const { reservation } = await ev.reserverPlaces(e.id, client.id, 3);
  await ev.demanderAnnulation(reservation.id, client.id);
  assert.equal((await reg.accepterAnnulationEvenement(reservation.id)).renduCents, 0);
  assert.equal((await ev.placesRestantes(e.id)).restantes, 5);
});

test('une soirée qui a vendu ne se supprime pas', async (t) => {
  if (!baseDispo) return t.skip('pas de base de données joignable');
  const e = await soiree(10);
  assert.equal(await ev.obstacleASuppression(e.id), null, 'rien de vendu : elle part');

  const r = await ev.reserverPlaces(e.id, client.id, 1);
  await ev.confirmerReservation(r.reservation.id);
  const obstacle = await ev.obstacleASuppression(e.id);
  assert.match(obstacle, /vendu/);
  assert.match(obstacle, /Visible/, 'le refus doit dire quoi faire à la place');
});

test('paragraphes() découpe sur les lignes vides', async () => {
  assert.deepEqual(ev.paragraphes('Un.\n\nDeux.\n\n\nTrois.'), ['Un.', 'Deux.', 'Trois.']);
  assert.deepEqual(ev.paragraphes('  '), []);
  assert.deepEqual(ev.paragraphes(null), []);
  // Un simple retour à la ligne ne coupe pas : c'est une respiration, pas
  // un nouveau paragraphe.
  assert.deepEqual(ev.paragraphes('Une phrase\nqui continue.'), ['Une phrase\nqui continue.']);
});

// ── Le prix peut être un texte : « À la carte » ─────────────────────────

test('le prix saisi au salon : un montant, ou un texte', async () => {
  const { lirePrix, prixAffiche, prixParPersonne, prixSaisi } = await import('../server/lib/evenements.js');
  assert.deepEqual(lirePrix('45'), { prix_cents: 4500, prix_texte: '' });
  assert.deepEqual(lirePrix('45,50'), { prix_cents: 4550, prix_texte: '' });
  assert.deepEqual(lirePrix('45 €'), { prix_cents: 4500, prix_texte: '' });
  assert.deepEqual(lirePrix('  À la carte '), { prix_cents: 0, prix_texte: 'À la carte' });
  assert.ok(lirePrix('').erreur);
  assert.ok(lirePrix('x'.repeat(61)).erreur);

  const carte = { prix_cents: 0, prix_texte: 'À la carte' };
  const fixe = { prix_cents: 4500, prix_texte: '' };
  assert.equal(prixAffiche(carte), 'À la carte');
  assert.equal(prixAffiche(fixe), '45 €');
  assert.equal(prixParPersonne(carte), false);
  assert.equal(prixParPersonne(fixe), true);
  assert.equal(prixParPersonne({ prix_cents: 0, prix_texte: '' }), false, 'une soirée gratuite ne passe pas au paiement');
  assert.equal(prixSaisi(carte), 'À la carte');
  assert.equal(prixSaisi(fixe), '45,00');
});

test('une soirée « à la carte » réserve la place sans paiement', async (t) => {
  if (!baseDispo) return t.skip('pas de base de données joignable');
  const e = await soiree(10, 0);
  await db.executer(`UPDATE evenements SET prix_texte = 'À la carte' WHERE id = $1`, [e.id]);
  const r = await ev.reserverPlaces(e.id, client.id, 4);
  assert.ok(r.reservation, r.erreur);
  assert.equal(r.reservation.total_cents, 0);
  assert.equal(r.reservation.statut, 'confirmee', 'rien à régler en ligne : la place est acquise');
  // Et elle compte bien dans les places vendues.
  assert.equal((await ev.placesRestantes(e.id)).restantes, 6);
});
