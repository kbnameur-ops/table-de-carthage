import { une, query, executer, transaction } from '../db.js';
import {
  creerIntention, recupererSecret, capturer, liberer, rembourser, paiementDisponible,
  creerClientStripe, definirEnregistrement, etatIntention, paiementSimule,
} from './paiement.js';
import { encaisserCommande, encaisserTablee } from './encaissement.js';
import { additionDeTablee } from './tablees.js';
import { aujourdHui, creneauPasse, jourVoisin, libelleJourCourt } from './jours.js';

/** Le règlement : ce qui relie une intention de paiement Stripe à une
 *  commande ou à une addition, et ce qui se passe quand elle aboutit.
 *
 *  `lib/paiement.js` parle à Stripe et ne sait rien du restaurant ;
 *  `lib/encaissement.js` connaît la cagnotte et la fidélité mais rien de
 *  Stripe. Ce fichier est la charnière, et c'est le seul endroit où les
 *  deux se rencontrent — pour qu'il n'existe qu'un seul chemin entre « la
 *  carte a été débitée » et « la commande est encaissée ».
 */

/** L'identifiant de la fiche Stripe du client, créée à la première
 *  tentative de paiement puis réutilisée.
 *
 *  Sans elle, la case « enregistrer ma carte » ne peut pas être honorée :
 *  Stripe ne conserve un moyen de paiement que rattaché à un client. En
 *  recréer une à chaque commande éparpillerait les cartes enregistrées
 *  entre plusieurs fiches, et le client ne retrouverait jamais la sienne.
 *
 *  Une panne de ce côté ne doit pas empêcher de payer : on rend `null`, le
 *  paiement se fait sans fiche, et la carte n'est simplement pas
 *  enregistrable cette fois-ci. */
export async function ficheStripeDuClient(clientId) {
  if (!clientId) return null;
  const client = await une(`SELECT * FROM clients WHERE id = $1`, [clientId]);
  if (!client) return null;
  if (client.stripe_client_id) return client.stripe_client_id;

  try {
    const id = await creerClientStripe({
      prenom: client.prenom, nom: client.nom, email: client.email,
      telephone: client.telephone_saisi || client.telephone, clientId: client.id,
    });
    // Une écriture concurrente a pu poser la sienne entre-temps : la
    // condition garde la première et jette la seconde plutôt que de violer
    // l'index unique.
    const pose = await une(
      `UPDATE clients SET stripe_client_id = $1
        WHERE id = $2 AND stripe_client_id IS NULL RETURNING stripe_client_id`,
      [id, client.id]
    );
    if (pose) return pose.stripe_client_id;
    const relu = await une(`SELECT stripe_client_id FROM clients WHERE id = $1`, [client.id]);
    return relu?.stripe_client_id ?? null;
  } catch {
    return null;
  }
}

/** Le client demande (ou ne demande plus) que sa carte soit gardée pour la
 *  prochaine fois. Appelé juste avant la confirmation, avec ce qui est
 *  coché à l'écran à cet instant.
 *
 *  Seul un paiement encore en attente de confirmation se laisse modifier :
 *  une fois la carte débitée, la question ne se pose plus. */
export async function choisirEnregistrementCarte(paiementId, enregistrer, { clientId = null } = {}) {
  const p = await une(`SELECT * FROM paiements WHERE id = $1`, [paiementId]);
  if (!p) return { erreur: 'Paiement introuvable.' };
  if (clientId !== null && p.client_id !== clientId) return { erreur: 'Paiement introuvable.' };
  if (p.statut !== 'a_confirmer') return { erreur: 'Ce paiement est déjà traité.' };

  await definirEnregistrement(p.intention_id, enregistrer);
  await executer(`UPDATE paiements SET carte_enregistree = $1 WHERE id = $2`,
    [!!enregistrer, paiementId]);
  return { enregistrer: !!enregistrer };
}

/** Ce qu'une commande à emporter réclame encore. Recalculé depuis les
 *  lignes, jamais lu depuis le navigateur. */
export async function resteAPayerCommande(commandeId) {
  const c = await une(`SELECT * FROM commandes WHERE id = $1`, [commandeId]);
  if (!c) return { erreur: 'Commande introuvable.' };
  if (c.statut === 'annulee') return { erreur: 'Cette commande est annulée.' };
  if (c.statut === 'encaissee') return { erreur: 'Cette commande est déjà réglée.' };
  return { commande: c, montantCents: c.total_cents - c.remise_cagnotte_cents };
}

/** Le paiement encore vivant sur une commande, s'il y en a un. */
export async function paiementVivantCommande(commandeId) {
  return (await une(
    `SELECT * FROM paiements
      WHERE commande_id = $1 AND statut IN ('a_confirmer','autorise','capture')`,
    [commandeId]
  )) ?? null;
}

