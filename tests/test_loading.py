"""Régressions d'intégration du chargement, sans dépendance front-end."""
from html.parser import HTMLParser
from pathlib import Path
import re


ROOT = Path(__file__).resolve().parents[1]


class Links(HTMLParser):
    def __init__(self, html):
        super().__init__()
        self.links = []
        self.feed(html)

    def handle_starttag(self, tag, attrs):
        if tag == 'a':
            self.links.append(dict(attrs))


def test_login_inclut_un_seul_indicateur_local_et_accessible(client):
    response = client.get('/login')
    assert response.status_code == 200
    html = response.get_data(as_text=True)
    assert html.count('id="appLoading"') == 1
    assert html.count('id="appLoadingStatus"') == 1
    assert 'role="progressbar"' in html
    assert 'aria-label="Chargement en cours" hidden' in html
    assert 'aria-live="polite" aria-atomic="true"' in html
    assert '/static/loading.css' in html
    assert '/static/loading.js' in html


def test_navigation_et_exports_ne_sont_pas_confondus(admin_client):
    response = admin_client.get('/self-service')
    assert response.status_code == 200
    links = Links(response.get_data(as_text=True)).links
    exports = [a for a in links if a.get('href', '').startswith('/export/')]
    assert exports
    assert all('data-no-loading' in a for a in exports)
    audit = [a for a in links if a.get('href') == '/audit']
    assert audit
    assert all('data-no-loading' not in a for a in audit)


def test_chargement_sans_cdn_et_mouvement_reduit(client):
    for name in ('loading.js', 'loading.css'):
        response = client.get('/static/' + name)
        assert response.status_code == 200
        source = response.get_data(as_text=True)
        assert 'https://' not in source and 'http://' not in source
    css = (ROOT / 'static/loading.css').read_text(encoding='utf-8')
    assert 'prefers-reduced-motion: reduce' in css
    assert 'animation: none' in css
    assert 'pointer-events: none' in css
    assert '@media print' in css


def test_les_telechargements_existants_sont_exclus_explicitement():
    endpoints = (
        'export_presences_', 'export_conges_', 'rapports_parc.export_',
        'audit_export_excel', 'documents.download_document',
        'absence_justifications.telecharger_justificatif',
        'messagerie.messagerie_piece_jointe', 'parc.telecharger_facture',
        'recrutement.candidat_fichier', 'fiches_paie.pdf',
    )
    count = 0
    for template in (ROOT / 'templates').rglob('*.html'):
        for tag in re.findall(r'<a\b[^>]*>', template.read_text(encoding='utf-8')):
            calls = re.findall(r"url_for\(['\"]([^'\"]+)", tag)
            if any(endpoint.startswith(prefix) for endpoint in calls for prefix in endpoints):
                assert 'data-no-loading' in tag, str(template)
                count += 1
    assert count >= 20


def test_les_soumissions_programmatiques_emettent_submit():
    for name in ('base.html', 'objectifs/objectifs_liste.html', 'soldes_conges.html'):
        source = (ROOT / 'templates' / name).read_text(encoding='utf-8')
        assert '.submit()' not in source
        assert '.requestSubmit()' in source


def test_le_polling_du_badge_reste_silencieux():
    source = (ROOT / 'static/activity-panel.js').read_text(encoding='utf-8')
    polling = source.split('async function refreshMessageBadge()', 1)[1].split('function normalize', 1)[0]
    assert 'await fetch(' in polling
    assert 'AppLoading' not in polling


def test_indicateur_unique_barre_sous_la_navbar_et_sans_modal(client):
    response = client.get('/login')
    html = response.get_data(as_text=True)
    assert html.count('id="appLoading"') == 1
    # Plus aucune modale : la barre fait tout l'indicateur visuel.
    assert '<dialog' not in html
    assert 'app-loading-overlay' not in html
    bar = re.search(r'<div id="appLoading"[^>]*>', html).group(0)
    assert 'role="progressbar"' in bar
    assert 'aria-label="Chargement en cours"' in bar
    # Masquée sans JavaScript, et sans aucune donnée à annoncer.
    assert ' hidden' in bar
    # La barre vit dans la navbar : elle suit donc sa hauteur réelle.
    navbar = html.index('<nav class="navbar">')
    assert html.index('id="appLoading"') > navbar
    assert html.index('</nav>', navbar) > html.index('id="appLoading"')
    # Une seule couche de blocage, masquée par défaut, invisible pour les lecteurs d'écran.
    assert html.count('id="appLoadingBlocker"') == 1
    blocker = re.search(r'<div id="appLoadingBlocker"[^>]*>', html).group(0)
    assert 'aria-hidden="true"' in blocker
    assert ' hidden' in blocker


