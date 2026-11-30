"""Contexte INTERNE de lecture, jamais activable par un en-tête HTTP client.

Le navigateur reçoit uniquement les représentations déjà filtrées par les vues.
La construction est une lecture PostgreSQL répétable ; elle ne doit ni marquer
les conversations lues, ni générer des audits de consultation ou des soldes.
"""
from flask import has_request_context, request

ENV_KEY = 'teamsphere.prechargement'


def contexte_prechargement():
    return request.environ.get(ENV_KEY) if has_request_context() else None


def en_prechargement():
    return bool(contexte_prechargement())


def taille_prechargement(taille_normale):
    # Valeur positive SQL bigint, bien supérieure à tout ensemble représentable
    # par le budget de réponse. Jamais de première page silencieusement tronquée.
    return 2**62 if en_prechargement() else taille_normale
