const {test} = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');

function setup(fetch, timers = {}) {
    const main = {prepend(node) { this.error = node; }};
    const config = {textContent: JSON.stringify({enabled: true, preload: true, identity: '1:admin', version: 'v1'})};
    const document = {
        readyState: 'loading', addEventListener() {}, dispatchEvent() {},
        getElementById(id) { return id === 'appNavigationConfig' ? config : id === 'appMain' ? main : null; },
        querySelectorAll() { return []; }, querySelector() { return null; },
        createElement() { return {setAttribute() {}, addEventListener() {}, append(...nodes) { this.nodes = nodes; }}; },
    };
    const window = {location: {href: 'https://app.test/', origin: 'https://app.test'}, fetch};
    const context = {window, document, URL, URLSearchParams, AbortController, DOMException,
        TextDecoder, Uint8Array, Response, CustomEvent: class {},
        setTimeout: timers.setTimeout || setTimeout, clearTimeout: timers.clearTimeout || clearTimeout};
    vm.runInNewContext(readFileSync(join(__dirname, '../../static/instantane.js'), 'utf8'), context);
    return {api: window.AppSnapshot, main};
}
function stream(frames) {
    return new Response(frames.map(frame => JSON.stringify(frame) + '\n').join(''),
        {headers: {'X-App-Snapshot': 'v1'}});
}
const begin = {type: 'begin', identity: '1:admin', version: 'v1'};

test('flux sans complete : pas de copie partielle, avec diagnostic', async () => {
    const {api, main} = setup(async () => stream([begin, {type: 'page', url: '/', done: 1,
        payload: {identity: '1:admin', version: 'v1'}}]));
    await assert.rejects(api.refresh(), /avant la fin du préchargement \(1 écrans reçus\)/);
    assert.equal(api.ready, false); assert.equal(api.stats, null);
    assert.match(main.error.nodes[0].textContent, /Aucune copie partielle/);
});
test('complete valide publie la copie', async () => {
    const {api} = setup(async () => stream([begin, {type: 'complete', identity: '1:admin', version: 'v1', pages: 0}]));
    await api.refresh(); assert.equal(api.ready, true); assert.equal(api.stats.pages, 0);
});
test('erreur serveur et erreur réseau restent distinctes', async () => {
    const a = setup(async () => stream([begin, {type: 'error', message: 'Budget dépassé'}]));
    await assert.rejects(a.api.refresh(), /Budget dépassé/);
    const b = setup(async () => { throw new TypeError('Failed to fetch'); });
    await assert.rejects(b.api.refresh(), /connexion au serveur a été interrompue/);
});
test('le délai client est affiché distinctement', async () => {
    const a = setup((_url, options) => new Promise((_resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(new Error('aborted')));
    }), {setTimeout: callback => { queueMicrotask(callback); return 1; }, clearTimeout() {}});
    await assert.rejects(a.api.refresh(), /dépassé le délai de 11 minutes/);
});
