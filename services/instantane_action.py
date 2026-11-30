"""Réconciliation d'une action, sans incorporer les écritures d'autres sessions.

Une action AJAX et ses rendus AVANT/APRÈS partagent UNE transaction PostgreSQL
REPEATABLE READ. La différence ne peut donc contenir que ses propres écritures.
Les connexions métier sont des façades locales à la requête : commit différé
jusqu'à la construction complète du delta ; aucun état partagé entre workers.
"""
import json

from flask import g, jsonify, request, session
from flask_wtf.csrf import generate_csrf

ACTION_ENV = 'teamsphere.instantane.action'


class CurseurPartage:
    def __init__(self, cursor, state, readonly):
        self._cursor, self._state, self._readonly = cursor, state, readonly

    def execute(self, sql, params=None):
        statement = str(sql).lstrip().upper()
        if self._readonly and not (statement.startswith('SELECT') or statement.startswith('SET TIMEZONE')):
            self._state['failed'] = True
            raise RuntimeError('Une écriture a été refusée pendant un rendu de lecture.')
        try:
            self._cursor.execute(sql, params)
        except Exception:
            if self._readonly:
                self._state['failed'] = True
            raise
        return self

    def executemany(self, sql, params):
        if self._readonly:
            self._state['failed'] = True
            raise RuntimeError('executemany interdit dans un rendu de lecture.')
        return self._cursor.executemany(sql, params)

    def __getattr__(self, name):
        return getattr(self._cursor, name)

    def __iter__(self):
        return iter(self._cursor)

    def __enter__(self):
        return self

    def __exit__(self, *_exception):
        self._cursor.close()


class ConnexionPartagee:
    """N'emprunte jamais une connexion en dehors de cette requête."""
    def __init__(self, state, readonly=False):
        self._state, self._readonly = state, readonly

    def cursor(self, *args, **kwargs):
        return CurseurPartage(self._state['connection'].cursor(*args, **kwargs), self._state, self._readonly)

    def commit(self):
        # Le véritable commit est unique, dans finaliser_action.
        return None

    def close(self):
        return None

    def rollback(self):
        # abort(403/404) peut sortir d'un db_cursor en lecture sans erreur SQL.
        # Ne pas invalider le snapshot pour ce refus d'accès attendu. Les
        # véritables erreurs de SELECT ont déjà marqué l'état dans le curseur.
        if self._readonly and not self._state['failed']:
            return None
        # Une erreur métier SQL ne doit pas être masquée par une réponse 200.
        self._state['failed'] = True
        self._state['connection'].rollback()

    def __getattr__(self, name):
        return getattr(self._state['connection'], name)


def connexion_action(readonly=False):
    state = request.environ.get(ACTION_ENV)
    return ConnexionPartagee(state, readonly) if state else None


def _inventaire(app, state):
    from services.navigation import READ_ENDPOINTS
    from services.prechargement import creer_reponse_prechargement
    response = creer_reponse_prechargement(
        app, state['version'], state['identity'], READ_ENDPOINTS, None,
        connection=ConnexionPartagee(state, readonly=True), csrf=state['csrf'])
    try:
        frames = [json.loads(line) for line in response.get_data().splitlines() if line.strip()]
    finally:
        response.close()
    if not frames or frames[-1]['type'] != 'complete' or state['failed']:
        raise RuntimeError('Impossible de préparer la mise à jour locale ; action annulée.')
    result = {'page': {}, 'html': {}, 'asset': {}, 'alias': {}, 'search': {}}
    for frame in frames:
        kind = frame['type']
        if kind == 'search':
            result[kind]['index'] = frame['payload']
        elif kind in ('page', 'html', 'asset', 'alias'):
            result[kind][frame['url']] = frame.get('payload', frame.get('html', frame.get('target', frame)))
    return result


