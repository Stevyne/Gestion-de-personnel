"""Instantané initial exhaustif, privé et sans effets de bord (DB de test)."""
import json

import pytest
from flask import request

import app as application
from services.instantane_action import ACTION_ENV
from services.prechargement_contexte import ENV_KEY, en_prechargement, taille_prechargement
from test_navigation import _config, _seed_navigation


@pytest.fixture(autouse=True)
def activer_le_prechargement(monkeypatch):
    # Ces scénarios vérifient le mode optionnel, désactivé par défaut.
    monkeypatch.setitem(application.app.config, 'PRELOAD_ENABLED', True)


def _headers(client, action=False):
    config = _config(client.get('/'))
    headers = {'X-App-Identity': config['identity'], 'X-App-Version': config['version']}
    headers.update({'X-App-Snapshot-Action': '1', 'X-Requested-With': 'XMLHttpRequest'} if action
                   else {'X-App-Navigation': '1', 'X-App-Snapshot': 'build'})
    return headers


def _build(client, headers=None):
    with client.get('/', headers=headers or _headers(client)) as response:
        assert response.status_code == 200
        assert response.mimetype == 'application/x-ndjson'
        assert response.headers['Cache-Control'] == 'private, no-store'
        assert 'Cookie' in response.headers['Vary']
        frames = [json.loads(line) for line in response.get_data().splitlines()]
    assert frames[-1]['type'] == 'complete', frames[-1]
    pages = {frame['url']: frame['payload'] for frame in frames if frame['type'] == 'page'}
    assert len(pages) == frames[-1]['pages']
    return frames, pages


def _fingerprints(tables):
    with application.db_cursor() as (_conn, cur):
        result = {}
        for table in tables:
            cur.execute(f"SELECT md5(COALESCE(string_agg(v::text,'' ORDER BY v::text),'')) AS fp FROM (SELECT row_to_json(t) v FROM {table} t) q")
            result[table] = cur.fetchone()['fp']
        return result


def test_contexte_prive_non_activable_par_entetes(app):
    assert not en_prechargement()
    with app.test_request_context('/', headers={'X-TeamSphere-Prechargement': '1', 'X-App-Snapshot': 'build'}):
        assert not en_prechargement()
        assert taille_prechargement(10) == 10
        request.environ[ENV_KEY] = {'token': object()}
        assert en_prechargement()
        assert taille_prechargement(10) > 5000
    assert not en_prechargement()


def test_instantane_anonyme_ou_mauvaise_identite_ne_divulgue_rien(client, admin_client):
    # admin_client utilise le même client fixture ; créer un client séparé.
    with application.app.test_client() as anonymous:
        response = anonymous.get('/', headers={'X-App-Navigation': '1', 'X-App-Snapshot': 'build'})
        assert response.status_code == 204
        assert not response.data
    headers = _headers(admin_client)
    headers['X-App-Identity'] = '999:admin'
    response = admin_client.get('/', headers=headers)
    assert response.status_code == 204
    assert not response.data


def test_toutes_les_fiches_et_toutes_les_lignes_sont_preparees(admin_client):
    ids = _seed_navigation()
    with application.db_cursor(commit=True) as (_conn, cur):
        cur.execute("INSERT INTO employes(nom,prenom,poste,departement) SELECT 'SNAP-'||g,'Test','Poste','Informatique' FROM generate_series(1,23) g")
    frames, pages = _build(admin_client)
    records = pages['/employes']['snapshot']['records']
    assert len(records) > 20
    for employee in records:
        for url in (f"/employes/{employee['id']}", f"/employes/{employee['id']}/competences",
                    f"/employes/{employee['id']}/contrats/nouveau"):
            assert url in pages
    for url in (f"/messages/{ids['conversation']}", f"/objectifs/{ids['oid']}",
                f"/competences/{ids['cid']}", '/rapports?type=conges'):
        assert url in pages
    assert any(frame['type'] == 'html' and frame['url'].endswith('modal=1') for frame in frames)
    assert any(frame['type'] == 'asset' and 'text' in frame for frame in frames)


def test_prechargement_sans_ecriture_lecture_message_audit_paie_et_soldes(admin_client):
    _seed_navigation()
    headers = _headers(admin_client)
    tables = ('messages', 'conversation_membres', 'annonce_lues', 'audit_logs', 'soldes_conges', 'sessions_actives')
    before = _fingerprints(tables)
    _build(admin_client, headers)
    assert _fingerprints(tables) == before


