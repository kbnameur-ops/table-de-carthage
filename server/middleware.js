import { creerSessionInvite, obtenirSession } from './lib/auth.js';
import { donneAccesSalon } from './lib/personnel.js';
import { entete, pied, salonEntete, salonPied, serviceEntete, servicePied, cuisineEntete, cuisinePied, teteApp, epingler, identiteClient } from './lib/layout.js';
import { ESPACES, espaceDe } from './lib/epinglage.js';
import { nomTable } from './lib/jours.js';
import { cssApp } from './lib/version-actifs.js';
import { metaTags, estPrive } from './lib/seo.js';

const COOKIE = 'sid';
const estProd = process.env.NODE_ENV === 'production';

function lireCookie(req, nom) {
  const entete = req.headers.cookie;
  if (!entete) return null;
  for (const morceau of entete.split(';')) {
    const i = morceau.indexOf('=');
    if (i === -1) continue;
    if (morceau.slice(0, i).trim() === nom) return decodeURIComponent(morceau.slice(i + 1));
  }
  return null;
}

function poserCookie(res, nom, valeur, jours) {
  const options = [
    `${nom}=${encodeURIComponent(valeur)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${jours * 86400}`,
  ];
  if (estProd) options.push('Secure');
  res.append('Set-Cookie', options.join('; '));
}

/** Attache req.session (toujours défini) et res.locals pour les vues.
 *  Toute requête, même anonyme, obtient une session pour porter son
 *  jeton CSRF. Asynchrone : la session vit désormais en Postgres. */
export async function sessionMiddleware(req, res, next) {
  try {
    let id = lireCookie(req, COOKIE);
    let session = await obtenirSession(id);
    if (!session) {
      session = await creerSessionInvite();
      poserCookie(res, COOKIE, session.id, 1);
    }
    req.session = session;
    res.locals.csrfToken = session.csrf;
    res.locals.session = session;
    next();
  } catch (err) {
    next(err);
  }
}

export function verifierCsrf(req, res, next) {
  const jeton = req.body?._csrf;
  if (!jeton || jeton !== req.session.csrf) {
    return res.status(403).render('erreur', {
      titre: 'Requête refusée',
      message: "Le formulaire a expiré. Merci de le soumettre à nouveau.",
    });
  }
  next();
}

export function exigerClient(req, res, next) {
  if (req.session.role !== 'client') {
    return res.redirect('/compte/connexion');
  }
  req.clientId = req.session.sujetId;
  next();
}

/** L'accès admin ouvre le salon : soit un compte historique (table
 *  `admins`), soit un membre de l'équipe à qui l'accès a été donné depuis
 *  sa fiche — voir donneAccesSalon(). `req.adminId` ne vaut quelque chose
 *  que dans le premier cas ; personne ne le lit aujourd'hui, mais mieux
 *  vaut `null` qu'un identifiant d'employé pris pour un identifiant
 *  d'admin par du code écrit plus tard. */
export async function exigerAdmin(req, res, next) {
  try {
    if (await donneAccesSalon(req.session)) {
      req.adminId = req.session.role === 'admin' ? req.session.sujetId : null;
      return next();
    }
    res.redirect('/salon/connexion');
  } catch (err) { next(err); }
}

/** Les écrans du personnel : la prise de commande et la cuisine.
 *
 *  Un administrateur passe partout — le patron qui prend une commande un
 *  soir de coup de feu n'a pas à se déconnecter du salon. Un employé, lui,
 *  n'entre que là où sa fiche l'autorise, et l'autorisation est relue à
 *  chaque requête : retirer un accès depuis le salon doit fermer la porte
 *  immédiatement, pas à la prochaine connexion.
 *
 *  L'import est dynamique pour la même raison qu'ailleurs dans ce fichier :
 *  éviter un cycle avec les modules qui importent ce middleware. */
function exigerAcces(colonne, connexion) {
  return async function (req, res, next) {
    try {
      if (req.session.role === 'admin') {
        req.employeId = null;
        res.locals.employe = null;
        res.locals.droits = { service: true, cuisine: true };
        return next();
      }
      if (req.session.role !== 'serveur') return res.redirect(connexion);

      const { une } = await import('./db.js');
      const employe = await une(
        `SELECT id, prenom, acces_service, acces_cuisine, acces_admin FROM employes
          WHERE id = $1 AND actif = true`,
        [req.session.sujetId]
      );
      // L'accès admin, coché sur la fiche, ouvre aussi ces deux écrans :
      // quelqu'un à qui on donne le salon n'a pas, en plus, à se faire
      // cocher « Service » et « Cuisine » pour pouvoir y entrer.
      if (!employe || !(employe[colonne] || employe.acces_admin)) return res.redirect(connexion);

      req.employeId = employe.id;
      res.locals.employe = employe;
      res.locals.droits = {
        service: employe.acces_service || employe.acces_admin,
        cuisine: employe.acces_cuisine || employe.acces_admin,
      };
      next();
    } catch (err) { next(err); }
  };
}

