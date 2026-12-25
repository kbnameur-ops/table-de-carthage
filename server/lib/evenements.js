import { une, query, transaction } from '../db.js';
import { genererReference } from './reference.js';
import { aujourdHui } from './jours.js';
import { euros, versCents } from './money.js';

/** Le prix d'une soirée tel qu'on le saisit au salon : un montant par
 *  personne (« 45 », « 45,50 »), ou un texte quand il n'y a pas de prix
 *  d'entrée (« À la carte », « Selon menu »). Rend les deux colonnes à
 *  enregistrer, ou une erreur. */
export function lirePrix(saisie) {
  const texte = String(saisie ?? '').trim();
  if (!texte) return { erreur: 'Prix requis : un montant (45 ou 45,50) ou un texte (À la carte).' };
  const cents = versCents(texte.replace(/\s*€$/, ''));
  if (cents !== null) return { prix_cents: cents, prix_texte: '' };
  if (texte.length > 60) return { erreur: 'Le prix en texte ne doit pas dépasser 60 caractères.' };
  return { prix_cents: 0, prix_texte: texte };
}

/** Ce qu'on affiche : le texte s'il y en a un, sinon le montant. */
export function prixAffiche(e) {
  return e.prix_texte ? e.prix_texte : euros(e.prix_cents);
}

/** Vrai si la soirée a un prix par personne à régler en ligne. */
export function prixParPersonne(e) {
  return !e.prix_texte && e.prix_cents > 0;
}

/** La valeur à remettre dans le champ du formulaire du salon. */
export function prixSaisi(e) {
  return e.prix_texte || (e.prix_cents / 100).toFixed(2).replace('.', ',');
}

/** Les événements : soirées à thème, concerts, dîners de fête.
 *
 *  Un événement n'est pas un plat. On ne le commande pas, on y prend une
 *  place — d'où une date, un nombre de places, un prix par personne, et un
 *  paiement au moment de la réservation. C'est aussi pourquoi il vit dans
 *  ses propres tables plutôt que dans une catégorie de la carte.
 *
 *  ── Ce qui compte vraiment ici : les places ──
 *  Vendre deux fois la dernière place d'une soirée est la seule faute
 *  qu'on ne peut pas rattraper. Le décompte se fait donc dans une
 *  transaction qui verrouille l'événement, et jamais depuis un nombre lu à
 *  l'écran.
 */

/** Une réservation attend son paiement : sa place est retenue, mais pas
 *  pour toujours. Au-delà de ce délai, un panier abandonné à l'écran de
 *  carte bancaire rend sa place à la vente — sinon une soirée se
 *  retrouverait complète sans avoir rien vendu. */
const MINUTES_DE_RETENUE = 30;

const VIVANTES = `(statut = 'confirmee' OR statut = 'honoree'
                   OR (statut = 'a_payer' AND cree_le > now() - interval '${MINUTES_DE_RETENUE} minutes'))`;

/** Les événements à venir, visibles, dans l'ordre choisi au salon puis par
 *  date. Chacun porte ses photos et ses places restantes : la page
 *  publique n'a plus qu'à afficher. */
export async function evenementsPublics() {
  const evenements = await query(
    `SELECT e.*,
            COALESCE(r.vendues, 0)::int AS places_vendues
       FROM evenements e
       LEFT JOIN (
         SELECT evenement_id, SUM(places) AS vendues
           FROM evenement_reservations
          WHERE ${VIVANTES}
          GROUP BY evenement_id
       ) r ON r.evenement_id = e.id
      WHERE e.visible = true AND e.date >= $1
      ORDER BY e.position, e.date, e.heure`,
    [aujourdHui()]
  );
  if (!evenements.length) return [];

  const photos = await query(
    `SELECT * FROM evenement_photos WHERE evenement_id = ANY($1) ORDER BY position, id`,
    [evenements.map(e => e.id)]
  );
  return evenements.map(e => ({
    ...e,
    photos: photos.filter(p => p.evenement_id === e.id),
    placesRestantes: Math.max(0, e.places - e.places_vendues),
  }));
}

/** Un événement par son adresse publique. Rend aussi ceux qui ne sont pas
 *  visibles : c'est ainsi que le salon prévisualise une soirée avant de
 *  l'annoncer. Au contrôle d'appel de décider quoi en faire. */