@pytest.mark.parametrize(('username', 'password', 'role'), [
    ('manager', 'manager123', 'manager'), ('employe', 'user123', 'employe'), ('rh', 'rh123', 'rh')])
def test_perimetre_autorise_uniquement(client, username, password, role):
    _seed_navigation()
    client.post('/login', data={'username': username, 'password': password})
    frames, pages = _build(client)
    endpoints = {page['endpoint'] for page in pages.values()}
    if role in ('manager', 'employe'):
        assert 'dashboards_roles.dashboard_parc' not in endpoints
        assert 'utilisateurs.utilisateurs_page' not in endpoints
        assert 'audit' not in endpoints
        assert all('password_hash' not in json.dumps(frame) for frame in frames)
        assert 'SECRET-RH' not in json.dumps(frames)
    if role == 'employe':
        assert 'index' not in endpoints
        assert 'competences.competences_liste' not in endpoints
    assert frames[0]['identity'].endswith(':' + role)


def test_technicien_general_et_parc_departemental_seulement(client):
    _seed_navigation()
    with application.db_cursor(commit=True) as (_conn, cur):
        cur.execute("UPDATE users SET role='technicien' WHERE username='manager'")
    client.post('/login', data={'username': 'manager', 'password': 'manager123'})
    _frames, pages = _build(client)
    endpoints = {page['endpoint'] for page in pages.values()}
    assert 'dashboard.dashboard' in endpoints
    assert 'dashboards_roles.dashboard_parc' in endpoints
    assert 'dashboards_roles.dashboard_rh' not in endpoints
    assert 'dashboards_roles.dashboard_direction' not in endpoints


def test_notifications_documents_mouvements_et_messages_sans_anciennes_limites(admin_client):
    ids = _seed_navigation()
    with application.db_cursor(commit=True) as (_conn, cur):
        cur.execute("INSERT INTO notifications(user_id,title) SELECT 1,'SNAP-NOTIF-'||g FROM generate_series(1,81) g")
        cur.execute("INSERT INTO documents(employe_id,titre,nom_fichier,chemin_fichier) SELECT 1,'SNAP-DOC-'||g,'test.pdf','non-telecharge.pdf' FROM generate_series(1,81) g")
        cur.execute("INSERT INTO materiels_mouvements(materiel_id,type_mouvement,quantite,motif) SELECT %s,'entree',1,'SNAP-MOUV-'||g FROM generate_series(1,55) g", (ids['materiel'],))
        cur.execute("INSERT INTO messages(conversation_id,sender_id,contenu) SELECT %s,4,'SNAP-MESSAGE-'||g FROM generate_series(1,1005) g", (ids['conversation'],))
    _frames, pages = _build(admin_client)
    assert 'SNAP-NOTIF-1<' in pages['/notifications']['main']
    assert 'SNAP-DOC-1<' in pages['/documents']['main']
    assert 'SNAP-MOUV-1<' in pages[f"/materiels/{ids['materiel']}"]['main']
    assert 'SNAP-MESSAGE-1<' in pages[f"/messages/{ids['conversation']}"]['main']
    assert pages['/']['badges']['notifications'] >= 81


def test_soldes_toutes_annees_et_calendrier_sans_filtre_annee_au_chargement(admin_client):
    _seed_navigation()
    with application.db_cursor(commit=True) as (_conn, cur):
        cur.execute("INSERT INTO conges(employe_id,type_conge,date_debut,date_fin,nombre_jours,statut) VALUES (1,'congé payé','2001-02-03','2001-02-04',2,'approuvé')")
        cur.execute("INSERT INTO soldes_conges(employe_id,annee,jours_acquis,jours_acquis_manuel) VALUES (1,2001,31,TRUE) ON CONFLICT (employe_id,annee) DO UPDATE SET jours_acquis=31,jours_acquis_manuel=TRUE")
    _frames, pages = _build(admin_client)
    assert pages['/soldes-conges']['snapshot']['kind'] == 'balances'
    assert any(row['annee'] == 2001 and row['jours_acquis'] == 31 for row in pages['/soldes-conges']['snapshot']['allocations'])
    assert any(row['date_debut'].startswith('2001-') for month in pages['/calendrier-conges']['snapshot']['months'] for row in month['records'])


