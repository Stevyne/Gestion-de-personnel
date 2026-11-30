/* Fusion à trois voies : base figée + (après - avant) d'UNE transaction. */
(function (root) {
    'use strict';
    const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    function identity(item, index) {
        if (item && typeof item === 'object' && !Array.isArray(item)) {
            for (const field of ['id', 'url', 'categorie', 'label', 'name', 'nom']) {
                if (item[field] !== undefined && item[field] !== null) return field + ':' + item[field];
            }
        }
        return 'index:' + index;
    }
    const identifier = key => key === 'id' || key.endsWith('_id') || ['annee', 'year'].includes(key);
    function zeroMeasures(value) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return 0;
        return Object.fromEntries(Object.entries(value).map(([key, item]) => [key,
            typeof item === 'number' && !identifier(key) ? 0 : item]));
    }
    function hasMeasures(value) {
        return value && typeof value === 'object' && Object.entries(value).some(([key, item]) =>
            !identifier(key) && typeof item === 'number' && item !== 0);
    }
    function json(base, before, after, additive = false) {
        if (equal(before, after)) return base;
        if (after === undefined || after === null) return after;
        if (before === undefined || before === null || base === undefined || base === null) return after;
        if (typeof after === 'number' && typeof before === 'number' && typeof base === 'number' && additive) return base + after - before;
        if (Array.isArray(before) && Array.isArray(after) && Array.isArray(base)) {
            const old = new Map(before.map((item, index) => [identity(item, index), item]));
            const next = new Map(after.map((item, index) => [identity(item, index), item]));
            const current = new Map(base.map((item, index) => [identity(item, index), item]));
            const order = [...current.keys()];
            const afterKeys = [...next.keys()];
            for (const [key, item] of old) {
                if (!next.has(key)) {
                    if (additive && current.has(key)) {
                        const remainder = json(current.get(key), item, zeroMeasures(item), true);
                        if (hasMeasures(remainder)) current.set(key, remainder); else current.delete(key);
                    } else current.delete(key);
                    continue;
                }
                if (current.has(key)) current.set(key, json(current.get(key), item, next.get(key), additive));
                else if (additive && !equal(item, next.get(key))) {
                    const contribution = json(zeroMeasures(item), item, next.get(key), true);
                    if (hasMeasures(contribution)) current.set(key, contribution);
                }
            }
            for (let index = 0; index < afterKeys.length; index++) {
                const key = afterKeys[index];
                if (!old.has(key)) current.set(key, additive && current.has(key)
                    ? json(current.get(key), zeroMeasures(next.get(key)), next.get(key), true) : next.get(key));
                if (!current.has(key) || order.includes(key)) continue;
                const anchor = afterKeys.slice(index + 1).find(value => current.has(value) && order.includes(value));
                const position = anchor ? order.indexOf(anchor) : order.length;
                order.splice(position, 0, key);
            }
            return order.filter(key => current.has(key)).map(key => current.get(key));
        }
        if (typeof before === 'object' && typeof after === 'object' && typeof base === 'object'
            && !Array.isArray(before) && !Array.isArray(after) && !Array.isArray(base)) {
            const result = {...base};
            for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
                if (equal(before[key], after[key])) continue;
                if (!(key in after)) delete result[key];
                else result[key] = json(base[key], before[key], after[key], additive);
            }
            if (result._terms) result._search = Object.values(result._terms).join(' ');
            return result;
        }
        return after;
    }
    function numericText(base, before, after) {
        const grouped = [base, before, after].some(value => /\d{1,3}(?:,\d{3})+(?!\d)/.test(String(value)));
        const pattern = grouped ? /-?\d[\d,]*(?:\.\d+)?/g : /-?\d+(?:[.,]\d+)?/g;
        const numbers = value => String(value).match(pattern) || [];
        const mask = value => String(value).replace(pattern, '#');
        const a = numbers(before), b = numbers(after), c = numbers(base);
        if (!a.length || a.length !== b.length || b.length !== c.length || mask(before) !== mask(after) || mask(before) !== mask(base)) return after;
        const normalize = value => grouped ? value.replace(/,/g, '') : value.replace(',', '.');
        let index = 0;
        return String(base).replace(pattern, value => {
            const previous = normalize(a[index]), next = normalize(b[index]), current = normalize(value);
            const result = Number(current) + Number(next) - Number(previous);
            const decimal = Math.min(8, Math.max(...[previous, next, current].map(item => (item.split('.')[1] || '').length)));
            index++;
            if (grouped) return result.toLocaleString('en-US', {minimumFractionDigits: decimal, maximumFractionDigits: decimal});
            const formatted = result.toFixed(decimal);
            return value.includes(',') ? formatted.replace('.', ',') : formatted;
        });
    }
    function domKey(node) {
        if (node.nodeType !== 1) return null;
        const explicit = node.getAttribute('data-snapshot-key');
        if (explicit) return node.tagName + ':key:' + explicit;
        if (node.id) return node.tagName + ':id:' + node.id;
        if (node.tagName === 'OPTION') return 'OPTION:' + node.getAttribute('value');
        const name = node.getAttribute('name');
        if (name) return node.tagName + ':name:' + name + (['checkbox', 'radio'].includes(node.type) ? ':' + node.getAttribute('value') : '');
        return null;
    }
    function indexed(nodes) {
        const counts = new Map();
        return nodes.map(node => {
            const first = domKey(node) || (node.nodeType === 1 ? node.tagName : '#text');
            const index = counts.get(first) || 0; counts.set(first, index + 1);
            return {key: first + ':' + index, node};
        });
    }
    function newRecords(before, after) {
        if (before.nodeType !== 1 || after.nodeType !== 1) return false;
        const old = new Set([...before.querySelectorAll('[data-snapshot-record]')].map(domKey).filter(Boolean));
        return [...after.querySelectorAll('[data-snapshot-record]')].some(node => domKey(node) && !old.has(domKey(node)));
    }
    function scaffold(before, after) {
        const copy = before.cloneNode(true);
        function neutralize(node, old, next) {
            if (old.nodeType === 1 && old.hasAttribute('data-snapshot-record')) { node.remove(); return; }
            if (old.nodeType === 3 && next?.nodeType === 3 && old.data !== next.data) {
                const pattern = /-?\d+(?:[.,]\d+)*/g;
                if (old.data.replace(pattern, '#') === next.data.replace(pattern, '#')) node.data = old.data.replace(pattern, '0');
                return;
            }
            if (old.nodeType !== 1 || next?.nodeType !== 1) return;
            for (const name of ['data-snapshot-sum', 'data-snapshot-count']) {
                if (old.getAttribute(name) !== next.getAttribute(name)) node.setAttribute(name, '0');
            }
            const peers = new Map(indexed([...next.childNodes]).map(item => [item.key, item.node]));
            const copies = [...node.childNodes];
            indexed([...old.childNodes]).forEach((item, index) => neutralize(copies[index], item.node, peers.get(item.key)));
        }
        neutralize(copy, before, after);
        return copy;
    }
    function mergeNode(base, before, after, inRecord = false) {
        if (before.isEqualNode(after)) return base;
        if (base.nodeType !== before.nodeType || before.nodeType !== after.nodeType
            || (before.nodeType === 1 && (base.tagName !== before.tagName || before.tagName !== after.tagName))) return after.cloneNode(true);
        if (before.nodeType === 3) {
            // Les compteurs hors enregistrement évoluent par différence. Les
            // champs d'une fiche gardent la valeur effectivement enregistrée.
            base.data = inRecord ? after.data : numericText(base.data, before.data, after.data);
            return base;
        }
        if (before.nodeType !== 1 && before.nodeType !== 11) return after.cloneNode(true);
        const record = before.nodeType === 1 && before.hasAttribute('data-snapshot-aggregate') ? false : inRecord || Boolean(before.nodeType === 1 && before.hasAttribute('data-snapshot-record'));
        if (before.nodeType === 1) {
            for (const name of new Set([...before.attributes, ...after.attributes].map(attr => attr.name))) {
                const old = before.getAttribute(name), next = after.getAttribute(name);
                if (old === next || (before.tagName === 'INPUT' && before.name === 'csrf_token')) continue;
                if (name === 'class') {
                    const tokens = new Set((base.getAttribute('class') || '').split(/\s+/).filter(Boolean));
                    const prior = new Set((old || '').split(/\s+/).filter(Boolean));
                    const future = new Set((next || '').split(/\s+/).filter(Boolean));
                    for (const token of prior) if (!future.has(token)) tokens.delete(token);
                    for (const token of future) if (!prior.has(token)) tokens.add(token);
                    base.setAttribute('class', [...tokens].join(' '));
                } else if (name === 'style') {
                    for (const property of new Set([...before.style, ...after.style])) {
                        if (before.style.getPropertyValue(property) !== after.style.getPropertyValue(property)
                            || before.style.getPropertyPriority(property) !== after.style.getPropertyPriority(property)) {
                            if (after.style.getPropertyValue(property)) base.style.setProperty(property, after.style.getPropertyValue(property), after.style.getPropertyPriority(property));
                            else base.style.removeProperty(property);
                        }
                    }
                } else if (next === null) base.removeAttribute(name);
                else if (['data-snapshot-sum', 'data-snapshot-count'].includes(name)) {
                    base.setAttribute(name, String(Number(base.getAttribute(name)) + Number(next) - Number(old)));
                } else base.setAttribute(name, next);
            }
            if (before.tagName === 'SCRIPT') {
                if (before.type === 'application/json' && before.hasAttribute('data-snapshot-additive')) {
                    base.textContent = JSON.stringify(json(JSON.parse(base.textContent), JSON.parse(before.textContent), JSON.parse(after.textContent), true));
                } else base.textContent = after.textContent;
                return base;
            }
        }
        // Les blancs de mise en page ne sont pas des identifiants de données.
        const elements = node => [...node.childNodes].filter(child => child.nodeType !== 3 || child.data.trim());
        const oldItems = indexed(elements(before)), newItems = indexed(elements(after)), baseItems = indexed(elements(base));
        const oldMap = new Map(oldItems.map(item => [item.key, item.node]));
        const nextMap = new Map(newItems.map(item => [item.key, item.node]));
        const currentMap = new Map(baseItems.map(item => [item.key, item.node]));
        for (const {key, node} of oldItems) {
            const existing = currentMap.get(key);
            const next = nextMap.get(key);
            if (!existing) {
                if (next && !node.hasAttribute?.('data-snapshot-record') && newRecords(node, next)) {
                    // Le groupe/tableau peut avoir été créé par autrui après
                    // notre chargement. N'en reprendre que l'ossature et les
                    // enregistrements ajoutés par notre propre transaction.
                    const copy = mergeNode(scaffold(node, next), node, next, record);
                    const index = newItems.findIndex(item => item.key === key);
                    const following = newItems.slice(index + 1).find(item => currentMap.has(item.key));
                    base.insertBefore(copy, following ? currentMap.get(following.key) : null);
                    currentMap.set(key, copy);
                }
                continue;
            }
            if (!next) { existing.remove(); currentMap.delete(key); }
            else {
                const updated = mergeNode(existing, node, next, record);
                if (updated !== existing) existing.replaceWith(updated);
                currentMap.set(key, updated);
            }
        }
        for (let index = 0; index < newItems.length; index++) {
            const {key, node} = newItems[index];
            if (oldMap.has(key)) continue;
            const existing = currentMap.get(key);
            if (existing && node.nodeType === 1 && !node.hasAttribute('data-snapshot-record')
                && node.querySelector('[data-snapshot-record]')) {
                const updated = mergeNode(existing, scaffold(node, node), node, record);
                if (updated !== existing) existing.replaceWith(updated);
                currentMap.set(key, updated);
                continue;
            }
            const following = newItems.slice(index + 1).find(item => currentMap.has(item.key));
            const copy = node.cloneNode(true);
            base.insertBefore(copy, following ? currentMap.get(following.key) : null);
            currentMap.set(key, copy);
        }
        return base;
    }
    function html(base, before, after) {
        if (before === after) return base;
        if (typeof document === 'undefined') throw new Error('DOM requis pour une fusion HTML.');
        const fragment = value => { const template = document.createElement('template'); template.innerHTML = value || ''; return template.content; };
        const merged = mergeNode(fragment(base), fragment(before), fragment(after));
        for (const empty of merged.querySelectorAll('[data-snapshot-empty]')) {
            if (empty.parentElement?.querySelector('[data-snapshot-record]')) empty.remove();
        }
        // Les moyennes et pourcentages sont recalculés depuis leurs sommes et
        // dénominateurs figés, jamais par addition de moyennes concurrentes.
        for (const node of merged.querySelectorAll('[data-snapshot-formula]')) {
            const sum = Number(node.dataset.snapshotSum), count = Number(node.dataset.snapshotCount);
            const result = count ? sum / count * Number(node.dataset.snapshotScale || 1) : 0;
            const decimals = Number(node.dataset.snapshotDecimals || 0);
            const formatted = node.dataset.snapshotGrouped === '1' ? result.toLocaleString('en-US', {minimumFractionDigits: decimals, maximumFractionDigits: decimals}) : result.toFixed(decimals);
            node.textContent = formatted.replace(/\.0$/, node.dataset.snapshotTrim === '1' ? '' : '.0') + (node.dataset.snapshotUnit || '');
        }
        const holder = document.createElement('template'); holder.content.append(merged); return holder.innerHTML;
    }
    const api = Object.freeze({json, html, numericText});
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.AppSnapshotMerge = api;
})(typeof window === 'undefined' ? globalThis : window);