export async function paiementVivantTablee(tableeId) {
  return (await une(
    `SELECT * FROM paiements
      WHERE tablee_id = $1 AND statut IN ('a_confirmer','autorise','capture')`,
    [tableeId]
  )) ?? null;
}

/** La clé d'idempotence d'une nouvelle tentative.
 *
 *  Le numéro de tentative en fait partie : sans lui, Stripe rendrait à la
 *  deuxième tentative du même montant l'intention close de la première, et
 *  plus rien ne serait payable. Deux requêtes simultanées comptent la même
 *  chose et retombent donc bien sur une seule intention. */
async function cleDeTentative(prefixe, colonne, id, montantCents) {
  const { n } = await une(
    `SELECT COUNT(*)::int AS n FROM paiements WHERE ${colonne} = $1`, [id]);
  return `${prefixe}-${id}-${montantCents}-immediat-${n}`;
}

/** Ouvre — ou retrouve — le paiement d'une commande à emporter, en débit
 *  immédiat comme tout paiement fait sur le site.
 *
 *  Retrouver plutôt que recréer est la moitié du travail : un client qui
 *  recharge la page de paiement, ou qui y revient depuis son espace, doit
 *  retomber sur la même intention. En créer une seconde pourrait le débiter
 *  deux fois.
 *
 *  `devenu` signale que c'est cette lecture qui a découvert le paiement
 *  abouti : à l'appelant de prévenir le salon, le webhook ne le fera plus. */
export async function ouvrirPaiementCommande(commandeId) {
  if (!paiementDisponible()) return { erreur: 'Le paiement en ligne n\'est pas activé.' };

  const reste = await resteAPayerCommande(commandeId);
  if (reste.erreur) return reste;
  if (reste.montantCents <= 0) return { erreur: 'Il n\'y a rien à régler sur cette commande.' };

  const vivant = await paiementVivantCommande(commandeId);
  if (vivant) {
    const { paiement: existant, devenu } = await reconcilierPaiement(vivant);
    if (existant.statut === 'autorise' || existant.statut === 'capture') {
      return { paiement: existant, dejaRegle: true, devenu };
    }
    if (existant.statut === 'a_confirmer') {
      if (existant.mode === 'immediat' && existant.montant_cents === reste.montantCents && existant.intention_id) {
        return { paiement: existant, secretClient: await recupererSecret(existant.intention_id) };
      }
      // Montant changé, ou empreinte ouverte avant le passage au débit
      // immédiat : on la ferme aussi chez Stripe, sinon un onglet resté
      // ouvert pourrait encore la confirmer en plus de la nouvelle.
      const clos = await clorePaiement(existant, 'remplacé par un nouveau paiement');
      if (clos.erreur) return clos;
    }
  }

  const intention = await creerIntention({
    montantCents: reste.montantCents, mode: 'immediat',
    cle: await cleDeTentative('cmd', 'commande_id', commandeId, reste.montantCents),
    description: `Commande ${reste.commande.reference} — La Table de Carthage`,
    metadonnees: { commande_id: String(commandeId), reference: reste.commande.reference },
    clientStripeId: await ficheStripeDuClient(reste.commande.client_id),
  });

  const paiement = await une(
    `INSERT INTO paiements (client_id, commande_id, montant_cents, mode, intention_id)
     VALUES ($1, $2, $3, 'immediat', $4) RETURNING *`,
    [reste.commande.client_id, commandeId, reste.montantCents, intention.id]
  );
  return { paiement, secretClient: intention.secretClient };
}

/** Ouvre — ou retrouve — le paiement d'une addition de table. Toujours en
 *  débit immédiat : le client règle ce qu'il a consommé, il n'y a rien à
 *  arbitrer plus tard. */
