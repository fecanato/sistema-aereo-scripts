// ==UserScript==
// @name         Sistema Aéreo - Automação de Pré-Alerta
// @namespace    https://fedex.aereo.controle.operacional
// @version      13.3
// @description  Abre automaticamente 'Cadastrar AWB' ao carregar a tela inicial do Power Apps e preenche os 13 campos do Pré-Alerta assim que o formulário carrega.
// @author       Controle Operacional Aéreo FedEx
// @match        *://apps.powerapps.com/*
// @match        *://*.powerapps.com/*
// @match        *://*.powerplatform.com/*
// @match        *://*.dynamics.com/*
// @match        *://*.microsoft.com/*
// @grant        unsafeWindow
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_xmlhttpRequest
// @connect      megozyczcjpqqozbdqrn.supabase.co
// @run-at       document-idle
// @updateURL    https://raw.githubusercontent.com/fecanato/sistema-aereo-scripts/main/fedex_prealerta_powerapps_user.js
// @downloadURL  https://raw.githubusercontent.com/fecanato/sistema-aereo-scripts/main/fedex_prealerta_powerapps_user.js
// ==/UserScript==

(function () {
  'use strict';

  const SUPABASE_URL = 'https://megozyczcjpqqozbdqrn.supabase.co/rest/v1/minutas';
  const SUPABASE_KEY = 'sb_publishable_76xL9ys9iOhpK7nzNtX5mw_VZD3yKot';
  const QUEUE_ROW_ID = '__SYS_PREALERTA_QUEUE__';
  const IS_TOP_WINDOW = (window === window.top);

  let currentPayload = null;
  let fillInProgress = false;
  let autoNavInProgress = false;
  let initLoopInFlight = false;
  let lastAutoFilledBlockKey = '';
  let lastAutoClickedCadastrarKey = '';
  let cadastrarReadySinceTs = 0;
  let saveHookInstalledDocs = new WeakSet();

  const sleep = (ms) => new Promise(r => setTimeout(r, ms));

  function normalizeText(s) {
    return String(s || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/\s+/g, ' ')
      .toUpperCase()
      .trim();
  }

  function normalizePowerAppsIata3(rawDest, rawBlockId) {
    const combined = `${rawBlockId || ''} ${rawDest || ''}`
      .replace(/\|(DG|PALLET)/gi, ' ')
      .replace(/\b(DG|PALLET|SACA|CAIXAS|CAIXA|FORMAL|VIA)\b/gi, ' ')
      .toUpperCase();

    if (/\b(ITN|ITNA|IOS|ITN_IOS_TXT)\b/.test(combined) || combined.includes('ITN/IOS') || combined.includes('ITN_IOS')) {
      return 'IOS';
    }
    if (/\b(JPA|JPAA|JOAO_PESSOA_VIA_RECIFE)\b/.test(combined) || combined.includes('JOAO_PESSOA')) {
      return 'REC';
    }
    if (/\b(FOR|FORA)\b/.test(combined) || combined.includes('FORTALEZA')) {
      return 'FOR';
    }
    if (/\b(BSB|BSBA)\b/.test(combined) || combined.includes('BRASILIA')) {
      return 'BSB';
    }

    const cleanDest = String(rawDest || rawBlockId || '')
      .replace(/\|(DG|PALLET)$/i, '')
      .replace(/\b(DG|PALLET|SACA|CAIXAS|CAIXA|FORMAL)\b/gi, '')
      .trim()
      .toUpperCase();

    const firstToken = cleanDest.split(/[\s\/_-]+/)[0] || '';
    let code3 = firstToken.length === 4 && firstToken.endsWith('A') ? firstToken.slice(0, 3) : firstToken.slice(0, 3);
    if (code3 === 'ITN') code3 = 'IOS';
    if (code3 === 'JPA') code3 = 'REC';
    return code3 || 'BSB';
  }

  function sanitizePayloadIata(p) {
    if (!p || typeof p !== 'object') return p;
    p.destino = normalizePowerAppsIata3(p.destino || p.blockLabel, p.blockId);
    if (p.origem) {
      p.origem = String(p.origem).trim().toUpperCase().slice(0, 3) || 'GRU';
    }
    const roundIntPeso = (v) => {
      if (v === undefined || v === null || v === '') return '0';
      let s = String(v).trim().replace(/[^\d.,-]/g, '');
      if (!s) return '0';
      if (s.includes('.') && s.includes(',')) s = s.replace(/\./g, '').replace(',', '.');
      else if (s.includes(',')) s = s.replace(',', '.');
      const n = parseFloat(s);
      if (!Number.isFinite(n) || n <= 0) return '0';
      const fl = Math.floor(n);
      const fr = n - fl;
      return String(Math.max(1, (fr > 0.5000001) ? (fl + 1) : fl));
    };
    if (p.pesoReal !== undefined && p.pesoReal !== null) {
      p.pesoReal = roundIntPeso(p.pesoReal);
    }
    if (p.pesoTaxado !== undefined && p.pesoTaxado !== null) {
      p.pesoTaxado = roundIntPeso(p.pesoTaxado);
    }
    if (p.valorTotal !== undefined && p.valorTotal !== null) {
      p.valorTotal = String(p.valorTotal).replace('.', ',');
    }
    return p;
  }

  function cloudRequest(method, url, bodyObj = null, tokenOverride = '') {
    return new Promise((resolve) => {
      const authToken = tokenOverride || (currentPayload && currentPayload.authJwt) || SUPABASE_KEY;
      const headers = {
        apikey: SUPABASE_KEY,
        Authorization: `Bearer ${authToken}`,
        'Content-Type': 'application/json'
      };
      if (method === 'POST') {
        headers.Prefer = 'resolution=merge-duplicates,return=minimal';
      }
      if (typeof GM_xmlhttpRequest === 'function') {
        GM_xmlhttpRequest({
          method,
          url,
          headers,
          data: bodyObj ? JSON.stringify(bodyObj) : undefined,
          onload: (res) => {
            if (res.status >= 200 && res.status < 300) {
              try { resolve(res.responseText ? JSON.parse(res.responseText) : true); }
              catch (e) { resolve(true); }
            } else {
              resolve(null);
            }
          },
          onerror: () => resolve(null)
        });
      } else {
        fetch(url, {
          method,
          headers,
          body: bodyObj ? JSON.stringify(bodyObj) : undefined
        })
          .then(r => r.ok ? (method === 'GET' ? r.json() : true) : null)
          .then(resolve)
          .catch(() => resolve(null));
      }
    });
  }

  function checkUrlHashForPayload() {
    try {
      const hash = window.location.hash || '';
      const m = hash.match(/fedex_pa=([^&]+)/);
      if (m && m[1]) {
        const jsonStr = decodeURIComponent(escape(atob(decodeURIComponent(m[1]))));
        const parsed = sanitizePayloadIata(JSON.parse(jsonStr));
        if (parsed && parsed.blockId) {
          saveLocalPayload(parsed);
        }
      }
    } catch (e) {}
  }

  function saveLocalPayload(p) {
    if (!p || !p.blockId) return;
    p = sanitizePayloadIata(p);
    currentPayload = p;
    try { localStorage.setItem('fedex_pa_active_payload', JSON.stringify(p)); } catch (e) {}
    try { if (typeof GM_setValue === 'function') GM_setValue('fedex_pa_active_payload', JSON.stringify(p)); } catch (e) {}
  }

  function loadLocalPayload() {
    try {
      if (typeof GM_getValue === 'function') {
        const raw = GM_getValue('fedex_pa_active_payload', '');
        if (raw) {
          const p = sanitizePayloadIata(JSON.parse(raw));
          if (p && p.blockId) return p;
        }
      }
    } catch (e) {}
    try {
      const raw = localStorage.getItem('fedex_pa_active_payload');
      if (raw) {
        const p = sanitizePayloadIata(JSON.parse(raw));
        if (p && p.blockId) return p;
      }
    } catch (e) {}
    return null;
  }

  async function fetchCloudQueuePayload() {
    const rows = await cloudRequest('GET', `${SUPABASE_URL}?select=dados,status&id=eq.${QUEUE_ROW_ID}`);
    if (Array.isArray(rows) && rows[0] && rows[0].status === 'PENDENTE' && rows[0].dados && rows[0].dados.blockId) {
      const d = sanitizePayloadIata(rows[0].dados);
      if (!d.timestamp || (Date.now() - Number(d.timestamp)) < 45 * 60 * 1000) {
        return d;
      }
    }
    return null;
  }

  async function notifyPreAlertaConcluido(payload) {
    if (!payload || !payload.blockId) return;
    const jwtForCloud = payload.authJwt || (currentPayload && currentPayload.authJwt) || '';
    const { authJwt: _omitJwt, ...safePayload } = payload;
    const doneData = {
      ...safePayload,
      status: 'CONCLUIDO',
      completedAt: Date.now()
    };
    try { localStorage.removeItem('fedex_pa_active_payload'); } catch (e) {}
    try { if (typeof GM_setValue === 'function') GM_setValue('fedex_pa_active_payload', ''); } catch (e) {}

    try {
      if (!IS_TOP_WINDOW && window.top) {
        window.top.postMessage({ type: 'FEDEX_PA_SALVAR_CLICKED', payload: doneData }, '*');
      }
      if (window.opener) {
        window.opener.postMessage({ type: 'PREALERTA_CONCLUIDO', payload: doneData }, '*');
      }
      if (window.top && window.top.opener) {
        window.top.opener.postMessage({ type: 'PREALERTA_CONCLUIDO', payload: doneData }, '*');
      }
    } catch (e) {}

    await cloudRequest('POST', `${SUPABASE_URL}?on_conflict=id`, [{
      id: QUEUE_ROW_ID,
      destino: payload.blockId,
      cia: payload.cia || 'TAM',
      operador: 'POWERAPPS_TAMPERMONKEY',
      status: 'CONCLUIDO',
      operacao: payload.opId || 'ATIVA',
      dados: doneData
    }], jwtForCloud);

    updateHudStatus('✅ SALVO! Status atualizado p/ Pré-Alerta Concluído no Controle Operacional.', '#10b981');
  }

  function getAllAccessibleDocuments(rootDoc = document) {
    const docs = [rootDoc];
    try {
      const iframes = Array.from(rootDoc.querySelectorAll('iframe'));
      for (const ifr of iframes) {
        try {
          if (ifr.contentDocument) {
            docs.push(...getAllAccessibleDocuments(ifr.contentDocument));
          }
        } catch (e) {}
      }
    } catch (e) {}
    return docs;
  }

  function broadcastToChildIframes(msgObj, rootDoc = document) {
    try {
      const iframes = Array.from(rootDoc.querySelectorAll('iframe'));
      for (const ifr of iframes) {
        try {
          if (ifr.contentWindow) {
            ifr.contentWindow.postMessage(msgObj, '*');
          }
          if (ifr.contentDocument) {
            broadcastToChildIframes(msgObj, ifr.contentDocument);
          }
        } catch (e) {}
      }
    } catch (e) {}
  }

  function getPageWindow(doc) {
    try {
      if (doc && doc.defaultView) {
        return doc.defaultView.wrappedJSObject || doc.defaultView;
      }
    } catch (e) {}
    return (typeof unsafeWindow !== 'undefined' && unsafeWindow) ? unsafeWindow : window;
  }

  function dispatchRealKey(doc, targetEl, keyName, codeVal) {
    const el = targetEl || doc.activeElement || doc.body;
    if (!el) return;
    const win = doc.defaultView || window;
    const pWin = getPageWindow(doc);
    const KbEv = win.KeyboardEvent || KeyboardEvent;

    for (const type of ['keydown', 'keypress', 'keyup']) {
      if (type === 'keypress' && keyName !== 'Enter') continue;
      try {
        const ev = new KbEv(type, {
          bubbles: true,
          cancelable: true,
          composed: true,
          view: win,
          key: keyName,
          code: keyName,
          keyCode: codeVal,
          which: codeVal,
          charCode: type === 'keypress' ? codeVal : 0
        });
        try {
          Object.defineProperty(ev, 'keyCode', { get: () => codeVal });
          Object.defineProperty(ev, 'which', { get: () => codeVal });
        } catch (e) {}
        el.dispatchEvent(ev);
      } catch (e) {}
    }

    try {
      if (pWin && typeof pWin.$ === 'function') {
        const jqEv = pWin.$.Event('keydown', {
          key: keyName,
          code: keyName,
          keyCode: codeVal,
          which: codeVal
        });
        pWin.$(el).trigger(jqEv);
      }
    } catch (e) {}
  }

  function simulateRealClick(el, customX = null, customY = null) {
    if (!el) return false;
    if (el.namespaceURI && el.namespaceURI.includes('svg')) {
      el = el.closest('button, [role="button"], div, span') || el;
    }
    const doc = el.ownerDocument || document;
    const win = doc.defaultView || window;
    const rect = el.getBoundingClientRect();
    const cx = customX !== null ? customX : (rect.left + rect.width / 2);
    const cy = customY !== null ? customY : (rect.top + rect.height / 2);
    const opts = { bubbles: true, cancelable: true, view: win, clientX: cx, clientY: cy, button: 0, buttons: 1 };

    try {
      if (typeof win.PointerEvent === 'function') {
        el.dispatchEvent(new win.PointerEvent('pointerdown', opts));
      }
      el.dispatchEvent(new win.MouseEvent('mousedown', opts));
      try {
        const focusable = el.closest('[tabindex], button, input, li, [role="option"], [role="button"], [role="gridcell"], td') || el;
        focusable.focus();
      } catch (e) {}
      if (typeof win.PointerEvent === 'function') {
        el.dispatchEvent(new win.PointerEvent('pointerup', opts));
      }
      el.dispatchEvent(new win.MouseEvent('mouseup', opts));
      el.dispatchEvent(new win.MouseEvent('click', opts));
    } catch (e) {
      try { el.click(); } catch (e2) {}
    }
    return true;
  }

  function setNativeInputValue(el, val) {
    if (!el || val === undefined || val === null) return false;
    const strVal = String(val);
    const doc = el.ownerDocument || document;
    const win = doc.defaultView || window;

    try {
      el.focus();
    } catch (e) {}

    try {
      const proto = el.tagName === 'TEXTAREA'
        ? (win.HTMLTextAreaElement || window.HTMLTextAreaElement).prototype
        : (win.HTMLInputElement || window.HTMLInputElement).prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) {
        setter.call(el, strVal);
      } else {
        el.value = strVal;
      }
    } catch (e) {
      el.value = strVal;
    }

    try {
      const Ev = win.Event || Event;
      const KbEv = win.KeyboardEvent || KeyboardEvent;
      el.dispatchEvent(new Ev('input', { bubbles: true, cancelable: true }));
      el.dispatchEvent(new Ev('change', { bubbles: true, cancelable: true }));
      el.dispatchEvent(new KbEv('keydown', { bubbles: true, key: 'Enter', keyCode: 13, which: 13 }));
      el.dispatchEvent(new KbEv('keyup', { bubbles: true, key: 'Enter', keyCode: 13, which: 13 }));
      el.dispatchEvent(new Ev('blur', { bubbles: true }));
    } catch (e) {}

    return true;
  }

  function findLabelRect(doc, labelCandidates) {
    const norms = labelCandidates.map(normalizeText);
    const allEls = Array.from(doc.querySelectorAll('.appmagic-label-text, .appmagic-label, label, div, span, p'));
    let bestRect = null;
    let bestArea = Infinity;

    for (const el of allEls) {
      const rawTxt = normalizeText(el.textContent || '').replace(/^\*\s*/, '').trim();
      if (!rawTxt || rawTxt.length > 35) continue;
      if (norms.includes(rawTxt)) {
        const rect = el.getBoundingClientRect();
        if (rect.width >= 10 && rect.width <= 600 && rect.height >= 8 && rect.height <= 120 && rect.top >= 0) {
          const area = rect.width * rect.height;
          if (area < bestArea) {
            bestArea = area;
            bestRect = rect;
          }
        }
      }
    }
    return bestRect;
  }

  function findControlBelowLabel(doc, labelCandidates, selector) {
    const lRect = findLabelRect(doc, labelCandidates);
    if (!lRect) return null;
    const controls = Array.from(doc.querySelectorAll(selector));
    let bestEl = null;
    let bestScore = Infinity;

    for (const ctrl of controls) {
      const r = ctrl.getBoundingClientRect();
      if (r.width < 20 || r.height < 12 || r.top <= 0) continue;
      const dy = r.top - lRect.top;
      const dx = Math.abs(r.left - lRect.left);
      if (dy >= 4 && dy <= 160 && dx <= 240) {
        const score = dy * 2 + dx;
        if (score < bestScore) {
          bestScore = score;
          bestEl = ctrl;
        }
      }
    }
    return bestEl;
  }

  function findPowerAppsFormDocument() {
    const docs = getAllAccessibleDocuments(document);
    for (const d of docs) {
      if (getOrderedFormInputs(d).length >= 5) return d;
    }
    return null;
  }

  function isElementVisibleOnScreen(doc, el) {
    if (!el || !el.getBoundingClientRect) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 12 || r.height < 12 || r.bottom <= 0 || r.right <= 0) return false;
    try {
      if (typeof el.checkVisibility === 'function') {
        if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
      }
      const win = doc.defaultView || window;
      let cur = el;
      let hops = 0;
      while (cur && cur.nodeType === 1 && hops < 12) {
        const st = win.getComputedStyle(cur);
        if (!st || st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity || '1') < 0.15) return false;
        cur = cur.parentElement;
        hops++;
      }
    } catch (e) {}
    return true;
  }

  function isPointBlockedByLoader(doc, cx, cy) {
    try {
      const topEl = doc.elementFromPoint(cx, cy);
      if (!topEl) return false;
      if (topEl.closest('[role="progressbar"], .loading-spinner, .appmagic-loading-screen, .pa-loading, .splash-screen, #loadingScreen')) {
        return true;
      }
    } catch (e) {}
    return false;
  }

  function findCadastrarAwbControl() {
    const docs = getAllAccessibleDocuments(document);
    for (const doc of docs) {
      if (doc.readyState && doc.readyState !== 'complete') continue;
      const allEls = queryAllDeep(doc);
      let bestLabel = null;
      let bestArea = Infinity;
      let hasHomeSibling = false;

      // 1) Busca por texto, aria-label, title ou alt ("CADASTRAR AWB")
      for (const el of allEls) {
        const txt = normalizeText(el.textContent || '');
        const attrTxt = normalizeText(
          `${el.getAttribute?.('aria-label') || ''} ${el.getAttribute?.('title') || ''} ${el.getAttribute?.('alt') || ''}`
        );
        const ctrlName = normalizeText(el.getAttribute?.('data-control-name') || '');

        if (txt === 'EDITAR AWB' || txt === 'RELATORIO' || txt === 'CONTROLE DE AWB' || attrTxt.includes('EDITAR AWB') || attrTxt.includes('RELATORIO')) {
          if (isElementVisibleOnScreen(doc, el)) hasHomeSibling = true;
        }

        const isTextMatch = (txt === 'CADASTRAR AWB') || (txt.length <= 28 && txt.includes('CADASTRAR AWB'));
        const isAttrMatch = attrTxt.includes('CADASTRAR AWB') || (ctrlName.includes('CADASTRAR') && !ctrlName.includes('LABEL'));
        if (!isTextMatch && !isAttrMatch) continue;

        if (!isElementVisibleOnScreen(doc, el)) continue;
        const r = el.getBoundingClientRect();
        if (r.width >= 36 && r.height >= 12 && r.width <= 680 && r.height <= 360) {
          const area = r.width * r.height;
          if (area < bestArea) {
            bestArea = area;
            bestLabel = el;
          }
        }
      }

      if (bestLabel) {
        const clickable = bestLabel.closest('button, [role="button"], .appmagic-button, .appmagic-button-wrapper, [data-control-name], [tabindex]') || bestLabel;
        const r = clickable.getBoundingClientRect();
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        if (!isPointBlockedByLoader(doc, cx, cy)) {
          return { doc, labelEl: bestLabel, clickableEl: clickable, hasHomeSibling };
        }
      }

      // 2) Fallback visual para cards de imagem no Power Apps (3 botões lado a lado: Cadastrar | Editar | Relatório)
      const imgOrBtns = Array.from(doc.querySelectorAll('img, button, [role="button"], .appmagic-image, [data-control-name]')).filter(el => {
        if (!isElementVisibleOnScreen(doc, el)) return false;
        const r = el.getBoundingClientRect();
        return r.width >= 100 && r.width <= 420 && r.height >= 60 && r.height <= 260 && r.top > 120;
      });
      if (imgOrBtns.length >= 3) {
        for (let i = 0; i < imgOrBtns.length; i++) {
          const r0 = imgOrBtns[i].getBoundingClientRect();
          const rowGroup = imgOrBtns.filter(other => {
            const ro = other.getBoundingClientRect();
            return Math.abs(ro.top - r0.top) <= 45 &&
              Math.abs(ro.width - r0.width) <= 65 &&
              Math.abs(ro.height - r0.height) <= 55;
          });
          // Deduplica elementos aninhados na mesma coordenada horizontal
          const distinctCols = [];
          rowGroup.sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left);
          for (const cand of rowGroup) {
            const rc = cand.getBoundingClientRect();
            if (!distinctCols.some(d => Math.abs(d.getBoundingClientRect().left - rc.left) < 50)) {
              distinctCols.push(cand);
            }
          }
          if (distinctCols.length === 3) {
            const leftCard = distinctCols[0];
            const clickable = leftCard.closest('button, [role="button"], .appmagic-button, .appmagic-button-wrapper, [data-control-name], [tabindex]') || leftCard;
            const rc = clickable.getBoundingClientRect();
            if (!isPointBlockedByLoader(doc, rc.left + rc.width / 2, rc.top + rc.height / 2)) {
              return { doc, labelEl: leftCard, clickableEl: clickable, hasHomeSibling: true };
            }
          }
        }
      }
    }
    return null;
  }

  async function tryAutoOpenCadastrarAndFill(rawPayload, forceManual = false) {
    if (!rawPayload || !rawPayload.blockId || fillInProgress || autoNavInProgress) return false;
    const p = sanitizePayloadIata(rawPayload);
    const bKey = `${p.blockId}_${p.timestamp || ''}`;
    if (!forceManual && (lastAutoFilledBlockKey === bKey || lastAutoClickedCadastrarKey === bKey)) return false;

    const existingForm = findPowerAppsFormDocument();
    if (existingForm) {
      installSalvarButtonHook(existingForm);
      return await fillPowerAppsFormInDoc(existingForm, p);
    }

    const found = findCadastrarAwbControl();
    if (!found) {
      cadastrarReadySinceTs = 0;
      return false;
    }

    // Garante que a tela inicial terminou de renderizar 100% (estável por >= 450ms ou com cards irmãos visíveis)
    const now = Date.now();
    if (!cadastrarReadySinceTs) cadastrarReadySinceTs = now;
    if (!forceManual && !found.hasHomeSibling && (now - cadastrarReadySinceTs) < 450) {
      updateHudStatus('⏳ Aguardando tela inicial carregar 100%...', '#38bdf8');
      return false;
    }

    autoNavInProgress = true;
    try {
      // Pequeno respiro de estabilização para Power Apps concluir o binding do botão
      await sleep(forceManual ? 120 : 350);
      if (findPowerAppsFormDocument()) {
        const fDoc = findPowerAppsFormDocument();
        installSalvarButtonHook(fDoc);
        return await fillPowerAppsFormInDoc(fDoc, p);
      }

      const clickBtn = (targetInfo) => {
        if (!targetInfo) return;
        const baseEl = targetInfo.clickableEl || targetInfo.labelEl;
        const r = baseEl.getBoundingClientRect();
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        const hitEl = targetInfo.doc && targetInfo.doc.elementFromPoint ? targetInfo.doc.elementFromPoint(cx, cy) : null;
        if (hitEl && hitEl !== baseEl && hitEl !== targetInfo.labelEl) {
          simulateRealClick(hitEl, cx, cy);
          try { hitEl.click(); } catch (e) {}
        }
        simulateRealClick(baseEl, cx, cy);
        try { baseEl.click(); } catch (e) {}
        if (targetInfo.labelEl && targetInfo.labelEl !== baseEl) {
          simulateRealClick(targetInfo.labelEl, cx, cy);
          try { targetInfo.labelEl.click(); } catch (e) {}
        }
      };

      updateHudStatus('🚀 Tela carregada! Abrindo "Cadastrar AWB"...', '#38bdf8');
      lastAutoClickedCadastrarKey = bKey;
      clickBtn(found);

      // Aguarda a troca de página e o carregamento completo dos campos do formulário (até 12s)
      const waitStart = Date.now();
      let retriedClick = false;
      let formDoc = null;
      while ((Date.now() - waitStart) < 12000) {
        await sleep(220);
        const candidateDoc = findPowerAppsFormDocument();
        if (candidateDoc && getOrderedFormInputs(candidateDoc).length >= 6) {
          formDoc = candidateDoc;
          break;
        }
        // Se após 2.2s ainda estiver na tela inicial, tenta um segundo clique seguro
        if (!retriedClick && (Date.now() - waitStart) >= 2200) {
          const stillHome = findCadastrarAwbControl();
          if (stillHome) {
            retriedClick = true;
            clickBtn(stillHome);
          }
        }
      }

      if (!formDoc) {
        // Permite tentar novamente se o clique não trocou a tela
        lastAutoClickedCadastrarKey = '';
        updateHudStatus('⚠️ Clique em "Cadastrar AWB" para abrir o formulário.', '#f59e0b');
        return false;
      }

      updateHudStatus('⏳ Formulário aberto! Aguardando campos estabilizarem...', '#f59e0b');
      await sleep(450);
      installSalvarButtonHook(formDoc);
      return await fillPowerAppsFormInDoc(formDoc, p);
    } finally {
      autoNavInProgress = false;
      cadastrarReadySinceTs = 0;
    }
  }

  function getOrderedFormInputs(doc) {
    const all = Array.from(doc.querySelectorAll('input, textarea')).filter(el => {
      const r = el.getBoundingClientRect();
      if (r.width < 40 || r.height < 16 || r.top <= 0) return false;
      if (el.closest('.powerapps-flyout, [role="dialog"], [role="listbox"]')) return false;
      const style = (doc.defaultView || window).getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
      return true;
    });
    return all.sort((a, b) => {
      const ra = a.getBoundingClientRect();
      const rb = b.getBoundingClientRect();
      if (Math.abs(ra.top - rb.top) > 35) return ra.top - rb.top;
      return ra.left - rb.left;
    });
  }

  function queryAllDeep(root) {
    const result = [];
    const walk = (node) => {
      if (!node) return;
      const els = node.querySelectorAll ? Array.from(node.querySelectorAll('*')) : [];
      for (const el of els) {
        result.push(el);
        if (el.shadowRoot) walk(el.shadowRoot);
      }
    };
    walk(root);
    return result;
  }

  // ============================================================================
  // 1. SELEÇÃO DO CAMPO DATA NO CALENDÁRIO (Instantânea)
  // ============================================================================
  function findCalendarOkButton(doc) {
    const allEls = queryAllDeep(doc);
    let bestOk = null;
    let bestArea = Infinity;

    for (const el of allEls) {
      if (el.children && el.children.length > 3) continue;
      const txt = normalizeText(el.textContent || el.value || '');
      if (txt === 'OK') {
        const r = el.getBoundingClientRect();
        if (r.width >= 3 && r.width <= 380 && r.height >= 6 && r.height <= 160 && r.top > 150) {
          const area = r.width * r.height;
          if (area < bestArea) {
            bestArea = area;
            bestOk = el;
          }
        }
      }
    }
    return bestOk;
  }

  function triggerCalendarClick(doc, el) {
    if (!el) return;
    const pWin = getPageWindow(doc);
    const clickable = el.closest('button, [role="button"], [role="gridcell"], td, a, .pika-button, .ui-state-default') || el;
    try { clickable.focus(); } catch (e) {}
    try { el.focus(); } catch (e) {}
    simulateRealClick(el);
    try { el.click(); } catch (e) {}
    if (clickable && clickable !== el) {
      try { clickable.click(); } catch (e) {}
    }
    try {
      if (pWin && typeof pWin.$ === 'function') {
        pWin.$(el).trigger('click');
        if (clickable && clickable !== el) pWin.$(clickable).trigger('click');
      }
    } catch (e) {}
  }

  async function fillPowerAppsDateField(doc, dataInputEl, dateStrBr) {
    if (!dateStrBr) return false;
    const parts = String(dateStrBr).trim().split('/');
    if (parts.length !== 3) return false;
    const dayInt = parseInt(parts[0], 10);

    let iconBtn = doc.querySelector('.appmagic-datepicker-icon');
    if (!iconBtn && dataInputEl) {
      const r = dataInputEl.getBoundingClientRect();
      iconBtn = doc.elementFromPoint(r.right + 18, r.top + r.height / 2)
        || doc.elementFromPoint(r.right - 18, r.top + r.height / 2);
    }

    let okBtn = findCalendarOkButton(doc);
    if (!okBtn) {
      if (iconBtn) {
        simulateRealClick(iconBtn);
        await sleep(420);
        okBtn = findCalendarOkButton(doc);
      }
      if (!okBtn && dataInputEl) {
        simulateRealClick(dataInputEl);
        await sleep(420);
        okBtn = findCalendarOkButton(doc);
      }
    }

    if (!okBtn) return false;
    const okRect = okBtn.getBoundingClientRect();

    const allEls = queryAllDeep(doc);
    const dayCandidates = allEls.filter(el => {
      if (el.children && el.children.length > 3) return false;
      if ((el.textContent || '').trim() !== String(dayInt)) return false;
      const r = el.getBoundingClientRect();
      return (
        r.width >= 3 &&
        r.width <= 240 &&
        r.height >= 6 &&
        r.height <= 240 &&
        r.top > 200 &&
        r.bottom < (okRect.top - 5) &&
        r.left < (okRect.right + 250)
      );
    });

    let targetDayEl = null;
    if (dayCandidates.length > 0) {
      dayCandidates.sort((a, b) => {
        const ra = a.getBoundingClientRect();
        const rb = b.getBoundingClientRect();
        if (Math.abs(ra.top - rb.top) > 30) return rb.top - ra.top;
        return (ra.width * ra.height) - (rb.width * rb.height);
      });
      targetDayEl = dayCandidates[0];
    }

    if (targetDayEl) {
      triggerCalendarClick(doc, targetDayEl);
      await sleep(140);
    }

    const calFocusEl = targetDayEl
      ? (targetDayEl.closest('[tabindex], td, button, [role="gridcell"], .pika-single, .appmagic-datepicker-dialog') || targetDayEl)
      : (doc.activeElement || okBtn);

    dispatchRealKey(doc, doc.activeElement || calFocusEl, 'ArrowDown', 40);
    if (calFocusEl && calFocusEl !== doc.activeElement) {
      dispatchRealKey(doc, calFocusEl, 'ArrowDown', 40);
    }
    await sleep(110);

    dispatchRealKey(doc, doc.activeElement || calFocusEl, 'ArrowUp', 38);
    if (calFocusEl && calFocusEl !== doc.activeElement) {
      dispatchRealKey(doc, calFocusEl, 'ArrowUp', 38);
    }
    await sleep(110);

    if (targetDayEl) {
      triggerCalendarClick(doc, targetDayEl);
      await sleep(110);
    }

    dispatchRealKey(doc, doc.activeElement || calFocusEl, 'Enter', 13);
    if (calFocusEl && calFocusEl !== doc.activeElement) {
      dispatchRealKey(doc, calFocusEl, 'Enter', 13);
    }
    await sleep(180);

    const freshOk = findCalendarOkButton(doc);
    if (freshOk) {
      triggerCalendarClick(doc, freshOk);
      await sleep(180);
    }

    return true;
  }

  // ============================================================================
  // 2. SELEÇÃO DE DROPDOWNS CLÁSSICOS (CIA, SERVIÇO, Prefixo CIA, TIPO)
  // ============================================================================
  async function selectClassicDropdown(doc, labelCandidates, targetValue, fallbackCurrentTexts = []) {
    if (!targetValue) return false;
    const targetNorm = normalizeText(targetValue);

    let triggerEl = findControlBelowLabel(
      doc,
      labelCandidates,
      '.appmagic-dropdownLabel, .appmagic-dropdown, [role="listbox"], [role="combobox"], [role="button"][aria-haspopup], select'
    );

    if (!triggerEl) {
      const lRect = findLabelRect(doc, labelCandidates);
      if (lRect) {
        const probeX = lRect.left + Math.min(Math.max(lRect.width / 2, 45), 90);
        const probeY = lRect.bottom + 24;
        const hit = doc.elementFromPoint(probeX, probeY);
        if (hit) {
          triggerEl = hit.closest('.appmagic-dropdown, [role="listbox"], [role="combobox"], [role="button"]') || hit;
        }
      }
    }

    if (!triggerEl && fallbackCurrentTexts.length > 0) {
      const fbNorms = fallbackCurrentTexts.map(normalizeText);
      const candidates = Array.from(doc.querySelectorAll('.appmagic-dropdownLabel, .appmagic-dropdown, [role="listbox"], [role="button"], div, span'));
      for (const c of candidates) {
        if (c.children.length > 3) continue;
        const t = normalizeText(c.textContent || '');
        if (fbNorms.includes(t)) {
          const r = c.getBoundingClientRect();
          if (r.width >= 30 && r.height >= 15 && r.top > 0) {
            triggerEl = c;
            break;
          }
        }
      }
    }

    if (!triggerEl) return false;

    const currentTxt = normalizeText(triggerEl.textContent || '');
    if (currentTxt === targetNorm) return true;

    const innerLabel = triggerEl.querySelector?.('.appmagic-dropdownLabel') || triggerEl.closest?.('.appmagic-dropdownLabel') || triggerEl;
    const outerDrop = triggerEl.closest?.('.appmagic-dropdown, [role="listbox"], [role="combobox"], [role="button"]') || triggerEl;
    simulateRealClick(innerLabel);
    if (outerDrop && outerDrop !== innerLabel) simulateRealClick(outerDrop);
    await sleep(240);

    const optionSelectors = '.appmagic-dropdownListItem, .appmagic-dropdownFlyout li, .appmagic-dropdownFlyout div, [role="option"], [role="listitem"], .powerapps-flyout div, li';
    let options = Array.from(doc.querySelectorAll(optionSelectors));
    if (options.length === 0) {
      options = Array.from(doc.querySelectorAll('div, span, li'));
    }

    const triggerRect = triggerEl.getBoundingClientRect();
    for (const opt of options) {
      if (opt === triggerEl || opt === innerLabel || opt.children.length > 2) continue;
      const r = opt.getBoundingClientRect();
      if (r.width < 6 || r.height < 8 || r.top <= 0) continue;
      if (Math.abs(r.top - triggerRect.top) < 4 && Math.abs(r.left - triggerRect.left) < 4) continue;

      const txt = normalizeText(opt.textContent || '');
      if (txt === targetNorm || (targetNorm.length >= 4 && txt.startsWith(targetNorm))) {
        simulateRealClick(opt);
        await sleep(180);
        return true;
      }
    }
    return false;
  }

  // ============================================================================
  // 3. SELEÇÃO INSTANTÂNEA DE ORIGEM E DESTINO (v11.0 - Sem Repetição)
  // ============================================================================
  // Na v10.0, o Método 1 (Foco na sugestão / 2x ArrowDown + Enter) já selecionava o item,
  // mas o script caía nos fallbacks seguintes usando a referência antiga `|| targetOption`,
  // fazendo-o voltar no campo e selecionar de novo (~1s extra).
  // Agora executamos um único fluxo enxuto e saímos imediatamente assim que a lista fecha!
  function typeIntoFlyoutSearchBox(doc, searchInput, text) {
    if (!searchInput) return;
    const win = doc.defaultView || window;
    const pWin = getPageWindow(doc);

    try { searchInput.focus(); } catch (e) {}

    try {
      const proto = (win.HTMLInputElement || window.HTMLInputElement).prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(searchInput, String(text));
      else searchInput.value = String(text);
    } catch (e) {
      searchInput.value = String(text);
    }

    try {
      if (pWin && pWin.ko) {
        const vm = pWin.ko.dataFor(searchInput) || (searchInput.parentElement && pWin.ko.dataFor(searchInput.parentElement));
        if (vm) {
          if (typeof vm.searchText === 'function') vm.searchText(String(text));
          if (typeof vm.filterText === 'function') vm.filterText(String(text));
        }
      }
    } catch (e) {}

    try {
      const Ev = win.Event || Event;
      const KbEv = win.KeyboardEvent || KeyboardEvent;
      const lastChar = String(text).slice(-1) || 'A';
      const code = lastChar.charCodeAt(0);
      searchInput.dispatchEvent(new KbEv('keydown', { bubbles: true, key: lastChar, keyCode: code, which: code }));
      searchInput.dispatchEvent(new Ev('input', { bubbles: true, cancelable: true }));
      searchInput.dispatchEvent(new KbEv('keyup', { bubbles: true, key: lastChar, keyCode: code, which: code }));
    } catch (e) {}
  }

  async function selectComboBoxByGridRect(doc, boxRect, targetValue, plainInputsSet) {
    if (!boxRect || !targetValue) return false;
    const targetNorm = normalizeText(targetValue);

    // 1. Clica dentro da caixa de ORIGEM / DESTINO para ativar o <input> pontilhado
    const centerX = boxRect.left + 55;
    const centerY = boxRect.top + boxRect.height / 2;
    const chevronX = boxRect.right - 22;
    const chevronY = boxRect.top + boxRect.height / 2;

    const hitCenter = doc.elementFromPoint(centerX, centerY);
    if (hitCenter) {
      simulateRealClick(hitCenter, centerX, centerY);
      await sleep(140);
    }

    const findSearchInput = () => {
      if (doc.activeElement && doc.activeElement.tagName === 'INPUT' && !plainInputsSet.has(doc.activeElement)) {
        return doc.activeElement;
      }
      const allInputsNow = Array.from(doc.querySelectorAll('input'));
      return allInputsNow.find(inp => {
        if (plainInputsSet.has(inp)) return false;
        const r = inp.getBoundingClientRect();
        return r.width > 30 && r.height > 10 && Math.abs(r.left - boxRect.left) < 100 && r.top >= (boxRect.top - 12) && r.top <= (boxRect.bottom + 60);
      }) || null;
    };

    let flyoutSearchInput = findSearchInput();
    if (!flyoutSearchInput) {
      const hitChev = doc.elementFromPoint(chevronX, chevronY);
      if (hitChev) {
        simulateRealClick(hitChev, chevronX, chevronY);
        await sleep(180);
      }
      flyoutSearchInput = findSearchInput();
    }

    // 2. Digita o destino no input pontilhado
    if (flyoutSearchInput) {
      try { flyoutSearchInput.focus(); } catch (e) {}
      typeIntoFlyoutSearchBox(doc, flyoutSearchInput, targetValue);
      await sleep(220);
    }

    const searchRect = flyoutSearchInput ? flyoutSearchInput.getBoundingClientRect() : boxRect;

    // Verifica se a sugestão filtrada está aberta logo abaixo do input
    const findFilteredOptionBelow = () => {
      const allEls = queryAllDeep(doc);
      let bestEl = null;
      let bestDistY = Infinity;

      for (const el of allEls) {
        if (el === flyoutSearchInput || plainInputsSet.has(el) || el.tagName === 'INPUT') continue;
        if (el.children && el.children.length > 2) continue;
        const txt = normalizeText(el.textContent || '');
        if (txt !== targetNorm) continue;
        const r = el.getBoundingClientRect();
        if (r.width >= 3 && r.height >= 6 && r.left >= (boxRect.left - 45) && r.left <= (boxRect.right + 20)) {
          const dy = r.top - (searchRect.bottom - 5);
          if (dy >= 0 && dy <= 450) {
            if (dy < bestDistY) {
              bestDistY = dy;
              bestEl = el;
            }
          }
        }
      }
      return bestEl;
    };

    // 3. Executa a sequência de teclado (2x Seta p/ Baixo + Enter) UMA ÚNICA VEZ e avança direto!
    if (flyoutSearchInput) {
      try { flyoutSearchInput.focus(); } catch (e) {}
      dispatchRealKey(doc, doc.activeElement || flyoutSearchInput, 'ArrowDown', 40);
      await sleep(90);
      dispatchRealKey(doc, doc.activeElement || flyoutSearchInput, 'ArrowDown', 40);
      await sleep(90);
      dispatchRealKey(doc, doc.activeElement || flyoutSearchInput, 'Enter', 13);
      await sleep(150);
    }

    // Só executa o fallback de foco direto na linha se a sugestão abaixo AINDA estiver aberta na tela
    const stillOpenOption = findFilteredOptionBelow();
    if (stillOpenOption) {
      const focusableRow = stillOpenOption.closest('[tabindex], li, [role="option"], [role="listitem"], .appmagic-combobox-item, .itemTemplateContainer, div') || stillOpenOption;
      try {
        if (!focusableRow.hasAttribute('tabindex')) {
          focusableRow.setAttribute('tabindex', '-1');
        }
        focusableRow.focus();
      } catch (e) {}
      try { stillOpenOption.focus(); } catch (e) {}
      await sleep(80);
      dispatchRealKey(doc, focusableRow, 'Enter', 13);
      if (stillOpenOption !== focusableRow) {
        dispatchRealKey(doc, stillOpenOption, 'Enter', 13);
      }
      await sleep(140);
    }

    return true;
  }

  // ============================================================================
  // EXECUÇÃO COMPLETA DOS 13 CAMPOS
  // ============================================================================
  async function fillPowerAppsFormInDoc(doc, rawPayload) {
    if (!doc || !rawPayload || fillInProgress) return false;
    const p = sanitizePayloadIata(rawPayload);
    fillInProgress = true;
    updateHudStatus('⏳ Preenchendo os 13 campos no Power Apps...', '#f59e0b');

    try {
      const allClickable = Array.from(doc.querySelectorAll('button, [role="button"], div, span'));
      const btnCadastrar = allClickable.find(el => el.children.length <= 2 && normalizeText(el.textContent || '') === 'CADASTRAR AWB');
      if (btnCadastrar && getOrderedFormInputs(doc).length < 5) {
        simulateRealClick(btnCadastrar);
        await sleep(900);
      }

      let filledCount = 0;

      // 1. CIA (TAM, GOL, AZUL)
      const okCia = await selectClassicDropdown(doc, ['CIA'], p.cia || 'TAM', ['GOL', 'TAM', 'LATAM', 'AZUL']);
      if (okCia) filledCount++;
      await sleep(220);

      // 2. SERVIÇO
      const okServ = await selectClassicDropdown(
        doc,
        ['SERVICO', 'SERVIÇO'],
        p.servico || 'RESERVADO',
        ['ECONOMICO', 'RAPIDO', 'URGENTE', 'RESERVADO', 'ESTANDAR', 'VELOZ']
      );
      if (okServ) filledCount++;
      await sleep(160);

      // 3. Prefixo CIA (957, 127, 577)
      const okPref = await selectClassicDropdown(doc, ['PREFIXO CIA'], p.prefixoCia || '957', ['127', '957', '577']);
      if (okPref) filledCount++;
      await sleep(140);

      // Os 7 inputs fixos do formulário:
      // [0]=DATA, [1]=Final AWB Cia, [2]=TOTAL VOL CIA, [3]=PESO REAL, [4]=PESO TAXADO, [5]=VALOR TOTAL, [6]=AWB FEDEX
      const formInputs = getOrderedFormInputs(doc);
      const plainInputsSet = new Set(formInputs);

      const dataInputEl     = formInputs[0];
      const finalAwbInputEl = formInputs[1];
      const volInputEl      = formInputs[2];
      const pesoRealInputEl = formInputs[3];
      const pesoTaxInputEl  = formInputs[4];
      const valorInputEl    = formInputs[5];
      const awbFedexBoxEl   = formInputs[formInputs.length - 1];

      // 4. Final AWB Cia
      if (finalAwbInputEl && p.finalAwbCia !== undefined) {
        setNativeInputValue(finalAwbInputEl, p.finalAwbCia);
        filledCount++;
      }

      // 5. TOTAL VOL CIA
      if (volInputEl && p.volumes !== undefined) {
        setNativeInputValue(volInputEl, p.volumes);
        filledCount++;
      }

      // 6. PESO REAL (sempre inteiro)
      if (pesoRealInputEl && p.pesoReal !== undefined) {
        setNativeInputValue(pesoRealInputEl, String(p.pesoReal).replace(/[.,].*$/, ''));
        filledCount++;
      }

      // 7. PESO TAXADO (sempre inteiro)
      if (pesoTaxInputEl && p.pesoTaxado !== undefined) {
        setNativeInputValue(pesoTaxInputEl, String(p.pesoTaxado).replace(/[.,].*$/, ''));
        filledCount++;
      }

      // 8. VALOR TOTAL
      if (valorInputEl && p.valorTotal !== undefined) {
        setNativeInputValue(valorInputEl, String(p.valorTotal).replace('.', ','));
        filledCount++;
      }

      // 9. TIPO (CONS NUMBER vs TRACKING NUMBER)
      const okTipo = await selectClassicDropdown(doc, ['TIPO'], p.tipo || 'CONS NUMBER', ['TRACKING NUMBER', 'CONS NUMBER']);
      if (okTipo) filledCount++;
      await sleep(140);

      // 10. AWB FEDEX
      if (awbFedexBoxEl && Array.isArray(p.itens)) {
        setNativeInputValue(awbFedexBoxEl, p.itens.join('\n'));
        filledCount++;
      }

      // 11. ORIGEM e 12. DESTINO (Seleção única instantânea sem repetir)
      if (pesoRealInputEl && pesoTaxInputEl && finalAwbInputEl) {
        const rRow3 = pesoRealInputEl.getBoundingClientRect();
        const rCol1 = pesoTaxInputEl.getBoundingClientRect();
        const rCol2 = finalAwbInputEl.getBoundingClientRect();

        const origBoxRect = {
          left: rCol1.left,
          right: rCol1.right,
          top: rRow3.top,
          bottom: rRow3.bottom,
          width: rCol1.width,
          height: rRow3.height
        };

        const destBoxRect = {
          left: rCol2.left,
          right: rCol2.right,
          top: rRow3.top,
          bottom: rRow3.bottom,
          width: rCol2.width,
          height: rRow3.height
        };

        const okOrig = await selectComboBoxByGridRect(doc, origBoxRect, p.origem || 'GRU', plainInputsSet);
        if (okOrig) filledCount++;
        await sleep(140);

        const okDest = await selectComboBoxByGridRect(doc, destBoxRect, p.destino || '', plainInputsSet);
        if (okDest) filledCount++;
        await sleep(140);
      }

      // 13. DATA
      if (p.data) {
        const okData = await fillPowerAppsDateField(doc, dataInputEl, p.data);
        if (okData) filledCount++;
      }

      lastAutoFilledBlockKey = `${p.blockId}_${p.timestamp || ''}`;
      installSalvarButtonHook(doc);
      updateHudStatus(`✓ Campos preenchidos (${filledCount}/13)! Confira e clique em SALVAR.`, '#10b981');
      return true;
    } catch (err) {
      updateHudStatus('⚠️ Erro parcial ao preencher: ' + (err.message || err), '#f59e0b');
      return false;
    } finally {
      fillInProgress = false;
    }
  }

  async function triggerFillEverywhere(p) {
    if (!p) return;
    p = sanitizePayloadIata(p);
    const formDoc = findPowerAppsFormDocument();
    if (formDoc) {
      await fillPowerAppsFormInDoc(formDoc, p);
    } else if (findCadastrarAwbControl()) {
      await tryAutoOpenCadastrarAndFill(p, true);
    } else if (IS_TOP_WINDOW) {
      updateHudStatus('⏳ Enviando comando para o Power Apps...', '#f59e0b');
      broadcastToChildIframes({ type: 'FEDEX_PA_EXEC_FILL', payload: p });
    }
  }

  function installSalvarButtonHook(doc = document) {
    if (!doc || saveHookInstalledDocs.has(doc)) return;
    saveHookInstalledDocs.add(doc);
    doc.addEventListener('click', (ev) => {
      if (!currentPayload) return;
      const target = ev.target;
      if (!target) return;
      const btn = target.closest('button, [role="button"], div[class*="button"], .appmagic-button');
      const txt = normalizeText((btn || target).textContent || '');
      if (txt === 'SALVAR') {
        notifyPreAlertaConcluido(currentPayload);
      }
    }, true);
  }

  window.addEventListener('message', (ev) => {
    const data = ev.data;
    if (!data || typeof data !== 'object') return;

    if (data.type === 'FEDEX_PA_SYNC_PAYLOAD' && data.payload && data.payload.blockId) {
      saveLocalPayload(data.payload);
      const formDoc = findPowerAppsFormDocument();
      const bKey = `${data.payload.blockId}_${data.payload.timestamp || ''}`;
      if (formDoc && lastAutoFilledBlockKey !== bKey && !fillInProgress) {
        fillPowerAppsFormInDoc(formDoc, data.payload);
      } else if (!formDoc && lastAutoFilledBlockKey !== bKey && lastAutoClickedCadastrarKey !== bKey) {
        tryAutoOpenCadastrarAndFill(data.payload, false);
      }
    } else if (data.type === 'FEDEX_PA_EXEC_FILL' && data.payload) {
      saveLocalPayload(data.payload);
      lastAutoFilledBlockKey = '';
      lastAutoClickedCadastrarKey = '';
      const formDoc = findPowerAppsFormDocument();
      if (formDoc) {
        fillPowerAppsFormInDoc(formDoc, data.payload);
      } else if (findCadastrarAwbControl()) {
        tryAutoOpenCadastrarAndFill(data.payload, true);
      }
    } else if (data.type === 'FEDEX_PA_HUD_STATUS' && IS_TOP_WINDOW) {
      const el = document.getElementById('fedex-pa-hud-status');
      if (el) {
        el.textContent = data.msg;
        el.style.color = data.color || '#38bdf8';
      }
    } else if (data.type === 'FEDEX_PA_SALVAR_CLICKED' && IS_TOP_WINDOW && data.payload) {
      notifyPreAlertaConcluido(data.payload);
    }
  });

  function renderOrUpdateHud(rawP) {
    if (!rawP || !IS_TOP_WINDOW) return;
    const p = sanitizePayloadIata(rawP);
    let hud = document.getElementById('fedex-pa-autofill-hud');
    if (!hud) {
      hud = document.createElement('div');
      hud.id = 'fedex-pa-autofill-hud';
      hud.style.cssText = 'position:fixed;top:12px;right:12px;z-index:999999;width:320px;background:#0f172a;color:#f8fafc;border:2px solid #8b5cf6;border-radius:14px;box-shadow:0 15px 35px rgba(0,0,0,0.45);font-family:Inter,system-ui,sans-serif;font-size:12px;overflow:hidden;';
      document.body.appendChild(hud);
    }
    const hudBlockKey = hud.getAttribute('data-block-key');
    const newBlockKey = `${p.blockId}_${p.timestamp || ''}_${p.destino}`;
    if (hudBlockKey === newBlockKey) return;
    hud.setAttribute('data-block-key', newBlockKey);

    hud.innerHTML = `
      <div style="background:linear-gradient(90deg,#4d148c,#6d28d9);padding:8px 12px;display:flex;align-items:center;justify-content:space-between;">
        <span style="font-weight:800;font-size:11px;letter-spacing:0.04em;text-transform:uppercase;">⚡ Pré-Alerta FedEx v13.3 • ${p.blockLabel || p.destino}</span>
        <button id="fedex-pa-hud-close" style="background:none;border:none;color:#e2e8f0;cursor:pointer;font-weight:bold;font-size:13px;">✕</button>
      </div>
      <div style="padding:10px 12px;">
        <div id="fedex-pa-hud-status" style="padding:6px 8px;border-radius:8px;background:#1e293b;color:#38bdf8;font-weight:700;font-size:11px;margin-bottom:8px;">
          Pronto para preencher (${p.cia} • ${p.prefixoCia}-${p.finalAwbCia})
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:4px 8px;font-size:11px;background:#1e293b;padding:8px;border-radius:8px;margin-bottom:8px;">
          <div><span style="color:#94a3b8;">Data:</span> <b>${p.data}</b></div>
          <div><span style="color:#94a3b8;">CIA/Serv:</span> <b>${p.cia} / ${p.servico}</b></div>
          <div><span style="color:#94a3b8;">AWB Cia:</span> <b>${p.prefixoCia}-${p.finalAwbCia}</b></div>
          <div><span style="color:#94a3b8;">Rota:</span> <b>${p.origem} → ${p.destino}</b></div>
          <div><span style="color:#94a3b8;">Vol / Real:</span> <b>${p.volumes} / ${p.pesoReal}kg</b></div>
          <div><span style="color:#94a3b8;">Tax / Valor:</span> <b>${p.pesoTaxado}kg / R$ ${p.valorTotal}</b></div>
          <div style="grid-column:span 2;"><span style="color:#94a3b8;">Tipo:</span> <b style="color:#c084fc;">${p.tipo} (${(p.itens || []).length})</b></div>
        </div>
        <button id="fedex-pa-btn-refill" style="width:100%;padding:7px 10px;border-radius:8px;border:none;background:#7c3aed;color:#fff;font-weight:700;font-size:11px;cursor:pointer;">
          ⚡ Preencher Campos
        </button>
      </div>
    `;

    document.getElementById('fedex-pa-hud-close')?.addEventListener('click', () => hud.remove());
    document.getElementById('fedex-pa-btn-refill')?.addEventListener('click', () => {
      lastAutoFilledBlockKey = '';
      lastAutoClickedCadastrarKey = '';
      triggerFillEverywhere(currentPayload);
    });
  }

  function updateHudStatus(msg, colorHex) {
    if (IS_TOP_WINDOW) {
      const el = document.getElementById('fedex-pa-hud-status');
      if (el) {
        el.textContent = msg;
        el.style.color = colorHex || '#38bdf8';
      }
    } else {
      try {
        window.top.postMessage({ type: 'FEDEX_PA_HUD_STATUS', msg, color: colorHex || '#38bdf8' }, '*');
      } catch (e) {}
    }
  }

  async function initLoop() {
    if (initLoopInFlight || fillInProgress || autoNavInProgress) return;
    initLoopInFlight = true;
    try {
      checkUrlHashForPayload();
      let p = loadLocalPayload();
      if (!p) {
        p = await fetchCloudQueuePayload();
        if (p) saveLocalPayload(p);
      }
      if (p && p.blockId) {
        p = sanitizePayloadIata(p);
        currentPayload = p;
        if (IS_TOP_WINDOW) {
          renderOrUpdateHud(p);
          broadcastToChildIframes({ type: 'FEDEX_PA_SYNC_PAYLOAD', payload: p });
        }
        const bKey = `${p.blockId}_${p.timestamp || ''}`;
        const formDoc = findPowerAppsFormDocument();
        if (formDoc) {
          installSalvarButtonHook(formDoc);
          if (lastAutoFilledBlockKey !== bKey && !fillInProgress) {
            await fillPowerAppsFormInDoc(formDoc, p);
          }
        } else if (lastAutoFilledBlockKey !== bKey && lastAutoClickedCadastrarKey !== bKey) {
          await tryAutoOpenCadastrarAndFill(p, false);
        }
      }
    } finally {
      initLoopInFlight = false;
    }
  }

  setInterval(initLoop, 1000);
  setTimeout(initLoop, 450);
})();