export const exigerService = exigerAcces('acces_service', '/service/connexion');
export const exigerCuisine = exigerAcces('acces_cuisine', '/cuisine/connexion');

/** Titre d'onglet et entrée de nav active par vue publique. Défini ici
 *  plutôt que dans chaque res.render : une route qui oublie de passer
 *  `titre` produirait sinon un onglet « — La Table de Carthage ». */
/** Résumé d'une soirée pour la balise description : ses premiers mots, sans
 *  retours à la ligne, tronqués proprement. */
function descriptionEvenement(e) {
  const texte = String(e.texte ?? '').replace(/\s+/g, ' ').trim();
  const corps = texte.length > 150 ? texte.slice(0, 150).replace(/\s+\S*$/, '') + '…' : texte;
  return `${e.titre} — La Table de Carthage, Puteaux. ${corps}`.trim();
}

const PAGES = {
  'reservation':            { titre: 'Réserver une table',   actif: 'reserver',
                              description: "Réservez une table à La Table de Carthage, restaurant tunisien à Puteaux : choisissez la date, l'heure et le nombre de couverts parmi les créneaux disponibles." },
  'reservation-confirmee':  { titre: 'Réservation confirmée', actif: 'reserver' },
  'commande':               { titre: 'Commander à emporter', actif: 'commander',
                              description: "Commandez à emporter à La Table de Carthage, Puteaux : couscous, ojja, kafteji, grillades. Choisissez votre heure de retrait, règlement sur place." },
  'commande-confirmee':     { titre: 'Commande confirmée',   actif: 'commander' },
  'compte-connexion':       { titre: 'Mon espace',           actif: 'compte' },
  'compte-tableau':         { titre: 'Mon espace',           actif: 'compte' },
  'salon-connexion':        { titre: 'Salon' },
  'erreur':                 { titre: 'Erreur' },
};

/** Les vues qui demandent au visiteur de se faire connaître. */
const VUES_AVEC_IDENTITE = new Set(['reservation', 'commande', 'table', 'evenement']);

/** Calcule l'en-tête et le pied de page une fois pour toutes et les
 *  injecte dans les données de chaque rendu, sans toucher chaque route une
 *  par une. Les vues appellent <%- entete %> / <%- pied %> — de simples
 *  chaînes déjà rendues — plutôt que <%- include(...) %> (voir lib/layout.js
 *  pour la raison de ce choix). */