export async function ouvrirPaiementTablee(tableeId) {
  if (!paiementDisponible()) return { erreur: 'Le paiement en ligne n\'est pas activé.' };

  const tablee = await une(`SELECT * FROM tablees WHERE id = $1`, [tableeId]);
  if (!tablee) return { erreur: 'Addition introuvable.' };
  if (tablee.statut === 'fermee') return { erreur: 'Cette addition est déjà réglée.' };

  const addition = await additionDeTablee(tableeId);
  if (!addition.total) return { erreur: 'Il n\'y a rien à régler sur cette table.' };

  const existant = await paiementVivantTablee(tableeId);
  if (existant) {
    if (existant.statut !== 'a_confirmer') return { paiement: existant, dejaRegle: true };
    if (existant.montant_cents === addition.total) {
      return { paiement: existant, secretClient: await recupererSecret(existant.intention_id) };
    }
    // Le repas a continué depuis : le montant a bougé, on repart à neuf.
    await executer(
      `UPDATE paiements SET statut = 'echoue', echec_motif = 'addition modifiée' WHERE id = $1`,
      [existant.id]
    );
  }

  const intention = await creerIntention({
    montantCents: addition.total, mode: 'immediat',
    cle: await cleDeTentative('tab', 'tablee_id', tableeId, addition.total),
    description: `Addition table — La Table de Carthage`,
    metadonnees: { tablee_id: String(tableeId) },
    clientStripeId: await ficheStripeDuClient(tablee.client_id),
  });

  const paiement = await une(
    `INSERT INTO paiements (client_id, tablee_id, montant_cents, mode, intention_id)
     VALUES ($1, $2, $3, 'immediat', $4) RETURNING *`,
    [tablee.client_id, tableeId, addition.total, intention.id]
  );
  return { paiement, secretClient: intention.secretClient };
}

/** Ouvre — ou retrouve — le paiement d'une place de soirée.
 *
 *  Toujours en débit immédiat : une place se paie à la réservation, il n'y
 *  a rien à arbitrer plus tard comme pour une commande qu'on vient
 *  chercher. C'est aussi ce qui rend la place vraiment acquise — une
 *  empreinte se libère, un paiement non. */
export async function ouvrirPaiementEvenement(reservationId) {
  if (!paiementDisponible()) return { erreur: 'Le paiement en ligne n\'est pas activé.' };

  const r = await une(
    `SELECT r.*, e.titre FROM evenement_reservations r
       JOIN evenements e ON e.id = r.evenement_id
      WHERE r.id = $1`, [reservationId]);
  if (!r) return { erreur: 'Réservation introuvable.' };
  if (r.statut === 'annulee') return { erreur: 'Cette réservation est annulée.' };
  if (r.statut !== 'a_payer') return { paiement: null, dejaRegle: true };

  const existant = await paiementVivantEvenement(reservationId);
  if (existant) {
    if (existant.statut !== 'a_confirmer') return { paiement: existant, dejaRegle: true };
    if (existant.montant_cents === r.total_cents && existant.intention_id) {
      return { paiement: existant, secretClient: await recupererSecret(existant.intention_id) };
    }
    await executer(
      `UPDATE paiements SET statut = 'echoue', echec_motif = 'montant obsolète' WHERE id = $1`,
      [existant.id]);
  }

  const intention = await creerIntention({
    montantCents: r.total_cents, mode: 'immediat',
    cle: await cleDeTentative('evt', 'evenement_reservation_id', reservationId, r.total_cents),
    description: `${r.titre} — ${r.places} place${r.places > 1 ? 's' : ''} — La Table de Carthage`,
    metadonnees: { evenement_reservation_id: String(reservationId), reference: r.reference },
    clientStripeId: await ficheStripeDuClient(r.client_id),
  });

  const paiement = await une(
    `INSERT INTO paiements (client_id, evenement_reservation_id, montant_cents, mode, intention_id)
     VALUES ($1, $2, $3, 'immediat', $4) RETURNING *`,
    [r.client_id, reservationId, r.total_cents, intention.id]
  );
  return { paiement, secretClient: intention.secretClient, reservation: r };
}

export async function paiementVivantEvenement(reservationId) {
  return (await une(
    `SELECT * FROM paiements
      WHERE evenement_reservation_id = $1 AND statut IN ('a_confirmer','autorise','capture')`,
    [reservationId]
  )) ?? null;
}

/** L'empreinte est autorisée : l'argent est bloqué, rien n'est encore
 *  débité. La commande peut partir en cuisine — c'est ici, et seulement
 *  ici, qu'elle quitte 'a_payer'. */
export async function marquerAutorise(intentionId) {
  return transaction(async (t) => {
    const p = await t.une(
      `UPDATE paiements SET statut = 'autorise', autorise_le = now()
        WHERE intention_id = $1 AND statut = 'a_confirmer' RETURNING *`,
      [intentionId]
    );
    if (!p) return { ignore: true }; // événement déjà traité, ou paiement inconnu

    if (p.commande_id) {
      await t.executer(
        `UPDATE commandes SET statut = 'en_attente' WHERE id = $1 AND statut = 'a_payer'`,
        [p.commande_id]
      );
    }
    return { paiement: p };
  });
}

