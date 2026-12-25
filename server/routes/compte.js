import { Router } from 'express';
import { une, executer, query } from '../db.js';
import { normaliserTelephone } from '../lib/phone.js';
import { dateValide } from '../lib/validate.js';
import { euros } from '../lib/money.js';
import { libelleJourCourt, aujourdHui as aujourdHuiParis } from '../lib/jours.js';
import { paiementDisponible } from '../lib/paiement.js';
import { annulerCommandeDuClient, annulableParClient, limiteAnnulationLisible, fraisAnnulation } from '../lib/reglement.js';
import {
  elargirSession, detruireSession,
  enregistrerTentative, tropDeTentatives, reinitialiserTentatives, MINUTES_BLOCAGE,
} from '../lib/auth.js';
import { exigerClient, verifierCsrf } from '../middleware.js';
import { notifier, quand } from '../lib/notifications.js';
import { tableeOuverteDuClient, additionDeTablee } from '../lib/tablees.js';
import { reservationsDuClient, demanderAnnulation, demandeEnAttente } from '../lib/evenements.js';
import { envoyerEmail, emailNotificationInterne, contactInterne } from '../lib/email.js';
import { mouvementsDe, transferer, tauxFidelite } from '../lib/fidelite.js';
import { versCents } from '../lib/money.js';

export const compteRouter = Router();

const LIBELLES_RESA = {
  en_attente: 'En attente', confirmee: 'Confirmée', honoree: 'Honorée',
  annulee: 'Annulée', absente: 'Non présenté',
};
const LIBELLES_CMD = {
  a_payer: 'À régler', en_attente: 'En attente', confirmee: 'Confirmée',
  vue: 'En cuisine', en_preparation: 'En préparation', prete: 'Prête',
  retiree: 'Retirée', encaissee: 'Payée', annulee: 'Annulée',
};

compteRouter.get('/compte/connexion', (req, res) => {
  if (req.session.role === 'client') return res.redirect('/compte');
  res.render('compte-connexion', { erreurGenerale: null, valeurs: {}, session: req.session, csrfToken: res.locals.csrfToken });
});

compteRouter.post('/compte/connexion', verifierCsrf, async (req, res, next) => {
  try {
    const { telephone, dateNaissance } = req.body;
    const rendreErreur = (msg) => res.render('compte-connexion', {
      erreurGenerale: msg, valeurs: req.body, session: req.session, csrfToken: res.locals.csrfToken,
    });

    if (!telephone || !dateValide(dateNaissance)) {
      return rendreErreur('Merci de renseigner un numéro de téléphone et une date de naissance valides.');
    }

    const num = normaliserTelephone(telephone);
    const cle = `client:${num}:${req.ip}`;
    if (await tropDeTentatives(cle)) {
      return rendreErreur(`Trop de tentatives. Réessayez dans ${MINUTES_BLOCAGE} minutes.`);
    }

    const client = await une(`SELECT * FROM clients WHERE telephone = $1`, [num]);
    if (client && !client.date_naissance) {
      return rendreErreur("Ce numéro a un compte ouvert au restaurant, sans date de naissance. Passez par une réservation ou une commande pour le compléter et en prendre possession.");
    }
    if (!client || client.date_naissance !== dateNaissance) {
      await enregistrerTentative(cle);
      return rendreErreur('Numéro de téléphone ou date de naissance incorrects.');
    }

    await reinitialiserTentatives(cle);
    await elargirSession(req.session.id, 'client', client.id);
    res.redirect('/compte');
  } catch (err) { next(err); }
});