export function injecterMiseEnPage(req, res, next) {
  const rendreOriginal = res.render.bind(res);
  res.render = (vue, donnees = {}, callback) => {
    donnees.nomTable ??= nomTable;
    donnees.cssApp ??= cssApp;

    // L'espace se déduit de l'URL : aucune route n'a à le préciser, et une
    // page nouvelle hérite du bon manifeste sans qu'on y pense.
    const espace = donnees.espace ?? espaceDe(req.path);
    const court = ESPACES[espace].court;
    donnees.teteApp ??= teteApp({ espace, court });
    donnees.epingler ??= epingler({ espace, court });
    // Les quatre tunnels demandent la même chose au visiteur : qui es-tu ?
    // Le bloc est rendu ici pour qu'ils partagent exactement le même, sans
    // que chaque route ait à y penser — et sans qu'une copie puisse
    // diverger, comme cela s'est produit.
    if (donnees.blocIdentite === undefined && VUES_AVEC_IDENTITE.has(vue)) {
      donnees.blocIdentite = identiteClient({
        client: donnees.client ?? null,
        erreurs: donnees.erreurs ?? {},
        valeurs: donnees.valeurs ?? {},
        erreurConnexion: donnees.erreurConnexion ?? null,
      });
    }

    const defauts = PAGES[vue];
    if (defauts) {
      donnees.titre ??= defauts.titre;
      donnees.actif ??= defauts.actif ?? '';
    }
    if (donnees.entete === undefined) {
      if (vue === 'cuisine') {
        donnees.cuisineEntete = cuisineEntete({
          sousTitre: donnees.sousTitre ?? '', qui: donnees.qui ?? '',
          retourService: donnees.retourService ?? false,
          teteApp: donnees.teteApp,
        });
        donnees.cuisinePied = cuisinePied({
          csrfToken: donnees.csrfToken ?? res.locals.csrfToken, epingler: donnees.epingler,
        });
      } else if (vue.startsWith('service/')) {
        donnees.serviceEntete = serviceEntete({
          titre: donnees.titre, sousTitre: donnees.sousTitre ?? '',
          actif: donnees.actif ?? '', qui: donnees.qui ?? '',
          droits: donnees.droits ?? res.locals.droits ?? { service: true, cuisine: true },
          teteApp: donnees.teteApp,
        });
        donnees.servicePied = servicePied({
          csrfToken: donnees.csrfToken ?? res.locals.csrfToken, epingler: donnees.epingler,
        });
      } else if (vue.startsWith('salon/')) {
        donnees.salonEntete = salonEntete({
          titre: donnees.titre, actif: donnees.actif,
          notifs: donnees.notifs ?? res.locals.notifs ?? 0,
          teteApp: donnees.teteApp,
        });
        donnees.salonPied = salonPied({
          csrfToken: donnees.csrfToken ?? res.locals.csrfToken, epingler: donnees.epingler,
        });
      } else {
        // req.session peut être absent si sessionMiddleware a échoué avant
        // de l'attacher (ex. base injoignable) : on retombe sur un visiteur
        // anonyme plutôt que de planter le rendu de la page d'erreur elle-même.
        donnees.entete = entete({
          titre: donnees.titre, session: donnees.session ?? req.session ?? { role: 'invite' },
          actif: donnees.actif, teteApp: donnees.teteApp,
          meta: metaTags({
            titre: donnees.titre, description: donnees.description ?? defauts?.description ?? (donnees.evenement && descriptionEvenement(donnees.evenement)),
            chemin: req.path,
            // Les confirmations, les pages d'erreur et toute réponse non 200
            // n'ont rien à faire dans un index.
            noindex: estPrive(req.path) || vue === 'erreur' || res.statusCode >= 400 || !!donnees.evenement?.estPasse,
          }),
        });
        donnees.pied = pied({ epingler: donnees.epingler });
      }
    }
    rendreOriginal(vue, donnees, callback);
  };
  next();
}

/** Redirige vers la page d'où venait la requête (utile pour revenir sur les
 *  mêmes filtres après une action), en se limitant au même site : un en-tête
 *  Referer ne doit jamais servir de redirection ouverte vers un tiers.
 *
 *  Le message (`info` ou `erreur`) porté par `parDefaut` suit sur la page
 *  d'origine, et celui de l'action précédente s'efface : sans ça, un refus
 *  passait inaperçu. */
export function redirigerRetour(req, res, parDefaut) {
  const referer = req.get('Referer');
  if (referer) {
    try {
      const u = new URL(referer);
      const message = new URL(parDefaut, 'http://local').searchParams;
      for (const cle of ['info', 'erreur']) {
        u.searchParams.delete(cle);
        if (message.has(cle)) u.searchParams.set(cle, message.get(cle));
      }
      if (u.hostname === req.hostname) return res.redirect(u.pathname + u.search);
    } catch { /* Referer absent ou invalide */ }
  }
  res.redirect(parDefaut);
}

/** Compte les notifications non lues pour la barre du salon. Placé en
 *  middleware plutôt que dans chaque route : le badge est présent sur
 *  toutes les pages du salon, et une route qui l'oublierait l'afficherait
 *  à zéro sans qu'on s'en aperçoive. Silencieux en cas d'erreur — un badge
 *  manquant ne doit pas empêcher d'accéder au salon.
 *
 *  L'import est dynamique pour éviter un cycle : lib/notifications.js
 *  n'importe rien d'ici, mais les routes qui l'utilisent importent ce
 *  module, et le charger au sommet créerait une dépendance croisée. */
export async function chargerNotifications(req, res, next) {
  res.locals.notifs = 0;
  if (!req.session || !(await donneAccesSalon(req.session))) return next();
  try {
    const { compterNonLues } = await import('./lib/notifications.js');
    res.locals.notifs = await compterNonLues();
  } catch (err) {
    console.error('Compteur de notifications indisponible :', err.message);
  }
  next();
}
