import { Router } from 'express';
import express from 'express';
import { une, query } from '../db.js';
import { verifierCsrf, exigerClient } from '../middleware.js';
import { euros } from '../lib/money.js';
import { libelleJour } from '../lib/jours.js';
import { notifier, quand } from '../lib/notifications.js';
import { envoyerEmail, emailConfirmationPaiement, emailNotificationInterne, contactInterne } from '../lib/email.js';
import {
  paiementDisponible, paiementSimule, clePublique, evenementDepuisWebhook,
} from '../lib/paiement.js';
import {
  ouvrirPaiementCommande, ouvrirPaiementTablee, paiementVivantCommande,
  marquerAutorise, marquerEchoue, marquerPaye, noterRefus, evenementDejaVu, oublierEvenement,
  choisirEnregistrementCarte, reconcilierPaiement, limiteAnnulationLisible, fraisAnnulation,
} from '../lib/reglement.js';

/** Le paiement en ligne, côté écrans.
 *
 *  Deux entrées distinctes, pour deux gestes différents :
 *   — le tunnel à emporter, où la carte est débitée avant que la
 *     commande ne parte en cuisine ;
 *   — l'espace client, où l'on règle une commande déjà passée ou
 *     l'addition de la table où l'on est installé.
 *
 *  Aucun montant ne transite par le navigateur : chaque route recalcule ce
 *  qui est dû depuis les lignes en base. */
export const paiementRouter = Router();

/** ── Le webhook, monté à part ────────────────────────────────
 *
 *  Il vit dans son propre routeur parce qu'il doit recevoir le corps BRUT
 *  de la requête : la signature de Stripe porte sur ces octets exacts, et
 *  un corps analysé puis re-sérialisé par `express.json()` ne redonne pas
 *  la même chaîne. Ce routeur est donc monté AVANT les analyseurs de corps
 *  dans server/index.js — l'ordre n'est pas cosmétique, l'inverse casse la
 *  vérification de signature.
 *
 *  C'est le webhook qui fait foi, jamais le retour de navigateur : un
 *  client qui ferme son onglet juste après avoir payé doit quand même voir
 *  sa commande partir en cuisine. */
export const paiementWebhookRouter = Router();

paiementWebhookRouter.post(
  '/paiement/webhook',
  express.raw({ type: 'application/json', limit: '1mb' }),
  async (req, res) => {
    let evenement;
    try {
      evenement = await evenementDepuisWebhook(req.body, req.get('stripe-signature'));
    } catch (err) {
      // 400 : Stripe ne réessaiera pas une signature invalide, et c'est
      // bien ce qu'on veut — une requête non signée n'est pas un incident
      // réseau, c'est quelqu'un qui frappe à la porte.
      console.error('Webhook Stripe refusé :', err.message);
      return res.status(400).send('signature invalide');
    }

    try {
      if (await evenementDejaVu(evenement.id, evenement.type)) return res.json({ recu: true });

      const intention = evenement.data.object;
      switch (evenement.type) {
        // Ancienne empreinte, ouverte avant le passage au débit immédiat.
        case 'payment_intent.amount_capturable_updated':
          await surAutorisation(intention.id);
          break;
        // Débit abouti.
        case 'payment_intent.succeeded':
          await surPaiement(intention.id);
          break;
        case 'payment_intent.payment_failed':
          await noterRefus(intention.id, intention.last_payment_error?.message || 'refusé');
          break;
        case 'payment_intent.canceled':
          await marquerEchoue(intention.id, 'annulé');
          break;
      }
      res.json({ recu: true });
    } catch (err) {
      // 500 : Stripe réessaiera. L'événement est oublié pour que cette
      // reprise soit traitée, et non prise pour un doublon.
      await oublierEvenement(evenement.id).catch(() => {});
      console.error('Webhook Stripe — traitement en échec :', err);
      res.status(500).send('traitement en échec');
    }
  }
);

/** Prévenir le salon : extrait des gestionnaires de webhook pour que la
 *  réconciliation au retour du navigateur prévienne exactement de la même
 *  façon. Un paiement découvert par l'un ou par l'autre doit apparaître
 *  au salon à l'identique — sinon le restaurant ne voit la commande que
 *  dans un cas sur deux. */
