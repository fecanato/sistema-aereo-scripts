// ==UserScript==
// @name         Sistema Aéreo - Automação de Pré-Alerta
// @namespace    https://fedex.aereo.controle.operacional
// @version      13.17
// @description  Abre 'Cadastrar AWB' automaticamente, preenche os 13 campos do Pré-Alerta no Power Apps, executa auditoria imediata e roda o modo em massa em segundo plano.
// @author       Controle Operacional Aéreo FedEx
// @match        *://apps.powerapps.com/*
// @match        *://*.powerapps.com/*
// @match        *://*.powerplatform.com/*
// @match        *://*.dynamics.com/*
// @match        *://*.microsoft.com/*
// @match        *://*.netlify.app/*
// @grant        unsafeWindow
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_addValueChangeListener
// @grant        GM_openInTab
// @grant        GM_xmlhttpRequest
// @grant        window.close
// @connect      megozyczcjpqqozbdqrn.supabase.co
// @run-at       document-idle
// @updateURL    https://raw.githubusercontent.com/fecanato/sistema-aereo-scripts/main/fedex_prealerta_powerapps_user.js
// @downloadURL  https://raw.githubusercontent.com/fecanato/sistema-aereo-scripts/main/fedex_prealerta_powerapps_user.js
// ==/UserScript==