/** Demande à Stripe où en est réellement un paiement, et met notre base
 *  d'accord avec lui.
 *
 *  Pourquoi ce second chemin : le webhook est la voie normale, et c'est la
 *  seule qui fonctionne quand le client ferme son onglet en plein
 *  paiement. Mais il dépend d'une configuration extérieure au code — une
 *  adresse déclarée dans le tableau de bord Stripe, un secret de signature
 *  qui correspond, et le bon mode (un endpoint déclaré en mode test ne
 *  reçoit rien d'un compte passé en mode réel). Quand cette configuration
 *  est absente ou fausse, AUCUN webhook n'arrive, et rien ne le signale :
 *  la carte est débitée ou bloquée chez Stripe pendant que la commande
 *  reste « à régler » pour toujours. C'est exactement ce qui s'est
 *  produit.
 *
 *  Interroger Stripe au retour du navigateur rattrape tous les cas où le
 *  client est encore là — c'est-à-dire la quasi-totalité. Le webhook garde
 *  son rôle pour les autres.
 *
 *  Ne touche qu'un paiement en attente de confirmation : un paiement déjà
 *  autorisé, capturé ou échoué a son état, et Stripe n'a rien à y redire.
 *  Une panne de réseau n'est pas une erreur ici — on rend l'état connu. */
/** Ce que l'état d'une intention chez Stripe implique pour notre paiement.
 *
 *  Séparé de l'appel réseau parce que c'est cette table de correspondance
 *  qui décide si une commande part en cuisine ou reste à régler — elle
 *  mérite d'être lisible et vérifiable sans Stripe au bout du fil.
 *
 *  Rend `null` quand il n'y a rien à conclure : le client est encore dans
 *  son paiement ('requires_confirmation', 'requires_action', 'processing'),
 *  ou sa carte vient d'être refusée et il peut retenter sur la même
 *  intention ('requires_payment_method'). */
export function suiteDeLetatStripe(statutStripe) {
  switch (statutStripe) {
    case 'requires_capture': return 'autorise';   // empreinte posée, rien de débité
    case 'succeeded':        return 'capture';    // débit abouti
    case 'canceled':         return 'echoue';
    default:                 return null;
  }
}

export async function reconcilierPaiement(paiement) {
  if (!paiement || paiement.statut !== 'a_confirmer' || paiementSimule()) {
    return { paiement, changement: false };
  }
  let etat;
  try {
    etat = await etatIntention(paiement.intention_id);
  } catch (err) {
    console.error('Stripe injoignable pour', paiement.intention_id, ':', err?.message);
    return { paiement, changement: false, injoignable: true };
  }
  if (!etat) return { paiement, changement: false };

  const suite = suiteDeLetatStripe(etat.statut);
  // `refuse` : la carte a été refusée et Stripe en attend une autre.
  if (!suite) return { paiement, changement: false, refuse: etat.statut === 'requires_payment_method' };

  const r = suite === 'autorise' ? await marquerAutorise(paiement.intention_id)
          : suite === 'capture'  ? await marquerPaye(paiement.intention_id)
          :                        await marquerEchoue(paiement.intention_id, 'annulé chez Stripe');
  return { paiement: r.paiement ?? paiement, changement: !r.ignore, devenu: suite };
}

/** Une carte vient d'être refusée. Ce n'est PAS la fin du paiement : chez
 *  Stripe l'intention reste ouverte, et le client peut essayer une autre
 *  carte sur la même page. On garde donc le paiement vivant et on note
 *  seulement le motif — le classer échoué ferait ignorer la tentative
 *  suivante, débitée chez Stripe mais jamais partie en cuisine. */
export async function noterRefus(intentionId, motif = '') {
  const p = await une(
    `UPDATE paiements SET echec_motif = $2
      WHERE intention_id = $1 AND statut = 'a_confirmer' RETURNING *`,
    [intentionId, String(motif).slice(0, 300)]
  );
  return p ? { paiement: p } : { ignore: true };
}

/** L'intention est close chez Stripe : ce paiement n'aboutira plus. La
 *  commande reste 'a_payer' : elle n'ira pas en cuisine, et le client peut
 *  retenter depuis son espace sans que rien ne soit perdu. */
export async function marquerEchoue(intentionId, motif = '') {
  const p = await une(
    `UPDATE paiements SET statut = 'echoue', echec_motif = $2
      WHERE intention_id = $1 AND statut IN ('a_confirmer','autorise') RETURNING *`,
    [intentionId, String(motif).slice(0, 300)]
  );
  return p ? { paiement: p } : { ignore: true };
}

