"""Lecture des soldes : calcul sans écriture dans l’instantané privé."""
from datetime import datetime

from services.common import calculer_jours_acquis_prorata
from services.prechargement_contexte import en_prechargement


def lire_solde_conges(db_cursor, logger, employe_id, annee=None):
    """Retourne le solde de congés d'un employé (jours acquis, utilisés, restants)"""
    if annee is None:
        annee = datetime.now().year
    if en_prechargement():
        # Même résultat, calcul pur : ne pas créer de ligne en préchargeant.
        with db_cursor() as (_conn, cur):
            cur.execute("""SELECT e.date_embauche, s.jours_acquis, s.jours_acquis_manuel,
                    (SELECT COALESCE(SUM(c.nombre_jours),0) FROM conges c
                      WHERE c.employe_id=e.id AND c.statut='approuvé'
                        AND c.type_conge='congé payé'
                        AND EXTRACT(YEAR FROM c.date_debut)=%s) AS utilises
                  FROM employes e LEFT JOIN soldes_conges s
                    ON s.employe_id=e.id AND s.annee=%s WHERE e.id=%s""",
                        (annee, annee, employe_id))
            ligne = cur.fetchone() or {}
        manuel = bool(ligne.get('jours_acquis_manuel'))
        acquis = float(ligne.get('jours_acquis') or 0) if manuel else float(
            calculer_jours_acquis_prorata(ligne.get('date_embauche'), annee))
        utilises = float(ligne.get('utilises') or 0)
        return {'jours_acquis': acquis, 'jours_utilises': utilises,
                'jours_restants': round(acquis-utilises, 1),
                'jours_acquis_manuel': manuel, 'annee': annee}
    try:
        with db_cursor(commit=True) as (conn, cur):
            cur.execute("""
                SELECT * FROM soldes_conges
                WHERE employe_id = %s AND annee = %s
            """, (employe_id, annee))
            solde = cur.fetchone()

            if not solde:
                cur.execute("SELECT date_embauche FROM employes WHERE id = %s", (employe_id,))
                emp_row = cur.fetchone()
                acquis_initial = calculer_jours_acquis_prorata(
                    emp_row.get('date_embauche') if emp_row else None, annee
                )
                cur.execute("""
                    INSERT INTO soldes_conges (employe_id, annee, jours_acquis, jours_utilises)
                    VALUES (%s, %s, %s, 0)
                    RETURNING *
                """, (employe_id, annee, acquis_initial))
                solde = cur.fetchone()

            acquis = float(solde.get('jours_acquis') or 25)
            utilises = float(solde.get('jours_utilises') or 0)
            return {
                'jours_acquis': acquis,
                'jours_utilises': utilises,
                'jours_restants': round(acquis - utilises, 1),
                'jours_acquis_manuel': bool(solde.get('jours_acquis_manuel')),
                'annee': annee
            }
    except Exception as e:
        logger.error("Erreur get_solde_conges: %s", e, exc_info=True)
        return {'jours_acquis': 25, 'jours_utilises': 0, 'jours_restants': 25,
                'jours_acquis_manuel': False, 'annee': annee}
