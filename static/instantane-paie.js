/* Reçu de paiement : rendu pur depuis les valeurs préchargées et la saisie. */
(function (root) {
    'use strict';
    const units = ['zéro','un','deux','trois','quatre','cinq','six','sept','huit','neuf','dix','onze','douze','treize','quatorze','quinze','seize','dix-sept','dix-huit','dix-neuf'];
    const tens = ['', '', 'vingt', 'trente', 'quarante', 'cinquante', 'soixante', 'soixante', 'quatre-vingt', 'quatre-vingt'];
    function hundreds(n, terminal = true) {
        if (n < 20) return units[n];
        if (n < 100) {
            const t = Math.floor(n / 10), u = n % 10, word = tens[t];
            if (t === 7 || t === 9) {
                if (!u) return word + '-dix';
                if (u === 1) return t === 7 ? 'soixante et onze' : 'quatre-vingt-onze';
                return word + '-' + units[10 + u];
            }
            if (!u) return word + (t === 8 && terminal ? 's' : '');
            if (u === 1) return word + (t === 8 ? '-un' : ' et un');
            return word + '-' + units[u];
        }
        const count = Math.floor(n / 100), rest = n % 100;
        const word = count === 1 ? 'cent' : units[count] + ' cent' + (!rest && terminal ? 's' : '');
        return word + (rest ? ' ' + hundreds(rest, terminal) : '');
    }
    function groups(n, terminal = true) {
        for (const [scale, word] of [[1e9,'milliard'],[1e6,'million'],[1e3,'mille']]) {
            if (n < scale) continue;
            const count = Math.floor(n / scale), rest = n % scale;
            const head = count === 1 && word === 'mille' ? 'mille' : groups(count, false) + ' ' + word + (word !== 'mille' && count > 1 ? 's' : '');
            return head + (rest ? ' ' + groups(rest, terminal) : '');
        }
        return hundreds(n, terminal);
    }
    function words(value, currency = 'Ariary') {
        if (!Number.isFinite(Number(value))) return '';
        const n = Math.sign(Number(value)) * Math.floor(Math.abs(Number(value)) + 0.5);
        const label = !n ? 'zéro' : Math.abs(n) >= 1e12 ? String(n) : (n < 0 ? 'moins ' : '') + groups(Math.abs(n));
        return label + (currency ? ' ' + currency : '');
    }
    function amount(value, fallback = 0) {
        if (value === null || String(value).trim() === '') return Number(fallback || 0);
        const n = Number(String(value).trim().replace(/ /g, '').replace(',', '.'));
        return Number.isFinite(n) ? n : Number(fallback || 0);
    }
    function formatted(value) {
        const n = Math.abs(value), floor = Math.floor(n);
        // Python round() (arrondi pair) pour les chiffres ; les lettres
        // suivent ROUND_HALF_UP, comme services/montant_lettres.py.
        const rounded = n - floor === 0.5 ? floor + floor % 2 : Math.round(n);
        return (value < 0 ? '-' : '') + rounded.toLocaleString('en-US', {maximumFractionDigits: 0}).replace(/,/g, '\u00a0');
    }
    function values(defaults, params) {
        const result = {...defaults};
        for (const name of ['entreprise','titre','periode','mode_paiement','lieu','signature_1','signature_2']) result[name] = (params.get(name) || defaults[name] || '').trim();
        result.montant = amount(params.get('montant'), defaults.montant);
        result.montant_lettres = words(result.montant, defaults.devise);
        result.montant_formate = formatted(result.montant);
        result.titre = result.titre.toUpperCase();
        const input = (params.get('date_paiement') || '').slice(0, 10);
        const date = new Date(input + 'T12:00:00Z');
        result.date_paiement = /^\d{4}-\d{2}-\d{2}$/.test(input) && !Number.isNaN(date.valueOf()) && date.toISOString().slice(0, 10) === input ? input : defaults.date_paiement;
        result.date_paiement_str = result.date_paiement.split('-').reverse().join('/');
        result.date_lieu = result.lieu + ', le ' + result.date_paiement_str;
        return result;
    }
    function render(source, defaults, url) {
        const template = document.createElement('template'); template.innerHTML = source;
        const fragment = template.content, normalized = values(defaults, url.searchParams);
        for (const node of fragment.querySelectorAll('[data-paie-value]')) node.textContent = normalized[node.dataset.paieValue] ?? '';
        for (const node of fragment.querySelectorAll('[data-paie-section]')) {
            const flag = url.searchParams.get('sec_' + node.dataset.paieSection);
            if (flag !== null && !['1','on','oui','true','yes'].includes(flag.toLowerCase())) node.remove();
        }
        const download = fragment.querySelector('[data-paie-pdf]');
        if (download) download.href = url.pathname.replace(/\/apercu$/, '/pdf') + url.search;
        const edit = fragment.querySelector('[data-paie-edit]');
        if (edit) edit.href = url.pathname.replace(/\/apercu$/, '') + url.search;
        const holder = document.createElement('template'); holder.content.append(fragment); return holder.innerHTML;
    }
    const api = Object.freeze({words, amount, formatted, values, render});
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.AppSnapshotPayslip = api;
})(typeof window === 'undefined' ? globalThis : window);
