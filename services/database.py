"""Accès PostgreSQL communs, indépendants des Blueprints."""

from contextlib import contextmanager

import psycopg2
from psycopg2.extras import RealDictCursor

from services.prechargement_contexte import contexte_prechargement


def creer_acces_postgres(database_url):
    def get_db():
        from flask import has_request_context
        if has_request_context():
            from services.instantane_action import connexion_action
            shared = connexion_action(readonly=bool(contexte_prechargement()))
            if shared is not None:
                return shared
        conn = psycopg2.connect(database_url)
        contexte = contexte_prechargement()
        if contexte:
            conn.set_session(readonly=True, isolation_level='REPEATABLE READ')
        with conn.cursor() as cur:
            if contexte and contexte.get('snapshot'):
                cur.execute('SET TRANSACTION SNAPSHOT %s', (contexte['snapshot'],))
            cur.execute("SET timezone TO 'Indian/Antananarivo'")
        return conn

    def get_cursor(conn):
        return conn.cursor(cursor_factory=RealDictCursor)

    @contextmanager
    def db_cursor(commit=False):
        """Fournit ``(connexion, curseur)`` et ferme toujours les ressources."""
        conn = get_db()
        cur = get_cursor(conn)
        try:
            yield conn, cur
            if commit:
                conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            cur.close()
            conn.close()

    return get_db, db_cursor, get_cursor
