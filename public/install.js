// language: JavaScript, file: public/install.js — install-app prompt for mobile + desktop
// Chrome/Edge/Android use the native beforeinstallprompt; iOS/Safari/Firefox get manual steps.
(() => {
  'use strict';

  const SNOOZE_KEY = 'adiat_install_prompt_at';
  const SNOOZE_MS = 2 * 24 * 60 * 60 * 1000;
  const SHOW_DELAY_MS = 1600;

  let deferredPrompt = null;
  let shown = false;
  let installed = false;
  let helpBox = null;

  const standalone = () => {
    try {
      return window.matchMedia('(display-mode: standalone)').matches ||
        window.matchMedia('(display-mode: fullscreen)').matches ||
        window.navigator.standalone === true;
    } catch (e) { return false; }
  };

  const snoozed = () => {
    try {
      const at = Number(localStorage.getItem(SNOOZE_KEY) || 0);
      return at > 0 && Date.now() - at < SNOOZE_MS;
    } catch (e) { return false; }
  };

  const ua = () => String(navigator.userAgent || '');
  const isIos = () => /iphone|ipad|ipod/i.test(ua()) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const isAndroid = () => /android/i.test(ua());
  const isSafari = () => /safari/i.test(ua()) && !/chrome|chromium|crios|edg|opr|android/i.test(ua());
  const isFirefox = () => /firefox|fxios/i.test(ua());

  function dismiss() {
    try { localStorage.setItem(SNOOZE_KEY, String(Date.now())); } catch (e) { /* ignore */ }
    hideCard();
  }

  function hideCard() {
    const el = document.getElementById('pwaInstallCard');
    if (!el) return;
    el.classList.remove('is-in');
    setTimeout(() => { try { el.remove(); } catch (e) { /* ignore */ } }, 280);
  }

  function buildCard() {
    if (document.getElementById('pwaInstallCard')) return;
    const card = document.createElement('div');
    card.id = 'pwaInstallCard';
    card.className = 'pwa-install';
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-label', 'Install Adiat Wingo app');
    card.innerHTML = [
      '<button class="pwa-install-x" type="button" aria-label="Bondho koro">&times;</button>',
      '<div class="pwa-install-icon" aria-hidden="true"><img src="/icons/icon-192.png" alt=""></div>',
      '<div class="pwa-install-copy">',
      '  <div class="pwa-install-kicker">APP INSTALL</div>',
      '  <div class="pwa-install-title">Adiat Wingo app hisebe chalu koro</div>',
      '  <div class="pwa-install-sub">Phone ar desktop e fullscreen, fast — browser tab chara.</div>',
      '</div>',
      '<div class="pwa-install-actions">',
      '  <button class="pwa-install-go" type="button">Install app</button>',
      '  <button class="pwa-install-later" type="button">Pora kore</button>',
      '</div>'
    ].join('');
    document.body.appendChild(card);
    requestAnimationFrame(() => card.classList.add('is-in'));
    card.querySelector('.pwa-install-x').addEventListener('click', dismiss);
    card.querySelector('.pwa-install-later').addEventListener('click', dismiss);
    card.querySelector('.pwa-install-go').addEventListener('click', install);
  }

  function showCard() {
    if (shown || installed || standalone() || snoozed() || !document.body) return;
    shown = true;
    buildCard();
  }

  function manualSteps() {
    if (isIos()) {
      return '<b>iPhone / iPad:</b> Safari te niche <b>Share</b> button tap koro &rarr; <b>Add to Home Screen</b> &rarr; <b>Add</b>.';
    }
    if (isSafari()) {
      return '<b>Mac Safari:</b> <b>File</b> menu &rarr; <b>Add to Dock</b> (ba <b>Share</b> &rarr; <b>Add to Home Screen</b>).';
    }
    if (isAndroid()) {
      return '<b>Android Chrome:</b> upor dan konar menu (&vellip;) &rarr; <b>Add to Home screen</b> / <b>Install app</b> chapo.';
    }
    if (isFirefox()) {
      return '<b>Firefox:</b> address bar er pashe <b>Install</b> icon ba menu (&vellip;) &rarr; <b>Install app</b> chapo. Na pele Chrome/Edge diye kholo.';
    }
    return '<b>Desktop:</b> address bar er dan dike <b>Install</b> icon ba browser menu (&vellip;) &rarr; <b>Install app</b> / <b>Apps &rarr; Install this site as an app</b> chapo.';
  }

  function showHelp() {
    if (!helpBox) {
      helpBox = document.createElement('div');
      helpBox.id = 'pwaInstallHelp';
      helpBox.className = 'pwa-install-help';
      helpBox.innerHTML = [
        '<div class="pwa-install-help-card" role="dialog" aria-label="Manual app install">',
        '  <div class="pwa-install-kicker">MANUAL INSTALL</div>',
        '  <div class="pwa-install-help-title">Ei browser e auto install prompt nei</div>',
        '  <div class="pwa-install-help-body"></div>',
        '  <button class="pwa-install-go" type="button">Bujhechi</button>',
        '</div>'
      ].join('');
      document.body.appendChild(helpBox);
      helpBox.querySelector('.pwa-install-go').addEventListener('click', () => { helpBox.remove(); helpBox = null; });
      helpBox.addEventListener('click', e => { if (e.target === helpBox) { helpBox.remove(); helpBox = null; } });
    }
    helpBox.querySelector('.pwa-install-help-body').innerHTML = manualSteps();
    requestAnimationFrame(() => helpBox.classList.add('is-in'));
  }

  async function install() {
    if (deferredPrompt) {
      const evt = deferredPrompt;
      deferredPrompt = null;
      try {
        evt.prompt();
        const choice = await evt.userChoice;
        if (choice && choice.outcome === 'accepted') {
          installed = true;
          hideCard();
          return;
        }
        dismiss();
        return;
      } catch (e) { /* fall back to manual steps */ }
    }
    showHelp();
  }

  window.addEventListener('beforeinstallprompt', e => {
    e.preventDefault();
    deferredPrompt = e;
    showCard();
  });

  window.addEventListener('appinstalled', () => {
    installed = true;
    deferredPrompt = null;
    try { localStorage.removeItem(SNOOZE_KEY); } catch (e) { /* ignore */ }
    hideCard();
    if (helpBox) { helpBox.remove(); helpBox = null; }
  });

  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('/sw.js').catch(() => { /* offline shell unavailable */ });
    });
  }

  const boot = () => setTimeout(showCard, SHOW_DELAY_MS);
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