def test_erreur_budget_ne_valide_jamais_un_instantane_partiel(admin_client, monkeypatch):
    _seed_navigation()
    monkeypatch.setitem(application.app.config, 'PRELOAD_MAX_BYTES', 100)
    response = admin_client.get('/', headers=_headers(admin_client))
    frames = [json.loads(line) for line in response.get_data().splitlines()]
    assert frames[-1]['type'] == 'error'
    assert not any(frame['type'] == 'complete' for frame in frames)


def test_action_transactionnelle_et_delta_sans_changements_externes(admin_client):
    ids = _seed_navigation()
    # Représente une écriture étrangère précédant l'action de notre onglet.
    with application.db_cursor(commit=True) as (_conn, cur):
        cur.execute("UPDATE recrutement_candidats SET nom='EXTERNE-NE-PAS-IMPORTER' WHERE id=%s", (ids['candidat_id'],))
    response = admin_client.post(f"/recrutement/candidats/{ids['candidat_id']}/favori", data={'retour': '/recrutement/candidats'}, headers=_headers(admin_client, action=True))
    assert response.status_code == 200
    payload = response.get_json()
    assert payload['committed'] is True
    change = next(delta for delta in payload['delta'] if delta['kind'] == 'page' and delta['key'] == '/recrutement/candidats')
    old = change['before']['snapshot']['records'][0]
    new = change['after']['snapshot']['records'][0]
    assert old['nom'] == new['nom'] == 'EXTERNE-NE-PAS-IMPORTER'
    assert old['favori'] is False and new['favori'] is True
    assert payload['target'] == '/recrutement/candidats'
    assert all('password_hash' not in json.dumps(delta) for delta in payload['delta'])


def test_echec_reconciliation_annule_reellement_action(admin_client, monkeypatch):
    ids = _seed_navigation()
    monkeypatch.setitem(application.app.config, 'PRELOAD_MAX_BYTES', 100)
    response = admin_client.post(f"/recrutement/candidats/{ids['candidat_id']}/favori", headers=_headers(admin_client, action=True))
    assert response.status_code == 503
    assert response.get_json()['committed'] is False
    with application.db_cursor() as (_conn, cur):
        cur.execute('SELECT favori FROM recrutement_candidats WHERE id=%s', (ids['candidat_id'],))
        assert not cur.fetchone()['favori']


def test_levees_des_limites_et_transactions_restant_internes(app):
    with app.test_request_context('/', headers={'X-App-Snapshot-Action': '1'}):
        assert ACTION_ENV not in request.environ
        assert ENV_KEY not in request.environ
    assert application.app.config.get('WTF_CSRF_ENABLED') is False  # fixtures uniquement


@pytest.mark.parametrize('change', ['role', 'inactive', 'revoked', 'version'])
def test_action_apres_retrait_de_droits_refuse_et_invalide_la_copie(admin_client, change):
    ids = _seed_navigation()
    headers = _headers(admin_client, action=True)
    with admin_client.session_transaction() as state:
        sid = state.get('sid')
    with application.db_cursor(commit=True) as (_conn, cur):
        if change == 'role':
            cur.execute("UPDATE users SET role='employe' WHERE id=1")
        elif change == 'inactive':
            cur.execute('UPDATE users SET actif=FALSE WHERE id=1')
        elif change == 'revoked':
            assert sid
            cur.execute('UPDATE sessions_actives SET revoked_at=CURRENT_TIMESTAMP WHERE sid=%s', (sid,))
    if change == 'version':
        headers['X-App-Version'] = 'version-ancienne'
    response = admin_client.post(f"/recrutement/candidats/{ids['candidat_id']}/favori", headers=headers)
    payload = response.get_json()
    assert response.status_code == 409, response.data
    assert payload['committed'] is False and payload['invalidated'] is True
    assert response.headers['Cache-Control'] == 'private, no-store'
    with application.db_cursor() as (_conn, cur):
        cur.execute('SELECT favori FROM recrutement_candidats WHERE id=%s', (ids['candidat_id'],))
        assert not cur.fetchone()['favori']