compteRouter.get('/compte', exigerClient, async (req, res, next) => {
  try {
    const client = await une(`SELECT * FROM clients WHERE id = $1`, [req.clientId]);
    if (!client) { await detruireSession(req.session.id); return res.redirect('/compte/connexion'); }

    const aujourdHui = aujourdHuiParis();
    const reservationsBrutes = await query(
      `SELECT * FROM reservations WHERE client_id = $1 ORDER BY date DESC, heure DESC`, [client.id]
    );
    const reservations = reservationsBrutes.map(r => ({
      ...r,
      annulable: r.statut !== 'annulee' && r.statut !== 'honoree' && r.date >= aujourdHui,
    }));
    const commandesBrutes = await query(
      `SELECT *, EXISTS (SELECT 1 FROM paiements p WHERE p.commande_id = commandes.id
                      AND p.mode = 'immediat' AND p.statut = 'capture') AS payee_en_ligne
         FROM commandes WHERE client_id = $1 ORDER BY date DESC, heure DESC`, [client.id]
    );
    // Les deux circuits ne se mélangent pas dans l'affichage : une commande
    // à emporter s'annule et se retire, une commande servie à table fait
    // partie d'une addition en cours.
    const commandes = commandesBrutes
      .filter(c => c.type !== 'sur_place')
      .map(c => ({
        ...c,
        annulable: annulableParClient(c),
        annulableJusqua: limiteAnnulationLisible(c),
        fraisCents: c.payee_en_ligne ? fraisAnnulation(c.total_cents) : 0,
        // Une commande restée 'a_payer' n'est pas partie en cuisine : elle
        // attend sa carte, et c'est ici que le client peut reprendre là où
        // il s'était arrêté plutôt que de tout ressaisir.
        aRegler: c.statut === 'a_payer',
      }));

    // Une place jamais payée n'est pas une réservation : elle n'apparaît que
    // si le paiement en ligne est coupé, où elle se règle sur place.
    const soirees = (await reservationsDuClient(client.id))
      .filter(s => s.statut !== 'a_payer' || !paiementDisponible())
      .map(s => ({
        ...s,
        demandeEnCours: demandeEnAttente(s),
        peutDemander: s.statut === 'confirmee' && !s.annulation_demandee_le && s.date >= aujourdHui,
      }));

    // Si le client est attablé, son addition en cours passe devant tout le
    // reste : c'est ce qu'il vient consulter pendant le repas.
    const tablee = await tableeOuverteDuClient(client.id);
    const addition = tablee ? await additionDeTablee(tablee.id) : null;

    res.render('compte-tableau', {
      client, reservations, soirees, commandes, tablee, addition, euros, libelleJourCourt,
      paiementActif: paiementDisponible(),
      mouvements: await mouvementsDe(client.id), taux: await tauxFidelite(),
      erreur: req.query.err || null, valeursEnvoi: {},
      libellesStatutResa: LIBELLES_RESA, libellesStatutCmd: LIBELLES_CMD,
      message: req.query.msg || null,
      session: req.session, csrfToken: res.locals.csrfToken,
    });
  } catch (err) { next(err); }
});

compteRouter.post('/compte/reservations/:id/annuler', exigerClient, verifierCsrf, async (req, res, next) => {
  try {
    // RETURNING ne renvoie une ligne que si l'annulation a bien eu lieu :
    // on ne notifie donc pas pour un identifiant qui n'appartient pas au
    // client, ou pour une réservation déjà annulée.
    const annulee = await une(
      `UPDATE reservations SET statut = 'annulee'
        WHERE id = $1 AND client_id = $2 AND statut NOT IN ('annulee','honoree')
        RETURNING reference, date, heure, couverts`,
      [req.params.id, req.clientId]
    );
    if (annulee) {
      const client = await une(`SELECT prenom, nom FROM clients WHERE id = $1`, [req.clientId]);
      await notifier({
        type: 'annulation_reservation',
        titre: `Réservation annulée — ${annulee.couverts} couvert${annulee.couverts > 1 ? 's' : ''}`,
        detail: `${client.prenom} ${client.nom} · ${quand(annulee.date, annulee.heure)} · ${annulee.reference}`,
        lien: `/salon/reservations?date=${annulee.date}`,
      });
    }
    res.redirect('/compte?msg=' + encodeURIComponent('Réservation annulée.'));
  } catch (err) { next(err); }
});

/** Une soirée ne s'annule pas depuis l'espace client : on envoie une
 *  demande, et c'est le salon qui tranche. */