export async function evenementParSlug(slug) {
  const e = await une(`SELECT * FROM evenements WHERE slug = $1`, [slug]);
  if (!e) return null;
  const photos = await query(
    `SELECT * FROM evenement_photos WHERE evenement_id = $1 ORDER BY position, id`, [e.id]);
  const { restantes } = await placesRestantes(e.id);
  return { ...e, photos, placesRestantes: restantes, estPasse: e.date < aujourdHui() };
}

/** Ce qu'il reste à vendre, recalculé depuis les réservations. */
export async function placesRestantes(evenementId, t = null) {
  const executeur = t || { une };
  const e = await executeur.une(`SELECT places FROM evenements WHERE id = $1`, [evenementId]);
  if (!e) return { erreur: 'Événement introuvable.' };
  const { vendues } = await executeur.une(
    `SELECT COALESCE(SUM(places), 0)::int AS vendues
       FROM evenement_reservations
      WHERE evenement_id = $1 AND ${VIVANTES}`,
    [evenementId]
  );
  return { restantes: Math.max(0, e.places - vendues), vendues, total: e.places };
}

/** Prend des places, ou explique pourquoi c'est impossible.
 *
 *  Tout se joue dans la transaction : l'événement est verrouillé le temps
 *  de recompter et d'écrire. Deux clients qui cliquent sur la dernière
 *  place à la même seconde se sérialisent ici — le second lit le décompte
 *  APRÈS l'écriture du premier, et se voit refuser sa place au lieu de la
 *  vendre une deuxième fois.
 *
 *  Le montant n'est jamais lu depuis le navigateur : il est recalculé à
 *  partir du prix en base, faute de quoi une soirée à 45 € se paierait
 *  1 centime. */