def test_avatar_absent_est_incorpore_et_recu_contient_uniquement_ses_valeurs_permises(admin_client):
    _seed_navigation()
    with application.db_cursor(commit=True) as (_conn, cur):
        cur.execute("UPDATE users SET photo='snapshot-avatar-perdu.png' WHERE id=1")
    try:
        frames, pages = _build(admin_client)
        asset = next(frame for frame in frames if frame['type'] == 'asset' and frame['url'] == '/avatar/snapshot-avatar-perdu.png')
        assert asset['data'].startswith('data:image/png;base64,')
        assert pages['/']['user']['photo'] == 'snapshot-avatar-perdu.png'
        spec = pages['/employes/1/fiche-de-paie/apercu']['snapshot']
        assert spec['kind'] == 'payslip'
        assert spec['defaults']['devise'] == 'Ariary'
        assert set(spec['defaults']) == {'entreprise', 'titre', 'periode', 'montant', 'mode_paiement',
                                        'lieu', 'date_paiement', 'signature_1', 'signature_2', 'devise'}
    finally:
        with application.db_cursor(commit=True) as (_conn, cur):
            cur.execute('UPDATE users SET photo=NULL WHERE id=1')


def test_index_complet_identites_stables_et_destinations_exclusives_a_la_recherche(admin_client):
    ids = _seed_navigation()
    with application.db_cursor(commit=True) as (_conn, cur):
        cur.execute("""INSERT INTO employes(nom,prenom,poste,departement,telephone)
                       VALUES ('SNAP-INDEX','Téléphone','Test','Informatique','0341239876')
                       RETURNING id""")
        employee_id = cur.fetchone()['id']
        cur.execute("UPDATE materiels SET description='SNAP-DESCRIPTION-INDEX' WHERE id=%s", (ids['materiel'],))
        cur.execute("""INSERT INTO documents(employe_id,titre,nom_fichier,chemin_fichier)
                       SELECT 1,'SNAP-INDEX-'||g,'index.txt','index.txt' FROM generate_series(1,3) g""")
    frames, pages = _build(admin_client)
    groups = next(frame['payload']['groupes'] for frame in frames if frame['type'] == 'search')
    for group in groups:
        if group['categorie'] != 'page':
            result_ids = [item['id'] for item in group['resultats']]
            assert len(result_ids) == len(set(result_ids)), group['categorie']
    employees = next(group for group in groups if group['categorie'] == 'employe')
    assert '0341239876' in next(item['_search'] for item in employees['resultats'] if item['id'] == employee_id)
    materials = next(group for group in groups if group['categorie'] == 'materiel')
    assert 'SNAP-DESCRIPTION-INDEX' in next(item['_search'] for item in materials['resultats'] if item['id'] == ids['materiel'])
    documents = next(group for group in groups if group['categorie'] == 'document')
    assert len([item for item in documents['resultats'] if item['titre'].startswith('SNAP-INDEX-')]) == 3
    aliases = {frame['url']: frame['target'] for frame in frames if frame['type'] == 'alias'}
    assert aliases[f"/departements/{ids['departement']}/materiels"] == f"/materiels?departement={ids['departement']}"
    assert aliases['/employes/add'] == '/employes'
    assert '/materiels' in pages


def test_export_pdf_paie_reste_une_demande_serveur_explicite_valide(admin_client):
    response = admin_client.get('/employes/1/fiche-de-paie/pdf?montant=400000&titre=INDEMNITE&date_paiement=2026-10-31')
    assert response.status_code == 200
    assert response.mimetype == 'application/pdf'
    assert response.data.startswith(b'%PDF-')
    assert len(response.data) > 1000
    assert '.pdf' in response.headers['Content-Disposition']
    assert 'X-App-Snapshot' not in response.headers


def test_journal_du_flux_complet_et_de_la_fermeture_anticipee(admin_client, caplog):
    import logging
    caplog.set_level(logging.INFO, logger=application.app.logger.name)
    headers = _headers(admin_client)
    _build(admin_client, headers)
    assert any('résultat=termine phase=finalisation' in rec.getMessage() for rec in caplog.records)
    caplog.clear()
    response = admin_client.get('/', headers=headers, buffered=False)
    assert json.loads(next(iter(response.response)))['type'] == 'begin'
    response.close()
    assert any('résultat=interrompu' in rec.getMessage() for rec in caplog.records)
