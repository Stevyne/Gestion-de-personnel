/* Instantané privé en mémoire, publié atomiquement après le préchargement. */
(() => {
    'use strict';
    let config;
    try { config = JSON.parse(document.getElementById('appNavigationConfig')?.textContent || '{}'); } catch (_error) { return; }
    const enabled = Boolean(config.enabled && config.preload);
    let bundle = null, loading = false, ready = false, controller = null, lastError = null;
    let readiness = Promise.resolve();
    let sequence = 0;
    const query = window.AppSnapshotQuery;
    const local = value => {
        const url = new URL(value, window.location.href);
        if (url.origin !== window.location.origin || url.username || url.password) throw new Error('URL extérieure à l’instantané.');
        return url;
    };
    const parse = html => { const template = document.createElement('template'); template.innerHTML = html; return template.content; };
    const serialize = fragment => { const template = document.createElement('template'); template.content.append(fragment); return template.innerHTML; };
    const children = (root, selector) => Array.from(root.querySelectorAll(selector.startsWith('>') ? ':scope ' + selector : selector));
    function status(message) {
        const output = document.getElementById('appLoadingStatus');
        if (output) output.textContent = message;
    }
    function controls(root, params, pathname) {
        root.querySelectorAll('form').forEach(form => {
            if ((form.getAttribute('method') || 'get').toLowerCase() !== 'get') return;
            for (const input of form.querySelectorAll('input[name],select[name],textarea[name]')) {
                if (input.name === 'csrf_token' || (input.type === 'hidden' && input.name.startsWith('sec_'))) continue;
                const value = params.get(input.name);
                if (value === null) continue;
                if (input.type === 'checkbox' || input.type === 'radio') input.toggleAttribute('checked', value === input.value);
                else if (input.tagName === 'SELECT') [...input.options].forEach(option => option.toggleAttribute('selected', option.value === value));
                else if (input.tagName === 'TEXTAREA') input.textContent = value;
                else input.setAttribute('value', value);
            }
        });
        root.querySelectorAll('input[name="retour"]').forEach(input => { input.setAttribute('value', pathname + (params.size ? '?' + params : '')); });
        for (const link of root.querySelectorAll('.rc-tabs a[href]')) {
            const target = new URL(link.getAttribute('href'), new URL(pathname, window.location.origin));
            link.classList.toggle('active', (target.searchParams.get('statut') || '') === (params.get('statut') || ''));
        }
        const filter = root.querySelector('.filters-form');
        if (filter && (params.get('search') || params.get('departement')) && ![...filter.querySelectorAll('a')].some(link => link.textContent.includes('Réinitialiser'))) {
            const reset = document.createElement('a'); reset.className = 'btn btn-secondary'; reset.href = pathname; reset.textContent = 'Réinitialiser';
            (filter.querySelector('.filter-actions') || filter).append(reset);
        }
        const search = root.querySelector('#objSearch');
        if (search) search.setAttribute('value', params.get('q') || '');
        const clear = root.querySelector('#objSearchClear');
        if (clear) clear.hidden = !params.get('q');
    }
    function resource(value, resources) {
        return resources.get(local(value).pathname);
    }
    function decorate(html, resources, base) {
        const fragment = parse(html);
        for (const image of fragment.querySelectorAll('img[src]')) {
            if (/^(data:|blob:)/.test(image.getAttribute('src'))) continue;
            const url = new URL(image.getAttribute('src'), base);
            const item = resource(url.href, resources);
            if (!item?.data) throw new Error('Une image de page manque au préchargement : ' + url.pathname);
            image.src = item.data;
            image.removeAttribute('srcset');
        }
        for (const link of fragment.querySelectorAll('link[rel="stylesheet"][href]')) {
            const url = new URL(link.getAttribute('href'), base);
            const item = resource(url.href, resources);
            if (!item || typeof item.text !== 'string') throw new Error('Une feuille de style manque au préchargement.');
            const style = document.createElement('style');
            style.dataset.appResource = url.href;
            style.textContent = item.text;
            link.replaceWith(style);
        }
        return serialize(fragment);
    }
    function paintUser(user = {}) {
        document.querySelectorAll('.user-name, .user-menu-id > strong, .drawer-user-id > strong').forEach(node => { node.textContent = user.username || ''; });
        document.querySelectorAll('.user-role-text, .user-menu-id > .user-role, .drawer-user-id > .user-role').forEach(node => { node.textContent = user.roleLabel || ''; });
        const image = user.photo && bundle?.assets.get('/avatar/' + encodeURIComponent(user.photo))?.data;
        for (const node of document.querySelectorAll('.user-trigger > .user-avatar, .user-menu-head > .user-avatar, .drawer-user-card > .user-avatar')) {
            const avatar = document.createElement(image ? 'img' : 'span');
            avatar.className = 'user-avatar' + (node.classList.contains('lg') ? ' lg' : '') + (image ? ' user-avatar-img' : '');
            if (image) { avatar.src = image; avatar.alt = ''; }
            else avatar.textContent = (user.username || '').slice(0, 1).toUpperCase();
            node.replaceWith(avatar);
        }
    }
    function prepare(stage) {
        const models = new Map();
        for (const [key, payload] of stage.pages) {
            const base = new URL(key, window.location.origin).href;
            const main = parse(decorate(payload.main, stage.assets, base));
            const model = {payload: {...payload, styles: decorate(payload.styles, stage.assets, base)}, spec: payload.snapshot};
            const spec = model.spec;
            if (spec?.kind === 'list' && spec.records.length && spec.container) {
                const container = main.querySelector(spec.container);
                if (!container) throw new Error('Structure de liste absente : ' + key);
                const rows = children(container, spec.selector);
                if (rows.length !== spec.records.length) throw new Error('Liste incomplète : ' + key);
                model.rows = rows.map(row => row.outerHTML);
                model.empty = container.tagName === 'TBODY'
                    ? '<tr><td class="empty-state" colspan="' + Math.max(1, main.querySelectorAll('thead th').length) + '">Aucun résultat.</td></tr>'
                    : '<p class="rc-empty">Aucun résultat.</p>';
                container.replaceChildren();
            }
            model.source = serialize(main);
            models.set(key, model);
        }
        stage.models = models;
        stage.rawHtml = new Map(stage.html);
        for (const [key, html] of stage.html) stage.html.set(key, decorate(html, stage.assets, new URL(key, window.location.origin).href));
        return stage;
    }
    function pagination(root, container, result, url, enabledPagination) {
        root.querySelectorAll('[data-snapshot-pagination]').forEach(node => node.remove());
        if (!enabledPagination) return;
        const nav = document.createElement('nav');
        nav.dataset.snapshotPagination = '';
        nav.className = 'snapshot-pagination';
        nav.setAttribute('aria-label', 'Pagination locale');
        const label = document.createElement('span');
        label.setAttribute('role', 'status');
        label.textContent = result.total + ' résultat' + (result.total === 1 ? '' : 's') + ' — Page ' + result.page + ' sur ' + result.pages;
        nav.append(label);
        const numbers = new Set([1, result.pages, result.page - 1, result.page, result.page + 1]);
        let previous = 0;
        for (const page of [...numbers].filter(page => page >= 1 && page <= result.pages).sort((a, b) => a - b)) {
            if (previous && page - previous > 1) { const dots = document.createElement('span'); dots.textContent = '…'; nav.append(dots); }
            const link = document.createElement('a');
            const target = new URL(url);
            target.searchParams.set('page', String(page));
            link.href = target.pathname + target.search;
            link.className = 'btn btn-secondary'; link.textContent = String(page);
            if (page === result.page) link.setAttribute('aria-current', 'page');
            nav.append(link); previous = page;
        }
        const table = container.closest('table');
        (table?.parentElement || container).after(nav);
    }
    function reportCounts(root, records, spec) {
        if (spec.endpoint === 'objectifs.objectifs_liste') {
            const counts = {total: records.length, brouillon: 0, cours: 0, retard: 0, valider: 0};
            for (const {record} of records) {
                if (record.statut === 'brouillon') counts.brouillon++;
                if (record.statut === 'en_cours') { counts.cours++; if (record.date_echeance && record.date_echeance < spec.today) counts.retard++; }
                if (record.statut === 'atteint') counts.valider++;
            }
            for (const [name, count] of Object.entries(counts)) { const node = root.querySelector('.acc-' + name + ' .stat-value'); if (node) node.textContent = String(count); }
        }
        if (spec.endpoint === 'presences.historique') {
            const values = root.querySelectorAll('.stats-grid .stat-value');
            if (values.length >= 3) {
                values[0].textContent = String(records.length);
                const hours = records.reduce((sum, {record}) => {
                    if (!record.heure_arrivee || !record.heure_depart) return sum;
                    const minutes = time => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
                    return sum + Math.max(0, minutes(record.heure_depart) - minutes(record.heure_arrivee)) / 60;
                }, 0);
                values[1].textContent = hours.toFixed(1) + ' h';
                values[2].textContent = String(new Set(records.map(item => item.record.employe_id)).size);
            }
        }
        if (spec.endpoint === 'rapports') {
            const title = root.querySelector('h3');
            if (title) title.textContent = spec.reportType === 'presences'
                ? 'Résultats : Présences (' + records.length + ' enregistrements)'
                : 'Résultats : Congés (' + records.length + ' demandes — ' + records.reduce((sum, item) => sum + Number(item.record.nombre_jours || 0), 0) + ' jours)';
        }
    }
    function list(model, url) {
        const root = parse(model.source);
        const spec = model.spec;
        const result = query.select(spec.records, url.searchParams, spec);
        if (model.rows) {
            const container = root.querySelector(spec.container);
            container.innerHTML = result.rows.map(item => model.rows[item.index]).join('') || model.empty;
            pagination(root, container, result, url.href, Boolean(spec.perPage));
        } else if (spec.endpoint === 'competences.competences_liste') {
            const visible = new Set(result.rows.map(item => String(item.record.id)));
            for (const card of root.querySelectorAll('.skill-card')) {
                const match = new URL(card.getAttribute('href'), url).pathname.match(/\/competences\/(\d+)/);
                if (!match || !visible.has(match[1])) card.remove();
            }
            root.querySelectorAll('.skill-grid').forEach(grid => {
                const count = grid.closest('.skill-group')?.querySelector('.skill-group-count');
                if (count) count.textContent = String(grid.children.length);
                if (!grid.children.length) grid.closest('.skill-group')?.remove();
            });
            const archives = root.querySelector('a[href="/competences"], a[href="/competences?inactifs=1"]');
            if (archives) {
                const show = url.searchParams.get('inactifs') === '1';
                archives.href = show ? '/competences' : '/competences?inactifs=1';
                archives.textContent = show ? 'Masquer les archives' : 'Afficher les archives';
            }
            const count = root.querySelector('.rc-card-head .rc-muted'); if (count) count.textContent = result.total + ' compétence(s) référencée(s)';
            const empty = root.querySelector('#skillNoResult'); if (empty) empty.style.display = result.total ? 'none' : 'block';
        }
        let noObjective = root.querySelector('#objNoResult');
        if (!noObjective && spec.endpoint === 'objectifs.objectifs_liste' && spec.records.length) {
            noObjective = document.createElement('p'); noObjective.id = 'objNoResult'; noObjective.className = 'rc-empty';
            noObjective.textContent = 'Aucun objectif ne correspond à votre recherche.';
            root.querySelector('#objList')?.after(noObjective);
        }
        if (noObjective) { noObjective.style.display = result.total ? 'none' : 'block'; if (!result.total && spec.endpoint === 'objectifs.objectifs_liste') root.querySelector('#objList')?.replaceChildren(); }
        controls(root, url.searchParams, url.pathname);
        reportCounts(root, result.all, spec);
        return serialize(root);
    }
    function calendar(model, url) {
        const root = parse(model.source);
        const spec = model.spec;
        const wanted = url.searchParams.get('annee');
        const year = wanted && /^\d{1,4}$/.test(wanted) ? Number(wanted) : spec.year;
        const cards = root.querySelectorAll('.mois-card');
        let total = 0;
        for (let i = 0; i < cards.length; i++) {
            const month = spec.months[i];
            const nodes = Array.from(cards[i].querySelectorAll('.mois-conge'));
            const entries = month.records.map((record, index) => ({record, node: nodes[index]})).filter(item => Number(item.record.date_debut?.slice(0, 4)) === year);
            total += entries.reduce((sum, item) => sum + Number(item.record.nombre_jours || 0), 0);
            cards[i].querySelector('.mois-header').textContent = month.name + ' ' + year;
            const body = cards[i].querySelector('.mois-body');
            body.replaceChildren(...entries.map(item => item.node));
            if (!entries.length) { const empty = document.createElement('p'); empty.className = 'rc-muted'; empty.textContent = 'Aucun congé approuvé ce mois.'; body.append(empty); }
        }
        const subtitle = root.querySelector('.card-header .rc-muted');
        if (subtitle) subtitle.textContent = 'Congés approuvés — Année ' + year;
        const yearLinks = [...root.querySelectorAll('.card-header a')].filter(link => new URL(link.getAttribute('href'), url).pathname === '/calendrier-conges');
        yearLinks.forEach((link, index) => {
            const next = year + (index === 0 ? -1 : 1); link.href = '/calendrier-conges?annee=' + next; link.textContent = String(next);
        });
        const strong = root.querySelectorAll('.card > div > div > strong, .card > div:last-child > strong');
        strong.forEach(node => { node.textContent = String(total); });
        const banner = root.querySelector('.card > div:nth-child(2) > div > div');
        if (banner) { banner.replaceChildren(); const amount = document.createElement('strong'); amount.textContent = String(total); banner.append(amount, document.createTextNode(' jours de congés approuvés en ' + year)); }
        return serialize(root);
    }
    function balances(model, url) {
        const root = parse(model.source), spec = model.spec;
        const wanted = url.searchParams.get('annee');
        const year = /^\d{1,4}$/.test(wanted || '') && Number(wanted) > 0 ? Number(wanted) : Number(spec.today.slice(0, 4));
        const today = spec.today;
        const selection = root.querySelector('select[name="annee"]');
        if (selection && ![...selection.options].some(option => Number(option.value) === year)) {
            const option = document.createElement('option'); option.value = String(year); option.textContent = String(year); selection.append(option);
        }
        root.querySelectorAll('[name="annee"]').forEach(input => {
            if (input.tagName === 'SELECT') [...input.options].forEach(option => option.toggleAttribute('selected', Number(option.value) === year));
            else input.setAttribute('value', String(year));
        });
        for (const employee of spec.employes) {
            const row = root.querySelector('tr[data-snapshot-key="' + Number(employee.id) + '"]');
            if (!row) continue;
            const allocation = spec.allocations.find(item => Number(item.employe_id) === Number(employee.id) && Number(item.annee) === year);
            const usage = spec.usages.find(item => Number(item.employe_id) === Number(employee.id) && Number(item.annee) === year)?.jours || 0;
            const {manual, acquired, used, remaining} = query.balance(employee.date_embauche, year, today, allocation, usage);
            row.querySelector('input[name="jours_acquis"]')?.setAttribute('value', String(acquired));
            const badge = row.querySelector('td[data-label="Jours acquis"] > .badge');
            if (badge) {
                badge.style.background = manual ? '#e0e7ff' : '#dcfce7'; badge.style.color = manual ? '#3730a3' : '#166534';
                badge.title = manual ? 'Valeur fixée manuellement' : 'Calculé automatiquement (~2,08 j/mois)';
                window.AppIcons?.withText(badge, manual ? 'lock' : 'refresh', manual ? 'Manuel' : 'Auto');
            }
            const usedCell = row.querySelector('[data-label="Jours utilisés"]'); if (usedCell) usedCell.textContent = used + ' j';
            const left = row.querySelector('[data-label="Jours restants"] .badge');
            if (left) { left.textContent = remaining + ' j'; left.style.background = remaining < 0 ? '#fee2e2' : remaining <= 5 ? '#fef9c3' : '#dcfce7'; left.style.color = remaining < 0 ? '#991b1b' : remaining <= 5 ? '#854d0e' : '#166534'; }
        }
        return serialize(root);
    }
    function searchPage(model, url) {
        const root = parse(model.source);
        const data = query.search(bundle.search, url.searchParams.get('q') || '', Number.MAX_SAFE_INTEGER);
        const input = root.querySelector('input[name="q"]'); if (input) input.setAttribute('value', data.terme);
        root.querySelector('[data-snapshot-search-results]')?.remove();
        // Le squelette initial ne contient pas de résultat ; seules des valeurs
        // textuelles/URLs de l'index serveur autorisé sont ajoutées ici.
        const results = document.createElement('section'); results.dataset.snapshotSearchResults = '';
        const summary = document.createElement('p'); summary.setAttribute('role', 'status'); summary.textContent = data.total + ' résultat(s) pour « ' + data.terme + ' »'; results.append(summary);
        for (const group of data.groupes) {
            const heading = document.createElement('h2'); heading.textContent = group.libelle + ' (' + group.total + ')'; results.append(heading);
            const items = document.createElement('div'); items.className = 'snapshot-search-results';
            for (const item of group.resultats) {
                const link = document.createElement('a'); link.className = 'card'; link.href = local(item.url).href;
                const title = document.createElement('strong'); title.textContent = item.titre;
                const sub = document.createElement('span'); sub.textContent = item.sous_titre || '';
                link.append(title, sub); items.append(link);
            }
            results.append(items);
        }
        root.querySelector('.recherche-vide')?.remove();
        root.querySelector('.recherche-wrap').append(results);
        return serialize(root);
    }
    function resolve(value) {
        if (!ready || !bundle) throw new Error(lastError || 'Le chargement initial n’est pas terminé.');
        const url = local(value);
        let key = query.key(url, window.location.href);
        const visited = new Set();
        while (bundle.aliases.has(key)) {
            if (visited.has(key)) throw new Error('Redirection locale circulaire.');
            visited.add(key);
            const target = new URL(bundle.aliases.get(key), window.location.origin);
            url.pathname = target.pathname; url.search = target.search;
            key = query.key(url, window.location.href);
        }
        const model = bundle.models.get(key);
        if (!model) throw new Error('Cette fiche n’appartient pas à l’instantané chargé. Utilisez Actualiser, pas un chargement caché.');
        let main = model.source;
        if (model.spec?.kind === 'list') main = list(model, url);
        else if (model.spec?.kind === 'calendar') main = calendar(model, url);
        else if (model.spec?.kind === 'balances') main = balances(model, url);
        else if (model.spec?.kind === 'payslip') main = window.AppSnapshotPayslip.render(model.source, model.spec.defaults, url);
        else if (model.payload.endpoint === 'fiches_paie.fiche_de_paie') {
            const root = parse(model.source); controls(root, url.searchParams, url.pathname); main = serialize(root);
        } else if (model.payload.endpoint === 'recherche.recherche_page') main = searchPage(model, url);
        return {payload: {...model.payload, main, url: url.pathname + url.search}, url: url.href};
    }
    function asResponse(body, url, type = 'text/html') {
        const response = new Response(body, {status: 200, headers: {'Content-Type': type, 'Cache-Control': 'private, no-store'}});
        Object.defineProperty(response, 'url', {value: url});
        return response;
    }
    async function read(value, options = {}) {
        if (!enabled || (options.method || 'GET').toUpperCase() !== 'GET') return window.fetch(value, options);
        await readiness;
        if (options.signal?.aborted) throw new DOMException('Annulé', 'AbortError');
        if (!ready) throw new Error(lastError || 'Instantané indisponible.');
        const url = local(value);
        if (url.pathname === '/api/recherche') return asResponse(JSON.stringify(query.search(bundle.search, url.searchParams.get('q') || '')), url.href, 'application/json');
        if (url.pathname === '/messages/non-lus') return asResponse(JSON.stringify({count: bundle.badges?.messages || 0}), url.href, 'application/json');
        if (url.searchParams.has('modal') || url.searchParams.has('panel')) {
            const mode = url.searchParams.has('panel') ? 'panel' : 'modal';
            const key = query.key(url, window.location.href);
            const cacheKey = key + (key.includes('?') ? '&' : '?') + mode + '=1';
            const html = bundle.html.get(cacheKey);
            if (html === undefined) throw new Error('Fragment non préchargé ; actualisation nécessaire.');
            return asResponse(html, url.href);
        }
        const result = resolve(url.href);
        return asResponse(result.payload.main, result.url);
    }
    function errorBox(error) {
        document.getElementById('appSnapshotError')?.remove();
        const section = document.createElement('section'); section.id = 'appSnapshotError'; section.className = 'navigation-error'; section.setAttribute('role', 'alert');
        const message = document.createElement('p'); message.textContent = 'Le préchargement complet n’a pas abouti. Aucune copie partielle n’est utilisée. ' + (error.message || '');
        const retry = document.createElement('button'); retry.type = 'button'; retry.className = 'btn btn-primary'; retry.textContent = 'Réessayer le préchargement'; retry.addEventListener('click', () => refresh().catch(() => {}));
        const reload = document.createElement('button'); reload.type = 'button'; reload.className = 'btn btn-secondary'; reload.textContent = 'Actualiser la page'; reload.addEventListener('click', () => window.location.reload());
        section.append(message, retry, reload); document.getElementById('appMain')?.prepend(section);
    }
    async function load(options = {}) {
        if (!enabled) return;
        const id = ++sequence;
        controller?.abort(); controller = new AbortController();
        const active = controller;
        const stop = window.AppLoading ? window.AppLoading.start() : () => {};
        const timeout = setTimeout(() => active.abort('timeout'), 660000);
        loading = true; ready = false; lastError = null;
        const initialFlashes = [...document.querySelectorAll('#appMain [data-flash-message]')].map(node => {
            const copy = node.cloneNode(true); node.remove(); return copy;
        });
        const stage = {pages: new Map(), aliases: new Map(), assets: new Map(), html: new Map(), search: [], badges: {}, meta: null};
        const consume = frame => {
            if (frame.type === 'error') throw new Error(frame.message);
            if (frame.type === 'begin' && (frame.identity !== config.identity || frame.version !== config.version)) throw new Error('Compte ou version changé : actualisez la page.');
            if (frame.type === 'page') {
                if (frame.payload.identity !== config.identity || frame.payload.version !== config.version) throw new Error('Réponse privée incompatible.');
                stage.pages.set(frame.url, frame.payload); stage.badges = frame.payload.badges; stage.user = frame.payload.user;
                status('Préchargement : ' + frame.done + ' écrans et fiches reçus…');
            }
            if (frame.type === 'alias') stage.aliases.set(frame.url, frame.target);
            if (frame.type === 'html') stage.html.set(frame.url, frame.html);
            if (frame.type === 'asset') stage.assets.set(frame.url, Object.freeze(frame));
            if (frame.type === 'search') stage.search = frame.payload.groupes || [];
            if (frame.type === 'complete') {
                if (frame.identity !== config.identity || frame.version !== config.version || frame.pages !== stage.pages.size) throw new Error('Instantané incomplet.');
                stage.meta = frame;
            }
        };
        let networkFailure = false;
        try {
            status('Chargement initial de toutes vos pages autorisées…');
            const response = await window.fetch(window.location.href.split('#')[0], {
                credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: active.signal,
                headers: {'X-App-Navigation': '1', 'X-App-Identity': config.identity, 'X-App-Version': config.version, 'X-App-Snapshot': 'build', 'Accept': 'application/x-ndjson'},
            }).catch(error => { networkFailure = true; throw error; });
            if (!response.ok || response.headers.get('X-App-Snapshot') !== config.version || !response.body) {
                purge();
                throw new Error('Session ou version incompatible : actualisez la page.');
            }
            const reader = response.body.getReader();
            const decoder = new TextDecoder(); let text = '';
            while (true) {
                const chunk = await reader.read().catch(error => { networkFailure = true; throw error; });
                text += decoder.decode(chunk.value || new Uint8Array(), {stream: !chunk.done});
                let end;
                while ((end = text.indexOf('\n')) >= 0) { const line = text.slice(0, end); text = text.slice(end + 1); if (line.trim()) consume(JSON.parse(line)); }
                if (chunk.done) break;
            }
            if (text.trim()) consume(JSON.parse(text));
            if (active.signal.aborted || id !== sequence) throw new Error('Préchargement annulé.');
            if (!stage.meta) throw new Error('La connexion s’est terminée avant la fin du préchargement (' + stage.pages.size + ' écrans reçus). Vérifiez les journaux du serveur et réessayez.');
            status('Préparation des vues locales…');
            const prepared = prepare(stage);
            if (active.signal.aborted || id !== sequence) return;
            bundle = prepared; ready = true; paintUser(bundle.user);
            document.querySelector('.navbar')?.removeAttribute('inert');
            document.getElementById('appSnapshotError')?.remove();
            if (!options.preserveCurrent && window.AppNavigation) await window.AppNavigation.visit(window.location.href, {replace: true, snapshotReady: true});
            const label = document.getElementById('appSnapshotState');
            if (label) label.textContent = bundle.meta.pages + ' vues en mémoire';
            document.dispatchEvent(new CustomEvent('app:snapshot-ready', {detail: {...bundle.meta}}));
            return bundle.meta;
        } catch (error) {
            if (id !== sequence) return;
            if (active.signal.aborted && active.signal.reason === 'timeout') {
                error = new Error('Le préchargement a dépassé le délai de 11 minutes.');
            } else if (networkFailure) {
                error = new Error('La connexion au serveur a été interrompue. Vérifiez le réseau et les journaux du serveur, puis réessayez.');
            }
            ready = false; lastError = error.message; errorBox(error); throw error;
        } finally {
            clearTimeout(timeout);
            if (id === sequence) {
                loading = false; controller = null;
                const main = document.getElementById('appMain');
                initialFlashes.forEach(node => main?.prepend(node));
                stop();
            } else stop();
        }
    }
    function refresh(options = {}) {
        if (loading) return readiness;
        readiness = load(options);
        readiness.catch(() => {});
        return readiness;
    }
    function mergedPage(base, before, after) {
        const merge = window.AppSnapshotMerge;
        const updated = merge.json(base, before, after);
        for (const key of ['main', 'styles', 'scripts']) updated[key] = merge.html(base[key], before[key], after[key]);
        updated.badges = merge.json(base.badges, before.badges, after.badges, true);
        const spec = updated.snapshot;
        if (spec?.kind === 'balances') spec.usages = merge.json(base.snapshot.usages, before.snapshot.usages, after.snapshot.usages, true);
        if (spec?.records && spec.searchFields) for (const row of spec.records) row._search = spec.searchFields.map(field => row[field] || '').join(' ');
        if (spec?.kind === 'list' && spec.container) {
            const extract = payload => {
                const fragment = parse(payload.main);
                const container = fragment.querySelector(spec.container);
                const nodes = container ? children(container, spec.selector) : [];
                return new Map((payload.snapshot?.records || []).map((row, index) => [String(row.id), nodes[index]?.outerHTML]));
            };
            const frozen = extract(base), old = extract(before), next = extract(after);
            for (const [id, html] of old) {
                if (!next.has(id)) frozen.delete(id);
                else if (frozen.has(id) && html !== undefined && next.get(id) !== undefined) frozen.set(id, merge.html(frozen.get(id), html, next.get(id)));
            }
            for (const [id, html] of next) if (!old.has(id)) frozen.set(id, html);
            if (spec.records.length) {
                let fragment = parse(updated.main);
                let container = fragment.querySelector(spec.container);
                if (!container) {
                    // Une liste courante vide peut coexister avec notre ancienne
                    // liste figée : conserver son squelette et ses autres lignes.
                    fragment = parse(base.main); container = fragment.querySelector(spec.container);
                }
                if (!container) { fragment = parse(after.main); container = fragment.querySelector(spec.container); }
                if (!container) throw new Error('Impossible de reconstruire une collection locale.');
                container.innerHTML = spec.records.map(row => frozen.get(String(row.id)) || '').join('');
                updated.main = serialize(fragment);
            }
        }
        if (spec?.endpoint === 'competences.competences_liste' && spec.records.length) {
            // Les catégories sont des regroupements, pas des enregistrements :
            // reconstruire leurs cartes depuis l'union figée + nos seuls deltas.
            const roots = [base, before, after].map(payload => parse(payload.main));
            const cards = root => new Map([...root.querySelectorAll('.skill-card[data-snapshot-key]')].map(node => [node.dataset.snapshotKey, node.outerHTML]));
            const [frozen, old, next] = roots.map(cards);
            for (const [id, html] of old) {
                if (!next.has(id)) frozen.delete(id);
                else if (frozen.has(id)) frozen.set(id, merge.html(frozen.get(id), html, next.get(id)));
            }
            for (const [id, html] of next) if (!old.has(id)) frozen.set(id, html);
            let fragment = parse(updated.main);
            if (!fragment.querySelector('#skillGroups')) fragment = roots[0].querySelector('#skillGroups') ? roots[0] : roots[2];
            const container = fragment.querySelector('#skillGroups');
            if (!container) throw new Error('Catalogue local incomplet.');
            const templates = new Map();
            for (const root of [roots[2], roots[0]]) for (const node of root.querySelectorAll('.skill-group[data-snapshot-key]')) templates.set(node.dataset.snapshotKey, node);
            const groups = new Map();
            for (const row of spec.records) {
                const name = row.categorie || 'Général', html = frozen.get(String(row.id));
                if (!html) throw new Error('Carte de compétence locale absente.');
                if (!groups.has(name)) {
                    const template = templates.get(name);
                    if (!template) throw new Error('Catégorie locale absente.');
                    const group = template.cloneNode(true); group.querySelector('.skill-grid').replaceChildren(); groups.set(name, group);
                }
                const card = parse(html).firstElementChild;
                card.dataset.search = [row.nom, row.categorie, row.description].filter(Boolean).join(' ').toLowerCase();
                groups.get(name).querySelector('.skill-grid').append(card);
            }
            container.replaceChildren(...[...groups].sort(([a], [b]) => a.localeCompare(b, 'fr')).map(([, node]) => node));
            updated.main = serialize(fragment);
        }
        return updated;
    }
    function applyDelta(envelope) {
        if (!bundle || !ready || envelope.identity !== config.identity || envelope.version !== config.version) throw new Error('Mise à jour privée incompatible.');
        const merge = window.AppSnapshotMerge;
        const stage = {pages: new Map(bundle.pages), aliases: new Map(bundle.aliases), assets: new Map(bundle.assets),
            html: new Map(bundle.rawHtml), rawHtml: null, search: bundle.search, badges: bundle.badges,
            meta: {...bundle.meta}};
        for (const delta of envelope.delta || []) {
            const {kind, key, before, after} = delta;
            if (kind === 'page') {
                const base = stage.pages.get(key);
                if (after === null) stage.pages.delete(key);
                else if (before === null) stage.pages.set(key, after);
                else if (base) stage.pages.set(key, mergedPage(base, before, after));
            } else if (kind === 'html') {
                const base = stage.html.get(key);
                if (after === null) stage.html.delete(key);
                else if (before === null) stage.html.set(key, after);
                else if (base !== undefined) stage.html.set(key, merge.html(base, before, after));
            } else if (kind === 'asset') {
                // Un asset disparu reste utilisable par une ancienne valeur de
                // notre copie figée ; il ne déclenche jamais de requête de repli.
                if (after !== null) stage.assets.set(key, after);
            } else if (kind === 'alias') {
                if (after === null) stage.aliases.delete(key); else stage.aliases.set(key, after);
            } else if (kind === 'search') {
                stage.search = merge.json({groupes: stage.search}, before, after).groupes || [];
                for (const group of stage.search) group.total = group.resultats.length;
            }
        }
        // Le jeton est une donnée de sécurité de notre session, pas une lecture
        // métier : le renouveler dans toutes les formes après chaque action.
        const renew = html => {
            const fragment = parse(html);
            fragment.querySelectorAll('input[name="csrf_token"]').forEach(input => input.setAttribute('value', envelope.csrf));
            return serialize(fragment);
        };
        for (const [key, payload] of stage.pages) stage.pages.set(key, {...payload, main: renew(payload.main)});
        for (const [key, html] of stage.html) stage.html.set(key, renew(html));
        const shell = stage.pages.values().next().value;
        stage.user = shell?.user || bundle.user; stage.badges = shell?.badges || bundle.badges;
        stage.meta.pages = stage.pages.size;
        stage.meta.ownActions = (stage.meta.ownActions || 0) + 1;
        bundle = prepare(stage); paintUser(bundle.user);
        if (window.AppActivityPanel) Object.entries(bundle.badges || {}).forEach(([kind, count]) => window.AppActivityPanel.updateBadges(kind, count));
        document.querySelectorAll('input[name="csrf_token"]').forEach(input => { input.value = envelope.csrf; });
        const csrf = document.querySelector('meta[name="csrf-token"]'); if (csrf) csrf.content = envelope.csrf;
        document.dispatchEvent(new CustomEvent('app:snapshot-updated', {detail: {ownAction: true}}));
    }
    function messageHTML(messages, panel = false) {
        const holder = document.createElement('div');
        for (const [category, message] of messages || []) {
            const safe = ['success', 'info', 'message', 'warning', 'danger', 'error'].includes(category) ? category : 'info';
            const timed = ['success', 'info', 'message'].includes(safe);
            const node = document.createElement('div');
            node.className = (panel ? 'activity-panel-flash activity-panel-flash--' : 'alert alert-') + safe + ' flash-message';
            node.setAttribute('data-flash-message', ''); node.setAttribute('role', timed ? 'status' : 'alert');
            if (timed) node.dataset.dismissAfter = '10000';
            const symbol = document.createElement('span'); symbol.className = 'flash-message-symbol'; symbol.setAttribute('aria-hidden', 'true');
            window.AppIcons?.set(symbol, safe === 'success' ? 'check-circle' : timed ? 'info' : 'alert', '1em');
            const text = document.createElement('span'); text.className = 'flash-message-text'; text.textContent = String(message);
            const close = document.createElement('button'); close.type = 'button'; close.className = 'flash-message-close'; close.dataset.flashDismiss = ''; close.hidden = true; close.setAttribute('aria-label', 'Fermer le message'); window.AppIcons?.set(close, 'x', '1em');
            node.append(symbol, text);
            if (timed) {
                const countdown = document.createElement('span'); countdown.className = 'flash-message-countdown'; countdown.dataset.flashCountdown = ''; countdown.hidden = true; countdown.setAttribute('aria-hidden', 'true'); countdown.textContent = '10 s'; node.append(countdown);
                const timer = document.createElement('span'); timer.className = 'flash-message-timer'; timer.dataset.flashTimer = ''; timer.hidden = true; timer.setAttribute('aria-hidden', 'true'); node.append(timer);
            }
            node.append(close); holder.append(node);
        }
        return holder.innerHTML;
    }
    function showMessages(messages, container = document.getElementById('appMain'), panel = false) {
        container?.prepend(parse(messageHTML(messages, panel)));
    }
    let mutating = false;
    async function mutate(value, options = {}) {
        if (!enabled) return window.fetch(value, options);
        if (!ready || mutating || loading) throw new Error('Attendez la fin du chargement ou de l’action en cours.');
        const url = local(value);
        const headers = new Headers(options.headers || {});
        headers.set('X-App-Snapshot-Action', '1'); headers.set('X-App-Identity', config.identity);
        headers.set('X-App-Version', config.version); headers.set('X-Requested-With', 'XMLHttpRequest');
        // `button` n'est pas une option de fetch : il sert uniquement à loger
        // l'attente dans le bouton qui a déclenché l'action.
        const {button: trigger, ...init} = options;
        const stop = window.AppLoading ? window.AppLoading.start({button: trigger}) : () => {};
        mutating = true;
        try {
            status('Enregistrement et mise à jour de votre instantané…');
            const response = await window.fetch(url.href, {...init, method: 'POST', headers,
                credentials: 'same-origin', cache: 'no-store', redirect: 'error'});
            if (!response.headers.get('Content-Type')?.includes('application/json')) throw new Error('La session ou le formulaire a expiré. Actualisez avant de recommencer.');
            const envelope = await response.json();
            if (!envelope.snapshotAction) throw new Error('Réponse d’action non reconnue.');
            if (envelope.invalidated) {
                clear(); errorBox(new Error('Vos droits ou votre session ont changé. Actualisez pour continuer.'));
                throw new Error('Actualisation de la session nécessaire.');
            }
            if (!envelope.committed) {
                showMessages(envelope.flashes?.length ? envelope.flashes : [['danger', envelope.message || 'Action non enregistrée.']]);
                throw new Error(envelope.message || 'Action non enregistrée.');
            }
            try { applyDelta(envelope); } catch (error) {
                clear(); errorBox(new Error('L’action est enregistrée, mais la mise à jour locale a échoué. Actualisez ; ne soumettez pas une seconde fois.'));
                throw error;
            }
            const target = envelope.target ? local(envelope.target) : null;
            let body = envelope.html || '';
            const panel = headers.get('X-Activity-Panel') === '1';
            if (panel && target) body = await (await read(target.href + (target.searchParams.has('panel') ? '' : (target.search ? '&' : '?') + 'panel=1'))).text();
            if (panel) body = messageHTML(envelope.flashes, true) + body;
            const synthetic = new Response(target && !panel ? null : body, {status: target && !panel ? 204 : 200,
                headers: {'Content-Type': 'text/html', ...(target && !panel ? {'X-Redirect-To': target.href} : {})}});
            Object.defineProperty(synthetic, 'url', {value: (target || url).href});
            Object.defineProperty(synthetic, 'snapshotMessages', {value: envelope.flashes});
            return synthetic;
        } catch (error) {
            if (error.name !== 'AbortError') showMessages([['danger', error.message || 'Résultat de l’action inconnu. Actualisez avant de réessayer.']]);
            throw error;
        } finally { mutating = false; stop(); }
    }
    async function submit(form, button) {
        const method = (button?.getAttribute('formmethod') || form.method || 'GET').toUpperCase();
        if (method !== 'POST') return;
        const value = button?.getAttribute('formaction') || form.getAttribute('action') || window.location.href;
        const target = local(value);
        const data = new FormData(form);
        if (button?.name) data.append(button.name, button.value);
        const wasDisabled = button?.disabled;
        if (button) button.disabled = true;
        try {
            const response = await mutate(target.href, {body: data, button});
            const redirect = response.headers.get('X-Redirect-To');
            if (typeof window.closeDeleteModal === 'function') window.closeDeleteModal();
            if (typeof window.closeGenericConfirm === 'function') window.closeGenericConfirm();
            if (redirect) {
                await window.AppNavigation.visit(redirect);
                showMessages(response.snapshotMessages);
            } else {
                const html = await response.text();
                const documentResult = parse(html);
                const main = documentResult.querySelector('#appMain');
                if (main) {
                    const current = resolve(window.location.href);
                    await window.AppNavigation.visit(window.location.href, {replace: true,
                        payload: {...current.payload, main: decorate(main.outerHTML, bundle.assets, window.location.href)}});
                }
                showMessages(response.snapshotMessages);
            }
        } finally {
            if (button?.isConnected) button.disabled = Boolean(wasDisabled);
        }
    }

    function purge() {
        bundle = null; ready = false; paintUser();
        window.AppNavigation?.abort(); window.AppPage?.dispose();
        document.dispatchEvent(new CustomEvent('app:page-before-change'));
        document.getElementById('appMain')?.replaceChildren();
        document.querySelector('.navbar')?.setAttribute('inert', '');
        document.querySelectorAll('#formModalBody, #globalSearchPanel').forEach(node => node.replaceChildren());
        const label = document.getElementById('appSnapshotState');
        if (label) label.textContent = 'Copie locale effacée — actualisation nécessaire';
    }
    function clear() {
        ++sequence; controller?.abort(); loading = false;
        purge();
    }
    const api = {enabled, refresh, read, resolve, clear, mutate, submit, showMessages,
        whenReady: () => readiness,
        asset: value => bundle && resource(value, bundle.assets),
        get ready() { return ready; }, get loading() { return loading; },
        get stats() { return bundle?.meta ? {...bundle.meta} : null; }};
    window.AppSnapshot = Object.freeze(api);
    if (!enabled) return;
    document.addEventListener('click', event => {
        const button = event.target.closest('[data-snapshot-refresh]');
        if (button) { event.preventDefault(); refresh().catch(() => {}); }
        const logout = event.target.closest('a[href]');
        if (logout && new URL(logout.href).pathname === '/logout') { clear(); channel?.postMessage({identity: 'signed-out'}); }
    }, true);
    function interceptPost(event) {
        const form = event.target, button = event.submitter;
        const method = button?.getAttribute('formmethod') || form.getAttribute('method') || 'get';
        const target = button?.getAttribute('formtarget') || form.target;
        if (event.defaultPrevented || method.toUpperCase() !== 'POST' || target === '_blank'
            || form.closest('#formModalBody, #activityPanelBody, [data-native-navigation]')) return;
        event.preventDefault();
        submit(form, button).catch(() => {});
    }
    const boundPosts = new WeakSet();
    function bindPosts(root) {
        for (const form of root.querySelectorAll('form')) if (!boundPosts.has(form)) {
            // Au niveau du formulaire : un onsubmit métier peut arrêter la
            // propagation. Il garde sa confirmation et son droit d'annuler.
            form.addEventListener('submit', interceptPost); boundPosts.add(form);
        }
    }
    document.addEventListener('submit', interceptPost);
    document.addEventListener('app:page-ready', event => bindPosts(event.detail.main));
    const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('teamsphere-session') : null;
    if (channel) {
        channel.onmessage = event => {
            if (event.data?.identity && event.data.identity !== config.identity) {
                clear(); lastError = 'Le compte a changé dans un autre onglet. Actualisez pour vous reconnecter.'; errorBox(new Error(lastError));
            }
        };
        channel.postMessage({identity: config.identity});
    }
    function boot() { bindPosts(document); refresh().catch(() => {}); }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, {once: true});
    else boot();
})();