async function prevenirDuneCommandePayee(paiement) {
  if (!paiement?.commande_id) return;
  const c = await une(
    `SELECT c.reference, c.date, c.heure, c.total_cents, cl.prenom, cl.nom, cl.email, cl.telephone_saisi
       FROM commandes c JOIN clients cl ON cl.id = c.client_id WHERE c.id = $1`,
    [paiement.commande_id]
  );
  if (!c) return;
  const debite = paiement.statut === 'capture';
  const titreNotif = `Commande payée — ${euros(c.total_cents)}`;
  const detailNotif = `${c.prenom} ${c.nom} · ${debite ? 'payée en ligne' : 'empreinte prise'} · retrait ${c.date} ${c.heure} · ${c.telephone_saisi}`;
  const lienNotif = `/salon/commandes?date=${c.date}`;
  await notifier({ type: 'commande', titre: titreNotif, detail: detailNotif, lien: lienNotif });
  await Promise.allSettled([
    envoyerEmail({ a: contactInterne(), ...emailNotificationInterne({ titre: titreNotif, detail: detailNotif, lien: lienNotif }) }),
    envoyerEmail({
      a: c.email,
      ...emailConfirmationPaiement({
        client: c, reference: c.reference, montantCents: c.total_cents,
        libelle: debite
          ? 'Votre commande à emporter est payée et part en cuisine. Vous n\'aurez rien à régler au retrait.'
          : 'Votre carte a été validée : vous serez débité au retrait de votre commande.',
      }),
    }),
  ]);
}

/** Prévenir du règlement effectif (capture) d'un paiement — une commande
 *  à emporter, une addition de table, ou une place d'événement.
 *  Les trois cibles sont mutuellement exclusives (contrainte en base) :
 *  chaque paiement ne correspond jamais qu'à l'une d'elles. */
async function prevenirDunReglement(paiement) {
  if (!paiement) return;
  if (paiement.commande_id) return prevenirDuneCommandePayee(paiement);
  const client = await une(`SELECT prenom, nom, email FROM clients WHERE id = $1`, [paiement.client_id]);

  if (paiement.evenement_reservation_id) {
    const r = await une(
      `SELECT r.reference, r.places, e.titre, e.date, e.heure
         FROM evenement_reservations r JOIN evenements e ON e.id = r.evenement_id
        WHERE r.id = $1`,
      [paiement.evenement_reservation_id]
    );
    const titreNotif = `Réservation d'événement réglée — ${euros(paiement.montant_cents)}`;
    const detailNotif = r
      ? `${client?.prenom} ${client?.nom} · « ${r.titre} » · ${r.places} place${r.places > 1 ? 's' : ''} · ${quand(r.date, r.heure)}`
      : `Paiement de ${euros(paiement.montant_cents)}`;
    const lienNotif = '/salon/evenements';
    await notifier({ type: 'commande', titre: titreNotif, detail: detailNotif, lien: lienNotif });
    await Promise.allSettled([
      envoyerEmail({ a: contactInterne(), ...emailNotificationInterne({ titre: titreNotif, detail: detailNotif, lien: lienNotif }) }),
      client?.email
        ? envoyerEmail({
            a: client.email,
            ...emailConfirmationPaiement({
              client, reference: r?.reference, montantCents: paiement.montant_cents,
              libelle: r ? `Votre réservation pour « ${r.titre} » est réglée.` : 'Votre réservation est réglée.',
            }),
          })
        : Promise.resolve(),
    ]);
    return;
  }

  // Addition de table : la seule cible restante, la contrainte en base
  // n'en laisse pas d'autre.
  await notifier({
    type: 'commande',
    titre: `Règlement en ligne — ${euros(paiement.montant_cents)}`,
    detail: 'Addition de table réglée',
    lien: '/salon/tables-clients',
  });
  if (client?.email) {
    await envoyerEmail({
      a: client.email,
      ...emailConfirmationPaiement({
        client, reference: null, montantCents: paiement.montant_cents,
        libelle: 'Votre addition est réglée.',
      }),
    });
  }
}

async function surAutorisation(intentionId) {
  const r = await marquerAutorise(intentionId);
  if (r.ignore) return;
  await prevenirDuneCommandePayee(r.paiement);
}

async function surPaiement(intentionId) {
  const r = await marquerPaye(intentionId);
  if (r.ignore) return;
  await prevenirDunReglement(r.paiement);
}

/** ── La page de paiement ─────────────────────────────────────
 *
 *  Accessible par la référence de commande, sans exiger de connexion : un
 *  client qui commande sans créer d'espace doit pouvoir payer. La
 *  référence est un aléa non devinable, et ne donne accès qu'à un montant
 *  et à un formulaire — jamais aux coordonnées du client. */
