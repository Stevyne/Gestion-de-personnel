"""Instantané privé de toutes les lectures accessibles, construit au démarrage.

Les vues Flask sont réellement redispatchées avec leurs gardes habituelles dans
un snapshot PostgreSQL READ ONLY. Aucun appel HTTP serveur→serveur, cache partagé,
compte technique ou décorateur contourné. La réponse est diffusée en NDJSON ;
le client ne publie le nouvel ensemble qu'après le marqueur final de succès.
"""
from collections import deque
from copy import deepcopy
from datetime import date, datetime
from decimal import Decimal
import base64
from html.parser import HTMLParser
import json
import mimetypes
import os
from pathlib import Path
import re
import time
from urllib.parse import parse_qsl, urlencode, urljoin, urlsplit, urlunsplit

from flask import Response, g, request, session, stream_with_context, template_rendered, url_for
from werkzeug.test import EnvironBuilder

from services.acl import endpoint_autorise
from services.prechargement_contexte import ENV_KEY

# Le seul contenu additionnel sérialisé est une métadonnée de filtre/tri déjà
# affichée par ces vues. Jamais de contexte Jinja brut, password_hash ou BYTEA.
LISTES = {
    'index': ('employes', 'tbody', '> tr', 10, 'nom prenom poste email',
              'id nom prenom poste email departement salaire date_embauche'),
    'presences.presences': ('presences', 'tbody', '> tr', 10, 'nom prenom',
                            'id nom prenom employe_id date statut heure_arrivee heure_depart retard_minutes'),
    'presences.historique': ('presences', 'tbody', '> tr', 10, '',
                           'id employe_id date statut heure_arrivee heure_depart duree_heures'),
    'absences.absences': ('absences', 'tbody', '> tr', 10, 'nom prenom',
                          'id nom prenom employe_id date statut'),
    'conges.conges': ('conges', 'tbody', '> tr', 10, 'nom prenom',
                       'id nom prenom employe_id date_debut date_fin statut type_conge nombre_jours'),
    'permissions': ('permissions', 'tbody', '> tr', 10, 'nom prenom',
                    'id nom prenom employe_id date_debut date_fin statut'),
    'audit': ('logs', 'tbody', '> tr', 25, '', 'id username action entity_type timestamp'),
    'parc.materiels': ('materiels', 'tbody', '> tr', 10, 'nom',
                       'id nom departement_id categorie quantite seuil_alerte'),
    'parc.inventaires': ('campagnes', 'tbody', '> tr', 10, '', 'id departement_id statut'),
    'parc.maintenances': ('interventions', 'tbody', '> tr', 12, '',
                          'id departement_id statut priorite assigne_user_id signale_par_id'),
    'contrats.contrats_liste': ('contrats', 'tbody', '> tr', 0, '', 'id employe_id statut'),
    'objectifs.objectifs_liste': ('objectifs', '#objList', '> .obj-card', 20, 'titre',
                                  'id employe_id titre statut date_echeance progression'),
    'competences.competences_liste': ('competences', None, '.skill-card', 0, 'nom description',
                                    'id nom description active categorie'),
    'recrutement.demandes': ('demandes', 'tbody', '> tr', 0, '', 'id statut'),
    'recrutement.offres': ('offres', 'tbody', '> tr', 0, '', 'id statut'),
    'recrutement.candidats': ('candidats', 'tbody', '> tr', 0, 'nom prenom email',
                             'id nom prenom email favori'),
    'rapports': (None, 'tbody', '> tr', 0, '',
                 'id employe_id date date_debut date_fin statut nombre_jours'),
}


def scalaire(value):
    if isinstance(value, (datetime, date)):
        return value.isoformat()
    if isinstance(value, Decimal):
        return float(value)
    if value is None or isinstance(value, (str, int, float, bool)):
        return value
    return str(value)