def test_barre_progressive_sous_la_navbar_et_blocage_sans_modale():
    css = (ROOT / 'static/loading.css').read_text(encoding='utf-8')
    js = (ROOT / 'static/loading.js').read_text(encoding='utf-8')
    # Barre positionnée sous la navbar, sans valeur de hauteur codée en dur.
    assert 'inset: 100% 0 auto 0' in css
    assert 'pointer-events: none' in css
    # Blocage : couche transparente au-dessus de tout, défilement gelé,
    # sous-arbre rendu inerte.
    assert '.app-loading-blocker' in css
    assert 'z-index: 6000' in css
    assert 'cursor: progress' in css
    assert 'overflow: hidden !important' in css
    assert 'touch-action: none' in css
    assert 'blocker.hidden = false' in js
    assert 'node.inert = true' in js
    assert 'node.inert = false' in js
    assert 'app-loading-active' in js
    # Toujours aucune modale native.
    assert '.app-loading-overlay' not in css
    assert '::backdrop' not in css
    assert 'showModal' not in js
    # Le garde-fou de navigation subsiste.
    assert 'NAVIGATION_TIMEOUT' in js and '30000' in js


def test_interactions_interceptees_en_capture_et_raccourcis_preserves():
    js = (ROOT / 'static/loading.js').read_text(encoding='utf-8')
    assert 'function blockInteraction(event)' in js
    assert "capture: true, passive: false" in js
    assert 'event.stopImmediatePropagation()' in js
    for type in ('click', 'wheel', 'touchmove', 'keydown', 'submit'):
        assert "'" + type + "'" in js, type
    # Les raccourcis du navigateur (Ctrl/Meta/Alt, touches de fonction) restent permis.
    assert '!event.ctrlKey && !event.metaKey && !event.altKey' in js
    assert '/^F\\d+$/' in js
    # Les deux familles d'attente déclenchent le blocage commun.
    assert 'if (busy()) block();' in js
    assert 'else unblock();' in js


def test_le_focus_est_restaure_apres_la_liberation():
    js = (ROOT / 'static/loading.js').read_text(encoding='utf-8')
    assert 'function restoreFocus()' in js
    assert 'previousFocus' in js
    assert "target.focus({preventScroll: true})" in js
    # Les surfaces ouvertes (popup, confirmation, panneau) retrouvent un focus utile.
    assert '#formModal.show' in js
    assert '#genericConfirmModal.show, #deleteModal.show' in js
    assert 'input[type="password"][aria-invalid="true"]' in js


def test_attente_dans_le_bouton_comme_sur_la_connexion():
    css = (ROOT / 'static/loading.css').read_text(encoding='utf-8')
    js = (ROOT / 'static/loading.js').read_text(encoding='utf-8')
    assert '.app-loading-spinner' in css
    assert '@keyframes app-loading-spin' in css
    assert 'aria-busy' in js
    assert "classList.add('app-loading-spinner')" in js
    # Le bouton déclencheur reçoit l'attente, la barre reste éteinte.
    assert 'startNavigation({button})' in js
    login = (ROOT / 'templates/login.html').read_text(encoding='utf-8')
    register = (ROOT / 'templates/register.html').read_text(encoding='utf-8')
    # Les boutons qui gèrent déjà leur propre spinner ne reçoivent pas de second
    # indicateur, mais leur soumission bloque quand même la page.
    assert 'data-loading-self' in login and 'data-loading-self' in register
    assert 'data-loading-self' in js
    assert 'silentTokens' in js
    assert 'startNavigation({button})' in js


def test_appelants_explicites_designent_leur_bouton():
    base = (ROOT / 'templates/base.html').read_text(encoding='utf-8')
    assert 'window.AppLoading.start({button: btn})' in base
    # Plus de libellé remplacé à la main : le spinner du bouton suffit.
    assert "btn.textContent = 'Enregistrement…'" not in base
    instantane = (ROOT / 'static/instantane.js').read_text(encoding='utf-8')
    assert 'window.AppLoading.start({button: trigger})' in instantane
    assert '{body: data, button}' in instantane
    panel = (ROOT / 'static/activity-panel.js').read_text(encoding='utf-8')
    assert 'window.AppLoading.start({button})' in panel


def test_les_fragments_ajax_n_ajoutent_pas_de_deuxieme_indicateur(admin_client):
    for url in ('/departements/add?modal=1', '/notifications?panel=1'):
        response = admin_client.get(url)
        assert response.status_code == 200
        assert b'id="appLoading"' not in response.data
        assert b'id="appLoadingBlocker"' not in response.data