/** Sort une commande restée en 'a_payer' quand le paiement n'aboutira
 *  jamais : carte refusée, client parti de l'écran de paiement, Stripe mal
 *  configuré au moment de la commande.
 *
 *  Sans cette porte, une telle commande était bloquée à vie : la cuisine
 *  ignore 'a_payer', le salon n'avait aucune action dessus, et le client ne
 *  peut plus la régler dès que le paiement en ligne s'éteint. Retirer le
 *  menu déroulant sur ces lignes évitait bien d'envoyer en cuisine une
 *  commande impayée — mais ne laissait aucune issue.
 *
 *  Deux issues, et rien entre les deux :
 *
 *  `abandonner` — personne ne viendra : la commande est annulée.
 *
 *  `au_comptoir` — le client se présente malgré l'échec : la commande
 *  rejoint le circuit ordinaire en 'en_attente'. Elle part en cuisine et
 *  se règle au comptoir, comme une commande passée par téléphone. Aucune
 *  carte n'a été débitée, et c'est précisément ce que le salon doit avoir
 *  en tête en cliquant.
 *
 *  Dans les deux cas l'intention de paiement en attente est close : la
 *  laisser vivante empêcherait toute nouvelle tentative sur cette commande
 *  (l'index unique n'accepte qu'un paiement vivant à la fois). */
export async function denouerCommandeAPayer(commandeId, action) {
  if (action !== 'abandonner' && action !== 'au_comptoir') {
    return { erreur: 'Action inconnue.' };
  }
  const c = await une(`SELECT * FROM commandes WHERE id = $1`, [commandeId]);
  if (!c) return { erreur: 'Commande introuvable.' };
  if (c.statut !== 'a_payer') {
    return { erreur: "Cette commande n'attend plus de paiement." };
  }

  const vivant = await paiementVivantCommande(commandeId);
  if (vivant) {
    // On demande d'abord à Stripe : notre « en attente de confirmation »
    // peut très bien recouvrir une empreinte déjà posée, si le webhook
    // n'est pas arrivé.
    const { paiement: relu } = await reconcilierPaiement(vivant);
    // Une empreinte DÉJÀ autorisée ne se dénoue pas ici : il y a de
    // l'argent bloqué sur la carte du client, et le rendre ou le prendre
    // est l'arbitrage « Débiter / Libérer », pas ce bouton-ci.
    if (relu.statut === 'capture') {
      return { erreur: 'Le client vient de payer en ligne : la commande est partie en cuisine.' };
    }
    if (relu.statut !== 'a_confirmer') {
      return { erreur: 'Une empreinte est déjà prise : utilisez Débiter ou Libérer.' };
    }
    const r = await clorePaiement(relu, action === 'abandonner' ? 'commande abandonnée' : 'repris au comptoir');
    if (r.erreur) return r;
  }

  const statut = action === 'abandonner' ? 'annulee' : 'en_attente';
  await executer(`UPDATE commandes SET statut = $1 WHERE id = $2`, [statut, commandeId]);
  return { commande: { ...c, statut }, statut };
}

/** Débite (tout ou partie de) l'empreinte, puis encaisse.
 *
 *  L'ordre compte et n'est pas réversible : Stripe est appelé d'abord, la
 *  base ensuite. Si l'encaissement échouait après un débit réussi, on
 *  laisse le paiement en 'capture' sans marquer la commande encaissée —
 *  la caisse voit alors « payé, à encaisser » et peut réessayer. Marquer
 *  l'inverse (encaissée sans avoir pris l'argent) serait bien pire. */
export async function capturerEtEncaisser(paiementId, { remiseCents = 0 } = {}) {
  const p = await une(`SELECT * FROM paiements WHERE id = $1`, [paiementId]);
  if (!p) return { erreur: 'Paiement introuvable.' };
  if (p.statut === 'capture') return { erreur: 'Ce paiement est déjà débité.' };
  if (p.statut !== 'autorise') return { erreur: 'Ce paiement n\'est pas autorisé.' };

  const aDebiter = Math.max(0, p.montant_cents - Math.max(0, remiseCents));
  if (aDebiter === 0) {
    // La cagnotte couvre tout : on rend l'empreinte plutôt que de débiter
    // zéro, ce que Stripe refuserait de toute façon.
    await liberer(p.intention_id);
    await executer(
      `UPDATE paiements SET statut = 'libere', libere_le = now() WHERE id = $1`, [p.id]);
  } else {
    const r = await capturer(p.intention_id, aDebiter);
    await executer(
      `UPDATE paiements SET statut = 'capture', capture_cents = $2, capture_le = now()
        WHERE id = $1`,
      [p.id, r.capture_cents ?? aDebiter]
    );
  }

  const enc = p.commande_id
    ? await encaisserCommande(p.commande_id, { remiseCents })
    : await encaisserTablee(p.tablee_id, { remiseCents });

  return { paiement: await une(`SELECT * FROM paiements WHERE id = $1`, [p.id]), encaissement: enc };
}

/** Rend l'empreinte sans rien débiter, et annule la commande : c'est le
 *  geste commercial sur une commande que personne n'est venu chercher. */
