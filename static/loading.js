(() => {
    'use strict';

    // Indicateur global :
    //  - une barre progressive fine, collée sous la barre de navigation ;
    //  - un spinner DANS le bouton quand c'est lui qui déclenche l'action,
    //    exactement comme le bouton de connexion (#loginSubmit) ;
    //  - toutes les interactions de la page sont bloquées pendant l'attente
    //    (couche transparente + `inert` + interception en capture).
    const bar = document.getElementById('appLoading');
    const status = document.getElementById('appLoadingStatus');
    const blocker = document.getElementById('appLoadingBlocker');
    if (!bar || !status) return;

    const NAVIGATION_TIMEOUT = 30000;
    const ANNOUNCEMENT = 'Chargement en cours…';
    const SELF_MANAGED = 'data-loading-self';

    // Trois familles de jetons : ceux qui allument la barre, ceux qui allument
    // un bouton et ceux dont l'attente est déjà visible ailleurs. Toutes
    // bloquent la page ; la barre reste visible tant qu'il en reste une.
    const barTokens = new Set();
    // Attentes déjà affichées ailleurs (bouton de connexion, inscription) : on
    // ne les redessine pas, mais elles bloquent la page comme les autres.
    const silentTokens = new Set();
    const buttons = new Map(); // bouton -> {tokens: Set, disabled: boolean, spinner: Element}
    let navigationDone = null;
    let navigationTimer = null;
    let locked = false;
    let previousFocus = null;
    let inerted = [];

    function busy() {
        return barTokens.size > 0 || silentTokens.size > 0 || buttons.size > 0;
    }

    function sync() {
        bar.hidden = barTokens.size === 0;
        const text = busy() ? ANNOUNCEMENT : '';
        if (status.textContent !== text) status.textContent = text;
        if (busy()) block();
        else unblock();
    }

    function usable(target) {
        return target && target !== document.body && target !== document.documentElement
            && target.isConnected && !target.disabled && !target.closest('[inert]')
            && !(blocker && blocker.contains(target)) && target.getClientRects().length > 0;
    }

    function restoreFocus() {
        const surface = document.querySelector('#formModal.show')
            || document.querySelector('#genericConfirmModal.show, #deleteModal.show')
            || document.querySelector('.activity-panel-layer.is-open .activity-panel');
        let target = usable(previousFocus) ? previousFocus : null;
        if (surface && (!target || !surface.contains(target))) {
            const fields = 'input:not([type="hidden"]):not([disabled]), select:not([disabled]), textarea:not([disabled])';
            target = Array.from(surface.querySelectorAll(fields)).find(usable)
                || Array.from(surface.querySelectorAll('button:not([disabled]), a[href]')).find(usable);
        }
        if (!surface) {
            // Le script de connexion a pu demander ce focus alors que le
            // document était encore inerte pendant son chargement initial.
            target = document.querySelector('input[type="password"][aria-invalid="true"]')
                || target || document.querySelector('[autofocus]');
        }
        if (usable(target) && document.activeElement !== target) target.focus({preventScroll: true});
        previousFocus = null;
    }

    // La page entière devient inerte : la barre et l'annonce vocale restent
    // les seuls éléments actifs, et restent visibles.
    function inertTargets() {
        return Array.from(document.body.children).filter(node =>
            node !== status && node !== blocker
            && !['SCRIPT', 'STYLE', 'LINK', 'TEMPLATE'].includes(node.tagName));
    }

    function block() {
        if (locked) return;
        previousFocus = document.activeElement;
        locked = true;
        document.documentElement.classList.add('app-loading-active');
        document.body.classList.add('app-loading-active');
        if (blocker) blocker.hidden = false;
        // On mémorise l'état d'origine : une zone déjà inerte (navbar d'un
        // instantané purgé) doit le rester après la libération.
        inerted = inertTargets().map(node => ({node, wasInert: node.inert === true || node.hasAttribute('inert')}));
        for (const {node} of inerted) node.inert = true;
    }

    function unblock() {
        if (!locked) return;
        locked = false;
        document.documentElement.classList.remove('app-loading-active');
        document.body.classList.remove('app-loading-active');
        if (blocker) blocker.hidden = true;
        for (const {node, wasInert} of inerted) if (!wasInert) node.inert = false;
        inerted = [];
        restoreFocus();
    }

    // Filet de sécurité : `inert` ne couvre pas les anciens navigateurs, et la
    // couche transparente ne suffit pas au clavier ni à la molette.
    function blockInteraction(event) {
        if (!locked) return;
        if (event.type.startsWith('key')) {
            // Les raccourcis du navigateur (recharger, retour…) restent
            // utilisables, mais aucun raccourci de la page ne reçoit l'événement.
            if (!event.ctrlKey && !event.metaKey && !event.altKey && !/^F\d+$/.test(event.key)) {
                event.preventDefault();
            }
        } else if (event.type !== 'touchmove' || event.touches.length < 2) {
            event.preventDefault();
        }
        event.stopImmediatePropagation();
    }

    function element(value) {
        return Boolean(value) && typeof value === 'object'
            && typeof value.getAttribute === 'function'
            && typeof value.insertBefore === 'function'
            && Boolean(value.classList);
    }

    function selfManaged(control) {
        return Boolean(control && typeof control.closest === 'function'
            && control.closest('[' + SELF_MANAGED + ']'));
    }

    // Accepte start(), start(bouton), start({button}) et start({silent}).
    function optionButton(options) {
        if (!options || typeof options !== 'object') return null;
        const candidate = element(options) ? options : options.button;
        return element(candidate) ? candidate : null;
    }

    function beginButton(button, token) {
        let state = buttons.get(button);
        if (!state) {
            state = {
                tokens: new Set(),
                disabled: button.disabled === true || button.hasAttribute('disabled'),
                spinner: null,
            };
            buttons.set(button, state);
        }
        if (!state.tokens.size) {
            state.spinner = document.createElement('span');
            state.spinner.classList.add('app-loading-spinner');
            state.spinner.setAttribute('aria-hidden', 'true');
            button.insertBefore(state.spinner, button.firstChild || null);
            button.classList.add('app-loading-button', 'is-loading');
            button.setAttribute('aria-busy', 'true');
            // Un lien déguisé en bouton n'a pas de propriété `disabled`.
            if ('disabled' in button) button.disabled = true;
            else button.setAttribute('aria-disabled', 'true');
        }
        state.tokens.add(token);
    }

    function endButton(button, token) {
        const state = buttons.get(button);
        if (!state || !state.tokens.delete(token) || state.tokens.size) return;
        buttons.delete(button);
        const spinner = state.spinner;
        if (spinner?.parentNode) spinner.parentNode.removeChild(spinner);
        else if (typeof spinner?.remove === 'function') spinner.remove();
        button.classList.remove('app-loading-button', 'is-loading');
        button.removeAttribute('aria-busy');
        if ('disabled' in button) button.disabled = state.disabled;
        else button.removeAttribute('aria-disabled');
    }

    // Chaque opération possède sa fin idempotente. Ni délai d'affichage ni
    // durée minimale : la barre suit exactement les opérations en cours.
    function start(options) {
        const token = {};
        const candidate = optionButton(options);
        // Un bouton qui gère son propre spinner (connexion, inscription) bloque
        // la page sans qu'on ajoute un second indicateur dedans.
        const button = candidate && !selfManaged(candidate) ? candidate : null;
        const silent = !button && Boolean(candidate || (options && options.silent));
        if (button) beginButton(button, token);
        else if (silent) silentTokens.add(token);
        else barTokens.add(token);
        sync();
        return () => {
            if (button) endButton(button, token);
            else if (!(silent ? silentTokens.delete(token) : barTokens.delete(token))) return;
            sync();
        };
    }

    function stopNavigation() {
        window.clearTimeout(navigationTimer);
        navigationTimer = null;
        if (navigationDone) navigationDone();
        navigationDone = null;
    }

    function startNavigation(options) {
        if (navigationDone) return;
        navigationDone = start(options);
        // Une navigation native n'expose pas de promesse de fin.
        navigationTimer = window.setTimeout(stopNavigation, NAVIGATION_TIMEOUT);
    }

    function navigate(url, options) {
        // Une cible externe sort du périmètre : le navigateur s'en charge,
        // sans indicateur local.
        if (!internalUrl(url)) {
            window.location.assign(url);
            return;
        }
        startNavigation(options);
        try {
            window.location.assign(url);
        } catch (error) {
            stopNavigation();
            throw error;
        }
    }

    function reset() {
        barTokens.clear();
        silentTokens.clear();
        window.clearTimeout(navigationTimer);
        navigationTimer = null;
        navigationDone = null;
        for (const button of Array.from(buttons.keys())) {
            const state = buttons.get(button);
            for (const token of Array.from(state.tokens)) endButton(button, token);
        }
        buttons.clear();
        sync();
    }

    function sameWindow(target) {
        const baseTarget = document.querySelector('base[target]')?.getAttribute('target');
        return !(target || baseTarget) || (target || baseTarget).toLowerCase() === '_self';
    }

    function internalUrl(value) {
        try {
            const url = new URL(value, document.baseURI);
            return ['http:', 'https:'].includes(url.protocol)
                && url.origin === window.location.origin ? url : null;
        } catch (error) {
            return null;
        }
    }

    ['click', 'dblclick', 'pointerdown', 'pointerup', 'mousedown', 'mouseup',
     'touchstart', 'touchend', 'contextmenu', 'dragstart', 'dragover', 'drop',
     'submit', 'keydown', 'keyup', 'keypress', 'wheel', 'touchmove'].forEach(type => {
        window.addEventListener(type, blockInteraction, {capture: true, passive: false});
    });

    // La capture voit aussi les liens du tiroir mobile (stopPropagation).
    // La tâche différée laisse les handlers terminer : un preventDefault
    // utilisé par une popup n'est pas pris pour une navigation native.
    document.addEventListener('click', event => {
        if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
        const link = event.target.closest('a[href]');
        const control = event.target.closest('button, input, select, textarea, form');
        if (!link || (control && control !== link && link.contains(control))) return;
        window.setTimeout(() => {
            if (event.defaultPrevented || link.closest('[data-no-loading]')
                || link.hasAttribute('download') || !sameWindow(link.getAttribute('target'))) return;
            const href = (link.getAttribute('href') || '').trim();
            if (!href || href.startsWith('#')) return;
            const url = internalUrl(href);
            if (!url) return;
            if (url.pathname === window.location.pathname
                && url.search === window.location.search && url.hash) return;
            startNavigation();
        }, 0);
    }, true);

    document.addEventListener('submit', event => {
        const form = event.target;
        const button = event.submitter;
        window.setTimeout(() => {
            if (event.defaultPrevented || form.closest('[data-no-loading]')
                || button?.closest('[data-no-loading]')) return;
            const target = button?.getAttribute('formtarget') ?? form.getAttribute('target');
            const method = button?.getAttribute('formmethod') || form.getAttribute('method') || 'get';
            const action = button?.getAttribute('formaction') || form.getAttribute('action') || window.location.href;
            if (method.toLowerCase() === 'dialog' || !sameWindow(target) || !internalUrl(action)) return;
            // Un bouton déclencheur porte l'attente ; sans lui, barre globale.
            startNavigation({button});
        }, 0);
    }, true);

    // Les fetch non suivis (polling) restent silencieux. Aucun prototype natif
    // n'est remplacé ; l'API existante des popups et panneaux reste identique.
    // navigate(url) et navigate(url, {button}) restent les points d'entrée.
    window.AppLoading = Object.freeze({start, navigate});
    window.addEventListener('pageshow', event => {
        // pageshow initial arrive après DOMContentLoaded : ne pas annuler
        // l'opération de préchargement qui possède encore son propre jeton.
        if (!event?.persisted && window.AppSnapshot?.loading) return;
        reset();
    });
    if (document.readyState !== 'complete') {
        const done = start();
        window.addEventListener('load', done, {once: true});
    }
})();
