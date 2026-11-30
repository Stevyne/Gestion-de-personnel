/* Algèbre de lecture locale, sans accès réseau ni décision d'autorisation. */
(function (root) {
    'use strict';
    const text = value => String(value ?? '').toLowerCase();
    function key(value, base) {
        const url = new URL(value, base);
        const query = new URLSearchParams();
        if (url.pathname === '/rapports') query.set('type', (url.searchParams.get('type') || 'presences') === 'presences' ? 'presences' : 'conges');
        if (url.pathname === '/recrutement/offres/nouvelle' && /^\d+$/.test(url.searchParams.get('demande_id') || '')) query.set('demande_id', url.searchParams.get('demande_id'));
        return url.pathname + (query.size ? '?' + query : '');
    }
    function like(haystack, needle) {
        const pattern = text(needle).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*').replace(/_/g, '.');
        return new RegExp(pattern, 'u').test(text(haystack));
    }
    const openMaintenance = new Set(['signale', 'assigne', 'envoye', 'a_valider']);
    function select(records, params, spec) {
        const endpoint = spec.endpoint;
        const value = name => (params.get(name) || '').trim();
        const filtered = records.map((record, index) => ({record, index})).filter(({record: r}) => {
            const q = value('search') || (['recrutement.candidats', 'objectifs.objectifs_liste'].includes(endpoint) ? value('q') : '');
            if (q && !like(r._search, q)) return false;
            if (value('statut')) {
                if (endpoint === 'parc.maintenances' && value('statut') === 'ouvert') {
                    if (!openMaintenance.has(r.statut)) return false;
                } else if (String(r.statut || '') !== value('statut')) return false;
            }
            for (const field of ['employe_id', 'type_conge', 'categorie', 'priorite', 'action', 'entity_type']) {
                if (value(field) && String(r[field] ?? '') !== value(field)) return false;
            }
            if (value('username') && !like(r.username, value('username'))) return false;
            if (value('departement')) {
                const field = endpoint === 'index' ? 'departement' : 'departement_id';
                if (String(r[field] ?? '') !== value('departement')) return false;
            }
            const from = value('date_debut') || value('date_from');
            const to = value('date_fin') || value('date_to');
            const start = String(r.date || r.date_debut || r.timestamp || '').slice(0, 10);
            const end = String(r.date || r.date_fin || r.timestamp || '').slice(0, 10);
            if (from && (!start || start < from)) return false;
            if (to && (!end || end > to)) return false;
            if (value('date') && start !== value('date')) return false;
            if (value('miens') === '1' && String(r.employe_id) !== String(spec.employeeId)) return false;
            if (value('portee') === 'moi' && ![r.assigne_user_id, r.signale_par_id].some(id => String(id) === String(spec.userId))) return false;
            if (value('favoris') === '1' && !r.favori) return false;
            if (endpoint === 'competences.competences_liste' && value('inactifs') !== '1' && !r.active) return false;
            if (value('etat') === 'rupture' && Number(r.quantite) !== 0) return false;
            if (value('etat') === 'alerte' && !(Number(r.seuil_alerte) > 0 && Number(r.quantite) <= Number(r.seuil_alerte))) return false;
            return true;
        });
        if (endpoint === 'index') {
            const sort = ['nom', 'salaire', 'date_embauche', 'poste'].includes(value('sort')) ? value('sort') : 'nom';
            const direction = value('order') === 'desc' ? -1 : 1;
            filtered.sort((a, b) => {
                const left = a.record[sort], right = b.record[sort];
                let comparison = sort === 'salaire' ? Number(left || 0) - Number(right || 0)
                    : text(left).localeCompare(text(right), 'fr', {numeric: true});
                if (!comparison && sort === 'nom') comparison = text(a.record.prenom).localeCompare(text(b.record.prenom), 'fr');
                return comparison * direction || a.index - b.index;
            });
        }
        const size = spec.perPage || Math.max(1, filtered.length);
        const pages = Math.max(1, Math.ceil(filtered.length / size));
        const wanted = /^\d+$/.test(value('page')) ? Number(value('page')) : 1;
        const page = Math.max(1, Math.min(wanted || 1, pages));
        return {all: filtered, rows: filtered.slice((page - 1) * size, page * size),
            total: filtered.length, page, pages};
    }
    function roundEven(value, digits = 1) {
        // Même arrondi pair que round(float, digits) en Python, y compris
        // les décimales qui ne sont pas représentables exactement en binaire.
        const number = Number(value);
        if (!Number.isFinite(number) || !number) return number;
        const view = new DataView(new ArrayBuffer(8)); view.setFloat64(0, Math.abs(number));
        const bits = view.getBigUint64(0), exponent = Number((bits >> 52n) & 2047n);
        const mantissa = (bits & ((1n << 52n) - 1n)) + (exponent ? 1n << 52n : 0n);
        const shift = exponent ? exponent - 1075 : -1074;
        let numerator = mantissa * 10n ** BigInt(digits), denominator = 1n;
        if (shift >= 0) numerator <<= BigInt(shift); else denominator <<= BigInt(-shift);
        let quotient = numerator / denominator;
        const remainder = numerator % denominator;
        if (remainder * 2n > denominator || (remainder * 2n === denominator && quotient % 2n)) quotient++;
        return Math.sign(number) * Number(quotient) / 10 ** digits;
    }
    function balance(hired, year, today, allocation, used = 0) {
        const manual = Boolean(allocation?.jours_acquis_manuel);
        const startMonth = hired && Number(hired.slice(0, 4)) >= year ? (Number(hired.slice(0, 4)) - year) * 12 + Number(hired.slice(5, 7)) : 1;
        const endMonth = Number(today.slice(0, 4)) < year ? 0 : Number(today.slice(0, 4)) > year ? 12 : Number(today.slice(5, 7));
        const months = Math.max(0, Math.min(12, endMonth - startMonth + 1));
        const acquired = manual ? Number(allocation.jours_acquis || 0) : roundEven(months * (25 / 12), 1);
        return {manual, acquired, used: Number(used || 0), remaining: roundEven(acquired - Number(used || 0), 1)};
    }
    function search(groups, term, limit = 4) {
        const needle = text(term).trim();
        if (needle.length < 2) return {terme: term, groupes: [], total: 0};
        const results = groups.map(group => {
            const matches = group.resultats.filter(row => text([row._search, row.titre, row.sous_titre].join(' ')).includes(needle));
            return {...group, resultats: matches.slice(0, limit), total: matches.length};
        }).filter(group => group.total);
        return {terme: term, groupes: results, total: results.reduce((sum, group) => sum + group.total, 0)};
    }
    const api = Object.freeze({key, select, search, like, balance, roundEven});
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.AppSnapshotQuery = api;
})(typeof window === 'undefined' ? globalThis : window);