export async function libererPaiement(paiementId, { annulerCommande = true } = {}) {
  const p = await une(`SELECT * FROM paiements WHERE id = $1`, [paiementId]);
  if (!p) return { erreur: 'Paiement introuvable.' };
  if (p.statut === 'capture') return { erreur: 'Ce paiement est déjà débité : il faut le rembourser.' };
  if (p.statut === 'rembourse') return { erreur: 'Ce paiement est déjà remboursé.' };
  if (p.statut === 'libere') return { erreur: 'Cette empreinte est déjà libérée.' };

  await liberer(p.intention_id);
  await executer(
    `UPDATE paiements SET statut = 'libere', libere_le = now() WHERE id = $1`, [p.id]);

  if (annulerCommande && p.commande_id) {
    await executer(
      `UPDATE commandes SET statut = 'annulee' WHERE id = $1 AND statut NOT IN ('encaissee','annulee')`,
      [p.commande_id]
    );
  }
  return { paiement: await une(`SELECT * FROM paiements WHERE id = $1`, [p.id]) };
}

/** Les frais retenus quand le client annule : 3 %, au moins 0,50 €. Ils
 *  couvrent la commission bancaire, qui n'est pas rendue au restaurant.
 *  Jamais plus que ce qui a été payé. */
export function fraisAnnulation(montantCents) {
  return Math.min(montantCents, Math.max(50, Math.round(montantCents * 0.03)));
}

/** Rembourse une commande payée en ligne et l'annule. Appelé par
 *  le salon, ou par l'annulation du client quand elle est permise.
 *
 *  Stripe d'abord, la base ensuite, comme pour le débit : ne jamais écrire
 *  « remboursé » avant que l'argent ne soit réellement rendu. Une commande
 *  déjà remise a crédité la cagnotte, elle ne se rembourse pas ici. */
export async function rembourserCommande(paiementId, { fraisCents = 0 } = {}) {
  const p = await une(`SELECT * FROM paiements WHERE id = $1`, [paiementId]);
  if (!p || !p.commande_id) return { erreur: 'Paiement introuvable.' };
  if (p.statut === 'rembourse') return { erreur: 'Ce paiement est déjà remboursé.' };
  if (p.statut !== 'capture') return { erreur: 'Rien n\'a été débité sur ce paiement.' };
  const c = await une(`SELECT statut FROM commandes WHERE id = $1`, [p.commande_id]);
  if (c.statut === 'encaissee') {
    return { erreur: 'Cette commande a déjà été remise au client : remboursez-la depuis Stripe.' };
  }

  const r = await rendreArgent(p, fraisCents);
  if (r.erreur) return r;
  await executer(`UPDATE commandes SET statut = 'annulee' WHERE id = $1`, [p.commande_id]);
  return r;
}

/** Rend un paiement débité, moins les frais éventuels, et l'enregistre. */
async function rendreArgent(p, fraisCents) {
  const rendu = Math.max(0, p.capture_cents - Math.max(0, fraisCents));
  try {
    if (rendu > 0) await rembourser(p.intention_id, rendu);
  } catch (err) {
    console.error('Remboursement refusé par Stripe :', p.intention_id, err?.message);
    return { erreur: 'Stripe a refusé le remboursement. Rien n\'a changé ; réessayez ou passez par votre tableau de bord Stripe.' };
  }
  const paiement = await une(
    `UPDATE paiements SET statut = 'rembourse', rembourse_le = now(), rembourse_cents = $2
      WHERE id = $1 AND statut = 'capture' RETURNING *`, [p.id, rendu]);
  return paiement ? { paiement } : { erreur: 'Ce paiement est déjà remboursé.' };
}

/** Le salon accepte la demande d'annulation d'une soirée : l'argent est
 *  rendu (moins les frais si le salon les retient), puis la place revient à
 *  la vente. Une place « à régler sur place » n'a rien à rendre. */
export async function accepterAnnulationEvenement(reservationId, { avecFrais = false } = {}) {
  const r = await une(
    `SELECT * FROM evenement_reservations
      WHERE id = $1 AND statut = 'confirmee'
        AND annulation_demandee_le IS NOT NULL AND annulation_refusee_le IS NULL`, [reservationId]);
  if (!r) return { erreur: 'Aucune demande en attente sur cette réservation.' };

  const p = await une(
    `SELECT * FROM paiements WHERE evenement_reservation_id = $1 AND statut = 'capture'`, [r.id]);
  let renduCents = 0;
  if (p) {
    const rendu = await rendreArgent(p, avecFrais ? fraisAnnulation(p.capture_cents) : 0);
    if (rendu.erreur) return rendu;
    renduCents = rendu.paiement.rembourse_cents;
  }
  await executer(`UPDATE evenement_reservations SET statut = 'annulee' WHERE id = $1`, [r.id]);
  return { reservation: { ...r, statut: 'annulee' }, renduCents };
}

