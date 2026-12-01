// node --test tests/js/*.test.cjs — aucune dépendance npm.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const vm = require('node:vm');
const source = readFileSync(join(__dirname, '../../static/loading.js'), 'utf8');

function setup({readyState = 'complete'} = {}) {
    let now = 0;
    let sequence = 0;
    const timers = new Map();
    const docEvents = {};
    const winEvents = {};
    const navigations = [];
    const document = {readyState, baseURI: 'https://rh.example/accueil'};

    function element(attrs = {}, tagName = 'DIV') {
        const classes = new Set();
        const el = {
            isConnected: true, disabled: false, hidden: false, parentNode: null, tagName,
            children: [], attributes: attrs,
            get firstChild() { return el.children[0] ?? null; },
            getAttribute: name => attrs[name] ?? null,
            hasAttribute: name => Object.hasOwn(attrs, name),
            setAttribute(name, value) { attrs[name] = String(value); },
            removeAttribute(name) { delete attrs[name]; },
            closest(selector) {
                const key = selector.startsWith('[') ? selector.slice(1, -1) : null;
                return key && Object.hasOwn(attrs, key) ? {} : null;
            },
            contains: node => node === el || el.children.some(child => child.contains(node)),
            getClientRects: () => [{width: 100, height: 40}],
            querySelectorAll: () => [],
            insertBefore(node, reference) {
                const index = reference ? el.children.indexOf(reference) : -1;
                if (index < 0) el.children.push(node); else el.children.splice(index, 0, node);
                node.parentNode = el;
                return node;
            },
            removeChild(node) {
                const index = el.children.indexOf(node);
                if (index >= 0) el.children.splice(index, 1);
                node.parentNode = null;
                return node;
            },
            remove() { el.parentNode?.removeChild(el); },
            focus() { document.activeElement = el; },
            classList: {
                add: (...names) => names.forEach(name => classes.add(name)),
                remove: (...names) => names.forEach(name => classes.delete(name)),
                contains: name => classes.has(name),
            },
            classes,
        };
        return el;
    }

    document.body = element();
    document.documentElement = element();
    document.activeElement = document.body;
    document.createElement = tag => element({}, String(tag).toUpperCase());
    const main = element();
    const bar = element();
    bar.hidden = true;
    const blocker = element();
    blocker.hidden = true;
    const status = {textContent: ''};
    document.body.children = [main, status, blocker];
    document.getElementById = id => ({appLoading: bar, appLoadingStatus: status, appLoadingBlocker: blocker})[id];
    document.querySelector = () => null;
    document.addEventListener = (name, listener) => {docEvents[name] = listener;};
    const location = new URL(document.baseURI);
    location.assign = url => navigations.push(url);
    const window = {
        location,
        setTimeout(fn, delay = 0) {const id = ++sequence;timers.set(id, {at: now + delay, fn});return id;},
        clearTimeout: id => timers.delete(id),
        addEventListener: (name, listener) => {winEvents[name] = listener;},
    };
    vm.runInNewContext(source, {document, window, URL, Date: {now: () => now}});

    function advance(ms) {
        const until = now + ms;
        while (true) {
            const next = [...timers].filter(([, t]) => t.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
            if (!next) break;
            now = next[1].at;
            timers.delete(next[0]);
            next[1].fn();
        }
        now = until;
    }

    function event(type, data = {}) {
        return {type, defaultPrevented: false, stopped: false,
            preventDefault() {this.defaultPrevented = true;},
            stopImmediatePropagation() {this.stopped = true;}, ...data};
    }

    function click(attrs, options = {}) {
        const link = element(attrs);
        const e = event('click', {button: 0, target: {closest: () => link}, ...options});
        winEvents.click?.(e);
        if (!e.stopped) docEvents.click(e);
        return e;
    }

    function submit(attrs = {}, options = {}, buttonAttrs) {
        const e = event('submit', {target: element(attrs), ...options});
        if (buttonAttrs) e.submitter = element(buttonAttrs);
        winEvents.submit?.(e);
        if (!e.stopped) docEvents.submit(e);
        return e;
    }

    return {api: window.AppLoading, document, bar, blocker, main, status, advance, click, submit,
        winEvents, navigations, element, event};
}

function spinnerOf(button) {
    return button.children.find(child => child.classes?.has('app-loading-spinner')) || null;
}

test('start() allume la barre sous la navbar et bloque la page', () => {
    const h = setup();
    h.api.start();
    assert.equal(h.bar.hidden, false);
    assert.equal(h.status.textContent, 'Chargement en cours…');
    // Aucune modale, mais la page est bien figée.
    assert.equal(h.blocker.hidden, false);
    assert.equal(h.main.inert, true);
    assert.equal(h.document.body.classes.has('app-loading-active'), true);
});

test('la dernière fin éteint immédiatement la barre, même avant 120 ms', () => {
    const h = setup();
    const done = h.api.start();
    h.advance(15);
    done();
    assert.equal(h.bar.hidden, true);
    assert.equal(h.status.textContent, '');
});

test('deux opérations : une fin répétée ne masque pas la seconde', () => {
    const h = setup();
    const first = h.api.start();
    const second = h.api.start();
    first();
    first();
    assert.equal(h.bar.hidden, false);
    second();
    assert.equal(h.bar.hidden, true);
});

test('un bouton déclencheur porte l’attente, la barre reste éteinte', () => {
    const h = setup();
    const button = h.element();
    const done = h.api.start({button});
    assert.equal(h.bar.hidden, true);
    const spinner = spinnerOf(button);
    assert.ok(spinner, 'spinner inséré dans le bouton');
    assert.equal(button.getAttribute('aria-hidden'), null);
    assert.equal(spinner.getAttribute('aria-hidden'), 'true');
    assert.equal(button.classes.has('is-loading'), true);
    assert.equal(button.classes.has('app-loading-button'), true);
    assert.equal(button.getAttribute('aria-busy'), 'true');
    assert.equal(button.disabled, true);
    assert.equal(h.status.textContent, 'Chargement en cours…');
    done();
    assert.equal(spinnerOf(button), null);
    assert.equal(button.classes.has('is-loading'), false);
    assert.equal(button.hasAttribute('aria-busy'), false);
    assert.equal(button.disabled, false);
    assert.equal(h.status.textContent, '');
});

test('start(bouton) et un bouton déjà désactivé sont acceptés', () => {
    const h = setup();
    const button = h.element({disabled: ''});
    const done = h.api.start(button);
    assert.ok(spinnerOf(button));
    assert.equal(button.disabled, true);
    done();
    // L'état initial (désactivé) est restitué tel quel.
    assert.equal(button.disabled, true);
});

test('deux opérations sur le même bouton ne posent qu’un seul spinner', () => {
    const h = setup();
    const button = h.element();
    const first = h.api.start({button});
    const second = h.api.start({button});
    assert.equal(button.children.length, 1);
    first();
    assert.ok(spinnerOf(button), 'le second jeton retient le spinner');
    second();
    assert.equal(spinnerOf(button), null);
});

test('un bouton qui gère lui-même son attente bloque sans second indicateur', () => {
    const h = setup();
    const button = h.element({'data-loading-self': ''});
    const done = h.api.start({button});
    assert.equal(spinnerOf(button), null);
    assert.equal(button.disabled, false);
    assert.equal(h.bar.hidden, true, 'pas de barre : le bouton porte déjà l’attente');
    assert.equal(h.blocker.hidden, false, 'la page est bloquée quand même');
    assert.equal(h.main.inert, true);
    done();
    assert.equal(h.blocker.hidden, true);
});

test('soumission native : le spinner va dans le bouton submitter', () => {
    const h = setup();
    const e = h.submit({method: 'post', action: '/employes/add'}, {}, {type: 'submit'});
    h.advance(0);
    assert.equal(h.bar.hidden, true);
    assert.ok(spinnerOf(e.submitter));
    assert.equal(e.submitter.disabled, true);
    h.advance(30000);
    assert.equal(spinnerOf(e.submitter), null);
    assert.equal(e.submitter.disabled, false);
});

test('soumission sans submitter ou auto-gérée : barre ou rien', () => {
    const h = setup();
    h.submit({method: 'post', action: '/employes/add'});
    h.advance(0);
    assert.equal(h.bar.hidden, false);

    const self = setup();
    const e = self.submit({method: 'post', action: '/login'}, {}, {'data-loading-self': ''});
    self.advance(500);
    assert.equal(self.bar.hidden, true, 'le bouton de connexion gère son propre spinner');
    assert.equal(spinnerOf(e.submitter), null);
    assert.equal(self.blocker.hidden, false, 'la page est bloquée pendant la connexion');
});

test('soumissions exclues : dialog, nouvel onglet, externe, annulée, data-no-loading', () => {
    for (const [attrs, options, button] of [
        [{method: 'dialog'}], [{target: '_blank'}], [{'data-no-loading': ''}],
        [{action: '/employes/add'}, {defaultPrevented: true}], [{action: 'https://external.example/'}],
        [{action: '/employes/add'}, {}, {formtarget: '_blank'}],
        [{action: '/employes/add'}, {}, {'data-no-loading': ''}],
        [{action: '/employes/add'}, {}, {formmethod: 'dialog'}],
        [{action: '/employes/add'}, {}, {formaction: 'https://external.example/'}],
    ]) {
        const h = setup();
        const e = h.submit(attrs, options, button);
        h.advance(500);
        assert.equal(h.bar.hidden, true, JSON.stringify([attrs, options, button]));
        if (e.submitter) assert.equal(spinnerOf(e.submitter), null);
    }
});

test('navigation interne : barre visible puis garde-fou de 30 s', () => {
    const h = setup();
    h.click({href: '/employes'});
    h.advance(0);
    assert.equal(h.bar.hidden, false);
    h.advance(29999);
    assert.equal(h.bar.hidden, false);
    h.advance(1);
    assert.equal(h.bar.hidden, true);
});

test('ancres, téléchargements, exports et liens externes restent silencieux', () => {
    for (const [attrs, options] of [
        [{href: '#section'}], [{href: '/accueil#section'}], [{href: ''}],
        [{href: 'mailto:rh@example.test'}], [{href: 'https://external.example/'}],
        [{href: '/fichier', download: ''}], [{href: '/export', 'data-no-loading': ''}],
        [{href: '/employes', target: '_blank'}], [{href: '/employes'}, {ctrlKey: true}],
        [{href: '/employes'}, {metaKey: true}], [{href: '/employes'}, {shiftKey: true}],
        [{href: '/employes'}, {altKey: true}], [{href: '/employes'}, {button: 1}],
        [{href: '/employes/add'}, {defaultPrevented: true}],
    ]) {
        const h = setup();
        h.click(attrs, options);
        h.advance(500);
        assert.equal(h.bar.hidden, true, JSON.stringify([attrs, options]));
    }
});

test('les interactions sont bloquées pendant le chargement', () => {
    const h = setup();
    h.api.start();
    assert.equal(h.blocker.hidden, false);
    assert.equal(h.main.inert, true);
    assert.equal(h.document.body.classes.has('app-loading-active'), true);
    assert.equal(h.document.documentElement.classes.has('app-loading-active'), true);
    for (const type of ['click', 'dblclick', 'pointerdown', 'pointerup', 'mousedown', 'mouseup',
        'touchstart', 'touchend', 'contextmenu', 'dragstart', 'dragover', 'drop', 'submit',
        'keydown', 'keyup', 'keypress', 'wheel', 'touchmove']) {
        const e = h.event(type, {key: 'Escape', touches: [{}]});
        h.winEvents[type](e);
        assert.equal(e.defaultPrevented, true, type);
        assert.equal(e.stopped, true, type);
    }
});

test('un clic déclenché pendant le chargement n’atteint jamais la page', () => {
    const h = setup();
    h.api.start();
    const e = h.click({href: '/autre-page'});
    assert.equal(e.stopped, true);
});

test('les raccourcis du navigateur restent possibles, pas ceux de la page', () => {
    const h = setup();
    h.api.start();
    for (const data of [{key: 'r', ctrlKey: true}, {key: 'ArrowLeft', altKey: true}, {key: 'F5'}]) {
        const e = h.event('keydown', data);
        h.winEvents.keydown(e);
        assert.equal(e.defaultPrevented, false, data.key);
        assert.equal(e.stopped, true, data.key);
    }
});

test('la libération rend la page interactive et le focus revient', () => {
    const h = setup();
    const input = h.element();
    h.document.activeElement = input;
    const done = h.api.start();
    h.document.activeElement = h.document.body;
    done();
    assert.equal(h.blocker.hidden, true);
    assert.equal(h.main.inert, false);
    assert.equal(h.document.body.classes.has('app-loading-active'), false);
    assert.equal(h.document.activeElement, input);
    const e = h.event('click');
    h.winEvents.click(e);
    assert.equal(e.defaultPrevented, false);
    assert.equal(e.stopped, false);
});

test('une zone déjà inerte le reste après la libération', () => {
    const h = setup();
    const shell = h.element();
    shell.inert = true;
    h.document.body.children.push(shell);
    const done = h.api.start();
    assert.equal(shell.inert, true);
    done();
    assert.equal(shell.inert, true, 'la navbar purgée reste inerte');
    assert.equal(h.main.inert, false);
});

test('une opération dans un bouton bloque aussi la page, sans afficher la barre', () => {
    const h = setup();
    const button = h.element();
    const done = h.api.start({button});
    assert.equal(h.blocker.hidden, false);
    assert.equal(h.main.inert, true);
    assert.equal(h.bar.hidden, true);
    done();
    assert.equal(h.blocker.hidden, true);
    assert.equal(h.main.inert, false);
});

test('le garde-fou de navigation ne relâche pas une opération en cours', () => {
    const h = setup();
    h.click({href: '/employes'});
    h.advance(0);
    const done = h.api.start();
    h.advance(31000);
    assert.equal(h.blocker.hidden, false);
    done();
    assert.equal(h.blocker.hidden, true);
});

test('un bouton de formulaire dans une carte-lien ne déclenche pas la barre', () => {
    const h = setup();
    const link = h.element({href: '/competences/7'});
    const button = h.element();
    link.children.push(button);
    h.click({}, {target: {closest: selector => selector === 'a[href]' ? link : button}});
    h.advance(0);
    assert.equal(h.bar.hidden, true);
});

test('navigate() affiche la barre pour une cible interne seulement', () => {
    const h = setup();
    h.api.navigate('/employes');
    assert.deepEqual(h.navigations, ['/employes']);
    assert.equal(h.bar.hidden, false);
    h.advance(30000);
    assert.equal(h.bar.hidden, true);

    const other = setup();
    other.api.navigate('https://external.example/page');
    assert.deepEqual(other.navigations, ['https://external.example/page']);
    assert.equal(other.bar.hidden, true);
});

test('navigate() peut loger l’attente dans un bouton', () => {
    const h = setup();
    const button = h.element();
    h.api.navigate('/employes', {button});
    assert.ok(spinnerOf(button));
    assert.equal(h.bar.hidden, true);
});

test('pageshow remet tout à zéro, y compris les attentes silencieuses', () => {
    const h = setup();
    h.api.start({silent: true});
    assert.equal(h.blocker.hidden, false);
    h.winEvents.pageshow();
    assert.equal(h.blocker.hidden, true, 'aucune attente silencieuse oubliée');
});

test('pageshow remet tout à zéro, y compris les spinners de bouton', () => {
    const h = setup();
    const button = h.element();
    const old = h.api.start({button});
    h.winEvents.pageshow();
    assert.equal(h.bar.hidden, true);
    assert.equal(spinnerOf(button), null);
    assert.equal(button.disabled, false);
    const current = h.api.start();
    old();
    assert.equal(h.bar.hidden, false);
    current();
    assert.equal(h.bar.hidden, true);
});

test('le chargement initial se termine à load puis pageshow', () => {
    const h = setup({readyState: 'interactive'});
    assert.equal(h.bar.hidden, false);
    h.winEvents.load();
    assert.equal(h.bar.hidden, true);
    h.winEvents.pageshow();
    assert.equal(h.bar.hidden, true);
});