paiementRouter.get('/paiement/:reference', async (req, res, next) => {
  try {
    const commande = await une(
      `SELECT * FROM commandes WHERE reference = $1`, [req.params.reference]);
    if (!commande) return res.redirect('/commander');

    if (!paiementDisponible()) {
      return res.redirect(`/commander/confirmation?ref=${encodeURIComponent(commande.reference)}`);
    }
    if (commande.statut === 'encaissee') {
      return res.render('paiement-fait', pageFaite(req, res, commande, 'Cette commande est déjà réglée.'));
    }

    const r = await ouvrirPaiementCommande(commande.id);
    if (r.erreur) {
      return res.render('paiement-fait', pageFaite(req, res, commande, r.erreur));
    }
    if (r.dejaRegle) {
      if (r.devenu) await prevenirDuneCommandePayee(r.paiement);
      return res.render('paiement-fait', pageFaite(req, res, commande,
        r.paiement.statut === 'capture'
          ? 'Cette commande est déjà payée. Vous n\'aurez rien à régler au retrait.'
          : 'Le montant est déjà réservé sur votre carte pour cette commande.'));
    }

    const lignes = await query(
      `SELECT * FROM commande_lignes WHERE commande_id = $1`, [commande.id]);

    res.render('paiement', {
      titre: 'Régler la commande', actif: 'commander',
      commande, lignes, euros, annulableJusqua: limiteAnnulationLisible(commande),
      fraisCents: fraisAnnulation(r.paiement.montant_cents),
      montantCents: r.paiement.montant_cents,
      secretClient: r.secretClient,
      clePublique: clePublique(),
      simule: paiementSimule(),
      paiementId: r.paiement.id,
      retour: `/paiement/${encodeURIComponent(commande.reference)}/retour`,
      session: req.session, csrfToken: res.locals.csrfToken,
    });
  } catch (err) { next(err); }
});

function pageFaite(req, res, commande, message) {
  return {
    titre: 'Paiement', actif: 'commander', commande, message, euros, libelleJour,
    session: req.session, csrfToken: res.locals.csrfToken,
  };
}

/** Là où Stripe renvoie le navigateur après confirmation.
 *
 *  Cet écran ne décidait rien : il lisait notre base, qui n'apprend
 *  l'autorisation que par le webhook. Quand le webhook ne fonctionne pas —
 *  endpoint absent du tableau de bord Stripe, déclaré en mode test alors
 *  que le compte est en mode réel, secret qui ne correspond pas —, il
 *  affichait « paiement en cours de confirmation, cette page se met à jour
 *  toute seule » et la page ne se mettait jamais à jour : l'argent bloqué
 *  chez Stripe, la commande « à régler » à vie. Constaté en production.
 *
 *  On interroge donc Stripe ici, avant d'afficher. Le client est encore
 *  là — c'est le moment le plus sûr pour remettre les deux côtés d'accord,
 *  et ça rattrape la quasi-totalité des cas. Le webhook garde son rôle
 *  pour celui qui ferme son onglet en plein paiement. */
paiementRouter.get('/paiement/:reference/retour', async (req, res, next) => {
  try {
    const commande = await une(
      `SELECT * FROM commandes WHERE reference = $1`, [req.params.reference]);
    if (!commande) return res.redirect('/commander');

    const enBase = await paiementVivantCommande(commande.id);
    const { paiement, devenu, refuse: refuseStripe } = await reconcilierPaiement(enBase);
    // La réconciliation a pu faire ce que le webhook aurait fait : le
    // salon doit l'apprendre de la même façon.
    if (devenu === 'autorise') await prevenirDuneCommandePayee(paiement);
    else if (devenu === 'capture') await prevenirDunReglement(paiement);

    // En simulation Stripe ne répond rien : le motif noté en tient lieu.
    const refuse = paiement?.statut === 'a_confirmer'
      && (refuseStripe ?? (paiementSimule() && paiement.echec_motif !== ''));
    if (refuse) {
      return res.render('paiement-fait', {
        ...pageFaite(req, res, commande, "Le paiement a été refusé. Rien n'a été débité ; vous pouvez réessayer avec une autre carte."),
        aReessayer: true,
      });
    }

    const message = !paiement || paiement.statut === 'echoue'
      ? "Le paiement n'a pas abouti. Vous pouvez réessayer depuis votre espace."
      : paiement.statut === 'a_confirmer'
        ? 'Paiement en cours de confirmation par votre banque. Cette page se met à jour toute seule.'
        : paiement.statut === 'capture'
          ? 'Paiement accepté. Votre commande part en cuisine ; vous n\'aurez rien à régler au retrait.'
          : 'Le montant est réservé sur votre carte. La commande part en cuisine.';

    res.render('paiement-fait', {
      ...pageFaite(req, res, commande, message),
      enAttente: paiement?.statut === 'a_confirmer',
    });
  } catch (err) { next(err); }
});

/** ── Depuis l'espace client ──────────────────────────────────── */