/** Ferme un paiement qui n'aboutira pas — en base ET chez Stripe.
 *
 *  C'est le « et chez Stripe » qui manquait. On marquait le paiement
 *  échoué chez nous en se disant que rien n'avait encore été bloqué,
 *  puisque notre base le donnait « en attente de confirmation ». Mais
 *  notre base n'apprend l'autorisation que par le webhook : quand celui-ci
 *  ne fonctionne pas, l'intention est en réalité autorisée chez Stripe.
 *  Résultat observé en production : commande annulée, et l'argent du
 *  client toujours bloqué, sans plus personne pour le rendre.
 *
 *  D'où l'ordre ici : on demande d'abord à Stripe où en est le paiement,
 *  et on agit sur ce qu'il répond, jamais sur ce qu'on croyait savoir.
 *
 *  Rend `{ erreur }` si le paiement est déjà débité — rendre l'argent est
 *  un remboursement, pas une annulation. */
async function clorePaiement(paiement, motif) {
  const { paiement: p } = await reconcilierPaiement(paiement);

  if (p.statut === 'capture') {
    return { erreur: 'Cette commande vient d\'être payée. Rechargez la page.' };
  }
  if (p.statut === 'autorise') {
    const r = await libererPaiement(p.id, { annulerCommande: false });
    return r.erreur ? r : { paiement: r.paiement, empreinteRendue: true };
  }
  if (p.statut !== 'a_confirmer') return { paiement: p, empreinteRendue: false };

  // Toujours en attente de confirmation, des deux côtés : on close
  // l'intention pour de bon. Sans ça, l'index unique interdirait tout
  // futur paiement sur cette commande, et une intention laissée ouverte
  // peut encore être confirmée par un onglet resté ouvert.
  try {
    await liberer(p.intention_id);
  } catch (err) {
    // Stripe injoignable : on ne bloque pas l'annulation pour autant, mais
    // on le dit — l'intention reste à fermer.
    console.error('Intention non close chez Stripe :', p.intention_id, err?.message);
  }
  await executer(
    `UPDATE paiements SET statut = 'echoue', echec_motif = $2 WHERE id = $1`,
    [p.id, String(motif).slice(0, 300)]);
  return { paiement: await une(`SELECT * FROM paiements WHERE id = $1`, [p.id]), empreinteRendue: false };
}

/** Le client peut annuler jusqu'à ce nombre d'heures avant son retrait.
 *  Au-delà, la cuisine est engagée et la commande est due. */
export const HEURES_ANNULATION = 2;

/** Jusqu'à quand le client peut annuler, dit en clair (« aujourd'hui à
 *  18h00 »). `null` si c'est trop tard. */
export function limiteAnnulationLisible({ date, heure }, instant = new Date()) {
  if (creneauPasse(date, heure, instant, HEURES_ANNULATION * 60)) return null;
  const [h, m] = heure.split(':');
  const avant = Number(h) - HEURES_ANNULATION;
  const jour = avant < 0 ? jourVoisin(date, -1) : date;
  const libelle = jour === aujourdHui(instant) ? "aujourd'hui" : `le ${libelleJourCourt(jour)}`;
  return `${libelle} à ${String((avant + 24) % 24).padStart(2, '0')}h${m}`;
}

/** Une commande jamais payée ('a_payer') n'a rien engagé : le client peut
 *  toujours y renoncer. */
export function annulableParClient(commande, instant = new Date()) {
  if (['annulee', 'retiree', 'encaissee'].includes(commande.statut)) return false;
  return commande.statut === 'a_payer' || limiteAnnulationLisible(commande, instant) !== null;
}

const REFUS_TROP_TARD =
  'Le délai d\'annulation est passé : votre commande est engagée en cuisine.';

/** Le client annule sa commande depuis son espace. L'argent suit : une
 *  commande payée est remboursée moins les frais d'annulation, une ancienne empreinte est rendue. */
