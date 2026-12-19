// ==UserScript==
// @name         Sistema Aéreo - Auto-Preenchimento LATAM
// @namespace    http://tampermonkey.net/
// @version      13.3
// @description  Piloto Automático 100% LATAM: Auto-fill + Excel, 1ª Captura automática, Envio após Gemini, 2ª Captura automática da AWB e Modo em Massa na mesma aba (Criar Nova Minuta)
// @match        https://script.google.com/*
// @match        https://*.googleusercontent.com/*
// @match        https://*.netlify.app/*
// @require      https://cdnjs.cloudflare.com/ajax/libs/html2canvas/1.4.1/html2canvas.min.js
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_deleteValue
// @grant        GM_addValueChangeListener
// @grant        window.close
// @run-at       document-idle
// @updateURL    https://raw.githubusercontent.com/fecanato/sistema-aereo-scripts/main/fedex_latam_minutas_user.js
// @downloadURL  https://raw.githubusercontent.com/fecanato/sistema-aereo-scripts/main/fedex_latam_minutas_user.js
// ==/UserScript==

(function() {
    'use strict';

    function resolverCodigosPortalLatam(destinoBruto) {
        const s = (destinoBruto || '').trim().toUpperCase();
        if (!s) return { recebedor: '', destino: '', iataBase: '' };

        const matchVia = s.match(/\bVIA\s+([A-Z]{3})\b/);
        if (matchVia) {
            const viaIata = matchVia[1];
            return { recebedor: viaIata, destino: viaIata, iataBase: viaIata };
        }

        if (s.includes('ITN') || s.includes('IOS')) {
            return { recebedor: 'ITN', destino: 'IOS', iataBase: 'IOS' };
        }

        const padrao = s.split(/[\s/]+/)[0].substring(0, 3);
        return { recebedor: padrao, destino: padrao, iataBase: padrao };
    }

    const normIata = (str) => resolverCodigosPortalLatam(str).iataBase;

    function salvarPayloadAutofillDaQuery(searchOrUrl) {
        try {
            const qIdx = String(searchOrUrl || '').indexOf('?');
            const queryStr = qIdx >= 0 ? String(searchOrUrl).slice(qIdx) : String(searchOrUrl || '');
            const p = new URLSearchParams(queryStr);
            if (p.has('origem') || p.has('destino') || p.has('destino_bruto')) {
                const destBruto = (p.get('destino_bruto') || p.get('destino') || '').trim().toUpperCase();
                const codigos = resolverCodigosPortalLatam(destBruto);
                const batchMode = p.get('batch') === '1';
                const payload = {
                    origem: (p.get('origem') || 'GRU').trim().toUpperCase(),
                    destinoBruto: destBruto,
                    destinoIata: (p.get('destino') || codigos.destino).trim().toUpperCase(),
                    recebedorIata: (p.get('recebedor') || codigos.recebedor).trim().toUpperCase(),
                    peso: p.get('peso') || '',
                    volume: p.get('volume') || '1',
                    produto: (p.get('produto') || '').trim().toUpperCase(),
                    batchMode,
                    ts: Date.now()
                };
                GM_setValue('latam_autofill_data', payload);
                GM_setValue('latam_active_session', payload);
                if (batchMode) {
                    GM_setValue('latam_batch_session_active', { active: true, ts: Date.now() });
                } else {
                    GM_deleteValue('latam_batch_session_active');
                }
                return true;
            }
        } catch (e) {}
        return false;
    }

    function salvarSessionSeguroTM(chave, valor) {
        if (!chave || !valor) return;
        try {
            sessionStorage.setItem(chave, valor);
        } catch (err) {
            try {
                const chaves = [];
                for (let i = 0; i < sessionStorage.length; i++) {
                    const k = sessionStorage.key(i);
                    if (k && (k.startsWith('minuta_img_') || k.startsWith('minuta_pdf_') || k.startsWith('minuta_excel_'))) {
                        chaves.push(k);
                    }
                }
                chaves.forEach(k => sessionStorage.removeItem(k));
                sessionStorage.setItem(chave, valor);
            } catch (e2) {}
        }
    }

    // =====================================================================
    // 1. SISTEMA NETLIFY - Escuta Capturas, Prepara Autofill e Excel
    // =====================================================================
    if (window.location.hostname.includes('netlify.app')) {
        console.log('[Sistema Aéreo] 🟢 Ponte de Sincronização v13.3 conectada!');

        // Intercepta window.open no próprio sistema para já gravar os dados de preenchimento antes mesmo de abrir a aba da LATAM
        try {
            const targetWin = (typeof unsafeWindow !== 'undefined' && unsafeWindow) ? unsafeWindow : window;
            const origOpen = targetWin.open;
            if (typeof origOpen === 'function' && !targetWin._saOpenHooked) {
                targetWin._saOpenHooked = true;
                targetWin.open = function(url, ...rest) {
                    if (url && typeof url === 'string' && (url.includes('origem=') || url.includes('destino='))) {
                        salvarPayloadAutofillDaQuery(url);
                    }
                    return origOpen.call(this, url, ...rest);
                };
            }
        } catch (e) {}

        let ultimoTsEnvioExcel = 0;
        window.addEventListener('EnviarExcelLatam', function(e) {
            const d = e.detail;
            const agora = Date.now();
            if (agora - ultimoTsEnvioExcel < 300) return;
            ultimoTsEnvioExcel = agora;

            if (d && d.b64) {
                GM_setValue('latam_pending_excel', {
                    idUnico: `${agora}_${Math.random().toString(36).slice(2, 8)}`,
                    destino: d.destino,
                    destinoIata: d.destinoIata || normIata(d.destino),
                    nomeArquivo: d.nomeArquivo || `${d.destino}.xlsx`,
                    b64: d.b64,
                    ts: agora
                });
                console.log('[Sistema Aéreo] 📁 Planilha Excel preparada para injeção única:', d.nomeArquivo);
            } else {
                GM_deleteValue('latam_pending_excel');
            }
        });

        GM_addValueChangeListener('sa_captura_form', function(nome, ant, novo, remota) {
            if (NovoEventoValido(novo)) {
                const iata3 = normIata(novo.destinoIata || novo.destino);
                const bruto = (novo.destinoBruto || novo.destino || '').trim().toUpperCase();
                salvarSessionSeguroTM(`minuta_img_form_${iata3}`, novo.imagem);
                if (bruto) salvarSessionSeguroTM(`minuta_img_form_${bruto}`, novo.imagem);
                window.dispatchEvent(new CustomEvent('CapturaFormRecebida', { detail: { iata3, bruto, imagem: novo.imagem, ts: novo.ts } }));
            }
        });

        GM_addValueChangeListener('sa_captura_awb', function(nome, ant, novo, remota) {
            if (NovoEventoValido(novo)) {
                const iata3 = normIata(novo.destinoIata || novo.destino);
                const bruto = (novo.destinoBruto || novo.destino || '').trim().toUpperCase();
                salvarSessionSeguroTM(`minuta_img_awb_${iata3}`, novo.imagem);
                if (bruto) salvarSessionSeguroTM(`minuta_img_awb_${bruto}`, novo.imagem);

                const inputAwb = document.getElementById('input-awb-minuta');
                if (inputAwb && novo.awb) {
                    inputAwb.value = novo.awb;
                    inputAwb.dispatchEvent(new Event('input', { bubbles: true }));
                    inputAwb.dispatchEvent(new Event('change', { bubbles: true }));
                    inputAwb.style.borderColor = '#10b981';
                    inputAwb.style.backgroundColor = '#ecfdf5';
                    inputAwb.style.color = '#047857';
                }
                window.dispatchEvent(new CustomEvent('CapturaAwbRecebida', { detail: { iata3, bruto, awb: novo.awb, imagem: novo.imagem, ts: novo.ts } }));
            }
        });

        window.addEventListener('LatamAuditoriaIaResultado', function(e) {
            const d = e && e.detail;
            if (!d || !d.etapa || !d.status) return;
            GM_setValue('sa_latam_ia_sinal', {
                etapa: String(d.etapa).toUpperCase(),
                status: String(d.status).toUpperCase(),
                destinoBruto: String(d.destinoBruto || '').trim().toUpperCase(),
                destinoIata: String(d.destinoIata || '').trim().toUpperCase(),
                awb: String(d.awb || '').trim(),
                motivo: String(d.motivo || '').trim(),
                ts: Date.now() + Math.random()
            });
        });

        window.addEventListener('LatamBatchProximoItem', function(e) {
            const d = e && e.detail;
            if (!d) return;
            const destBruto = String(d.destinoBruto || d.destinoIata || '').trim().toUpperCase();
            const codigos = resolverCodigosPortalLatam(destBruto);
            const agora = Date.now();
            const payload = {
                origem: String(d.origem || 'GRU').trim().toUpperCase(),
                destinoBruto: destBruto,
                destinoIata: String(d.destinoIata || codigos.destino).trim().toUpperCase(),
                recebedorIata: String(d.recebedorIata || codigos.recebedor).trim().toUpperCase(),
                peso: String(d.peso || ''),
                volume: String(d.volume || '1'),
                produto: String(d.produto || '').trim().toUpperCase(),
                batchMode: true,
                ts: agora
            };
            GM_setValue('latam_batch_session_active', { active: true, ts: agora });
            GM_setValue('latam_autofill_data', payload);
            GM_setValue('latam_active_session', payload);
            GM_setValue('sa_latam_batch_next', {
                ...payload,
                url: String(d.url || '').trim(),
                nonce: agora + Math.random()
            });
            console.log('[Sistema Aéreo] ⚡ Próximo item LATAM em massa enviado para a mesma aba:', destBruto);
        });

        window.addEventListener('LatamBatchFecharAba', function() {
            GM_deleteValue('latam_batch_session_active');
            GM_deleteValue('latam_autofill_data');
            GM_deleteValue('latam_pending_excel');
            GM_setValue('sa_latam_batch_close_tab', {
                ts: Date.now() + Math.random()
            });
            console.log('[Sistema Aéreo] 🔚 Sinal de fechamento da aba LATAM (fim da fila) enviado.');
        });

        function NovoEventoValido(obj) {
            return obj && obj.imagem && (Date.now() - (obj.ts || 0) < 60000);
        }
        return;
    }

    // =====================================================================
    // 2. PÁGINA PRINCIPAL GOOGLE - Captura dados da URL
    // =====================================================================
    if (window.location.hostname === 'script.google.com') {
        salvarPayloadAutofillDaQuery(window.location.search);

        const paramsAba = new URLSearchParams(window.location.search || '');
        const sessaoInicialAba = GM_getValue('latam_active_session', null);
        const isAbaBatch = paramsAba.get('batch') === '1' || Boolean(sessaoInicialAba && sessaoInicialAba.batchMode);
        const destAbaBruto = (paramsAba.get('destino_bruto') || paramsAba.get('destino') || sessaoInicialAba?.destinoBruto || '').trim().toUpperCase();
        const destAbaIata = normIata(destAbaBruto || paramsAba.get('destino') || sessaoInicialAba?.destinoIata || '');

        GM_addValueChangeListener('sa_latam_fechar_aba', function(nome, ant, novo) {
            if (isAbaBatch) return;
            if (!novo || (Date.now() - (novo.ts || 0) > 15000)) return;
            const sinalBruto = String(novo.destinoBruto || '').trim().toUpperCase();
            const sinalIata = normIata(novo.destinoIata || sinalBruto);
            const combina = !destAbaBruto || !sinalBruto || sinalBruto === destAbaBruto || (destAbaIata && sinalIata && sinalIata === destAbaIata);
            if (!combina) return;
            setTimeout(() => {
                try { window.close(); } catch (_) {}
            }, 550);
        });

        let timerWatchdogProximoBatch = null;
        let nonceAguardandoAck = null;

        GM_addValueChangeListener('sa_latam_batch_ack', function(nome, ant, novo) {
            if (!novo) return;
            if (nonceAguardandoAck && novo.nonce === nonceAguardandoAck) {
                if (timerWatchdogProximoBatch) {
                    clearTimeout(timerWatchdogProximoBatch);
                    timerWatchdogProximoBatch = null;
                }
                nonceAguardandoAck = null;
            }
        });

        GM_addValueChangeListener('sa_latam_batch_next', function(nome, ant, novo) {
            if (!isAbaBatch) return;
            if (!novo || (Date.now() - (novo.ts || 0) > 60000)) return;
            if (timerWatchdogProximoBatch) {
                clearTimeout(timerWatchdogProximoBatch);
                timerWatchdogProximoBatch = null;
            }
            nonceAguardandoAck = novo.nonce || novo.ts;
            const urlFallback = String(novo.url || '').trim();
            if (!urlFallback) return;
            // Se o iframe interno ficou em branco ou não respondeu em 5s, recarrega a MESMA aba já com a nova URL
            timerWatchdogProximoBatch = setTimeout(() => {
                if (nonceAguardandoAck === (novo.nonce || novo.ts)) {
                    console.warn('[Sistema Aéreo] ⚠️ Iframe LATAM não respondeu após Criar Nova Minuta — recuperando na mesma aba...');
                    try { window.location.replace(urlFallback); } catch (_) { window.location.href = urlFallback; }
                }
            }, 5000);
        });

        GM_addValueChangeListener('sa_latam_batch_close_tab', function(nome, ant, novo) {
            if (!isAbaBatch) return;
            if (!novo || (Date.now() - (novo.ts || 0) > 15000)) return;
            if (timerWatchdogProximoBatch) {
                clearTimeout(timerWatchdogProximoBatch);
                timerWatchdogProximoBatch = null;
            }
            setTimeout(() => {
                try { window.close(); } catch (_) {}
            }, 400);
        });
        return;
    }

    // =====================================================================
    // 3. INTERIOR DO FORMULÁRIO LATAM (googleusercontent.com)
    // =====================================================================
    function obterContexto() {
        if (document.getElementById('sel-Origem')) {
            if (window.frameElement && window.frameElement.id === 'userHtmlFrame' && document.body?.dataset?.saGerenciadoPeloPai === '1') {
                return null;
            }
            return { doc: document, win: unsafeWindow || window };
        }
        const ifr = document.getElementById('userHtmlFrame');
        if (ifr) {
            try {
                const d = ifr.contentDocument || (ifr.contentWindow && ifr.contentWindow.document);
                if (d && d.getElementById('sel-Origem')) {
                    if (d.body) d.body.dataset.saGerenciadoPeloPai = '1';
                    return { doc: d, win: ifr.contentWindow };
                }
            } catch (e) {}
        }
        return null;
    }

    function obterOpcaoSelectValida(selectEl, codigoAlvo, destinoBruto) {
        if (!selectEl) return '';
        const opcoes = Array.from(selectEl.options).map(o => o.value.toUpperCase());
        const alvo = (codigoAlvo || '').trim().toUpperCase();
        if (alvo && opcoes.includes(alvo)) return alvo;

        if (destinoBruto) {
            const b = destinoBruto.trim().toUpperCase();
            if (opcoes.includes(b)) return b;
            const primeira = b.split(/[\s/]+/)[0];
            if (opcoes.includes(primeira)) return primeira;
        }
        return alvo;
    }

    function recalcularProduto(produtoRecebido, iataLimpo) {
        if (!produtoRecebido) return 'RESBA';
        if (produtoRecebido.startsWith('ST')) {
            const st3 = ['FOR', 'MAO', 'IOS', 'SLZ', 'IMP', 'THE', 'BEL', 'PMW', 'AJU', 'JPA', 'VDC', 'RAO'];
            const st5 = ['STM', 'MAB'];
            const st7 = ['BVB', 'MCP', 'PVH', 'RBR'];
            if (st3.includes(iataLimpo)) return 'ST3BA';
            if (st5.includes(iataLimpo)) return 'ST5BA';
            if (st7.includes(iataLimpo)) return 'ST7BA';
            return 'ST2BA';
        }
        if (produtoRecebido.startsWith('EF')) {
            const ef4 = ['CGB', 'PMW', 'BEL', 'REC', 'FOR', 'IOS', 'SLZ', 'IMP', 'THE', 'AJU', 'JPA'];
            const ef5 = ['MAO', 'RAO', 'MAB', 'STM'];
            if (ef4.includes(iataLimpo)) return 'EF4BA';
            if (ef5.includes(iataLimpo)) return 'EF5BA';
            return 'EF3BA';
        }
        return produtoRecebido;
    }

    function mostrarToastFlutuante(doc, msg, cor = '#10b981') {
        let t = doc.getElementById('sa-toast-aviso');
        if (!t) {
            t = doc.createElement('div');
            t.id = 'sa-toast-aviso';
            t.style.cssText = 'position:fixed;top:15px;left:50%;transform:translateX(-50%);z-index:1000000;padding:10px 18px;border-radius:12px;background:#0f172a;color:#f8fafc;font-family:Inter,system-ui,sans-serif;font-weight:700;font-size:12px;box-shadow:0 12px 28px rgba(0,0,0,0.45);border:2px solid #8b5cf6;transition:opacity 0.3s;pointer-events:none;';
            doc.body.appendChild(t);
        }
        t.style.borderColor = cor;
        t.style.opacity = '1';
        t.textContent = msg;
        setTimeout(() => { if (t) t.style.opacity = '0'; }, 3500);
    }

    function obterLinhasDocInternacionalDom(doc) {
        const candidatos = Array.from(doc.querySelectorAll('div, tr')).filter(el => {
            const inputs = el.querySelectorAll('input');
            if (inputs.length < 4 || inputs.length > 6) return false;
            const vals = Array.from(inputs).map(i => (i.value || '').trim());
            return vals.includes('000') && vals.includes('00');
        });
        return candidatos.filter(el => !candidatos.some(outro => outro !== el && el.contains(outro)));
    }

    // Camada extra de proteção: se o portal tiver renderizado qualquer AWB duplicada no DOM, remove as cópias extras automaticamente
    function removerLinhasDuplicadasDocInternacional(doc) {
        try {
            const linhas = obterLinhasDocInternacionalDom(doc);
            if (linhas.length <= 1) return 0;
            const awbsVistas = new Set();
            let removidas = 0;

            for (const linha of linhas) {
                const inputs = Array.from(linha.querySelectorAll('input'));
                const inpNumero = inputs.find(inp => {
                    const v = (inp.value || '').trim().replace(/\D/g, '');
                    return v.length >= 8 && v.length <= 14;
                }) || inputs[1];
                if (!inpNumero) continue;
                const awbLimpo = (inpNumero.value || '').trim().replace(/\D/g, '').replace(/^0+/, '');
                if (!awbLimpo) continue;

                if (awbsVistas.has(awbLimpo)) {
                    const btnExcluir = linha.querySelector('button, .btn-danger, [onclick*="remover"], [onclick*="excluir"], [onclick*="remove"], [onclick*="delete"]');
                    if (btnExcluir) {
                        btnExcluir.click();
                    } else {
                        linha.remove();
                    }
                    removidas++;
                } else {
                    awbsVistas.add(awbLimpo);
                }
            }
            return removidas;
        } catch (e) {
            return 0;
        }
    }

    function ocultarLinhasExtrasDocInternacional(doc) {
        removerLinhasDuplicadasDocInternacional(doc);

        const ocultados = [];
        const ocultarElemento = (el) => {
            if (!el || ocultados.some(o => o.el === el)) return;
            ocultados.push({ el, displayOriginal: el.style.display });
            el.style.display = 'none';
        };

        const idsContainers = ['lista-documentos', 'documentos-container', 'linhas-documentos', 'container-documentos', 'doc-list', 'itens-documento'];
        for (const id of idsContainers) {
            const cont = doc.getElementById(id);
            if (cont && cont.children.length > 1) {
                for (let i = 1; i < cont.children.length; i++) {
                    ocultarElemento(cont.children[i]);
                }
                return { ocultados, primeiraLinha: cont.children[0] || null };
            }
        }

        const linhasReais = obterLinhasDocInternacionalDom(doc);
        if (linhasReais.length > 1) {
            for (let i = 1; i < linhasReais.length; i++) {
                ocultarElemento(linhasReais[i]);
            }
        }

        return {
            ocultados,
            primeiraLinha: linhasReais[0] || null
        };
    }

    function restaurarLinhasExtrasDocInternacional(infoOcultados) {
        if (!infoOcultados || !infoOcultados.ocultados) return;
        infoOcultados.ocultados.forEach(item => {
            item.el.style.display = item.displayOriginal || '';
        });
    }

    function corrigirInputsCortadosNoClone(clonedDoc) {
        try {
            const winClone = clonedDoc.defaultView || window;
            const controles = clonedDoc.querySelectorAll('input:not([type="hidden"]):not([type="file"]):not([type="checkbox"]):not([type="radio"]):not([type="button"]):not([type="submit"]), select');
            controles.forEach(el => {
                const cs = winClone.getComputedStyle(el);
                if (cs.display === 'none' || cs.visibility === 'hidden') return;

                let texto = '';
                if (el.tagName === 'SELECT') {
                    const opt = el.options[el.selectedIndex];
                    texto = opt ? opt.text : (el.value || '');
                } else {
                    texto = el.value || el.getAttribute('value') || '';
                }

                const div = clonedDoc.createElement('div');
                div.textContent = texto;

                div.style.boxSizing = 'border-box';
                div.style.width = cs.width && cs.width !== 'auto' ? cs.width : '100%';
                const hNum = parseFloat(cs.height) || 38;
                div.style.minHeight = Math.max(hNum, 36) + 'px';
                div.style.paddingTop = '4px';
                div.style.paddingBottom = '4px';
                div.style.paddingLeft = cs.paddingLeft || '10px';
                div.style.paddingRight = cs.paddingRight || '10px';
                div.style.margin = cs.margin;
                div.style.border = cs.border;
                div.style.borderRadius = cs.borderRadius;
                div.style.backgroundColor = cs.backgroundColor;
                div.style.color = cs.color;
                div.style.fontFamily = cs.fontFamily;
                div.style.fontSize = cs.fontSize;
                div.style.fontWeight = cs.fontWeight;
                div.style.lineHeight = '1.35';
                div.style.display = 'flex';
                div.style.alignItems = 'center';
                div.style.whiteSpace = 'nowrap';
                div.style.overflow = 'hidden';

                if (el.parentNode) {
                    el.parentNode.replaceChild(div, el);
                }
            });
        } catch (e) {
            console.warn('[Sistema Aéreo] Aviso ao ajustar clone de inputs:', e);
        }
    }

    let capturandoAgora = false;
    let aguardandoValidacaoForm = false;
    let envioFormAutoDisparado = false;
    let aguardandoValidacaoAwb = false;
    let fechamentoAbaDisparado = false;
    let ultimoDocPainel = null;
    let ultimoSetHudStatus = null;
    let listenerSinalIaRegistrado = false;
    let btnFormRef = null;
    let btnAwbRef = null;
    let excelInjetadoTs = 0;
    let autoCapturaFormDisparada = false;
    let autoCapturaAwbDisparada = false;
    let tsModalAwbDetectado = 0;
    let isLatamBatchSessionLocal = false;
    let aguardandoFecharModalNovaMinuta = false;
    let tsUltimoCliqueNovaMinuta = 0;
    let listenerBatchRegistrado = false;

    function isModoBatchAtivo() {
        if (isLatamBatchSessionLocal) return true;
        const sessao = GM_getValue('latam_active_session', null);
        if (sessao && typeof sessao.batchMode === 'boolean') {
            if (sessao.batchMode) {
                isLatamBatchSessionLocal = true;
                return true;
            }
            return false;
        }
        const batchFlag = GM_getValue('latam_batch_session_active', null);
        if (batchFlag && batchFlag.active && (Date.now() - (batchFlag.ts || 0) < 30 * 60 * 1000)) {
            isLatamBatchSessionLocal = true;
            return true;
        }
        return false;
    }

    function localizarBotaoCriarNovaMinuta(doc) {
        if (!doc) return null;
        const painelEl = doc.getElementById('sa-painel-captura');
        const candidatos = Array.from(doc.querySelectorAll('button, input[type="button"], input[type="submit"], a.btn')).filter(el => {
            if (painelEl && painelEl.contains(el)) return false;
            const txt = (el.innerText || el.value || '').trim().toUpperCase();
            return txt.includes('CRIAR NOVA MINUTA') || txt === 'NOVA MINUTA';
        });
        const visivelNoModal = candidatos.find(b => b && b.isConnected && b.offsetParent !== null && b.closest('.modal, .modal-content'));
        if (visivelNoModal) return visivelNoModal;
        return candidatos.find(b => b && b.isConnected && b.offsetParent !== null) || candidatos[0] || null;
    }

    function clicarBotaoCriarNovaMinuta(doc) {
        const btn = localizarBotaoCriarNovaMinuta(doc);
        if (!btn) return false;
        try {
            btn.scrollIntoView({ behavior: 'smooth', block: 'center' });
            btn.focus({ preventScroll: true });
        } catch (_) {}
        try {
            btn.click();
            tsUltimoCliqueNovaMinuta = Date.now();
            return true;
        } catch (err) {
            console.warn('[Sistema Aéreo] Falha ao clicar em Criar Nova Minuta:', err);
            return false;
        }
    }

    function resetarEstadoParaNovaMinutaBatch(doc) {
        capturandoAgora = false;
        aguardandoValidacaoForm = false;
        envioFormAutoDisparado = false;
        aguardandoValidacaoAwb = false;
        fechamentoAbaDisparado = false;
        excelJaInjetadoNestaAba = false;
        excelInjetadoTs = 0;
        autoCapturaFormDisparada = false;
        autoCapturaAwbDisparada = false;
        tsModalAwbDetectado = 0;
        inicioPreenchimento = null;
        concluidoDefinitivo = false;

        if (doc) {
            try {
                if (doc.body && doc.body.dataset) delete doc.body.dataset.saExcelInjetado;
                const inputsFile = doc.querySelectorAll('input[type="file"]');
                inputsFile.forEach(inp => {
                    if (inp.dataset) delete inp.dataset.saExcelInjetado;
                    try { inp.value = ''; } catch (_) {}
                });
            } catch (_) {}
        }

        if (btnFormRef) {
            btnFormRef.textContent = '1. Capturar Formulário';
            btnFormRef.style.background = '#7c3aed';
            btnFormRef.style.border = 'none';
        }
        if (btnAwbRef) {
            btnAwbRef.textContent = '2. Capturar AWB';
            btnAwbRef.style.background = '#059669';
            btnAwbRef.style.border = 'none';
        }
    }

    function isAutopilotAtivo() {
        return GM_getValue('latam_autopilot_enabled', true) !== false;
    }

    function modalConfirmacaoAwbVisivel(doc) {
        if (!doc) return null;
        const modalMsg = doc.getElementById('modal-mensagem');
        const caixaBranca = (modalMsg && (modalMsg.closest('.modal-content') || modalMsg.parentElement)) || doc.querySelector('.modal-content');
        if (!caixaBranca) return null;
        const win = doc.defaultView || window;
        try {
            const cs = win.getComputedStyle(caixaBranca);
            if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity || '1') < 0.2) return null;
            const modalPai = caixaBranca.closest('.modal');
            if (modalPai) {
                const csPai = win.getComputedStyle(modalPai);
                if (csPai.display === 'none' || csPai.visibility === 'hidden' || parseFloat(csPai.opacity || '1') < 0.2) return null;
            }
        } catch (_) {}
        const rect = caixaBranca.getBoundingClientRect();
        if (rect.width < 80 || rect.height < 40) return null;
        const txt = caixaBranca.innerText || '';
        const txtLow = txt.toLowerCase();
        if (txtLow.indexOf('sucesso') === -1 && txtLow.indexOf('successfully') === -1) return null;
        if (!/(\d{3}[-\s]?\d{8})/.test(txt)) return null;
        return caixaBranca;
    }

    function localizarBotaoFinalizarMinuta(doc) {
        if (!doc) return null;
        const painelEl = doc.getElementById('sa-painel-captura');
        const candidatos = Array.from(doc.querySelectorAll('button, input[type="button"], input[type="submit"], a.btn')).filter(el => {
            if (painelEl && painelEl.contains(el)) return false;
            const txt = (el.innerText || el.value || '').toUpperCase();
            return txt.includes('FINALIZAR') || txt.includes('ENVIAR MINUTA') || txt.includes('CRIAR MINUTA');
        });
        return candidatos.find(b => b && b.isConnected && b.offsetParent !== null) || candidatos[0] || null;
    }

    function sinalIaCombinaComDestino(novo, brutoAtual, iataAtual) {
        if (!novo) return false;
        const sBruto = String(novo.destinoBruto || '').trim().toUpperCase();
        const sIata = normIata(novo.destinoIata || sBruto);
        const aBruto = String(brutoAtual || '').trim().toUpperCase();
        const aIata = normIata(iataAtual || aBruto);
        if (!aBruto || aBruto === 'XX') return true;
        if (sBruto && sBruto === aBruto) return true;
        if (sIata && aIata && sIata === aIata) return true;
        return false;
    }

    function garantirListenerSinalIa(obterDestinosFn) {
        if (listenerSinalIaRegistrado) return;
        listenerSinalIaRegistrado = true;

        GM_addValueChangeListener('sa_latam_ia_sinal', function(nome, ant, novo) {
            if (!novo || (Date.now() - (novo.ts || 0) > 45000)) return;
            const doc = ultimoDocPainel;
            if (!doc || !doc.body || !doc.body.isConnected) return;

            const { iata, bruto } = obterDestinosFn();
            if (!sinalIaCombinaComDestino(novo, bruto, iata)) return;

            const etapa = String(novo.etapa || '').toUpperCase();
            const status = String(novo.status || '').toUpperCase();

            if (etapa === 'FORM' && status === 'VALIDADO') {
                if (!aguardandoValidacaoForm || envioFormAutoDisparado) return;
                aguardandoValidacaoForm = false;
                envioFormAutoDisparado = true;

                if (ultimoSetHudStatus) ultimoSetHudStatus('✅ Gemini validou! Enviando minuta...', '#4ade80');
                mostrarToastFlutuante(doc, '✅ Gemini validou o formulário! Enviando minuta automaticamente...', '#10b981');

                const btnFinalizar = localizarBotaoFinalizarMinuta(doc);
                if (btnFinalizar) {
                    try {
                        btnFinalizar.scrollIntoView({ behavior: 'smooth', block: 'center' });
                        btnFinalizar.focus({ preventScroll: true });
                    } catch (_) {}
                    setTimeout(() => {
                        try {
                            if (btnFinalizar && btnFinalizar.isConnected && !btnFinalizar.disabled) {
                                btnFinalizar.click();
                            }
                        } catch (err) {
                            console.warn('[Sistema Aéreo] Falha ao clicar em Finalizar Minuta:', err);
                        }
                    }, 250);
                } else {
                    if (ultimoSetHudStatus) ultimoSetHudStatus('✅ Validado! Clique em Finalizar Minuta.', '#4ade80');
                }
                return;
            }

            if (etapa === 'FORM' && status === 'DIVERGENCIA') {
                if (!aguardandoValidacaoForm) return;
                aguardandoValidacaoForm = false;
                envioFormAutoDisparado = false;
                if (ultimoSetHudStatus) ultimoSetHudStatus('🚫 Divergência no Gemini! Envio bloqueado.', '#f87171');
                mostrarToastFlutuante(doc, '🚫 Divergência encontrada pelo Gemini — envio automático bloqueado!', '#e11d48');
                return;
            }

            if (etapa === 'AWB' && status === 'VALIDADO') {
                if (!aguardandoValidacaoAwb || fechamentoAbaDisparado) return;
                aguardandoValidacaoAwb = false;
                fechamentoAbaDisparado = true;

                if (isModoBatchAtivo()) {
                    aguardandoFecharModalNovaMinuta = true;
                    if (ultimoSetHudStatus) ultimoSetHudStatus('✅ AWB validada! Clicando em Criar Nova Minuta...', '#4ade80');
                    mostrarToastFlutuante(doc, '✅ AWB validada! Abrindo nova minuta na mesma aba...', '#10b981');

                    setTimeout(() => {
                        const clicou = clicarBotaoCriarNovaMinuta(doc);
                        if (!clicou) {
                            setTimeout(() => clicarBotaoCriarNovaMinuta(doc), 500);
                        }
                    }, 280);
                    return;
                }

                if (ultimoSetHudStatus) ultimoSetHudStatus('✅ AWB validada pelo Gemini! Fechando aba...', '#4ade80');
                mostrarToastFlutuante(doc, '✅ AWB validada pelo Gemini! Fechando aba...', '#10b981');

                GM_setValue('sa_latam_fechar_aba', {
                    destinoBruto: bruto,
                    destinoIata: iata,
                    ts: Date.now() + Math.random()
                });
                setTimeout(() => {
                    try { window.close(); } catch (_) {}
                }, 900);
                return;
            }

            if (etapa === 'AWB' && status === 'DIVERGENCIA') {
                if (!aguardandoValidacaoAwb) return;
                aguardandoValidacaoAwb = false;
                fechamentoAbaDisparado = false;
                if (ultimoSetHudStatus) ultimoSetHudStatus('🚫 AWB recusada pelo Gemini! Aba mantida.', '#f87171');
                mostrarToastFlutuante(doc, '🚫 2ª Captura (AWB) recusada pelo Gemini! Verifique no Gestão de Minutas.', '#e11d48');
            }
        });

        if (!listenerBatchRegistrado) {
            listenerBatchRegistrado = true;

            GM_addValueChangeListener('sa_latam_batch_next', function(nome, ant, novo) {
                if (!novo || (Date.now() - (novo.ts || 0) > 60000)) return;
                isLatamBatchSessionLocal = true;
                const doc = ultimoDocPainel;
                if (!doc || !doc.body || !doc.body.isConnected || !doc.getElementById('sel-Origem')) return;

                // Confirma ao pai (script.google.com) que o iframe está vivo e pronto para preencher sem precisar recarregar
                GM_setValue('sa_latam_batch_ack', {
                    nonce: novo.nonce || novo.ts,
                    ts: Date.now()
                });

                const modalAindaAberto = Boolean(modalConfirmacaoAwbVisivel(doc));
                if (modalAindaAberto) {
                    aguardandoFecharModalNovaMinuta = true;
                    clicarBotaoCriarNovaMinuta(doc);
                } else {
                    aguardandoFecharModalNovaMinuta = false;
                    // Limpa silenciosamente eventuais linhas residuais de Documento Internacional sem recarregar o iframe
                    try {
                        const linhasAntigas = obterLinhasDocInternacionalDom(doc);
                        linhasAntigas.forEach(linha => {
                            const btnDel = linha.querySelector('button, .btn-danger, [onclick*="remover"], [onclick*="excluir"], [onclick*="remove"], [onclick*="delete"]');
                            if (btnDel) btnDel.click();
                            else linha.remove();
                        });
                    } catch (_) {}
                }

                resetarEstadoParaNovaMinutaBatch(doc);
                const titleEl = doc.getElementById('sa-latam-hud-title');
                const destLabel = novo.destinoBruto || novo.destinoIata || 'XX';
                if (titleEl) titleEl.textContent = `📸 Capturas LATAM • ${destLabel}`;
                if (ultimoSetHudStatus) ultimoSetHudStatus(`⚡ Próxima minuta da fila: ${destLabel}...`, '#38bdf8');
                mostrarToastFlutuante(doc, `⚡ Iniciando próxima minuta: ${destLabel}`, '#8b5cf6');
            });

            GM_addValueChangeListener('sa_latam_batch_close_tab', function(nome, ant, novo) {
                if (!novo || (Date.now() - (novo.ts || 0) > 15000)) return;
                if (!isModoBatchAtivo()) return;
                isLatamBatchSessionLocal = false;
                aguardandoFecharModalNovaMinuta = false;
                if (ultimoSetHudStatus) ultimoSetHudStatus('✅ Fila LATAM finalizada! Fechando aba...', '#4ade80');
                const doc = ultimoDocPainel;
                if (doc && doc.body && doc.body.isConnected) {
                    mostrarToastFlutuante(doc, '✅ Fila LATAM finalizada! Fechando aba...', '#10b981');
                }
                setTimeout(() => {
                    try { window.close(); } catch (_) {}
                }, 450);
            });
        }
    }

    function injetarPainel(doc) {
        const obterDestinosAtuais = () => {
            const sessao = GM_getValue('latam_active_session', null);
            const valSelect = doc.getElementById('sel-Destino')?.value || '';
            const bruto = (sessao && sessao.destinoBruto) ? sessao.destinoBruto : (valSelect || 'XX');
            const iata = normIata(bruto || valSelect || 'XX');
            return { iata, bruto };
        };

        const existente = doc.getElementById('sa-painel-captura');
        if (existente) {
            const titleEl = doc.getElementById('sa-latam-hud-title');
            if (titleEl) {
                const { bruto } = obterDestinosAtuais();
                titleEl.textContent = `📸 Capturas LATAM • ${bruto}`;
            }
            return;
        }

        const { bruto: destInicial } = obterDestinosAtuais();

        const painel = doc.createElement('div');
        painel.id = 'sa-painel-captura';
        painel.style.cssText = 'position:fixed;top:12px;right:12px;z-index:999999;width:248px;background:#0f172a;color:#f8fafc;border:2px solid #8b5cf6;border-radius:14px;box-shadow:0 15px 35px rgba(0,0,0,0.45);font-family:Inter,system-ui,sans-serif;font-size:12px;overflow:hidden;display:flex;flex-direction:column;';

        const header = doc.createElement('div');
        header.style.cssText = 'background:linear-gradient(90deg,#4d148c,#6d28d9);padding:8px 12px;display:flex;align-items:center;justify-content:space-between;gap:8px;user-select:none;';

        const titleSpan = doc.createElement('span');
        titleSpan.id = 'sa-latam-hud-title';
        titleSpan.style.cssText = 'font-weight:800;font-size:11px;letter-spacing:0.04em;text-transform:uppercase;color:#ffffff;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;';
        titleSpan.textContent = `📸 Capturas LATAM • ${destInicial}`;

        const btnMin = doc.createElement('button');
        btnMin.type = 'button';
        btnMin.title = 'Minimizar/Expandir';
        btnMin.textContent = '—';
        btnMin.style.cssText = 'background:rgba(255,255,255,0.14);border:none;color:#f8fafc;cursor:pointer;font-weight:800;font-size:11px;width:22px;height:20px;border-radius:6px;display:flex;align-items:center;justify-content:center;flex-shrink:0;';

        header.appendChild(titleSpan);
        header.appendChild(btnMin);
        painel.appendChild(header);

        const body = doc.createElement('div');
        body.style.cssText = 'padding:10px 12px;display:flex;flex-direction:column;gap:8px;';

        const statusBox = doc.createElement('div');
        statusBox.id = 'sa-latam-hud-status';
        statusBox.style.cssText = 'padding:6px 8px;border-radius:8px;background:#1e293b;color:#38bdf8;font-weight:700;font-size:11px;line-height:1.35;';
        statusBox.textContent = 'Pronto para capturar formulário e AWB.';

        const setHudStatus = (msg, cor = '#38bdf8') => {
            statusBox.textContent = msg;
            statusBox.style.color = cor;
        };
        ultimoDocPainel = doc;
        ultimoSetHudStatus = setHudStatus;
        garantirListenerSinalIa(obterDestinosAtuais);

        const btnForm = doc.createElement('button');
        btnForm.type = 'button';
        btnForm.textContent = '1. Capturar Formulário';
        btnForm.style.cssText = 'width:100%;background:#7c3aed;color:#ffffff;border:none;padding:8px 10px;border-radius:8px;cursor:pointer;font-weight:700;font-size:11px;transition:0.15s;box-shadow:0 4px 12px rgba(124,58,237,0.35);';

        btnForm.onclick = () => {
            if (capturandoAgora) return;
            capturandoAgora = true;

            const { iata, bruto } = obterDestinosAtuais();
            const jaTinha = GM_getValue(`ok_form_${bruto}`, false);

            btnForm.textContent = '⏳ Capturando...';
            painel.style.display = 'none';
            const toast = doc.getElementById('sa-toast-aviso');
            if (toast) toast.style.display = 'none';

            const botoesFinalizar = Array.from(doc.querySelectorAll('button, input[type="button"], input[type="submit"], a.btn')).filter(el => {
                const txt = (el.innerText || el.value || '').toUpperCase();
                return txt.includes('FINALIZAR') || txt.includes('ENVIAR MINUTA') || txt.includes('CRIAR MINUTA');
            });
            botoesFinalizar.forEach(b => {
                b.dataset.oldDisplay = b.style.display;
                b.style.display = 'none';
            });

            const infoLinhasDoc = ocultarLinhasExtrasDocInternacional(doc);
            const alvo = doc.querySelector('.container') || doc.querySelector('main') || doc.getElementById('sel-Origem')?.closest('div[class*="container"]') || doc.body;

            const opcoesCanvas = {
                scale: 2,
                useCORS: true,
                backgroundColor: '#f8fafc',
                logging: false,
                onclone: (clonedDoc) => corrigirInputsCortadosNoClone(clonedDoc)
            };

            if (infoLinhasDoc && infoLinhasDoc.primeiraLinha && alvo) {
                const rectAlvo = alvo.getBoundingClientRect();
                const rectLinha1 = infoLinhasDoc.primeiraLinha.getBoundingClientRect();
                const alturaCorte = (rectLinha1.bottom - rectAlvo.top) + 32;
                if (alturaCorte > 350 && alturaCorte < rectAlvo.height) {
                    opcoesCanvas.height = alturaCorte;
                }
            }

            html2canvas(alvo, opcoesCanvas).then(canvas => {
                restaurarLinhasExtrasDocInternacional(infoLinhasDoc);
                botoesFinalizar.forEach(b => { b.style.display = b.dataset.oldDisplay || ''; });
                painel.style.display = 'flex';
                if (toast) toast.style.display = 'block';

                const dataUrl = canvas.toDataURL('image/jpeg', 0.90);
                GM_setValue('sa_captura_form', {
                    destino: iata,
                    destinoIata: iata,
                    destinoBruto: bruto,
                    imagem: dataUrl,
                    ts: Date.now() + Math.random()
                });
                GM_setValue(`ok_form_${bruto}`, true);

                aguardandoValidacaoForm = true;
                envioFormAutoDisparado = false;
                btnForm.textContent = '✓ 1. Recapturar Formulário';
                btnForm.style.background = '#4c1d95';
                btnForm.style.border = '1px solid #a78bfa';
                setHudStatus(`⏳ Validando formulário (${bruto}) no Gemini...`, '#facc15');
                capturandoAgora = false;

                mostrarToastFlutuante(doc, jaTinha ? `🔄 Formulário (${bruto}) recapturado! Aguardando validação do Gemini...` : `📸 Formulário (${bruto}) enviado! Aguardando validação do Gemini...`, '#8b5cf6');

                // Rola automaticamente e leva o foco da página para o botão "FINALIZAR E ENVIAR MINUTA"
                const btnFinalizarAlvo = botoesFinalizar.find(b => b && b.isConnected && b.offsetParent !== null) || botoesFinalizar[0];
                setTimeout(() => {
                    try {
                        if (btnFinalizarAlvo) {
                            btnFinalizarAlvo.scrollIntoView({ behavior: 'smooth', block: 'center' });
                            btnFinalizarAlvo.focus({ preventScroll: true });
                        } else {
                            const winAlvo = doc.defaultView || window;
                            const maxH = Math.max(doc.documentElement?.scrollHeight || 0, doc.body?.scrollHeight || 0);
                            winAlvo.scrollTo({ top: maxH, behavior: 'smooth' });
                        }
                    } catch (_) {
                        try {
                            if (btnFinalizarAlvo) {
                                btnFinalizarAlvo.scrollIntoView();
                                btnFinalizarAlvo.focus();
                            }
                        } catch (__) {}
                    }
                }, 80);
            }).catch((err) => {
                console.error('Erro html2canvas form:', err);
                restaurarLinhasExtrasDocInternacional(infoLinhasDoc);
                botoesFinalizar.forEach(b => { b.style.display = b.dataset.oldDisplay || ''; });
                painel.style.display = 'flex';
                if (toast) toast.style.display = 'block';
                btnForm.textContent = '1. Capturar Formulário';
                setHudStatus('Erro ao capturar formulário.', '#f87171');
                capturandoAgora = false;
            });
        };

        const btnAwb = doc.createElement('button');
        btnAwb.type = 'button';
        btnAwb.textContent = '2. Capturar AWB';
        btnAwb.style.cssText = 'width:100%;background:#059669;color:#ffffff;border:none;padding:8px 10px;border-radius:8px;cursor:pointer;font-weight:700;font-size:11px;transition:0.15s;box-shadow:0 4px 12px rgba(5,150,105,0.3);';

        btnAwb.onclick = () => {
            if (capturandoAgora) return;
            const modalMsg = doc.getElementById('modal-mensagem');
            const caixaBranca = (modalMsg && (modalMsg.closest('.modal-content') || modalMsg.parentElement)) || doc.querySelector('.modal-content');

            if (!caixaBranca || (caixaBranca.innerText || '').toLowerCase().indexOf('sucesso') === -1) {
                setHudStatus('⚠️ Janela do AWB ainda não está visível.', '#fbbf24');
                mostrarToastFlutuante(doc, '⚠️ A janela de confirmação com o AWB ainda não está visível!', '#e11d48');
                return;
            }

            capturandoAgora = true;
            const { iata, bruto } = obterDestinosAtuais();
            const jaTinha = GM_getValue(`ok_awb_${bruto}`, false);

            let awbLido = '';
            const match = (caixaBranca.innerText || '').match(/(\d{3}[-\s]?\d{8})/);
            if (match) awbLido = match[1].trim();

            painel.style.display = 'none';
            const botoesParaOcultar = caixaBranca.querySelectorAll('button, .btn, a.btn, input[type="button"]');
            botoesParaOcultar.forEach(b => { b.dataset.oldDisplay = b.style.display; b.style.display = 'none'; });

            html2canvas(caixaBranca, { scale: 2, useCORS: true, backgroundColor: '#ffffff', logging: false }).then(canvas => {
                botoesParaOcultar.forEach(b => { b.style.display = b.dataset.oldDisplay || ''; });
                painel.style.display = 'flex';

                const dataUrl = canvas.toDataURL('image/jpeg', 0.92);
                GM_setValue('sa_captura_awb', {
                    destino: iata,
                    destinoIata: iata,
                    destinoBruto: bruto,
                    awb: awbLido,
                    imagem: dataUrl,
                    ts: Date.now() + Math.random()
                });
                GM_setValue(`ok_awb_${bruto}`, true);

                aguardandoValidacaoAwb = true;
                fechamentoAbaDisparado = false;
                btnAwb.textContent = '✓ 2. Recapturar AWB';
                btnAwb.style.background = '#065f46';
                btnAwb.style.border = '1px solid #34d399';
                setHudStatus(`⏳ Validando AWB ${awbLido || ''} no Gemini...`, '#facc15');
                capturandoAgora = false;

                mostrarToastFlutuante(doc, jaTinha ? `🔄 AWB ${awbLido} recapturado! Aguardando validação do Gemini...` : `📸 AWB ${awbLido} enviado! Aguardando validação do Gemini...`, '#10b981');
            }).catch((err) => {
                console.error('Erro html2canvas awb:', err);
                botoesParaOcultar.forEach(b => { b.style.display = b.dataset.oldDisplay || ''; });
                painel.style.display = 'flex';
                setHudStatus('Erro ao capturar AWB.', '#f87171');
                capturandoAgora = false;
            });
        };

        btnMin.onclick = () => {
            const oculto = body.style.display === 'none';
            body.style.display = oculto ? 'flex' : 'none';
            btnMin.textContent = oculto ? '—' : '+';
        };

        const btnAuto = doc.createElement('button');
        btnAuto.type = 'button';
        btnAuto.id = 'sa-latam-autopilot-toggle';
        const atualizarVisualBtnAuto = () => {
            const ativo = isAutopilotAtivo();
            btnAuto.textContent = ativo ? '⚡ Piloto Automático: ON' : '⏸️ Piloto Automático: OFF';
            btnAuto.style.cssText = ativo
                ? 'width:100%;background:rgba(16,185,129,0.16);color:#34d399;border:1px solid rgba(52,211,153,0.45);padding:5px 8px;border-radius:8px;cursor:pointer;font-weight:800;font-size:10.5px;transition:0.15s;'
                : 'width:100%;background:rgba(148,163,184,0.12);color:#94a3b8;border:1px solid rgba(148,163,184,0.3);padding:5px 8px;border-radius:8px;cursor:pointer;font-weight:800;font-size:10.5px;transition:0.15s;';
        };
        atualizarVisualBtnAuto();
        btnAuto.onclick = () => {
            const novoEstado = !isAutopilotAtivo();
            GM_setValue('latam_autopilot_enabled', novoEstado);
            atualizarVisualBtnAuto();
            setHudStatus(novoEstado ? '⚡ Piloto Automático ativado!' : '⏸️ Piloto Automático pausado (modo manual).', novoEstado ? '#4ade80' : '#94a3b8');
        };

        btnFormRef = btnForm;
        btnAwbRef = btnAwb;

        body.appendChild(statusBox);
        body.appendChild(btnAuto);
        body.appendChild(btnForm);
        body.appendChild(btnAwb);
        painel.appendChild(body);
        doc.body.appendChild(painel);
    }

    let excelJaInjetadoNestaAba = false;

    function localizarInputFileExcel(doc) {
        const inputs = Array.from(doc.querySelectorAll('input[type="file"]'));
        if (inputs.length === 1) return inputs[0];
        if (inputs.length > 1) {
            return inputs.find(inp => {
                const accept = (inp.getAttribute('accept') || '').toLowerCase();
                const idNome = ((inp.id || '') + ' ' + (inp.name || '')).toLowerCase();
                const container = inp.closest('div, label, form, section');
                const txt = container ? (container.innerText || '').toUpperCase() : '';
                return accept.includes('xls') || idNome.includes('excel') || txt.includes('DOCUMENTO INTERNACIONAL') || txt.includes('CARREGAR EXCEL');
            }) || inputs[0];
        }
        return null;
    }

    function injetarExcelInternacional(doc, win) {
        if (excelJaInjetadoNestaAba || doc.body?.dataset?.saExcelInjetado === '1') return;
        const pendente = GM_getValue('latam_pending_excel', null);
        if (!pendente || !pendente.b64 || (Date.now() - (pendente.ts || 0) > 180000)) return;

        let inputAlvo = localizarInputFileExcel(doc);
        if (!inputAlvo || inputAlvo.dataset.saExcelInjetado === '1') return;

        try {
            excelJaInjetadoNestaAba = true;
            excelInjetadoTs = Date.now();
            if (doc.body) doc.body.dataset.saExcelInjetado = '1';
            inputAlvo.dataset.saExcelInjetado = '1';
            GM_deleteValue('latam_pending_excel');

            const base64Limpo = pendente.b64.includes(',') ? pendente.b64.split(',')[1] : pendente.b64;
            const arrBin = atob(base64Limpo);
            const len = arrBin.length;
            const bytes = new Uint8Array(len);
            for (let i = 0; i < len; i++) {
                bytes[i] = arrBin.charCodeAt(i);
            }

            const mimeType = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
            const blob = new Blob([bytes], { type: mimeType });
            const nomeFile = pendente.nomeArquivo || `${pendente.destino || 'MINUTA'}.xlsx`;
            const arquivoExcel = new File([blob], nomeFile, { type: mimeType, lastModified: Date.now() });

            const DT = (win && win.DataTransfer) ? win.DataTransfer : DataTransfer;
            const dt = new DT();
            dt.items.add(arquivoExcel);
            inputAlvo.files = dt.files;

            // Dispara APENAS UM evento 'change' nativo (sem chamar inputAlvo.onchange manualmente em seguida)
            const Evt = (win && win.Event) ? win.Event : Event;
            inputAlvo.dispatchEvent(new Evt('change', { bubbles: true }));

            setTimeout(() => removerLinhasDuplicadasDocInternacional(doc), 600);
            setTimeout(() => removerLinhasDuplicadasDocInternacional(doc), 1500);
            setTimeout(() => removerLinhasDuplicadasDocInternacional(doc), 3000);

            mostrarToastFlutuante(doc, `📁 Planilha (${nomeFile}) anexada automaticamente!`, '#059669');
        } catch (err) {
            console.error('[Sistema Aéreo] Erro ao injetar arquivo Excel:', err);
        }
    }

    let inicioPreenchimento = null;
    let concluidoDefinitivo = false;

    setInterval(() => {
        const ctx = obterContexto();
        if (!ctx) return;
        const { doc, win } = ctx;

        injetarPainel(doc);

        // Enquanto o modal da AWB anterior estiver fechando após clicar em "Criar Nova Minuta", aguarda antes de preencher/anexar a próxima
        if (aguardandoFecharModalNovaMinuta) {
            const modalAindaVisivel = modalConfirmacaoAwbVisivel(doc);
            if (modalAindaVisivel) {
                if (Date.now() - tsUltimoCliqueNovaMinuta > 1600) {
                    clicarBotaoCriarNovaMinuta(doc);
                }
                return;
            }
            aguardandoFecharModalNovaMinuta = false;
            resetarEstadoParaNovaMinutaBatch(doc);
            const dadosProx = GM_getValue('latam_autofill_data', null);
            const titleEl = doc.getElementById('sa-latam-hud-title');
            if (titleEl && dadosProx && (dadosProx.destinoBruto || dadosProx.destinoIata)) {
                titleEl.textContent = `📸 Capturas LATAM • ${dadosProx.destinoBruto || dadosProx.destinoIata}`;
            }
        }

        injetarExcelInternacional(doc, win);
        removerLinhasDuplicadasDocInternacional(doc);

        // MONITOR PILOTO AUTOMÁTICO — PASSO 3 (1ª Captura automática após preenchimento + Excel)
        if (isAutopilotAtivo() && !autoCapturaFormDisparada && !capturandoAgora && inicioPreenchimento && btnFormRef) {
            const excelPendenteAgora = GM_getValue('latam_pending_excel', null);
            const temExcelPendenteValido = Boolean(excelPendenteAgora && excelPendenteAgora.b64 && (Date.now() - (excelPendenteAgora.ts || 0) <= 180000));
            if (!temExcelPendenteValido) {
                let prontoParaCapturarForm = false;
                if (excelJaInjetadoNestaAba && excelInjetadoTs > 0) {
                    const linhasDoc = obterLinhasDocInternacionalDom(doc);
                    const tempoDesdeExcel = Date.now() - excelInjetadoTs;
                    if ((linhasDoc.length > 0 && tempoDesdeExcel >= 1100) || tempoDesdeExcel >= 6000) {
                        prontoParaCapturarForm = true;
                    }
                } else if (Date.now() - inicioPreenchimento >= 1800) {
                    prontoParaCapturarForm = true;
                }

                if (prontoParaCapturarForm) {
                    autoCapturaFormDisparada = true;
                    removerLinhasDuplicadasDocInternacional(doc);
                    if (ultimoSetHudStatus) ultimoSetHudStatus('⚡ Piloto Automático: tirando 1ª captura...', '#38bdf8');
                    btnFormRef.click();
                }
            }
        }

        // MONITOR PILOTO AUTOMÁTICO — PASSO 6 (2ª Captura automática assim que o modal da AWB abrir)
        if (isAutopilotAtivo() && !autoCapturaAwbDisparada && !capturandoAgora && btnAwbRef) {
            const modalVisivel = modalConfirmacaoAwbVisivel(doc);
            if (modalVisivel) {
                if (!tsModalAwbDetectado) {
                    tsModalAwbDetectado = Date.now();
                } else if (Date.now() - tsModalAwbDetectado >= 450) {
                    autoCapturaAwbDisparada = true;
                    if (ultimoSetHudStatus) ultimoSetHudStatus('⚡ Piloto Automático: capturando AWB...', '#38bdf8');
                    btnAwbRef.click();
                }
            }
        }

        if (concluidoDefinitivo) return;

        const dados = GM_getValue('latam_autofill_data', null);
        if (!dados || (Date.now() - dados.ts > 180000)) return;

        const sExp = doc.getElementById('sel-Expedidor');
        const sRec = doc.getElementById('sel-Recebedor');
        const sOri = doc.getElementById('sel-Origem');
        const sDes = doc.getElementById('sel-Destino');
        const sCom = doc.getElementById('sel-Commodity');
        const sPro = doc.getElementById('sel-Produto');

        const Evt = (win && win.Event) ? win.Event : Event;

        const garantirSelect = (el, valorAlvo, fnCallback) => {
            if (!el || !valorAlvo || el.options.length <= 1) return false;
            if (el.value !== valorAlvo) {
                el.value = valorAlvo;
                el.dispatchEvent(new Evt('change', { bubbles: true }));
                if (typeof fnCallback === 'function') {
                    try { fnCallback(); } catch (e) {}
                }
            }
            return el.value === valorAlvo;
        };

        const garantirInput = (id, valorAlvo) => {
            const el = doc.getElementById(id);
            if (!el || valorAlvo === undefined || valorAlvo === null) return false;
            if (String(el.value) !== String(valorAlvo)) {
                el.value = valorAlvo;
                el.dispatchEvent(new Evt('input', { bubbles: true }));
                el.dispatchEvent(new Evt('change', { bubbles: true }));
            }
            return true;
        };

        const codigosResolvidos = resolverCodigosPortalLatam(dados.destinoBruto || dados.destinoIata);
        const alvoDes = dados.destinoIata || codigosResolvidos.destino;
        const alvoRec = dados.recebedorIata || codigosResolvidos.recebedor;

        const iataDes = (sDes && sDes.options.length > 1) ? obterOpcaoSelectValida(sDes, alvoDes, dados.destinoBruto) : alvoDes;
        const codRec  = (sRec && sRec.options.length > 1) ? obterOpcaoSelectValida(sRec, alvoRec, dados.destinoBruto) : alvoRec;
        const prodCod = recalcularProduto(dados.produto, iataDes);

        const okExp = garantirSelect(sExp, 'TOMA', () => win.mostrarExpedidor && win.mostrarExpedidor());
        const okRec = garantirSelect(sRec, codRec, () => win.mostrarRecebedor && win.mostrarRecebedor());
        const okOri = garantirSelect(sOri, dados.origem);
        const okDes = garantirSelect(sDes, iataDes);
        const okCom = garantirSelect(sCom, '0519');
        const okPro = garantirSelect(sPro, prodCod);

        garantirInput('inp-qtd', dados.volume || '1');
        garantirInput('inp-peso', dados.peso);
        garantirInput('inp-L', '32');
        garantirInput('inp-H', '28');
        garantirInput('inp-W', '22');

        const ap = doc.getElementById('inp-apolice');
        const sg = doc.getElementById('inp-seguradora');
        if (ap && ap.value !== '') ap.value = '';
        if (sg && sg.value !== '') sg.value = '';

        if (okExp && okRec && okOri && okDes && okCom && okPro) {
            if (!inicioPreenchimento) {
                inicioPreenchimento = Date.now();
                const chaveBruto = dados.destinoBruto || iataDes;
                GM_deleteValue(`ok_form_${chaveBruto}`);
                GM_deleteValue(`ok_awb_${chaveBruto}`);
                mostrarToastFlutuante(doc, '✅ Minuta Preenchida Automaticamente!');
            } else if (Date.now() - inicioPreenchimento > 4000) {
                concluidoDefinitivo = true;
                GM_deleteValue('latam_autofill_data');
            }
        }
    }, 250);
})();