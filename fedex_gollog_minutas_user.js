// ==UserScript==
// @name         Sistema Aéreo - Painel Inteligente GOLLOG
// @namespace    https://fedex.aereo.gestao.minutas
// @version      13.5
// @description  Copiloto GOLLOG semiautomático: marca Categoria/DVS/Remessa sozinho, seleciona Retirada GOLLOG e Embalagem Saco automaticamente e fecha a aba após validação Gemini.
// @author       Sistema Aéreo FedEx
// @match        https://servicos.gollog.com.br/*
// @match        https://*.netlify.app/*
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_deleteValue
// @grant        GM_addValueChangeListener
// @grant        window.close
// @run-at       document-idle
// @updateURL    https://raw.githubusercontent.com/fecanato/sistema-aereo-scripts/main/fedex_gollog_minutas_user.js
// @downloadURL  https://raw.githubusercontent.com/fecanato/sistema-aereo-scripts/main/fedex_gollog_minutas_user.js
// ==/UserScript==

(function () {
  'use strict';

  const STORAGE_KEY = 'gollog_active_minuta';
  const LS_BRIDGE_KEY = 'sa_gollog_active_minuta';
  const HOST = window.location.hostname || '';

  // =========================================================================
  // 1. PONTE NETLIFY (Gestão de Minutas -> Tampermonkey)
  // =========================================================================
  if (HOST.includes('netlify.app')) {
    console.log('[Sistema Aéreo] 🟢 Ponte GOLLOG v13.5 conectada!');

    let lastSyncedTs = 0;

    function syncPayloadToGM(payload) {
      if (!payload || !payload.destino) return;
      const ts = Number(payload.ts || Date.now());
      if (ts === lastSyncedTs) return;
      lastSyncedTs = ts;
      GM_setValue(STORAGE_KEY, payload);
      console.log('[Sistema Aéreo] 📦 Dados GOLLOG sincronizados:', payload.destino, `(${payload.destinoIata})`);
    }

    window.addEventListener('EnviarDadosGollog', function (e) {
      if (e && e.detail) syncPayloadToGM(e.detail);
    });

    window.addEventListener('GolAuditoriaIaResultado', function (e) {
      const d = e && e.detail;
      if (!d || !d.status) return;
      GM_setValue('sa_gollog_ia_sinal', {
        minutaId: String(d.minutaId || ''),
        status: String(d.status).toUpperCase(),
        destinoBruto: String(d.destinoBruto || '').trim().toUpperCase(),
        destinoIata: String(d.destinoIata || '').trim().toUpperCase(),
        awb: String(d.awb || '').trim(),
        motivo: String(d.motivo || '').trim(),
        ts: Date.now() + Math.random()
      });
    });

    function checkLocalStorageBridge() {
      try {
        const raw = localStorage.getItem(LS_BRIDGE_KEY);
        if (!raw) return;
        const parsed = JSON.parse(raw);
        if (parsed && parsed.ts && (Date.now() - parsed.ts < 4 * 60 * 60 * 1000)) {
          syncPayloadToGM(parsed);
        }
      } catch (err) {}
    }

    checkLocalStorageBridge();
    setInterval(checkLocalStorageBridge, 1500);
    return;
  }

  // =========================================================================
  // 2. PORTAL GOLLOG (servicos.gollog.com.br)
  // =========================================================================
  if (!HOST.includes('gollog.com.br')) return;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function norm(str) {
    return String(str || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .toUpperCase();
  }

  function onlyDigits(str) {
    return String(str || '').replace(/\D/g, '');
  }

  function formatBRL(valStr) {
    const clean = String(valStr || '0,00').replace(/[^\d,.-]/g, '').replace(/\./g, '').replace(',', '.');
    const n = parseFloat(clean);
    if (!Number.isFinite(n)) return String(valStr || '0,00');
    return n.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  const GOLLOG_MAX_PESO_KG = 30;

  function parsePesoKg(val) {
    const raw = String(val ?? '').trim().replace(/[^\d.,]/g, '');
    if (!raw) return 0;
    if (raw.includes(',')) {
      const n = parseFloat(raw.replace(/\./g, '').replace(',', '.'));
      return Number.isFinite(n) ? n : 0;
    }
    const n = parseFloat(raw);
    return Number.isFinite(n) ? n : 0;
  }

  function getPesoGollogInfo(payload) {
    const realStr = String((payload && payload.pesoFormatado) || '0,000').trim();
    const realNum = parsePesoKg(realStr);
    const capped = realNum > GOLLOG_MAX_PESO_KG;
    const effectiveStr = capped ? '30,000' : realStr;
    return { realStr, realNum, effectiveStr, capped };
  }

  function escHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function isVisible(el) {
    if (!el || el.nodeType !== 1) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  // =========================================================================
  // ESTADO DO COPILOTO
  // =========================================================================
  let currentPayload = GM_getValue(STORAGE_KEY, null);
  let lastAutoStep = 1;
  let activeTab = 1;
  let isMinimized = false;
  let isFilling = false;
  let lastPayloadSig = '';
  let lastUiFingerprint = '';
  let actionFeedbackMsg = '';
  let actionFeedbackColor = '#38bdf8';
  let aguardandoValidacaoPdfGemini = false;
  let destinoAguardandoGemini = null;
  let fechamentoAbaGolDisparado = false;

  // Controle das 3 automações guiadas da Tela 1 (por minuta/payload)
  let autoSigControl = '';
  let autoCatDvsRemessaTentativas = 0;
  let autoCatDvsRemessaUltimoTs = 0;
  let autoOrigemAbrirTentativas = 0;
  let autoOrigemAbrirUltimoTs = 0;
  let autoOrigemCepPreenchido = false;
  let autoEntregaTentativas = 0;
  let autoEntregaUltimoTs = 0;
  let autoDestinoAbrirTentativas = 0;
  let autoDestinoAbrirUltimoTs = 0;
  let autoDestinoCepPreenchido = false;
  let autoNfSeguroTentativas = 0;
  let autoNfSeguroUltimoTs = 0;
  let autoEmbalagemTentativas = 0;
  let autoEmbalagemUltimoTs = 0;
  let autoRemetenteTentativas = 0;
  let autoRemetenteUltimoTs = 0;
  let autoDestinatarioTentativas = 0;
  let autoDestinatarioUltimoTs = 0;
  let autoTela4RolouFinalizar = false;

  function resetarContadoresAutoTela1(sig) {
    autoSigControl = sig || '';
    autoCatDvsRemessaTentativas = 0;
    autoCatDvsRemessaUltimoTs = 0;
    autoOrigemAbrirTentativas = 0;
    autoOrigemAbrirUltimoTs = 0;
    autoOrigemCepPreenchido = false;
    autoEntregaTentativas = 0;
    autoEntregaUltimoTs = 0;
    autoDestinoAbrirTentativas = 0;
    autoDestinoAbrirUltimoTs = 0;
    autoDestinoCepPreenchido = false;
    autoNfSeguroTentativas = 0;
    autoNfSeguroUltimoTs = 0;
    autoEmbalagemTentativas = 0;
    autoEmbalagemUltimoTs = 0;
    autoRemetenteTentativas = 0;
    autoRemetenteUltimoTs = 0;
    autoDestinatarioTentativas = 0;
    autoDestinatarioUltimoTs = 0;
    autoTela4RolouFinalizar = false;
  }

  function clicarCaixaLoja(labelPattern) {
    const lblPat = norm(labelPattern);
    const containers = getPageElementsExcludingHud('div, section, button, label');
    let box = null;
    let bestLen = Infinity;
    for (const el of containers) {
      const t = norm(el.innerText || '');
      if (t.includes(lblPat) && t.length < bestLen && t.length < 180) {
        box = el;
        bestLen = t.length;
      }
    }
    if (!box) return false;
    try { box.scrollIntoView({ behavior: 'instant', block: 'center' }); } catch (_) {}

    // Mira na parte esquerda/visível da caixa (evitando o HUD roxo no canto direito)
    const hud = document.getElementById('fedex-gollog-hud');
    const r = box.getBoundingClientRect();
    if (r.width > 30 && r.height > 15) {
      const xVis = Math.min(window.innerWidth - 5, Math.max(5, r.left + Math.min(110, r.width * 0.35)));
      const yVis = Math.min(window.innerHeight - 5, Math.max(5, r.top + r.height * 0.6));
      const elPonto = document.elementFromPoint(xVis, yVis);
      if (elPonto && (!hud || !hud.contains(elPonto))) {
        dispatchFullClick(elPonto, xVis, yVis);
        return true;
      }
    }
    dispatchFullClick(box);
    return true;
  }

  async function acaoAbrirLojaEPreencherCep(tipo) {
    if (!currentPayload || isFilling) return;
    isFilling = true;
    try {
      const ehOrigem = tipo === 'ORIGEM';
      const labelCaixa = ehOrigem ? 'LOCAL DE ENVIO' : 'LOJA PARA RETIRADA';
      const cep = ehOrigem ? currentPayload.remetente?.cep : currentPayload.destinatario?.cep;
      const iata = ehOrigem ? currentPayload.origemIata : currentPayload.destinoIata;

      // 1. Se o campo de CEP ainda não está aberto, clica na caixa da loja para abrir o mapa
      let inpCep = findInputByLabel([`DIGITE O CEP DE ${tipo}`, 'DIGITE O CEP', '00000-000']);
      if (!inpCep) {
        setFeedback(`⚡ Abrindo ${ehOrigem ? 'Local de Envio' : 'Loja para Retirada'} (${iata})...`, '#38bdf8');
        clicarCaixaLoja(labelCaixa);
        inpCep = await waitFor(() => findInputByLabel([`DIGITE O CEP DE ${tipo}`, 'DIGITE O CEP', '00000-000']), 2400, 120);
      }

      // 2. Assim que o campo de CEP abrir, preenche o CEP automaticamente e para para o usuário escolher a loja
      if (inpCep && cep) {
        await sleep(120);
        setNativeInputValue(inpCep, cep);
        if (ehOrigem) autoOrigemCepPreenchido = true;
        else autoDestinoCepPreenchido = true;
        setFeedback(`✓ CEP ${cep} preenchido! Selecione a loja (${iata}) na lista.`, '#4ade80');
        setTimeout(rolarParaBotaoSelecionarLoja, 320);
      }
    } finally {
      isFilling = false;
    }
  }

  function clicarCheckboxCategoriaDiferente() {
    const candidatos = getPageElementsExcludingHud('label, span, div, p');
    let alvoTxt = null;
    let bestLen = Infinity;
    for (const el of candidatos) {
      const t = norm(el.innerText || el.textContent || '');
      if (t.includes('MINHA CATEGORIA E DIFERENTE DE TODAS ACIMA') && t.length < bestLen && t.length < 90) {
        alvoTxt = el;
        bestLen = t.length;
      }
    }
    if (!alvoTxt) return false;

    const forId = alvoTxt.getAttribute && alvoTxt.getAttribute('for');
    const cb =
      (forId ? document.getElementById(forId) : null) ||
      alvoTxt.querySelector('input[type="checkbox"]') ||
      alvoTxt.parentElement?.querySelector('input[type="checkbox"]') ||
      alvoTxt.closest('div, section, form')?.querySelector('input[type="checkbox"]');

    if (cb) {
      if (cb.checked) return true;
      try { cb.scrollIntoView({ behavior: 'instant', block: 'center' }); } catch (_) {}
      try { cb.click(); } catch (_) {}
      if (!cb.checked) {
        try { alvoTxt.click(); } catch (_) {}
      }
      if (!cb.checked) {
        dispatchFullClick(cb);
      }
      return true;
    }

    try { alvoTxt.scrollIntoView({ behavior: 'instant', block: 'center' }); } catch (_) {}
    try { alvoTxt.click(); } catch (_) {}
    return true;
  }

  function rolarParaProdutosGollog() {
    try {
      const cards = getPageElementsExcludingHud('button, div, a, label');
      let alvo = cards.find((el) => {
        const t = norm(el.innerText || '');
        const imgHint = norm(el.querySelector('img')?.getAttribute('alt') || el.querySelector('img')?.getAttribute('src') || '');
        return (t === 'URGENTE' || t === 'GOLLOG URGENTE' || imgHint.includes('URGENTE')) && t.length < 35;
      });
      if (!alvo) {
        const headers = getPageElementsExcludingHud('h1, h2, h3, h4, p, div, span, label');
        alvo = headers.find((el) => {
          const t = norm(el.innerText || '');
          return t === 'PRODUTOS *' || t === 'PRODUTOS';
        });
      }
      if (alvo) {
        alvo.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    } catch (_) {}
  }

  function rolarParaBotaoSelecionarLoja() {
    try {
      const btns = getPageElementsExcludingHud('button, a, [role="button"]');
      const btnSel = btns.find((el) => {
        const t = norm(el.innerText || el.textContent || '');
        return t === 'SELECIONAR';
      }) || btns.find((el) => norm(el.innerText || el.textContent || '') === 'CANCELAR');
      if (btnSel) {
        const rect = btnSel.getBoundingClientRect();
        const alvoTop = window.scrollY + rect.bottom - window.innerHeight + 65;
        if (alvoTop > 0) {
          window.scrollTo({ top: alvoTop, behavior: 'smooth' });
        } else {
          btnSel.scrollIntoView({ behavior: 'smooth', block: 'end' });
        }
      }
    } catch (_) {}
  }

  function rolarParaBotaoAcao(alvosTexto) {
    try {
      if (document.activeElement && typeof document.activeElement.blur === 'function') {
        document.activeElement.blur();
      }
      const btns = getPageElementsExcludingHud('button, a, [role="button"]');
      const btn = btns.find((el) => {
        const t = norm(el.innerText || el.textContent || '');
        return alvosTexto.includes(t);
      });
      if (btn) {
        const rect = btn.getBoundingClientRect();
        const alvoTop = window.scrollY + rect.bottom - window.innerHeight + 70;
        if (alvoTop > 0) {
          window.scrollTo({ top: alvoTop, behavior: 'smooth' });
        } else {
          btn.scrollIntoView({ behavior: 'smooth', block: 'end' });
        }
        return true;
      }
    } catch (_) {}
    return false;
  }

  function rolarParaBotaoProximo() {
    return rolarParaBotaoAcao(['PROXIMO', 'AVANCAR']);
  }

  function rolarParaBotaoFinalizar() {
    return rolarParaBotaoAcao(['FINALIZAR', 'FINALIZAR PEDIDO']);
  }

  let _scrollGuardCleanup = null;
  function garantirRolagemProximoSemVoltarFoco(etapaEsperada) {
    if (typeof _scrollGuardCleanup === 'function') {
      _scrollGuardCleanup();
      _scrollGuardCleanup = null;
    }
    try {
      if (document.activeElement && typeof document.activeElement.blur === 'function') {
        document.activeElement.blur();
      }
    } catch (_) {}

    const focarAreaProximo = (instant = false) => {
      if (lastAutoStep !== etapaEsperada || activeTab !== etapaEsperada) return;
      const btns = getPageElementsExcludingHud('button, a, [role="button"]');
      const btnProx = btns.find((el) => {
        const t = norm(el.innerText || el.textContent || '');
        return t === 'PROXIMO' || t === 'AVANCAR';
      });
      if (!btnProx) return;
      const rect = btnProx.getBoundingClientRect();
      const alvoTop = Math.max(0, window.scrollY + rect.bottom - window.innerHeight + 70);
      window.scrollTo({ top: alvoTop, behavior: instant ? 'instant' : 'smooth' });
    };

    focarAreaProximo(false);

    // Escudo temporário (1.8s) contra autofocus tardio do Angular no campo NÚMERO:
    // se o Angular focar um input sem clique do usuário, solta o foco e mantém a tela no botão PRÓXIMO sem sobe-e-desce
    let userInteracting = false;
    const onUserInteract = () => {
      userInteracting = true;
      cleanup();
    };
    const onFocusIn = (ev) => {
      if (userInteracting || lastAutoStep !== etapaEsperada || activeTab !== etapaEsperada) return;
      const tgt = ev.target;
      if (tgt && (tgt.tagName === 'INPUT' || tgt.tagName === 'TEXTAREA') && !tgt.closest('#fedex-gollog-hud')) {
        try { tgt.blur(); } catch (_) {}
        requestAnimationFrame(() => focarAreaProximo(true));
      }
    };
    const endTimer = setTimeout(() => cleanup(), 1800);
    const cleanup = () => {
      clearTimeout(endTimer);
      document.removeEventListener('pointerdown', onUserInteract, true);
      document.removeEventListener('keydown', onUserInteract, true);
      document.removeEventListener('focusin', onFocusIn, true);
      if (_scrollGuardCleanup === cleanup) _scrollGuardCleanup = null;
    };
    _scrollGuardCleanup = cleanup;
    document.addEventListener('pointerdown', onUserInteract, true);
    document.addEventListener('keydown', onUserInteract, true);
    document.addEventListener('focusin', onFocusIn, true);
  }

  async function executarFluxoAutoInicioTela1() {
    if (!currentPayload || isFilling) return;
    if (estaCarregandoGollog()) return;
    isFilling = true;
    try {
      const p = currentPayload;
      // Passo 1: garantir que "Minha categoria é diferente de todas acima" foi marcado e abriu o campo DVS
      let inpCat = findInputByLabel(['ESCREVA A CATEGORIA']);
      if (!inpCat) {
        setFeedback('⚡ Marcando "Minha categoria é diferente"...', '#38bdf8');
        clicarCheckboxCategoriaDiferente();
        inpCat = await waitFor(() => findInputByLabel(['ESCREVA A CATEGORIA']), 2500, 120);
      }

      // Trava obrigatória: se o campo DVS ainda não abriu (página ainda carregando), NÃO adiciona remessa antes!
      if (!inpCat) {
        return;
      }

      // Passo 2: preencher DVS
      if (norm(inpCat.value).length < 2) {
        setNativeInputValue(inpCat, p.categoria || 'DVS');
        await sleep(320);
      }

      if (norm(inpCat.value).length < 2) {
        return;
      }

      // Passo 3: preencher campos da remessa e clicar em Adicionar item à lista (se ainda não adicionada)
      const pesoInfo = getPesoGollogInfo(p);
      const txtAtual = getPageTextNormalized();
      const jaAdicionada = txtAtual.includes('EDITAR VOLUME(S)') || txtAtual.includes('ADICIONADO(S) A LISTA');
      if (!jaAdicionada) {
        const inpQtd = await waitFor(() => findInputByLabel(['QUANTIDADE']), 2000, 120);
        if (inpQtd) {
          setNativeInputValue(inpQtd, p.volumes);
          const inpPeso = findInputByLabel(['PESO TOTAL']);
          if (inpPeso) setNativeInputValue(inpPeso, pesoInfo.effectiveStr);
          const inpLarg = findInputByLabel(['LARGURA']);
          if (inpLarg) setNativeInputValue(inpLarg, p.largura || '32');
          const inpComp = findInputByLabel(['COMPRIMENTO']);
          if (inpComp) setNativeInputValue(inpComp, p.comprimento || '28');
          const inpAlt = findInputByLabel(['ALTURA']);
          if (inpAlt) setNativeInputValue(inpAlt, p.altura || '22');

          await sleep(320);
          const btnAdd = findClickableByText(['ADICIONAR ITEM A LISTA'], 'button');
          if (btnAdd && !btnAdd.disabled) {
            btnAdd.click();
            await sleep(500);
          }
        }
      }

      const pesoDescAuto = pesoInfo.capped
        ? `${pesoInfo.effectiveStr} kg (limite 30kg • real ${pesoInfo.realStr} kg)`
        : `${pesoInfo.effectiveStr} kg`;
      setFeedback(`✓ DVS + Remessa (${p.volumes} vol • ${pesoDescAuto}) prontos! Selecione o produto.`, '#4ade80');
      setTimeout(rolarParaProdutosGollog, 180);
    } finally {
      isFilling = false;
    }
  }

  function sinalGolCombinaComAba(novo) {
    if (!novo) return false;
    const alvo = destinoAguardandoGemini || (currentPayload ? {
      id: String(currentPayload.id || ''),
      destino: norm(currentPayload.destino || ''),
      destinoIata: norm(currentPayload.destinoIata || '')
    } : null);
    if (!alvo || (!alvo.id && !alvo.destino && !alvo.destinoIata)) return true;
    if (alvo.id && novo.minutaId && String(novo.minutaId) === alvo.id) return true;
    const sBruto = norm(novo.destinoBruto || '');
    const sIata = norm(novo.destinoIata || '');
    if (alvo.destino && sBruto && sBruto === alvo.destino) return true;
    if (alvo.destinoIata && sIata && sIata === alvo.destinoIata) return true;
    return false;
  }

  document.addEventListener('click', function (e) {
    try {
      const hud = document.getElementById('fedex-gollog-hud');
      if (hud && hud.contains(e.target)) return;
      let clicavel = e.target && e.target.closest
        ? e.target.closest('button, a, [role="button"], input[type="button"], input[type="submit"], [class*="btn"], [class*="button"]')
        : e.target;
      if (!clicavel) {
        let cur = e.target;
        for (let i = 0; i < 4 && cur; i++) {
          const tCur = norm((cur.innerText || cur.textContent || cur.value) || '');
          if (tCur && tCur.length <= 60 && (tCur.includes('IMPRIMIR') || tCur.includes('BAIXAR PDF') || tCur.includes('GERAR PDF'))) {
            clicavel = cur;
            break;
          }
          cur = cur.parentElement;
        }
      }
      const txt = norm((clicavel && (clicavel.innerText || clicavel.textContent || clicavel.value)) || '');
      if (!txt || txt.length > 80) return;
      if (txt.includes('IMPRIMIR FORMULARIO') || txt.includes('IMPRIMIR') || txt.includes('BAIXAR PDF') || txt.includes('GERAR PDF')) {
        aguardandoValidacaoPdfGemini = true;
        fechamentoAbaGolDisparado = false;
        destinoAguardandoGemini = currentPayload ? {
          id: String(currentPayload.id || ''),
          destino: norm(currentPayload.destino || ''),
          destinoIata: norm(currentPayload.destinoIata || '')
        } : null;
        actionFeedbackMsg = '⏳ PDF impresso! Aguardando validação do Gemini...';
        actionFeedbackColor = '#facc15';
        lastUiFingerprint = '';
        renderPanelContent(true);
      }
    } catch (_) {}
  }, true);

  GM_addValueChangeListener('sa_gollog_ia_sinal', function (_name, _oldVal, novo) {
    if (!novo || (Date.now() - (novo.ts || 0) > 60000)) return;
    if (!aguardandoValidacaoPdfGemini) return;
    if (!sinalGolCombinaComAba(novo)) return;

    const status = String(novo.status || '').toUpperCase();
    if (status === 'VALIDADO') {
      if (fechamentoAbaGolDisparado) return;
      aguardandoValidacaoPdfGemini = false;
      fechamentoAbaGolDisparado = true;
      actionFeedbackMsg = '✅ PDF validado pelo Gemini! Fechando aba...';
      actionFeedbackColor = '#4ade80';
      lastUiFingerprint = '';
      renderPanelContent(true);
      setTimeout(() => {
        try { window.close(); } catch (_) {}
      }, 600);
      return;
    }

    if (status === 'DIVERGENCIA') {
      fechamentoAbaGolDisparado = false;
      actionFeedbackMsg = '🚫 PDF recusado pelo Gemini! Aba mantida aberta.';
      actionFeedbackColor = '#f87171';
      lastUiFingerprint = '';
      renderPanelContent(true);
    }
  });

  function getPayloadSig(p) {
    if (!p) return '';
    return `${p.id || ''}_${p.destino || ''}_${p.ts || ''}`;
  }

  GM_addValueChangeListener(STORAGE_KEY, function (_name, _oldVal, newVal) {
    if (newVal && newVal.destino) {
      currentPayload = newVal;
      actionFeedbackMsg = `Minuta ${newVal.destino} sincronizada!`;
      actionFeedbackColor = '#4ade80';
      lastUiFingerprint = '';
      renderPanelContent(true);
    }
  });

  // =========================================================================
  // LEITURA DO DOM DA GOLLOG (EXCLUINDO O PAINEL)
  // =========================================================================
  function getPageTextNormalized() {
    const hud = document.getElementById('fedex-gollog-hud');
    const prevDisplay = hud ? hud.style.display : null;
    if (hud) hud.style.display = 'none';
    const txt = norm(document.body ? document.body.innerText : '');
    if (hud) hud.style.display = prevDisplay || '';
    return txt;
  }

  function getPageElementsExcludingHud(selector, root) {
    const base = root || document;
    const hud = document.getElementById('fedex-gollog-hud');
    return Array.from(base.querySelectorAll(selector)).filter((el) => {
      if (hud && hud.contains(el)) return false;
      return isVisible(el);
    });
  }

  function detectarTelaAtual(pageTxt) {
    const t = pageTxt || getPageTextNormalized();
    if (t.includes('PRONTO! SEU PEDIDO FOI FEITO') || t.includes('IMPRIMIR FORMULARIO')) return 5;
    if (t.includes('FORMA DE PAGAMENTO') && (t.includes('PAGAMENTO FATURADO') || t.includes('FINALIZAR'))) return 4;
    if (t.includes('DESTINATARIO(A)') || t.includes('CLIENTE CORRENTISTA') || t.includes('ENVIAR CONFIRMACAO DO PEDIDO')) return 3;
    if (t.includes('REMETENTE') && (t.includes('EXPEDIDOR(A)') || t.includes('LEVAR A ENCOMENDA PARA EMBARQUE')) && !t.includes('DESTINATARIO(A)')) return 2;
    return 1;
  }

  function detectarModalCep(pageTxt) {
    const t = pageTxt || getPageTextNormalized();
    if (t.includes('DIGITE O CEP DE ORIGEM')) return 'ORIGEM';
    if (t.includes('DIGITE O CEP DE DESTINO')) return 'DESTINO';
    return '';
  }

  // =========================================================================
  // UTILITÁRIOS DE INPUT / RADIO / DROPDOWN (ANGULAR)
  // =========================================================================
  function setNativeInputValue(input, value) {
    if (!input) return false;
    const strVal = String(value ?? '');
    try {
      try {
        input.focus({ preventScroll: true });
      } catch (_) {
        input.focus();
      }
      const proto = input.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const desc = Object.getOwnPropertyDescriptor(proto, 'value');
      if (desc && typeof desc.set === 'function') {
        desc.set.call(input, strVal);
      } else {
        input.value = strVal;
      }
      input.dispatchEvent(new Event('input', { bubbles: true, cancelable: true }));
      input.dispatchEvent(new Event('change', { bubbles: true, cancelable: true }));
      input.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true }));
      input.dispatchEvent(new Event('blur', { bubbles: true }));
      return true;
    } catch (e) {
      return false;
    }
  }

  function findInputByLabel(patterns, scopeEl) {
    const pats = (Array.isArray(patterns) ? patterns : [patterns]).map(norm);
    const inputs = getPageElementsExcludingHud('input:not([type="hidden"]):not([type="radio"]):not([type="checkbox"]):not([type="button"]):not([type="submit"]), textarea', scopeEl);

    for (const inp of inputs) {
      if (inp.disabled || inp.readOnly) continue;
      const attrs = norm(`${inp.getAttribute('placeholder') || ''} ${inp.getAttribute('aria-label') || ''} ${inp.name || ''} ${inp.id || ''}`);
      let labelForTxt = '';
      if (inp.id) {
        const lbl = document.querySelector(`label[for="${CSS.escape(inp.id)}"]`);
        if (lbl) labelForTxt = norm(lbl.innerText || lbl.textContent);
      }
      for (const pat of pats) {
        if ((labelForTxt && labelForTxt.includes(pat)) || (attrs && attrs.includes(pat))) return inp;
      }
    }

    for (const inp of inputs) {
      if (inp.disabled || inp.readOnly) continue;
      let parent = inp.parentElement;
      for (let depth = 0; depth < 5 && parent; depth++) {
        const innerInputs = getPageElementsExcludingHud('input:not([type="hidden"]):not([type="radio"]):not([type="checkbox"]):not([type="button"]):not([type="submit"])', parent)
          .filter((i) => !i.disabled && !i.readOnly);
        if (innerInputs.length === 1) {
          const txt = norm(parent.innerText || parent.textContent);
          for (const pat of pats) {
            if (txt.includes(pat)) return inp;
          }
        }
        parent = parent.parentElement;
      }
    }
    return null;
  }

  function findAllInputsByLabel(pattern, scopeEl) {
    const pat = norm(pattern);
    const found = [];
    const inputs = getPageElementsExcludingHud('input:not([type="hidden"]):not([type="radio"]):not([type="checkbox"])', scopeEl);
    for (const inp of inputs) {
      if (inp.disabled || inp.readOnly) continue;
      let parent = inp.parentElement;
      for (let depth = 0; depth < 5 && parent; depth++) {
        const innerInputs = getPageElementsExcludingHud('input:not([type="hidden"]):not([type="radio"]):not([type="checkbox"])', parent)
          .filter((i) => !i.disabled && !i.readOnly);
        if (innerInputs.length === 1) {
          const txt = norm(parent.innerText || parent.textContent);
          if (txt.includes(pat)) {
            found.push(inp);
            break;
          }
        }
        parent = parent.parentElement;
      }
    }
    return found;
  }

  function findClickableByText(patterns, tagSelector) {
    const pats = (Array.isArray(patterns) ? patterns : [patterns]).map(norm);
    const els = getPageElementsExcludingHud(tagSelector || 'button, a, label, [role="button"], [role="option"], li, div, span');
    let best = null;
    let bestLen = Infinity;
    for (const el of els) {
      const txt = norm(el.innerText || el.textContent);
      if (!txt || txt.length > 140) continue;
      for (const pat of pats) {
        if (txt === pat || txt.includes(pat)) {
          if (txt.length < bestLen) {
            best = el;
            bestLen = txt.length;
          }
        }
      }
    }
    return best;
  }

  async function waitFor(fn, timeoutMs = 2200, intervalMs = 150) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const res = fn();
      if (res) return res;
      await sleep(intervalMs);
    }
    return null;
  }

  function isRadioCheckedInSection(sectionPattern, optionPattern) {
    const secPat = norm(sectionPattern);
    const optPat = norm(optionPattern);
    const candidates = getPageElementsExcludingHud('div, section, fieldset, form');
    let bestContainer = null;
    let bestSize = Infinity;
    for (const c of candidates) {
      const txt = norm(c.innerText || '');
      if (!txt.includes(secPat) || !txt.includes(optPat)) continue;
      if (txt.length < bestSize && txt.length < 400) {
        bestContainer = c;
        bestSize = txt.length;
      }
    }
    if (!bestContainer) return false;
    const radios = bestContainer.querySelectorAll('input[type="radio"]');
    for (const r of radios) {
      if (!r.checked) continue;
      const lbl = r.closest('label') || (r.id ? document.querySelector(`label[for="${CSS.escape(r.id)}"]`) : null) || r.parentElement;
      if (lbl && norm(lbl.innerText || '').includes(optPat)) return true;
    }
    return false;
  }

  function clickRadioInSection(sectionPattern, optionPattern) {
    const secPat = norm(sectionPattern);
    const optPat = norm(optionPattern);
    const candidates = getPageElementsExcludingHud('div, section, fieldset, form');
    let bestContainer = null;
    let bestSize = Infinity;

    for (const c of candidates) {
      const txt = norm(c.innerText || '');
      if (!txt.includes(secPat) || !txt.includes(optPat)) continue;
      if (txt.length < bestSize && txt.length < 400) {
        bestContainer = c;
        bestSize = txt.length;
      }
    }
    if (!bestContainer) return false;

    const labels = getPageElementsExcludingHud('label, span, div', bestContainer);
    for (const el of labels) {
      const txt = norm(el.innerText || el.textContent);
      if (txt === optPat) {
        const radio = el.querySelector('input[type="radio"]') ||
          (el.getAttribute('for') ? document.getElementById(el.getAttribute('for')) : null) ||
          el.parentElement?.querySelector('input[type="radio"]');
        if (radio && radio.checked) return true;
        if (radio) {
          radio.click();
          radio.dispatchEvent(new Event('change', { bubbles: true }));
        }
        el.click();
        return true;
      }
    }
    return false;
  }

  function dispatchFullClick(el, x, y) {
    if (!el) return;
    try { el.scrollIntoView({ behavior: 'instant', block: 'center' }); } catch (_) {}
    const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : { left: 0, top: 0, width: 0, height: 0 };
    const cx = typeof x === 'number' ? x : Math.round(rect.left + rect.width / 2);
    const cy = typeof y === 'number' ? y : Math.round(rect.top + rect.height / 2);
    const common = { bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy, button: 0, buttons: 1 };
    try { el.dispatchEvent(new PointerEvent('pointerdown', { ...common, pointerId: 1, pointerType: 'mouse', isPrimary: true })); } catch (_) {}
    try { el.dispatchEvent(new MouseEvent('mousedown', common)); } catch (_) {}
    try { el.focus(); } catch (_) {}
    try { el.dispatchEvent(new PointerEvent('pointerup', { ...common, buttons: 0, pointerId: 1, pointerType: 'mouse', isPrimary: true })); } catch (_) {}
    try { el.dispatchEvent(new MouseEvent('mouseup', { ...common, buttons: 0 })); } catch (_) {}
    try { el.dispatchEvent(new MouseEvent('click', { ...common, buttons: 0 })); } catch (_) {
      try { el.click(); } catch (__) {}
    }
  }

  function estaCarregandoGollog(pageTxt) {
    const t = pageTxt || getPageTextNormalized();
    if (t.includes('VIABILIZANDO PONTOS GOLLOG') || t.includes('AGUARDE...')) {
      return true;
    }
    const overlays = getPageElementsExcludingHud('[class*="loading"], [class*="spinner"], [class*="overlay"], [class*="backdrop"]');
    for (const ov of overlays) {
      const r = ov.getBoundingClientRect();
      if (r.width >= window.innerWidth * 0.6 && r.height >= window.innerHeight * 0.5) {
        const ot = norm(ov.innerText || '');
        if (ot.includes('AGUARDE') || ot.includes('VIABILIZANDO') || ot.includes('CARREGANDO') || ov.querySelector('svg, [class*="spinner"]')) {
          return true;
        }
      }
    }
    return false;
  }

  async function selectDropdownOption(containerLabelPattern, optionText) {
    const lblPat = norm(containerLabelPattern);
    const optPat = norm(optionText);
    const optPrefix = optPat.length > 14 ? optPat.slice(0, 14) : optPat;

    // 1. Tenta <select> nativo primeiro
    const selects = getPageElementsExcludingHud('select');
    for (const sel of selects) {
      let p = sel.parentElement;
      for (let d = 0; d < 5 && p; d++) {
        if (norm(p.innerText || '').includes(lblPat)) {
          const opt = Array.from(sel.options).find((o) => norm(o.text).includes(optPat));
          if (opt) {
            sel.value = opt.value;
            sel.dispatchEvent(new Event('input', { bubbles: true }));
            sel.dispatchEvent(new Event('change', { bubbles: true }));
            return true;
          }
        }
        p = p.parentElement;
      }
    }

    // 2. Localiza o container real do dropdown customizado da GOLLOG
    const containers = getPageElementsExcludingHud('div, button, section, [role="combobox"], [role="listbox"]');
    let boxComValor = null;
    let bestValLen = Infinity;
    let boxMinimo = null;
    let bestMinLen = Infinity;

    for (const el of containers) {
      const txt = norm(el.innerText || '');
      if (!txt.includes(lblPat) || txt.length >= 220) continue;
      if (txt.length < bestMinLen) {
        boxMinimo = el;
        bestMinLen = txt.length;
      }
      if ((txt.includes('SELECIONE') || txt.includes('ENTREGA EM DOMICILIO') || txt.includes(optPrefix)) && txt.length < bestValLen) {
        boxComValor = el;
        bestValLen = txt.length;
      }
    }

    const triggerBox = boxComValor || boxMinimo;
    if (!triggerBox) return false;

    const jaSelecionouNoBox = () => {
      const tx = norm(triggerBox.innerText || '');
      return (
        tx.includes(optPrefix) &&
        !tx.includes('SELECIONE') &&
        !tx.includes('ENTREGA EM DOMICILIO')
      );
    };

    if (jaSelecionouNoBox()) return true;

    try { triggerBox.scrollIntoView({ behavior: 'instant', block: 'center' }); } catch (_) {}
    await sleep(50);

    // Busca a opção aberta (incluindo opções renderizadas DENTRO do próprio componente triggerBox!)
    const buscarOpcaoAberta = () => {
      const items = getPageElementsExcludingHud('li, [role="option"], a, button, p, span, div');
      let bestMatch = null;
      let bestScore = Infinity;

      for (const it of items) {
        if (it === triggerBox || it.contains(triggerBox)) continue;
        const t = norm(it.innerText || '');
        if (!t || t.length >= 65) continue;
        if (t.includes(lblPat) || t.includes('SELECIONE')) continue;
        const exact = t === optPat;
        const partial = !exact && optPat.length >= 4 && t.includes(optPat);
        if (!exact && !partial) continue;

        // Prioriza tags de item de menu (LI / role="option" / A / BUTTON) e match exato mais curto
        const tag = (it.tagName || '').toUpperCase();
        const isMenuTag = tag === 'LI' || it.getAttribute('role') === 'option' || tag === 'A' || tag === 'BUTTON';
        const score = (exact ? 0 : 100) + (isMenuTag ? 0 : 20) + t.length;
        if (score < bestScore) {
          bestMatch = it;
          bestScore = score;
        }
      }
      return bestMatch;
    };

    const tentarSelecionarSeAberto = async (timeoutMs) => {
      const optEl = await waitFor(buscarOpcaoAberta, timeoutMs || 220, 40);
      if (!optEl) return false;
      try { optEl.scrollIntoView({ behavior: 'instant', block: 'nearest' }); } catch (_) {}
      try { optEl.click(); } catch (_) {}
      await sleep(70);
      if (jaSelecionouNoBox()) return true;
      dispatchFullClick(optEl);
      await sleep(90);
      return jaSelecionouNoBox();
    };

    // Se a lista já estiver aberta, clica direto na opção certa
    if (buscarOpcaoAberta()) {
      if (await tentarSelecionarSeAberto(160)) return true;
    }

    const hud = document.getElementById('fedex-gollog-hud');
    const rect = triggerBox.getBoundingClientRect();
    const pontosEAlvos = [];
    const addTarget = (el, x, y, modo) => {
      if (!el || (hud && hud.contains(el))) return;
      pontosEAlvos.push({ el, x, y, modo });
    };

    // 1º: Atravessa temporariamente o HUD (pointerEvents='none') para acertar a seta laranja (direita) e o centro da caixa
    if (rect.width > 30 && rect.height > 15) {
      const prevHudPe = hud ? hud.style.pointerEvents : '';
      if (hud) hud.style.pointerEvents = 'none';
      try {
        const yMeio = Math.min(window.innerHeight - 5, Math.max(5, rect.top + rect.height * 0.62));
        const xSeta = Math.min(window.innerWidth - 5, Math.max(5, rect.right - 22));
        const xEsq = Math.min(window.innerWidth - 5, Math.max(5, rect.left + Math.min(90, rect.width * 0.3)));
        addTarget(document.elementFromPoint(xSeta, yMeio), xSeta, yMeio, 'full');
        addTarget(document.elementFromPoint(xEsq, yMeio), xEsq, yMeio, 'full');
      } finally {
        if (hud) hud.style.pointerEvents = prevHudPe;
      }
    }

    // 2º: Elementos internos clicáveis
    const filhoSelecione = Array.from(triggerBox.querySelectorAll('span, div, p, button, input')).find((c) => {
      const ct = norm(c.innerText || c.value || '');
      return ct === 'SELECIONE' || ct === 'SELECIONE UMA OPCAO' || ct === 'ENTREGA EM DOMICILIO';
    });
    const filhoBtn = triggerBox.querySelector('button, [role="combobox"], [role="button"], input, svg, i, [class*="arrow"], [class*="chevron"], [class*="select"]');
    addTarget(filhoSelecione, undefined, undefined, 'native');
    addTarget(filhoBtn, undefined, undefined, 'native');
    addTarget(triggerBox, undefined, undefined, 'native');
    if (triggerBox.parentElement) addTarget(triggerBox.parentElement, undefined, undefined, 'native');

    for (const item of pontosEAlvos) {
      if (jaSelecionouNoBox()) return true;
      if (item.modo === 'full') {
        dispatchFullClick(item.el, item.x, item.y);
      } else {
        try { item.el.click(); } catch (_) {}
      }
      await sleep(80);
      if (await tentarSelecionarSeAberto(240)) return true;
    }

    return jaSelecionouNoBox();
  }

  function getBoxTextWithInputs(el) {
    if (!el) return '';
    let combined = el.innerText || '';
    const inps = el.querySelectorAll('input, select');
    for (const inp of inps) {
      if (inp.tagName === 'SELECT') {
        const opt = inp.options[inp.selectedIndex];
        if (opt) combined += ' ' + (opt.text || '');
      } else if (inp.value) {
        combined += ' ' + inp.value;
      }
    }
    return norm(combined);
  }

  function getDropdownBoxText(labelPattern) {
    const lblPat = norm(labelPattern);
    const containers = getPageElementsExcludingHud('div, button, section');
    let bestWithValue = null;
    let bestWithValueLen = Infinity;
    let fallback = '';
    for (const el of containers) {
      const t = getBoxTextWithInputs(el);
      if (!t.includes(lblPat) || t.length >= 220) continue;
      // Ignora nós que contêm apenas o texto do título/label sem o valor selecionado
      const resto = t.replace(lblPat, '').replace(/[*✓✔]/g, '').trim();
      if (resto.length >= 2 && t.length < bestWithValueLen) {
        bestWithValue = t;
        bestWithValueLen = t.length;
      } else if (!fallback) {
        fallback = t;
      }
    }
    return bestWithValue || fallback;
  }

  function detectarProdutoSelecionado() {
    // Se o título "PRODUTOS *" ainda tem asterisco obrigatório, nenhum produto foi selecionado
    const headers = getPageElementsExcludingHud('h1, h2, h3, h4, p, div, span, label');
    for (const el of headers) {
      const t = norm(el.innerText || '');
      if (t === 'PRODUTOS *' || t === 'PRODUTOS*') return false;
    }

    // Verifica se algum card de produto está com fundo escuro (selecionado) ou classe active/selected
    const cards = getPageElementsExcludingHud('button, div, a, label');
    for (const el of cards) {
      const t = norm(el.innerText || '');
      const img = el.querySelector('img');
      const imgHint = norm(`${img?.getAttribute('alt') || ''} ${img?.getAttribute('src') || ''}`);
      const isProdCard = (t.length < 30 && (t.includes('URGENTE') || t.includes('RAPIDO') || t.includes('ECONOMICO'))) ||
        imgHint.includes('URGENTE') || imgHint.includes('RAPIDO') || imgHint.includes('ECONOMICO');
      if (!isProdCard) continue;

      const cls = norm(el.className || '');
      if (cls.includes('ACTIVE') || cls.includes('SELECTED') || el.getAttribute('aria-pressed') === 'true') {
        return true;
      }
      const bg = window.getComputedStyle(el).backgroundColor || '';
      const m = bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
      if (m && bg !== 'rgba(0, 0, 0, 0)') {
        const lum = (Number(m[1]) + Number(m[2]) + Number(m[3])) / 3;
        if (lum < 95) return true;
      }
    }

    // Fallback: título "PRODUTOS" visível SEM asterisco "*"
    return headers.some((el) => norm(el.innerText || '') === 'PRODUTOS');
  }

  function isLojaFieldFilled(labelPattern) {
    const lblPat = norm(labelPattern);
    const containers = getPageElementsExcludingHud('div, section, button, label');
    let box = null;
    let bestLen = Infinity;
    for (const el of containers) {
      const t = norm(el.innerText || '');
      if (t.includes(lblPat) && t.length < bestLen && t.length < 180) {
        box = el;
        bestLen = t.length;
      }
    }
    if (!box) return false;
    const rawTxt = norm(box.innerText || '');
    if (rawTxt.includes(`${lblPat} *`) || rawTxt.includes(`${lblPat}*`) || rawTxt.includes('SELECIONE A MELHOR LOJA')) {
      return false;
    }
    const inp = box.querySelector('input');
    if (inp) {
      const v = norm(inp.value || '');
      return v.length >= 3 && !v.includes('SELECIONE');
    }
    const fullTxt = getBoxTextWithInputs(box);
    return /\([A-Z]{3}\)/.test(fullTxt);
  }

  // =========================================================================
  // MOTOR DE DETECÇÃO GUIADA (SUB-PASSOS EM TEMPO REAL)
  // =========================================================================
  function analisarEstadoTela1(pageTxt) {
    const t = pageTxt || getPageTextNormalized();
    const modalCep = detectarModalCep(t);

    const inpCat = findInputByLabel(['ESCREVA A CATEGORIA']);
    const catAberta = Boolean(inpCat);
    const catPreenchida = Boolean(inpCat && norm(inpCat.value).length >= 2);

    const remessaAdicionada = t.includes('EDITAR VOLUME(S)') || t.includes('ADICIONADO(S) A LISTA');
    const produtoSelecionado = remessaAdicionada && detectarProdutoSelecionado();

    const origemPreenchida = produtoSelecionado && isLojaFieldFilled('LOCAL DE ENVIO');
    const entregaBoxTxt = origemPreenchida ? getDropdownBoxText('TIPO DE ENTREGA') : '';
    const entregaSelecionada = origemPreenchida &&
      !entregaBoxTxt.includes('TIPO DE ENTREGA *') &&
      !entregaBoxTxt.includes('SELECIONE UMA OPCAO') &&
      (entregaBoxTxt.includes('RETIRADA EM PONTO') || t.includes('RETIRADA EM PONTO GOL'));

    const destinoPreenchido = entregaSelecionada && isLojaFieldFilled('LOJA PARA RETIRADA');

    const nfSelecionada = destinoPreenchido && isRadioCheckedInSection('MERCADORIA POSSUI NOTA FISCAL', 'NAO');

    const embBoxTxt = destinoPreenchido ? getDropdownBoxText('TIPO DE EMBALAGEM') : '';
    const embSectionTxt = destinoPreenchido ? getDropdownBoxText('DESCRICAO DA EMBALAGEM') : '';
    const embalagemSelecionada = destinoPreenchido &&
      !embBoxTxt.includes('TIPO DE EMBALAGEM *') &&
      !embBoxTxt.includes('SELECIONE') &&
      (embBoxTxt.includes('SACO') || embSectionTxt.includes('SACO'));

    const inpApol = destinoPreenchido ? findInputByLabel(['NUMERO DE APOLICE', 'APOLICE']) : null;
    const inpSeg = destinoPreenchido ? findInputByLabel(['SEGURADORA']) : null;
    const inpVal = destinoPreenchido ? findInputByLabel(['VALOR DECLARADO']) : null;
    const seguroPreenchido = Boolean(
      destinoPreenchido &&
      inpApol && norm(inpApol.value).length >= 4 &&
      inpSeg && norm(inpSeg.value).length >= 3 &&
      inpVal && onlyDigits(inpVal.value).replace(/^0+/, '').length >= 2
    );

    // Determina o próximo passo exato
    let subStep = 'MARCAR_CATEGORIA';
    if (modalCep === 'ORIGEM') {
      subStep = 'MAPA_CEP_ORIGEM';
    } else if (modalCep === 'DESTINO') {
      subStep = 'MAPA_CEP_DESTINO';
    } else if (!catAberta && t.includes('MINHA CATEGORIA E DIFERENTE DE TODAS ACIMA')) {
      subStep = 'MARCAR_CATEGORIA';
    } else if (catAberta && !catPreenchida) {
      subStep = 'PREENCHER_DVS';
    } else if (!remessaAdicionada) {
      subStep = 'PREENCHER_REMESSA';
    } else if (!produtoSelecionado) {
      subStep = 'SELECIONAR_PRODUTO';
    } else if (!origemPreenchida) {
      subStep = 'CLICAR_LOCAL_ENVIO';
    } else if (!entregaSelecionada) {
      subStep = 'SELECIONAR_ENTREGA';
    } else if (!destinoPreenchido) {
      subStep = 'CLICAR_LOJA_RETIRADA';
    } else if (!nfSelecionada || !seguroPreenchido) {
      subStep = 'PREENCHER_NF_SEGURO';
    } else if (!embalagemSelecionada) {
      subStep = 'SELECIONAR_EMBALAGEM';
    } else {
      subStep = 'PRONTO_PROXIMO';
    }

    return {
      subStep,
      modalCep,
      catAberta,
      catPreenchida,
      remessaAdicionada,
      produtoSelecionado,
      origemPreenchida,
      entregaSelecionada,
      destinoPreenchido,
      nfSelecionada,
      seguroPreenchido,
      embalagemSelecionada
    };
  }

  function analisarEstadoPessoa(ehDestinatario) {
    const inpNum = findInputByLabel(['NUMERO']);
    const inpCnpj = findInputByLabel(['CPF OU CNPJ', 'CNPJ']);
    const inpIe = findInputByLabel(['INSCRICAO ESTADUAL']);
    const inpRazao = findInputByLabel(['RAZAO SOCIAL', 'NOME COMPLETO OU RAZAO SOCIAL']);
    const inpTel = findInputByLabel(['TELEFONE']);
    const emails = findAllInputsByLabel('E-MAIL');

    const baseOk = Boolean(
      inpNum && norm(inpNum.value).length >= 1 &&
      inpCnpj && onlyDigits(inpCnpj.value).length >= 11 &&
      (!inpIe || norm(inpIe.value).length >= 3) &&
      inpRazao && norm(inpRazao.value).length >= 3 &&
      inpTel && onlyDigits(inpTel.value).length >= 8 &&
      emails.length >= 1 && norm(emails[0].value).includes('@')
    );

    if (!ehDestinatario) return { pronto: baseOk };

    const correntistaOk = isRadioCheckedInSection('CLIENTE CORRENTISTA', 'SIM');
    const emailsConfOk = emails.length >= 3
      ? (norm(emails[1].value).includes('@') && norm(emails[2].value).includes('@'))
      : true;

    return { pronto: baseOk && correntistaOk && emailsConfOk };
  }

  // =========================================================================
  // AÇÕES DE AUTOPREENCHIMENTO DE CADA SUB-PASSO
  // =========================================================================
  function setFeedback(msg, colorHex) {
    actionFeedbackMsg = msg;
    actionFeedbackColor = colorHex || '#38bdf8';
    lastUiFingerprint = '';
    renderPanelContent(true);
  }

  async function acaoPreencherDvs() {
    if (!currentPayload || isFilling) return;
    isFilling = true;
    try {
      const inpCat = findInputByLabel(['ESCREVA A CATEGORIA']);
      if (inpCat && setNativeInputValue(inpCat, currentPayload.categoria || 'DVS')) {
        setFeedback('✓ Categoria DVS preenchida!', '#4ade80');
      } else {
        setFeedback('⚠️ Clique primeiro em "Minha categoria é diferente de todas acima".', '#fbbf24');
      }
    } finally {
      isFilling = false;
    }
  }

  async function acaoPreencherRemessa() {
    if (!currentPayload || isFilling) return;
    isFilling = true;
    try {
      const p = currentPayload;
      const pesoInfo = getPesoGollogInfo(p);
      let ok = 0;

      const inpQtd = findInputByLabel(['QUANTIDADE']);
      if (inpQtd && setNativeInputValue(inpQtd, p.volumes)) ok++;

      const inpPeso = findInputByLabel(['PESO TOTAL']);
      if (inpPeso && setNativeInputValue(inpPeso, pesoInfo.effectiveStr)) ok++;

      const inpLarg = findInputByLabel(['LARGURA']);
      if (inpLarg && setNativeInputValue(inpLarg, p.largura || '32')) ok++;

      const inpComp = findInputByLabel(['COMPRIMENTO']);
      if (inpComp && setNativeInputValue(inpComp, p.comprimento || '28')) ok++;

      const inpAlt = findInputByLabel(['ALTURA']);
      if (inpAlt && setNativeInputValue(inpAlt, p.altura || '22')) ok++;

      await sleep(250);
      const btnAdd = findClickableByText(['ADICIONAR ITEM A LISTA'], 'button');
      if (btnAdd && !btnAdd.disabled) {
        btnAdd.click();
        await sleep(450);
      }

      const pesoDescMan = pesoInfo.capped
        ? `${pesoInfo.effectiveStr} kg (limite 30kg • real ${pesoInfo.realStr} kg)`
        : `${pesoInfo.effectiveStr} kg`;
      setFeedback(
        ok > 0
          ? `✓ Remessa preenchida (${p.volumes} vol • ${pesoDescMan})!`
          : '⚠️ Campos da remessa não encontrados.',
        ok > 0 ? '#4ade80' : '#fbbf24'
      );
    } finally {
      isFilling = false;
    }
  }

  async function acaoSelecionarProduto() {
    if (!currentPayload || isFilling) return;
    isFilling = true;
    try {
      const prodAlvo = norm(currentPayload.produtoGol || 'URGENTE');
      const cards = getPageElementsExcludingHud('button, div, a, label');
      let best = null;
      let bLen = Infinity;
      for (const el of cards) {
        const t = norm(el.innerText || '');
        const imgAlt = norm(el.querySelector('img')?.getAttribute('alt') || el.querySelector('img')?.getAttribute('src') || '');
        if ((t === prodAlvo || (t.includes(prodAlvo) && t.length < 35) || imgAlt.includes(prodAlvo)) && t.length < bLen) {
          best = el;
          bLen = t.length;
        }
      }
      if (best) {
        best.click();
        await sleep(300);
        setFeedback(`✓ Produto GOLLOG ${currentPayload.produtoGol} selecionado!`, '#4ade80');
      } else {
        setFeedback(`Clique manualmente no cartão GOLLOG ${currentPayload.produtoGol}.`, '#fbbf24');
      }
    } finally {
      isFilling = false;
    }
  }

  async function acaoPreencherCep(tipo) {
    if (!currentPayload || isFilling) return;
    isFilling = true;
    try {
      const cep = tipo === 'ORIGEM' ? currentPayload.remetente.cep : currentPayload.destinatario.cep;
      const iata = tipo === 'ORIGEM' ? currentPayload.origemIata : currentPayload.destinoIata;
      const inp = findInputByLabel([`DIGITE O CEP DE ${tipo}`, 'DIGITE O CEP', '00000-000']);
      if (inp && cep) {
        setNativeInputValue(inp, cep);
        setFeedback(`✓ CEP ${cep} preenchido! Clique na loja (${iata}) e em SELECIONAR.`, '#4ade80');
      } else {
        setFeedback(`⚠️ Campo de CEP não localizado. Digite ${cep}.`, '#fbbf24');
      }
    } finally {
      isFilling = false;
    }
  }

  async function acaoSelecionarEntrega() {
    if (isFilling) return;
    isFilling = true;
    try {
      const ok = await selectDropdownOption('TIPO DE ENTREGA', 'RETIRADA EM PONTO GOLLOG');
      setFeedback(
        ok ? '✓ Retirada em ponto GOLLOG selecionada!' : 'Selecione "Retirada em ponto GOLLOG" no menu.',
        ok ? '#4ade80' : '#fbbf24'
      );
    } finally {
      isFilling = false;
    }
  }

  async function acaoPreencherNfESeguro() {
    if (!currentPayload || isFilling) return;
    isFilling = true;
    try {
      const p = currentPayload;
      let ok = 0;

      if (clickRadioInSection('MERCADORIA POSSUI NOTA FISCAL', 'NAO')) ok++;

      if (clickRadioInSection('SEGURO', 'SEGURO PROPRIO')) {
        ok++;
        const inpVal = await waitFor(() => findInputByLabel(['VALOR DECLARADO']), 1600);
        if (inpVal && setNativeInputValue(inpVal, formatBRL(p.seguro.valorDeclarado))) ok++;
        const inpApol = findInputByLabel(['NUMERO DE APOLICE', 'APOLICE']);
        if (inpApol && setNativeInputValue(inpApol, p.seguro.apolice)) ok++;
        const inpSeg = findInputByLabel(['SEGURADORA']);
        if (inpSeg && setNativeInputValue(inpSeg, p.seguro.seguradora)) ok++;
      }

      if (document.activeElement && typeof document.activeElement.blur === 'function') {
        try { document.activeElement.blur(); } catch (_) {}
      }
      await sleep(50);

      // Seleciona Embalagem = Saco instantaneamente no mesmo clique
      let sacoOk = await selectDropdownOption('TIPO DE EMBALAGEM', 'SACO');
      if (!sacoOk) {
        await sleep(100);
        sacoOk = await selectDropdownOption('TIPO DE EMBALAGEM', 'SACO');
      }
      if (sacoOk) ok++;

      setFeedback(
        sacoOk
          ? '✓ NF (Não), Seguro Próprio e Saco preenchidos!'
          : (ok > 0 ? '✓ NF (Não) e Seguro preenchidos! Selecionando Saco...' : '⚠️ Marque Nota Fiscal = Não e Seguro Próprio.'),
        ok > 0 ? '#4ade80' : '#fbbf24'
      );
      if (sacoOk) setTimeout(rolarParaBotaoProximo, 160);
    } finally {
      isFilling = false;
    }
  }

  async function acaoSelecionarEmbalagem() {
    if (isFilling) return;
    isFilling = true;
    try {
      const ok = await selectDropdownOption('TIPO DE EMBALAGEM', 'SACO');
      setFeedback(
        ok ? '✓ Embalagem Saco selecionada!' : 'Selecione "Saco" na lista Tipo de Embalagem.',
        ok ? '#4ade80' : '#fbbf24'
      );
      if (ok) setTimeout(rolarParaBotaoProximo, 160);
    } finally {
      isFilling = false;
    }
  }

  async function acaoPreencherPessoa(ehDestinatario) {
    if (!currentPayload || isFilling) return;
    isFilling = true;
    const dados = ehDestinatario ? currentPayload.destinatario : currentPayload.remetente;
    const titulo = ehDestinatario ? 'Destinatário' : 'Remetente';
    let ok = 0;

    // Preenche apenas se o campo ainda estiver vazio ou divergente (evita repassar campos já OK e puxar o scroll pro topo)
    const fillIfNeeded = (input, targetVal, digitsOnlyMode = false) => {
      if (!input || !targetVal) return false;
      const atual = digitsOnlyMode ? onlyDigits(input.value) : norm(input.value);
      const esp = digitsOnlyMode ? onlyDigits(targetVal) : norm(targetVal);
      if (atual && esp && atual === esp) return false;
      return setNativeInputValue(input, targetVal);
    };

    try {
      setFeedback(`⏳ Preenchendo ${titulo}...`, '#38bdf8');

      const inpNum = findInputByLabel(['NUMERO']);
      if (fillIfNeeded(inpNum, dados.numero)) ok++;

      const inpCnpj = findInputByLabel(['CPF OU CNPJ', 'CNPJ']);
      if (inpCnpj && dados.cnpj) {
        const preencheuCnpj = fillIfNeeded(inpCnpj, dados.cnpj, true);
        if (preencheuCnpj) ok++;
        let inpIe = findInputByLabel(['INSCRICAO ESTADUAL']);
        if (!inpIe && dados.ie) {
          inpIe = await waitFor(() => findInputByLabel(['INSCRICAO ESTADUAL']), 1800, 80);
        }
        if (fillIfNeeded(inpIe, dados.ie)) ok++;
      }

      const inpRazao = findInputByLabel(['RAZAO SOCIAL', 'NOME COMPLETO OU RAZAO SOCIAL']);
      if (fillIfNeeded(inpRazao, dados.razaoSocial)) ok++;

      const emailInputs = findAllInputsByLabel('E-MAIL');
      const inpEmailPrincipal = emailInputs.find((i) => !norm(i.parentElement?.innerText || '').includes('CONFIRMAR')) || findInputByLabel(['E-MAIL']);
      if (fillIfNeeded(inpEmailPrincipal, dados.email)) ok++;

      const inpTel = findInputByLabel(['TELEFONE']);
      if (fillIfNeeded(inpTel, dados.telefone, true)) ok++;

      if (ehDestinatario) {
        if (!isRadioCheckedInSection('CLIENTE CORRENTISTA', 'SIM')) {
          if (clickRadioInSection('CLIENTE CORRENTISTA', 'SIM')) ok++;
        }
        const emailConf = dados.email || currentPayload.remetente.email || 'vcp-clh@corp.ds.fedex.com';
        // Aguarda de forma inteligente os 2 campos de confirmação de e-mail aparecerem no DOM (sem sleep fixo lento)
        const confirmPair = await waitFor(() => {
          const allEmails = findAllInputsByLabel('E-MAIL').filter((inp) => inp !== inpEmailPrincipal);
          if (allEmails.length >= 2) return [allEmails[0], allEmails[1]];
          const c1 = findInputByLabel(['DIGITE O E-MAIL DE CONTATO']);
          const c2 = findInputByLabel(['CONFIRMAR E-MAIL', 'DIGITE O E-MAIL DE NOVO']);
          if (c1 && c2) return [c1, c2];
          return null;
        }, 1600, 80);

        if (confirmPair) {
          if (fillIfNeeded(confirmPair[0], emailConf)) ok++;
          if (fillIfNeeded(confirmPair[1], emailConf)) ok++;
        }
      }

      // Solta o foco do último input imediatamente para evitar que o navegador/Angular puxe o scroll de volta para cima
      try {
        if (document.activeElement && typeof document.activeElement.blur === 'function') {
          document.activeElement.blur();
        }
      } catch (_) {}

      const estadoFinal = analisarEstadoPessoa(ehDestinatario);
      setFeedback(
        (ok > 0 || estadoFinal.pronto) ? `✓ ${titulo} preenchido!` : `⚠️ Nenhum campo editável detectado.`,
        (ok > 0 || estadoFinal.pronto) ? '#4ade80' : '#fbbf24'
      );
      if (ok > 0 || estadoFinal.pronto) {
        setTimeout(() => garantirRolagemProximoSemVoltarFoco(ehDestinatario ? 3 : 2), 120);
      }
    } finally {
      isFilling = false;
    }
  }

  // =========================================================================
  // AUDITORIA TELA 4 E EXTRAÇÃO TELA 5
  // =========================================================================
  function auditarTela4() {
    if (!currentPayload) return { okCount: 0, total: 0, checks: [] };
    const p = currentPayload;
    const txt = getPageTextNormalized();
    const pesoInfo = getPesoGollogInfo(p);
    const pesoNorm = norm(pesoInfo.effectiveStr);
    const valBrl = formatBRL(p.seguro.valorDeclarado);
    const valDigits = onlyDigits(valBrl);
    const txtNoSpaces = txt.replace(/\s+/g, '');

    const checks = [
      { label: 'Origem', expected: `(${p.origemIata})`, pass: txt.includes(`(${norm(p.origemIata)})`) || txt.includes(norm(p.origemIata)) },
      { label: 'Destino', expected: `(${p.destinoIata})`, pass: txt.includes(`(${norm(p.destinoIata)})`) },
      { label: 'Volumes', expected: p.volumes, pass: new RegExp(`VOLUMES\\s*${onlyDigits(p.volumes)}\\b`).test(txt) },
      { label: 'Peso Total', expected: pesoInfo.capped ? `${pesoInfo.effectiveStr} kg (real ${pesoInfo.realStr})` : `${pesoInfo.effectiveStr} kg`, pass: txt.includes(pesoNorm) },
      { label: 'Produto', expected: `GOLLOG ${p.produtoGol}`, pass: txt.includes(norm(p.produtoGol)) },
      { label: 'Conteúdo', expected: p.categoria || 'DVS', pass: txt.includes(norm(p.categoria || 'DVS')) },
      { label: 'Seguro', expected: 'Seguro próprio', pass: txt.includes('SEGURO PROPRIO') },
      { label: 'Valor Declarado', expected: `R$ ${valBrl}`, pass: txtNoSpaces.includes(norm(valBrl).replace(/\s+/g, '')) || (valDigits.length >= 3 && onlyDigits(txt).includes(valDigits)) },
      { label: 'Pagamento', expected: 'Faturado / Correntista', pass: txt.includes('PAGAMENTO FATURADO') && txt.includes('CORRENTISTA') }
    ];

    return { okCount: checks.filter((c) => c.pass).length, total: checks.length, checks };
  }

  function extrairDadosTela5() {
    const txt = getPageTextNormalized();
    const mRef = txt.match(/REFERENCIA DO FORMULARIO\s*([0-9]{5,15})/);
    const mVal = txt.match(/VALOR TOTAL\s*R\$\s*([\d.,]+)/) || txt.match(/FRETE\s*R\$\s*([\d.,]+)/);
    return {
      referencia: mRef ? mRef[1] : '',
      valorTotal: mVal ? `R$ ${mVal[1]}` : ''
    };
  }

  // =========================================================================
  // RENDERIZAÇÃO DO COPILOTO (TEMA ESCURO + ROXO, ZERO BOTÕES DE COPIAR)
  // =========================================================================
  function renderGuideCard(stepTag, title, subtitle, btnId, btnLabel, variant) {
    const isSuccess = variant === 'success';
    const isInstruction = variant === 'instruction';
    const bg = isSuccess
      ? 'rgba(16,185,129,0.16)'
      : isInstruction
        ? 'rgba(56,189,248,0.12)'
        : 'rgba(124,58,237,0.22)';
    const border = isSuccess ? '#34d399' : isInstruction ? '#38bdf8' : '#a78bfa';
    const titleColor = isSuccess ? '#4ade80' : isInstruction ? '#7dd3fc' : '#e9d5ff';

    return `
      <div style="padding:10px;border-radius:10px;background:${bg};border:1.5px solid ${border};margin-bottom:8px;">
        <div style="font-size:9.5px;font-weight:800;letter-spacing:0.05em;text-transform:uppercase;color:${titleColor};opacity:0.9;margin-bottom:3px;">
          ${escHtml(stepTag)}
        </div>
        <div style="font-size:12.5px;font-weight:800;color:#ffffff;line-height:1.35;margin-bottom:${subtitle || btnLabel ? '6px' : '0'};">
          ${escHtml(title)}
        </div>
        ${subtitle ? `<div style="font-size:11px;color:#cbd5e1;line-height:1.4;margin-bottom:${btnLabel ? '8px' : '0'};">${subtitle}</div>` : ''}
        ${btnLabel ? `<button type="button" id="${escHtml(btnId)}" style="width:100%;padding:8px 10px;border-radius:8px;border:none;background:#7c3aed;color:#ffffff;font-weight:800;font-size:11.5px;cursor:pointer;box-shadow:0 4px 12px rgba(124,58,237,0.4);">${escHtml(btnLabel)}</button>` : ''}
      </div>
    `;
  }

  function renderMiniChecklist(items) {
    const html = items.map((it) => `
      <div style="display:flex;align-items:center;gap:6px;font-size:10.5px;color:${it.done ? '#4ade80' : it.current ? '#e9d5ff' : '#64748b'};font-weight:${it.current ? '800' : '600'};">
        <span style="width:14px;text-align:center;">${it.done ? '✓' : it.current ? '➤' : '○'}</span>
        <span>${escHtml(it.label)}</span>
      </div>
    `).join('');
    return `<div style="display:grid;grid-template-columns:1fr 1fr;gap:4px 8px;padding:7px 8px;border-radius:8px;background:#1e293b;">${html}</div>`;
  }

  function buildBodyHtml(pageTxt) {
    if (!currentPayload) {
      return `
        <div style="padding:10px;border-radius:8px;background:#1e293b;color:#cbd5e1;font-size:11px;line-height:1.45;">
          <b style="color:#fbbf24;">Aguardando minuta GOL...</b><br>
          Abra uma minuta <b>GOL</b> no <b>Gestão de Minutas</b> para ativar o copiloto passo a passo.
        </div>
      `;
    }

    const p = currentPayload;
    const pesoInfoHud = getPesoGollogInfo(p);

    // Resumo compacto da minuta (igual ao Pré-Alerta)
    const resumoTopo = `
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:3px 8px;font-size:10.5px;background:#1e293b;padding:7px 9px;border-radius:8px;margin-bottom:8px;">
        <div><span style="color:#94a3b8;">Rota:</span> <b>${escHtml(p.origemIata)} → ${escHtml(p.destinoIata)}</b></div>
        <div><span style="color:#94a3b8;">Prod.:</span> <b style="color:#c084fc;">${escHtml(p.produtoGol)}</b></div>
        <div><span style="color:#94a3b8;">Vol/Peso:</span> <b>${escHtml(p.volumes)} / ${escHtml(pesoInfoHud.effectiveStr)}kg</b>${pesoInfoHud.capped ? ` <span style="color:#fbbf24;font-size:9.5px;" title="Limite de 30 kg do portal GOLLOG — a IA corrigirá para o peso real no PDF">(real ${escHtml(pesoInfoHud.realStr)}kg)</span>` : ''}</div>
        <div><span style="color:#94a3b8;">Valor:</span> <b>R$ ${escHtml(formatBRL(p.seguro.valorDeclarado))}</b></div>
      </div>
    `;

    // TELA 1 — COPILOTO GUIADO PASSO A PASSO
    if (activeTab === 1) {
      const st = analisarEstadoTela1(pageTxt);
      let cardHtml = '';

      switch (st.subStep) {
        case 'MARCAR_CATEGORIA':
          cardHtml = renderGuideCard(
            'Passo 1 de 8 • Categoria',
            'Marque "Minha categoria é diferente de todas acima"',
            'Assim que você clicar na caixa, o botão para preencher <b>DVS</b> aparecerá aqui.',
            '', '', 'instruction'
          );
          break;
        case 'PREENCHER_DVS':
          cardHtml = renderGuideCard(
            'Passo 1 de 8 • Categoria',
            'Caixa aberta! Preencha a categoria',
            'Vai inserir <b>DVS</b> automaticamente no campo.',
            'fedex-gol-act-dvs', '⚡ Preencher DVS', 'action'
          );
          break;
        case 'PREENCHER_REMESSA':
          cardHtml = renderGuideCard(
            'Passo 2 de 8 • Dados da Remessa',
            `Preencher ${p.volumes} vol • ${pesoInfoHud.effectiveStr} kg${pesoInfoHud.capped ? ` (real ${pesoInfoHud.realStr} kg)` : ''}`,
            `${pesoInfoHud.capped ? '<span style="color:#fbbf24;">Limite de 30 kg do portal aplicado (a IA corrigirá no PDF).</span><br>' : ''}Dimensões padrão <b>${p.largura || 32} × ${p.comprimento || 28} × ${p.altura || 22} cm</b> + clicar em <b>Adicionar Item à Lista</b>.`,
            'fedex-gol-act-remessa', '⚡ Preencher Remessa e Adicionar', 'action'
          );
          break;
        case 'SELECIONAR_PRODUTO':
          cardHtml = renderGuideCard(
            'Passo 3 de 8 • Produto GOLLOG',
            `Selecionar produto: GOLLOG ${p.produtoGol}`,
            p.produtoOriginal && norm(p.produtoOriginal) !== norm(p.produtoGol)
              ? `Regra da minuta: <b>${escHtml(p.produtoOriginal)}</b> → clique em <b>GOLLOG ${escHtml(p.produtoGol)}</b>.`
              : `Clique no cartão <b>GOLLOG ${escHtml(p.produtoGol)}</b> ou use o botão abaixo.`,
            'fedex-gol-act-produto', `⚡ Selecionar GOLLOG ${p.produtoGol}`, 'action'
          );
          break;
        case 'CLICAR_LOCAL_ENVIO':
          cardHtml = renderGuideCard(
            'Passo 4 de 8 • Origem',
            `Clique em "Local de Envio" (${p.origemIata})`,
            `Ao abrir o mapa, o botão <b>Preencher CEP (${escHtml(p.remetente.cep)})</b> aparecerá automaticamente aqui.`,
            '', '', 'instruction'
          );
          break;
        case 'MAPA_CEP_ORIGEM':
          cardHtml = renderGuideCard(
            `Passo 4 de 8 • Mapa de Origem (${p.origemIata})`,
            `Preencher CEP de Origem`,
            `Depois clique na loja <b>Guarulhos - ${escHtml(p.origemIata)}</b> e em <b>SELECIONAR</b>.`,
            'fedex-gol-act-cep-ori', `⚡ Preencher CEP (${p.remetente.cep})`, 'action'
          );
          break;
        case 'SELECIONAR_ENTREGA':
          cardHtml = renderGuideCard(
            'Passo 5 de 8 • Tipo de Entrega',
            'Selecione "Retirada em ponto GOLLOG"',
            'Padrão obrigatório para todos os destinos.',
            'fedex-gol-act-entrega', '⚡ Selecionar Retirada GOLLOG', 'action'
          );
          break;
        case 'CLICAR_LOJA_RETIRADA':
          cardHtml = renderGuideCard(
            'Passo 6 de 8 • Destino',
            `Clique em "Loja para Retirada" (${p.destinoIata})`,
            `Ao abrir o mapa, o botão <b>Preencher CEP (${escHtml(p.destinatario.cep || 'Destino')})</b> aparecerá aqui.`,
            '', '', 'instruction'
          );
          break;
        case 'MAPA_CEP_DESTINO':
          cardHtml = renderGuideCard(
            `Passo 6 de 8 • Mapa de Destino (${p.destinoIata})`,
            `Preencher CEP de Destino`,
            `Depois clique na loja <b>(${escHtml(p.destinoIata)})</b> e em <b>SELECIONAR</b>.`,
            'fedex-gol-act-cep-dst', `⚡ Preencher CEP (${p.destinatario.cep})`, 'action'
          );
          break;
        case 'PREENCHER_NF_SEGURO':
          cardHtml = renderGuideCard(
            'Passo 7 de 8 • Nota Fiscal, Embalagem e Seguro',
            'Preencher NF (Não) + Seguro Próprio',
            `Valor <b>R$ ${escHtml(formatBRL(p.seguro.valorDeclarado))}</b> • Apólice <b>${escHtml(p.seguro.apolice)}</b> • <b>${escHtml(p.seguro.seguradora)}</b>.`,
            'fedex-gol-act-nf-seguro', '⚡ Preencher NF + Seguro + Saco', 'action'
          );
          break;
        case 'SELECIONAR_EMBALAGEM':
          cardHtml = renderGuideCard(
            'Passo 8 de 8 • Embalagem',
            'Selecione Tipo de Embalagem → Saco',
            'Padrão obrigatório para todos os destinos.',
            'fedex-gol-act-embalagem', '⚡ Selecionar Saco', 'action'
          );
          break;
        case 'PRONTO_PROXIMO':
          cardHtml = renderGuideCard(
            'Etapa 1 Concluída',
            'Tudo preenchido! Clique em PRÓXIMO',
            'O painel mudará automaticamente para o <b>Remetente</b>.',
            '', '', 'success'
          );
          break;
      }

      const checklist = renderMiniChecklist([
        { label: 'DVS', done: st.catPreenchida || st.remessaAdicionada, current: st.subStep === 'MARCAR_CATEGORIA' || st.subStep === 'PREENCHER_DVS' },
        { label: 'Remessa', done: st.remessaAdicionada, current: st.subStep === 'PREENCHER_REMESSA' },
        { label: `Prod. ${p.produtoGol}`, done: st.produtoSelecionado, current: st.subStep === 'SELECIONAR_PRODUTO' },
        { label: `Origem ${p.origemIata}`, done: st.origemPreenchida, current: st.subStep === 'CLICAR_LOCAL_ENVIO' || st.subStep === 'MAPA_CEP_ORIGEM' },
        { label: 'Retirada GOL', done: st.entregaSelecionada, current: st.subStep === 'SELECIONAR_ENTREGA' },
        { label: `Destino ${p.destinoIata}`, done: st.destinoPreenchido, current: st.subStep === 'CLICAR_LOJA_RETIRADA' || st.subStep === 'MAPA_CEP_DESTINO' },
        { label: 'NF + Seguro', done: st.nfSelecionada && st.seguroPreenchido, current: st.subStep === 'PREENCHER_NF_SEGURO' },
        { label: 'Emb. Saco', done: st.embalagemSelecionada, current: st.subStep === 'SELECIONAR_EMBALAGEM' }
      ]);

      return `${resumoTopo}${cardHtml}${checklist}`;
    }

    // TELA 2 — REMETENTE
    if (activeTab === 2) {
      const r = p.remetente || {};
      const st2 = analisarEstadoPessoa(false);
      const card = st2.pronto
        ? renderGuideCard('Etapa 2 Concluída', 'Remetente preenchido! Clique em PRÓXIMO', 'Complemento em branco e Expedidor = Sim.', '', '', 'success')
        : renderGuideCard(
            'Etapa 2 • Remetente',
            'Preencher dados do Remetente',
            `Nº <b>${escHtml(r.numero)}</b> • CNPJ <b>${escHtml(r.cnpj)}</b><br>IE <b>${escHtml(r.ie)}</b> • Tel <b>${escHtml(r.telefone)}</b>`,
            'fedex-gol-act-remetente', '⚡ Preencher Remetente', 'action'
          );
      return `${resumoTopo}${card}`;
    }

    // TELA 3 — DESTINATÁRIO
    if (activeTab === 3) {
      const d = p.destinatario || {};
      const st3 = analisarEstadoPessoa(true);
      const card = st3.pronto
        ? renderGuideCard('Etapa 3 Concluída', 'Destinatário preenchido! Clique em PRÓXIMO', 'Correntista = Sim e e-mail de confirmação preenchido 2×.', '', '', 'success')
        : renderGuideCard(
            'Etapa 3 • Destinatário',
            `Preencher Destinatário (${p.destinoIata})`,
            `Nº <b>${escHtml(d.numero)}</b> • CNPJ <b>${escHtml(d.cnpj)}</b><br>IE <b>${escHtml(d.ie)}</b> • Correntista <b>Sim</b> + E-mail 2×`,
            'fedex-gol-act-destinatario', '⚡ Preencher Destinatário', 'action'
          );
      return `${resumoTopo}${card}`;
    }

    // TELA 4 — CONFERÊNCIA AUTOMÁTICA
    if (activeTab === 4) {
      const audit = auditarTela4();
      const tudoOk = audit.total > 0 && audit.okCount === audit.total;
      const rowsHtml = audit.checks.map((c) => `
        <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;padding:4px 7px;border-radius:6px;background:${c.pass ? 'rgba(16,185,129,0.12)' : 'rgba(239,68,68,0.16)'};border:1px solid ${c.pass ? 'rgba(52,211,153,0.35)' : 'rgba(248,113,113,0.45)'};font-size:10.5px;">
          <span style="color:#cbd5e1;font-weight:600;">${escHtml(c.label)}</span>
          <span style="font-weight:800;color:${c.pass ? '#4ade80' : '#f87171'};font-family:ui-monospace,monospace;">${c.pass ? '✓' : '✗'} ${escHtml(c.expected)}</span>
        </div>
      `).join('');

      const banner = tudoOk
        ? renderGuideCard('Etapa 4 • Conferência OK', `Tudo batendo (${audit.okCount}/${audit.total})! Clique em FINALIZAR`, '', '', '', 'success')
        : renderGuideCard('Etapa 4 • Atenção', `${audit.okCount}/${audit.total} itens conferidos`, 'Revise os itens em vermelho antes de finalizar.', 'fedex-gol-act-revalidate', '🔄 Revalidar Tela', 'action');

      return `${banner}<div style="display:flex;flex-direction:column;gap:4px;">${rowsHtml}</div>`;
    }

    // TELA 5 — CONCLUÍDO
    const t5 = extrairDadosTela5();
    const cardTela5 = aguardandoValidacaoPdfGemini
      ? renderGuideCard(
          'Etapa 5 • Aguardando Gemini',
          'Anexe o PDF no Gestão de Minutas',
          'Assim que o <b>Gemini validar o PDF</b>, esta aba será fechada automaticamente.',
          '', '', 'action'
        )
      : renderGuideCard(
          'Etapa 5 • Concluído',
          'Clique em "IMPRIMIR FORMULÁRIO"',
          'Ao clicar em Imprimir, o script aguarda a validação do <b>Gemini</b> para fechar a aba automaticamente.',
          '', '', 'success'
        );
    return `
      ${cardTela5}
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;padding:8px;border-radius:8px;background:#1e293b;font-size:11px;">
        <div><span style="color:#94a3b8;display:block;font-size:9.5px;font-weight:700;">Nº REFERÊNCIA</span><b style="font-family:ui-monospace,monospace;color:#f8fafc;">${escHtml(t5.referencia || '—')}</b></div>
        <div><span style="color:#94a3b8;display:block;font-size:9.5px;font-weight:700;">VALOR TOTAL</span><b style="font-family:ui-monospace,monospace;color:#4ade80;">${escHtml(t5.valorTotal || '—')}</b></div>
      </div>
    `;
  }

  function ensureHudContainer() {
    let hud = document.getElementById('fedex-gollog-hud');
    if (hud) return hud;

    hud = document.createElement('div');
    hud.id = 'fedex-gollog-hud';
    hud.style.cssText = 'position:fixed;top:12px;right:12px;z-index:999999;width:326px;max-height:calc(100vh - 24px);background:#0f172a;color:#f8fafc;border:2px solid #8b5cf6;border-radius:14px;box-shadow:0 15px 35px rgba(0,0,0,0.48);font-family:Inter,system-ui,sans-serif;font-size:12px;overflow:hidden;display:flex;flex-direction:column;';
    document.body.appendChild(hud);

    let dragging = false;
    let offsetX = 0;
    let offsetY = 0;

    hud.addEventListener('mousedown', (e) => {
      const header = e.target.closest('#fedex-gol-header');
      if (!header || e.target.closest('button')) return;
      dragging = true;
      const rect = hud.getBoundingClientRect();
      offsetX = e.clientX - rect.left;
      offsetY = e.clientY - rect.top;
      hud.style.right = 'auto';
      hud.style.left = rect.left + 'px';
      hud.style.top = rect.top + 'px';
      e.preventDefault();
    });

    window.addEventListener('mousemove', (e) => {
      if (!dragging) return;
      hud.style.left = Math.max(4, Math.min(window.innerWidth - 60, e.clientX - offsetX)) + 'px';
      hud.style.top = Math.max(4, Math.min(window.innerHeight - 40, e.clientY - offsetY)) + 'px';
    });

    window.addEventListener('mouseup', () => { dragging = false; });

    return hud;
  }

  function showReopenPill() {
    if (document.getElementById('fedex-gollog-reopen')) return;
    const pill = document.createElement('button');
    pill.id = 'fedex-gollog-reopen';
    pill.type = 'button';
    pill.textContent = '⚡ Copiloto GOLLOG';
    pill.style.cssText = 'position:fixed;top:12px;right:12px;z-index:999999;padding:7px 12px;border-radius:10px;border:2px solid #8b5cf6;background:linear-gradient(90deg,#4d148c,#6d28d9);color:#fff;font-family:Inter,system-ui,sans-serif;font-size:11px;font-weight:800;cursor:pointer;box-shadow:0 8px 20px rgba(0,0,0,0.4);';
    pill.onclick = () => {
      pill.remove();
      lastUiFingerprint = '';
      renderPanelContent(true);
    };
    document.body.appendChild(pill);
  }

  function renderPanelContent(force, pageTxt) {
    if (document.getElementById('fedex-gollog-reopen') && !force) return;
    const hud = ensureHudContainer();
    const p = currentPayload;
    const titleDestino = p ? `${p.destino} (${p.origemIata}→${p.destinoIata})` : 'AGUARDANDO';

    const tabs = [
      { id: 1, label: '1.Carga' },
      { id: 2, label: '2.Remet.' },
      { id: 3, label: '3.Dest.' },
      { id: 4, label: '4.Conf.' },
      { id: 5, label: '5.PDF' }
    ];

    const tabsHtml = tabs.map((t) => {
      const isAct = activeTab === t.id;
      return `<button type="button" class="fedex-gol-tab" data-tab="${t.id}" style="flex:1;padding:4px 2px;border-radius:6px;border:none;font-size:10px;font-weight:800;cursor:pointer;background:${isAct ? '#7c3aed' : '#1e293b'};color:${isAct ? '#ffffff' : '#94a3b8'};">${t.label}</button>`;
    }).join('');

    const feedbackHtml = actionFeedbackMsg
      ? `<div style="padding:5px 8px;border-radius:7px;background:#1e293b;color:${actionFeedbackColor};font-weight:700;font-size:10.5px;margin-bottom:7px;">${escHtml(actionFeedbackMsg)}</div>`
      : '';

    hud.innerHTML = `
      <div id="fedex-gol-header" style="background:linear-gradient(90deg,#4d148c,#6d28d9);padding:8px 10px;display:flex;align-items:center;justify-content:space-between;gap:6px;cursor:move;user-select:none;flex-shrink:0;">
        <span style="font-weight:800;font-size:11px;letter-spacing:0.04em;text-transform:uppercase;color:#fff;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">⚡ GOLLOG v13.5 • ${escHtml(titleDestino)}</span>
        <div style="display:flex;align-items:center;gap:4px;flex-shrink:0;">
          <button type="button" id="fedex-gol-min" title="Minimizar" style="background:rgba(255,255,255,0.16);border:none;color:#fff;cursor:pointer;font-weight:800;font-size:11px;width:22px;height:20px;border-radius:6px;">${isMinimized ? '+' : '—'}</button>
          <button type="button" id="fedex-gol-close" title="Fechar" style="background:rgba(255,255,255,0.16);border:none;color:#fff;cursor:pointer;font-weight:800;font-size:11px;width:22px;height:20px;border-radius:6px;">✕</button>
        </div>
      </div>
      <div id="fedex-gol-body" style="padding:9px 10px;display:${isMinimized ? 'none' : 'flex'};flex-direction:column;overflow-y:auto;max-height:calc(100vh - 80px);">
        <div style="display:flex;gap:4px;margin-bottom:7px;">${tabsHtml}</div>
        ${feedbackHtml}
        ${buildBodyHtml(pageTxt)}
      </div>
    `;

    hud.querySelector('#fedex-gol-min')?.addEventListener('click', () => {
      isMinimized = !isMinimized;
      lastUiFingerprint = '';
      renderPanelContent(true);
    });

    hud.querySelector('#fedex-gol-close')?.addEventListener('click', () => {
      hud.remove();
      showReopenPill();
    });

    hud.querySelectorAll('.fedex-gol-tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        activeTab = Number(btn.getAttribute('data-tab'));
        lastUiFingerprint = '';
        renderPanelContent(true);
      });
    });

    hud.querySelector('#fedex-gol-act-dvs')?.addEventListener('click', acaoPreencherDvs);
    hud.querySelector('#fedex-gol-act-remessa')?.addEventListener('click', acaoPreencherRemessa);
    hud.querySelector('#fedex-gol-act-produto')?.addEventListener('click', acaoSelecionarProduto);
    hud.querySelector('#fedex-gol-act-cep-ori')?.addEventListener('click', () => acaoPreencherCep('ORIGEM'));
    hud.querySelector('#fedex-gol-act-cep-dst')?.addEventListener('click', () => acaoPreencherCep('DESTINO'));
    hud.querySelector('#fedex-gol-act-entrega')?.addEventListener('click', acaoSelecionarEntrega);
    hud.querySelector('#fedex-gol-act-nf-seguro')?.addEventListener('click', acaoPreencherNfESeguro);
    hud.querySelector('#fedex-gol-act-embalagem')?.addEventListener('click', acaoSelecionarEmbalagem);
    hud.querySelector('#fedex-gol-act-remetente')?.addEventListener('click', () => acaoPreencherPessoa(false));
    hud.querySelector('#fedex-gol-act-destinatario')?.addEventListener('click', () => acaoPreencherPessoa(true));
    hud.querySelector('#fedex-gol-act-revalidate')?.addEventListener('click', () => {
      setFeedback('🔄 Resumo revalidado!', '#38bdf8');
    });
  }

  // =========================================================================
  // AUTO-ACEITE DA TELA INICIAL DE TERMOS / LGPD (/app/main/shipping-form)
  // =========================================================================
  let ultimoCliqueTermosTs = 0;

  function tentarAceitarTermosAutomatico(pageTxt) {
    const t = pageTxt || '';
    const naTelaTermos = t.includes('LI E CONCORDO COM OS TERMOS') ||
      (window.location.pathname || '').replace(/\/+$/, '').endsWith('/shipping-form');
    if (!naTelaTermos) return false;

    const agora = Date.now();
    if (agora - ultimoCliqueTermosTs < 2500) return true;

    const btnTermos = findClickableByText(
      [
        'LI E CONCORDO COM OS TERMOS E CONDICOES E COM A POLITICA DE PRIVACIDADE',
        'LI E CONCORDO COM OS TERMOS'
      ],
      'button, a, [role="button"]'
    );
    if (btnTermos && !btnTermos.disabled) {
      ultimoCliqueTermosTs = agora;
      actionFeedbackMsg = '⚡ Aceitando termos da GOLLOG...';
      actionFeedbackColor = '#38bdf8';
      btnTermos.click();
      return true;
    }
    return false;
  }

  // =========================================================================
  // LOOP DE MONITORAMENTO EM TEMPO REAL (500ms)
  // =========================================================================
  function tickMonitor() {
    const fresh = GM_getValue(STORAGE_KEY, null);
    const sig = getPayloadSig(fresh);
    if (sig && sig !== lastPayloadSig) {
      currentPayload = fresh;
      lastPayloadSig = sig;
      actionFeedbackMsg = '';
      lastUiFingerprint = '';
    }

    const pageTxt = getPageTextNormalized();
    if (tentarAceitarTermosAutomatico(pageTxt)) {
      if (!document.getElementById('fedex-gollog-hud') && !document.getElementById('fedex-gollog-reopen')) {
        renderPanelContent(false, pageTxt);
      }
      return;
    }
    const detectedStep = detectarTelaAtual(pageTxt);
    if (detectedStep !== lastAutoStep) {
      lastAutoStep = detectedStep;
      activeTab = detectedStep;
      if (detectedStep !== 4) autoTela4RolouFinalizar = false;
      actionFeedbackMsg = '';
      lastUiFingerprint = '';
    }

    let stateSig = `${sig}|tab=${activeTab}|min=${isMinimized}|fb=${actionFeedbackMsg}|wait=${aguardandoValidacaoPdfGemini}`;
    if (currentPayload) {
      if (sig && sig !== autoSigControl) {
        resetarContadoresAutoTela1(sig);
      }
      if (activeTab === 1) {
        const st1 = analisarEstadoTela1(pageTxt);
        stateSig += `|s1=${st1.subStep}:${st1.catPreenchida}:${st1.remessaAdicionada}:${st1.produtoSelecionado}:${st1.origemPreenchida}:${st1.entregaSelecionada}:${st1.destinoPreenchido}:${st1.nfSelecionada}:${st1.seguroPreenchido}:${st1.embalagemSelecionada}`;

        const agoraAuto = Date.now();
        const carregandoAgora = estaCarregandoGollog(pageTxt);
        if (carregandoAgora && !actionFeedbackMsg) {
          actionFeedbackMsg = '⏳ Aguardando GOLLOG carregar...';
          actionFeedbackColor = '#facc15';
        }
        if (!isFilling && !carregandoAgora && detectedStep === 1) {
          // AUTOMAÇÃO 1: Marcar "Minha categoria é diferente", preencher DVS e adicionar remessa (para no Produto)
          if (
            (st1.subStep === 'MARCAR_CATEGORIA' || st1.subStep === 'PREENCHER_DVS' || st1.subStep === 'PREENCHER_REMESSA') &&
            autoCatDvsRemessaTentativas < 5 &&
            agoraAuto - autoCatDvsRemessaUltimoTs > 2200
          ) {
            autoCatDvsRemessaTentativas++;
            autoCatDvsRemessaUltimoTs = agoraAuto;
            executarFluxoAutoInicioTela1();
          }
          // AUTOMAÇÃO 2: Assim que o Produto for escolhido, clicar em "Local de Envio" e preencher CEP de Origem (para na lista de lojas)
          else if (
            st1.subStep === 'CLICAR_LOCAL_ENVIO' &&
            autoOrigemAbrirTentativas < 4 &&
            agoraAuto - autoOrigemAbrirUltimoTs > 1800
          ) {
            autoOrigemAbrirTentativas++;
            autoOrigemAbrirUltimoTs = agoraAuto;
            acaoAbrirLojaEPreencherCep('ORIGEM');
          }
          else if (
            st1.subStep === 'MAPA_CEP_ORIGEM' &&
            !autoOrigemCepPreenchido &&
            agoraAuto - autoOrigemAbrirUltimoTs > 900
          ) {
            autoOrigemAbrirUltimoTs = agoraAuto;
            acaoAbrirLojaEPreencherCep('ORIGEM');
          }
          // AUTOMAÇÃO 3: Assim que o Local de Envio for escolhido, selecionar "Retirada em ponto GOLLOG"
          else if (
            st1.subStep === 'SELECIONAR_ENTREGA' &&
            autoEntregaTentativas < 4 &&
            agoraAuto - autoEntregaUltimoTs > 1200
          ) {
            autoEntregaTentativas++;
            autoEntregaUltimoTs = agoraAuto;
            acaoSelecionarEntrega();
          }
          // AUTOMAÇÃO 4: Assim que Tipo de Entrega estiver preenchido, clicar em "Loja para Retirada" e preencher CEP de Destino (para na lista de lojas)
          else if (
            st1.subStep === 'CLICAR_LOJA_RETIRADA' &&
            autoDestinoAbrirTentativas < 4 &&
            agoraAuto - autoDestinoAbrirUltimoTs > 1800
          ) {
            autoDestinoAbrirTentativas++;
            autoDestinoAbrirUltimoTs = agoraAuto;
            acaoAbrirLojaEPreencherCep('DESTINO');
          }
          else if (
            st1.subStep === 'MAPA_CEP_DESTINO' &&
            !autoDestinoCepPreenchido &&
            agoraAuto - autoDestinoAbrirUltimoTs > 900
          ) {
            autoDestinoAbrirUltimoTs = agoraAuto;
            acaoAbrirLojaEPreencherCep('DESTINO');
          }
          // AUTOMAÇÃO 5: Assim que a Loja para Retirada for selecionada, preencher NF (Não) + Seguro Próprio + Saco sozinho
          else if (
            st1.subStep === 'PREENCHER_NF_SEGURO' &&
            autoNfSeguroTentativas < 3 &&
            agoraAuto - autoNfSeguroUltimoTs > 1400
          ) {
            autoNfSeguroTentativas++;
            autoNfSeguroUltimoTs = agoraAuto;
            acaoPreencherNfESeguro();
          }
          // AUTOMAÇÃO 6: Se NF + Seguro já estiverem ok e Saco pendente, selecionar "Saco" automaticamente
          else if (
            st1.subStep === 'SELECIONAR_EMBALAGEM' &&
            autoEmbalagemTentativas < 4 &&
            agoraAuto - autoEmbalagemUltimoTs > 800
          ) {
            autoEmbalagemTentativas++;
            autoEmbalagemUltimoTs = agoraAuto;
            acaoSelecionarEmbalagem();
          }
        }
      } else if (activeTab === 2) {
        const st2 = analisarEstadoPessoa(false);
        stateSig += `|s2=${st2.pronto}`;
        const agora2 = Date.now();
        if (
          !st2.pronto &&
          !isFilling &&
          !estaCarregandoGollog(pageTxt) &&
          detectedStep === 2 &&
          autoRemetenteTentativas < 3 &&
          agora2 - autoRemetenteUltimoTs > 1500 &&
          findInputByLabel(['NUMERO']) &&
          findInputByLabel(['CPF OU CNPJ', 'CNPJ'])
        ) {
          autoRemetenteTentativas++;
          autoRemetenteUltimoTs = agora2;
          acaoPreencherPessoa(false);
        }
      } else if (activeTab === 3) {
        const st3 = analisarEstadoPessoa(true);
        stateSig += `|s3=${st3.pronto}`;
        const agora3 = Date.now();
        if (
          !st3.pronto &&
          !isFilling &&
          !estaCarregandoGollog(pageTxt) &&
          detectedStep === 3 &&
          autoDestinatarioTentativas < 3 &&
          agora3 - autoDestinatarioUltimoTs > 1500 &&
          findInputByLabel(['NUMERO']) &&
          findInputByLabel(['CPF OU CNPJ', 'CNPJ'])
        ) {
          autoDestinatarioTentativas++;
          autoDestinatarioUltimoTs = agora3;
          acaoPreencherPessoa(true);
        }
      } else if (activeTab === 4) {
        const a4 = auditarTela4();
        stateSig += `|s4=${a4.okCount}/${a4.total}`;
        if (detectedStep === 4 && !autoTela4RolouFinalizar && a4.total > 0 && a4.okCount === a4.total && !estaCarregandoGollog(pageTxt)) {
          autoTela4RolouFinalizar = true;
          setTimeout(rolarParaBotaoFinalizar, 250);
        }
      } else if (activeTab === 5) {
        const d5 = extrairDadosTela5();
        stateSig += `|s5=${d5.referencia}:${d5.valorTotal}`;
      }
    }

    if (stateSig !== lastUiFingerprint || (!document.getElementById('fedex-gollog-hud') && !document.getElementById('fedex-gollog-reopen'))) {
      lastUiFingerprint = stateSig;
      renderPanelContent(false, pageTxt);
    }
  }

  setTimeout(tickMonitor, 400);
  setInterval(tickMonitor, 500);
})();