def metadonnees(endpoint, context, employee_id, user_id):
    if endpoint == 'fiches_paie.apercu':
        fields = ('entreprise', 'titre', 'periode', 'montant', 'mode_paiement', 'lieu',
                  'date_paiement', 'signature_1', 'signature_2', 'devise')
        return {'kind': 'payslip', 'defaults': {field: scalaire(context.get(field)) for field in fields}}
    if endpoint == 'soldes_conges_page':
        source = context.get('balances_locales') or {}
        values = {key: [{field: scalaire(value) for field,value in row.items()} for row in source.get(key, [])]
                  for key in ('employes', 'allocations', 'usages')}
        for row in values['usages']:
            row['id'] = f"{row['employe_id']}:{row['annee']}"
        return {'kind': 'balances', **values, 'today': date.today().isoformat()}
    if endpoint == 'calendrier_conges':
        return {'kind': 'calendar', 'months': [
            {'name': month['nom'], 'records': [
                {key: scalaire(row.get(key)) for key in
                 ('id', 'date_debut', 'date_fin', 'nombre_jours', 'prenom', 'nom')}
                for row in month['conges']]}
            for month in context.get('mois_list', [])], 'year': context.get('annee')}
    if endpoint not in LISTES:
        return None
    key, container, selector, per_page, search_fields, fields = LISTES[endpoint]
    if endpoint == 'rapports':
        key = 'presences' if context.get('type_rapport') == 'presences' else 'conges'
    records = []
    for row in context.get(key, []):
        item = {field: scalaire(row.get(field)) for field in fields.split()}
        item['_search'] = ' '.join(str(row.get(field) or '') for field in search_fields.split())
        records.append(item)
    return {'kind': 'list', 'container': container, 'selector': selector,
            'perPage': per_page, 'records': records, 'searchFields': search_fields.split(), 'employeeId': employee_id,
            'userId': user_id, 'endpoint': endpoint,
            'reportType': context.get('type_rapport'),
            'today': date.today().isoformat()}


class Liens(HTMLParser):
    def __init__(self, html):
        super().__init__(convert_charrefs=True)
        self.links = []
        self.modal = []
        self.assets = []
        self.years = []
        self.select_year = False
        self.feed(html)

    def handle_starttag(self, tag, attributes):
        attrs = dict(attributes)
        if tag == 'a' and attrs.get('href'):
            href = attrs['href']
            if not attrs.get('download'):
                self.links.append(href)
            if 'js-modal-form' in attrs.get('class', '').split():
                self.modal.append(href)
        if tag == 'form' and attrs.get('method', 'get').lower() == 'get' and attrs.get('action'):
            self.links.append(attrs['action'])
        if tag == 'select':
            self.select_year = attrs.get('name') == 'annee'
        if tag == 'option' and self.select_year and attrs.get('value', '').isdigit():
            self.years.append(attrs['value'])
        if tag in ('script', 'img') and attrs.get('src'):
            self.assets.append(attrs['src'])
        if tag == 'link' and attrs.get('rel') == 'stylesheet' and attrs.get('href'):
            self.assets.append(attrs['href'])

    def handle_endtag(self, tag):
        if tag == 'select':
            self.select_year = False