/** Régler une commande à emporter déjà passée. */
paiementRouter.post('/compte/commandes/:id/payer', exigerClient, verifierCsrf, async (req, res, next) => {
  try {
    const commande = await une(
      `SELECT * FROM commandes WHERE id = $1 AND client_id = $2 AND type = 'emporter'`,
      [req.params.id, req.clientId]
    );
    if (!commande) return res.redirect('/compte');
    res.redirect(`/paiement/${encodeURIComponent(commande.reference)}`);
  } catch (err) { next(err); }
});

/** Régler l'addition de la table où l'on est installé, depuis son
 *  téléphone, sans attendre que quelqu'un passe avec le terminal. */
paiementRouter.post('/compte/table/payer', exigerClient, verifierCsrf, async (req, res, next) => {
  try {
    const { tableeOuverteDuClient } = await import('../lib/tablees.js');
    const tablee = await tableeOuverteDuClient(req.clientId);
    if (!tablee) return res.redirect('/compte');

    const r = await ouvrirPaiementTablee(tablee.id);
    if (r.erreur) return res.redirect('/compte?err=' + encodeURIComponent(r.erreur));
    if (r.dejaRegle) return res.redirect('/compte?msg=' + encodeURIComponent('Addition déjà réglée.'));

    res.render('paiement', {
      titre: 'Régler l\'addition', actif: 'compte',
      commande: null, lignes: [], euros,
      montantCents: r.paiement.montant_cents,
      secretClient: r.secretClient,
      clePublique: clePublique(),
      simule: paiementSimule(),
      paiementId: r.paiement.id,
      retour: '/compte',
      session: req.session, csrfToken: res.locals.csrfToken,
    });
  } catch (err) { next(err); }
});

/** Le client coche — ou décoche — « garder ma carte pour la prochaine
 *  fois », juste avant de confirmer.
 *
 *  Rien n'est déduit d'un paiement précédent : la case repart décochée à
 *  chaque fois, et c'est ce que le navigateur envoie ici qui décide, pour
 *  ce paiement-là seulement. La décision est appliquée côté serveur sur
 *  l'intention Stripe : le navigateur dit ce qui est coché, il ne fait pas
 *  la conservation lui-même.
 *
 *  Répond en JSON parce que la page ne se recharge pas : le formulaire de
 *  carte de Stripe est déjà rempli à cet instant, le perdre obligerait à
 *  tout ressaisir. */
paiementRouter.post('/paiement/carte-enregistree', verifierCsrf, async (req, res, next) => {
  try {
    const paiementId = parseInt(req.body.paiementId, 10);
    if (!Number.isInteger(paiementId)) return res.status(400).json({ erreur: 'Paiement inconnu.' });

    // Un client connecté ne peut agir que sur ses propres paiements. Dans
    // le tunnel à emporter, la commande vient d'être passée sous cette
    // session : c'est la même personne, et le paiement porte déjà son
    // identifiant.
    const r = await choisirEnregistrementCarte(paiementId, req.body.enregistrer === '1', {
      clientId: req.session.role === 'client' ? req.session.sujetId : null,
    });
    if (r.erreur) return res.status(400).json({ erreur: r.erreur });
    res.json({ enregistrer: r.enregistrer });
  } catch (err) { next(err); }
});

/** ── Simulation, en développement seulement ──────────────────
 *
 *  Sans compte Stripe, ces routes rejouent ce que le webhook ferait, pour
 *  qu'on puisse parcourir et tester tout le circuit. `paiementSimule()`
 *  exige PAIEMENT_SIMULE=1 *et* l'absence de clé Stripe : sur une
 *  installation réellement branchée, ces routes n'existent pas. */
paiementRouter.post('/paiement/simuler/:action', verifierCsrf, async (req, res, next) => {
  try {
    if (!paiementSimule()) return res.status(404).send('Introuvable');
    const p = await une(`SELECT * FROM paiements WHERE id = $1`, [req.body.paiementId]);
    if (!p) return res.status(404).send('Paiement introuvable');

    // Le choix du client sur l'enregistrement de sa carte se rejoue lui
    // aussi : sinon la case cochée en simulation ne prouverait rien.
    if (req.params.action !== 'echouer') {
      await choisirEnregistrementCarte(p.id, req.body.enregistrer === '1');
    }

    if (req.params.action === 'autoriser') await surAutorisation(p.intention_id);
    else if (req.params.action === 'payer') await surPaiement(p.intention_id);
    else if (req.params.action === 'echouer') await noterRefus(p.intention_id, 'simulation');

    res.redirect(req.body.retour || '/compte');
  } catch (err) { next(err); }
});