export async function annulerCommandeDuClient(commandeId, clientId) {
  const c = await une(
    `SELECT * FROM commandes WHERE id = $1 AND client_id = $2`, [commandeId, clientId]);
  if (!c) return { erreur: 'Commande introuvable.' };
  if (c.statut === 'annulee') return { erreur: 'Cette commande est déjà annulée.' };
  if (c.statut === 'encaissee') return { erreur: 'Cette commande est déjà réglée.' };
  if (c.statut === 'retiree') return { erreur: 'Cette commande a déjà été retirée.' };
  if (!annulableParClient(c)) return { erreur: REFUS_TROP_TARD };

  let empreinteRendue = false, remboursee = false, renduCents = 0, fraisCents = 0;
  const vivant = await paiementVivantCommande(commandeId);
  if (vivant) {
    const { paiement: p } = await reconcilierPaiement(vivant);
    if (p.statut === 'capture') {
      // Le paiement vient peut-être d'aboutir à l'instant : la commande
      // n'est alors plus 'a_payer', et le délai s'applique.
      if (limiteAnnulationLisible(c) === null) return { erreur: REFUS_TROP_TARD };
      fraisCents = fraisAnnulation(p.capture_cents);
      const r = await rembourserCommande(p.id, { fraisCents });
      if (r.erreur) {
        return { erreur: "Le remboursement n'a pas pu se faire, votre commande n'est pas annulée. Appelez le restaurant." };
      }
      remboursee = true;
      renduCents = r.paiement.rembourse_cents;
    } else {
      const r = await clorePaiement(p, 'commande annulée par le client');
      if (r.erreur) return r;
      empreinteRendue = r.empreinteRendue;
    }
  }

  await executer(`UPDATE commandes SET statut = 'annulee' WHERE id = $1`, [commandeId]);
  return {
    commande: await une(`SELECT * FROM commandes WHERE id = $1`, [commandeId]),
    empreinteRendue, remboursee, renduCents, fraisCents,
  };
}

/** Un débit immédiat a réussi.
 *
 *  Trois cibles, trois suites. Une addition de table s'encaisse et se ferme.
 *  Une place de soirée devient acquise. Une commande à emporter, elle, part
 *  en CUISINE : payée ne veut pas dire servie. La marquer 'encaissee' ici la
 *  ferait disparaître du passe avant même d'avoir été préparée. Elle ne le
 *  devient qu'à la remise au client, qui crédite aussi la fidélité.
 *
 *  'echoue' est accepté en entrée : si Stripe dit que l'argent est pris,
 *  c'est lui qui a raison, quoi que notre base ait cru. */
export async function marquerPaye(intentionId) {
  const p = await transaction(async (t) => {
    const paye = await t.une(
      `UPDATE paiements SET statut = 'capture', capture_cents = montant_cents, capture_le = now(), echec_motif = ''
        WHERE intention_id = $1 AND statut IN ('a_confirmer','autorise','echoue') RETURNING *`,
      [intentionId]
    );
    if (paye?.commande_id) {
      await t.executer(
        `UPDATE commandes SET statut = 'en_attente' WHERE id = $1 AND statut = 'a_payer'`,
        [paye.commande_id]);
    }
    return paye;
  });
  if (!p) return { ignore: true };

  if (p.evenement_reservation_id) {
    const { confirmerReservation } = await import('./evenements.js');
    return { paiement: p, reservation: await confirmerReservation(p.evenement_reservation_id) };
  }
  if (p.tablee_id) {
    return { paiement: p, encaissement: await encaisserTablee(p.tablee_id, { remiseCents: 0 }) };
  }
  return { paiement: p };
}

/** Vrai si cet événement Stripe a déjà été traité. Stripe réémet un
 *  webhook jusqu'à recevoir un 2xx, et peut le livrer deux fois même
 *  ensuite : sans ce garde-fou, un même paiement créditerait deux fois la
 *  cagnotte du client. */
export async function evenementDejaVu(id, type) {
  const pose = await une(
    `INSERT INTO paiement_evenements (id, type) VALUES ($1, $2)
     ON CONFLICT (id) DO NOTHING RETURNING id`,
    [id, type]
  );
  return !pose;
}

/** Oublie un événement dont le traitement a échoué, pour que la reprise de
 *  Stripe soit réellement traitée au lieu d'être prise pour un doublon. */
export async function oublierEvenement(id) {
  await executer(`DELETE FROM paiement_evenements WHERE id = $1`, [id]);
}

/** Les empreintes autorisées qui approchent de leur expiration. Une
 *  autorisation Stripe tombe d'elle-même au bout d'environ sept jours :
 *  passé ce délai, l'argent n'est plus réservé et la commande impayée. */
export async function empreintesQuiExpirent(joursRestants = 2) {
  return query(
    `SELECT p.*, c.reference, c.date, c.heure, cl.prenom, cl.nom, cl.telephone_saisi
       FROM paiements p
       JOIN commandes c ON c.id = p.commande_id
       JOIN clients cl ON cl.id = p.client_id
      WHERE p.statut = 'autorise' AND p.mode = 'empreinte'
        AND p.autorise_le < now() - make_interval(days => 7 - $1)
      ORDER BY p.autorise_le`,
    [joursRestants]
  );
}