compteRouter.post('/compte/soirees/:id/demander-annulation', exigerClient, verifierCsrf, async (req, res, next) => {
  try {
    const { reservation: r, erreur } = await demanderAnnulation(req.params.id, req.clientId, req.body.motif);
    if (erreur) return res.redirect('/compte?err=' + encodeURIComponent(erreur));
    const client = await une(`SELECT prenom, nom, telephone_saisi FROM clients WHERE id = $1`, [req.clientId]);
    const titre = `Demande d'annulation — ${r.titre}`;
    const detail = `${client.prenom} ${client.nom} · ${r.places} place${r.places > 1 ? 's' : ''} · ${quand(r.date, r.heure)}`
      + `${r.annulation_motif ? ` · « ${r.annulation_motif} »` : ''} · ${client.telephone_saisi}`;
    const lien = `/salon/evenements/${r.evenement_id}`;
    await notifier({ type: 'annulation_reservation', titre, detail, lien });
    await envoyerEmail({ a: contactInterne(), ...emailNotificationInterne({ titre, detail, lien }) });
    res.redirect('/compte?msg=' + encodeURIComponent(
      'Demande envoyée. Votre réservation reste valable jusqu\'à la réponse du restaurant.'));
  } catch (err) { next(err); }
});

compteRouter.post('/compte/commandes/:id/annuler', exigerClient, verifierCsrf, async (req, res, next) => {
  try {
    const r = await annulerCommandeDuClient(req.params.id, req.clientId);
    if (r.erreur) return res.redirect('/compte?err=' + encodeURIComponent(r.erreur));
    const annulee = r.commande;
    if (annulee) {
      const client = await une(`SELECT prenom, nom FROM clients WHERE id = $1`, [req.clientId]);
      await notifier({
        type: 'annulation_commande',
        titre: `Commande annulée${r.remboursee ? ' et remboursée' : ''} — ${euros(annulee.total_cents)}`,
        detail: `${client.prenom} ${client.nom} · retrait ${quand(annulee.date, annulee.heure)} · ${annulee.reference}`,
        lien: `/salon/commandes?date=${annulee.date}`,
      });
    }
    res.redirect('/compte?msg=' + encodeURIComponent(
      r.remboursee
        ? `Commande annulée. ${euros(r.renduCents)} vous sont remboursés (frais d'annulation : ${euros(r.fraisCents)}). Votre banque peut mettre quelques jours à créditer votre compte.`
      : r.empreinteRendue
        ? 'Commande annulée. Le montant réservé sur votre carte est rendu ; votre banque peut mettre un à deux jours à le faire disparaître de votre relevé.'
        : 'Commande annulée.'));
  } catch (err) { next(err); }
});

/** Envoyer une partie de sa cagnotte à quelqu'un d'autre.
 *
 *  C'est ce qui débloque la situation d'une table où tout le monde voudrait
 *  payer séparément pour toucher ses propres points : une personne règle
 *  l'addition, gagne pour la tablée, puis rend à chacun sa part. */
compteRouter.post('/compte/cagnotte/envoyer', exigerClient, verifierCsrf, async (req, res, next) => {
  try {
    const montant = versCents(req.body.montant || '');
    if (montant === null) {
      return res.redirect('/compte?err=' + encodeURIComponent('Montant invalide. Exemple : 5,50'));
    }
    const { erreur, destinataire } = await transferer({
      deClientId: req.clientId,
      versTelephone: req.body.telephone,
      montantCents: montant,
      motCle: (req.body.mot || '').trim().slice(0, 80),
    });
    if (erreur) return res.redirect('/compte?err=' + encodeURIComponent(erreur));

    await notifier({
      type: 'fidelite',
      titre: `Transfert de cagnotte — ${euros(montant)}`,
      detail: `Vers ${destinataire.prenom} ${destinataire.nom}`,
      lien: `/salon/clients/${destinataire.id}`,
    });
    res.redirect('/compte?msg=' + encodeURIComponent(
      `${euros(montant)} envoyés à ${destinataire.prenom}.`));
  } catch (err) { next(err); }
});

compteRouter.post('/compte/deconnexion', verifierCsrf, async (req, res, next) => {
  try {
    await detruireSession(req.session.id);
    res.clearCookie('sid');
    res.redirect('/'); // le middleware attribuera une nouvelle session invité à la requête suivante
  } catch (err) { next(err); }
});