def creer_reponse_prechargement(app, version, identity, read_endpoints, get_db, *, connection=None, csrf=None):
    """La garde de navigation a déjà authentifié l'appel et son identité."""
    outer_url = request.url
    origin = request.url_root
    user_agent = request.headers.get('User-Agent', '')
    from flask_wtf.csrf import generate_csrf
    # Le dashboard initial n'a pas forcément de formulaire. Créer le secret
    # dans la vraie session AVANT l'envoi des en-têtes, pas dans ses copies.
    if csrf is None:
        csrf = generate_csrf()
    values = deepcopy(dict(session))
    values.pop('_flashes', None)
    from services.instantane_action import ACTION_ENV
    action_state = request.environ.get(ACTION_ENV) if connection is not None else None
    role, user_id = session.get('role'), session['user_id']
    max_bytes = int(app.config.get('PRELOAD_MAX_BYTES', os.environ.get('PRELOAD_MAX_BYTES', 134217728)))
    max_seconds = int(app.config.get('PRELOAD_MAX_SECONDS', os.environ.get('PRELOAD_MAX_SECONDS', 600)))
    adapter = app.url_map.bind_to_environ(request.environ)

    def autorise(endpoint):
        return (endpoint in read_endpoints and endpoint_autorise(role, endpoint)
                and (endpoint != 'audit' or role == 'admin'))

    def normaliser(value, base=outer_url):
        url = urlsplit(urljoin(base, value))
        if (url.scheme, url.netloc) != (urlsplit(origin).scheme, urlsplit(origin).netloc):
            return None
        if url.username or url.password:
            return None
        try:
            endpoint, _arguments = adapter.match(url.path, method='GET')
        except Exception:
            return None
        if not autorise(endpoint):
            return None
        args = dict(parse_qsl(url.query, keep_blank_values=True))
        if {'print', 'download', 'attachment'}.intersection(args):
            return None
        kept = {}
        if endpoint == 'rapports':
            kept['type'] = 'conges' if args.get('type', 'presences') != 'presences' else 'presences'
        if endpoint == 'recrutement.offre_nouvelle' and args.get('demande_id', '').isdigit():
            kept['demande_id'] = args['demande_id']
        return urlunsplit(('', '', url.path, urlencode(kept), ''))

    def dispatch(url, snapshot, fast=True):
        token = object()
        context = {}

        def captured(_sender, template, context: dict, **_extra):
            internal = request.environ.get(ENV_KEY)
            if internal and internal.get('token') is token:
                captured_context.update(context)
        captured_context = context
        headers = {'User-Agent': user_agent}
        if fast:
            headers.update({'X-App-Navigation': '1', 'X-App-Identity': identity, 'X-App-Version': version})
        builder = EnvironBuilder(path=url, base_url=origin, method='GET', headers=headers)
        environ = builder.get_environ()
        environ[ENV_KEY] = {'snapshot': snapshot, 'token': token}
        if action_state is not None:
            # Les façades et le parent doivent observer les mêmes erreurs.
            environ[ACTION_ENV] = action_state
            environ['teamsphere.instantane.child'] = True
        builder.close()
        with app.app_context(), app.request_context(environ):
            session.update(deepcopy(values))
            if csrf is not None:
                g.csrf_token = csrf
            with template_rendered.connected_to(captured, app):
                response = app.full_dispatch_request()
            response.direct_passthrough = False
            body = response.get_data()
            result = {'status': response.status_code, 'headers': dict(response.headers),
                      'body': body, 'endpoint': request.endpoint,
                      'identity': f"{session.get('user_id', '')}:{session.get('role', '')}",
                      'context': context}
            response.close()
            return result

    @stream_with_context
    def generate():
        nonlocal action_state
        owner = None
        sent = 0
        started = time.monotonic()
        done = 0
        outcome = "interrompu"
        phase = "initialisation"
        assets = set()
        pending = deque()
        seen = set()
        modal_urls = set()
        endpoint_set = set()

        def frame(value):
            nonlocal sent
            line = json.dumps(value, ensure_ascii=False, separators=(',', ':')) + '\n'
            sent += len(line.encode())
            if sent > max_bytes:
                raise RuntimeError('Budget mémoire de préchargement dépassé ; aucun instantané partiel validé.')
            if time.monotonic() - started > max_seconds:
                raise RuntimeError('Délai de préchargement dépassé ; aucun instantané partiel validé.')
            return line

        def add(value, base=outer_url):
            key = normaliser(value, base)
            if key and key not in seen:
                seen.add(key)
                pending.append(key)

        try:
            owner = connection if connection is not None else get_db()
            if connection is None:
                owner.rollback()
                owner.set_session(readonly=True, isolation_level='REPEATABLE READ')
                # Toutes les lectures internes empruntent la même connexion :
                # un seul snapshot MVCC, pas une connexion par photo/fragment.
                action_state = {'connection': owner, 'failed': False, 'finished': True}
            with owner.cursor() as cur:
                cur.execute("SET timezone TO 'Indian/Antananarivo'")
                if connection is None:
                    cur.execute('SELECT pg_export_snapshot()')
                    snapshot = cur.fetchone()[0]
                else:
                    snapshot = None
                cur.execute('SELECT employe_id FROM users WHERE id=%s', (user_id,))
                employee = cur.fetchone()
                employee_id = employee[0] if employee else None
            yield frame({'type': 'begin', 'identity': identity, 'version': version,
                         'at': datetime.now().isoformat(), 'mode': 'all-authorized'})
            for rule in app.url_map.iter_rules():
                if 'GET' in rule.methods and not rule.arguments and autorise(rule.endpoint):
                    add(rule.rule)
            add(outer_url)
            add('/rapports?type=conges')
            # Les écrans personnels sont parfois accessibles uniquement depuis
            # un menu, même quand le catalogue Employés est interdit au rôle.
            if employee_id:
                for endpoint in ('fiches_paie.fiche_de_paie', 'fiches_paie.apercu',
                                 'competences.employe_competences', 'view_employee'):
                    if autorise(endpoint):
                        rule = next(rule for rule in app.url_map.iter_rules() if rule.endpoint == endpoint)
                        add(url_for(endpoint, **{argument: employee_id for argument in rule.arguments}))
            # Index exhaustif mais toujours cloisonné par la recherche existante.
            phase = 'index'
            result = dispatch('/api/recherche?q=initialisation', snapshot, fast=False)
            if result['status'] != 200:
                raise RuntimeError('Index local indisponible.')
            search_payload = json.loads(result['body'])
            if search_payload.get('erreur'):
                raise RuntimeError('Index local incomplet.')
            for group in search_payload.get('groupes', []):
                for item in group.get('resultats', []):
                    # Certaines destinations (raccourci département→stock) ne
                    # figurent que dans la recherche, pas dans les listes HTML.
                    if item.get('url'):
                        add(item['url'])
                    if item.get('photo'):
                        assets.add(urljoin(origin, url_for('auth.avatar_image', filename=item['photo'])))
            yield frame({'type': 'search', 'payload': search_payload})
            phase = 'pages'
            while pending:
                url = pending.popleft()
                result = dispatch(url, snapshot)
                if result['identity'] != identity:
                    raise RuntimeError('Identité changée : actualisation complète nécessaire.')
                headers = result['headers']
                if headers.get('X-App-Native-Navigation'):
                    raise RuntimeError('Version ou session périmée : actualisation complète nécessaire.')
                target = headers.get('X-App-Redirect')
                if target:
                    key = normaliser(target, urljoin(origin, url))
                    if key and key != url:
                        add(key)
                        parts = urlsplit(urljoin(urljoin(origin, url), target))
                        yield frame({'type': 'alias', 'url': url, 'target': parts.path + ('?' + parts.query if parts.query else '')})
                    continue
                if result['status'] in (403, 404):
                    continue  # aucun identifiant ou contenu refusé n'est transmis
                if result['status'] != 200:
                    raise RuntimeError('Une vue autorisée ne peut pas être préchargée.')
                payload = json.loads(result['body'])
                if payload.get('identity') != identity or payload.get('version') != version:
                    raise RuntimeError('Réponse de préchargement incompatible.')
                info = Liens(payload['main'] + payload['styles'] + payload['scripts'])
                assets.update(urljoin(urljoin(origin, url), item) for item in info.assets)
                if payload.get('user', {}).get('photo'):
                    assets.add(urljoin(origin, url_for('auth.avatar_image', filename=payload['user']['photo'])))
                modal_urls.update(normaliser(item, urljoin(origin, url)) for item in info.modal)
                for link in info.links:
                    add(link, urljoin(origin, url))
                if result['endpoint'] == 'index':
                    for employee in result['context'].get('employes', []):
                        for endpoint in ('view_employee', 'edit_employee', 'contrats.contrat_nouveau',
                                         'fiches_paie.fiche_de_paie', 'fiches_paie.apercu',
                                         'competences.employe_competences'):
                            if autorise(endpoint):
                                rule = next(rule for rule in app.url_map.iter_rules() if rule.endpoint == endpoint)
                                add(url_for(endpoint, **{argument: employee['id'] for argument in rule.arguments}))
                payload['snapshot'] = metadonnees(result['endpoint'], result['context'], employee_id, user_id)
                payload['endpoint'] = result['endpoint']
                payload['url'] = url
                done += 1
                endpoint_set.add(result['endpoint'])
                yield frame({'type': 'page', 'url': url, 'payload': payload,
                             'done': done, 'queued': len(pending)})
            phase = 'fragments'
            # Fragments de popup réels : mêmes templates et même garde serveur.
            for url in sorted(item for item in modal_urls if item):
                separator = '&' if '?' in url else '?'
                result = dispatch(url + separator + 'modal=1', snapshot, fast=False)
                if result['status'] == 200:
                    html = result['body'].decode('utf-8')
                    info = Liens(html)
                    assets.update(urljoin(urljoin(origin, url), item) for item in info.assets)
                    yield frame({'type': 'html', 'url': url + separator + 'modal=1', 'html': html})
            for url in ('/messages?panel=1', '/messages/nouveau?panel=1', '/notifications?panel=1'):
                result = dispatch(url, snapshot, fast=False)
                if result['status'] == 200:
                    html = result['body'].decode('utf-8')
                    assets.update(urljoin(origin, item) for item in Liens(html).assets)
                    yield frame({'type': 'html', 'url': url, 'html': html})
            # Les conversations privées ne viennent que des liens filtrés déjà reçus.
            for url in sorted(seen):
                if re.fullmatch(r'/messages/\d+', url):
                    result = dispatch(url + '?panel=1', snapshot, fast=False)
                    if result['status'] == 200:
                        html = result['body'].decode('utf-8')
                        assets.update(urljoin(origin, item) for item in Liens(html).assets)
                        yield frame({'type': 'html', 'url': url + '?panel=1', 'html': html})
            phase = 'ressources'
            # Scripts/styles/images en mémoire : pas même un GET de ressource à la visite.
            static_root = Path(app.static_folder).resolve()
            emitted = set()
            while assets:
                resource = assets.pop()
                if resource.startswith(('data:', 'blob:')):
                    continue  # ressource déjà incorporée, aucun GET à préparer
                parts = urlsplit(resource)
                if (parts.scheme, parts.netloc) != (urlsplit(origin).scheme, urlsplit(origin).netloc):
                    raise RuntimeError('Ressource externe non préchargeable.')
                path = parts.path
                if path in emitted:
                    continue
                emitted.add(path)
                if path.startswith(app.static_url_path + '/'):
                    file = (static_root / path[len(app.static_url_path)+1:]).resolve()
                    if not file.is_relative_to(static_root) or not file.is_file():
                        raise RuntimeError('Ressource statique indisponible.')
                    data = file.read_bytes()
                    mime = mimetypes.guess_type(file.name)[0] or 'application/octet-stream'
                elif path.startswith('/avatar/'):
                    result = dispatch(path, snapshot, fast=False)
                    if result['status'] != 200:
                        # Même repli public que la route d'avatar, mais déjà
                        # incorporé : aucune redirection/image réseau à la visite.
                        data = (static_root / 'Logo.png').read_bytes()
                        mime = 'image/png'
                    else:
                        data = result['body']
                        mime = result['headers'].get('Content-Type', 'image/png')
                else:
                    continue  # fichiers métier/PDF : téléchargement explicite seulement
                if mime in ('text/css', 'text/javascript', 'application/javascript') or path.endswith(('.js', '.css')):
                    text = data.decode('utf-8')
                    if path.endswith('.css'):
                        # Les URL du CSS sont incorporées dans l'asset avant sa diffusion.
                        def embedded(match):
                            relative = match[1].strip(' \"\'')
                            if relative.startswith(('data:', '#')):
                                return match[0]
                            resolved = urlsplit(urljoin(resource, relative))
                            if (resolved.scheme, resolved.netloc) != (parts.scheme, parts.netloc):
                                raise RuntimeError('Ressource CSS externe non prise en charge.')
                            if not resolved.path.startswith(app.static_url_path + '/'):
                                raise RuntimeError('Ressource CSS hors fichiers statiques.')
                            asset = (static_root / resolved.path[len(app.static_url_path)+1:]).resolve()
                            if not asset.is_relative_to(static_root) or not asset.is_file():
                                raise RuntimeError('Ressource CSS indisponible.')
                            media = mimetypes.guess_type(asset.name)[0] or 'application/octet-stream'
                            return 'url(data:' + media + ';base64,' + base64.b64encode(asset.read_bytes()).decode() + ')'
                        text = re.sub(r'url\(([^)]+)\)', embedded, text)
                    yield frame({'type': 'asset', 'url': path, 'text': text, 'mime': mime})
                else:
                    yield frame({'type': 'asset', 'url': path,
                                 'data': 'data:' + mime + ';base64,' + base64.b64encode(data).decode(), 'mime': mime})
            if action_state and action_state.get('failed'):
                raise RuntimeError('Une lecture interne a échoué ; instantané non validé.')
            phase = 'finalisation'
            yield frame({'type': 'complete', 'identity': identity, 'version': version,
                         'pages': done, 'endpoints': len(endpoint_set), 'bytes': sent,
                         'seconds': round(time.monotonic() - started, 3)})
            outcome = 'termine'
        except GeneratorExit:
            raise
        except Exception as error:
            outcome = 'erreur'
            app.logger.exception('Préchargement privé interrompu (phase=%s, pages=%s, octets=%s)', phase, done, sent)
            yield json.dumps({'type': 'error', 'message': str(error)}, ensure_ascii=False) + '\n'
        finally:
            app.logger.info(
                "Préchargement privé : résultat=%s phase=%s pages=%s octets=%s durée=%.3fs",
                outcome, phase, done, sent, time.monotonic() - started,
            )
            if owner is not None and connection is None:
                try:
                    owner.rollback()
                finally:
                    owner.close()

    response = Response(generate(), mimetype='application/x-ndjson')
    response.headers.update({'Cache-Control': 'private, no-store', 'X-App-Snapshot': version,
                             'X-Accel-Buffering': 'no'})
    response.vary.update(('Cookie', 'X-App-Navigation', 'X-App-Identity', 'X-App-Version', 'X-App-Snapshot'))
    return response