def preparer_action(app, get_db, version, identity):
    conn = get_db()
    conn.rollback()
    conn.set_session(readonly=False, isolation_level='REPEATABLE READ')
    state = {'connection': conn, 'version': version, 'identity': identity,
             'failed': False, 'finished': False, 'csrf': generate_csrf()}
    request.environ[ACTION_ENV] = state
    try:
        # Une session peut être révoquée pendant que sa copie reste ouverte.
        # La revalider AVANT les inventaires, dans le snapshot de l'action.
        with conn.cursor() as cur:
            cur.execute("""SELECT u.role, u.actif,
                     NOT EXISTS(SELECT 1 FROM sessions_actives s
                         WHERE s.sid=%s AND s.revoked_at IS NOT NULL) AS session_valide
                   FROM users u WHERE u.id=%s""", (session.get('sid'), session.get('user_id')))
            account = cur.fetchone()
        if (not account or not account[1] or not account[2]
                or f"{session.get('user_id', '')}:{account[0]}" != identity):
            conn.rollback()
            conn.close()
            state['finished'] = True
            return jsonify({'snapshotAction': True, 'committed': False, 'invalidated': True,
                            'message': 'Votre session ou vos droits ont changé. Actualisez pour continuer.'}), 409
        # Revalider la portée dans la transaction de l'action, pas avec le
        # cache d'une lecture faite juste avant son ouverture.
        g.pop('department_scope', None)
        for guard in app.before_request_funcs.get(None, ()):
            if guard.__name__ in ('enforce_department_resource_scope', 'enforce_role_acl'):
                denied = guard()
                if denied is not None or f"{session.get('user_id', '')}:{session.get('role', '')}" != identity:
                    conn.rollback()
                    conn.close()
                    state['finished'] = True
                    return jsonify({'snapshotAction': True, 'committed': False, 'invalidated': True,
                                    'message': 'Droits ou rattachement modifiés : actualisez la page.'}), 409
        state['before'] = _inventaire(app, state)
    except Exception:
        conn.rollback()
        conn.close()
        state['finished'] = True
        app.logger.exception('Action non commencée : préparation de l’instantané impossible')
        return jsonify({'snapshotAction': True, 'committed': False,
                        'message': 'Le formulaire n’a pas été enregistré : préparation impossible. Actualisez puis réessayez.'}), 503
    return None


def finaliser_action(app, response):
    state = request.environ.get(ACTION_ENV)
    if not state or state['finished'] or request.environ.get('teamsphere.instantane.child'):
        return response
    conn = state['connection']
    try:
        target = response.headers.get('X-Redirect-To') or response.headers.get('Location')
        body = response.get_data(as_text=True) if response.mimetype == 'text/html' else None
        flashes = session.pop('_flashes', [])
        if state['failed'] or response.status_code >= 400:
            conn.rollback()
            return jsonify({'snapshotAction': True, 'committed': False, 'target': target,
                            'html': body, 'flashes': flashes,
                            'message': 'Action non enregistrée. Vérifiez les informations ou actualisez les données.'}), response.status_code if response.status_code >= 400 else 409
        with conn.cursor() as cur:
            cur.execute('SELECT role, actif FROM users WHERE id=%s', (session.get('user_id'),))
            account = cur.fetchone()
        invalidated = not account or not account[1] or f"{session.get('user_id', '')}:{account[0]}" != state['identity']
        changes = []
        if not invalidated:
            after = _inventaire(app, state)
            before = state.pop('before')
            for kind in before:
                for key in sorted(before[kind].keys() | after[kind].keys()):
                    old, new = before[kind].get(key), after[kind].get(key)
                    if old != new:
                        changes.append({'kind': kind, 'key': key, 'before': old, 'after': new})
        if state['failed']:
            raise RuntimeError('Une lecture a échoué : annulation de la transaction.')
        conn.commit()
        return jsonify({'snapshotAction': True, 'committed': True,
                        'identity': state['identity'], 'version': state['version'],
                        'invalidated': invalidated, 'target': target,
                        'html': body if not target else None, 'flashes': flashes,
                        'csrf': state['csrf'], 'delta': changes})
    except Exception:
        conn.rollback()
        app.logger.exception('Action annulée pendant la réconciliation privée')
        return jsonify({'snapshotAction': True, 'committed': False,
                        'message': 'L’action a été annulée : sa mise à jour locale n’a pas pu être préparée. Actualisez avant de réessayer.'}), 503
    finally:
        state['finished'] = True
        conn.close()


def terminer_action(_error=None):
    state = request.environ.get(ACTION_ENV)
    if state and not state['finished'] and not request.environ.get('teamsphere.instantane.child'):
        state['finished'] = True
        state['connection'].rollback()
        state['connection'].close()