(function () {
  'use strict';

  // =========================================================================
  // PONTE NETLIFY (Controle Operacional): abre/controla aba do Power Apps em segundo plano
  // =========================================================================
  if (window.location.hostname.includes('netlify.app')) {
    try { document.documentElement.dataset.saPreAlertaBgTab = '1'; } catch (_) {}
    let abaPaBg = null;

    window.addEventListener('PreAlertaAbrirAbaBackground', function (e) {
      const d = e && e.detail;
      const url = d && String(d.url || '').trim();
      if (!url) return;
      try {
        if (abaPaBg && !abaPaBg.closed) abaPaBg.close();
      } catch (_) {}
      try {
        abaPaBg = GM_openInTab(url, { active: false, insert: true, setParent: true });
      } catch (err) {
        try { window.open(url, 'FEDEX_PREALERTA_BATCH_TAB'); } catch (_) {}
      }
    });

    window.addEventListener('PreAlertaBatchEnviarProximo', function (e) {
      const d = e && e.detail;
      if (!d || !d.payload) return;
      if (abaPaBg && !abaPaBg.closed) {
        GM_setValue('sa_pa_batch_next', {
          payload: d.payload,
          ts: Date.now() + Math.random()
        });
      } else if (d.reopenUrl) {
        try {
          abaPaBg = GM_openInTab(String(d.reopenUrl), { active: false, insert: true, setParent: true });
        } catch (_) {}
      }
    });

    window.addEventListener('PreAlertaBatchReloadAba', function () {
      GM_setValue('sa_pa_batch_reload', { ts: Date.now() + Math.random() });
    });

    window.addEventListener('PreAlertaBatchFecharAba', function () {
      GM_setValue('sa_pa_batch_close_tab', { ts: Date.now() + Math.random() });
      const ref = abaPaBg;
      abaPaBg = null;
      setTimeout(() => {
        try { if (ref && !ref.closed) ref.close(); } catch (_) {}
      }, 500);
    });

    GM_addValueChangeListener('sa_pa_batch_event', function (nome, ant, novo) {
      if (!novo || !novo.msg || (Date.now() - (novo.ts || 0) > 30000)) return;
      try {
        window.postMessage(novo.msg, '*');
      } catch (_) {}
    });

    return;
  }

  function emitirParaControleOperacional(msgObj) {
    if (!msgObj) return;
    try {
      if (window.opener) window.opener.postMessage(msgObj, '*');
      if (window.top && window.top.opener && window.top.opener !== window.opener) {
        window.top.opener.postMessage(msgObj, '*');
      }
    } catch (_) {}
    try {
      if (typeof GM_setValue === 'function') {
        GM_setValue('sa_pa_batch_event', { msg: msgObj, ts: Date.now() + Math.random() });
      }
    } catch (_) {}
  }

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
  let lastAutoSavedBlockKey = '';
  let cadastrarReadySinceTs = 0;
  let saveHookInstalledDocs = new WeakSet();
  let saveButtonLocked = false;
  let saveLockReason = '';
  let salvarClickedAt = 0;
  let saveSuccessWatcherTimer = null;
  let closeTabScheduled = false;
  let cloudSyncDonePromise = null;
  let activeBatchMeta = null;
  let isBatchSession = false;
  let batchReloadScheduled = false;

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
          try {
            if (window.history && typeof window.history.replaceState === 'function') {
              window.history.replaceState(null, '', window.location.pathname + window.location.search);
            }
          } catch (e) {}
        }
      }
    } catch (e) {}
  }

  function clearActivePayloadStorage() {
    currentPayload = null;
    try { localStorage.removeItem('fedex_pa_active_payload'); } catch (e) {}
    try { if (typeof GM_setValue === 'function') GM_setValue('fedex_pa_active_payload', ''); } catch (e) {}
    try {
      if (IS_TOP_WINDOW && window.location.hash && window.location.hash.includes('fedex_pa=') && window.history && window.history.replaceState) {
        window.history.replaceState(null, '', window.location.pathname + window.location.search);
      }
    } catch (e) {}
  }

  function saveLocalPayload(p) {
    if (!p || !p.blockId) return;
    p = sanitizePayloadIata(p);
    currentPayload = p;
    if (p.batchMode) {
      isBatchSession = true;
      activeBatchMeta = {
        blockId: p.blockId,
        blockLabel: p.blockLabel || p.destino,
        batchId: p.batchId || '',
        batchSeq: p.batchSeq || 0,
        timestamp: p.timestamp || Date.now(),
        opId: p.opId || ''
      };
    } else {
      activeBatchMeta = null;
    }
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
      emitirParaControleOperacional({ type: 'PREALERTA_CONCLUIDO', payload: doneData });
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

  async function notifyBatchItemFailedAndReload(payload, auditRes, errMsg = '') {
    if (!payload || !payload.batchMode) return;
    if (batchReloadScheduled) return;
    batchReloadScheduled = true;

    const failReport = {
      blockId: payload.blockId,
      blockLabel: payload.blockLabel || payload.destino,
      batchId: payload.batchId || (activeBatchMeta && activeBatchMeta.batchId) || '',
      batchSeq: payload.batchSeq || (activeBatchMeta && activeBatchMeta.batchSeq) || 0,
      timestamp: payload.timestamp || Date.now(),
      opId: payload.opId || '',
      passed: auditRes ? Number(auditRes.passed || 0) : 0,
      total: auditRes ? Number(auditRes.total || 13) : 13,
      failed: auditRes && Array.isArray(auditRes.failed) ? auditRes.failed : [],
      errorMessage: String(errMsg || ''),
      failedAt: Date.now()
    };

    if (!IS_TOP_WINDOW) {
      try {
        window.top.postMessage({ type: 'FEDEX_PA_BATCH_FAIL_TO_TOP', payload: failReport, authJwt: payload.authJwt || '' }, '*');
      } catch (e) {}
      return;
    }

    const jwtForCloud = payload.authJwt || (currentPayload && currentPayload.authJwt) || '';
    clearActivePayloadStorage();
    activeBatchMeta = null;

    updateHudStatus('❌ Falha na validação! Atualizando página para o próximo destino...', '#f87171');

    emitirParaControleOperacional({ type: 'PREALERTA_BATCH_ITEM_FAILED', payload: failReport });

    try {
      await Promise.race([
        cloudRequest('POST', `${SUPABASE_URL}?on_conflict=id`, [{
          id: QUEUE_ROW_ID,
          destino: failReport.blockId,
          cia: payload.cia || 'TAM',
          operador: 'POWERAPPS_TAMPERMONKEY',
          status: 'FALHOU',
          operacao: failReport.opId || 'ATIVA',
          dados: failReport
        }], jwtForCloud),
        sleep(1500)
      ]);
    } catch (e) {}

    await sleep(350);
    try { window.top.location.reload(); } catch (e) { window.location.reload(); }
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
        if (!isElementVisibleOnScreen(doc, el)) continue;
        const rect = el.getBoundingClientRect();
        if (rect.width >= 10 && rect.width <= 800 && rect.height >= 8 && rect.height <= 140 && rect.top >= 0) {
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
    // 0) Tenta primeiro o elemento exato que acabou de ser manipulado por selectClassicDropdown
    const ddMapKey = (labelCandidates || []).map(normalizeText).join('|');
    const knownEl = ddMapKey ? lastMatchedDropdownElByKey.get(ddMapKey) : null;
    if (knownEl && doc.contains(knownEl)) {
      const knownVal = extractText(knownEl);
      if (knownVal) return knownVal;
    }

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
      const maxDy = Math.max(220, (lRect.height || 24) * 6);
      const maxDx = Math.max(320, (lRect.width || 120) * 2);
      if (dy >= 4 && dy <= maxDy && dx <= maxDx) {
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
        if (r.width >= 36 && r.height >= 12 && r.width <= 1200 && r.height <= 650) {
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
      const vwDoc = (doc.defaultView && doc.defaultView.innerWidth) || window.innerWidth || 1280;
      const vhDoc = (doc.defaultView && doc.defaultView.innerHeight) || window.innerHeight || 720;
      const maxCardW = Math.max(950, vwDoc * 0.42);
      const maxCardH = Math.max(550, vhDoc * 0.55);
      const imgOrBtns = Array.from(doc.querySelectorAll('img, button, [role="button"], .appmagic-image, [data-control-name]')).filter(el => {
        if (!isElementVisibleOnScreen(doc, el)) return false;
        const r = el.getBoundingClientRect();
        return r.width >= 80 && r.width <= maxCardW && r.height >= 50 && r.height <= maxCardH && r.top > 80;
      });
      if (imgOrBtns.length >= 3) {
        for (let i = 0; i < imgOrBtns.length; i++) {
          const r0 = imgOrBtns[i].getBoundingClientRect();
          const tolTop = Math.max(60, r0.height * 0.25);
          const tolW = Math.max(80, r0.width * 0.22);
          const tolH = Math.max(70, r0.height * 0.25);
          const rowGroup = imgOrBtns.filter(other => {
            const ro = other.getBoundingClientRect();
            return Math.abs(ro.top - r0.top) <= tolTop &&
              Math.abs(ro.width - r0.width) <= tolW &&
              Math.abs(ro.height - r0.height) <= tolH;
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
  const lastMatchedDropdownElByKey = new Map();
  async function selectClassicDropdown(doc, labelCandidates, targetValue, fallbackCurrentTexts = []) {
    if (!targetValue) return false;
    const targetNorm = normalizeText(targetValue);
    const win = doc.defaultView || window;
    const KbEv = win.KeyboardEvent || KeyboardEvent;

    const isValMatched = (rawTxt) => {
      const n = normalizeText(rawTxt || '');
      return Boolean(n) && (n === targetNorm || (targetNorm.length >= 4 && n.startsWith(targetNorm)));
    };

    const locateTrigger = () => {
      let el = findControlBelowLabel(
        doc,
        labelCandidates,
        '.appmagic-dropdownLabel, .appmagic-dropdown, [role="listbox"], [role="combobox"], [role="button"][aria-haspopup], select'
      );
      if (!el) {
        const lRect = findLabelRect(doc, labelCandidates);
        if (lRect) {
          const probeX = lRect.left + Math.min(Math.max(lRect.width / 2, 45), 90);
          const probeY = lRect.bottom + 24;
          const hit = doc.elementFromPoint(probeX, probeY);
          if (hit) {
            el = hit.closest('.appmagic-dropdown, [role="listbox"], [role="combobox"], [role="button"], select') || hit;
          }
        }
      }
      if (!el && fallbackCurrentTexts.length > 0) {
        const fbNorms = fallbackCurrentTexts.map(normalizeText);
        const candidates = Array.from(doc.querySelectorAll('.appmagic-dropdownLabel, .appmagic-dropdown, [role="listbox"], [role="button"], div, span'));
        for (const c of candidates) {
          if (c.children.length > 3) continue;
          const t = normalizeText(c.textContent || '');
          if (fbNorms.includes(t)) {
            const r = c.getBoundingClientRect();
            if (r.width >= 30 && r.height >= 15 && r.top > 0) {
              el = c;
              break;
            }
          }
        }
      }
      return el;
    };

    const readCurrentDropdownNorm = (triggerEl) => {
      if (typeof readClassicDropdownValue === 'function') {
        const viaReader = readClassicDropdownValue(doc, labelCandidates, fallbackCurrentTexts);
        if (viaReader) return normalizeText(viaReader);
      }
      if (!triggerEl) return '';
      if (triggerEl.tagName === 'SELECT') {
        const selOpt = triggerEl.options && triggerEl.options[triggerEl.selectedIndex];
        return normalizeText(selOpt ? selOpt.textContent : triggerEl.value);
      }
      const lblNode = triggerEl.querySelector?.('.appmagic-dropdownLabelText, .appmagic-dropdownLabel');
      return normalizeText((lblNode ? lblNode.textContent : triggerEl.textContent) || '');
    };

    let triggerEl = locateTrigger();
    if (!triggerEl) return false;
    const ddMapKey = (labelCandidates || []).map(normalizeText).join('|');
    if (ddMapKey) lastMatchedDropdownElByKey.set(ddMapKey, triggerEl);

    if (isValMatched(readCurrentDropdownNorm(triggerEl))) return true;

    // Suporte direto a <select> nativo, caso exista
    if (triggerEl.tagName === 'SELECT') {
      const opt = Array.from(triggerEl.options || []).find(o => isValMatched(o.textContent) || isValMatched(o.value));
      if (opt) {
        triggerEl.value = opt.value;
        triggerEl.dispatchEvent(new (win.Event || Event)('input', { bubbles: true }));
        triggerEl.dispatchEvent(new (win.Event || Event)('change', { bubbles: true }));
        await sleep(160);
        return isValMatched(readCurrentDropdownNorm(triggerEl));
      }
    }

    // Se algum input (ex.: VALOR TOTAL) ainda estiver focado, faz blur antes de abrir o dropdown
    try {
      if (doc.activeElement && (doc.activeElement.tagName === 'INPUT' || doc.activeElement.tagName === 'TEXTAREA')) {
        doc.activeElement.blur();
        await sleep(80);
      }
    } catch (e) {}

    const findMatchingFlyoutOption = (outerDrop, innerLabel) => {
      const optionSelectors = '.appmagic-dropdownListItem, .appmagic-dropdownFlyout li, .appmagic-dropdownFlyout div, [role="option"], [role="listitem"], .powerapps-flyout div, li';
      const searchDocs = [doc];
      try {
        if (window.document && window.document !== doc) searchDocs.push(window.document);
      } catch (e) {}

      for (const sDoc of searchDocs) {
        let options = Array.from(sDoc.querySelectorAll(optionSelectors));
        if (options.length === 0) {
          options = Array.from(sDoc.querySelectorAll('div, span, li'));
        }
        // Prioriza itens dentro de flyout/listbox aberto, evitando o próprio botão/trigger (outerDrop)
        const ranked = [];
        for (const opt of options) {
          if (opt === triggerEl || opt === innerLabel || opt === outerDrop) continue;
          if (outerDrop && outerDrop.contains && outerDrop.contains(opt)) continue;
          if (opt.children.length > 2) continue;
          const r = opt.getBoundingClientRect();
          if (r.width < 6 || r.height < 8 || r.top < 0) continue;
          const txt = normalizeText(opt.textContent || '');
          if (txt === targetNorm || (targetNorm.length >= 4 && txt.startsWith(targetNorm))) {
            const isFlyout = Boolean(opt.closest?.('.appmagic-dropdownFlyout, .powerapps-flyout, [role="listbox"], [role="option"]'));
            ranked.push({ opt, score: (isFlyout ? 0 : 10) + (txt === targetNorm ? 0 : 2) + opt.children.length });
          }
        }
        if (ranked.length > 0) {
          ranked.sort((a, b) => a.score - b.score);
          return ranked[0].opt;
        }
      }
      return null;
    };

    const waitAndVerifySelected = async (maxWaitMs = 560) => {
      const started = Date.now();
      while (Date.now() - started < maxWaitMs) {
        const curTrigger = locateTrigger() || triggerEl;
        if (curTrigger && ddMapKey) lastMatchedDropdownElByKey.set(ddMapKey, curTrigger);
        if (isValMatched(readCurrentDropdownNorm(curTrigger))) return true;
        await sleep(80);
      }
      return false;
    };

    // Até 4 tentativas com estratégias distintas (sempre clique ÚNICO para nunca abrir e fechar no mesmo ciclo)
    for (let attempt = 1; attempt <= 4; attempt++) {
      triggerEl = locateTrigger() || triggerEl;
      if (!triggerEl) return false;
      if (ddMapKey) lastMatchedDropdownElByKey.set(ddMapKey, triggerEl);
      if (isValMatched(readCurrentDropdownNorm(triggerEl))) return true;

      const outerDrop = triggerEl.closest?.('.appmagic-dropdown, [role="listbox"], [role="combobox"], [role="button"]') || triggerEl;
      const innerLabel = outerDrop.querySelector?.('.appmagic-dropdownLabel') || triggerEl.closest?.('.appmagic-dropdownLabel') || triggerEl;
      const arrowEl = outerDrop.querySelector?.('.appmagic-dropdownLabelArrow, .appmagic-dropdown-arrow, svg');

      if (attempt > 1) {
        try {
          (doc.activeElement || outerDrop).dispatchEvent(new KbEv('keydown', { bubbles: true, key: 'Escape', keyCode: 27, which: 27 }));
        } catch (e) {}
        await sleep(140);
      }

      if (attempt === 1) {
        // Tentativa 1: clique único no label interno (ou container)
        simulateRealClick(innerLabel || outerDrop);
      } else if (attempt === 2) {
        // Tentativa 2: clique único na seta/chevron ou borda direita do dropdown
        if (arrowEl) {
          simulateRealClick(arrowEl);
        } else {
          const r = outerDrop.getBoundingClientRect();
          simulateRealClick(outerDrop, r.right - Math.min(18, r.width * 0.15), r.top + r.height / 2);
        }
      } else if (attempt === 3) {
        // Tentativa 3: foco + clique único no container externo
        try { outerDrop.focus(); } catch (e) {}
        await sleep(80);
        simulateRealClick(outerDrop);
      } else {
        // Tentativa 4: teclado (Space/Enter para abrir + fallback ArrowDown/ArrowUp)
        try { outerDrop.focus(); } catch (e) {}
        await sleep(80);
        try {
          outerDrop.dispatchEvent(new KbEv('keydown', { bubbles: true, key: ' ', code: 'Space', keyCode: 32, which: 32 }));
          outerDrop.dispatchEvent(new KbEv('keyup', { bubbles: true, key: ' ', code: 'Space', keyCode: 32, which: 32 }));
        } catch (e) {}
      }

      // Aguarda ativamente (polling até 800ms) o flyout renderizar (crucial em abas em background)
      let matchedOpt = null;
      const pollStart = Date.now();
      while (Date.now() - pollStart < 800) {
        await sleep(80);
        matchedOpt = findMatchingFlyoutOption(outerDrop, innerLabel);
        if (matchedOpt) break;
      }

      if (matchedOpt) {
        simulateRealClick(matchedOpt);
        if (await waitAndVerifySelected(640)) return true;
      } else if (attempt === 4) {
        // Último recurso por teclado: tenta alternar com ArrowDown/ArrowUp + Enter se for dropdown binário (ex.: CONS NUMBER <-> TRACKING NUMBER)
        for (const dirKey of ['ArrowDown', 'ArrowUp']) {
          const kc = dirKey === 'ArrowDown' ? 40 : 38;
          try {
            outerDrop.focus();
            outerDrop.dispatchEvent(new KbEv('keydown', { bubbles: true, key: dirKey, keyCode: kc, which: kc }));
            outerDrop.dispatchEvent(new KbEv('keydown', { bubbles: true, key: 'Enter', keyCode: 13, which: 13 }));
          } catch (e) {}
          if (await waitAndVerifySelected(400)) return true;
        }
      }
    }

    return isValMatched(readCurrentDropdownNorm(locateTrigger() || triggerEl));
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
    const centerX = boxRect.left + Math.min(Math.max(55, boxRect.width * 0.25), boxRect.width - 40);
    const centerY = boxRect.top + boxRect.height / 2;
    const chevronX = boxRect.right - Math.min(34, Math.max(18, boxRect.width * 0.06));
    const chevronY = boxRect.top + boxRect.height / 2;

    const hitCenter = doc.elementFromPoint(centerX, centerY);
    if (hitCenter) {
      simulateRealClick(hitCenter, centerX, centerY);
      await sleep(220);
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
        await sleep(280);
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
  // 4. AUDITORIA RÁPIDA PÓS-PREENCHIMENTO (VALIDAÇÃO DOS 13 CAMPOS NA TELA)
  // ============================================================================
  function readClassicDropdownValue(doc, labelCandidates, knownOptionPool = []) {
    const labelNorms = (labelCandidates || []).map(normalizeText);
    const cleanVal = (raw) => {
      const s = String(raw || '').replace(/\s+/g, ' ').trim();
      if (!s) return '';
      const norm = normalizeText(s);
      if (labelNorms.includes(norm)) return '';
      return s;
    };
    const extractText = (el) => {
      if (!el) return '';
      if (el.tagName === 'SELECT') {
        const opt = el.options && el.options[el.selectedIndex];
        return cleanVal(opt ? opt.textContent : el.value);
      }
      const lblNode = el.querySelector && el.querySelector('.appmagic-dropdownLabelText, .appmagic-dropdownLabel, .appmagic-dropdownLabelText-selected');
      if (lblNode) {
        const t = cleanVal(lblNode.textContent);
        if (t) return t;
      }
      const direct = cleanVal(el.textContent || el.value);
      if (direct) return direct;
      const box = el.closest && el.closest('.appmagic-dropdown, [data-control-name], [role="combobox"], [role="listbox"]');
      if (box && box !== el) {
        const boxLbl = box.querySelector && box.querySelector('.appmagic-dropdownLabelText, .appmagic-dropdownLabel');
        if (boxLbl) {
          const t = cleanVal(boxLbl.textContent);
          if (t) return t;
        }
        const boxInp = box.querySelector && box.querySelector('input');
        if (boxInp && boxInp.value) {
          const t = cleanVal(boxInp.value);
          if (t) return t;
        }
        const boxTxt = cleanVal(box.textContent);
        if (boxTxt) return boxTxt;
      }
      const aria = cleanVal(el.getAttribute && (el.getAttribute('aria-valuetext') || el.getAttribute('title')));
      if (aria) return aria;
      return '';
    };

    const lRect = findLabelRect(doc, labelCandidates);
    if (lRect) {
      const selector = '.appmagic-dropdownLabelText, .appmagic-dropdownLabel, .appmagic-dropdown, [role="listbox"], [role="combobox"], [role="button"][aria-haspopup], select';
      const maxDy = Math.max(220, (lRect.height || 24) * 6);
      const maxDx = Math.max(320, (lRect.width || 120) * 2);
      const scored = [];
      for (const ctrl of Array.from(doc.querySelectorAll(selector))) {
        const r = ctrl.getBoundingClientRect();
        if (r.width < 12 || r.height < 10 || r.top <= 0) continue;
        const dy = r.top - lRect.top;
        const dx = Math.abs(r.left - lRect.left);
        if (dy >= 4 && dy <= maxDy && dx <= maxDx) {
          scored.push({ ctrl, score: dy * 2 + dx });
        }
      }
      scored.sort((a, b) => a.score - b.score);
      for (const item of scored) {
        const val = extractText(item.ctrl);
        if (val) return val;
      }

      // Fallback espacial em múltiplos pontos (suporta telas ultrawide / zoom alto no Edge e Chrome)
      const xOffsets = [Math.min(Math.max(lRect.width / 2, 45), 110), 40, 150];
      const yOffsets = [22, 42, 66, 92];
      for (const dyOff of yOffsets) {
        for (const dxOff of xOffsets) {
          const hit = doc.elementFromPoint(lRect.left + dxOff, lRect.bottom + dyOff);
          if (!hit) continue;
          const target = hit.closest('.appmagic-dropdown, [role="listbox"], [role="combobox"], [role="button"], [data-control-name]') || hit;
          const val = extractText(target);
          if (val) return val;
        }
      }
    }

    const fallbackEl = findControlBelowLabel(
      doc,
      labelCandidates,
      '.appmagic-dropdownLabelText, .appmagic-dropdownLabel, .appmagic-dropdown, [role="listbox"], [role="combobox"], [role="button"][aria-haspopup], select'
    );
    const fbDirect = extractText(fallbackEl);
    if (fbDirect) return fbDirect;

    // Fallback final: procura nos dropdowns visíveis do formulário (mesmo em Shadow DOM) um valor pertencente ao domínio deste campo
    if (Array.isArray(knownOptionPool) && knownOptionPool.length > 0) {
      const poolNorms = knownOptionPool.map(normalizeText);
      const deepEls = queryAllDeep(doc);
      for (const el of deepEls) {
        if (!el || (el.children && el.children.length > 3)) continue;
        if (!isElementVisibleOnScreen(doc, el)) continue;
        const txt = normalizeText(el.textContent || '');
        if (!txt) continue;
        if (poolNorms.some(opt => txt === opt || (opt.length >= 4 && txt.startsWith(opt)))) {
          const r = el.getBoundingClientRect();
          if (r.width >= 20 && r.height >= 12 && r.top > 0) {
            return String(el.textContent || '').trim();
          }
        }
      }
    }
    return '';
  }

  function isColoredChipBackground(bg) {
    if (!bg || bg === 'transparent' || bg === 'rgba(0, 0, 0, 0)') return false;
    const m = String(bg).match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)/i);
    if (!m) return false;
    const r = Number(m[1]), g = Number(m[2]), b = Number(m[3]);
    const a = m[4] !== undefined ? Number(m[4]) : 1;
    if (!Number.isFinite(a) || a <= 0.1) return false;
    // Ignore white/near-white input backgrounds (e.g. #FFFFFF / #FAFAFA)
    if (r >= 242 && g >= 242 && b >= 242) return false;
    return true;
  }

  function hasSelectedChipSignal(el, rect, win) {
    const chipClassRe = /selected[-_]?item|selectedItems|combobox[-_]?item|appmagic-combobox-item|pill|chip|tag[-_]?item|selectedFound/i;
    let cur = el;
    for (let depth = 0; cur && depth < 4; depth++, cur = cur.parentElement) {
      if (cur.getAttribute && cur.getAttribute('role') === 'listbox') return false;
      const cr = cur.getBoundingClientRect ? cur.getBoundingClientRect() : null;
      // Stop climbing once we reach the full combobox container or form wrapper
      if (cr && cr.width >= rect.width * 0.82 && depth > 0) break;

      const cls = typeof cur.className === 'string' ? cur.className : '';
      const part = cur.getAttribute ? (cur.getAttribute('data-control-part') || '') : '';
      if (chipClassRe.test(cls) || /selected|pill|chip/i.test(part)) {
        return true;
      }
      if (cur.tagName === 'LI' && cur.parentElement && cur.parentElement.tagName === 'UL') {
        const pRole = cur.parentElement.getAttribute ? cur.parentElement.getAttribute('role') : '';
        if (pRole !== 'listbox' && (!cr || cr.height <= (rect.bottom - rect.top) + 10)) {
          return true;
        }
      }
      if (win && typeof win.getComputedStyle === 'function') {
        try {
          const style = win.getComputedStyle(cur);
          if (style && isColoredChipBackground(style.backgroundColor)) {
            if (!cr || (cr.width < rect.width * 0.80 && cr.height >= 12 && cr.height <= (rect.bottom - rect.top) + 6)) {
              return true;
            }
          }
        } catch (e) {}
      }
    }
    return false;
  }

  function readComboBoxSelectionStatus(doc, boxRect, labelCandidates) {
    let rect = boxRect;
    if (!rect && labelCandidates) {
      const lRect = findLabelRect(doc, labelCandidates);
      if (lRect) {
        rect = { left: lRect.left, right: lRect.left + 320, top: lRect.bottom + 2, bottom: lRect.bottom + 54, width: 320, height: 52 };
      }
    }
    if (!rect) return { selected: false, value: '', typedOnly: '' };
    const rectWidth = rect.width || (rect.right - rect.left);
    const normRect = { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rectWidth };
    const win = doc.defaultView || (typeof window !== 'undefined' ? window : null);

    const selectedTokens = [];
    const typedTokens = [];
    const allEls = queryAllDeep(doc);
    for (const el of allEls) {
      if (el.closest && el.closest('[role="listbox"]')) continue;
      const r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
      if (!r || r.width < 6 || r.height < 8) continue;
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      // Ignore dropdown chevron button on the right edge
      if (cx > (normRect.right - 32)) continue;
      if (cx < (normRect.left - 8) || cx > (normRect.right + 8) || cy < (normRect.top - 6) || cy > (normRect.bottom + 6)) continue;

      if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
        const iv = normalizeText(el.value || '');
        if (iv && iv.length <= 24) typedTokens.push(iv);
        continue;
      }

      if (el.children && el.children.length > 2) continue;
      const t = normalizeText(el.textContent || '');
      if (!t || t.length > 24 || t === 'ORIGEM' || t === 'DESTINO') continue;

      if (hasSelectedChipSignal(el, normRect, win)) {
        selectedTokens.push(t);
      } else {
        typedTokens.push(t);
      }
    }

    if (selectedTokens.length > 0) {
      return { selected: true, value: Array.from(new Set(selectedTokens)).join(' '), typedOnly: '' };
    }
    return {
      selected: false,
      value: '',
      typedOnly: typedTokens.length > 0 ? Array.from(new Set(typedTokens)).join(' ') : ''
    };
  }

  function normalizeDateBrForAudit(val) {
    const s = String(val || '').trim();
    const mBr = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    if (mBr) return `${mBr[1].padStart(2, '0')}/${mBr[2].padStart(2, '0')}/${mBr[3]}`;
    const mIso = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
    if (mIso) return `${mIso[3].padStart(2, '0')}/${mIso[2].padStart(2, '0')}/${mIso[1]}`;
    return s;
  }

  function parseCurrencyForAudit(val) {
    let s = String(val || '').trim().replace(/[^\d.,-]/g, '');
    if (!s) return NaN;
    if (s.includes('.') && s.includes(',')) s = s.replace(/\./g, '').replace(',', '.');
    else if (s.includes(',')) s = s.replace(',', '.');
    return parseFloat(s);
  }

  function auditPowerAppsFormValues(doc, p, origBoxRect, destBoxRect) {
    const inputsNow = getOrderedFormInputs(doc);
    const dataEl = inputsNow[0];
    const finalAwbEl = inputsNow[1];
    const volEl = inputsNow[2];
    const pesoRealEl = inputsNow[3];
    const pesoTaxEl = inputsNow[4];
    const valorEl = inputsNow[5];
    const awbBoxEl = inputsNow[inputsNow.length - 1];

    const checks = [];
    const addCheck = (campo, esperado, atual, ok) => {
      checks.push({ campo, esperado: String(esperado ?? ''), atual: String(atual ?? ''), ok: Boolean(ok) });
    };

    // 1. DATA
    const expData = normalizeDateBrForAudit(p.data || '');
    const gotData = normalizeDateBrForAudit(dataEl ? dataEl.value : '');
    addCheck('DATA', expData, gotData || '(vazio)', !expData || gotData === expData);

    // 2. CIA
    const expCia = normalizeText(p.cia || 'TAM');
    const gotCia = normalizeText(readClassicDropdownValue(doc, ['CIA'], ['GOL', 'TAM', 'LATAM', 'AZUL']));
    addCheck('CIA', expCia, gotCia || '(vazio)', gotCia === expCia);

    // 3. SERVIÇO
    const expServ = normalizeText(p.servico || 'RESERVADO');
    const gotServ = normalizeText(readClassicDropdownValue(doc, ['SERVICO', 'SERVIÇO'], ['ECONOMICO', 'RAPIDO', 'URGENTE', 'RESERVADO', 'ESTANDAR', 'VELOZ', 'PROXIMO VOO']));
    addCheck('SERVIÇO', expServ, gotServ || '(vazio)', gotServ === expServ || (expServ.length >= 4 && gotServ.startsWith(expServ)));

    // 4. Prefixo CIA
    const expPref = normalizeText(p.prefixoCia || '957');
    const gotPref = normalizeText(readClassicDropdownValue(doc, ['PREFIXO CIA'], ['127', '957', '577']));
    addCheck('Prefixo CIA', expPref, gotPref || '(vazio)', gotPref === expPref);

    // 5. Final AWB Cia
    const expFinal = String(p.finalAwbCia ?? '').trim();
    const gotFinal = String(finalAwbEl ? finalAwbEl.value : '').trim();
    addCheck('Final AWB Cia', expFinal, gotFinal || '(vazio)', gotFinal === expFinal);

    // 6. TOTAL VOL CIA
    const expVol = String(p.volumes ?? '').trim();
    const gotVol = String(volEl ? volEl.value : '').trim();
    addCheck('TOTAL VOL CIA', expVol, gotVol || '(vazio)', gotVol === expVol || Number(gotVol) === Number(expVol));

    // 7. ORIGEM (exige item selecionado com chip azul na lista, não apenas texto digitado)
    const expOrig = normalizeText(p.origem || 'GRU');
    const origStatus = readComboBoxSelectionStatus(doc, origBoxRect, ['ORIGEM']);
    const origOk = origStatus.selected && (new RegExp('\\b' + expOrig + '\\b').test(origStatus.value) || origStatus.value === expOrig);
    const origDisplay = origStatus.selected
      ? origStatus.value
      : (origStatus.typedOnly ? `${origStatus.typedOnly} (só digitado, não selecionado)` : '(vazio)');
    addCheck('ORIGEM', expOrig, origDisplay, origOk);

    // 8. DESTINO (exige item selecionado com chip azul na lista, não apenas texto digitado)
    const expDest = normalizeText(p.destino || '');
    const destStatus = readComboBoxSelectionStatus(doc, destBoxRect, ['DESTINO']);
    const destOk = !expDest || (destStatus.selected && (new RegExp('\\b' + expDest + '\\b').test(destStatus.value) || destStatus.value === expDest));
    const destDisplay = destStatus.selected
      ? destStatus.value
      : (destStatus.typedOnly ? `${destStatus.typedOnly} (só digitado, não selecionado)` : '(vazio)');
    addCheck('DESTINO', expDest, destDisplay, destOk);

    // 9. PESO REAL (sempre número inteiro — bloqueia qualquer valor quebrado como 10,5 ou 5.7)
    const expPReal = String(p.pesoReal ?? '').replace(/[.,].*$/, '').trim();
    const rawGotPReal = String(pesoRealEl ? pesoRealEl.value : '').trim();
    const pRealHasDecimal = /[.,]/.test(rawGotPReal);
    const pRealIsInt = /^\d+$/.test(rawGotPReal);
    const pRealOk = pRealIsInt && rawGotPReal === expPReal;
    const pRealDisplay = !rawGotPReal
      ? '(vazio)'
      : (pRealHasDecimal ? `${rawGotPReal} (número quebrado — precisa ser inteiro)` : rawGotPReal);
    addCheck('PESO REAL', expPReal, pRealDisplay, pRealOk);

    // 10. PESO TAXADO (sempre número inteiro — bloqueia qualquer valor quebrado como 10,5 ou 5.7)
    const expPTax = String(p.pesoTaxado ?? '').replace(/[.,].*$/, '').trim();
    const rawGotPTax = String(pesoTaxEl ? pesoTaxEl.value : '').trim();
    const pTaxHasDecimal = /[.,]/.test(rawGotPTax);
    const pTaxIsInt = /^\d+$/.test(rawGotPTax);
    const pTaxOk = pTaxIsInt && rawGotPTax === expPTax;
    const pTaxDisplay = !rawGotPTax
      ? '(vazio)'
      : (pTaxHasDecimal ? `${rawGotPTax} (número quebrado — precisa ser inteiro)` : rawGotPTax);
    addCheck('PESO TAXADO', expPTax, pTaxDisplay, pTaxOk);

    // 11. VALOR TOTAL
    const expValStr = String(p.valorTotal ?? '').replace('.', ',').trim();
    const gotValStr = String(valorEl ? valorEl.value : '').trim();
    const expValNum = parseCurrencyForAudit(expValStr);
    const gotValNum = parseCurrencyForAudit(gotValStr);
    const valOk = Number.isFinite(expValNum) && Number.isFinite(gotValNum)
      ? Math.abs(expValNum - gotValNum) < 0.015
      : gotValStr === expValStr;
    addCheck('VALOR TOTAL', expValStr, gotValStr || '(vazio)', valOk);

    // 12. TIPO
    const expTipo = normalizeText(p.tipo || 'CONS NUMBER');
    const gotTipo = normalizeText(readClassicDropdownValue(doc, ['TIPO'], ['CONS NUMBER', 'TRACKING NUMBER']));
    addCheck('TIPO', expTipo, gotTipo || '(vazio)', gotTipo === expTipo || (expTipo.length >= 4 && gotTipo.startsWith(expTipo)));

    // 13. AWB FEDEX
    const expItens = Array.isArray(p.itens) ? p.itens.map(x => String(x || '').trim()).filter(Boolean) : [];
    const gotItens = String(awbBoxEl ? awbBoxEl.value : '').split(/[\r\n]+/).map(x => x.trim()).filter(Boolean);
    const itensOk = expItens.length === gotItens.length && expItens.every((v, idx) => gotItens[idx] === v);
    addCheck('AWB FEDEX', `${expItens.length} item(ns)`, `${gotItens.length} item(ns)`, itensOk);

    const passed = checks.filter(c => c.ok).length;
    const failed = checks.filter(c => !c.ok);
    return {
      validated: failed.length === 0,
      passed,
      total: checks.length,
      failed
    };
  }

  // ============================================================================
  // EXECUÇÃO COMPLETA DOS 13 CAMPOS
  // ============================================================================
  async function fillPowerAppsFormInDoc(doc, rawPayload) {
    if (!doc || !rawPayload || fillInProgress) return false;
    const p = sanitizePayloadIata(rawPayload);
    fillInProgress = true;
    installSalvarButtonHook(doc);
    setSaveButtonLock(doc, true, 'Botão SALVAR bloqueado durante o preenchimento automático.');
    updateHudStatus('⏳ Preenchendo os 13 campos... (SALVAR bloqueado)', '#f59e0b');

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
      let origBoxRectAudit = null;
      let destBoxRectAudit = null;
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

        origBoxRectAudit = origBoxRect;
        destBoxRectAudit = destBoxRect;
        let okOrig = await selectComboBoxByGridRect(doc, origBoxRect, p.origem || 'GRU', plainInputsSet);
        await sleep(200);
        if (!readComboBoxSelectionStatus(doc, origBoxRect, ['ORIGEM']).selected) {
          await sleep(180);
          okOrig = await selectComboBoxByGridRect(doc, origBoxRect, p.origem || 'GRU', plainInputsSet);
          await sleep(200);
        }
        if (okOrig) filledCount++;

        let okDest = await selectComboBoxByGridRect(doc, destBoxRect, p.destino || '', plainInputsSet);
        await sleep(200);
        if (p.destino && !readComboBoxSelectionStatus(doc, destBoxRect, ['DESTINO']).selected) {
          await sleep(180);
          okDest = await selectComboBoxByGridRect(doc, destBoxRect, p.destino || '', plainInputsSet);
          await sleep(200);
        }
        if (okDest) filledCount++;
      }

      // 13. DATA
      if (p.data) {
        const okData = await fillPowerAppsDateField(doc, dataInputEl, p.data);
        if (okData) filledCount++;
      }

      lastAutoFilledBlockKey = `${p.blockId}_${p.timestamp || ''}`;
      installSalvarButtonHook(doc);

      // Auditoria rápida pós-preenchimento direto nos controles renderizados na tela
      updateHudStatus('🔎 Auditando os 13 campos preenchidos...', '#38bdf8');
      await sleep(240);
      let auditRes = auditPowerAppsFormValues(doc, p, origBoxRectAudit, destBoxRectAudit);
      if (!auditRes.validated && Array.isArray(auditRes.checks)) {
        // Autocorreção automática de dropdowns clássicos (ex.: TIPO: CONS NUMBER <-> TRACKING NUMBER) antes de falhar
        const failedLabels = new Set(auditRes.checks.filter(c => !c.ok).map(c => normalizeText(c.label)));
        let retriedAny = false;
        if (failedLabels.has('TIPO')) {
          updateHudStatus('🔄 Corrigindo campo TIPO automaticamente...', '#f59e0b');
          await selectClassicDropdown(doc, ['TIPO'], p.tipo || 'CONS NUMBER', ['TRACKING NUMBER', 'CONS NUMBER']);
          retriedAny = true;
        }
        if (failedLabels.has('CIA')) {
          await selectClassicDropdown(doc, ['CIA'], p.cia || 'TAM', ['GOL', 'TAM', 'LATAM', 'AZUL']);
          retriedAny = true;
        }
        if (failedLabels.has('SERVICO')) {
          await selectClassicDropdown(doc, ['SERVICO', 'SERVIÇO'], p.servico || 'RESERVADO', ['ECONOMICO', 'RAPIDO', 'URGENTE', 'RESERVADO', 'ESTANDAR', 'VELOZ']);
          retriedAny = true;
        }
        if (failedLabels.has('PREFIXO CIA')) {
          await selectClassicDropdown(doc, ['PREFIXO CIA'], p.prefixoCia || '957', ['127', '957', '577']);
          retriedAny = true;
        }
        if (retriedAny) {
          await sleep(280);
          auditRes = auditPowerAppsFormValues(doc, p, origBoxRectAudit, destBoxRectAudit);
        }
      }
      if (auditRes.validated) {
        setSaveButtonLock(doc, false);
        updateHudAudit({ ...auditRes, autoSaving: true });
        const clicked = await triggerAutoClickSalvar(doc, lastAutoFilledBlockKey);
        if (!clicked) {
          if (p.batchMode) {
            await notifyBatchItemFailedAndReload(p, auditRes, 'Botão SALVAR não localizado na tela após validação.');
          } else {
            updateHudAudit({ ...auditRes, autoSaving: false });
          }
        }
      } else {
        setSaveButtonLock(doc, true, 'Botão SALVAR bloqueado: auditoria detectou divergência. Clique em Refazer Preenchimento.');
        updateHudAudit(auditRes);
        if (p.batchMode) {
          await notifyBatchItemFailedAndReload(p, auditRes, '');
        }
      }
      return true;
    } catch (err) {
      setSaveButtonLock(doc, true, 'Botão SALVAR bloqueado devido a erro no preenchimento.');
      updateHudStatus('⚠️ Erro parcial ao preencher: ' + (err.message || err), '#ef4444', true);
      if (p && p.batchMode) {
        await notifyBatchItemFailedAndReload(p, null, String((err && err.message) || err || 'Erro no preenchimento'));
      }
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

  function findSalvarButtonElements(doc = document) {
    if (!doc) return [];
    const results = new Set();
    const candidates = queryAllDeep(doc);
    for (const el of candidates) {
      if (!el || el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') continue;
      if (el.children && el.children.length > 3) continue;
      const txt = normalizeText(el.textContent || '');
      if (txt !== 'SALVAR') continue;
      results.add(el);
      const wrapper = el.closest ? el.closest('button, [role="button"], div[class*="button"], .appmagic-button, [data-control-name]') : null;
      if (wrapper) results.add(wrapper);
    }
    return Array.from(results);
  }

  function findPrimarySalvarButton(doc = document) {
    const els = findSalvarButtonElements(doc).filter(el => {
      try {
        const r = el.getBoundingClientRect();
        return r.width > 30 && r.height > 18;
      } catch (e) {
        return false;
      }
    });
    if (!els.length) return null;
    const preferred = els.find(el =>
      el.tagName === 'BUTTON' ||
      (el.getAttribute && el.getAttribute('role') === 'button') ||
      (el.className && typeof el.className === 'string' && el.className.includes('appmagic-button'))
    );
    return preferred || els[0];
  }

  async function triggerAutoClickSalvar(doc, bKey) {
    if (!doc || !bKey || saveButtonLocked || lastAutoSavedBlockKey === bKey) return false;
    await sleep(350);
    if (saveButtonLocked || lastAutoSavedBlockKey === bKey) return false;
    const btn = findPrimarySalvarButton(doc);
    if (!btn) return false;
    try { btn.scrollIntoView({ block: 'center', behavior: 'instant' }); } catch (e) {}
    await sleep(80);
    const r = btn.getBoundingClientRect();
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    const hitEl = doc.elementFromPoint ? doc.elementFromPoint(cx, cy) : null;
    const target = (hitEl && isTargetSalvarButton(hitEl)) ? hitEl : btn;
    lastAutoSavedBlockKey = bKey;
    simulateRealClick(target, cx, cy);
    return true;
  }

  function applySaveButtonLockStyles(doc = document) {
    const els = findSalvarButtonElements(doc);
    for (const el of els) {
      if (!el || !el.style) continue;
      if (saveButtonLocked) {
        el.style.setProperty('pointer-events', 'none', 'important');
        el.style.setProperty('opacity', '0.38', 'important');
        el.style.setProperty('filter', 'grayscale(0.85)', 'important');
        el.style.setProperty('cursor', 'not-allowed', 'important');
        if (el.setAttribute) {
          el.setAttribute('aria-disabled', 'true');
          el.setAttribute('data-fedex-save-locked', '1');
        }
        el.title = saveLockReason || 'Botão SALVAR bloqueado pelo Pré-Alerta';
      } else if (el.getAttribute && el.getAttribute('data-fedex-save-locked') === '1') {
        el.style.removeProperty('pointer-events');
        el.style.removeProperty('opacity');
        el.style.removeProperty('filter');
        el.style.removeProperty('cursor');
        el.removeAttribute('aria-disabled');
        el.removeAttribute('data-fedex-save-locked');
        el.title = '';
      }
    }
  }

  function setSaveButtonLock(doc = document, locked = false, reason = '') {
    saveButtonLocked = Boolean(locked);
    saveLockReason = locked ? String(reason || '') : '';
    applySaveButtonLockStyles(doc);
  }

  function isTargetSalvarButton(target) {
    if (!target) return false;
    const btn = target.closest ? target.closest('button, [role="button"], div[class*="button"], .appmagic-button') : null;
    const txt = normalizeText((btn || target).textContent || '');
    return txt === 'SALVAR';
  }

  function installSalvarButtonHook(doc = document) {
    if (!doc || saveHookInstalledDocs.has(doc)) return;
    saveHookInstalledDocs.add(doc);

    const blockIfLocked = (ev) => {
      if (!saveButtonLocked) return false;
      if (isTargetSalvarButton(ev.target)) {
        ev.preventDefault();
        ev.stopImmediatePropagation();
        ev.stopPropagation();
        return true;
      }
      return false;
    };

    doc.addEventListener('pointerdown', blockIfLocked, true);
    doc.addEventListener('mousedown', blockIfLocked, true);
    doc.addEventListener('touchstart', blockIfLocked, true);
    doc.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' || ev.key === ' ') blockIfLocked(ev);
    }, true);

    doc.addEventListener('click', (ev) => {
      if (blockIfLocked(ev)) return;
      if (!currentPayload) return;
      if (isTargetSalvarButton(ev.target)) {
        cloudSyncDonePromise = notifyPreAlertaConcluido(currentPayload);
        startWatchSaveSuccessBanner();
        if (IS_TOP_WINDOW) {
          broadcastToChildIframes({ type: 'FEDEX_PA_WATCH_SAVE_SUCCESS' });
        }
      }
    }, true);
  }

  function hasPowerAppsSaveErrorBanner() {
    const docs = getAllAccessibleDocuments();
    for (const d of docs) {
      let bodyText = '';
      try {
        bodyText = normalizeText((d.body && (d.body.innerText || d.body.textContent)) || '');
      } catch (e) {}
      if (!bodyText) continue;
      if (
        bodyText.includes('UMA ENTRADA E OBRIGATORIA') ||
        bodyText.includes('CAMPOS COM PROBLEMAS') ||
        bodyText.includes('ERRO AO SALVAR')
      ) {
        return true;
      }
    }
    return false;
  }

  function hasPowerAppsSaveSuccessBanner() {
    if (hasPowerAppsSaveErrorBanner()) return false;
    const docs = getAllAccessibleDocuments();
    for (const d of docs) {
      let bodyText = '';
      try {
        bodyText = normalizeText((d.body && (d.body.innerText || d.body.textContent)) || '');
      } catch (e) {}
      if (!bodyText) continue;
      if (
        bodyText.includes('REGISTROS SALVOS COM SUCESSO') ||
        bodyText.includes('AWB CADASTRADO COM SUCESSO')
      ) {
        return true;
      }
    }
    return false;
  }

  async function triggerCloseTabAfterSaveSuccess() {
    if (closeTabScheduled) return;
    closeTabScheduled = true;
    if (saveSuccessWatcherTimer) {
      clearInterval(saveSuccessWatcherTimer);
      saveSuccessWatcherTimer = null;
    }
    if (!IS_TOP_WINDOW) {
      try { window.top.postMessage({ type: 'FEDEX_PA_SAVE_SUCCESS_CONFIRMED' }, '*'); } catch (e) {}
      return;
    }
    try {
      if (cloudSyncDonePromise) {
        await Promise.race([cloudSyncDonePromise, sleep(2500)]);
      }
    } catch (e) {}

    if (isBatchSession || activeBatchMeta) {
      if (!activeBatchMeta) {
        // Confirmação duplicada do mesmo item em modo em massa: nunca fechar a aba sozinho!
        closeTabScheduled = false;
        return;
      }
      const confirmedBatch = { ...activeBatchMeta, completedAt: Date.now() };
      clearActivePayloadStorage();
      activeBatchMeta = null;
      lastAutoFilledBlockKey = '';
      lastAutoClickedCadastrarKey = '';
      lastAutoSavedBlockKey = '';
      saveButtonLocked = false;
      closeTabScheduled = false;
      batchReloadScheduled = false;
      cadastrarReadySinceTs = 0;
      updateHudStatus(`✅ ${confirmedBatch.blockLabel || confirmedBatch.blockId} salvo! Aguardando próximo destino...`, '#34d399');
      emitirParaControleOperacional({ type: 'PREALERTA_BATCH_ITEM_CONFIRMED', payload: confirmedBatch });
      return;
    }

    updateHudStatus('✅ AWB cadastrado com sucesso! Fechando aba...', '#34d399');
    await sleep(650);
    try { window.close(); } catch (e) {}
  }

  function startWatchSaveSuccessBanner() {
    salvarClickedAt = Date.now();
    closeTabScheduled = false;
    const sawFormAtClick = Boolean(findPowerAppsFormDocument());
    const hadBannerAtClick = hasPowerAppsSaveSuccessBanner();
    let returnedHomeSince = 0;

    if (saveSuccessWatcherTimer) clearInterval(saveSuccessWatcherTimer);
    saveSuccessWatcherTimer = setInterval(() => {
      const elapsed = Date.now() - salvarClickedAt;
      if (closeTabScheduled || elapsed > 45000) {
        clearInterval(saveSuccessWatcherTimer);
        saveSuccessWatcherTimer = null;
        return;
      }
      if (elapsed < 1200) return;
      if (hasPowerAppsSaveErrorBanner()) return;

      const formStillOpen = Boolean(findPowerAppsFormDocument());
      if (sawFormAtClick) {
        // Só confirma quando o formulário REALMENTE fechar e voltar para a tela inicial (Cadastrar AWB)
        if (!formStillOpen && Boolean(findCadastrarAwbControl())) {
          if (!returnedHomeSince) {
            returnedHomeSince = Date.now();
            return;
          }
          if ((Date.now() - returnedHomeSince) >= 500) {
            triggerCloseTabAfterSaveSuccess();
          }
        } else {
          returnedHomeSince = 0;
        }
        return;
      }

      // Se este frame não tem o formulário (ex.: window.top com iframe), ignora banner antigo de itens anteriores
      if (!hadBannerAtClick && hasPowerAppsSaveSuccessBanner() && !formStillOpen && elapsed >= 1500) {
        triggerCloseTabAfterSaveSuccess();
      }
    }, 350);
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
      lastAutoSavedBlockKey = '';
      const formDoc = findPowerAppsFormDocument();
      if (formDoc) {
        fillPowerAppsFormInDoc(formDoc, data.payload);
      } else if (findCadastrarAwbControl()) {
        tryAutoOpenCadastrarAndFill(data.payload, true);
      }
    } else if (data.type === 'FEDEX_PA_HUD_STATUS' && IS_TOP_WINDOW) {
      updateHudStatus(data.msg, data.color, Boolean(data.showReloadBtn));
    } else if (data.type === 'FEDEX_PA_HUD_AUDIT' && IS_TOP_WINDOW && data.audit) {
      renderHudAuditInTop(data.audit);
    } else if (data.type === 'FEDEX_PA_SALVAR_CLICKED' && IS_TOP_WINDOW && data.payload) {
      cloudSyncDonePromise = notifyPreAlertaConcluido(data.payload);
      startWatchSaveSuccessBanner();
      broadcastToChildIframes({ type: 'FEDEX_PA_WATCH_SAVE_SUCCESS' });
    } else if (data.type === 'FEDEX_PA_WATCH_SAVE_SUCCESS') {
      startWatchSaveSuccessBanner();
    } else if (data.type === 'FEDEX_PA_SAVE_SUCCESS_CONFIRMED' && IS_TOP_WINDOW) {
      triggerCloseTabAfterSaveSuccess();
    } else if (data.type === 'FEDEX_PA_BATCH_FAIL_TO_TOP' && IS_TOP_WINDOW && data.payload) {
      const f = data.payload;
      notifyBatchItemFailedAndReload(
        {
          blockId: f.blockId,
          blockLabel: f.blockLabel,
          batchMode: true,
          batchId: f.batchId,
          batchSeq: f.batchSeq,
          timestamp: f.timestamp,
          opId: f.opId,
          authJwt: data.authJwt || ''
        },
        { passed: f.passed, total: f.total, failed: f.failed },
        f.errorMessage || ''
      );
    } else if (data.type === 'FEDEX_PA_BATCH_NEXT' && IS_TOP_WINDOW && data.payload && data.payload.blockId) {
      const nextP = sanitizePayloadIata(data.payload);
      saveLocalPayload(nextP);
      lastAutoFilledBlockKey = '';
      lastAutoClickedCadastrarKey = '';
      lastAutoSavedBlockKey = '';
      saveButtonLocked = false;
      closeTabScheduled = false;
      batchReloadScheduled = false;
      cadastrarReadySinceTs = 0;
      renderOrUpdateHud(nextP);
      updateHudStatus(`🚀 Fila em massa: iniciando ${nextP.blockLabel || nextP.destino}...`, '#38bdf8');
      emitirParaControleOperacional({
        type: 'FEDEX_PA_BATCH_ACK',
        payload: { blockId: nextP.blockId, batchId: nextP.batchId || '', batchSeq: nextP.batchSeq || 0 }
      });
      broadcastToChildIframes({ type: 'FEDEX_PA_SYNC_PAYLOAD', payload: nextP });
      setTimeout(() => initLoop(), 180);
    } else if (data.type === 'FEDEX_PA_BATCH_RELOAD' && IS_TOP_WINDOW) {
      clearActivePayloadStorage();
      activeBatchMeta = null;
      updateHudStatus('🔄 Recarregando Power Apps para o próximo destino...', '#f59e0b');
      setTimeout(() => {
        try { window.top.location.reload(); } catch (e) { window.location.reload(); }
      }, 200);
    } else if (data.type === 'FEDEX_PA_BATCH_CLOSE_TAB' && IS_TOP_WINDOW) {
      clearActivePayloadStorage();
      activeBatchMeta = null;
      updateHudStatus('✅ Fila de Pré-Alertas finalizada! Fechando aba...', '#34d399');
      setTimeout(() => {
        try { window.close(); } catch (e) {}
      }, 1200);
    }
  });

  // Avisa o Controle Operacional assim que a aba do Power Apps terminar de carregar/recarregar
  // e escuta comandos em massa enviados via GM_setValue (modo em segundo plano)
  if (IS_TOP_WINDOW) {
    const pingOpenerReady = () => {
      emitirParaControleOperacional({ type: 'FEDEX_PA_TAB_READY', ts: Date.now() });
    };
    setTimeout(pingOpenerReady, 600);
    setTimeout(pingOpenerReady, 1800);

    if (typeof GM_addValueChangeListener === 'function') {
      GM_addValueChangeListener('sa_pa_batch_next', function (nome, ant, novo) {
        if (!novo || !novo.payload || (Date.now() - (novo.ts || 0) > 30000)) return;
        window.postMessage({ type: 'FEDEX_PA_BATCH_NEXT', payload: novo.payload }, '*');
      });
      GM_addValueChangeListener('sa_pa_batch_reload', function (nome, ant, novo) {
        if (!novo || (Date.now() - (novo.ts || 0) > 15000)) return;
        window.postMessage({ type: 'FEDEX_PA_BATCH_RELOAD' }, '*');
      });
      GM_addValueChangeListener('sa_pa_batch_close_tab', function (nome, ant, novo) {
        if (!novo || (Date.now() - (novo.ts || 0) > 15000)) return;
        window.postMessage({ type: 'FEDEX_PA_BATCH_CLOSE_TAB' }, '*');
      });
    }
  }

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
        <span style="font-weight:800;font-size:11px;letter-spacing:0.04em;text-transform:uppercase;">⚡ Pré-Alerta FedEx v13.17 • ${p.blockLabel || p.destino}</span>
        <button id="fedex-pa-hud-close" style="background:none;border:none;color:#e2e8f0;cursor:pointer;font-weight:bold;font-size:13px;">✕</button>
      </div>
      <div style="padding:10px 12px;">
        <div id="fedex-pa-hud-status" style="padding:6px 8px;border-radius:8px;background:#1e293b;color:#38bdf8;font-weight:700;font-size:11px;margin-bottom:6px;">
          Pronto para preencher (${p.cia} • ${p.prefixoCia}-${p.finalAwbCia})
        </div>
        <div id="fedex-pa-hud-audit-details" style="display:none;padding:6px 8px;border-radius:8px;background:#3f1d2b;border:1px solid #ef4444;color:#fecaca;font-size:10.5px;line-height:1.4;margin-bottom:8px;max-height:110px;overflow-y:auto;"></div>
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
        <button id="fedex-pa-btn-reload-refill" style="display:none;width:100%;padding:8px 10px;border-radius:8px;border:1px solid #f87171;background:#dc2626;color:#fff;font-weight:800;font-size:11.5px;cursor:pointer;margin-top:6px;box-shadow:0 4px 12px rgba(220,38,38,0.35);">
          🔄 Refazer Preenchimento
        </button>
      </div>
    `;

    document.getElementById('fedex-pa-hud-close')?.addEventListener('click', () => hud.remove());
    document.getElementById('fedex-pa-btn-refill')?.addEventListener('click', () => {
      lastAutoFilledBlockKey = '';
      lastAutoClickedCadastrarKey = '';
      lastAutoSavedBlockKey = '';
      triggerFillEverywhere(currentPayload);
    });
    document.getElementById('fedex-pa-btn-reload-refill')?.addEventListener('click', () => {
      if (currentPayload) saveLocalPayload(currentPayload);
      updateHudStatus('🔄 Atualizando página para refazer preenchimento...', '#f59e0b');
      setTimeout(() => {
        try { window.top.location.reload(); } catch (e) { window.location.reload(); }
      }, 120);
    });
  }

  function renderHudAuditInTop(auditRes) {
    const el = document.getElementById('fedex-pa-hud-status');
    const det = document.getElementById('fedex-pa-hud-audit-details');
    const btnRefill = document.getElementById('fedex-pa-btn-refill');
    const btnReload = document.getElementById('fedex-pa-btn-reload-refill');
    if (!el || !auditRes) return;
    if (auditRes.validated) {
      el.textContent = auditRes.autoSaving
        ? `✅ VALIDADO (${auditRes.passed}/${auditRes.total}) — Salvando automaticamente...`
        : `✅ VALIDADO (${auditRes.passed}/${auditRes.total}) — Tudo conferido! Pode clicar em SALVAR.`;
      el.style.color = '#34d399';
      el.style.background = '#064e3b';
      el.style.border = '1px solid #10b981';
      if (det) {
        det.style.display = 'none';
        det.textContent = '';
      }
      if (btnReload) btnReload.style.display = 'none';
      if (btnRefill) btnRefill.style.display = 'block';
    } else {
      const nomes = (auditRes.failed || []).map(f => f.campo).join(', ');
      el.textContent = `❌ NÃO VALIDADO (${auditRes.passed}/${auditRes.total}) — SALVAR bloqueado! Revisar: ${nomes}`;
      el.style.color = '#fca5a5';
      el.style.background = '#450a0a';
      el.style.border = '1px solid #ef4444';
      if (det) {
        det.style.display = 'block';
        det.textContent = '';
        for (const f of (auditRes.failed || [])) {
          const line = document.createElement('div');
          line.textContent = `• ${f.campo}: esp. "${f.esperado}" | tela "${f.atual}"`;
          det.appendChild(line);
        }
      }
      if (btnReload) btnReload.style.display = 'block';
      if (btnRefill) btnRefill.style.display = 'none';
    }
  }

  function updateHudAudit(auditRes) {
    if (IS_TOP_WINDOW) {
      renderHudAuditInTop(auditRes);
    } else {
      try {
        window.top.postMessage({ type: 'FEDEX_PA_HUD_AUDIT', audit: auditRes }, '*');
      } catch (e) {}
    }
  }

  function updateHudStatus(msg, colorHex, showReloadBtn = false) {
    if (IS_TOP_WINDOW) {
      const el = document.getElementById('fedex-pa-hud-status');
      const det = document.getElementById('fedex-pa-hud-audit-details');
      const btnRefill = document.getElementById('fedex-pa-btn-refill');
      const btnReload = document.getElementById('fedex-pa-btn-reload-refill');
      if (el) {
        el.textContent = msg;
        el.style.color = colorHex || '#38bdf8';
        el.style.background = '#1e293b';
        el.style.border = 'none';
      }
      if (det) {
        det.style.display = 'none';
        det.textContent = '';
      }
      if (btnReload) btnReload.style.display = showReloadBtn ? 'block' : 'none';
      if (btnRefill) btnRefill.style.display = showReloadBtn ? 'none' : 'block';
    } else {
      try {
        window.top.postMessage({ type: 'FEDEX_PA_HUD_STATUS', msg, color: colorHex || '#38bdf8', showReloadBtn: Boolean(showReloadBtn) }, '*');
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
        if (p.batchMode && !activeBatchMeta) {
          isBatchSession = true;
          activeBatchMeta = {
            blockId: p.blockId,
            blockLabel: p.blockLabel || p.destino,
            batchId: p.batchId || '',
            batchSeq: p.batchSeq || 0,
            timestamp: p.timestamp || Date.now(),
            opId: p.opId || ''
          };
        }
        if (IS_TOP_WINDOW) {
          renderOrUpdateHud(p);
          broadcastToChildIframes({ type: 'FEDEX_PA_SYNC_PAYLOAD', payload: p });
        }
        const bKey = `${p.blockId}_${p.timestamp || ''}`;
        const formDoc = findPowerAppsFormDocument();
        if (formDoc) {
          installSalvarButtonHook(formDoc);
          if (saveButtonLocked) applySaveButtonLockStyles(formDoc);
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