export async function reserverPlaces(evenementId, clientId, placesDemandees) {
  const n = parseInt(placesDemandees, 10);
  if (!Number.isInteger(n) || n < 1) return { erreur: 'Nombre de places invalide.' };
  if (n > 20) return { erreur: 'Au-delà de 20 places, appelez-nous : nous organiserons cela avec vous.' };

  return transaction(async (t) => {
    const e = await t.une(`SELECT * FROM evenements WHERE id = $1 FOR UPDATE`, [evenementId]);
    if (!e) return { erreur: 'Événement introuvable.' };
    if (!e.visible) return { erreur: 'Cet événement n\'est pas ouvert à la réservation.' };
    if (e.date < aujourdHui()) return { erreur: 'Cet événement est passé.' };

    const { restantes } = await placesRestantes(evenementId, t);
    if (restantes <= 0) return { erreur: 'Cette soirée est complète.' };
    if (n > restantes) {
      // Sans le chiffre : le nombre de places est une donnée
      // d'exploitation, et un message d'erreur est un endroit comme un
      // autre pour la laisser fuir.
      return { erreur: 'Il ne reste pas assez de places pour cette demande. Essayez avec moins de couverts, ou appelez-nous.' };
    }

    // Sans prix par personne (soirée « à la carte », ou gratuite), il n'y a
    // rien à payer en ligne : la place est acquise tout de suite, et
    // l'addition se règle sur place comme un dîner ordinaire.
    const aPayer = prixParPersonne(e);
    const reservation = await t.une(
      `INSERT INTO evenement_reservations (reference, evenement_id, client_id, places, total_cents, statut)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [genererReference('EVT'), evenementId, clientId, n, aPayer ? e.prix_cents * n : 0,
       aPayer ? 'a_payer' : 'confirmee']
    );
    return { reservation, evenement: e };
  });
}

/** La place est payée : elle est acquise. */
export async function confirmerReservation(reservationId) {
  return une(
    `UPDATE evenement_reservations SET statut = 'confirmee'
      WHERE id = $1 AND statut = 'a_payer' RETURNING *`,
    [reservationId]
  );
}

/** Le client demande à annuler. Rien n'est annulé ici : la place reste
 *  prise jusqu'à la décision du salon. Une demande refusée ne se renvoie
 *  pas en boucle — la suite se passe au téléphone. */
export async function demanderAnnulation(reservationId, clientId, motif = '') {
  const r = await une(
    `UPDATE evenement_reservations r
        SET annulation_demandee_le = now(), annulation_motif = $3
       FROM evenements e
      WHERE e.id = r.evenement_id AND r.id = $1 AND r.client_id = $2
        AND r.statut = 'confirmee' AND r.annulation_demandee_le IS NULL AND e.date >= $4
      RETURNING r.*, e.titre, e.date, e.heure`,
    [reservationId, clientId, String(motif || '').trim().slice(0, 300), aujourdHui()]
  );
  return r ? { reservation: r }
    : { erreur: 'Cette demande ne peut pas être envoyée. Appelez le restaurant.' };
}

/** Le salon refuse la demande : la réservation tient, rien n'est rendu. */
export async function refuserAnnulation(reservationId) {
  const r = await une(
    `UPDATE evenement_reservations SET annulation_refusee_le = now()
      WHERE id = $1 AND statut = 'confirmee'
        AND annulation_demandee_le IS NOT NULL AND annulation_refusee_le IS NULL
      RETURNING *`, [reservationId]);
  return r ? { reservation: r } : { erreur: 'Aucune demande en attente sur cette réservation.' };
}

/** Vrai si une demande d'annulation attend la décision du salon. */
export function demandeEnAttente(r) {
  return r.statut === 'confirmee' && !!r.annulation_demandee_le && !r.annulation_refusee_le;
}

/** Les réservations d'un événement, pour le salon. */
export async function reservationsDe(evenementId) {
  return query(
    `SELECT r.*, c.prenom, c.nom, c.telephone_saisi, c.email,
            EXISTS (SELECT 1 FROM paiements p WHERE p.evenement_reservation_id = r.id
                      AND p.statut = 'capture') AS payee_en_ligne,
            (SELECT SUM(p.rembourse_cents)::int FROM paiements p
              WHERE p.evenement_reservation_id = r.id AND p.statut = 'rembourse') AS rembourse_cents
       FROM evenement_reservations r
       JOIN clients c ON c.id = r.client_id
      WHERE r.evenement_id = $1
      ORDER BY (r.statut = 'confirmee' AND r.annulation_demandee_le IS NOT NULL
                AND r.annulation_refusee_le IS NULL) DESC, r.cree_le DESC`,
    [evenementId]
  );
}

/** Les réservations d'un client, pour son espace. */
export async function reservationsDuClient(clientId) {
  return query(
    `SELECT r.*, e.titre, e.slug, e.date, e.heure, e.prix_texte
       FROM evenement_reservations r
       JOIN evenements e ON e.id = r.evenement_id
      WHERE r.client_id = $1
      ORDER BY e.date DESC`,
    [clientId]
  );
}

/** Tous les événements pour le salon, passés compris, avec leur décompte. */
export async function evenementsDuSalon() {
  return query(
    `SELECT e.*,
            COALESCE(r.vendues, 0)::int    AS places_vendues,
            COALESCE(r.encaisse, 0)::int   AS encaisse_cents,
            COALESCE(r.demandes, 0)::int   AS demandes_annulation,
            COALESCE(p.nb_photos, 0)::int  AS nb_photos
       FROM evenements e
       LEFT JOIN (
         SELECT evenement_id,
                SUM(places) FILTER (WHERE statut IN ('confirmee','honoree'))      AS vendues,
                SUM(total_cents) FILTER (WHERE statut IN ('confirmee','honoree')) AS encaisse,
                COUNT(*) FILTER (WHERE statut = 'confirmee' AND annulation_demandee_le IS NOT NULL
                                   AND annulation_refusee_le IS NULL) AS demandes
           FROM evenement_reservations GROUP BY evenement_id
       ) r ON r.evenement_id = e.id
       LEFT JOIN (
         SELECT evenement_id, COUNT(*) AS nb_photos FROM evenement_photos GROUP BY evenement_id
       ) p ON p.evenement_id = e.id
      ORDER BY e.date DESC, e.heure DESC`
  );
}

/** Ce qui empêche de supprimer un événement, ou `null`.
 *
 *  Même règle que pour une table qui a servi : une soirée qui a vendu des
 *  places porte des ventes, et les effacer emporterait de l'argent
 *  encaissé. On la rend invisible, on ne l'efface pas. */
export async function obstacleASuppression(evenementId) {
  const { n } = await une(
    `SELECT COUNT(*)::int AS n FROM evenement_reservations
      WHERE evenement_id = $1 AND statut IN ('confirmee','honoree')`,
    [evenementId]
  );
  if (n > 0) {
    return `Cette soirée a vendu ${n} réservation${n > 1 ? 's' : ''}.`
      + ' La supprimer effacerait ces ventes de votre caisse. Décochez « Visible » :'
      + ' elle disparaît du site, et les réservations restent consultables.';
  }
  return null;
}

/** Le texte long, découpé en paragraphes. Une ligne vide sépare, comme on
 *  l'écrit naturellement dans un champ de saisie. */
export function paragraphes(texte) {
  return String(texte || '')
    .split(/\n\s*\n/)
    .map(p => p.trim())
    .filter(Boolean);
}
