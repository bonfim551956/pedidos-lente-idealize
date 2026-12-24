// Robô de Pedidos de Lente (Óticas Idealize) — aprovado pelo Diego em 16/12/2026 ("pode fazezr").
// Roda na Vercel em São Paulo (a Braslab bloqueia acesso de fora do Brasil). Acordado pelo banco do ADM (pg_cron)
// a cada 5 minutos quando há pedido aprovado na fila; processa 1 pedido por chamada.
// Pega na tela "Pedidos de lente" (banco do ADM) os pedidos APROVADOS pelo diretor, entra no WebPedidos da
// Braslab e preenche o pedido em "Lentes + serviços".
//   • Modo TESTE (padrão): preenche, tira prints de cada aba e NÃO ENVIA. Salva os prints e um relatório no pedido.
//   • Modo ENVIAR: só depois que a tela de confirmação for mapeada e o Diego liberar em Cadastros.
// O log só mostra contagens: nenhum dado de cliente, nenhuma senha.
import { chromium } from 'playwright-core'
import chromiumBin from '@sparticuz/chromium'
// a Vercel roda em Amazon Linux 2023: avisa o pacote do Chromium para extrair as bibliotecas desse sistema
process.env.AWS_LAMBDA_JS_RUNTIME ||= 'nodejs22.x'

const { BRASLAB_LOGIN, BRASLAB_SENHA, HAYTEK_EMAIL, HAYTEK_SENHA } = process.env
const HAYTEK = 'https://www.haytek.com.br'
const ADM_URL = 'https://xxmrdadnchxdsfinvzsp.supabase.co'
const ADM_CHAVE = process.env.ADM_CHAVE || 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Inh4bXJkYWRuY2h4ZHNmaW52enNwIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODM0MzI2NDgsImV4cCI6MjA5OTAwODY0OH0.vq3SGXJjmqJ68rcl-nplayx4L_xhy7VMtOAkbvlsep8'
const BRASLAB = 'https://web.braslaboptical.com.br'
const TEMPO = 30000
const MAX_PEDIDOS = 3          // por chamada, um depois do outro (o carrinho da Braslab é um só)
const LIMITE_NOVO_MS = 130000  // só começa outro pedido se a chamada tem menos de 130 s (a Vercel corta em 300 s)

const espera = (ms) => new Promise((r) => setTimeout(r, ms))
const H = { apikey: ADM_CHAVE, Authorization: `Bearer ${ADM_CHAVE}`, 'Content-Type': 'application/json' }
async function adm(caminho, opc = {}) {
  const r = await fetch(`${ADM_URL}/rest/v1/${caminho}`, { ...opc, headers: { ...H, ...(opc.headers || {}) } })
  if (!r.ok) throw new Error(`ADM ${caminho.split('?')[0]}: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`)
  const t = await r.text(); return t ? JSON.parse(t) : null
}
const patch = (id, corpo, filtro = '') => adm(`pedidos_lente?id=eq.${encodeURIComponent(id)}${filtro}`,
  { method: 'PATCH', headers: { Prefer: 'return=representation' }, body: JSON.stringify(corpo) })

// ---------- regras ----------
const TIPO_COD = { 'MULTIFOCAL': 'M', 'MULTIFOCAL ACABADO': 'A', 'BIFOCAL': 'B', 'VS SURFAÇADO': 'S', 'VISÃO SIMPLES': 'L', 'INTERMEDIÁRIA': 'I' }
const norm = (s) => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/\s+/g, ' ').trim()
const grau = (v) => (v == null || v === '' ? '' : (Number(v) > 0 ? '+' : '') + Number(v).toFixed(2))

function servicoSugerido(p, R) {
  const a = (((p.pdv || {}).lentes || [])[0] || {}).atributos || {}
  const tipo = a.categoria === 'multifocal' ? 'MULTIFOCAL' : 'VISÃO SIMPLES'
  const idx = String(a.indice || ''), trat = String(a.tratamento || '').toUpperCase()
  const r = (R.regras_lente || []).find((x) => x.tipo === tipo && String(x.indice) === idx && String(x.tratamento || '').toUpperCase() === trat)
  if (r && r.servico) return r.servico
  const palavras = R.antirreflexo_identifica || ['AR', 'ANTIRREFLEXO']
  const temAR = trat.split(/\s+/).some((w) => palavras.includes(w)) || palavras.some((w) => w.length > 2 && String(p.lente_pdv || '').toUpperCase().includes(w))
  return temAR ? (R.servico_antirreflexo || 'C.O CLEAN') : ''
}

// ---------- navegador ----------
let navegador, context, page
const rede = []        // requisições que não são GET (para mapear o portal)
const bloqueadas = []
const PERIGO = /(enviar|gravar|salvar|finaliz|confirmar|incluirpedido|novopedido|cadastrarpedido|carrinho|adicionar|addcart|cart)/i
let modoEnvio = false
let liberaCarrinho = false
let pusNoCarrinho = false
let haytekCarrinho = false   // teste do carrinho da Haytek: libera só mexer no carrinho (pôr/tirar, frete, pagamento), nunca fechar pedido
let soLeitura = false     // mapa da Haytek: nada além de GET (e o login) sai do navegador
let lentePedida = null   // tipo e lente que o robô realmente pediu (gravados no pedido para a tela mostrar)

async function abrir() {
  const exe = await chromiumBin.executablePath()   // extrai o Chromium e as bibliotecas em /tmp
  // o pacote só ajusta estes caminhos quando é carregado; aqui garantimos que o Chromium ache as bibliotecas extraídas
  if (!String(process.env.LD_LIBRARY_PATH || '').includes('/tmp/al2023/lib')) process.env.LD_LIBRARY_PATH = ['/tmp/al2023/lib', process.env.LD_LIBRARY_PATH].filter(Boolean).join(':')
  process.env.FONTCONFIG_PATH ||= '/tmp/fonts'
  navegador = await chromium.launch({ executablePath: exe, args: chromiumBin.args, headless: true, env: { ...process.env } })
  context = await navegador.newContext({ locale: 'pt-BR', timezoneId: 'America/Sao_Paulo', viewport: { width: 1366, height: 900 } })
  await context.route('**/*', (route) => {
    const req = route.request(), m = req.method()
    let caminho = ''; try { caminho = new URL(req.url()).pathname } catch {}
    if (m !== 'GET') {
      rede.push(`${m} ${caminho}`)
      if (soLeitura && !/login|auth|signin|entrar|session|token/i.test(caminho)) {
        // Haytek usa GraphQL: deixa passar consultas (query) e só as mutações de login/empresa; qualquer outra mutação é barrada
        const corpo = String(req.postData() || '')
        const muts = [...corpo.matchAll(/mutation\s*([A-Za-z0-9_]*)[^{]*\{\s*([A-Za-z0-9_]+)/g)].map((x) => (x[1] || '') + ':' + x[2])
        // a Haytek faz tudo como "query" (até pôr no carrinho): olha também o nome de cada operação
        const nomesOp = [...corpo.matchAll(/(?:query|mutation)\s+([A-Za-z0-9_]+)/g)].map((x) => x[1]).concat([...corpo.matchAll(/"operationName"\s*:\s*"([^"]+)"/g)].map((x) => x[1]))
        const LEITURA = /^(User|numbersHome|loginJwt|config|Address|newCart|ConfigProduct|ProductPriceWithOptions|FreightGatewayV2|checkoutPrice|CheckoutCondition|GetOrderHistory|GetOrderStatusDetail|Get[A-Z]\w*|List\w*)$/
        const MEXE_CARR = /cart|carrinho/i
        // no teste do carrinho: deixa passar escolher entrega/pagamento/endereço; fechar pedido continua barrado
        const FECHAR = /finish|finaliz|place|createorder|create_order|confirm|submit|purchase|compra|conclu|close|fechar|send|enviar|empenh|generate|gerar/i
        const ETAPA = /freight|frete|shipping|entrega|deliver|address|endereco|payment|pagamento|condition|condicao|price|preco|cart|carrinho|method|metodo|option|opcao/i
        const perigoso = nomesOp.find((n) => !LEITURA.test(n) && (haytekCarrinho ? (FECHAR.test(n) || (!ETAPA.test(n) && /order|pedido|checkout|pay|pagar/i.test(n))) : (/order|pedido|finaliz|checkout|place|confirm|submit|purchase|compra|empenh|pay|pagar/i.test(n) || MEXE_CARR.test(n))))
        if (/graphql/i.test(caminho) && perigoso) { bloqueadas.push(`${m} ${caminho} ${perigoso}`); return route.abort() }
        const FECHA = /order|pedido|finaliz|checkout|place|confirm|submit|purchase|compra|empenh/i
        const CARR = /cart|carrinho|frete|shipping|deliver|entrega|payment|pagamento|address|endereco|coupon|cupom|remove|item/i
        const okMut = (x) => /login|logon|auth|token|refresh|session|company|empresa|switch|select|seleciona/i.test(x) || (haytekCarrinho && CARR.test(x) && !FECHA.test(x))
        const okGql = /graphql/i.test(caminho) && (!muts.length || muts.every(okMut))
        if (!/graphql/i.test(caminho) && haytekCarrinho && /cart|carrinho/i.test(caminho) && !FECHA.test(caminho)) { rede.push(`${m} ${caminho} (carrinho)`); return route.continue() }
        if (okGql) { rede.push(`${m} ${caminho} ${muts.join(',') || 'query'} ${(corpo.match(/"operationName"\s*:\s*"([^"]+)"/) || [])[1] || ''}`); return route.continue() }
        const lixo = /collect|decide|cartographer|observability|metrics|\/mas$/i.test(caminho)   // estatísticas do site: pode barrar
        if (!lixo) bloqueadas.push(`${m} ${caminho} ${muts.join(',')}`)
        return route.abort()
      }
      // no modo TESTE nada que pareça gravar pedido sai do navegador
      if (!modoEnvio && PERIGO.test(caminho) && !/auth|login/i.test(caminho)) {
        // teste das prontas: deixa mexer no carrinho (pôr e tirar), mas nunca finalizar pedido
        const soCarrinho = liberaCarrinho && /(carrinho|cart|adicionar|remov|exclu|limpar)/i.test(caminho) && !/(finaliz|enviar|confirmar|novopedido|cadastrarpedido|incluirpedido|gravarpedido)/i.test(caminho)
        if (!soCarrinho) { bloqueadas.push(`${m} ${caminho}`); return route.abort() }
      }
    }
    return route.continue()
  })
  context.setDefaultTimeout(TEMPO)
  page = await context.newPage()
  page.on('dialog', async (d) => { rede.push('DIALOGO: ' + d.message().slice(0, 160)); await d.dismiss().catch(() => {}) })
}

async function entrar() {
  if (!BRASLAB_LOGIN || !BRASLAB_SENHA) throw new Error('Login da Braslab não configurado (Secrets).')
  await page.goto(`${BRASLAB}/auth/login?acesso=braslab-prod&sistema=otica`, { waitUntil: 'domcontentloaded' })
  if (!new URL(page.url()).pathname.startsWith('/auth')) return
  await page.waitForTimeout(3000)
  const u = page.locator('#usuario, input[name=usuario]').first()
  const achou = await u.waitFor({ timeout: 20000 }).then(() => true).catch(() => false)
  if (!achou) {
    // diagnóstico do login (sem dados de cliente): caminho, título, campos e começo do texto
    const d = await page.evaluate(() => ({ caminho: location.pathname + location.search, titulo: document.title.slice(0, 80),
      campos: [...document.querySelectorAll('input,button')].map((e) => `${e.tagName}:${e.type || ''}:${e.id || e.name || ''}:${e.placeholder || e.innerText || ''}`.slice(0, 80)).slice(0, 20),
      texto: (document.body?.innerText || '').replace(/\s+/g, ' ').slice(0, 400) })).catch(() => ({}))
    console.log('Login Braslab — tela encontrada:', JSON.stringify(d))
    await foto('login')
    throw new Error('Tela de login da Braslab diferente do esperado: ' + JSON.stringify(d).slice(0, 600))
  }
  await u.fill(BRASLAB_LOGIN)
  await page.locator('#senha, input[name=senha]').first().fill(BRASLAB_SENHA)
  await page.locator('form button[type=submit], form button:has-text("ENTRAR"), form input[type=submit]').first().click()
  const ok = await page.waitForURL((x) => !x.pathname.startsWith('/auth'), { timeout: TEMPO }).then(() => true).catch(() => false)
  if (!ok) throw new Error('A Braslab recusou o login do robô.')
}

const prints = []
async function foto(nome) {
  const b = await page.screenshot({ type: 'jpeg', quality: 45, fullPage: false }).catch(() => null)
  if (b) prints.push({ nome, img: 'data:image/jpeg;base64,' + b.toString('base64') })
}
async function aba(nome) {
  const t = page.getByRole('tab', { name: nome })
  if (await t.count()) { await t.first().click().catch(() => {}); await page.waitForTimeout(700) }
}
// inventário dos campos visíveis: id, name, tipo, valor e opções — serve para mapear o formulário
async function inventario() {
  return page.evaluate(() => [...document.querySelectorAll('input,select,textarea')].filter((e) => e.offsetParent || e.tagName === 'SELECT')
    .map((e) => {
      const o = { t: e.tagName.toLowerCase() + (e.type ? ':' + e.type : ''), id: e.id || undefined, n: e.name || undefined }
      if (e.tagName === 'SELECT') { o.v = e.value; o.op = e.options.length; o.ex = [...e.options].slice(0, 4).map((x) => x.value + '=' + x.text.slice(0, 30)) }
      else if (e.type !== 'password') o.v = String(e.value || '').slice(0, 40)
      return o
    }).filter((o) => o.id || o.n).slice(0, 160))
}
const passos = []
const anota = (s) => { passos.push(s); console.log('·', s.replace(/\d{3,}/g, '#')) }

async function preencher(seletor, valor, rotulo) {
  if (valor == null || valor === '') return
  const e = page.locator(seletor).first()
  if (!(await e.count())) { anota(`campo não encontrado: ${rotulo}`); return }
  try { await e.fill(String(valor), { timeout: 5000 }); await e.dispatchEvent('change').catch(() => {}); await e.dispatchEvent('blur').catch(() => {}) }
  catch (x) { anota(`não preencheu ${rotulo}: ${String(x.message).slice(0, 80)}`) }
}
// selects com select2: muda pelo jQuery (dispara o onchange do portal); sem jQuery usa selectOption
async function escolher(id, valor, rotulo) {
  const ok = await page.evaluate(({ id, valor }) => {
    const el = document.getElementById(id); if (!el) return 'sem campo'
    const n = (s) => String(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().trim()
    const opt = [...el.options].find((o) => o.value === String(valor)) || [...el.options].find((o) => n(o.text).startsWith(n(valor)))
    if (!opt) return 'sem opção (' + [...el.options].slice(0, 6).map((o) => o.value + '=' + o.text.slice(0, 15)).join('|') + ')'
    if (window.jQuery) window.jQuery(el).val(opt.value).trigger('change')
    else { el.value = opt.value; el.dispatchEvent(new Event('change', { bubbles: true })) }
    return 'ok'
  }, { id, valor }).catch((x) => 'erro ' + x.message)
  anota(`${rotulo}: ${ok}`)
  return ok === 'ok'
}
// espera a lista de produtos carregar e escolhe o produto pelo nome
async function escolherProduto(id, nome) {
  const alvo = norm(nome)
  const achou = await page.waitForFunction(({ id }) => { const el = document.getElementById(id); return el && el.options.length > 1 }, { id }, { timeout: 25000 }).then(() => true).catch(() => false)
  if (!achou) { anota(`lista de produtos ${id} não carregou`); return false }
  const r = await page.evaluate(({ id, alvo }) => {
    const n = (s) => String(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/\s+/g, ' ').trim()
    const el = document.getElementById(id), ops = [...el.options]
    const o = ops.find((x) => n(x.text) === alvo) || ops.find((x) => n(x.text).startsWith(alvo)) || ops.find((x) => n(x.text).includes(alvo))
    if (!o) return { ok: false, total: ops.length, ex: ops.slice(1, 6).map((x) => x.text.slice(0, 40)) }
    if (window.jQuery) window.jQuery(el).val(o.value).trigger('change'); else { el.value = o.value; el.dispatchEvent(new Event('change', { bubbles: true })) }
    return { ok: true, texto: o.text }
  }, { id, alvo })
  anota(`produto ${id}: ${r.ok ? 'escolhido ' + r.texto : 'NÃO achado entre ' + r.total + ' (ex.: ' + (r.ex || []).join(' | ') + ')'}`)
  return r.ok
}

// estado dos campos de lente (tipo, código e linha) dos dois olhos
async function estadoLentes() {
  return page.evaluate(() => ['OD', 'OE'].map((o) => { const g = (id) => document.getElementById(id); const l = g('linha' + o)
    return `${o} tipo=${g('tipo' + o)?.value || ''} cod=${g('codigo' + o)?.value || ''} linha=${l?.value || ''}(${l?.options.length || 0} opções)` }).join(' · ')).catch((x) => 'erro ' + x.message)
}
// fecha o aviso do portal (SweetAlert), anotando o texto dele
async function fecharAlerta(onde) {
  const t = await page.evaluate(() => { const m = document.querySelector('.swal2-popup, .swal-modal, .sweet-alert'); return m && m.offsetParent !== null ? m.innerText.replace(/\s+/g, ' ').slice(0, 200) : '' }).catch(() => '')
  if (t) { anota(`aviso do portal (${onde}): ${t}`); await page.locator('.swal2-confirm, .swal-button, .confirm').first().click({ timeout: 3000 }).catch(() => {}); await page.waitForTimeout(500) }
}

// ---------- LENTES PRONTAS (visão simples e multifocal sem cilíndrico) ----------
// Escolhe a regra de pronta para o pedido (Cadastros → regras "prontas"); null = não vai por pronta
function escolherPronta(p, R) {
  const a = (((p.pdv || {}).lentes || [])[0] || {}).atributos || {}
  const trat = String(a.tratamento || '').toUpperCase(), idx = String(a.indice || '')
  const semCil = (p.receita || []).every((x) => !Number(x.cil))
  const tipo = a.categoria === 'multifocal' ? (semCil ? 'MULTIFOCAL SEM CILÍNDRICO' : null) : 'VISÃO SIMPLES'
  if (!tipo) return null
  // armação que exige poli 1.59 (Cadastros → grau e armação) não vai por pronta
  const poli = ((R.grau_armacao || {}).armacao_poli || []).map(norm)
  if (p.arm_tipo && poli.includes(norm(p.arm_tipo))) return null
  return (R.prontas || []).find((r) => r.tipo === tipo && String(r.tratamento || '').toUpperCase() === trat && (!r.indice || String(r.indice) === idx)) || null
}
// grau de cada olho para a pronta. Visão simples: a OS do PDV diz se é para LONGE ou PERTO (visao_simples_para).
// PERTO usa o esférico de perto; LONGE o de longe. Cilíndrico sempre negativo (transposição).
function grausPronta(p, multifocal) {
  const rx = p.receita || []
  const para = String((p.pdv || {}).visao_simples_para || '').toUpperCase()
  const semLonge = rx.every((x) => x.esf == null && !Number(x.cil))
  const perto = !multifocal && (para === 'PERTO' || (!para && semLonge && rx.some((x) => x.esf_perto != null || Number(x.ad))))
  return ['OD', 'OE'].map((o) => {
    const x = rx.find((y) => y.olho === o) || {}
    let esf = Number(x.esf || 0), cil = Number(x.cil || 0)
    if (perto) esf = x.esf_perto != null && x.esf_perto !== '' ? Number(x.esf_perto) : Number(x.esf || 0) + Number(x.ad || 0)
    if (cil > 0) { esf = esf + cil; cil = -cil }
    return { olho: o, esf: Math.round(esf * 100) / 100, cil: Math.round(cil * 100) / 100, ad: multifocal ? Number(x.ad || 0) : null, perto }
  })
}
// versão da lente para cilíndrico alto: "... ACIMA DE 200", "... CIL. ACIMA 2.00", "... CIL. ACIMA 4.00"
function varianteCil(base, nomes, cilMax) {
  const b = norm(base)
  const lim = (n) => { const r = n.slice(b.length).trim(); const m = r.match(/^(CIL\.?\s*)?ACIMA\s*(DE\s*)?(\d)[.,]?(\d\d)$/); return m ? Number(m[3] + '.' + m[4]) : null }
  const ops = [...new Set(nomes.map(norm))].filter((n) => n.startsWith(b + ' ')).map((n) => ({ n, lim: lim(n) })).filter((x) => x.lim != null && cilMax > x.lim)
  ops.sort((a, c) => c.lim - a.lim)
  return ops[0] ? ops[0].n : null
}
async function fazerPronta(p, R, regra) {
  // prontas ainda em teste: só consulta e mexe no carrinho; nunca finaliza pedido
  // envio de verdade só com os dois ligados: robo_modo = ENVIAR e prontas_modo = ENVIAR
  const envioAntes = modoEnvio; modoEnvio = envioAntes && String(R.prontas_modo || 'TESTE').toUpperCase() === 'ENVIAR'; liberaCarrinho = true
  pusNoCarrinho = false
  try { return await fazerProntaTeste(p, R, regra) }
  catch (e) {
    // se o robô já tinha posto algo no carrinho, tira antes de sair
    if (pusNoCarrinho) { const ok = await esvaziarCarrinho('depois do erro').catch(() => false); await foto('carrinho depois do erro'); if (!ok) e.message = 'CARRINHO DA BRASLAB FICOU COM ITENS DO TESTE — esvazie no portal. ' + e.message }
    throw e
  } finally { modoEnvio = envioAntes; liberaCarrinho = false }
}
const txt = async (n) => (await page.locator('body').innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, n)
// lê "QTDE. DE ITENS" do carrinho no topo
async function qtdCarrinho() {
  const t = await txt(4000); const m = t.match(/QTDE\.? DE ITENS\s+([\d.,]+)/i)
  if (!m) { anota('não consegui ler a quantidade do carrinho'); return -1 }
  return Number(m[1].replace(/\./g, '').replace(',', '.'))
}
// html enxuto de um pedaço da tela (para mapear)
async function htmlDe(seletor, n = 2500) {
  return page.evaluate(({ seletor, n }) => { const e = document.querySelector(seletor); if (!e) return ''
    return e.outerHTML.replace(/\s(style|class)="[^"]*"/g, '').replace(/<svg[\s\S]*?<\/svg>/g, '<svg/>').replace(/\s+/g, ' ').slice(0, n) }, { seletor, n }).catch(() => '')
}
// abre a tela do pedido de prontas (/gravarAtacado) pelo carrinho do topo
async function abrirFinalizar() {
  if (new URL(page.url()).pathname === '/gravarAtacado') return true
  const v = page.getByText(/VISUALIZAR PEDIDO/i).first()
  if (await v.count()) { await v.evaluate((e) => e.click()).catch(() => {}); await page.waitForTimeout(4000) }
  if (new URL(page.url()).pathname !== '/gravarAtacado') {
    // o carrinho do topo às vezes demora a atualizar e o botão não aparece: abre a tela de finalizar direto
    anota('botão VISUALIZAR PEDIDO não achado/sem efeito: abrindo /gravarAtacado direto')
    await page.goto(new URL('/gravarAtacado', page.url()).href, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {})
    await page.waitForTimeout(3000)
  }
  await page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {})
  return new URL(page.url()).pathname === '/gravarAtacado'
}
// itens da tela de finalizar: html da tabela e os controles de cada linha
async function itensFinalizar() {
  return page.evaluate(() => {
    const t = [...document.querySelectorAll('table')].find((x) => /C[ÓO]DIGO/i.test(x.innerText) && /PRODUTO/i.test(x.innerText))
    if (!t) return { html: '', linhas: [] }
    const limpo = (h) => h.replace(/\s(style)="[^"]*"/g, '').replace(/<svg[\s\S]*?<\/svg>/g, '<svg/>').replace(/\s+/g, ' ')
    const linhas = [...t.querySelectorAll('tbody tr')].filter((tr) => tr.querySelector('td')).map((tr) => tr.innerText.replace(/\s+/g, ' ').trim().slice(0, 100))
    return { html: limpo(t.outerHTML).slice(0, 3000), linhas }
  }).catch(() => ({ html: '', linhas: [] }))
}
// tira tudo do carrinho da loja (só itens que o robô pôs, ou com autorização no Cadastros)
async function esvaziarCarrinho(onde) {
  for (let i = 0; i < 8; i++) {
    const q = await qtdCarrinho()
    if (q === 0) { anota(`carrinho (${onde}): vazio`); return true }
    if (!(await abrirFinalizar())) return false
    const it = await itensFinalizar()
    if (i === 0) anota(`carrinho (${onde}) itens: ${it.linhas.join(' | ')} · html ${it.html}`)
    const r = await page.evaluate(() => {
      const t = [...document.querySelectorAll('table')].find((x) => /C[ÓO]DIGO/i.test(x.innerText) && /PRODUTO/i.test(x.innerText))
      const raiz = t || document
      const cands = [...raiz.querySelectorAll('a,button,i,img,span,[onclick]')].filter((e) => e.offsetParent !== null)
      const sinal = (e) => [e.textContent, e.title, e.getAttribute('aria-label'), e.className, e.getAttribute('onclick'), e.getAttribute('src'), e.getAttribute('href')].join(' ')
      const el = cands.find((e) => /remov|exclu|delet|lixeira|trash|lixo|apagar/i.test(sinal(e)))
      if (!el) return 'nenhum controle de remover · ' + cands.slice(0, 12).map((e) => e.tagName + ':' + sinal(e).replace(/\s+/g, ' ').trim().slice(0, 60)).join(' || ')
      const c = el.closest('a,button,[onclick]') || el; c.click(); return 'cliquei ' + sinal(c).replace(/\s+/g, ' ').trim().slice(0, 80)
    }).catch((x) => 'erro ' + x.message)
    anota(`remover (${onde}): ${r}`)
    if (/nenhum controle|erro/.test(r)) return false
    await page.waitForTimeout(2000)
    // confirma a remoção no aviso do portal
    const sw = await page.evaluate(() => { const m = document.querySelector('.swal2-popup, .swal-modal, .sweet-alert'); return m && m.offsetParent !== null ? m.innerText.replace(/\s+/g, ' ').slice(0, 200) : '' }).catch(() => '')
    if (sw) { anota('aviso ao remover: ' + sw); await page.locator('.swal2-confirm, .swal-button--confirm, .confirm').first().click({ timeout: 3000 }).catch(() => {}) }
    await page.waitForTimeout(3000); await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {})
  }
  const q = await qtdCarrinho(); anota(`carrinho (${onde}) depois de esvaziar: ${q}`); return q === 0
}
async function fazerProntaTeste(p, R, regra) {
  const multifocal = regra.tipo !== 'VISÃO SIMPLES'
  const graus = grausPronta(p, multifocal)
  const cilMax = Math.max(...graus.map((g) => Math.abs(g.cil)))
  const para = (p.pdv || {}).visao_simples_para
  anota(`LENTES PRONTAS · regra ${regra.tipo} ${regra.indice || ''} ${regra.tratamento} → ${regra.produto} · modo ${String(R.prontas_modo || 'TESTE')}${para ? ' · OS do PDV: visão simples para ' + para : ''}`)
  anota('graus: ' + graus.map((g) => `${g.olho} esf ${grau(g.esf)} cil ${grau(g.cil)}${g.ad ? ' ad ' + grau(g.ad) : ''}`).join(' · ') + (graus[0].perto ? ' (PERTO)' : ' (LONGE)'))
  await entrar()
  const existente = await consultarPorOC(p.oc)
  if (existente) anota('ATENÇÃO: já existe pedido na Braslab com esta OS')
  if (existente && modoEnvio) return { situacao: 'ENVIADO', pedido: existente, jaExistia: true, relatorio: { passos: [...passos], aviso: 'já existia pedido na Braslab com esta ordem de compra; não foi feito outro' } }
  await page.goto(`${BRASLAB}/`, { waitUntil: 'domcontentloaded' })
  await page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {})
  const qIni = await qtdCarrinho()
  anota(`carrinho da loja antes de começar: ${qIni}`)
  // carrinho com itens: apaga tudo antes (evita pedido duplicado); os itens apagados ficam anotados no relatório
  if (qIni) { if (!(await esvaziarCarrinho('antes de começar'))) throw new Error('O carrinho da Braslab tinha itens e não consegui esvaziar. Esvazie no portal.'); await page.goto(`${BRASLAB}/`, { waitUntil: 'domcontentloaded' }); await page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {}) }
  const abrirProntas = async () => {
    const menu = page.locator('a', { hasText: /^\s*Lentes\s*prontas/i }).first()
    if (await menu.count()) { await menu.evaluate((el) => el.click()).catch(() => {}); await page.waitForTimeout(4000) }
    else anota('menu Lentes prontas não encontrado')
    await page.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {})
  }
  await abrirProntas()
  const urlProntas = page.url()   // endereço da tela de Lentes prontas, para voltar direto no segundo olho
  // o portal lembra o último tipo/favoritos escolhidos por quem usou: acerta antes de buscar
  await prepararProntas(multifocal ? 'MULTIFOCAL ACABADO' : 'VISÃO SIMPLES', false)
  await foto('P1 Lentes prontas')
  const busca = page.locator('#consultaItem, input[type=search], input[placeholder*="esquis" i], input[placeholder*="usca" i], input[placeholder*="roduto" i]').first()
  const termo = regra.produto
  if (await busca.count()) { await busca.fill(termo).catch(() => {}); await busca.press('Enter').catch(() => {}); await page.waitForTimeout(4000); anota('buscou: ' + termo) }
  else anota('campo de busca não encontrado na tela de prontas')
  const nomes = await page.evaluate(() => [...document.querySelectorAll('a,button,div,span,h5,h6,p')].filter((e) => e.offsetParent && e.childElementCount === 0 && /C\.?O\.?|MULTI/i.test(e.textContent || '')).map((e) => e.textContent.replace(/\s+/g, ' ').trim()).filter((t) => t.length > 3 && t.length < 90)).catch(() => [])
  anota('produtos na tela: ' + [...new Set(nomes)].join(' | '))
  // lente de cada olho: a versão "CIL ACIMA DE 2.00" só no olho com cilíndrico acima de 2,00 (o outro olho usa a normal)
  // regras em Cadastros → Cilíndrico alto (robo_regras.cil_alto): [{ base, acima, produto }]
  const regrasCil = Array.isArray(R.cil_alto) ? R.cil_alto : []
  let base = norm(regra.produto)
  const inv = regrasCil.find((x) => norm(x.produto) === base)
  if (inv) { base = norm(inv.base); anota(`escolhida a lente de cilíndrico alto; olho a olho a partir da normal ${base}`) }
  const produtoDoOlho = (g) => {
    if (multifocal) return base
    const c = Math.abs(g.cil)
    const r = regrasCil.filter((x) => norm(x.base) === base && c > Number(x.acima)).sort((a, b) => Number(b.acima) - Number(a.acima))[0]
    if (r) return norm(r.produto)
    if (c <= 2) return base
    const v = varianteCil(base, nomes, c)
    if (!v) throw new Error(`Cilíndrico ${grau(g.cil)} (${g.olho}): falta a regra de cilíndrico alto para ${base} em Cadastros → Cilíndrico alto. Nada foi pedido.`)
    anota(`${g.olho}: sem regra cadastrada para ${base}; usou pelo nome ${v}`)
    return v
  }
  graus.forEach((g) => { g.produto = produtoDoOlho(g); if (g.produto !== base) anota(`${g.olho}: cilíndrico ${grau(g.cil)} acima de -2,00 → usa ${g.produto}`) })
  lentePedida = { braslab_tipo: multifocal ? 'MULTIFOCAL ACABADO' : 'VISÃO SIMPLES', braslab_produto: [...new Set(graus.map((g) => g.produto))].join(' + ') }
  let aberto = null
  const abrirProduto = async (produto) => {
    if (aberto === produto) return
    if (aberto) {   // outro produto já aberto: volta para Lentes prontas e busca de novo
      // fecha o aviso "Itens adicionados ao carrinho" e recomeça do início do portal (o carrinho fica guardado)
      await page.getByText(/Continuar Comprando/i).first().click({ timeout: 3000 }).catch(() => {})
      await page.goto(urlProntas, { waitUntil: 'domcontentloaded' }).catch(() => {}); await page.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {}); await page.waitForTimeout(3000)
      let tem = await page.evaluate(() => [...document.querySelectorAll('select')].some((s) => [...s.options].some((o) => /MULTIFOCAL ACABADO/i.test(o.text)))).catch(() => false)
      if (!tem) { await abrirProntas(); tem = await page.evaluate(() => [...document.querySelectorAll('select')].some((s) => [...s.options].some((o) => /MULTIFOCAL ACABADO/i.test(o.text)))).catch(() => false) }
      await prepararProntas(multifocal ? 'MULTIFOCAL ACABADO' : 'VISÃO SIMPLES', false)
      anota(`reabriu Lentes prontas para ${produto}: ${new URL(urlProntas).pathname} → ${new URL(page.url()).pathname} · tela ok=${tem} · carrinho ${await qtdCarrinho()}`)
      const b2 = page.locator('#consultaItem, input[type=search], input[placeholder*="esquis" i], input[placeholder*="usca" i], input[placeholder*="roduto" i]').first()
      if (await b2.count()) { await b2.fill(termo).catch(() => {}); await b2.press('Enter').catch(() => {}); await page.waitForTimeout(4000) }
    }
    const clicar = () => page.evaluate((alvo) => {
      const n = (s) => String(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/\s+/g, ' ').trim()
      const el = [...document.querySelectorAll('a,button,div,h5,h6,span,p')].filter((e) => e.offsetParent && n(e.textContent) === alvo)[0]
      if (!el) return 'não achei "' + alvo + '"'
      const c = el.closest('a,button,[onclick],.card') || el; c.click(); return 'ok'
    }, produto).catch((x) => 'erro ' + x.message)
    let abriu = await clicar()
    if (abriu !== 'ok') {   // não estava na lista da busca: busca pelo nome da própria lente
      const b3 = page.locator('#consultaItem, input[type=search], input[placeholder*="esquis" i], input[placeholder*="usca" i], input[placeholder*="roduto" i]').first()
      if (await b3.count()) { await b3.fill(produto).catch(() => {}); await b3.press('Enter').catch(() => {}); await page.waitForTimeout(4000) }
      abriu = await clicar()
    }
    anota(`abrir ${produto}: ${abriu}`)
    if (abriu !== 'ok') throw new Error(`Produto ${produto} não encontrado nas Lentes prontas.`)
    await page.waitForTimeout(4000); await page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {})
    anota('tela do produto: ' + new URL(page.url()).pathname)
    aberto = produto
  }
  await abrirProduto(graus[0].produto)
  // um par: mesmo grau nos dois olhos = 1 linha com 1,00 PR; graus diferentes = 0,50 PR em cada
  const iguais = graus[0].esf === graus[1].esf && graus[0].cil === graus[1].cil && graus[0].ad === graus[1].ad && graus[0].produto === graus[1].produto
  // multifocal acabado: precisa do campo de adição na tela; sem ele não põe nada no carrinho
  let campoAd = null, campoEsfMf = null
  if (multifocal) {
    campoAd = await page.evaluate(() => { const l = [...document.querySelectorAll('label,p,span,div')].find((x) => x.childElementCount === 0 && /^\s*adi[cç][aã]o\s*$/i.test(x.textContent)); const box = l && (l.closest('div')?.parentElement || l.parentElement); const i = (l && l.htmlFor && document.getElementById(l.htmlFor)) || (box && box.querySelector('input,select')); return i && i.id ? '#' + i.id : null }).catch(() => null)
    const inv = await inventario()
    anota('tela do multifocal acabado: campo adição=' + campoAd + ' · campos ' + JSON.stringify(inv.filter((x) => /Pedido/i.test(x.id || '')).slice(0, 10)))
    await foto('P2 Multifocal acabado')
    if (!campoAd) throw new Error('Tela do multifocal acabado sem campo de adição reconhecido — o robô não pediu. Mostre ao Claude para mapear.')
    campoEsfMf = await page.evaluate(() => {
      if (document.getElementById('PedidoAtacado_Esferico')) return '#PedidoAtacado_Esferico'
      if (document.getElementById('Grau')) return '#Grau'   // tela /mapaunico do multifocal acabado: campo "Grau" (longe)
      const l = [...document.querySelectorAll('label,p,span,div,strong')].find((x) => x.childElementCount === 0 && /^\s*(esf[eé]rico|longe|grau( de)? longe|l\/g|esf\.?)\s*$/i.test(x.textContent))
      const box = l && (l.closest('div')?.parentElement || l.parentElement)
      const i = (l && l.htmlFor && document.getElementById(l.htmlFor)) || (box && box.querySelector('input,select'))
      return i && i.id ? '#' + i.id : null
    }).catch(() => null)
    anota('multifocal acabado: campo do grau de longe=' + campoEsfMf + ' · todos os campos ' + JSON.stringify(inv.filter((x) => x.id && x.vis !== false).map((x) => x.id).slice(0, 40)))
    if (!campoEsfMf) throw new Error('Tela do multifocal acabado sem campo de esférico/longe reconhecido — o robô não pediu nada. Mostre ao Claude para mapear.')
  }
  const lotes = iguais ? [{ olhos: 'OD+OE', g: graus[0], qtd: 1, produto: graus[0].produto }] : graus.map((g) => ({ olhos: g.olho, g, qtd: 0.5, produto: g.produto }))
  let k = 0
  for (const l of lotes) {
    k++
    if (l.produto && l.produto !== aberto) await abrirProduto(l.produto)
    await preencher(campoEsfMf || '#PedidoAtacado_Esferico', grau(l.g.esf), 'esférico')
    await preencher('#PedidoAtacado_Cilindrico', l.g.cil ? grau(l.g.cil) : '', 'cilíndrico')
    if (!l.g.cil) await page.locator('#PedidoAtacado_Cilindrico').fill('').catch(() => {})
    if (campoAd) await preencher(campoAd, grau(l.g.ad), 'adição')
    const pesq = page.getByText(/PESQUISAR PRODUTOS/i).first()
    await pesq.click().catch(() => {}); await page.waitForTimeout(5000)
    // bloco "Resultado da Pesquisa": acha o container, mostra o html e marca o item
    const r = await page.evaluate(({ qtd, olhos, esf, ad }) => {
      const vis = (e) => e.offsetParent !== null
      const tit = [...document.querySelectorAll('h1,h2,h3,h4,h5,h6,div,span,p,label,strong')].filter(vis).find((e) => e.childElementCount === 0 && /Resultado da Pesquisa/i.test(e.textContent))
      if (!tit) return { ok: false, msg: 'título Resultado da Pesquisa não achado' }
      let box = tit; while (box && !(/DESCRI/i.test(box.innerText) && box.querySelectorAll('input').length > 1)) box = box.parentElement
      if (!box) return { ok: false, msg: 'container do resultado não achado' }
      const limpo = (h) => h.replace(/\s(style|class)="[^"]*"/g, '').replace(/<svg[\s\S]*?<\/svg>/g, '<svg/>').replace(/\s+/g, ' ')
      const html = limpo(box.outerHTML).slice(0, 4000)
      const cks = [...box.querySelectorAll('input[type=checkbox]')].filter((c) => !/todos/i.test((c.closest('label,div,th,td')?.innerText || '') + c.id + c.name))
      const itens = cks.map((c) => { const q0 = document.getElementById(c.id.replace(/_checkbox$/, '')); return { c, lin: null, txt: q0 ? q0.name.split('|').pop() : c.name } })
      // multifocal acabado: um item por olho ("... O/D" e "... O/E", 0,50 PR cada); confere longe e adição do item
      const olhoDe = (t) => (/O\/D\s*$/i.test(t) ? 'OD' : /O\/E\s*$/i.test(t) ? 'OE' : null)
      const porOlho = itens.length && itens.every((x) => olhoDe(x.txt))
      let escolha, qtdItem = qtd
      if (porOlho) {
        const quero = olhos === 'OD+OE' ? ['OD', 'OE'] : [olhos]
        escolha = itens.filter((x) => quero.includes(olhoDe(x.txt)))
        if (escolha.length !== quero.length) return { ok: false, msg: `resultado sem o item de ${quero.join(' e ')}: ` + itens.map((x) => x.txt).join(' | '), html }
        qtdItem = 0.5
        const num = (m) => (m ? Number(m[1].replace(',', '.')) : null)
        for (const x of escolha) {
          const lg = num(x.txt.match(/L\/G\s*([+-]?\d+,\d+)/i)), a = num(x.txt.match(/\bA\s*([+-]?\d+,\d+)/))
          if (lg == null || Math.abs(lg - esf) > 0.001 || (ad != null && a != null && Math.abs(a - ad) > 0.001)) return { ok: false, msg: `item com grau diferente do pedido (longe ${esf}, adição ${ad}): ${x.txt}`, html }
        }
      } else {
        if (itens.length !== 1) return { ok: false, msg: `resultado com ${itens.length} itens: ` + itens.map((x) => x.txt).join(' | '), html }
        escolha = [itens[0]]
      }
      const v = qtdItem.toFixed(2).replace('.', ',')
      const feitos = escolha.map((it) => {
        if (!it.c.checked) it.c.click()
        const q = document.getElementById(it.c.id.replace(/_checkbox$/, '')) || [...(it.lin || box).querySelectorAll('input')].find((x) => x.type !== 'checkbox' && x.type !== 'hidden' && vis(x))
        if (q) { q.focus(); q.value = v; ['input', 'change', 'keyup', 'blur'].forEach((ev) => q.dispatchEvent(new Event(ev, { bubbles: true }))) }
        return { desc: it.txt, marcado: it.c.checked, qtdCampo: q ? (q.id || q.name || 'sem id') + '=' + q.value : 'sem campo de qtde' }
      })
      return { ok: true, desc: feitos.map((f) => f.desc).join(' + '), itens: feitos, html }
    }, { qtd: l.qtd, olhos: l.olhos, esf: l.g.esf, ad: l.g.ad ?? null }).catch((x) => ({ ok: false, msg: 'erro ' + x.message }))
    anota(`${l.olhos}: resultado (html) ${r.html || ''}`); delete r.html
    anota(`${l.olhos}: linha ${JSON.stringify(r)}`)
    await foto(`P${2 + k} Resultado ${l.olhos}`)
    if (!r.ok) throw new Error(`Lente pronta ${l.olhos} ${grau(l.g.esf)} ${grau(l.g.cil)}: ${r.msg}`)
    // botão de colocar no carrinho
    const botoes = await page.evaluate(() => [...document.querySelectorAll('button,a,input[type=button],input[type=submit]')].filter((e) => e.offsetParent).map((e) => (e.innerText || e.value || '').replace(/\s+/g, ' ').trim()).filter((t) => t && t.length < 40)).catch(() => [])
    anota('botões na tela: ' + [...new Set(botoes)].join(' | '))
    const add = page.locator('button,a,input[type=button],input[type=submit]').filter({ hasText: /adicionar|carrinho|incluir/i }).filter({ hasNotText: /finaliz|enviar|seu carrinho/i }).first()
    if (!(await add.count())) throw new Error('Botão de adicionar ao carrinho não encontrado (ver "botões na tela").')
    anota('clica: ' + (await add.innerText().catch(() => '')).replace(/\s+/g, ' ').trim())
    pusNoCarrinho = true
    await add.click().catch(() => add.evaluate((e) => e.click()))
    await page.waitForTimeout(4000)
    const aviso = await page.evaluate(() => { const m = document.querySelector('.swal2-popup, .swal-modal, .sweet-alert'); return m && m.offsetParent !== null ? m.innerText.replace(/\s+/g, ' ').slice(0, 200) : '' }).catch(() => '')
    anota('aviso ao adicionar: ' + aviso)
    // fecha o aviso em "Continuar Comprando" (não vai para finalizar aqui)
    await page.locator('.swal2-cancel, .swal2-deny, button:has-text("Continuar Comprando")').first().click({ timeout: 3000 }).catch(() => {})
    await page.waitForTimeout(2000)
    anota(`carrinho depois de ${l.olhos}: ${await qtdCarrinho()}`)
  }
  await foto('P5 Carrinho com o par')
  // abre o carrinho e mapeia a finalização, SEM finalizar
  const qFim = await qtdCarrinho()
  anota(`quantidade no carrinho: ${qFim} (esperado 1,00 = 1 par)`)
  await abrirFinalizar()
  const itF = await itensFinalizar()
  anota('tela de finalizar: ' + new URL(page.url()).pathname + ' · itens: ' + itF.linhas.join(' | '))
  // preenche a ordem de compra só para o print (o robô NÃO clica em ENVIAR PEDIDO no teste)
  await preencher('#oc', p.oc, 'ordem de compra')
  await foto(modoEnvio ? 'P6 Tela de finalizar' : 'P6 Tela do carrinho (sem finalizar)')
  if (modoEnvio) {
    // confere que no carrinho só está o par deste pedido antes de enviar
    const qtdTotal = lotes.reduce((a, l) => a + l.qtd, 0)
    if (qFim !== qtdTotal) { const ok = await esvaziarCarrinho('quantidade diferente'); pusNoCarrinho = !ok; throw new Error(`Carrinho com ${qFim} e o pedido pede ${qtdTotal}. Não enviei${ok ? ' (carrinho esvaziado)' : ''}.`) }
    const oc = await page.locator('#oc').inputValue().catch(() => '')
    if (String(oc).trim() !== String(p.oc)) throw new Error(`Ordem de compra na tela (${oc}) diferente de ${p.oc}. Não enviei.`)
    const texto = await enviarPedido()
    const doTexto = (texto.match(/ID do pedido\s*:?\s*(\d{5,})/i) || texto.match(/pedido[^0-9]{0,40}(\d{5,})/i) || [])[1] || null
    const daConsulta = await consultarPorOC(p.oc)
    const numero = daConsulta || doTexto
    pusNoCarrinho = false
    const relatorio = { passos: [...passos], rede: [...rede], textoEnvio: texto.slice(0, 1500) }
    if (!numero) throw Object.assign(new Error('Cliquei em ENVIAR PEDIDO (lente pronta) mas não achei o número. CONFIRA NO PORTAL antes de colocar na fila de novo.'), { relatorio })
    return { situacao: 'ENVIADO', pedido: numero, relatorio }
  }
  const invCar = await inventario()
  const botoesCar = await page.evaluate(() => [...document.querySelectorAll('button,a,input[type=button],input[type=submit]')].filter((e) => e.offsetParent).map((e) => (e.innerText || e.value || '').replace(/\s+/g, ' ').trim()).filter((t) => t && t.length < 40)).catch(() => [])
  anota('botões no carrinho: ' + [...new Set(botoesCar)].join(' | '))
  const vazio = await esvaziarCarrinho('fim do teste')
  await foto('P7 Carrinho esvaziado')
  if (!vazio) throw Object.assign(new Error('ATENÇÃO: o robô pôs o par no carrinho da Braslab e NÃO conseguiu esvaziar. Esvazie no portal.'), { relatorio: { passos } })
  return { situacao: 'SIMULADO', relatorio: { passos: [...passos], rede: [...rede], bloqueadas: [...bloqueadas], campos: { carrinho: invCar } } }
}

// procura na Consulta rápida da Braslab um pedido com esta ordem de compra (nº da OS); devolve o ID do pedido ou null
async function consultarPorOC(oc) {
  await page.goto(`${BRASLAB}/consultarapida?id=${encodeURIComponent(oc)}`, { waitUntil: 'domcontentloaded' })
  const r = await page.waitForFunction(() => {
    const t = document.body?.innerText || ''
    if (/Nenhum pedido encontrado|Pedido n[aã]o encontrado/i.test(t)) return 'nao'
    const m = t.match(/ID do Pedido\s+(\d+)/); return m ? m[1] : false
  }, null, { timeout: 30000 }).then((h) => h.jsonValue()).catch(() => null)
  if (r === null) { anota(`consulta da OC ${oc}: sem resposta — ${new URL(page.url()).pathname} · ` + (await page.locator('body').innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, 500)); await foto('consulta OC'); return null }
  if (r === 'nao') { anota(`consulta da OC ${oc}: nenhum pedido na Braslab`); return null }
  const texto = (await page.locator('body').innerText().catch(() => '')).replace(/\s+/g, ' ')
  const ocOk = new RegExp('Ordem de compra\\s*:?\\s*' + String(oc) + '\\b', 'i').test(texto)
  anota(`consulta da OC ${oc}: achou pedido ${r}${ocOk ? '' : ' (ordem de compra não conferida na tela)'}`)
  return r
}

// clica em ENVIAR PEDIDO, confirma os avisos do portal e devolve o texto que apareceu
// mensagens de validação que o portal mostra fora da janela (toast, campo em vermelho, texto de erro)
async function lerAvisosDaTela() {
  return page.evaluate(() => {
    const vis = (e) => e.offsetParent !== null
    const t = [...document.querySelectorAll('.toast, .toast-message, #toast-container, .alert, .alert-danger, .invalid-feedback, .help-block, .error, .erro, [class*="erro"], [class*="Erro"], .has-error label, .swal2-html-container, .modal.show .modal-body')]
      .filter(vis).map((e) => (e.innerText || '').replace(/\s+/g, ' ').trim()).filter((x) => x && x.length < 300)
    const vazios = [...document.querySelectorAll('input[required], select[required]')].filter((e) => vis(e) && !e.value).map((e) => e.id || e.name)
    return [...new Set(t)].slice(0, 8).join(' | ') + (vazios.length ? ' | obrigatórios vazios: ' + vazios.slice(0, 10).join(', ') : '')
  }).catch(() => '')
}

async function enviarPedido() {
  const ciente = page.locator('#obsCiente')
  if (await ciente.count()) await ciente.check({ force: true, timeout: 3000 }).catch(() => {})
  const btn = page.getByText(/^\s*ENVIAR PEDIDO\s*$/i).first()
  if (!(await btn.count())) throw new Error('Botão ENVIAR PEDIDO não encontrado.')
  await foto('7 Antes de enviar')
  await btn.click({ timeout: 5000 }).catch(() => btn.evaluate((e) => e.click()))
  anota('clicou ENVIAR PEDIDO')
  const textos = []
  for (let i = 0; i < 4; i++) {
    await page.waitForTimeout(3000)
    const t = await page.evaluate(() => { const m = document.querySelector('.swal2-popup, .swal-modal, .sweet-alert'); return m && m.offsetParent !== null ? m.innerText.replace(/\s+/g, ' ').slice(0, 400) : '' }).catch(() => '')
    if (!t) break
    textos.push(t); anota('aviso depois de enviar: ' + t)
    await foto('8 Aviso ' + (i + 1))
    await page.locator('.swal2-confirm, .swal-button--confirm, .swal-button, .confirm').first().click({ timeout: 3000 }).catch(() => {})
  }
  await page.waitForTimeout(3000)
  await foto('9 Depois de enviar')
  // a Braslab recusa com uma janela "Erros de validações" (ex.: adição fora da faixa do produto) — nada é gravado
  const recusa = await page.evaluate(() => {
    const t = (document.body.innerText || '').replace(/\s+/g, ' ')
    const m = t.match(/Erros? de valida[çc][õo]es:?\s*(.{0,400}?)(?:\s+OK\b|$)/i)
    return m ? m[1].trim() : ''
  }).catch(() => '')
  if (recusa) {
    anota('Braslab recusou: ' + recusa)
    if (/clip/i.test(recusa)) { await page.locator('.swal2-confirm, .swal-button, .confirm, button:has-text("OK")').first().click({ timeout: 2000 }).catch(() => {}); for (const a of ['Armação', 'Receita', 'Pedido']) { await aba(a).catch(() => {}); await mapearClipon('depois da recusa · aba ' + a) } }
    throw Object.assign(new Error('A BRASLAB RECUSOU O PEDIDO (nada foi enviado): ' + recusa), { recusado: true })
  }
  const corpo = (await page.locator('body').innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, 600)
  return textos.join(' || ') + ' || ' + corpo
}

// catálogo de serviços (Cadastros/pedido especial): guarda código e nome de todos os serviços que o portal lista para a lente
async function guardarServicos(produto) {
  const lista = await page.evaluate(() => [...document.querySelectorAll('tr')].filter((tr) => tr.offsetParent && tr.cells.length >= 3)
    .map((tr) => ({ codigo: (tr.cells[0].innerText || '').trim(), nome: (tr.cells[1].innerText || '').replace(/\s+/g, ' ').trim() }))
    .filter((x) => /^\d{3,6}$/.test(x.codigo) && x.nome)).catch(() => [])
  if (!lista.length) { anota('catálogo de serviços: nada lido'); return }
  const atual = ((await adm('robo_regras?select=valor&chave=eq.servicos_catalogo'))[0] || {}).valor || {}
  const todos = { ...(atual.todos || {}) }; lista.forEach((x) => { todos[x.codigo] = x.nome })
  const porProduto = { ...(atual.por_produto || {}) }; if (produto) porProduto[produto] = lista.map((x) => x.codigo)
  await adm('robo_regras?on_conflict=chave', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify([{ chave: 'servicos_catalogo', valor: { atualizado: new Date().toISOString(), todos, por_produto: porProduto }, descricao: 'Serviços/tratamentos da Braslab lidos pelo robô (para o pedido especial)', atualizado_por: 'ROBÔ' }]) })
  anota(`catálogo de serviços: ${lista.length} serviços guardados`)
}

// ---------- HAYTEK · mapa do portal (só leitura, aprovado pelo Diego em 24/12/2026) ----------
// Entra, escolhe a empresa, anota menus, links e campos da tela de pedido e tira prints. Nada é enviado.
async function haytekEntrar() {
  if (!HAYTEK_EMAIL || !HAYTEK_SENHA) throw new Error('Login da Haytek não configurado na Vercel (HAYTEK_EMAIL/HAYTEK_SENHA).')
  await page.goto(`${HAYTEK}/admin/dashboard`, { waitUntil: 'domcontentloaded' }); await page.waitForTimeout(2500)
  if (new URL(page.url()).pathname.startsWith('/admin') && await page.getByText('Trocar empresa').first().isVisible().catch(() => false)) return
  await page.goto(`${HAYTEK}/`, { waitUntil: 'domcontentloaded' })
  const email = page.locator('input[type="email"], input[name*="mail" i], input[placeholder*="mail" i]').first()
  if (!(await email.waitFor({ timeout: 20000 }).then(() => true).catch(() => false))) throw new Error('Tela de login da Haytek diferente do esperado.')
  await email.fill(HAYTEK_EMAIL)
  await page.locator('input[type="password"]').first().fill(HAYTEK_SENHA)
  await page.getByRole('button', { name: /^Entrar$/ }).first().click()
  const ok = await page.waitForURL((u) => u.pathname.startsWith('/admin'), { timeout: TEMPO }).then(() => true).catch(() => false)
  if (!ok) throw new Error('A Haytek recusou o login do robô.')
  anota('haytek: entrou')
}
async function haytekEmpresa(empresa) {
  await page.goto(`${HAYTEK}/admin/dashboard#modal-change-company`, { waitUntil: 'domcontentloaded' })
  let linha = page.locator('tr', { hasText: empresa }).filter({ has: page.getByRole('button', { name: 'Selecionar' }) }).first()
  let achou = await linha.waitFor({ timeout: 8000 }).then(() => true).catch(() => false)
  if (!achou) { await page.getByText('Trocar empresa').first().click().catch(() => {}); achou = await linha.waitFor({ timeout: 15000 }).then(() => true).catch(() => false) }
  if (!achou) throw new Error('Empresa ' + empresa + ' não apareceu no acesso da Haytek.')
  await linha.getByRole('button', { name: 'Selecionar' }).click(); await page.waitForTimeout(2500)
  anota('haytek: empresa ' + empresa + ' selecionada')
}
async function haytekRetrato(nome) {
  // a Haytek é um site de uma página só: espera o conteúdo aparecer (até 25 s)
  for (let i = 0; i < 25; i++) { const n = await page.evaluate(() => (document.body?.innerText || '').trim().length).catch(() => 0); if (n > 150) break; await page.waitForTimeout(1000) }
  await page.waitForTimeout(1500)
  const d = await page.evaluate(() => {
    const vis = (e) => !!e.offsetParent
    const rot = (e) => { const l = (e.id && document.querySelector(`label[for="${e.id}"]`)) || e.closest('label'); let t = l ? l.innerText : ''
      if (!t) { const b = e.closest('div'); const lb = b && b.querySelector('label'); t = lb ? lb.innerText : '' }
      return String(t || e.placeholder || e.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim().slice(0, 40) }
    const campos = [...document.querySelectorAll('input,select,textarea')].filter((e) => vis(e) && e.type !== 'hidden' && e.type !== 'password').slice(0, 80).map((e) => {
      let x = `${e.tagName.toLowerCase()}:${e.type || ''}#${e.id || ''}[${e.name || ''}] "${rot(e)}"`
      if (e.tagName === 'SELECT') x += ' opções(' + e.options.length + ')=' + [...e.options].slice(0, 12).map((o) => o.text.trim().slice(0, 25)).join('|')
      return x })
    const botoes = [...document.querySelectorAll('button,a.btn,[role=button],input[type=submit]')].filter(vis).map((b) => (b.innerText || b.value || '').replace(/\s+/g, ' ').trim()).filter(Boolean).slice(0, 40)
    const links = [...new Set([...document.querySelectorAll('a[href]')].map((a) => (a.innerText || a.getAttribute('title') || a.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim().slice(0, 35) + ' > ' + a.getAttribute('href')))].slice(0, 120)
    return { caminho: location.pathname + location.hash, titulo: document.title.slice(0, 60), campos, botoes, links, texto: (document.body?.innerText || '').replace(/\s+/g, ' ').slice(0, 700) }
  }).catch((x) => ({ erro: x.message }))
  anota(`haytek ${nome}: ` + JSON.stringify(d).slice(0, 5000))
  await foto('Haytek · ' + nome)
  return d
}
async function haytekMapa(th, R) {
  passos.length = 0; prints.length = 0; rede.length = 0; bloqueadas.length = 0
  soLeitura = true; modoEnvio = false
  const H = R.haytek || {}
  await haytekEntrar()
  await haytekEmpresa(H.empresa || 'SP3485')
  await page.goto(`${HAYTEK}/admin/dashboard`, { waitUntil: 'domcontentloaded' }).catch(() => {}); await page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {})
  const inicio = await haytekRetrato('início')
  // candidatas a "fazer pedido": links do menu com pedido/novo/comprar/lente/surfaçagem (fora consulta e "meus pedidos")
  const cand = [...new Set((inicio.links || []).map((l) => l.split(' > ')).filter(([t, h]) => h && !/^(#|javascript|mailto|tel)/i.test(h) && /(novo|nova|fazer|realizar|comprar|solicit|lente|surfa|digital|pedido|produto|catalog|loja)/i.test(t + ' ' + h) && !/(meus ?pedidos|rastre|consult|sair|logout|financ|boleto|nota|whats|instagram|facebook|youtube)/i.test(t + ' ' + h)).map(([, h]) => h))].slice(0, 5)
  anota('haytek: telas candidatas a pedido: ' + JSON.stringify(cand))
  for (const h of (th.urls ? th.urls : cand)) {
    await page.goto(new URL(h, HAYTEK).href, { waitUntil: 'domcontentloaded' }).catch(() => {})
    await page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {}); await page.waitForTimeout(2000)
    await haytekRetrato(h)
  }
  // botões a clicar em sequência (ex.: ['Surfaçado']), com retrato depois de cada um — telas que abrem sem endereço próprio
  for (const t of (th.clicar || [])) {
    const alvo = page.getByRole('button', { name: new RegExp('^\\s*' + t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*$', 'i') }).first()
    const alt = page.getByText(t, { exact: true }).first()
    const ok = await alvo.click({ timeout: 8000 }).then(() => 'botão').catch(() => alt.click({ timeout: 5000 }).then(() => 'texto').catch((x) => 'não cliquei: ' + String(x.message).slice(0, 60)))
    anota(`haytek: clicou "${t}" (${ok})`)
    await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {}); await page.waitForTimeout(2500)
    await haytekRetrato('depois de ' + t)
  }
  soLeitura = false
  return { ok: true, bloqueadas: [...new Set(bloqueadas)].slice(0, 20), rede: [...new Set(rede)].slice(0, 60) }
}

// ---------- HAYTEK · decisão e preenchimento (modo TESTE: preenche e tira prints, não põe no carrinho) ----------
// Regra (Diego, 24/12/2026): só multifocal com adição < 1,00 ou > 3,00; venda abaixo de R$ 400 NÃO pede;
// a partir de R$ 400: índice 1.56 pede direto, outro índice pede aprovação do diretor.
function haytekDecisao(p, R) {
  const H = R.haytek || {}, q = H.quando || {}
  const a = (((p.pdv || {}).lentes || [])[0] || {}).atributos || {}
  const ads = (p.receita || []).map((x) => Number(x.ad)).filter((x) => x)
  const mf = a.categoria === 'multifocal' || ads.length > 0
  const fora = ads.some((x) => x > Number(q.adicao_acima ?? 3) || x < Number(q.adicao_abaixo ?? 1))
  if (!mf || !fora) return { vai: false }
  const t = String(a.tratamento || '').toUpperCase() + ' ' + String(p.lente_pdv || '').toUpperCase()
  const idx = String(a.indice || (/1[.,]59/.test(t) ? '1.59' : '1.56'))
  let mat = idx === '1.59' ? '1.59 POLI' : '1.56'
  if (/BLUE|FILTRO AZUL/.test(t)) mat += ' FILTRO AZUL'
  if (/FOTO/.test(t)) mat += ' FOTOSSENSIVEL'
  const sku = (H.skus || {})[mat]
  const temAR = /\bAR\b|ANTIRREFLEXO/.test(t)
  const valor = Number(p.valor_venda || 0), minimo = Number(H.valor_minimo ?? 400)
  let acao = 'PEDIR'
  if (valor < minimo) acao = 'NAO_PEDIR'
  // pede direto só a 1.56 comum (com antirreflexo ou incolor) — Diego 24/12/2026; fotossensível, filtro azul e outros índices: diretor escolhe no pedido especial
  else if (!(H.direto_indices || ['1.56']).includes(idx) || mat !== (idx === '1.59' ? '1.59 POLI' : idx)) acao = 'ESCOLHER'
  return { vai: true, acao, idx, material: mat, linha: H.linha, sku, tratamento: temAR ? (H.tratamento_antirreflexo || 'Antirreflexo Verde') : (H.tratamento_incolor || 'Antirrisco'), valor, minimo, modelo: (H.modelos || {})[String(p.arm_modelo || '')] }
}
async function haytekPreencher(p, R) {
  const d = haytekDecisao(p, R)
  anota('haytek decisão: ' + JSON.stringify(d))
  if (!d.vai) throw new Error('Este pedido não se encaixa na regra da Haytek (multifocal com adição abaixo de 1,00 ou acima de 3,00).')
  if (d.acao === 'ESCOLHER' && !p._haytekEspecial) throw new Error('HAYTEK: a lente não é 1.56 comum (com antirreflexo ou incolor) — escolha a lente e o tratamento da Haytek no PEDIDO ESPECIAL. Nada foi pedido.')
  if (d.acao === 'NAO_PEDIR') throw new Error(`VENDA ABAIXO DE R$ ${d.minimo.toFixed(2).replace('.', ',')} — NÃO PEDIR NA HAYTEK (venda R$ ${d.valor.toFixed(2).replace('.', ',')}).`)
  if (p._haytekEspecial) { const e = p._haytekEspecial; if (e.sku) d.sku = e.sku; if (e.tratamento) d.tratamento = e.tratamento; d.acao = 'PEDIR'; anota('haytek pedido especial: ' + JSON.stringify(e)) }
  if (!d.sku) throw new Error('Sem código Haytek para o material ' + d.material + ' (Cadastros → Haytek).')
  await haytekEntrar()
  await haytekEmpresa((R.haytek || {}).empresa || 'SP3485')
  await page.goto(`${HAYTEK}/admin/surfacado/empenho/${d.sku}`, { waitUntil: 'domcontentloaded' })
  for (let i = 0; i < 25; i++) { if (await page.locator('[id="od.esferico"]').count()) break; await page.waitForTimeout(1000) }
  const titulo = await page.evaluate(() => (document.body.innerText.match(/Haytek[^\n]{0,60}Freeform[^\n]{0,40}/) || [''])[0]).catch(() => '')
  anota('haytek tela do produto: ' + titulo)
  const enc = async (sel, v, rot) => {
    if (v == null || v === '') return
    const e = page.locator(sel).first()
    if (!(await e.count())) { anota('haytek: campo não encontrado ' + rot); return }
    await e.click().catch(() => {}); await e.fill(String(v)).catch((x) => anota('haytek: não preencheu ' + rot + ' ' + String(x.message).slice(0, 60)))
    await e.press('Tab').catch(() => {})
    const lido = await e.inputValue().catch(() => '?'); anota(`haytek ${rot}: ${v} → campo "${lido}"`)
  }
  const virg = (v) => (v == null || v === '' ? '' : grau(v).replace('.', ','))
  const rx = (o) => (p.receita || []).find((x) => x.olho === o) || {}
  await enc('input[name="os"]', p.oc || p.os, 'OS')
  await enc('input[name="name"]', String(p.cliente || '').slice(0, 60), 'cliente')
  await enc('input[name="opticsName"]', 'IDEALIZE SAO VICENTE', 'ótica')
  for (const [o, k] of [['OD', 'od'], ['OE', 'oe']]) {
    const x = rx(o)
    await enc(`[id="${k}.esferico"]`, virg(x.esf ?? 0), 'esférico ' + o)
    await enc(`[id="${k}.cilindrico"]`, x.cil ? virg(x.cil) : '', 'cilíndrico ' + o)
    await enc(`[id="${k}.eixo"]`, x.cil ? x.eixo : '', 'eixo ' + o)
    await enc(`[id="${k}.adicao"]`, virg(x.ad), 'adição ' + o)
    await enc(`[id="${k}-dnp"]`, x.dnp, 'DNP ' + o)
    await enc(`[id="${k}-altura"]`, x.alt, 'altura ' + o)
  }
  await enc('[id="frame.width"]', p.arm_mha, 'largura (MHA)')
  await enc('[id="frame.height"]', p.arm_mva, 'altura (MVA)')
  await enc('[id="frame.bridge"]', p.arm_ponte, 'ponte')
  // tipo de aro: lista do portal (lê as opções; escolhe pela armação da loja)
  const rimOps = await (async () => {
    const e = page.locator('[id="frame.rim"]').first(); if (!(await e.count())) return 'sem campo'
    await e.click().catch(() => {}); await page.waitForTimeout(1200)
    const ops = await page.locator('[role=option], li[role=option], [class*="option" i]').allInnerTexts().catch(() => [])
    const lim = ops.map((x) => x.replace(/\s+/g, ' ').trim()).filter(Boolean).slice(0, 20)
    const quer = /FIO|NYLON/i.test(String(p.arm_tipo || '')) ? /fio|nylon|semi/i : /PARAFUS|BALGRIF|3 ?PE/i.test(String(p.arm_tipo || '')) ? /parafus|sem aro|balgrif|3 pe/i : /fechad|inteir|aro fechado|acetato|total/i
    const alvo = lim.find((x) => quer.test(x))
    if (alvo) { await page.locator('[role=option]', { hasText: alvo }).first().click().catch(() => {}); await page.waitForTimeout(600) } else await page.keyboard.press('Escape').catch(() => {})
    return `opções [${lim.join(' | ')}] · armação da loja ${p.arm_tipo || '?'} → ${alvo || 'NÃO ESCOLHI'} · campo "${await e.inputValue().catch(() => '?')}"`
  })()
  anota('haytek tipo de aro: ' + rimOps)
  const radio = async (nome, texto) => {
    const r = await page.evaluate(({ nome, texto }) => {
      const n = (s) => String(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/\s+/g, ' ').trim()
      const rs = [...document.querySelectorAll(`input[type=radio][name="${nome}"]`)]
      const rot = (e) => { const l = (e.id && document.querySelector(`label[for="${e.id}"]`)) || e.closest('label'); return l ? l.innerText : (e.parentElement?.innerText || '') }
      const alvo = rs.find((e) => n(rot(e)).startsWith(n(texto)))
      if (!alvo) return 'não achei "' + texto + '" em: ' + rs.map((e) => n(rot(e))).join(' | ')
      (alvo.closest('label') || alvo).click(); return alvo.checked ? 'marcado ' + n(rot(alvo)) : 'cliquei ' + n(rot(alvo))
    }, { nome, texto }).catch((x) => 'erro ' + x.message)
    anota(`haytek ${nome}: ${r}`)
  }
  const acetato = !/METAL|FIO|NYLON|PARAFUS/i.test(String(p.arm_tipo || ''))
  await radio('frame.material', acetato ? 'Acetato' : 'Metal')
  { const r = page.getByLabel(acetato ? 'Acetato' : 'Metal', { exact: true }).first(); if (await r.count()) await r.check({ force: true }).catch(() => {}); anota('haytek material marcado: ' + await r.isChecked().catch(() => '?')) }
  await radio('treatment', d.tratamento)
  { const nome = d.tratamento.replace(/\s*\+.*$/, ''); const r = page.getByLabel(new RegExp('^\\s*' + nome, 'i')).first()
    if (await r.count()) await r.check({ force: true }).catch(() => {})
    let ok = await r.isChecked().catch(() => false)
    if (!ok) { await page.getByText(nome, { exact: true }).first().click().catch(() => {}); ok = await r.isChecked().catch(() => false) }
    anota('haytek tratamento marcado: ' + nome + ' = ' + ok) }
  await radio('color.enabled', 'Não')
  await radio('corredor', 'Automático')
  // prints de cada parte do formulário (a página rola por dentro: leva cada título até a tela)
  const verParte = async (texto, nome) => { const t = page.getByText(texto, { exact: false }).first(); if (await t.count()) { await t.scrollIntoViewIfNeeded().catch(() => {}); await page.evaluate(() => {}).catch(() => {}); await page.waitForTimeout(700) } await foto('Haytek · ' + nome) }
  await verParte('Dados do pedido', '1 dados do pedido e grau')
  await verParte('Dados da armação', '2 armação')
  // modelo aproximado: abre a lista, anota os modelos e escolhe o da regra (modelo da loja → modelo Haytek)
  const sm = page.getByText('Selecionar Modelo', { exact: false }).first()
  if (await sm.count()) {
    await sm.scrollIntoViewIfNeeded().catch(() => {}); await sm.click().catch(() => {}); await page.waitForTimeout(2000)
    // a janela "Escolha o modelo aproximado" mostra os modelos #01, #02… em ordem: clica no da regra
    const mods = await page.evaluate((n) => {
      // só dentro da janela aberta (react-modal); nunca clica fora dela
      const dlg = document.querySelector('.ReactModal__Content, [role=dialog][aria-modal="true"], [role=dialog]')
      if (!dlg) return { ok: false, msg: 'janela de modelos não abriu' }
      const limpo = dlg.outerHTML.replace(/\s(style|class)="[^"]*"/g, '').replace(/<svg[\s\S]*?<\/svg>/g, '<svg/>').replace(/data:image[^"]+/g, 'data').replace(/\s+/g, ' ')
      const cod = '#' + String(n).padStart(2, '0')
      const txt = [...dlg.querySelectorAll('*')].filter((e) => e.childElementCount === 0 && (e.textContent || '').trim() === cod)
      if (txt.length) { const c = txt[0].closest('button,[role=button],a,label,li') || txt[0].parentElement; c.click(); return { ok: true, escolhido: cod, por: 'texto' } }
      const alvos = [...dlg.querySelectorAll('button,[role=button],li,label')].filter((e) => e.querySelector('img,svg') || /#\d\d/.test(e.innerText || ''))
      const imgs = [...dlg.querySelectorAll('img')]
      const porImg = imgs.find((i) => new RegExp('(^|[^0-9])0?' + n + '([^0-9]|$)').test((i.alt || '') + ' ' + (i.src.split('/').pop() || '')))
      if (porImg) { (porImg.closest('button,[role=button],a,label,li') || porImg).click(); return { ok: true, escolhido: porImg.alt || porImg.src.split('/').pop(), por: 'imagem' } }
      if (alvos.length >= n && alvos.length <= 30) { alvos[n - 1].click(); return { ok: true, escolhido: 'item ' + n + ' de ' + alvos.length, por: 'posição' } }
      return { ok: false, msg: 'não achei o modelo ' + cod + ' na janela', alvos: alvos.length, imgs: imgs.slice(0, 20).map((i) => (i.alt || i.src.split('/').pop()).slice(0, 40)), html: limpo.slice(0, 2500) }
    }, Number(d.modelo || 0)).catch((x) => ({ ok: false, msg: x.message }))
    anota('haytek modelo de armação: ' + JSON.stringify(mods).slice(0, 2000) + ' · regra pede o ' + (d.modelo || '?'))
    await page.waitForTimeout(1500)
    await foto('Haytek · 3 modelo escolhido')
  } else anota('haytek: botão Selecionar Modelo não encontrado')
  await verParte('Tratamento', '4 tratamento')
  await verParte('Resumo', '5 resumo e valor')
  const resumo = await page.evaluate(() => { const r = [...document.querySelectorAll('div,section,aside')].find((e) => /^\s*Resumo/.test(e.innerText || '') && (e.innerText || '').length < 400); return r ? r.innerText.replace(/\s+/g, ' ') : '' }).catch(() => '')
  anota('haytek resumo: ' + resumo)
  await haytekRetrato('depois de preencher')
  return { situacao: 'SIMULADO', decisao: d }
}

// teste do carrinho (Diego liberou em 24/12/2026): põe no carrinho, abre a finalização, escolhe frete/pagamento,
// tira prints e PARA antes de confirmar; depois tira o item do carrinho. Fechar pedido continua barrado no navegador.
async function haytekCarrinhoTeste(p, R) {
  const H = R.haytek || {}
  haytekCarrinho = true
  try {
    const add = page.getByRole('button', { name: /Adicionar ao Carrinho/i }).first()
    await add.click({ timeout: 10000 })
    await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {}); await page.waitForTimeout(3000)
    const aviso = await page.evaluate(() => { const d = document.querySelector('.ReactModal__Content, [role=dialog], [role=alert], .Toastify__toast'); return d ? d.innerText.replace(/\s+/g, ' ').slice(0, 400) : '' }).catch(() => '')
    anota('haytek carrinho: cliquei Adicionar · aviso: ' + aviso)
    await foto('Haytek · 6 depois de adicionar')
    // vai para o carrinho (ícone do topo ou botão do aviso)
    const irCarr = page.getByRole('button', { name: /carrinho|finalizar|ir para/i }).filter({ hasNotText: /Adicionar/i }).first()
    if (await irCarr.count() && await irCarr.isVisible().catch(() => false)) await irCarr.click().catch(() => {})
    else await page.goto(`${HAYTEK}/admin/carrinho`, { waitUntil: 'domcontentloaded' }).catch(() => {})
    await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {}); await page.waitForTimeout(3000)
    if (!/carrinho|cart|checkout/i.test(page.url())) {   // ícone do carrinho no topo
      await page.locator('header button, [class*="cart" i], a[href*="carrinho"]').last().click().catch(() => {}); await page.waitForTimeout(3000)
    }
    const c1 = await haytekRetrato('carrinho')
    // avança pelas etapas (entrega, pagamento…) sem nunca clicar em finalizar/confirmar pedido
    // "Ir para entrega" abre a janela "Você está fechando apenas o pedido Surfaçado…": esse Confirmar só leva às telas de entrega (Diego, 24/12)
    // depois: escolhe a entrega (grátis; senão a mais barata; diferença de até R$ 5 → a de menor prazo) e o pagamento da regra,
    // e avança pelas telas SEM nunca clicar no botão que fecha o pedido
    const ir = page.locator('button').filter({ hasText: /^\s*Ir para entrega\s*$/i }).first()
    if (await ir.count()) { await ir.click().catch(() => {}); await page.waitForTimeout(1500) }
    const jan = page.locator('.ReactModal__Content, [role=dialog]').first()
    const txtJan = (await jan.innerText().catch(() => '')).replace(/\s+/g, ' ')
    anota('haytek janela: ' + txtJan.slice(0, 200))
    if (/fechando apenas o pedido/i.test(txtJan)) { await jan.locator('button').filter({ hasText: /^\s*Confirmar\s*$/i }).first().click().catch(() => {}); anota('haytek: confirmei "fechando apenas o pedido Surfaçado" (vai para a entrega)') }
    await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {}); await page.waitForTimeout(3000)
    const escolherEntrega = async () => {
      const ops = await page.evaluate(() => {
        const n = (s) => String(s || '').replace(/\s+/g, ' ').trim()
        return [...document.querySelectorAll('input[type=radio]')].filter((r) => r.offsetParent || r.closest('label')?.offsetParent).map((r, i) => {
          const box = r.closest('label') || r.closest('li') || r.closest('div') || r.parentElement
          const t = n(box?.innerText); const preco = /gr[aá]tis/i.test(t) ? 0 : Number(((t.match(/R\$\s*([\d.]+,\d{2})/) || [])[1] || '').replace(/\./g, '').replace(',', '.'))
          const prazo = Number((t.match(/(\d+)\s*(dia|dias|útil|úteis)/i) || [])[1] || 999)
          return { i, name: r.name, texto: t.slice(0, 120), preco: Number.isFinite(preco) ? preco : null, prazo, marcado: r.checked }
        })
      }).catch(() => [])
      const ent = ops.filter((o) => o.preco != null && /entrega|frete|retir|sedex|pac|transport|motoboy|correio|haytek/i.test(o.texto + ' ' + o.name))
      anota('haytek opções de entrega: ' + JSON.stringify(ent.length ? ent : ops).slice(0, 1500))
      if (!ent.length) return null
      const gratis = ent.filter((o) => o.preco === 0).sort((a, b) => a.prazo - b.prazo)
      let best = gratis[0]
      if (!best) { const ord = [...ent].sort((a, b) => a.preco - b.preco); best = ord[0]; const quase = ord.filter((o) => o.preco - ord[0].preco <= 5).sort((a, b) => a.prazo - b.prazo); if (quase[0]) best = quase[0] }
      await page.evaluate((i) => { const r = [...document.querySelectorAll('input[type=radio]')].filter((r) => r.offsetParent || r.closest('label')?.offsetParent)[i]; (r.closest('label') || r).click() }, best.i).catch(() => {})
      anota(`haytek entrega escolhida: ${best.texto} (R$ ${best.preco} · ${best.prazo} dias)`); await page.waitForTimeout(1500)
      return best
    }
    for (let etapa = 1; etapa <= 4; etapa++) {
      await haytekRetrato('etapa ' + etapa)
      await escolherEntrega()
      { const v = H.pagamento || '30 DIAS FATURADO'
        const r = await page.evaluate((v) => {
          const n = (s) => String(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/\s+/g, ' ').trim()
          const el = [...document.querySelectorAll('label,[role=radio],[role=option],li')].filter((e) => e.offsetParent && n(e.innerText).includes(n(v)) && (e.innerText || '').length < 160)
          const alvo = el[0]; if (!alvo) return ''
          const inp = alvo.querySelector('input[type=radio],input[type=checkbox]'); (inp || alvo).click(); return 'marquei "' + alvo.innerText.replace(/\s+/g, ' ').slice(0, 80) + '"'
        }, v).catch(() => '')
        if (r) { anota(`haytek etapa ${etapa} pagamento: ${r}`); await page.waitForTimeout(1500) } }
      await foto('Haytek · etapa ' + etapa)
      const botoes = await page.evaluate(() => [...document.querySelectorAll('button')].filter((b) => b.offsetParent).map((b) => (b.innerText || '').replace(/\s+/g, ' ').trim()).filter(Boolean)).catch(() => [])
      anota(`haytek etapa ${etapa} botões: ${JSON.stringify(botoes.slice(-12))}`)
      const prox = page.locator('button').filter({ hasText: /^\s*(Ir para|Continuar|Próximo|Proximo|Avançar|Avancar|Seguir)/i }).filter({ hasNotText: /finaliz|concluir|fechar|enviar|confirmar pedido|cancelar|entrega$/i }).last()
      const temProx = (await prox.count()) && await prox.isVisible().catch(() => false)
      if (!temProx) { anota(`haytek etapa ${etapa}: PAREI AQUI — só sobra o botão de fechar o pedido (não cliquei)`); break }
      const rot = (await prox.innerText().catch(() => '')).replace(/\s+/g, ' ').trim()
      await prox.click().catch(() => {}); await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {}); await page.waitForTimeout(3000)
      anota(`haytek etapa ${etapa}: cliquei "${rot}"`)
    }
    await foto('Haytek · 7 carrinho com frete e pagamento')
    const fim = await page.evaluate(() => [...document.querySelectorAll('button')].filter((b) => b.offsetParent).map((b) => (b.innerText || '').replace(/\s+/g, ' ').trim()).filter(Boolean).slice(-15)).catch(() => [])
    anota('haytek carrinho: botões no fim (NÃO cliquei em finalizar): ' + JSON.stringify(fim))
    const total = await page.evaluate(() => (document.body.innerText.match(/Total[^\n]{0,40}/gi) || []).slice(-3).join(' | ')).catch(() => '')
    anota('haytek carrinho total: ' + total)
  } finally {
    // tira do carrinho o que o teste pôs e confere
    const lim = await haytekLimparCarrinho().catch((x) => ({ erro: x.message }))
    anota('haytek carrinho depois do teste: ' + JSON.stringify(lim))
    haytekCarrinho = false
  }
}

// limpa o carrinho da Haytek: "Excluir" em cada item e confirma SÓ dentro da janela que abrir (nunca "Ir para entrega")
async function haytekLimparCarrinho() {
  haytekCarrinho = true
  try {
    await page.goto(`${HAYTEK}/admin/carrinho`, { waitUntil: 'domcontentloaded' })
    for (let i = 0; i < 25; i++) { if (await page.getByText(/Carrinho/).count()) break; await page.waitForTimeout(1000) }
    await page.waitForTimeout(3000)
    for (let k = 0; k < 6; k++) {
      const exc = page.locator('button, a, [role=button]').filter({ hasText: /^\s*Excluir\s*$/i }).first()
      if (!(await exc.count())) { anota('haytek limpar: botão Excluir não encontrado'); break }
      await exc.scrollIntoViewIfNeeded().catch(() => {})
      await exc.click(); await page.waitForTimeout(1500)
      const dlg = await page.evaluate(() => { const d = document.querySelector('.ReactModal__Content, [role=dialog]'); return d ? d.innerText.replace(/\s+/g, ' ').slice(0, 300) : '' }).catch(() => '')
      anota('haytek limpar: janela depois de Excluir: ' + dlg)
      await foto('Haytek · limpar ' + (k + 1))
      const ok = page.locator('.ReactModal__Content button, [role=dialog] button').filter({ hasText: /^\s*(sim|confirmar|excluir|remover|ok)\s*$/i }).first()
      if (await ok.count()) { await ok.click(); anota('haytek limpar: confirmei na janela') } else anota('haytek limpar: sem botão de confirmar na janela')
      await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {}); await page.waitForTimeout(2500)
    }
    const txt = await page.evaluate(() => document.body.innerText.replace(/\s+/g, ' ')).catch(() => '')
    const resta = /OS:\s*\d+/.test(txt)
    anota('haytek limpar: ainda tem item no carrinho = ' + resta + ' · ' + (txt.match(/Carrinho.{0,200}/) || [''])[0])
    await foto('Haytek · carrinho final')
    return { carrinho_vazio: !resta }
  } finally { haytekCarrinho = false }
}

// catálogo das lentes surfaçadas da Haytek (para a caixa de escolha do pedido especial): código + nome de cada produto
async function haytekCatalogo() {
  await page.goto(`${HAYTEK}/admin/surfacado`, { waitUntil: 'domcontentloaded' })
  for (let i = 0; i < 25; i++) { if (await page.locator('a[href*="/surfacado/empenho/"]').count()) break; await page.waitForTimeout(1000) }
  await page.waitForTimeout(2000)
  // cada linha (Go!, Light…) abre a lista dos materiais; clica em todas para os links aparecerem
  const linhas = await page.locator('button').filter({ hasText: /^\s*Haytek /i }).count()
  for (let i = 0; i < linhas; i++) { await page.locator('button').filter({ hasText: /^\s*Haytek /i }).nth(i).click().catch(() => {}); await page.waitForTimeout(1200) }
  const itens = await page.evaluate(() => {
    const vis = new Map()
    for (const a of document.querySelectorAll('a[href*="/surfacado/empenho/"]')) {
      const sku = a.getAttribute('href').split('/').pop()
      let t = (a.innerText || a.getAttribute('title') || a.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim()
      if (!t) { let b = a; for (let k = 0; k < 4 && b && !t; k++) { b = b.parentElement; t = (b?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 120) } }
      if (sku && !vis.has(sku)) vis.set(sku, t)
    }
    return [...vis].map(([sku, nome]) => ({ sku, nome }))
  }).catch(() => [])
  anota(`haytek catálogo: ${itens.length} produtos · ex.: ` + JSON.stringify(itens.slice(0, 8)))
  // nomes completos: abre cada produto ainda sem nome e lê o título (só leitura). Guarda aos poucos: cada chamada continua de onde parou
  const ini = Date.now()
  const antes = ((((await adm('robo_regras?select=valor&chave=eq.haytek_catalogo'))[0] || {}).valor || {}).produtos || [])
  const nomeDe = new Map(antes.filter((x) => /HAYTEK/i.test(x.nome)).map((x) => [x.sku, x.nome]))
  for (const it of itens) if (!/Haytek/i.test(it.nome) && nomeDe.has(it.sku)) it.nome = nomeDe.get(it.sku)
  const guardar = async () => {
    const lista = itens.filter((x) => x.sku).map((x) => ({ sku: x.sku, nome: String(x.nome || x.sku).toUpperCase().replace(/\s+/g, ' ').trim() }))
    await adm('robo_regras?on_conflict=chave', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify([{ chave: 'haytek_catalogo', valor: { atualizado: new Date().toISOString(), produtos: lista, faltam: lista.filter((x) => !/HAYTEK/.test(x.nome)).length }, descricao: 'Lentes surfaçadas da Haytek lidas pelo robô (pedido especial)', atualizado_por: 'ROBÔ' }]) })
    return lista
  }
  let n = 0
  for (const it of itens.filter((x) => !/Haytek/i.test(x.nome))) {
    if (Date.now() - ini > 150000) break
    await page.goto(`${HAYTEK}/admin/surfacado/empenho/${it.sku}`, { waitUntil: 'domcontentloaded' }).catch(() => {})
    for (let i = 0; i < 12; i++) { const t = await page.evaluate(() => (document.body.innerText.match(/Haytek[^\n]{0,30}Freeform[^\n]{0,50}/) || [''])[0]).catch(() => ''); if (t) { it.nome = t.trim(); break } await page.waitForTimeout(600) }
    if (++n % 8 === 0) await guardar()
  }
  const lista = await guardar()
  anota('haytek catálogo guardado: ' + lista.length)
  return { produtos: lista.length }
}

// só leitura: acha na tela tudo que fala de clip-on (campo, rótulo, opções) para mapear a regra
async function mapearClipon(onde) {
  const r = await page.evaluate(() => {
    const out = []
    const desc = (e) => `${e.tagName}#${e.id || ''}[${e.name || ''}] type=${e.type || ''} vis=${!!e.offsetParent} val=${(e.value || '').slice(0, 20)}` +
      (e.tagName === 'SELECT' ? ' opções=' + [...e.options].map((o) => o.value + ':' + o.text).join('|') : '')
    for (const e of document.querySelectorAll('input,select,textarea,label,button,a,[onclick],p,span,div,td')) {
      const txt = e.childElementCount === 0 ? (e.textContent || '') : ''
      const hit = /clip/i.test((e.id || '') + ' ' + (e.name || '') + ' ' + (e.getAttribute('onclick') || '') + ' ' + (e.getAttribute('for') || '') + ' ' + txt)
      if (!hit) continue
      let d = desc(e) + (txt ? ' texto="' + txt.trim().slice(0, 80) + '"' : '')
      const box = e.closest('div')
      if (box) { const ins = [...box.querySelectorAll('input,select')].slice(0, 4).map(desc); if (ins.length) d += ' · perto: ' + ins.join(' ; ') }
      out.push(d)
      if (out.length >= 15) break
    }
    return out
  }).catch((x) => ['erro ' + x.message])
  anota(`clip-on (${onde}): ` + (r.length ? r.join(' || ') : 'nada com "clip" na tela'))
}

// regra automática de multifocal (Cadastros → Regras de lente), fora as exceções: armação poli e grau alto (Cadastros → Grau e armação)
function regraMultifocal(p, R) {
  const a = (((p.pdv || {}).lentes || [])[0] || {}).atributos || {}
  if (a.categoria !== 'multifocal') return null
  const G = R.grau_armacao || {}
  if (String(a.indice || '') !== '1.59' && p.arm_tipo && (G.armacao_poli || []).map(norm).includes(norm(p.arm_tipo))) return null
  const rx = p.receita || []
  if (G.esf_acima != null && rx.some((x) => Math.abs(Number(x.esf || 0)) > Number(G.esf_acima))) return null
  if (G.cil_acima != null && rx.some((x) => Math.abs(Number(x.cil || 0)) > Number(G.cil_acima))) return null
  return (R.regras_lente || []).find((r) => r.tipo === 'MULTIFOCAL' && String(r.indice) === String(a.indice || '') && String(r.tratamento || '').toUpperCase() === String(a.tratamento || '').toUpperCase()) || null
}
async function fazer(p, R) {
  passos.length = 0; prints.length = 0; rede.length = 0; bloqueadas.length = 0
  // PEDIDO ESPECIAL (ajustado pelo diretor na tela): pede exatamente o que foi ajustado, sem regras
  const esp = p.especial && p.especial.modo === 'AJUSTADO' ? p.especial : null
  if (esp) {
    if (esp.lab === 'HAYTEK') throw new Error('Pedido especial na HAYTEK: o robô já preenche a Haytek, mas o envio ainda não foi liberado (falta definir o último passo, o "Confirmar"). Peça à mão por enquanto. Nada foi pedido.')
    anota(`PEDIDO ESPECIAL ajustado por ${esp.por || '?'}: ${esp.tipo} · ${esp.produto}${esp.servico ? ' · ' + esp.servico : ''} (sem regras)`)
    if (Array.isArray(esp.receita) && esp.receita.length) p.receita = esp.receita
    if (esp.obs) p.observacao = [p.observacao, esp.obs].filter(Boolean).join(' · ')
    const mf = ((((p.pdv || {}).lentes || [])[0] || {}).atributos || {}).categoria === 'multifocal' || (p.receita || []).some((x) => Number(x.ad))
    // tipo do especial = tipo de produto da Braslab (qualquer lente do laboratório; antigos: LENTES PRONTAS / LENTES + SERVIÇOS)
    const T = norm(esp.tipo)
    if (/PRONT/.test(T) || T === 'VISAO SIMPLES' || T === 'MULTIFOCAL ACABADO') {
      const mfP = T === 'MULTIFOCAL ACABADO' || (/PRONT/.test(T) && mf)
      return fazerPronta(p, R, { tipo: mfP ? 'MULTIFOCAL SEM CILÍNDRICO' : 'VISÃO SIMPLES', produto: esp.produto, tratamento: '(especial)', especial: true })
    }
    p.braslab_tipo = ({ 'MULTIFOCAL': 'MULTIFOCAL', 'BIFOCAL': 'BIFOCAL', 'VISAO INTERMEDIARIA': 'INTERMEDIÁRIA', 'VISAO SIMPLES SURFACADO': 'VS SURFAÇADO' })[T] || (mf ? 'MULTIFOCAL' : 'VS SURFAÇADO')
    p.braslab_produto = esp.produto; p._servicoEspecial = esp.servico || ''
  }
  if (!esp && (R.haytek || {}).ativo !== false) {
    const hd = haytekDecisao(p, R)
    if (hd.vai) {
      anota('regra da Haytek: ' + JSON.stringify(hd))
      if (hd.acao === 'NAO_PEDIR') throw new Error(`VENDA ABAIXO DE R$ ${hd.minimo.toFixed(2).replace('.', ',')} — NÃO PEDIR NA HAYTEK (venda R$ ${hd.valor.toFixed(2).replace('.', ',')}). Nada foi pedido.`)
      if (hd.acao === 'ESCOLHER') throw new Error('HAYTEK: adição fora da Braslab e a lente não é 1.56 comum (com antirreflexo ou incolor) — escolha a lente e o tratamento da Haytek no PEDIDO ESPECIAL. Nada foi pedido.')
      throw new Error(`HAYTEK: vai para ${hd.linha || 'Haytek Go!'} ${hd.material} · ${hd.tratamento}. O robô já preenche a Haytek, mas o envio ainda não foi liberado (falta definir o último passo, o "Confirmar"). Peça à mão por enquanto. Nada foi pedido.`)
    }
  }
  const pronta = esp ? null : escolherPronta(p, R)
  if (pronta) return fazerPronta(p, R, pronta)
  // LENTE ESCOLHIDA NA CONFERÊNCIA (sem regra de pronta): visão simples e multifocal acabado vão por "Lentes prontas"
  // com exatamente a lente escolhida (aprovado pelo Diego em 20/12/2026)
  if (!esp && p.braslab_produto && ['VISAO SIMPLES', 'MULTIFOCAL ACABADO'].includes(norm(p.braslab_tipo))) {
    const vs = norm(p.braslab_tipo) === 'VISAO SIMPLES'
    anota(`lente escolhida na conferência: ${p.braslab_tipo} · ${p.braslab_produto}`)
    return fazerPronta(p, R, { tipo: vs ? 'VISÃO SIMPLES' : 'MULTIFOCAL SEM CILÍNDRICO', produto: p.braslab_produto, tratamento: '(escolhida na conferência)', especial: true })
  }
  if (!p.braslab_produto) {
    const rm = regraMultifocal(p, R)
    if (rm) {
      p.braslab_tipo = 'MULTIFOCAL'; p.braslab_produto = rm.produto; anota(`produto pela regra de lente: ${rm.produto}`)
      // regra com outras opções: compara o valor do par na Braslab e pede a mais barata
      if ((rm.candidatas || []).length) {
        const lista = [rm.produto, ...rm.candidatas]
        await entrar()
        const cmp = await testarPrecos(p, lista, false)
        const validos = cmp.itens.filter((x) => x.achado && x.par != null).sort((a, b) => a.par - b.par)
        anota('comparação de preço: ' + cmp.itens.map((x) => `${x.produto} = ${x.par != null ? 'R$ ' + x.par.toFixed(2) : 'não atende'}`).join(' · '))
        if (!validos.length) throw new Error('Nenhuma das lentes da regra foi aceita pela Braslab para este grau: ' + lista.join(', '))
        p.braslab_produto = validos[0].produto
        anota(`escolhida a mais barata: ${validos[0].produto} (R$ ${validos[0].par.toFixed(2)} o par)`)
      }
    }
  }
  const rx = (o) => (p.receita || []).find((x) => x.olho === o) || {}
  const tipoCod = TIPO_COD[['VS SURFACADO', 'VISAO SIMPLES SURFACADO'].includes(norm(p.braslab_tipo)) ? 'VS SURFAÇADO' : (p.braslab_tipo || '').toUpperCase()]
  if (!p.braslab_produto || !tipoCod) throw new Error('Pedido sem tipo/produto da Braslab.')
  // visão simples vai por "Lentes prontas" (ainda não automatizado): o robô não faz, para não pedir pelo caminho errado
  if (tipoCod === 'L') throw new Error('VISÃO SIMPLES sem regra de lente pronta para esta lente: o diretor decide (faça manualmente e marque como enviado).')
  // medidas da armação que a Braslab recusa: para antes de abrir o portal
  {
    const v = (k) => (p[k] == null ? null : Number(p[k])), mva = v('arm_mva'), mha = v('arm_mha'), dma = v('arm_dma'), pt = v('arm_ponte'), e = []
    ;[['altura', mva], ['horizontal', mha], ['diagonal maior', dma]].forEach(([n, x]) => { if (x == null || x < 25 || x > 80) e.push(n + ' fora de 25 a 80') })
    if (pt == null || pt < 8 || pt > 30) e.push('ponte fora de 8 a 30')
    if (mha != null && dma != null && mha > dma) e.push('horizontal maior que a diagonal')
    if (mva != null && dma != null && mva > dma) e.push('altura maior que a diagonal')
    if (mva != null && mha != null && mva > mha) e.push('altura maior que a horizontal')
    if (e.length) throw new Error('Medidas da armação inválidas (altura ' + mva + ', horizontal ' + mha + ', diagonal ' + dma + ', ponte ' + pt + '): ' + e.join(', ') + '. Corrija na conferência e aprove de novo.')
  }
  const servico = esp ? p._servicoEspecial : servicoSugerido(p, R)
  anota(`modo ${modoEnvio ? 'ENVIAR' : 'TESTE'} · tipo ${p.braslab_tipo} (${tipoCod}) · produto ${p.braslab_produto} · serviço ${servico || 'nenhum'}`)
  lentePedida = { braslab_tipo: ({ S: 'VISÃO SIMPLES SURFAÇADO', M: 'MULTIFOCAL', B: 'BIFOCAL', I: 'VISÃO INTERMEDIÁRIA', A: 'MULTIFOCAL ACABADO' })[tipoCod] || p.braslab_tipo, braslab_produto: p.braslab_produto }

  // antes de tudo: se já existe pedido na Braslab com esta ordem de compra, não faz outro
  await entrar()
  const existente = await consultarPorOC(p.oc)
  if (existente) {
    if (modoEnvio) return { situacao: 'ENVIADO', pedido: existente, jaExistia: true, relatorio: { passos: [...passos], aviso: 'já existia pedido na Braslab com esta ordem de compra; não foi feito outro' } }
    anota('ATENÇÃO: já existe pedido na Braslab com esta OS — no modo ENVIAR o robô não faria outro')
  }

  // entra (se ainda não entrou) e abre "Lentes+servicos" pelo menu, como uma pessoa faria (a página não abre direto pelo endereço)
  await entrar()
  await page.goto(`${BRASLAB}/`, { waitUntil: 'domcontentloaded' })
  await page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {})
  const menu = page.locator('a', { hasText: /^\s*Lentes\s*\+\s*servi/i }).first()
  if (await menu.count()) { await menu.evaluate((el) => el.click()).catch(() => {}); await page.waitForURL(/laboratorio/, { timeout: TEMPO }).catch(() => {}) }
  else anota('menu Lentes+servicos não encontrado na página inicial')
  await page.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {})
  const pronto = await page.locator('#oc, #longeEsfericoOD, [role=tab]').first().waitFor({ state: 'attached', timeout: 30000 }).then(() => true).catch(() => false)
  const diag = await page.evaluate(() => ({ caminho: location.pathname, titulo: document.title.slice(0, 60), campos: document.querySelectorAll('input,select').length,
    texto: (document.body?.innerText || '').replace(/\s+/g, ' ').slice(0, 300) })).catch(() => ({}))
  anota(`tela do pedido ${pronto ? 'carregou' : 'NÃO carregou'}: ${JSON.stringify(diag)}`)
  if (!pronto) { await foto('tela'); throw new Error('A tela Lentes+serviços não carregou: ' + JSON.stringify(diag).slice(0, 250)) }
  await page.waitForTimeout(1500)
  // aceita o aviso de entrada ("Estou de acordo"), se aparecer
  const acordo = page.getByRole('button', { name: 'Estou de acordo' })
  if (await acordo.isVisible().catch(() => false)) { await acordo.click(); anota('aviso inicial: estou de acordo') }
  const inv0 = await inventario()

  // 1. Pedido
  await aba('Pedido')
  await preencher('#autorizou', (p.aprovado_por || 'IDEALIZE').slice(0, 30), 'solicitante')
  await preencher('#oc', p.oc, 'ordem de compra')
  await foto('1 Pedido')

  // 2. Receita
  await aba('Receita')
  // 1º o grau (mexer no grau apaga a lente escolhida), depois a lente
  for (const o of ['OD', 'OE']) {
    const x = rx(o)
    await preencher('#longeEsferico' + o, grau(x.esf ?? 0), 'esférico ' + o)
    await preencher('#longeCilindrico' + o, x.cil ? grau(x.cil) : '', 'cilíndrico ' + o)
    await preencher('#longeEixo' + o, x.cil ? x.eixo : '', 'eixo ' + o)
    await preencher('#adicao' + o, x.ad ? grau(x.ad) : '', 'adição ' + o)
    await preencher('#dnp' + o, x.dnp, 'DNP ' + o)
    await preencher('#altura' + o, x.alt, 'altura ' + o)
  }
  await page.waitForTimeout(1500)
  // com "ambos os olhos" marcado, escolher a lente do OD já copia para o OE (escolher o OE depois apaga o OD)
  await escolher('tipoOD', tipoCod, 'tipo OD')
  await page.waitForTimeout(1500)
  await escolherProduto('linhaOD', p.braslab_produto)
  await page.waitForTimeout(2000)
  anota(`lentes antes de incluir: ${await estadoLentes()}`)
  await foto('2a Receita antes de incluir')
  const incluir = page.getByText(/INCLUIR\s*\/?\s*ATUALIZAR PRODUTO/i)
  if (await incluir.count()) { await incluir.first().click().catch(() => {}); await page.waitForTimeout(2500); anota('clicou INCLUIR/ATUALIZAR PRODUTO') }
  else anota('botão INCLUIR/ATUALIZAR PRODUTO não encontrado')
  await foto('2 Receita')
  await fecharAlerta('incluir produto')
  anota(`lentes depois de incluir: ${await estadoLentes()}`)
  const inv2 = await inventario()

  // 3. Serviços
  await aba('Serviços')
  anota('serviços na página: ' + await page.evaluate(() => [...document.querySelectorAll('input,select,textarea,button,a,[onclick]')].filter((e) => /servi/i.test((e.id || '') + (e.name || '') + (e.placeholder || '') + (e.getAttribute('onclick') || '') + (e.className || ''))).slice(0, 30).map((e) => `${e.tagName}#${e.id || ''}[${e.name || ''}] ph=${(e.placeholder || '').slice(0, 30)} vis=${!!e.offsetParent} oc=${(e.getAttribute('onclick') || '').slice(0, 50)}`).join(' | ')).catch((x) => 'erro ' + x.message))
  if (servico) {
    // abre a lista de serviços de tratamento (ícone do portal) e busca pelo nome
    const ab = await page.evaluate(() => { if (typeof window.buscarServicos !== 'function') return 'função buscarServicos não existe'; window.buscarServicos('T', false); return 'ok' }).catch((x) => 'erro ' + x.message)
    anota('abrir serviços (T): ' + ab)
    await page.waitForTimeout(3000)
    const busca = page.locator('#inputSearchServico')
    if (await busca.isVisible().catch(() => false)) { await busca.fill(servico); await busca.press('Enter').catch(() => {}); await page.waitForTimeout(2500) }
    else anota('campo de busca de serviço continua escondido')
    anota('lista de serviços: ' + await page.evaluate(() => { const m = [...document.querySelectorAll('.modal.show, .modal.in, [id*=ervico]')].find((e) => e.offsetParent); return m ? m.innerText.replace(/\s+/g, ' ').slice(0, 600) : 'nenhuma janela de serviços visível' }).catch((x) => 'erro ' + x.message))
    await foto('3a Serviços lista')
    await guardarServicos(p.braslab_produto).catch((x) => anota('catálogo de serviços: ' + String(x.message).slice(0, 80)))
    // na lista "Serviços / Tratamentos", acha a linha do serviço (ignorando pontos e espaços) e clica no "+"
    const alvoSv = servico.normalize('NFD').replace(/[^A-Za-z0-9]/g, '').toUpperCase()
    const add = await page.evaluate((alvo) => {
      const n = (t) => String(t).normalize('NFD').replace(/[^A-Za-z0-9]/g, '').toUpperCase()
      const linhas = [...document.querySelectorAll('tr')].filter((tr) => tr.offsetParent && tr.cells.length >= 3)
      const tr = linhas.find((l) => n(l.cells[1]?.innerText || '').includes(alvo))
      if (!tr) return 'não achei na lista (' + linhas.slice(0, 12).map((l) => (l.cells[1]?.innerText || '').trim()).join(' | ') + ')'
      const b = tr.querySelector('button, a, i, img, [onclick]') && [...tr.querySelectorAll('button, a, [onclick], i, img')].pop()
      if (!b) return 'achei "' + tr.cells[1].innerText.trim() + '" mas sem botão +'
      b.click(); return 'adicionado: ' + tr.cells[0].innerText.trim() + ' ' + tr.cells[1].innerText.trim()
    }, alvoSv).catch((x) => 'erro ' + x.message)
    anota('serviço ' + servico + ': ' + add)
    await page.waitForTimeout(2000)
    await fecharAlerta('serviço')
    await foto('3b Serviço adicionado')
    await page.locator('#close_servicos').click({ timeout: 3000 }).catch(() => page.keyboard.press('Escape').catch(() => {}))
    await page.waitForTimeout(1000)
  }
  await foto('3 Serviços')

  // 4. Armação
  await aba('Armação')
  if (p.arm_modelo) {
    const r = await page.evaluate((n) => { if (typeof window.selecionarModelo === 'function') { window.selecionarModelo(n); return 'ok' } return 'função selecionarModelo não existe' }, Number(p.arm_modelo)).catch((x) => 'erro ' + x.message)
    anota(`modelo ${p.arm_modelo}: ${r}`)
  }
  if (p.arm_tipo_codigo != null) await escolher('armacao', p.arm_tipo_codigo, 'tipo de armação')
  await preencher('#mha', p.arm_mha, 'MHA'); await preencher('#mva', p.arm_mva, 'MVA')
  await preencher('#ponte', p.arm_ponte, 'ponte'); await preencher('#dma', p.arm_dma, 'DMA')
  await preencher('#diametro', p.arm_diametro, 'diâmetro')
  await escolher('situacaoAro', p.arm_situacao === 'USADO' ? 'USADO' : 'NOVO', 'situação do aro')   // a loja monta: sempre aro novo
  await foto('4 Armação')
  // clip-on: a Braslab pergunta quando o grau positivo (longe ou perto) chega a +5,00 — a loja não usa clip-on: marca "NÃO"
  // (aprovado pelo Diego em 24/12/2026). Escolhe pela palavra escrita ao lado da bolinha, não pelo valor interno do portal.
  const cl = await page.evaluate(() => {
    const radios = [...document.querySelectorAll('input[type=radio][name=Radio_Clipon]')]
    if (!radios.length || !radios.some((r) => r.offsetParent)) return { tem: false }
    const rot = (r) => { const l = (r.id && document.querySelector(`label[for="${r.id}"]`)) || r.closest('label'); let t = l ? l.innerText : ''
      if (!t) { let n = r.nextSibling; while (n && !t) { t = (n.textContent || '').trim(); n = n.nextSibling } }
      return String(t).replace(/\s+/g, ' ').trim() }
    const ops = radios.map((r) => ({ r, t: rot(r) }))
    const nao = ops.find((o) => /^n[aã]o\.?$/i.test(o.t))
    if (!nao) return { tem: true, ok: false, ops: ops.map((o) => `${o.r.id}=${o.r.value}:"${o.t}"`).join(' | ') }
    nao.r.click(); nao.r.checked = true; nao.r.dispatchEvent(new Event('change', { bubbles: true }))
    return { tem: true, ok: nao.r.checked, escolhido: `${nao.r.id}=${nao.r.value}:"${nao.t}"`, ops: ops.map((o) => `${o.r.id}=${o.r.value}:"${o.t}"`).join(' | ') }
  }).catch((x) => ({ tem: true, ok: false, ops: 'erro ' + x.message }))
  if (cl.tem) {
    anota('clip-on: ' + (cl.ok ? 'marcado NÃO (' + cl.escolhido + ')' : 'não achei a opção NÃO') + ' · opções ' + cl.ops)
    if (!cl.ok) throw new Error('A Braslab pede a informação de clip-on e não achei a opção "NÃO" na tela. Nada foi pedido. Mostre ao Claude.')
    await foto('4b Clip-on')
  }
  const inv4 = await inventario()

  // 5. Paciente e Obs.
  await aba('Paciente')
  await preencher('#paciente', String(p.cliente || '').slice(0, 60), 'paciente')
  await foto('5 Paciente')
  await aba('Obs.')
  if (p.observacao) await preencher('#message', p.observacao, 'observação')
  await foto('6 Obs')
  const inv6 = await inventario()

  if (!modoEnvio) {
    return { situacao: 'SIMULADO', relatorio: { passos: [...passos], rede: [...rede], bloqueadas: [...bloqueadas], campos: { inicio: inv0, receita: inv2, armacao: inv4, obs: inv6 } } }
  }
  // ---- modo ENVIAR ----
  const texto = await enviarPedido()
  const doTexto = (texto.match(/pedido[^0-9]{0,40}(\d{5,})/i) || [])[1] || null
  const daConsulta = await consultarPorOC(p.oc)
  const numero = daConsulta || doTexto
  const relatorio = { passos: [...passos], rede: [...rede], textoEnvio: texto.slice(0, 1500) }
  if (!numero) {
    const avisos = await lerAvisosDaTela()
    if (avisos) anota('mensagens na tela depois de enviar: ' + avisos)
    relatorio.passos = [...passos]
    const semEnvio = !rede.some((r) => /formaspagtos|modalcomprovantes|consultaDetalhada/i.test(r))
    throw Object.assign(new Error(semEnvio
      ? 'A Braslab não aceitou o pedido (o envio não saiu do portal)' + (avisos ? ': ' + avisos.slice(0, 200) : '. Veja os prints de Armação/Receita.') + ' Nada foi pedido.'
      : 'Cliquei em ENVIAR PEDIDO mas não achei o número. CONFIRA NO PORTAL antes de colocar na fila de novo.'), { relatorio })
  }
  return { situacao: 'ENVIADO', pedido: numero, relatorio }
}

// lê o valor que a Braslab mostra para cada lente com a receita do pedido (não envia nada)
async function testarPrecos(p, produtos, zerar = true) {
  if (zerar) { passos.length = 0; prints.length = 0 }
  const rx = (o) => (p.receita || []).find((x) => x.olho === o) || {}
  await entrar()
  await page.goto(`${BRASLAB}/`, { waitUntil: 'domcontentloaded' })
  await page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {})
  const menu = page.locator('a', { hasText: /^\s*Lentes\s*\+\s*servi/i }).first()
  await menu.evaluate((el) => el.click()).catch(() => {}); await page.waitForURL(/laboratorio/, { timeout: TEMPO }).catch(() => {})
  await page.locator('#longeEsfericoOD').first().waitFor({ state: 'attached', timeout: 30000 })
  await page.waitForTimeout(1500)
  const acordo = page.getByRole('button', { name: 'Estou de acordo' })
  if (await acordo.isVisible().catch(() => false)) await acordo.click()
  // a Braslab só calcula o valor com a ordem de compra preenchida (isso não grava pedido)
  await aba('Pedido')
  await preencher('#oc', p.os, 'ordem de compra')
  await aba('Receita')
  for (const o of ['OD', 'OE']) {
    const x = rx(o)
    await preencher('#longeEsferico' + o, grau(x.esf ?? 0), 'esférico ' + o)
    await preencher('#longeCilindrico' + o, x.cil ? grau(x.cil) : '', 'cilíndrico ' + o)
    await preencher('#longeEixo' + o, x.cil ? x.eixo : '', 'eixo ' + o)
    await preencher('#adicao' + o, x.ad ? grau(x.ad) : '', 'adição ' + o)
    await preencher('#dnp' + o, x.dnp, 'DNP ' + o)
    await preencher('#altura' + o, x.alt, 'altura ' + o)
  }
  await page.waitForTimeout(1500)
  const itens = []
  let k = 0
  for (const prod of produtos) {
    k++
    await escolher('tipoOD', 'M', 'tipo OD')
    await page.waitForTimeout(1500)
    const ok = await escolherProduto('linhaOD', prod)
    await page.waitForTimeout(2000)
    const incluir = page.getByText(/INCLUIR\s*\/?\s*ATUALIZAR PRODUTO/i)
    if (ok && await incluir.count()) { await incluir.first().click().catch(() => {}); await page.waitForTimeout(3500) }
    await fecharAlerta('incluir ' + prod)
    // tudo que parece preço na tela (R$), com o texto em volta
    const precos = await page.evaluate(() => [...document.querySelectorAll('body *')].filter((e) => e.offsetParent && e.childElementCount === 0 && /R\$\s*[\d.,]+/.test(e.textContent || ''))
      .map((e) => { const caixa = e.closest('tr,li,div'); return (caixa ? caixa.innerText : e.textContent).replace(/\s+/g, ' ').trim().slice(0, 140) }).filter((t, i, a) => a.indexOf(t) === i).slice(0, 25)).catch(() => [])
    // valor do par = valor final da linha desta lente ÷ quantidade (0,50 = 1 lente)
    const esc = prod.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const re = new RegExp(esc + '(?:\\s+SURF)?\\s+PR\\s+([\\d,]+)\\s+R\\$\\s*[\\d.,]+\\s+[\\d.,]+%\\s+R\\$\\s*([\\d.,]+)', 'i')
    const num = (v) => Number(String(v).replace(/\./g, '').replace(',', '.'))
    let par = null
    for (const t of precos) { const m = t.match(re); if (m && num(m[1]) > 0) { par = Math.round(num(m[2]) / num(m[1]) * 100) / 100; break } }
    anota(`${prod}: ${ok ? 'escolhido' : 'NÃO achado'} · par ${par != null ? 'R$ ' + par.toFixed(2) : 'sem valor'} · preços na tela: ${precos.join(' || ')}`)
    itens.push({ produto: prod, achado: ok, par, precos })
    await foto(`T${k} ${prod}`)
  }
  return { itens }
}

// tela de Lentes prontas: escolhe o "Tipo de Produtos", desliga FAVORITOS e liga/desliga PEDIDO EM GRADE
async function prepararProntas(tipo, grade) {
  const r = await page.evaluate(({ tipo, grade }) => {
    const n = (s) => String(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().trim()
    const out = []
    const sel = [...document.querySelectorAll('select')].find((s) => [...s.options].some((o) => /MULTIFOCAL ACABADO/i.test(o.text)))
    if (sel) {
      const o = [...sel.options].find((x) => n(x.text) === n(tipo))
      out.push('select#' + sel.id + ' opções: ' + [...sel.options].map((x) => x.text).join('|'))
      if (o && sel.value !== o.value) { if (window.jQuery) window.jQuery(sel).val(o.value).trigger('change'); else { sel.value = o.value; sel.dispatchEvent(new Event('change', { bubbles: true })) } out.push('tipo → ' + o.text) }
      else out.push(o ? 'tipo já era ' + o.text : 'tipo ' + tipo + ' não existe')
    } else out.push('select de tipo não achado')
    const fav = document.getElementById('switchFavoritos'); if (fav && fav.checked) { fav.click(); out.push('favoritos desligado') }
    const gr = document.getElementById('EscolhaGrade'); if (gr && gr.checked !== !!grade) { gr.click(); out.push('grade ' + (grade ? 'ligada' : 'desligada')) }
    return out.join(' · ')
  }, { tipo, grade }).catch((x) => 'erro ' + x.message)
  anota('tela de prontas: ' + r)
  await page.waitForTimeout(3000); await page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {})
}
// código da grade da Braslab para a C.O. A.R. 1.56: A156+025-050 (esf +0,25 cil -0,50); id do campo troca + por __ e - por _
function chaveGrade(prefixo, esf, cil) {
  const p = (v) => (Number(v) < 0 ? '-' : '+') + String(Math.round(Math.abs(Number(v)) * 100)).padStart(3, '0')
  const nome = prefixo + p(esf) + p(cil)
  return { nome, id: nome.replace(/\+/g, '__').replace(/-/g, '_') }
}
// pedido de estoque pela grade das Lentes prontas: itens = [{esf, cil, lentes}]; enviar=false para no carrinho, mostra e esvazia
async function gradeEstoque(produto, itens, enviar) {
  passos.length = 0; prints.length = 0; pusNoCarrinho = false
  await entrar()
  await page.goto(`${BRASLAB}/`, { waitUntil: 'domcontentloaded' })
  await page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {})
  const qIni = await qtdCarrinho()
  anota('carrinho antes: ' + qIni)
  if (qIni) { pusNoCarrinho = true; if (!(await esvaziarCarrinho('antes do estoque'))) throw new Error('Carrinho da Braslab com itens e não consegui esvaziar.'); await page.goto(`${BRASLAB}/`, { waitUntil: 'domcontentloaded' }) }
  const menu = page.locator('a', { hasText: /^\s*Lentes\s*prontas/i }).first()
  await menu.evaluate((el) => el.click()).catch(() => {}); await page.waitForTimeout(4000)
  await page.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {})
  await prepararProntas('VISÃO SIMPLES', true)
  const busca = page.locator('#consultaItem').first()
  if (await busca.count()) { await busca.fill(produto).catch(() => {}); await busca.press('Enter').catch(() => {}); await page.waitForTimeout(4000) }
  const alvo = norm(produto)
  const abriu = await page.evaluate((alvo) => { const n = (s) => String(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/\s+/g, ' ').trim(); const el = [...document.querySelectorAll('a,button,div,h5,h6,span,p')].filter((e) => e.offsetParent && n(e.textContent) === alvo)[0]; if (!el) return 'não achei'; (el.closest('a,button,[onclick],.card') || el).click(); return 'ok' }, alvo).catch((x) => 'erro ' + x.message)
  anota('abrir ' + alvo + ': ' + abriu)
  if (abriu !== 'ok') throw new Error('Lente de estoque não encontrada: ' + produto)
  await page.waitForTimeout(5000); await page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {})
  const prefixo = await page.evaluate(() => { const i = document.querySelector('input[data-codigo-prod]'); return i ? i.getAttribute('data-codigo-prod').replace(/[+-]\d{3}[+-]\d{3}$/, '') : null }).catch(() => null)
  anota('prefixo da grade: ' + prefixo)
  if (!prefixo) throw new Error('A grade da lente não carregou.')
  // preenche cada grau (quantidade em pares: 1 lente = 0,50)
  const res = await page.evaluate(({ itens, prefixo }) => {
    const p = (v) => (Number(v) < 0 ? '-' : '+') + String(Math.round(Math.abs(Number(v)) * 100)).padStart(3, '0')
    return itens.map((it) => {
      const nome = prefixo + p(it.esf) + p(it.cil), id = nome.replace(/\+/g, '__').replace(/-/g, '_')
      const el = document.getElementById(id)
      if (!el) return { ...it, ok: false, motivo: 'grau não existe na grade (' + nome + ')' }
      const v = (it.lentes / 2).toFixed(2).replace('.', ',')
      el.focus(); el.dispatchEvent(new Event('focus'))
      el.value = v
      el.dispatchEvent(new Event('input', { bubbles: true }))
      el.dispatchEvent(new Event('change', { bubbles: true }))
      el.dispatchEvent(new Event('blur')); el.blur()
      return { ...it, ok: true, nome, valor: el.value, estoqueBraslab: el.getAttribute('data-stock') }
    })
  }, { itens, prefixo })
  anota('grade preenchida: ' + res.map((r) => `${r.esf}/${r.cil}=${r.ok ? r.valor + ' PR' : r.motivo}${r.estoqueBraslab ? ' (disp. ' + r.estoqueBraslab + ')' : ''}`).join(' · '))
  await page.waitForTimeout(1500)
  anota('valores na tela: ' + (await txt(4000)).match(/Valores dos Itens.{0,160}/)?.[0])
  await foto('G1 Grade preenchida')
  // botão de pôr no carrinho
  const botoes = await page.evaluate(() => [...document.querySelectorAll('button,a,[onclick]')].filter((e) => e.offsetParent).map((e) => ((e.innerText || '').trim() || e.title || e.id || e.className || '').toString().replace(/\s+/g, ' ').slice(0, 40) + '{' + (e.getAttribute('onclick') || '').slice(0, 60) + '}').filter((t) => /carrinho|adicion|cart|incluir/i.test(t))).catch(() => [])
  anota('botões de carrinho: ' + botoes.join(' | '))
  const add = await page.evaluate(() => { const el = [...document.querySelectorAll('.BtnAdicionarCarrinho, #BtnAdicionarCarrinho')].find((e) => e.offsetParent) || document.querySelector('.BtnAdicionarCarrinho'); if (el) { el.click(); return 'cliquei BtnAdicionarCarrinho' } if (typeof window.add === 'function') { window.add(); return 'chamei add()' } return 'não achei' }).catch((x) => 'erro ' + x.message)
  anota('adicionar: ' + add)
  if (/não achei|erro/.test(add)) throw new Error('Botão de adicionar a grade ao carrinho não encontrado.')
  pusNoCarrinho = true
  await page.waitForTimeout(4000)
  const aviso = await page.evaluate(() => { const m = document.querySelector('.swal2-popup, .swal-modal, .sweet-alert'); return m && m.offsetParent !== null ? m.innerText.replace(/\s+/g, ' ').slice(0, 200) : '' }).catch(() => '')
  anota('aviso: ' + aviso)
  await page.locator('.swal2-cancel, .swal2-deny, button:has-text("Continuar Comprando")').first().click({ timeout: 3000 }).catch(() => {})
  await page.waitForTimeout(2000)
  const esperado = res.filter((r) => r.ok).reduce((a, r) => a + r.lentes / 2, 0)
  // o contador do topo demora a atualizar (18/12 leu 0 com 6 pares no carrinho): espera até bater
  let qtd = -1
  for (let i = 0; i < 8; i++) {
    qtd = await qtdCarrinho()
    if (Math.abs(qtd - esperado) < 0.01) break
    await page.waitForTimeout(2500)
    if (i === 3) { await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {}); await page.waitForTimeout(3000) }
  }
  anota(`carrinho (topo): ${qtd} pares (esperado ${esperado})`)
  await abrirFinalizar()
  const itF = await itensFinalizar()
  anota('tela de finalizar: ' + itF.linhas.join(' | '))
  // a quantidade que vale é a da tela de finalizar (linha do produto: "... PR 6,00 R$ ...")
  const qFin = itF.linhas.map((l) => l.match(/^\s*\d+\s.*?\bPR\s+([\d.,]+)\s+R\$/)).filter(Boolean).reduce((a, m) => a + Number(m[1].replace(/\./g, '').replace(',', '.')), 0)
  anota(`carrinho (tela de finalizar): ${qFin} pares`)
  if (qFin > 0) qtd = qFin
  await foto('G2 Tela de finalizar')
  if (!enviar) {
    const ok = await esvaziarCarrinho('fim do teste de estoque'); pusNoCarrinho = !ok
    await foto('G3 Carrinho esvaziado')
    return { situacao: 'SIMULADO', itens: res, carrinho: qtd, esperado, esvaziado: ok }
  }
  return { situacao: 'PRONTO_PARA_ENVIAR', itens: res, carrinho: qtd, esperado }
}
async function explorarEstoque(te) {
  passos.length = 0; prints.length = 0
  const limpo = (h) => h.replace(/\s(style|class)="[^"]*"/g, '').replace(/<svg[\s\S]*?<\/svg>/g, '<svg/>').replace(/<img[^>]*>/g, '<img/>').replace(/\s+/g, ' ')
  await entrar()
  await page.goto(`${BRASLAB}/`, { waitUntil: 'domcontentloaded' })
  await page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {})
  anota('carrinho: ' + await qtdCarrinho())
  const menu = page.locator('a', { hasText: /^\s*Lentes\s*prontas/i }).first()
  await menu.evaluate((el) => el.click()).catch(() => {}); await page.waitForTimeout(4000)
  await page.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {})
  // 1) IMPORTAR ARQUIVOS: como é o botão (input de arquivo?) e o texto de ajuda
  const modal = await page.evaluate(() => { const b = [...document.querySelectorAll('a,button,label,div')].find((e) => e.childElementCount <= 1 && /IMPORTAR ARQUIVOS/i.test(e.textContent || '')); const box = b && (b.closest('div')?.parentElement || b); const files = [...document.querySelectorAll('input[type=file]')].map((f) => f.outerHTML).join(' '); const ajuda = [...document.querySelectorAll('*')].find((e) => e.childElementCount > 0 && /Modelos para realizar importa/i.test(e.textContent || '') && e.textContent.length < 800); return 'BOTÃO: ' + (box ? box.outerHTML : '') + ' || FILES: ' + files + ' || AJUDA: ' + (ajuda ? ajuda.outerHTML : '') }).catch(() => '')
  anota('IMPORTAR ARQUIVOS (html): ' + limpo(modal).slice(0, 5000))
  const imgs = await page.evaluate(() => [...document.querySelectorAll('.modal img, [role=dialog] img')].filter((e) => e.offsetParent).map((e) => e.src).slice(0, 5)).catch(() => [])
  anota('imagens do modal: ' + imgs.join(' | '))
  await foto('E1 Importar arquivos')
  await page.keyboard.press('Escape').catch(() => {}); await page.waitForTimeout(1000)
  await page.locator('.modal.show .close, .modal.show [data-dismiss=modal], .modal.show button:has-text("Fechar")').first().click({ timeout: 2000 }).catch(() => {})
  await page.waitForTimeout(1000)
  // 2) PEDIDO EM GRADE: tipo VISÃO SIMPLES, sem favoritos, grade ligada; busca a lente e abre
  await prepararProntas('VISÃO SIMPLES', true)
  const busca = page.locator('#consultaItem').first()
  if (await busca.count()) { await busca.fill(te.produto || 'C.O. A.R. 1.56').catch(() => {}); await busca.press('Enter').catch(() => {}); await page.waitForTimeout(4000) }
  const alvo = norm(te.produto || 'C.O. A.R. 1.56')
  const abriu = await page.evaluate((alvo) => { const n = (s) => String(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/\s+/g, ' ').trim(); const el = [...document.querySelectorAll('a,button,div,h5,h6,span,p')].filter((e) => e.offsetParent && n(e.textContent) === alvo)[0]; if (!el) return 'não achei'; (el.closest('a,button,[onclick],.card') || el).click(); return 'ok' }, alvo).catch((x) => 'erro ' + x.message)
  anota('abrir ' + alvo + ': ' + abriu)
  await page.waitForTimeout(5000); await page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {})
  anota('tela: ' + new URL(page.url()).pathname + ' · ' + (await txt(1500)))
  const inv = await page.evaluate(() => [...document.querySelectorAll('input,select,textarea')].filter((e) => e.offsetParent).map((e) => `${e.tagName}:${e.type}#${e.id}[${e.name}]=${String(e.value).slice(0, 15)}`).slice(0, 60)).catch(() => [])
  anota('campos (' + inv.length + '): ' + inv.join(' | '))
  const tab = await page.evaluate(() => { const t = [...document.querySelectorAll('table')].filter((e) => e.offsetParent).sort((a, b) => b.querySelectorAll('input').length - a.querySelectorAll('input').length)[0]; return t ? t.outerHTML : '' }).catch(() => '')
  anota('maior tabela (html): ' + limpo(tab).slice(0, 4000))
  await foto('E2 Pedido em grade')
  await page.mouse.wheel(0, 600).catch(() => {}); await page.waitForTimeout(800); await foto('E3 Pedido em grade (rolado)')
  return { ok: true }
}

// ---------- pedido de estoque (20h) ----------
const salvarEstoque = (token, id, dados) => adm('rpc/estoque_pedido_salvar', { method: 'POST', body: JSON.stringify({ p_token: token, p_id: id, p_dados: dados }) })
async function principalEstoque(token) {
  const ok = await adm('rpc/robo_lente_token_ok', { method: 'POST', body: JSON.stringify({ p: token || '' }) })
  if (ok !== true) return { status: 401, corpo: { erro: 'acesso negado' } }
  const E = ((await adm('robo_regras?select=valor&chave=eq.estoque'))[0] || {}).valor || {}
  const modo = String(E.modo || 'DESLIGADO').toUpperCase()
  if (modo === 'DESLIGADO') return { status: 200, corpo: { estoque: 'desligado' } }
  const un = E.unidade || 'saovicente', min = Number(E.min), max = Number(E.max)
  if (!(min > 0 && max >= min)) return { status: 200, corpo: { estoque: 'regras inválidas' } }
  // não pede duas vezes no mesmo dia (vale só para pedido de verdade)
  const hoje = new Date(Date.now() - 3 * 3600000).toISOString().slice(0, 10)
  const doDia = await adm(`estoque_pedidos?select=id,situacao&unidade=eq.${un}&criado_em=gte.${hoje}T03:00:00Z&situacao=not.in.(SIMULADO,ERRO)`)
  if (modo === 'ENVIAR' && doDia.length) return { status: 200, corpo: { estoque: 'já foi feito hoje', id: doDia[0].id } }
  // saldo do Sistema ADM e o que já foi pedido e não chegou
  const saldo = await adm(`estoque_${un}?select=esf,cil,qty`)
  const pend = await adm(`estoque_pedidos?select=itens&unidade=eq.${un}&situacao=in.(AGUARDANDO,PARCIAL,ATRASADO,ENVIANDO)`)
  const k = (e, c) => Number(e).toFixed(2) + '|' + Number(c).toFixed(2), falta = {}
  pend.forEach((p) => (p.itens || []).forEach((i) => { const f = Math.max(0, (i.lentes || 0) - (i.chegou || 0)); if (f) falta[k(i.esf, i.cil)] = (falta[k(i.esf, i.cil)] || 0) + f }))
  const itens = saldo.filter((x) => Number(x.qty) < min).map((x) => ({ esf: Number(x.esf), cil: Number(x.cil), saldo: Number(x.qty), pendente: falta[k(x.esf, x.cil)] || 0 }))
    .map((x) => ({ ...x, lentes: Math.max(0, max - x.saldo - x.pendente) })).filter((x) => x.lentes > 0)
    .sort((a, b) => a.esf - b.esf || b.cil - a.cil)
  if (!itens.length) return { status: 200, corpo: { estoque: 'nada para pedir' } }
  const enviar = modo === 'ENVIAR'
  const id = await salvarEstoque(token, null, { unidade: un, situacao: enviar ? 'ENVIANDO' : 'SIMULANDO', itens: itens.map((i) => ({ ...i, chegou: 0 })) })
  modoEnvio = enviar; liberaCarrinho = true
  await abrir()
  try {
    const out = await gradeEstoque(E.lente || 'C.O. A.R. 1.56', itens, enviar)
    const naoFoi = out.itens.filter((i) => !i.ok)
    if (naoFoi.length) anota('graus que a grade não tem: ' + naoFoi.map((i) => i.esf + '/' + i.cil).join(', '))
    const pedidos = out.itens.filter((i) => i.ok).map((i) => ({ esf: i.esf, cil: i.cil, saldo: i.saldo, pendente: i.pendente, lentes: i.lentes, chegou: 0 }))
    if (!enviar) {
      await salvarEstoque(token, id, { situacao: 'SIMULADO', itens: pedidos, mensagem: passos.join(' | ').slice(0, 8000), prints: JSON.stringify(prints) })
      return { status: 200, corpo: { estoque: 'simulado', id, lentes: pedidos.reduce((a, i) => a + i.lentes, 0) } }
    }
    // de verdade: confere o carrinho, preenche a ordem de compra e envia
    if (Math.abs(out.carrinho - out.esperado) > 0.01) { const ok = await esvaziarCarrinho('quantidade diferente'); pusNoCarrinho = !ok; throw new Error(`Carrinho com ${out.carrinho} pares e o pedido pede ${out.esperado}. Não enviei.`) }
    const oc = 'EST' + hoje.slice(2).replace(/-/g, '')
    await preencher('#oc', oc, 'ordem de compra')
    const texto = await enviarPedido()
    pusNoCarrinho = false
    const numero = (texto.match(/ID do pedido\s*:?\s*(\d{5,})/i) || texto.match(/pedido[^0-9]{0,40}(\d{5,})/i) || [])[1] || await consultarPorOC(oc)
    await salvarEstoque(token, id, { situacao: numero ? 'AGUARDANDO' : 'ERRO', braslab_pedido: numero || null, itens: pedidos,
      mensagem: (numero ? '' : 'CLIQUEI EM ENVIAR MAS NÃO ACHEI O NÚMERO — CONFIRA NO PORTAL (OC ' + oc + '). ') + passos.join(' | ').slice(0, 7000), prints: JSON.stringify(prints) })
    return { status: 200, corpo: { estoque: numero ? 'enviado' : 'sem número', id, pedido: numero } }
  } catch (e) {
    await foto('erro estoque')
    if (pusNoCarrinho) await esvaziarCarrinho('depois do erro').catch(() => {})
    await salvarEstoque(token, id, { situacao: 'ERRO', mensagem: String(e.message).slice(0, 300) + ' | ' + passos.join(' | ').slice(0, 7000), prints: JSON.stringify(prints) }).catch(() => {})
    return { status: 200, corpo: { estoque: 'erro', erro: e.message } }
  } finally { liberaCarrinho = false }
}

// ---------- principal ----------
async function principal(token) {
  const ok = await adm('rpc/robo_lente_token_ok', { method: 'POST', body: JSON.stringify({ p: token || '' }) })
  if (ok !== true) return { status: 401, corpo: { erro: 'acesso negado' } }
  const regras = await adm('robo_regras?select=chave,valor')
  const R = {}; (regras || []).forEach((x) => { R[x.chave] = x.valor })
  modoEnvio = String(R.robo_modo || 'TESTE').toUpperCase() === 'ENVIAR'
  // exploração da tela de estoque na Braslab (pedido em grade / importar arquivos): só olha, não põe no carrinho
  if (R.teste_estoque && R.teste_estoque.modo) {
    const te = R.teste_estoque
    await adm('robo_regras?chave=eq.teste_estoque', { method: 'PATCH', body: JSON.stringify({ valor: {} }) })
    modoEnvio = false
    await abrir()
    let out
    try {
      if (te.modo === 'carrinho') { liberaCarrinho = true; out = await gradeEstoque(te.produto || 'C.O. A.R. 1.56', te.itens || [], false) }
      else out = await explorarEstoque(te)
    } catch (e) {
      out = { erro: String(e.message).slice(0, 300) }
      if (pusNoCarrinho) { const ok = await esvaziarCarrinho('depois do erro').catch(() => false); out.carrinho = ok ? 'esvaziado' : 'NÃO ESVAZIOU' }
    } finally { liberaCarrinho = false }
    await adm('robo_regras?on_conflict=chave', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify([{ chave: 'teste_estoque_resultado', valor: { em: new Date().toISOString(), ...out, passos: [...passos], prints } }]) })
    return { status: 200, corpo: { teste_estoque: 'feito' } }
  }
  // mapa da Haytek (Claude liga em robo_regras.teste_haytek = { modo: 'mapa', urls? }): só lê, nada é enviado
  if (R.teste_haytek && R.teste_haytek.modo) {
    const th = R.teste_haytek
    await adm('robo_regras?chave=eq.teste_haytek', { method: 'PATCH', body: JSON.stringify({ valor: {} }) })
    await abrir()
    let out
    try {
      if (th.modo === 'catalogo') {
        passos.length = 0; prints.length = 0; rede.length = 0; bloqueadas.length = 0; soLeitura = true; modoEnvio = false
        await haytekEntrar(); await haytekEmpresa((R.haytek || {}).empresa || 'SP3485')
        out = { ...(await haytekCatalogo()), bloqueadas: [...new Set(bloqueadas)] }
      } else if (th.modo === 'limpar') {
        passos.length = 0; prints.length = 0; rede.length = 0; bloqueadas.length = 0; soLeitura = true; modoEnvio = false
        await haytekEntrar(); await haytekEmpresa((R.haytek || {}).empresa || 'SP3485')
        out = { ...(await haytekLimparCarrinho()), bloqueadas: [...new Set(bloqueadas)], rede: [...new Set(rede)].slice(0, 60) }
      } else if (th.modo === 'preencher') {
        passos.length = 0; prints.length = 0; rede.length = 0; bloqueadas.length = 0; soLeitura = true; modoEnvio = false
        const ped = (await adm(`pedidos_lente?select=*&os=eq.${encodeURIComponent(th.os)}&order=oculos.asc&limit=1`))[0]
        if (!ped) throw new Error('OS não encontrada')
        ped.oc = String(ped.os)
        if (th.especial) ped._haytekEspecial = th.especial
        const pr = await haytekPreencher(ped, R)
        if (th.carrinho) await haytekCarrinhoTeste(ped, R)
        out = { os: th.os, ...pr, bloqueadas: [...new Set(bloqueadas)], rede: [...new Set(rede)].slice(0, 60) }
      } else out = await haytekMapa(th, R)
    } catch (e) { await foto('Haytek · erro'); out = { erro: String(e.message).slice(0, 300), bloqueadas: [...new Set(bloqueadas)], rede: [...new Set(rede)].slice(0, 60) } } finally { soLeitura = false; haytekCarrinho = false }
    await adm('robo_regras?on_conflict=chave', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify([{ chave: 'teste_haytek_resultado', valor: { em: new Date().toISOString(), ...out, passos: [...passos], prints } }]) })
    return { status: 200, corpo: { teste_haytek: 'feito' } }
  }
  // teste de preço (Cadastros/Claude liga em robo_regras.teste_preco = {os, produtos}): só lê valores, não envia nada
  if (R.teste_preco && R.teste_preco.os) {
    const tp = R.teste_preco
    await adm('robo_regras?chave=eq.teste_preco', { method: 'PATCH', body: JSON.stringify({ valor: {} }) })
    const ped = (await adm(`pedidos_lente?select=*&os=eq.${encodeURIComponent(tp.os)}&limit=1`))[0]
    if (!ped) return { status: 200, corpo: { teste_preco: 'OS não encontrada' } }
    modoEnvio = false
    await abrir()
    let out
    try { out = await testarPrecos(ped, tp.produtos || []) } catch (e) { out = { erro: String(e.message).slice(0, 300) } }
    await adm('robo_regras?on_conflict=chave', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify([{ chave: 'teste_preco_resultado', valor: { em: new Date().toISOString(), os: tp.os, ...out, passos: [...passos], prints } }]) })
    return { status: 200, corpo: { teste_preco: 'feito' } }
  }
  const inicio = Date.now()
  const proximo = async () => (await adm(`pedidos_lente?select=*&status=eq.APROVADO&robo_situacao=eq.AGUARDANDO&order=aprovado_em.asc&limit=1`))[0]
  const fila = [await proximo()].filter(Boolean)
  const res = { fila: fila.length, modo: modoEnvio ? 'ENVIAR' : 'TESTE', feitos: [] }
  if (!fila.length) return { status: 200, corpo: res }
  // outra chamada ainda trabalhando (pedido em PROCESSANDO há menos de 6 min): não entra junto
  const ocupado = await adm(`pedidos_lente?select=id&robo_situacao=eq.PROCESSANDO&robo_em=gt.${new Date(Date.now() - 6 * 60000).toISOString()}&limit=1`).catch(() => [])
  if (ocupado && ocupado.length) return { status: 200, corpo: { ...res, ocupado: true } }
  await abrir()
  for (let n = 0; n < MAX_PEDIDOS; n++) {
    const p0 = n === 0 ? fila[0] : (Date.now() - inicio < LIMITE_NOVO_MS ? await proximo() : null)
    if (!p0) break
    // reserva o pedido (se outra chamada já pegou, pula)
    const r = await patch(p0.id, { robo_situacao: 'PROCESSANDO', robo_em: new Date().toISOString(), robo_tentativas: (p0.robo_tentativas || 0) + 1 }, '&robo_situacao=eq.AGUARDANDO')
    if (!r || !r.length) continue
    const p = r[0]
    try {
      // ordem de compra: OS sozinha, ou OS-óculos quando a mesma OS tem mais de um pedido (6183-1, 6183-2)
      const irmaos = await adm(`pedidos_lente?select=id&os_card_id=eq.${encodeURIComponent(p.os_card_id || '')}&status=neq.CANCELADO`).catch(() => [])
      p.oc = (irmaos || []).length > 1 ? `${p.os}-${p.oculos || 1}` : String(p.os)
      lentePedida = null
      const out = await fazer(p, R)
      const agora = new Date().toISOString()
      const corpo = { robo_situacao: out.situacao, robo_mensagem: JSON.stringify(out.relatorio).slice(0, 60000), robo_print: JSON.stringify(prints), robo_em: agora }
      if (out.situacao === 'ENVIADO' && out.pedido) {
        if (lentePedida && !out.jaExistia) Object.assign(corpo, lentePedida)   // a tela mostra a lente que foi pedida de fato
        Object.assign(corpo, { status: 'ENVIADO', braslab_pedido: String(out.pedido), enviado_em: agora,
          historico: [...(p.historico || []), { em: agora, por: 'ROBÔ', acao: (out.jaExistia ? 'JÁ EXISTIA NA BRASLAB · PEDIDO ' : 'ENVIADO À BRASLAB · PEDIDO ') + out.pedido }] })
      }
      await patch(p.id, corpo)
      res.feitos.push(out.situacao)
    } catch (e) {
      await foto('erro')
      await patch(p.id, { robo_situacao: 'ERRO', robo_mensagem: JSON.stringify({ erro: String(e.message).slice(0, 300), passos, rede, bloqueadas, envio: e.relatorio?.textoEnvio }).slice(0, 60000), robo_print: JSON.stringify(prints), robo_em: new Date().toISOString() }).catch(() => {})
      res.feitos.push('ERRO')
    }
  }
  return { status: 200, corpo: res }
}

export default async function handler(req, res) {
  const token = req.headers['x-robo-token'] || (req.query && req.query.t)
  try {
    const r = (req.query && req.query.estoque) ? await principalEstoque(token) : await principal(token)
    res.status(r.status).json(r.corpo)
  } catch (e) {
    console.error('Falha geral:', e.message)
    res.status(500).json({ erro: 'falha geral', detalhe: String(e.message || e).replace(/\s+/g, ' ').slice(-900) })
  } finally {
    await navegador?.close().catch(() => {}); navegador = null
  }
}
// Robô de Pedidos de Lente (Óticas Idealize) — aprovado pelo Diego em 16/12/2026 ("pode fazezr").
// Roda na Vercel em São Paulo (a Braslab bloqueia acesso de fora do Brasil). Acordado pelo banco do ADM (pg_cron)
// a cada 5 minutos quando há pedido aprovado na fila; processa 1 pedido por chamada.
// Pega na tela "Pedidos de lente" (banco do ADM) os pedidos APROVADOS pelo diretor, entra no WebPedidos da
// Braslab e preenche o pedido em "Lentes + serviços".
//   • Modo TESTE (padrão): preenche, tira prints de cada aba e NÃO ENVIA. Salva os prints e um relatório no pedido.
//   • Modo ENVIAR: só depois que a tela de confirmação for mapeada e o Diego liberar em Cadastros.
// O log só mostra contagens: nenhum dado de cliente, nenhuma senha.
import { chromium } from 'playwright-core'
import chromiumBin from '@sparticuz/chromium'
// a Vercel roda em Amazon Linux 2023: avisa o pacote do Chromium para extrair as bibliotecas desse sistema
process.env.AWS_LAMBDA_JS_RUNTIME ||= 'nodejs22.x'

const { BRASLAB_LOGIN, BRASLAB_SENHA, HAYTEK_EMAIL, HAYTEK_SENHA } = process.env
const HAYTEK = 'https://www.haytek.com.br'
const ADM_URL = 'https://xxmrdadnchxdsfinvzsp.supabase.co'
const ADM_CHAVE = process.env.ADM_CHAVE || 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Inh4bXJkYWRuY2h4ZHNmaW52enNwIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODM0MzI2NDgsImV4cCI6MjA5OTAwODY0OH0.vq3SGXJjmqJ68rcl-nplayx4L_xhy7VMtOAkbvlsep8'
const BRASLAB = 'https://web.braslaboptical.com.br'
const TEMPO = 30000
const MAX_PEDIDOS = 3          // por chamada, um depois do outro (o carrinho da Braslab é um só)
const LIMITE_NOVO_MS = 130000  // só começa outro pedido se a chamada tem menos de 130 s (a Vercel corta em 300 s)

const espera = (ms) => new Promise((r) => setTimeout(r, ms))
const H = { apikey: ADM_CHAVE, Authorization: `Bearer ${ADM_CHAVE}`, 'Content-Type': 'application/json' }
async function adm(caminho, opc = {}) {
  const r = await fetch(`${ADM_URL}/rest/v1/${caminho}`, { ...opc, headers: { ...H, ...(opc.headers || {}) } })
  if (!r.ok) throw new Error(`ADM ${caminho.split('?')[0]}: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`)
  const t = await r.text(); return t ? JSON.parse(t) : null
}
const patch = (id, corpo, filtro = '') => adm(`pedidos_lente?id=eq.${encodeURIComponent(id)}${filtro}`,
  { method: 'PATCH', headers: { Prefer: 'return=representation' }, body: JSON.stringify(corpo) })

// ---------- regras ----------
const TIPO_COD = { 'MULTIFOCAL': 'M', 'MULTIFOCAL ACABADO': 'A', 'BIFOCAL': 'B', 'VS SURFAÇADO': 'S', 'VISÃO SIMPLES': 'L', 'INTERMEDIÁRIA': 'I' }
const norm = (s) => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/\s+/g, ' ').trim()
const grau = (v) => (v == null || v === '' ? '' : (Number(v) > 0 ? '+' : '') + Number(v).toFixed(2))

function servicoSugerido(p, R) {
  const a = (((p.pdv || {}).lentes || [])[0] || {}).atributos || {}
  const tipo = a.categoria === 'multifocal' ? 'MULTIFOCAL' : 'VISÃO SIMPLES'
  const idx = String(a.indice || ''), trat = String(a.tratamento || '').toUpperCase()
  const r = (R.regras_lente || []).find((x) => x.tipo === tipo && String(x.indice) === idx && String(x.tratamento || '').toUpperCase() === trat)
  if (r && r.servico) return r.servico
  const palavras = R.antirreflexo_identifica || ['AR', 'ANTIRREFLEXO']
  const temAR = trat.split(/\s+/).some((w) => palavras.includes(w)) || palavras.some((w) => w.length > 2 && String(p.lente_pdv || '').toUpperCase().includes(w))
  return temAR ? (R.servico_antirreflexo || 'C.O CLEAN') : ''
}

// ---------- navegador ----------
let navegador, context, page
const rede = []        // requisições que não são GET (para mapear o portal)
const bloqueadas = []
const PERIGO = /(enviar|gravar|salvar|finaliz|confirmar|incluirpedido|novopedido|cadastrarpedido|carrinho|adicionar|addcart|cart)/i
let modoEnvio = false
let liberaCarrinho = false
let pusNoCarrinho = false
let haytekCarrinho = false   // teste do carrinho da Haytek: libera só mexer no carrinho (pôr/tirar, frete, pagamento), nunca fechar pedido
let soLeitura = false     // mapa da Haytek: nada além de GET (e o login) sai do navegador
let lentePedida = null   // tipo e lente que o robô realmente pediu (gravados no pedido para a tela mostrar)

async function abrir() {
  const exe = await chromiumBin.executablePath()   // extrai o Chromium e as bibliotecas em /tmp
  // o pacote só ajusta estes caminhos quando é carregado; aqui garantimos que o Chromium ache as bibliotecas extraídas
  if (!String(process.env.LD_LIBRARY_PATH || '').includes('/tmp/al2023/lib')) process.env.LD_LIBRARY_PATH = ['/tmp/al2023/lib', process.env.LD_LIBRARY_PATH].filter(Boolean).join(':')
  process.env.FONTCONFIG_PATH ||= '/tmp/fonts'
  navegador = await chromium.launch({ executablePath: exe, args: chromiumBin.args, headless: true, env: { ...process.env } })
  context = await navegador.newContext({ locale: 'pt-BR', timezoneId: 'America/Sao_Paulo', viewport: { width: 1366, height: 900 } })
  await context.route('**/*', (route) => {
    const req = route.request(), m = req.method()
    let caminho = ''; try { caminho = new URL(req.url()).pathname } catch {}
    if (m !== 'GET') {
      rede.push(`${m} ${caminho}`)
      if (soLeitura && !/login|auth|signin|entrar|session|token/i.test(caminho)) {
        // Haytek usa GraphQL: deixa passar consultas (query) e só as mutações de login/empresa; qualquer outra mutação é barrada
        const corpo = String(req.postData() || '')
        const muts = [...corpo.matchAll(/mutation\s*([A-Za-z0-9_]*)[^{]*\{\s*([A-Za-z0-9_]+)/g)].map((x) => (x[1] || '') + ':' + x[2])
        // a Haytek faz tudo como "query" (até pôr no carrinho): olha também o nome de cada operação
        const nomesOp = [...corpo.matchAll(/(?:query|mutation)\s+([A-Za-z0-9_]+)/g)].map((x) => x[1]).concat([...corpo.matchAll(/"operationName"\s*:\s*"([^"]+)"/g)].map((x) => x[1]))
        const LEITURA = /^(User|numbersHome|loginJwt|config|Address|newCart|ConfigProduct|ProductPriceWithOptions|FreightGatewayV2|checkoutPrice|CheckoutCondition|GetOrderHistory|GetOrderStatusDetail|Get[A-Z]\w*|List\w*)$/
        const MEXE_CARR = /cart|carrinho/i
        // no teste do carrinho: deixa passar escolher entrega/pagamento/endereço; fechar pedido continua barrado
        const FECHAR = /finish|finaliz|place|createorder|create_order|confirm|submit|purchase|compra|conclu|close|fechar|send|enviar|empenh|generate|gerar/i
        const ETAPA = /freight|frete|shipping|entrega|deliver|address|endereco|payment|pagamento|condition|condicao|price|preco|cart|carrinho|method|metodo|option|opcao/i
        const perigoso = nomesOp.find((n) => !LEITURA.test(n) && (haytekCarrinho ? (FECHAR.test(n) || (!ETAPA.test(n) && /order|pedido|checkout|pay|pagar/i.test(n))) : (/order|pedido|finaliz|checkout|place|confirm|submit|purchase|compra|empenh|pay|pagar/i.test(n) || MEXE_CARR.test(n))))
        if (/graphql/i.test(caminho) && perigoso) { bloqueadas.push(`${m} ${caminho} ${perigoso}`); return route.abort() }
        const FECHA = /order|pedido|finaliz|checkout|place|confirm|submit|purchase|compra|empenh/i
        const CARR = /cart|carrinho|frete|shipping|deliver|entrega|payment|pagamento|address|endereco|coupon|cupom|remove|item/i
        const okMut = (x) => /login|logon|auth|token|refresh|session|company|empresa|switch|select|seleciona/i.test(x) || (haytekCarrinho && CARR.test(x) && !FECHA.test(x))
        const okGql = /graphql/i.test(caminho) && (!muts.length || muts.every(okMut))
        if (!/graphql/i.test(caminho) && haytekCarrinho && /cart|carrinho/i.test(caminho) && !FECHA.test(caminho)) { rede.push(`${m} ${caminho} (carrinho)`); return route.continue() }
        if (okGql) { rede.push(`${m} ${caminho} ${muts.join(',') || 'query'} ${(corpo.match(/"operationName"\s*:\s*"([^"]+)"/) || [])[1] || ''}`); return route.continue() }
        const lixo = /collect|decide|cartographer|observability|metrics|\/mas$/i.test(caminho)   // estatísticas do site: pode barrar
        if (!lixo) bloqueadas.push(`${m} ${caminho} ${muts.join(',')}`)
        return route.abort()
      }
      // no modo TESTE nada que pareça gravar pedido sai do navegador
      if (!modoEnvio && PERIGO.test(caminho) && !/auth|login/i.test(caminho)) {
        // teste das prontas: deixa mexer no carrinho (pôr e tirar), mas nunca finalizar pedido
        const soCarrinho = liberaCarrinho && /(carrinho|cart|adicionar|remov|exclu|limpar)/i.test(caminho) && !/(finaliz|enviar|confirmar|novopedido|cadastrarpedido|incluirpedido|gravarpedido)/i.test(caminho)
        if (!soCarrinho) { bloqueadas.push(`${m} ${caminho}`); return route.abort() }
      }
    }
    return route.continue()
  })
  context.setDefaultTimeout(TEMPO)
  page = await context.newPage()
  page.on('dialog', async (d) => { rede.push('DIALOGO: ' + d.message().slice(0, 160)); await d.dismiss().catch(() => {}) })
}

async function entrar() {
  if (!BRASLAB_LOGIN || !BRASLAB_SENHA) throw new Error('Login da Braslab não configurado (Secrets).')
  await page.goto(`${BRASLAB}/auth/login?acesso=braslab-prod&sistema=otica`, { waitUntil: 'domcontentloaded' })
  if (!new URL(page.url()).pathname.startsWith('/auth')) return
  await page.waitForTimeout(3000)
  const u = page.locator('#usuario, input[name=usuario]').first()
  const achou = await u.waitFor({ timeout: 20000 }).then(() => true).catch(() => false)
  if (!achou) {
    // diagnóstico do login (sem dados de cliente): caminho, título, campos e começo do texto
    const d = await page.evaluate(() => ({ caminho: location.pathname + location.search, titulo: document.title.slice(0, 80),
      campos: [...document.querySelectorAll('input,button')].map((e) => `${e.tagName}:${e.type || ''}:${e.id || e.name || ''}:${e.placeholder || e.innerText || ''}`.slice(0, 80)).slice(0, 20),
      texto: (document.body?.innerText || '').replace(/\s+/g, ' ').slice(0, 400) })).catch(() => ({}))
    console.log('Login Braslab — tela encontrada:', JSON.stringify(d))
    await foto('login')
    throw new Error('Tela de login da Braslab diferente do esperado: ' + JSON.stringify(d).slice(0, 600))
  }
  await u.fill(BRASLAB_LOGIN)
  await page.locator('#senha, input[name=senha]').first().fill(BRASLAB_SENHA)
  await page.locator('form button[type=submit], form button:has-text("ENTRAR"), form input[type=submit]').first().click()
  const ok = await page.waitForURL((x) => !x.pathname.startsWith('/auth'), { timeout: TEMPO }).then(() => true).catch(() => false)
  if (!ok) throw new Error('A Braslab recusou o login do robô.')
}

const prints = []
async function foto(nome) {
  const b = await page.screenshot({ type: 'jpeg', quality: 45, fullPage: false }).catch(() => null)
  if (b) prints.push({ nome, img: 'data:image/jpeg;base64,' + b.toString('base64') })
}
async function aba(nome) {
  const t = page.getByRole('tab', { name: nome })
  if (await t.count()) { await t.first().click().catch(() => {}); await page.waitForTimeout(700) }
}
// inventário dos campos visíveis: id, name, tipo, valor e opções — serve para mapear o formulário
async function inventario() {
  return page.evaluate(() => [...document.querySelectorAll('input,select,textarea')].filter((e) => e.offsetParent || e.tagName === 'SELECT')
    .map((e) => {
      const o = { t: e.tagName.toLowerCase() + (e.type ? ':' + e.type : ''), id: e.id || undefined, n: e.name || undefined }
      if (e.tagName === 'SELECT') { o.v = e.value; o.op = e.options.length; o.ex = [...e.options].slice(0, 4).map((x) => x.value + '=' + x.text.slice(0, 30)) }
      else if (e.type !== 'password') o.v = String(e.value || '').slice(0, 40)
      return o
    }).filter((o) => o.id || o.n).slice(0, 160))
}
const passos = []
const anota = (s) => { passos.push(s); console.log('·', s.replace(/\d{3,}/g, '#')) }

async function preencher(seletor, valor, rotulo) {
  if (valor == null || valor === '') return
  const e = page.locator(seletor).first()
  if (!(await e.count())) { anota(`campo não encontrado: ${rotulo}`); return }
  try { await e.fill(String(valor), { timeout: 5000 }); await e.dispatchEvent('change').catch(() => {}); await e.dispatchEvent('blur').catch(() => {}) }
  catch (x) { anota(`não preencheu ${rotulo}: ${String(x.message).slice(0, 80)}`) }
}
// selects com select2: muda pelo jQuery (dispara o onchange do portal); sem jQuery usa selectOption
async function escolher(id, valor, rotulo) {
  const ok = await page.evaluate(({ id, valor }) => {
    const el = document.getElementById(id); if (!el) return 'sem campo'
    const n = (s) => String(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().trim()
    const opt = [...el.options].find((o) => o.value === String(valor)) || [...el.options].find((o) => n(o.text).startsWith(n(valor)))
    if (!opt) return 'sem opção (' + [...el.options].slice(0, 6).map((o) => o.value + '=' + o.text.slice(0, 15)).join('|') + ')'
    if (window.jQuery) window.jQuery(el).val(opt.value).trigger('change')
    else { el.value = opt.value; el.dispatchEvent(new Event('change', { bubbles: true })) }
    return 'ok'
  }, { id, valor }).catch((x) => 'erro ' + x.message)
  anota(`${rotulo}: ${ok}`)
  return ok === 'ok'
}
// espera a lista de produtos carregar e escolhe o produto pelo nome
async function escolherProduto(id, nome) {
  const alvo = norm(nome)
  const achou = await page.waitForFunction(({ id }) => { const el = document.getElementById(id); return el && el.options.length > 1 }, { id }, { timeout: 25000 }).then(() => true).catch(() => false)
  if (!achou) { anota(`lista de produtos ${id} não carregou`); return false }
  const r = await page.evaluate(({ id, alvo }) => {
    const n = (s) => String(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/\s+/g, ' ').trim()
    const el = document.getElementById(id), ops = [...el.options]
    const o = ops.find((x) => n(x.text) === alvo) || ops.find((x) => n(x.text).startsWith(alvo)) || ops.find((x) => n(x.text).includes(alvo))
    if (!o) return { ok: false, total: ops.length, ex: ops.slice(1, 6).map((x) => x.text.slice(0, 40)) }
    if (window.jQuery) window.jQuery(el).val(o.value).trigger('change'); else { el.value = o.value; el.dispatchEvent(new Event('change', { bubbles: true })) }
    return { ok: true, texto: o.text }
  }, { id, alvo })
  anota(`produto ${id}: ${r.ok ? 'escolhido ' + r.texto : 'NÃO achado entre ' + r.total + ' (ex.: ' + (r.ex || []).join(' | ') + ')'}`)
  return r.ok
}

// estado dos campos de lente (tipo, código e linha) dos dois olhos
async function estadoLentes() {
  return page.evaluate(() => ['OD', 'OE'].map((o) => { const g = (id) => document.getElementById(id); const l = g('linha' + o)
    return `${o} tipo=${g('tipo' + o)?.value || ''} cod=${g('codigo' + o)?.value || ''} linha=${l?.value || ''}(${l?.options.length || 0} opções)` }).join(' · ')).catch((x) => 'erro ' + x.message)
}
// fecha o aviso do portal (SweetAlert), anotando o texto dele
async function fecharAlerta(onde) {
  const t = await page.evaluate(() => { const m = document.querySelector('.swal2-popup, .swal-modal, .sweet-alert'); return m && m.offsetParent !== null ? m.innerText.replace(/\s+/g, ' ').slice(0, 200) : '' }).catch(() => '')
  if (t) { anota(`aviso do portal (${onde}): ${t}`); await page.locator('.swal2-confirm, .swal-button, .confirm').first().click({ timeout: 3000 }).catch(() => {}); await page.waitForTimeout(500) }
}

// ---------- LENTES PRONTAS (visão simples e multifocal sem cilíndrico) ----------
// Escolhe a regra de pronta para o pedido (Cadastros → regras "prontas"); null = não vai por pronta
function escolherPronta(p, R) {
  const a = (((p.pdv || {}).lentes || [])[0] || {}).atributos || {}
  const trat = String(a.tratamento || '').toUpperCase(), idx = String(a.indice || '')
  const semCil = (p.receita || []).every((x) => !Number(x.cil))
  const tipo = a.categoria === 'multifocal' ? (semCil ? 'MULTIFOCAL SEM CILÍNDRICO' : null) : 'VISÃO SIMPLES'
  if (!tipo) return null
  // armação que exige poli 1.59 (Cadastros → grau e armação) não vai por pronta
  const poli = ((R.grau_armacao || {}).armacao_poli || []).map(norm)
  if (p.arm_tipo && poli.includes(norm(p.arm_tipo))) return null
  return (R.prontas || []).find((r) => r.tipo === tipo && String(r.tratamento || '').toUpperCase() === trat && (!r.indice || String(r.indice) === idx)) || null
}
// grau de cada olho para a pronta. Visão simples: a OS do PDV diz se é para LONGE ou PERTO (visao_simples_para).
// PERTO usa o esférico de perto; LONGE o de longe. Cilíndrico sempre negativo (transposição).
function grausPronta(p, multifocal) {
  const rx = p.receita || []
  const para = String((p.pdv || {}).visao_simples_para || '').toUpperCase()
  const semLonge = rx.every((x) => x.esf == null && !Number(x.cil))
  const perto = !multifocal && (para === 'PERTO' || (!para && semLonge && rx.some((x) => x.esf_perto != null || Number(x.ad))))
  return ['OD', 'OE'].map((o) => {
    const x = rx.find((y) => y.olho === o) || {}
    let esf = Number(x.esf || 0), cil = Number(x.cil || 0)
    if (perto) esf = x.esf_perto != null && x.esf_perto !== '' ? Number(x.esf_perto) : Number(x.esf || 0) + Number(x.ad || 0)
    if (cil > 0) { esf = esf + cil; cil = -cil }
    return { olho: o, esf: Math.round(esf * 100) / 100, cil: Math.round(cil * 100) / 100, ad: multifocal ? Number(x.ad || 0) : null, perto }
  })
}
// versão da lente para cilíndrico alto: "... ACIMA DE 200", "... CIL. ACIMA 2.00", "... CIL. ACIMA 4.00"
function varianteCil(base, nomes, cilMax) {
  const b = norm(base)
  const lim = (n) => { const r = n.slice(b.length).trim(); const m = r.match(/^(CIL\.?\s*)?ACIMA\s*(DE\s*)?(\d)[.,]?(\d\d)$/); return m ? Number(m[3] + '.' + m[4]) : null }
  const ops = [...new Set(nomes.map(norm))].filter((n) => n.startsWith(b + ' ')).map((n) => ({ n, lim: lim(n) })).filter((x) => x.lim != null && cilMax > x.lim)
  ops.sort((a, c) => c.lim - a.lim)
  return ops[0] ? ops[0].n : null
}
async function fazerPronta(p, R, regra) {
  // prontas ainda em teste: só consulta e mexe no carrinho; nunca finaliza pedido
  // envio de verdade só com os dois ligados: robo_modo = ENVIAR e prontas_modo = ENVIAR
  const envioAntes = modoEnvio; modoEnvio = envioAntes && String(R.prontas_modo || 'TESTE').toUpperCase() === 'ENVIAR'; liberaCarrinho = true
  pusNoCarrinho = false
  try { return await fazerProntaTeste(p, R, regra) }
  catch (e) {
    // se o robô já tinha posto algo no carrinho, tira antes de sair
    if (pusNoCarrinho) { const ok = await esvaziarCarrinho('depois do erro').catch(() => false); await foto('carrinho depois do erro'); if (!ok) e.message = 'CARRINHO DA BRASLAB FICOU COM ITENS DO TESTE — esvazie no portal. ' + e.message }
    throw e
  } finally { modoEnvio = envioAntes; liberaCarrinho = false }
}
const txt = async (n) => (await page.locator('body').innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, n)
// lê "QTDE. DE ITENS" do carrinho no topo
async function qtdCarrinho() {
  const t = await txt(4000); const m = t.match(/QTDE\.? DE ITENS\s+([\d.,]+)/i)
  if (!m) { anota('não consegui ler a quantidade do carrinho'); return -1 }
  return Number(m[1].replace(/\./g, '').replace(',', '.'))
}
// html enxuto de um pedaço da tela (para mapear)
async function htmlDe(seletor, n = 2500) {
  return page.evaluate(({ seletor, n }) => { const e = document.querySelector(seletor); if (!e) return ''
    return e.outerHTML.replace(/\s(style|class)="[^"]*"/g, '').replace(/<svg[\s\S]*?<\/svg>/g, '<svg/>').replace(/\s+/g, ' ').slice(0, n) }, { seletor, n }).catch(() => '')
}
// abre a tela do pedido de prontas (/gravarAtacado) pelo carrinho do topo
async function abrirFinalizar() {
  if (new URL(page.url()).pathname === '/gravarAtacado') return true
  const v = page.getByText(/VISUALIZAR PEDIDO/i).first()
  if (await v.count()) { await v.evaluate((e) => e.click()).catch(() => {}); await page.waitForTimeout(4000) }
  if (new URL(page.url()).pathname !== '/gravarAtacado') {
    // o carrinho do topo às vezes demora a atualizar e o botão não aparece: abre a tela de finalizar direto
    anota('botão VISUALIZAR PEDIDO não achado/sem efeito: abrindo /gravarAtacado direto')
    await page.goto(new URL('/gravarAtacado', page.url()).href, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {})
    await page.waitForTimeout(3000)
  }
  await page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {})
  return new URL(page.url()).pathname === '/gravarAtacado'
}
// itens da tela de finalizar: html da tabela e os controles de cada linha
async function itensFinalizar() {
  return page.evaluate(() => {
    const t = [...document.querySelectorAll('table')].find((x) => /C[ÓO]DIGO/i.test(x.innerText) && /PRODUTO/i.test(x.innerText))
    if (!t) return { html: '', linhas: [] }
    const limpo = (h) => h.replace(/\s(style)="[^"]*"/g, '').replace(/<svg[\s\S]*?<\/svg>/g, '<svg/>').replace(/\s+/g, ' ')
    const linhas = [...t.querySelectorAll('tbody tr')].filter((tr) => tr.querySelector('td')).map((tr) => tr.innerText.replace(/\s+/g, ' ').trim().slice(0, 100))
    return { html: limpo(t.outerHTML).slice(0, 3000), linhas }
  }).catch(() => ({ html: '', linhas: [] }))
}
// tira tudo do carrinho da loja (só itens que o robô pôs, ou com autorização no Cadastros)
async function esvaziarCarrinho(onde) {
  for (let i = 0; i < 8; i++) {
    const q = await qtdCarrinho()
    if (q === 0) { anota(`carrinho (${onde}): vazio`); return true }
    if (!(await abrirFinalizar())) return false
    const it = await itensFinalizar()
    if (i === 0) anota(`carrinho (${onde}) itens: ${it.linhas.join(' | ')} · html ${it.html}`)
    const r = await page.evaluate(() => {
      const t = [...document.querySelectorAll('table')].find((x) => /C[ÓO]DIGO/i.test(x.innerText) && /PRODUTO/i.test(x.innerText))
      const raiz = t || document
      const cands = [...raiz.querySelectorAll('a,button,i,img,span,[onclick]')].filter((e) => e.offsetParent !== null)
      const sinal = (e) => [e.textContent, e.title, e.getAttribute('aria-label'), e.className, e.getAttribute('onclick'), e.getAttribute('src'), e.getAttribute('href')].join(' ')
      const el = cands.find((e) => /remov|exclu|delet|lixeira|trash|lixo|apagar/i.test(sinal(e)))
      if (!el) return 'nenhum controle de remover · ' + cands.slice(0, 12).map((e) => e.tagName + ':' + sinal(e).replace(/\s+/g, ' ').trim().slice(0, 60)).join(' || ')
      const c = el.closest('a,button,[onclick]') || el; c.click(); return 'cliquei ' + sinal(c).replace(/\s+/g, ' ').trim().slice(0, 80)
    }).catch((x) => 'erro ' + x.message)
    anota(`remover (${onde}): ${r}`)
    if (/nenhum controle|erro/.test(r)) return false
    await page.waitForTimeout(2000)
    // confirma a remoção no aviso do portal
    const sw = await page.evaluate(() => { const m = document.querySelector('.swal2-popup, .swal-modal, .sweet-alert'); return m && m.offsetParent !== null ? m.innerText.replace(/\s+/g, ' ').slice(0, 200) : '' }).catch(() => '')
    if (sw) { anota('aviso ao remover: ' + sw); await page.locator('.swal2-confirm, .swal-button--confirm, .confirm').first().click({ timeout: 3000 }).catch(() => {}) }
    await page.waitForTimeout(3000); await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {})
  }
  const q = await qtdCarrinho(); anota(`carrinho (${onde}) depois de esvaziar: ${q}`); return q === 0
}
async function fazerProntaTeste(p, R, regra) {
  const multifocal = regra.tipo !== 'VISÃO SIMPLES'
  const graus = grausPronta(p, multifocal)
  const cilMax = Math.max(...graus.map((g) => Math.abs(g.cil)))
  const para = (p.pdv || {}).visao_simples_para
  anota(`LENTES PRONTAS · regra ${regra.tipo} ${regra.indice || ''} ${regra.tratamento} → ${regra.produto} · modo ${String(R.prontas_modo || 'TESTE')}${para ? ' · OS do PDV: visão simples para ' + para : ''}`)
  anota('graus: ' + graus.map((g) => `${g.olho} esf ${grau(g.esf)} cil ${grau(g.cil)}${g.ad ? ' ad ' + grau(g.ad) : ''}`).join(' · ') + (graus[0].perto ? ' (PERTO)' : ' (LONGE)'))
  await entrar()
  const existente = await consultarPorOC(p.oc)
  if (existente) anota('ATENÇÃO: já existe pedido na Braslab com esta OS')
  if (existente && modoEnvio) return { situacao: 'ENVIADO', pedido: existente, jaExistia: true, relatorio: { passos: [...passos], aviso: 'já existia pedido na Braslab com esta ordem de compra; não foi feito outro' } }
  await page.goto(`${BRASLAB}/`, { waitUntil: 'domcontentloaded' })
  await page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {})
  const qIni = await qtdCarrinho()
  anota(`carrinho da loja antes de começar: ${qIni}`)
  // carrinho com itens: apaga tudo antes (evita pedido duplicado); os itens apagados ficam anotados no relatório
  if (qIni) { if (!(await esvaziarCarrinho('antes de começar'))) throw new Error('O carrinho da Braslab tinha itens e não consegui esvaziar. Esvazie no portal.'); await page.goto(`${BRASLAB}/`, { waitUntil: 'domcontentloaded' }); await page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {}) }
  const abrirProntas = async () => {
    const menu = page.locator('a', { hasText: /^\s*Lentes\s*prontas/i }).first()
    if (await menu.count()) { await menu.evaluate((el) => el.click()).catch(() => {}); await page.waitForTimeout(4000) }
    else anota('menu Lentes prontas não encontrado')
    await page.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {})
  }
  await abrirProntas()
  const urlProntas = page.url()   // endereço da tela de Lentes prontas, para voltar direto no segundo olho
  // o portal lembra o último tipo/favoritos escolhidos por quem usou: acerta antes de buscar
  await prepararProntas(multifocal ? 'MULTIFOCAL ACABADO' : 'VISÃO SIMPLES', false)
  await foto('P1 Lentes prontas')
  const busca = page.locator('#consultaItem, input[type=search], input[placeholder*="esquis" i], input[placeholder*="usca" i], input[placeholder*="roduto" i]').first()
  const termo = regra.produto
  if (await busca.count()) { await busca.fill(termo).catch(() => {}); await busca.press('Enter').catch(() => {}); await page.waitForTimeout(4000); anota('buscou: ' + termo) }
  else anota('campo de busca não encontrado na tela de prontas')
  const nomes = await page.evaluate(() => [...document.querySelectorAll('a,button,div,span,h5,h6,p')].filter((e) => e.offsetParent && e.childElementCount === 0 && /C\.?O\.?|MULTI/i.test(e.textContent || '')).map((e) => e.textContent.replace(/\s+/g, ' ').trim()).filter((t) => t.length > 3 && t.length < 90)).catch(() => [])
  anota('produtos na tela: ' + [...new Set(nomes)].join(' | '))
  // lente de cada olho: a versão "CIL ACIMA DE 2.00" só no olho com cilíndrico acima de 2,00 (o outro olho usa a normal)
  // regras em Cadastros → Cilíndrico alto (robo_regras.cil_alto): [{ base, acima, produto }]
  const regrasCil = Array.isArray(R.cil_alto) ? R.cil_alto : []
  let base = norm(regra.produto)
  const inv = regrasCil.find((x) => norm(x.produto) === base)
  if (inv) { base = norm(inv.base); anota(`escolhida a lente de cilíndrico alto; olho a olho a partir da normal ${base}`) }
  const produtoDoOlho = (g) => {
    if (multifocal) return base
    const c = Math.abs(g.cil)
    const r = regrasCil.filter((x) => norm(x.base) === base && c > Number(x.acima)).sort((a, b) => Number(b.acima) - Number(a.acima))[0]
    if (r) return norm(r.produto)
    if (c <= 2) return base
    const v = varianteCil(base, nomes, c)
    if (!v) throw new Error(`Cilíndrico ${grau(g.cil)} (${g.olho}): falta a regra de cilíndrico alto para ${base} em Cadastros → Cilíndrico alto. Nada foi pedido.`)
    anota(`${g.olho}: sem regra cadastrada para ${base}; usou pelo nome ${v}`)
    return v
  }
  graus.forEach((g) => { g.produto = produtoDoOlho(g); if (g.produto !== base) anota(`${g.olho}: cilíndrico ${grau(g.cil)} acima de -2,00 → usa ${g.produto}`) })
  lentePedida = { braslab_tipo: multifocal ? 'MULTIFOCAL ACABADO' : 'VISÃO SIMPLES', braslab_produto: [...new Set(graus.map((g) => g.produto))].join(' + ') }
  let aberto = null
  const abrirProduto = async (produto) => {
    if (aberto === produto) return
    if (aberto) {   // outro produto já aberto: volta para Lentes prontas e busca de novo
      // fecha o aviso "Itens adicionados ao carrinho" e recomeça do início do portal (o carrinho fica guardado)
      await page.getByText(/Continuar Comprando/i).first().click({ timeout: 3000 }).catch(() => {})
      await page.goto(urlProntas, { waitUntil: 'domcontentloaded' }).catch(() => {}); await page.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {}); await page.waitForTimeout(3000)
      let tem = await page.evaluate(() => [...document.querySelectorAll('select')].some((s) => [...s.options].some((o) => /MULTIFOCAL ACABADO/i.test(o.text)))).catch(() => false)
      if (!tem) { await abrirProntas(); tem = await page.evaluate(() => [...document.querySelectorAll('select')].some((s) => [...s.options].some((o) => /MULTIFOCAL ACABADO/i.test(o.text)))).catch(() => false) }
      await prepararProntas(multifocal ? 'MULTIFOCAL ACABADO' : 'VISÃO SIMPLES', false)
      anota(`reabriu Lentes prontas para ${produto}: ${new URL(urlProntas).pathname} → ${new URL(page.url()).pathname} · tela ok=${tem} · carrinho ${await qtdCarrinho()}`)
      const b2 = page.locator('#consultaItem, input[type=search], input[placeholder*="esquis" i], input[placeholder*="usca" i], input[placeholder*="roduto" i]').first()
      if (await b2.count()) { await b2.fill(termo).catch(() => {}); await b2.press('Enter').catch(() => {}); await page.waitForTimeout(4000) }
    }
    const clicar = () => page.evaluate((alvo) => {
      const n = (s) => String(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/\s+/g, ' ').trim()
      const el = [...document.querySelectorAll('a,button,div,h5,h6,span,p')].filter((e) => e.offsetParent && n(e.textContent) === alvo)[0]
      if (!el) return 'não achei "' + alvo + '"'
      const c = el.closest('a,button,[onclick],.card') || el; c.click(); return 'ok'
    }, produto).catch((x) => 'erro ' + x.message)
    let abriu = await clicar()
    if (abriu !== 'ok') {   // não estava na lista da busca: busca pelo nome da própria lente
      const b3 = page.locator('#consultaItem, input[type=search], input[placeholder*="esquis" i], input[placeholder*="usca" i], input[placeholder*="roduto" i]').first()
      if (await b3.count()) { await b3.fill(produto).catch(() => {}); await b3.press('Enter').catch(() => {}); await page.waitForTimeout(4000) }
      abriu = await clicar()
    }
    anota(`abrir ${produto}: ${abriu}`)
    if (abriu !== 'ok') throw new Error(`Produto ${produto} não encontrado nas Lentes prontas.`)
    await page.waitForTimeout(4000); await page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {})
    anota('tela do produto: ' + new URL(page.url()).pathname)
    aberto = produto
  }
  await abrirProduto(graus[0].produto)
  // um par: mesmo grau nos dois olhos = 1 linha com 1,00 PR; graus diferentes = 0,50 PR em cada
  const iguais = graus[0].esf === graus[1].esf && graus[0].cil === graus[1].cil && graus[0].ad === graus[1].ad && graus[0].produto === graus[1].produto
  // multifocal acabado: precisa do campo de adição na tela; sem ele não põe nada no carrinho
  let campoAd = null, campoEsfMf = null
  if (multifocal) {
    campoAd = await page.evaluate(() => { const l = [...document.querySelectorAll('label,p,span,div')].find((x) => x.childElementCount === 0 && /^\s*adi[cç][aã]o\s*$/i.test(x.textContent)); const box = l && (l.closest('div')?.parentElement || l.parentElement); const i = (l && l.htmlFor && document.getElementById(l.htmlFor)) || (box && box.querySelector('input,select')); return i && i.id ? '#' + i.id : null }).catch(() => null)
    const inv = await inventario()
    anota('tela do multifocal acabado: campo adição=' + campoAd + ' · campos ' + JSON.stringify(inv.filter((x) => /Pedido/i.test(x.id || '')).slice(0, 10)))
    await foto('P2 Multifocal acabado')
    if (!campoAd) throw new Error('Tela do multifocal acabado sem campo de adição reconhecido — o robô não pediu. Mostre ao Claude para mapear.')
    campoEsfMf = await page.evaluate(() => {
      if (document.getElementById('PedidoAtacado_Esferico')) return '#PedidoAtacado_Esferico'
      if (document.getElementById('Grau')) return '#Grau'   // tela /mapaunico do multifocal acabado: campo "Grau" (longe)
      const l = [...document.querySelectorAll('label,p,span,div,strong')].find((x) => x.childElementCount === 0 && /^\s*(esf[eé]rico|longe|grau( de)? longe|l\/g|esf\.?)\s*$/i.test(x.textContent))
      const box = l && (l.closest('div')?.parentElement || l.parentElement)
      const i = (l && l.htmlFor && document.getElementById(l.htmlFor)) || (box && box.querySelector('input,select'))
      return i && i.id ? '#' + i.id : null
    }).catch(() => null)
    anota('multifocal acabado: campo do grau de longe=' + campoEsfMf + ' · todos os campos ' + JSON.stringify(inv.filter((x) => x.id && x.vis !== false).map((x) => x.id).slice(0, 40)))
    if (!campoEsfMf) throw new Error('Tela do multifocal acabado sem campo de esférico/longe reconhecido — o robô não pediu nada. Mostre ao Claude para mapear.')
  }
  const lotes = iguais ? [{ olhos: 'OD+OE', g: graus[0], qtd: 1, produto: graus[0].produto }] : graus.map((g) => ({ olhos: g.olho, g, qtd: 0.5, produto: g.produto }))
  let k = 0
  for (const l of lotes) {
    k++
    if (l.produto && l.produto !== aberto) await abrirProduto(l.produto)
    await preencher(campoEsfMf || '#PedidoAtacado_Esferico', grau(l.g.esf), 'esférico')
    await preencher('#PedidoAtacado_Cilindrico', l.g.cil ? grau(l.g.cil) : '', 'cilíndrico')
    if (!l.g.cil) await page.locator('#PedidoAtacado_Cilindrico').fill('').catch(() => {})
    if (campoAd) await preencher(campoAd, grau(l.g.ad), 'adição')
    const pesq = page.getByText(/PESQUISAR PRODUTOS/i).first()
    await pesq.click().catch(() => {}); await page.waitForTimeout(5000)
    // bloco "Resultado da Pesquisa": acha o container, mostra o html e marca o item
    const r = await page.evaluate(({ qtd, olhos, esf, ad }) => {
      const vis = (e) => e.offsetParent !== null
      const tit = [...document.querySelectorAll('h1,h2,h3,h4,h5,h6,div,span,p,label,strong')].filter(vis).find((e) => e.childElementCount === 0 && /Resultado da Pesquisa/i.test(e.textContent))
      if (!tit) return { ok: false, msg: 'título Resultado da Pesquisa não achado' }
      let box = tit; while (box && !(/DESCRI/i.test(box.innerText) && box.querySelectorAll('input').length > 1)) box = box.parentElement
      if (!box) return { ok: false, msg: 'container do resultado não achado' }
      const limpo = (h) => h.replace(/\s(style|class)="[^"]*"/g, '').replace(/<svg[\s\S]*?<\/svg>/g, '<svg/>').replace(/\s+/g, ' ')
      const html = limpo(box.outerHTML).slice(0, 4000)
      const cks = [...box.querySelectorAll('input[type=checkbox]')].filter((c) => !/todos/i.test((c.closest('label,div,th,td')?.innerText || '') + c.id + c.name))
      const itens = cks.map((c) => { const q0 = document.getElementById(c.id.replace(/_checkbox$/, '')); return { c, lin: null, txt: q0 ? q0.name.split('|').pop() : c.name } })
      // multifocal acabado: um item por olho ("... O/D" e "... O/E", 0,50 PR cada); confere longe e adição do item
      const olhoDe = (t) => (/O\/D\s*$/i.test(t) ? 'OD' : /O\/E\s*$/i.test(t) ? 'OE' : null)
      const porOlho = itens.length && itens.every((x) => olhoDe(x.txt))
      let escolha, qtdItem = qtd
      if (porOlho) {
        const quero = olhos === 'OD+OE' ? ['OD', 'OE'] : [olhos]
        escolha = itens.filter((x) => quero.includes(olhoDe(x.txt)))
        if (escolha.length !== quero.length) return { ok: false, msg: `resultado sem o item de ${quero.join(' e ')}: ` + itens.map((x) => x.txt).join(' | '), html }
        qtdItem = 0.5
        const num = (m) => (m ? Number(m[1].replace(',', '.')) : null)
        for (const x of escolha) {
          const lg = num(x.txt.match(/L\/G\s*([+-]?\d+,\d+)/i)), a = num(x.txt.match(/\bA\s*([+-]?\d+,\d+)/))
          if (lg == null || Math.abs(lg - esf) > 0.001 || (ad != null && a != null && Math.abs(a - ad) > 0.001)) return { ok: false, msg: `item com grau diferente do pedido (longe ${esf}, adição ${ad}): ${x.txt}`, html }
        }
      } else {
        if (itens.length !== 1) return { ok: false, msg: `resultado com ${itens.length} itens: ` + itens.map((x) => x.txt).join(' | '), html }
        escolha = [itens[0]]
      }
      const v = qtdItem.toFixed(2).replace('.', ',')
      const feitos = escolha.map((it) => {
        if (!it.c.checked) it.c.click()
        const q = document.getElementById(it.c.id.replace(/_checkbox$/, '')) || [...(it.lin || box).querySelectorAll('input')].find((x) => x.type !== 'checkbox' && x.type !== 'hidden' && vis(x))
        if (q) { q.focus(); q.value = v; ['input', 'change', 'keyup', 'blur'].forEach((ev) => q.dispatchEvent(new Event(ev, { bubbles: true }))) }
        return { desc: it.txt, marcado: it.c.checked, qtdCampo: q ? (q.id || q.name || 'sem id') + '=' + q.value : 'sem campo de qtde' }
      })
      return { ok: true, desc: feitos.map((f) => f.desc).join(' + '), itens: feitos, html }
    }, { qtd: l.qtd, olhos: l.olhos, esf: l.g.esf, ad: l.g.ad ?? null }).catch((x) => ({ ok: false, msg: 'erro ' + x.message }))
    anota(`${l.olhos}: resultado (html) ${r.html || ''}`); delete r.html
    anota(`${l.olhos}: linha ${JSON.stringify(r)}`)
    await foto(`P${2 + k} Resultado ${l.olhos}`)
    if (!r.ok) throw new Error(`Lente pronta ${l.olhos} ${grau(l.g.esf)} ${grau(l.g.cil)}: ${r.msg}`)
    // botão de colocar no carrinho
    const botoes = await page.evaluate(() => [...document.querySelectorAll('button,a,input[type=button],input[type=submit]')].filter((e) => e.offsetParent).map((e) => (e.innerText || e.value || '').replace(/\s+/g, ' ').trim()).filter((t) => t && t.length < 40)).catch(() => [])
    anota('botões na tela: ' + [...new Set(botoes)].join(' | '))
    const add = page.locator('button,a,input[type=button],input[type=submit]').filter({ hasText: /adicionar|carrinho|incluir/i }).filter({ hasNotText: /finaliz|enviar|seu carrinho/i }).first()
    if (!(await add.count())) throw new Error('Botão de adicionar ao carrinho não encontrado (ver "botões na tela").')
    anota('clica: ' + (await add.innerText().catch(() => '')).replace(/\s+/g, ' ').trim())
    pusNoCarrinho = true
    await add.click().catch(() => add.evaluate((e) => e.click()))
    await page.waitForTimeout(4000)
    const aviso = await page.evaluate(() => { const m = document.querySelector('.swal2-popup, .swal-modal, .sweet-alert'); return m && m.offsetParent !== null ? m.innerText.replace(/\s+/g, ' ').slice(0, 200) : '' }).catch(() => '')
    anota('aviso ao adicionar: ' + aviso)
    // fecha o aviso em "Continuar Comprando" (não vai para finalizar aqui)
    await page.locator('.swal2-cancel, .swal2-deny, button:has-text("Continuar Comprando")').first().click({ timeout: 3000 }).catch(() => {})
    await page.waitForTimeout(2000)
    anota(`carrinho depois de ${l.olhos}: ${await qtdCarrinho()}`)
  }
  await foto('P5 Carrinho com o par')
  // abre o carrinho e mapeia a finalização, SEM finalizar
  const qFim = await qtdCarrinho()
  anota(`quantidade no carrinho: ${qFim} (esperado 1,00 = 1 par)`)
  await abrirFinalizar()
  const itF = await itensFinalizar()
  anota('tela de finalizar: ' + new URL(page.url()).pathname + ' · itens: ' + itF.linhas.join(' | '))
  // preenche a ordem de compra só para o print (o robô NÃO clica em ENVIAR PEDIDO no teste)
  await preencher('#oc', p.oc, 'ordem de compra')
  await foto(modoEnvio ? 'P6 Tela de finalizar' : 'P6 Tela do carrinho (sem finalizar)')
  if (modoEnvio) {
    // confere que no carrinho só está o par deste pedido antes de enviar
    const qtdTotal = lotes.reduce((a, l) => a + l.qtd, 0)
    if (qFim !== qtdTotal) { const ok = await esvaziarCarrinho('quantidade diferente'); pusNoCarrinho = !ok; throw new Error(`Carrinho com ${qFim} e o pedido pede ${qtdTotal}. Não enviei${ok ? ' (carrinho esvaziado)' : ''}.`) }
    const oc = await page.locator('#oc').inputValue().catch(() => '')
    if (String(oc).trim() !== String(p.oc)) throw new Error(`Ordem de compra na tela (${oc}) diferente de ${p.oc}. Não enviei.`)
    const texto = await enviarPedido()
    const doTexto = (texto.match(/ID do pedido\s*:?\s*(\d{5,})/i) || texto.match(/pedido[^0-9]{0,40}(\d{5,})/i) || [])[1] || null
    const daConsulta = await consultarPorOC(p.oc)
    const numero = daConsulta || doTexto
    pusNoCarrinho = false
    const relatorio = { passos: [...passos], rede: [...rede], textoEnvio: texto.slice(0, 1500) }
    if (!numero) throw Object.assign(new Error('Cliquei em ENVIAR PEDIDO (lente pronta) mas não achei o número. CONFIRA NO PORTAL antes de colocar na fila de novo.'), { relatorio })
    return { situacao: 'ENVIADO', pedido: numero, relatorio }
  }
  const invCar = await inventario()
  const botoesCar = await page.evaluate(() => [...document.querySelectorAll('button,a,input[type=button],input[type=submit]')].filter((e) => e.offsetParent).map((e) => (e.innerText || e.value || '').replace(/\s+/g, ' ').trim()).filter((t) => t && t.length < 40)).catch(() => [])
  anota('botões no carrinho: ' + [...new Set(botoesCar)].join(' | '))
  const vazio = await esvaziarCarrinho('fim do teste')
  await foto('P7 Carrinho esvaziado')
  if (!vazio) throw Object.assign(new Error('ATENÇÃO: o robô pôs o par no carrinho da Braslab e NÃO conseguiu esvaziar. Esvazie no portal.'), { relatorio: { passos } })
  return { situacao: 'SIMULADO', relatorio: { passos: [...passos], rede: [...rede], bloqueadas: [...bloqueadas], campos: { carrinho: invCar } } }
}

// procura na Consulta rápida da Braslab um pedido com esta ordem de compra (nº da OS); devolve o ID do pedido ou null
async function consultarPorOC(oc) {
  await page.goto(`${BRASLAB}/consultarapida?id=${encodeURIComponent(oc)}`, { waitUntil: 'domcontentloaded' })
  const r = await page.waitForFunction(() => {
    const t = document.body?.innerText || ''
    if (/Nenhum pedido encontrado|Pedido n[aã]o encontrado/i.test(t)) return 'nao'
    const m = t.match(/ID do Pedido\s+(\d+)/); return m ? m[1] : false
  }, null, { timeout: 30000 }).then((h) => h.jsonValue()).catch(() => null)
  if (r === null) { anota(`consulta da OC ${oc}: sem resposta — ${new URL(page.url()).pathname} · ` + (await page.locator('body').innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, 500)); await foto('consulta OC'); return null }
  if (r === 'nao') { anota(`consulta da OC ${oc}: nenhum pedido na Braslab`); return null }
  const texto = (await page.locator('body').innerText().catch(() => '')).replace(/\s+/g, ' ')
  const ocOk = new RegExp('Ordem de compra\\s*:?\\s*' + String(oc) + '\\b', 'i').test(texto)
  anota(`consulta da OC ${oc}: achou pedido ${r}${ocOk ? '' : ' (ordem de compra não conferida na tela)'}`)
  return r
}

// clica em ENVIAR PEDIDO, confirma os avisos do portal e devolve o texto que apareceu
// mensagens de validação que o portal mostra fora da janela (toast, campo em vermelho, texto de erro)
async function lerAvisosDaTela() {
  return page.evaluate(() => {
    const vis = (e) => e.offsetParent !== null
    const t = [...document.querySelectorAll('.toast, .toast-message, #toast-container, .alert, .alert-danger, .invalid-feedback, .help-block, .error, .erro, [class*="erro"], [class*="Erro"], .has-error label, .swal2-html-container, .modal.show .modal-body')]
      .filter(vis).map((e) => (e.innerText || '').replace(/\s+/g, ' ').trim()).filter((x) => x && x.length < 300)
    const vazios = [...document.querySelectorAll('input[required], select[required]')].filter((e) => vis(e) && !e.value).map((e) => e.id || e.name)
    return [...new Set(t)].slice(0, 8).join(' | ') + (vazios.length ? ' | obrigatórios vazios: ' + vazios.slice(0, 10).join(', ') : '')
  }).catch(() => '')
}

async function enviarPedido() {
  const ciente = page.locator('#obsCiente')
  if (await ciente.count()) await ciente.check({ force: true, timeout: 3000 }).catch(() => {})
  const btn = page.getByText(/^\s*ENVIAR PEDIDO\s*$/i).first()
  if (!(await btn.count())) throw new Error('Botão ENVIAR PEDIDO não encontrado.')
  await foto('7 Antes de enviar')
  await btn.click({ timeout: 5000 }).catch(() => btn.evaluate((e) => e.click()))
  anota('clicou ENVIAR PEDIDO')
  const textos = []
  for (let i = 0; i < 4; i++) {
    await page.waitForTimeout(3000)
    const t = await page.evaluate(() => { const m = document.querySelector('.swal2-popup, .swal-modal, .sweet-alert'); return m && m.offsetParent !== null ? m.innerText.replace(/\s+/g, ' ').slice(0, 400) : '' }).catch(() => '')
    if (!t) break
    textos.push(t); anota('aviso depois de enviar: ' + t)
    await foto('8 Aviso ' + (i + 1))
    await page.locator('.swal2-confirm, .swal-button--confirm, .swal-button, .confirm').first().click({ timeout: 3000 }).catch(() => {})
  }
  await page.waitForTimeout(3000)
  await foto('9 Depois de enviar')
  // a Braslab recusa com uma janela "Erros de validações" (ex.: adição fora da faixa do produto) — nada é gravado
  const recusa = await page.evaluate(() => {
    const t = (document.body.innerText || '').replace(/\s+/g, ' ')
    const m = t.match(/Erros? de valida[çc][õo]es:?\s*(.{0,400}?)(?:\s+OK\b|$)/i)
    return m ? m[1].trim() : ''
  }).catch(() => '')
  if (recusa) {
    anota('Braslab recusou: ' + recusa)
    if (/clip/i.test(recusa)) { await page.locator('.swal2-confirm, .swal-button, .confirm, button:has-text("OK")').first().click({ timeout: 2000 }).catch(() => {}); for (const a of ['Armação', 'Receita', 'Pedido']) { await aba(a).catch(() => {}); await mapearClipon('depois da recusa · aba ' + a) } }
    throw Object.assign(new Error('A BRASLAB RECUSOU O PEDIDO (nada foi enviado): ' + recusa), { recusado: true })
  }
  const corpo = (await page.locator('body').innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, 600)
  return textos.join(' || ') + ' || ' + corpo
}

// catálogo de serviços (Cadastros/pedido especial): guarda código e nome de todos os serviços que o portal lista para a lente
async function guardarServicos(produto) {
  const lista = await page.evaluate(() => [...document.querySelectorAll('tr')].filter((tr) => tr.offsetParent && tr.cells.length >= 3)
    .map((tr) => ({ codigo: (tr.cells[0].innerText || '').trim(), nome: (tr.cells[1].innerText || '').replace(/\s+/g, ' ').trim() }))
    .filter((x) => /^\d{3,6}$/.test(x.codigo) && x.nome)).catch(() => [])
  if (!lista.length) { anota('catálogo de serviços: nada lido'); return }
  const atual = ((await adm('robo_regras?select=valor&chave=eq.servicos_catalogo'))[0] || {}).valor || {}
  const todos = { ...(atual.todos || {}) }; lista.forEach((x) => { todos[x.codigo] = x.nome })
  const porProduto = { ...(atual.por_produto || {}) }; if (produto) porProduto[produto] = lista.map((x) => x.codigo)
  await adm('robo_regras?on_conflict=chave', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify([{ chave: 'servicos_catalogo', valor: { atualizado: new Date().toISOString(), todos, por_produto: porProduto }, descricao: 'Serviços/tratamentos da Braslab lidos pelo robô (para o pedido especial)', atualizado_por: 'ROBÔ' }]) })
  anota(`catálogo de serviços: ${lista.length} serviços guardados`)
}

// ---------- HAYTEK · mapa do portal (só leitura, aprovado pelo Diego em 24/12/2026) ----------
// Entra, escolhe a empresa, anota menus, links e campos da tela de pedido e tira prints. Nada é enviado.
async function haytekEntrar() {
  if (!HAYTEK_EMAIL || !HAYTEK_SENHA) throw new Error('Login da Haytek não configurado na Vercel (HAYTEK_EMAIL/HAYTEK_SENHA).')
  await page.goto(`${HAYTEK}/admin/dashboard`, { waitUntil: 'domcontentloaded' }); await page.waitForTimeout(2500)
  if (new URL(page.url()).pathname.startsWith('/admin') && await page.getByText('Trocar empresa').first().isVisible().catch(() => false)) return
  await page.goto(`${HAYTEK}/`, { waitUntil: 'domcontentloaded' })
  const email = page.locator('input[type="email"], input[name*="mail" i], input[placeholder*="mail" i]').first()
  if (!(await email.waitFor({ timeout: 20000 }).then(() => true).catch(() => false))) throw new Error('Tela de login da Haytek diferente do esperado.')
  await email.fill(HAYTEK_EMAIL)
  await page.locator('input[type="password"]').first().fill(HAYTEK_SENHA)
  await page.getByRole('button', { name: /^Entrar$/ }).first().click()
  const ok = await page.waitForURL((u) => u.pathname.startsWith('/admin'), { timeout: TEMPO }).then(() => true).catch(() => false)
  if (!ok) throw new Error('A Haytek recusou o login do robô.')
  anota('haytek: entrou')
}
async function haytekEmpresa(empresa) {
  await page.goto(`${HAYTEK}/admin/dashboard#modal-change-company`, { waitUntil: 'domcontentloaded' })
  let linha = page.locator('tr', { hasText: empresa }).filter({ has: page.getByRole('button', { name: 'Selecionar' }) }).first()
  let achou = await linha.waitFor({ timeout: 8000 }).then(() => true).catch(() => false)
  if (!achou) { await page.getByText('Trocar empresa').first().click().catch(() => {}); achou = await linha.waitFor({ timeout: 15000 }).then(() => true).catch(() => false) }
  if (!achou) throw new Error('Empresa ' + empresa + ' não apareceu no acesso da Haytek.')
  await linha.getByRole('button', { name: 'Selecionar' }).click(); await page.waitForTimeout(2500)
  anota('haytek: empresa ' + empresa + ' selecionada')
}
async function haytekRetrato(nome) {
  // a Haytek é um site de uma página só: espera o conteúdo aparecer (até 25 s)
  for (let i = 0; i < 25; i++) { const n = await page.evaluate(() => (document.body?.innerText || '').trim().length).catch(() => 0); if (n > 150) break; await page.waitForTimeout(1000) }
  await page.waitForTimeout(1500)
  const d = await page.evaluate(() => {
    const vis = (e) => !!e.offsetParent
    const rot = (e) => { const l = (e.id && document.querySelector(`label[for="${e.id}"]`)) || e.closest('label'); let t = l ? l.innerText : ''
      if (!t) { const b = e.closest('div'); const lb = b && b.querySelector('label'); t = lb ? lb.innerText : '' }
      return String(t || e.placeholder || e.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim().slice(0, 40) }
    const campos = [...document.querySelectorAll('input,select,textarea')].filter((e) => vis(e) && e.type !== 'hidden' && e.type !== 'password').slice(0, 80).map((e) => {
      let x = `${e.tagName.toLowerCase()}:${e.type || ''}#${e.id || ''}[${e.name || ''}] "${rot(e)}"`
      if (e.tagName === 'SELECT') x += ' opções(' + e.options.length + ')=' + [...e.options].slice(0, 12).map((o) => o.text.trim().slice(0, 25)).join('|')
      return x })
    const botoes = [...document.querySelectorAll('button,a.btn,[role=button],input[type=submit]')].filter(vis).map((b) => (b.innerText || b.value || '').replace(/\s+/g, ' ').trim()).filter(Boolean).slice(0, 40)
    const links = [...new Set([...document.querySelectorAll('a[href]')].map((a) => (a.innerText || a.getAttribute('title') || a.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim().slice(0, 35) + ' > ' + a.getAttribute('href')))].slice(0, 120)
    return { caminho: location.pathname + location.hash, titulo: document.title.slice(0, 60), campos, botoes, links, texto: (document.body?.innerText || '').replace(/\s+/g, ' ').slice(0, 700) }
  }).catch((x) => ({ erro: x.message }))
  anota(`haytek ${nome}: ` + JSON.stringify(d).slice(0, 5000))
  await foto('Haytek · ' + nome)
  return d
}
async function haytekMapa(th, R) {
  passos.length = 0; prints.length = 0; rede.length = 0; bloqueadas.length = 0
  soLeitura = true; modoEnvio = false
  const H = R.haytek || {}
  await haytekEntrar()
  await haytekEmpresa(H.empresa || 'SP3485')
  await page.goto(`${HAYTEK}/admin/dashboard`, { waitUntil: 'domcontentloaded' }).catch(() => {}); await page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {})
  const inicio = await haytekRetrato('início')
  // candidatas a "fazer pedido": links do menu com pedido/novo/comprar/lente/surfaçagem (fora consulta e "meus pedidos")
  const cand = [...new Set((inicio.links || []).map((l) => l.split(' > ')).filter(([t, h]) => h && !/^(#|javascript|mailto|tel)/i.test(h) && /(novo|nova|fazer|realizar|comprar|solicit|lente|surfa|digital|pedido|produto|catalog|loja)/i.test(t + ' ' + h) && !/(meus ?pedidos|rastre|consult|sair|logout|financ|boleto|nota|whats|instagram|facebook|youtube)/i.test(t + ' ' + h)).map(([, h]) => h))].slice(0, 5)
  anota('haytek: telas candidatas a pedido: ' + JSON.stringify(cand))
  for (const h of (th.urls ? th.urls : cand)) {
    await page.goto(new URL(h, HAYTEK).href, { waitUntil: 'domcontentloaded' }).catch(() => {})
    await page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {}); await page.waitForTimeout(2000)
    await haytekRetrato(h)
  }
  // botões a clicar em sequência (ex.: ['Surfaçado']), com retrato depois de cada um — telas que abrem sem endereço próprio
  for (const t of (th.clicar || [])) {
    const alvo = page.getByRole('button', { name: new RegExp('^\\s*' + t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*$', 'i') }).first()
    const alt = page.getByText(t, { exact: true }).first()
    const ok = await alvo.click({ timeout: 8000 }).then(() => 'botão').catch(() => alt.click({ timeout: 5000 }).then(() => 'texto').catch((x) => 'não cliquei: ' + String(x.message).slice(0, 60)))
    anota(`haytek: clicou "${t}" (${ok})`)
    await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {}); await page.waitForTimeout(2500)
    await haytekRetrato('depois de ' + t)
  }
  soLeitura = false
  return { ok: true, bloqueadas: [...new Set(bloqueadas)].slice(0, 20), rede: [...new Set(rede)].slice(0, 60) }
}

// ---------- HAYTEK · decisão e preenchimento (modo TESTE: preenche e tira prints, não põe no carrinho) ----------
// Regra (Diego, 24/12/2026): só multifocal com adição < 1,00 ou > 3,00; venda abaixo de R$ 400 NÃO pede;
// a partir de R$ 400: índice 1.56 pede direto, outro índice pede aprovação do diretor.
function haytekDecisao(p, R) {
  const H = R.haytek || {}, q = H.quando || {}
  const a = (((p.pdv || {}).lentes || [])[0] || {}).atributos || {}
  const ads = (p.receita || []).map((x) => Number(x.ad)).filter((x) => x)
  const mf = a.categoria === 'multifocal' || ads.length > 0
  const fora = ads.some((x) => x > Number(q.adicao_acima ?? 3) || x < Number(q.adicao_abaixo ?? 1))
  if (!mf || !fora) return { vai: false }
  const t = String(a.tratamento || '').toUpperCase() + ' ' + String(p.lente_pdv || '').toUpperCase()
  const idx = String(a.indice || (/1[.,]59/.test(t) ? '1.59' : '1.56'))
  let mat = idx === '1.59' ? '1.59 POLI' : '1.56'
  if (/BLUE|FILTRO AZUL/.test(t)) mat += ' FILTRO AZUL'
  if (/FOTO/.test(t)) mat += ' FOTOSSENSIVEL'
  const sku = (H.skus || {})[mat]
  const temAR = /\bAR\b|ANTIRREFLEXO/.test(t)
  const valor = Number(p.valor_venda || 0), minimo = Number(H.valor_minimo ?? 400)
  let acao = 'PEDIR'
  if (valor < minimo) acao = 'NAO_PEDIR'
  // pede direto só a 1.56 comum (com antirreflexo ou incolor) — Diego 24/12/2026; fotossensível, filtro azul e outros índices: diretor escolhe no pedido especial
  else if (!(H.direto_indices || ['1.56']).includes(idx) || mat !== (idx === '1.59' ? '1.59 POLI' : idx)) acao = 'ESCOLHER'
  return { vai: true, acao, idx, material: mat, linha: H.linha, sku, tratamento: temAR ? (H.tratamento_antirreflexo || 'Antirreflexo Verde') : (H.tratamento_incolor || 'Antirrisco'), valor, minimo, modelo: (H.modelos || {})[String(p.arm_modelo || '')] }
}
async function haytekPreencher(p, R) {
  const d = haytekDecisao(p, R)
  anota('haytek decisão: ' + JSON.stringify(d))
  if (!d.vai) throw new Error('Este pedido não se encaixa na regra da Haytek (multifocal com adição abaixo de 1,00 ou acima de 3,00).')
  if (d.acao === 'ESCOLHER' && !p._haytekEspecial) throw new Error('HAYTEK: a lente não é 1.56 comum (com antirreflexo ou incolor) — escolha a lente e o tratamento da Haytek no PEDIDO ESPECIAL. Nada foi pedido.')
  if (d.acao === 'NAO_PEDIR') throw new Error(`VENDA ABAIXO DE R$ ${d.minimo.toFixed(2).replace('.', ',')} — NÃO PEDIR NA HAYTEK (venda R$ ${d.valor.toFixed(2).replace('.', ',')}).`)
  if (p._haytekEspecial) { const e = p._haytekEspecial; if (e.sku) d.sku = e.sku; if (e.tratamento) d.tratamento = e.tratamento; d.acao = 'PEDIR'; anota('haytek pedido especial: ' + JSON.stringify(e)) }
  if (!d.sku) throw new Error('Sem código Haytek para o material ' + d.material + ' (Cadastros → Haytek).')
  await haytekEntrar()
  await haytekEmpresa((R.haytek || {}).empresa || 'SP3485')
  await page.goto(`${HAYTEK}/admin/surfacado/empenho/${d.sku}`, { waitUntil: 'domcontentloaded' })
  for (let i = 0; i < 25; i++) { if (await page.locator('[id="od.esferico"]').count()) break; await page.waitForTimeout(1000) }
  const titulo = await page.evaluate(() => (document.body.innerText.match(/Haytek[^\n]{0,60}Freeform[^\n]{0,40}/) || [''])[0]).catch(() => '')
  anota('haytek tela do produto: ' + titulo)
  const enc = async (sel, v, rot) => {
    if (v == null || v === '') return
    const e = page.locator(sel).first()
    if (!(await e.count())) { anota('haytek: campo não encontrado ' + rot); return }
    await e.click().catch(() => {}); await e.fill(String(v)).catch((x) => anota('haytek: não preencheu ' + rot + ' ' + String(x.message).slice(0, 60)))
    await e.press('Tab').catch(() => {})
    const lido = await e.inputValue().catch(() => '?'); anota(`haytek ${rot}: ${v} → campo "${lido}"`)
  }
  const virg = (v) => (v == null || v === '' ? '' : grau(v).replace('.', ','))
  const rx = (o) => (p.receita || []).find((x) => x.olho === o) || {}
  await enc('input[name="os"]', p.oc || p.os, 'OS')
  await enc('input[name="name"]', String(p.cliente || '').slice(0, 60), 'cliente')
  await enc('input[name="opticsName"]', 'IDEALIZE SAO VICENTE', 'ótica')
  for (const [o, k] of [['OD', 'od'], ['OE', 'oe']]) {
    const x = rx(o)
    await enc(`[id="${k}.esferico"]`, virg(x.esf ?? 0), 'esférico ' + o)
    await enc(`[id="${k}.cilindrico"]`, x.cil ? virg(x.cil) : '', 'cilíndrico ' + o)
    await enc(`[id="${k}.eixo"]`, x.cil ? x.eixo : '', 'eixo ' + o)
    await enc(`[id="${k}.adicao"]`, virg(x.ad), 'adição ' + o)
    await enc(`[id="${k}-dnp"]`, x.dnp, 'DNP ' + o)
    await enc(`[id="${k}-altura"]`, x.alt, 'altura ' + o)
  }
  await enc('[id="frame.width"]', p.arm_mha, 'largura (MHA)')
  await enc('[id="frame.height"]', p.arm_mva, 'altura (MVA)')
  await enc('[id="frame.bridge"]', p.arm_ponte, 'ponte')
  // tipo de aro: lista do portal (lê as opções; escolhe pela armação da loja)
  const rimOps = await (async () => {
    const e = page.locator('[id="frame.rim"]').first(); if (!(await e.count())) return 'sem campo'
    await e.click().catch(() => {}); await page.waitForTimeout(1200)
    const ops = await page.locator('[role=option], li[role=option], [class*="option" i]').allInnerTexts().catch(() => [])
    const lim = ops.map((x) => x.replace(/\s+/g, ' ').trim()).filter(Boolean).slice(0, 20)
    const quer = /FIO|NYLON/i.test(String(p.arm_tipo || '')) ? /fio|nylon|semi/i : /PARAFUS|BALGRIF|3 ?PE/i.test(String(p.arm_tipo || '')) ? /parafus|sem aro|balgrif|3 pe/i : /fechad|inteir|aro fechado|acetato|total/i
    const alvo = lim.find((x) => quer.test(x))
    if (alvo) { await page.locator('[role=option]', { hasText: alvo }).first().click().catch(() => {}); await page.waitForTimeout(600) } else await page.keyboard.press('Escape').catch(() => {})
    return `opções [${lim.join(' | ')}] · armação da loja ${p.arm_tipo || '?'} → ${alvo || 'NÃO ESCOLHI'} · campo "${await e.inputValue().catch(() => '?')}"`
  })()
  anota('haytek tipo de aro: ' + rimOps)
  const radio = async (nome, texto) => {
    const r = await page.evaluate(({ nome, texto }) => {
      const n = (s) => String(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/\s+/g, ' ').trim()
      const rs = [...document.querySelectorAll(`input[type=radio][name="${nome}"]`)]
      const rot = (e) => { const l = (e.id && document.querySelector(`label[for="${e.id}"]`)) || e.closest('label'); return l ? l.innerText : (e.parentElement?.innerText || '') }
      const alvo = rs.find((e) => n(rot(e)).startsWith(n(texto)))
      if (!alvo) return 'não achei "' + texto + '" em: ' + rs.map((e) => n(rot(e))).join(' | ')
      (alvo.closest('label') || alvo).click(); return alvo.checked ? 'marcado ' + n(rot(alvo)) : 'cliquei ' + n(rot(alvo))
    }, { nome, texto }).catch((x) => 'erro ' + x.message)
    anota(`haytek ${nome}: ${r}`)
  }
  const acetato = !/METAL|FIO|NYLON|PARAFUS/i.test(String(p.arm_tipo || ''))
  await radio('frame.material', acetato ? 'Acetato' : 'Metal')
  { const r = page.getByLabel(acetato ? 'Acetato' : 'Metal', { exact: true }).first(); if (await r.count()) await r.check({ force: true }).catch(() => {}); anota('haytek material marcado: ' + await r.isChecked().catch(() => '?')) }
  await radio('treatment', d.tratamento)
  { const nome = d.tratamento.replace(/\s*\+.*$/, ''); const r = page.getByLabel(new RegExp('^\\s*' + nome, 'i')).first()
    if (await r.count()) await r.check({ force: true }).catch(() => {})
    let ok = await r.isChecked().catch(() => false)
    if (!ok) { await page.getByText(nome, { exact: true }).first().click().catch(() => {}); ok = await r.isChecked().catch(() => false) }
    anota('haytek tratamento marcado: ' + nome + ' = ' + ok) }
  await radio('color.enabled', 'Não')
  await radio('corredor', 'Automático')
  // prints de cada parte do formulário (a página rola por dentro: leva cada título até a tela)
  const verParte = async (texto, nome) => { const t = page.getByText(texto, { exact: false }).first(); if (await t.count()) { await t.scrollIntoViewIfNeeded().catch(() => {}); await page.evaluate(() => {}).catch(() => {}); await page.waitForTimeout(700) } await foto('Haytek · ' + nome) }
  await verParte('Dados do pedido', '1 dados do pedido e grau')
  await verParte('Dados da armação', '2 armação')
  // modelo aproximado: abre a lista, anota os modelos e escolhe o da regra (modelo da loja → modelo Haytek)
  const sm = page.getByText('Selecionar Modelo', { exact: false }).first()
  if (await sm.count()) {
    await sm.scrollIntoViewIfNeeded().catch(() => {}); await sm.click().catch(() => {}); await page.waitForTimeout(2000)
    // a janela "Escolha o modelo aproximado" mostra os modelos #01, #02… em ordem: clica no da regra
    const mods = await page.evaluate((n) => {
      // só dentro da janela aberta (react-modal); nunca clica fora dela
      const dlg = document.querySelector('.ReactModal__Content, [role=dialog][aria-modal="true"], [role=dialog]')
      if (!dlg) return { ok: false, msg: 'janela de modelos não abriu' }
      const limpo = dlg.outerHTML.replace(/\s(style|class)="[^"]*"/g, '').replace(/<svg[\s\S]*?<\/svg>/g, '<svg/>').replace(/data:image[^"]+/g, 'data').replace(/\s+/g, ' ')
      const cod = '#' + String(n).padStart(2, '0')
      const txt = [...dlg.querySelectorAll('*')].filter((e) => e.childElementCount === 0 && (e.textContent || '').trim() === cod)
      if (txt.length) { const c = txt[0].closest('button,[role=button],a,label,li') || txt[0].parentElement; c.click(); return { ok: true, escolhido: cod, por: 'texto' } }
      const alvos = [...dlg.querySelectorAll('button,[role=button],li,label')].filter((e) => e.querySelector('img,svg') || /#\d\d/.test(e.innerText || ''))
      const imgs = [...dlg.querySelectorAll('img')]
      const porImg = imgs.find((i) => new RegExp('(^|[^0-9])0?' + n + '([^0-9]|$)').test((i.alt || '') + ' ' + (i.src.split('/').pop() || '')))
      if (porImg) { (porImg.closest('button,[role=button],a,label,li') || porImg).click(); return { ok: true, escolhido: porImg.alt || porImg.src.split('/').pop(), por: 'imagem' } }
      if (alvos.length >= n && alvos.length <= 30) { alvos[n - 1].click(); return { ok: true, escolhido: 'item ' + n + ' de ' + alvos.length, por: 'posição' } }
      return { ok: false, msg: 'não achei o modelo ' + cod + ' na janela', alvos: alvos.length, imgs: imgs.slice(0, 20).map((i) => (i.alt || i.src.split('/').pop()).slice(0, 40)), html: limpo.slice(0, 2500) }
    }, Number(d.modelo || 0)).catch((x) => ({ ok: false, msg: x.message }))
    anota('haytek modelo de armação: ' + JSON.stringify(mods).slice(0, 2000) + ' · regra pede o ' + (d.modelo || '?'))
    await page.waitForTimeout(1500)
    await foto('Haytek · 3 modelo escolhido')
  } else anota('haytek: botão Selecionar Modelo não encontrado')
  await verParte('Tratamento', '4 tratamento')
  await verParte('Resumo', '5 resumo e valor')
  const resumo = await page.evaluate(() => { const r = [...document.querySelectorAll('div,section,aside')].find((e) => /^\s*Resumo/.test(e.innerText || '') && (e.innerText || '').length < 400); return r ? r.innerText.replace(/\s+/g, ' ') : '' }).catch(() => '')
  anota('haytek resumo: ' + resumo)
  await haytekRetrato('depois de preencher')
  return { situacao: 'SIMULADO', decisao: d }
}

// teste do carrinho (Diego liberou em 24/12/2026): põe no carrinho, abre a finalização, escolhe frete/pagamento,
// tira prints e PARA antes de confirmar; depois tira o item do carrinho. Fechar pedido continua barrado no navegador.
async function haytekCarrinhoTeste(p, R) {
  const H = R.haytek || {}
  haytekCarrinho = true
  try {
    const add = page.getByRole('button', { name: /Adicionar ao Carrinho/i }).first()
    await add.click({ timeout: 10000 })
    await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {}); await page.waitForTimeout(3000)
    const aviso = await page.evaluate(() => { const d = document.querySelector('.ReactModal__Content, [role=dialog], [role=alert], .Toastify__toast'); return d ? d.innerText.replace(/\s+/g, ' ').slice(0, 400) : '' }).catch(() => '')
    anota('haytek carrinho: cliquei Adicionar · aviso: ' + aviso)
    await foto('Haytek · 6 depois de adicionar')
    // vai para o carrinho (ícone do topo ou botão do aviso)
    const irCarr = page.getByRole('button', { name: /carrinho|finalizar|ir para/i }).filter({ hasNotText: /Adicionar/i }).first()
    if (await irCarr.count() && await irCarr.isVisible().catch(() => false)) await irCarr.click().catch(() => {})
    else await page.goto(`${HAYTEK}/admin/carrinho`, { waitUntil: 'domcontentloaded' }).catch(() => {})
    await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {}); await page.waitForTimeout(3000)
    if (!/carrinho|cart|checkout/i.test(page.url())) {   // ícone do carrinho no topo
      await page.locator('header button, [class*="cart" i], a[href*="carrinho"]').last().click().catch(() => {}); await page.waitForTimeout(3000)
    }
    const c1 = await haytekRetrato('carrinho')
    // avança pelas etapas (entrega, pagamento…) sem nunca clicar em finalizar/confirmar pedido
    // "Ir para entrega" abre a janela "Você está fechando apenas o pedido Surfaçado…": esse Confirmar só leva às telas de entrega (Diego, 24/12)
    // depois: escolhe a entrega (grátis; senão a mais barata; diferença de até R$ 5 → a de menor prazo) e o pagamento da regra,
    // e avança pelas telas SEM nunca clicar no botão que fecha o pedido
    const ir = page.locator('button').filter({ hasText: /^\s*Ir para entrega\s*$/i }).first()
    if (await ir.count()) { await ir.click().catch(() => {}); await page.waitForTimeout(1500) }
    const jan = page.locator('.ReactModal__Content, [role=dialog]').first()
    const txtJan = (await jan.innerText().catch(() => '')).replace(/\s+/g, ' ')
    anota('haytek janela: ' + txtJan.slice(0, 200))
    if (/fechando apenas o pedido/i.test(txtJan)) { await jan.locator('button').filter({ hasText: /^\s*Confirmar\s*$/i }).first().click().catch(() => {}); anota('haytek: confirmei "fechando apenas o pedido Surfaçado" (vai para a entrega)') }
    await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {}); await page.waitForTimeout(3000)
    const escolherEntrega = async () => {
      const ops = await page.evaluate(() => {
        const n = (s) => String(s || '').replace(/\s+/g, ' ').trim()
        return [...document.querySelectorAll('input[type=radio]')].filter((r) => r.offsetParent || r.closest('label')?.offsetParent).map((r, i) => {
          const box = r.closest('label') || r.closest('li') || r.closest('div') || r.parentElement
          const t = n(box?.innerText); const preco = /gr[aá]tis/i.test(t) ? 0 : Number(((t.match(/R\$\s*([\d.]+,\d{2})/) || [])[1] || '').replace(/\./g, '').replace(',', '.'))
          const prazo = Number((t.match(/(\d+)\s*(dia|dias|útil|úteis)/i) || [])[1] || 999)
          return { i, name: r.name, texto: t.slice(0, 120), preco: Number.isFinite(preco) ? preco : null, prazo, marcado: r.checked }
        })
      }).catch(() => [])
      const ent = ops.filter((o) => o.preco != null && /entrega|frete|retir|sedex|pac|transport|motoboy|correio|haytek/i.test(o.texto + ' ' + o.name))
      anota('haytek opções de entrega: ' + JSON.stringify(ent.length ? ent : ops).slice(0, 1500))
      if (!ent.length) return null
      const gratis = ent.filter((o) => o.preco === 0).sort((a, b) => a.prazo - b.prazo)
      let best = gratis[0]
      if (!best) { const ord = [...ent].sort((a, b) => a.preco - b.preco); best = ord[0]; const quase = ord.filter((o) => o.preco - ord[0].preco <= 5).sort((a, b) => a.prazo - b.prazo); if (quase[0]) best = quase[0] }
      await page.evaluate((i) => { const r = [...document.querySelectorAll('input[type=radio]')].filter((r) => r.offsetParent || r.closest('label')?.offsetParent)[i]; (r.closest('label') || r).click() }, best.i).catch(() => {})
      anota(`haytek entrega escolhida: ${best.texto} (R$ ${best.preco} · ${best.prazo} dias)`); await page.waitForTimeout(1500)
      return best
    }
    for (let etapa = 1; etapa <= 4; etapa++) {
      await haytekRetrato('etapa ' + etapa)
      await escolherEntrega()
      { const v = H.pagamento || '30 DIAS FATURADO'
        const r = await page.evaluate((v) => {
          const n = (s) => String(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/\s+/g, ' ').trim()
          const el = [...document.querySelectorAll('label,[role=radio],[role=option],li')].filter((e) => e.offsetParent && n(e.innerText).includes(n(v)) && (e.innerText || '').length < 160)
          const alvo = el[0]; if (!alvo) return ''
          const inp = alvo.querySelector('input[type=radio],input[type=checkbox]'); (inp || alvo).click(); return 'marquei "' + alvo.innerText.replace(/\s+/g, ' ').slice(0, 80) + '"'
        }, v).catch(() => '')
        if (r) { anota(`haytek etapa ${etapa} pagamento: ${r}`); await page.waitForTimeout(1500) } }
      await foto('Haytek · etapa ' + etapa)
      const botoes = await page.evaluate(() => [...document.querySelectorAll('button')].filter((b) => b.offsetParent).map((b) => (b.innerText || '').replace(/\s+/g, ' ').trim()).filter(Boolean)).catch(() => [])
      anota(`haytek etapa ${etapa} botões: ${JSON.stringify(botoes.slice(-12))}`)
      const prox = page.locator('button').filter({ hasText: /^\s*(Ir para|Continuar|Próximo|Proximo|Avançar|Avancar|Seguir)/i }).filter({ hasNotText: /finaliz|concluir|fechar|enviar|confirmar pedido|cancelar|entrega$/i }).last()
      const temProx = (await prox.count()) && await prox.isVisible().catch(() => false)
      if (!temProx) { anota(`haytek etapa ${etapa}: PAREI AQUI — só sobra o botão de fechar o pedido (não cliquei)`); break }
      const rot = (await prox.innerText().catch(() => '')).replace(/\s+/g, ' ').trim()
      await prox.click().catch(() => {}); await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {}); await page.waitForTimeout(3000)
      anota(`haytek etapa ${etapa}: cliquei "${rot}"`)
    }
    await foto('Haytek · 7 carrinho com frete e pagamento')
    const fim = await page.evaluate(() => [...document.querySelectorAll('button')].filter((b) => b.offsetParent).map((b) => (b.innerText || '').replace(/\s+/g, ' ').trim()).filter(Boolean).slice(-15)).catch(() => [])
    anota('haytek carrinho: botões no fim (NÃO cliquei em finalizar): ' + JSON.stringify(fim))
    const total = await page.evaluate(() => (document.body.innerText.match(/Total[^\n]{0,40}/gi) || []).slice(-3).join(' | ')).catch(() => '')
    anota('haytek carrinho total: ' + total)
  } finally {
    // tira do carrinho o que o teste pôs e confere
    const lim = await haytekLimparCarrinho().catch((x) => ({ erro: x.message }))
    anota('haytek carrinho depois do teste: ' + JSON.stringify(lim))
    haytekCarrinho = false
  }
}

// limpa o carrinho da Haytek: "Excluir" em cada item e confirma SÓ dentro da janela que abrir (nunca "Ir para entrega")
async function haytekLimparCarrinho() {
  haytekCarrinho = true
  try {
    await page.goto(`${HAYTEK}/admin/carrinho`, { waitUntil: 'domcontentloaded' })
    for (let i = 0; i < 25; i++) { if (await page.getByText(/Carrinho/).count()) break; await page.waitForTimeout(1000) }
    await page.waitForTimeout(3000)
    for (let k = 0; k < 6; k++) {
      const exc = page.locator('button, a, [role=button]').filter({ hasText: /^\s*Excluir\s*$/i }).first()
      if (!(await exc.count())) { anota('haytek limpar: botão Excluir não encontrado'); break }
      await exc.scrollIntoViewIfNeeded().catch(() => {})
      await exc.click(); await page.waitForTimeout(1500)
      const dlg = await page.evaluate(() => { const d = document.querySelector('.ReactModal__Content, [role=dialog]'); return d ? d.innerText.replace(/\s+/g, ' ').slice(0, 300) : '' }).catch(() => '')
      anota('haytek limpar: janela depois de Excluir: ' + dlg)
      await foto('Haytek · limpar ' + (k + 1))
      const ok = page.locator('.ReactModal__Content button, [role=dialog] button').filter({ hasText: /^\s*(sim|confirmar|excluir|remover|ok)\s*$/i }).first()
      if (await ok.count()) { await ok.click(); anota('haytek limpar: confirmei na janela') } else anota('haytek limpar: sem botão de confirmar na janela')
      await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {}); await page.waitForTimeout(2500)
    }
    const txt = await page.evaluate(() => document.body.innerText.replace(/\s+/g, ' ')).catch(() => '')
    const resta = /OS:\s*\d+/.test(txt)
    anota('haytek limpar: ainda tem item no carrinho = ' + resta + ' · ' + (txt.match(/Carrinho.{0,200}/) || [''])[0])
    await foto('Haytek · carrinho final')
    return { carrinho_vazio: !resta }
  } finally { haytekCarrinho = false }
}

// catálogo das lentes surfaçadas da Haytek (para a caixa de escolha do pedido especial): código + nome de cada produto
async function haytekCatalogo() {
  await page.goto(`${HAYTEK}/admin/surfacado`, { waitUntil: 'domcontentloaded' })
  for (let i = 0; i < 25; i++) { if (await page.locator('a[href*="/surfacado/empenho/"]').count()) break; await page.waitForTimeout(1000) }
  await page.waitForTimeout(2000)
  // cada linha (Go!, Light…) abre a lista dos materiais; clica em todas para os links aparecerem
  const linhas = await page.locator('button').filter({ hasText: /^\s*Haytek /i }).count()
  for (let i = 0; i < linhas; i++) { await page.locator('button').filter({ hasText: /^\s*Haytek /i }).nth(i).click().catch(() => {}); await page.waitForTimeout(1200) }
  const itens = await page.evaluate(() => {
    const vis = new Map()
    for (const a of document.querySelectorAll('a[href*="/surfacado/empenho/"]')) {
      const sku = a.getAttribute('href').split('/').pop()
      let t = (a.innerText || a.getAttribute('title') || a.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim()
      if (!t) { let b = a; for (let k = 0; k < 4 && b && !t; k++) { b = b.parentElement; t = (b?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 120) } }
      if (sku && !vis.has(sku)) vis.set(sku, t)
    }
    return [...vis].map(([sku, nome]) => ({ sku, nome }))
  }).catch(() => [])
  anota(`haytek catálogo: ${itens.length} produtos · ex.: ` + JSON.stringify(itens.slice(0, 8)))
  // nomes completos: abre cada produto ainda sem nome e lê o título (só leitura). Guarda aos poucos: cada chamada continua de onde parou
  const ini = Date.now()
  const antes = ((((await adm('robo_regras?select=valor&chave=eq.haytek_catalogo'))[0] || {}).valor || {}).produtos || [])
  const nomeDe = new Map(antes.filter((x) => /HAYTEK/i.test(x.nome)).map((x) => [x.sku, x.nome]))
  for (const it of itens) if (!/Haytek/i.test(it.nome) && nomeDe.has(it.sku)) it.nome = nomeDe.get(it.sku)
  const guardar = async () => {
    const lista = itens.filter((x) => x.sku).map((x) => ({ sku: x.sku, nome: String(x.nome || x.sku).toUpperCase().replace(/\s+/g, ' ').trim() }))
    await adm('robo_regras?on_conflict=chave', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify([{ chave: 'haytek_catalogo', valor: { atualizado: new Date().toISOString(), produtos: lista, faltam: lista.filter((x) => !/HAYTEK/.test(x.nome)).length }, descricao: 'Lentes surfaçadas da Haytek lidas pelo robô (pedido especial)', atualizado_por: 'ROBÔ' }]) })
    return lista
  }
  let n = 0
  for (const it of itens.filter((x) => !/Haytek/i.test(x.nome))) {
    if (Date.now() - ini > 150000) break
    await page.goto(`${HAYTEK}/admin/surfacado/empenho/${it.sku}`, { waitUntil: 'domcontentloaded' }).catch(() => {})
    for (let i = 0; i < 12; i++) { const t = await page.evaluate(() => (document.body.innerText.match(/Haytek[^\n]{0,30}Freeform[^\n]{0,50}/) || [''])[0]).catch(() => ''); if (t) { it.nome = t.trim(); break } await page.waitForTimeout(600) }
    if (++n % 8 === 0) await guardar()
  }
  const lista = await guardar()
  anota('haytek catálogo guardado: ' + lista.length)
  return { produtos: lista.length }
}

// só leitura: acha na tela tudo que fala de clip-on (campo, rótulo, opções) para mapear a regra
async function mapearClipon(onde) {
  const r = await page.evaluate(() => {
    const out = []
    const desc = (e) => `${e.tagName}#${e.id || ''}[${e.name || ''}] type=${e.type || ''} vis=${!!e.offsetParent} val=${(e.value || '').slice(0, 20)}` +
      (e.tagName === 'SELECT' ? ' opções=' + [...e.options].map((o) => o.value + ':' + o.text).join('|') : '')
    for (const e of document.querySelectorAll('input,select,textarea,label,button,a,[onclick],p,span,div,td')) {
      const txt = e.childElementCount === 0 ? (e.textContent || '') : ''
      const hit = /clip/i.test((e.id || '') + ' ' + (e.name || '') + ' ' + (e.getAttribute('onclick') || '') + ' ' + (e.getAttribute('for') || '') + ' ' + txt)
      if (!hit) continue
      let d = desc(e) + (txt ? ' texto="' + txt.trim().slice(0, 80) + '"' : '')
      const box = e.closest('div')
      if (box) { const ins = [...box.querySelectorAll('input,select')].slice(0, 4).map(desc); if (ins.length) d += ' · perto: ' + ins.join(' ; ') }
      out.push(d)
      if (out.length >= 15) break
    }
    return out
  }).catch((x) => ['erro ' + x.message])
  anota(`clip-on (${onde}): ` + (r.length ? r.join(' || ') : 'nada com "clip" na tela'))
}

// regra automática de multifocal (Cadastros → Regras de lente), fora as exceções: armação poli e grau alto (Cadastros → Grau e armação)
function regraMultifocal(p, R) {
  const a = (((p.pdv || {}).lentes || [])[0] || {}).atributos || {}
  if (a.categoria !== 'multifocal') return null
  const G = R.grau_armacao || {}
  if (String(a.indice || '') !== '1.59' && p.arm_tipo && (G.armacao_poli || []).map(norm).includes(norm(p.arm_tipo))) return null
  const rx = p.receita || []
  if (G.esf_acima != null && rx.some((x) => Math.abs(Number(x.esf || 0)) > Number(G.esf_acima))) return null
  if (G.cil_acima != null && rx.some((x) => Math.abs(Number(x.cil || 0)) > Number(G.cil_acima))) return null
  return (R.regras_lente || []).find((r) => r.tipo === 'MULTIFOCAL' && String(r.indice) === String(a.indice || '') && String(r.tratamento || '').toUpperCase() === String(a.tratamento || '').toUpperCase()) || null
}
async function fazer(p, R) {
  passos.length = 0; prints.length = 0; rede.length = 0; bloqueadas.length = 0
  // PEDIDO ESPECIAL (ajustado pelo diretor na tela): pede exatamente o que foi ajustado, sem regras
  const esp = p.especial && p.especial.modo === 'AJUSTADO' ? p.especial : null
  if (esp) {
    if (esp.lab === 'HAYTEK') throw new Error('Pedido especial na HAYTEK: o robô já preenche a Haytek, mas o envio ainda não foi liberado (falta definir o último passo, o "Confirmar"). Peça à mão por enquanto. Nada foi pedido.')
    anota(`PEDIDO ESPECIAL ajustado por ${esp.por || '?'}: ${esp.tipo} · ${esp.produto}${esp.servico ? ' · ' + esp.servico : ''} (sem regras)`)
    if (Array.isArray(esp.receita) && esp.receita.length) p.receita = esp.receita
    if (esp.obs) p.observacao = [p.observacao, esp.obs].filter(Boolean).join(' · ')
    const mf = ((((p.pdv || {}).lentes || [])[0] || {}).atributos || {}).categoria === 'multifocal' || (p.receita || []).some((x) => Number(x.ad))
    // tipo do especial = tipo de produto da Braslab (qualquer lente do laboratório; antigos: LENTES PRONTAS / LENTES + SERVIÇOS)
    const T = norm(esp.tipo)
    if (/PRONT/.test(T) || T === 'VISAO SIMPLES' || T === 'MULTIFOCAL ACABADO') {
      const mfP = T === 'MULTIFOCAL ACABADO' || (/PRONT/.test(T) && mf)
      return fazerPronta(p, R, { tipo: mfP ? 'MULTIFOCAL SEM CILÍNDRICO' : 'VISÃO SIMPLES', produto: esp.produto, tratamento: '(especial)', especial: true })
    }
    p.braslab_tipo = ({ 'MULTIFOCAL': 'MULTIFOCAL', 'BIFOCAL': 'BIFOCAL', 'VISAO INTERMEDIARIA': 'INTERMEDIÁRIA', 'VISAO SIMPLES SURFACADO': 'VS SURFAÇADO' })[T] || (mf ? 'MULTIFOCAL' : 'VS SURFAÇADO')
    p.braslab_produto = esp.produto; p._servicoEspecial = esp.servico || ''
  }
  if (!esp && (R.haytek || {}).ativo !== false) {
    const hd = haytekDecisao(p, R)
    if (hd.vai) {
      anota('regra da Haytek: ' + JSON.stringify(hd))
      if (hd.acao === 'NAO_PEDIR') throw new Error(`VENDA ABAIXO DE R$ ${hd.minimo.toFixed(2).replace('.', ',')} — NÃO PEDIR NA HAYTEK (venda R$ ${hd.valor.toFixed(2).replace('.', ',')}). Nada foi pedido.`)
      if (hd.acao === 'ESCOLHER') throw new Error('HAYTEK: adição fora da Braslab e a lente não é 1.56 comum (com antirreflexo ou incolor) — escolha a lente e o tratamento da Haytek no PEDIDO ESPECIAL. Nada foi pedido.')
      throw new Error(`HAYTEK: vai para ${hd.linha || 'Haytek Go!'} ${hd.material} · ${hd.tratamento}. O robô já preenche a Haytek, mas o envio ainda não foi liberado (falta definir o último passo, o "Confirmar"). Peça à mão por enquanto. Nada foi pedido.`)
    }
  }
  const pronta = esp ? null : escolherPronta(p, R)
  if (pronta) return fazerPronta(p, R, pronta)
  // LENTE ESCOLHIDA NA CONFERÊNCIA (sem regra de pronta): visão simples e multifocal acabado vão por "Lentes prontas"
  // com exatamente a lente escolhida (aprovado pelo Diego em 20/12/2026)
  if (!esp && p.braslab_produto && ['VISAO SIMPLES', 'MULTIFOCAL ACABADO'].includes(norm(p.braslab_tipo))) {
    const vs = norm(p.braslab_tipo) === 'VISAO SIMPLES'
    anota(`lente escolhida na conferência: ${p.braslab_tipo} · ${p.braslab_produto}`)
    return fazerPronta(p, R, { tipo: vs ? 'VISÃO SIMPLES' : 'MULTIFOCAL SEM CILÍNDRICO', produto: p.braslab_produto, tratamento: '(escolhida na conferência)', especial: true })
  }
  if (!p.braslab_produto) {
    const rm = regraMultifocal(p, R)
    if (rm) {
      p.braslab_tipo = 'MULTIFOCAL'; p.braslab_produto = rm.produto; anota(`produto pela regra de lente: ${rm.produto}`)
      // regra com outras opções: compara o valor do par na Braslab e pede a mais barata
      if ((rm.candidatas || []).length) {
        const lista = [rm.produto, ...rm.candidatas]
        await entrar()
        const cmp = await testarPrecos(p, lista, false)
        const validos = cmp.itens.filter((x) => x.achado && x.par != null).sort((a, b) => a.par - b.par)
        anota('comparação de preço: ' + cmp.itens.map((x) => `${x.produto} = ${x.par != null ? 'R$ ' + x.par.toFixed(2) : 'não atende'}`).join(' · '))
        if (!validos.length) throw new Error('Nenhuma das lentes da regra foi aceita pela Braslab para este grau: ' + lista.join(', '))
        p.braslab_produto = validos[0].produto
        anota(`escolhida a mais barata: ${validos[0].produto} (R$ ${validos[0].par.toFixed(2)} o par)`)
      }
    }
  }
  const rx = (o) => (p.receita || []).find((x) => x.olho === o) || {}
  const tipoCod = TIPO_COD[['VS SURFACADO', 'VISAO SIMPLES SURFACADO'].includes(norm(p.braslab_tipo)) ? 'VS SURFAÇADO' : (p.braslab_tipo || '').toUpperCase()]
  if (!p.braslab_produto || !tipoCod) throw new Error('Pedido sem tipo/produto da Braslab.')
  // visão simples vai por "Lentes prontas" (ainda não automatizado): o robô não faz, para não pedir pelo caminho errado
  if (tipoCod === 'L') throw new Error('VISÃO SIMPLES sem regra de lente pronta para esta lente: o diretor decide (faça manualmente e marque como enviado).')
  // medidas da armação que a Braslab recusa: para antes de abrir o portal
  {
    const v = (k) => (p[k] == null ? null : Number(p[k])), mva = v('arm_mva'), mha = v('arm_mha'), dma = v('arm_dma'), pt = v('arm_ponte'), e = []
    ;[['altura', mva], ['horizontal', mha], ['diagonal maior', dma]].forEach(([n, x]) => { if (x == null || x < 25 || x > 80) e.push(n + ' fora de 25 a 80') })
    if (pt == null || pt < 8 || pt > 30) e.push('ponte fora de 8 a 30')
    if (mha != null && dma != null && mha > dma) e.push('horizontal maior que a diagonal')
    if (mva != null && dma != null && mva > dma) e.push('altura maior que a diagonal')
    if (mva != null && mha != null && mva > mha) e.push('altura maior que a horizontal')
    if (e.length) throw new Error('Medidas da armação inválidas (altura ' + mva + ', horizontal ' + mha + ', diagonal ' + dma + ', ponte ' + pt + '): ' + e.join(', ') + '. Corrija na conferência e aprove de novo.')
  }
  const servico = esp ? p._servicoEspecial : servicoSugerido(p, R)
  anota(`modo ${modoEnvio ? 'ENVIAR' : 'TESTE'} · tipo ${p.braslab_tipo} (${tipoCod}) · produto ${p.braslab_produto} · serviço ${servico || 'nenhum'}`)
  lentePedida = { braslab_tipo: ({ S: 'VISÃO SIMPLES SURFAÇADO', M: 'MULTIFOCAL', B: 'BIFOCAL', I: 'VISÃO INTERMEDIÁRIA', A: 'MULTIFOCAL ACABADO' })[tipoCod] || p.braslab_tipo, braslab_produto: p.braslab_produto }

  // antes de tudo: se já existe pedido na Braslab com esta ordem de compra, não faz outro
  await entrar()
  const existente = await consultarPorOC(p.oc)
  if (existente) {
    if (modoEnvio) return { situacao: 'ENVIADO', pedido: existente, jaExistia: true, relatorio: { passos: [...passos], aviso: 'já existia pedido na Braslab com esta ordem de compra; não foi feito outro' } }
    anota('ATENÇÃO: já existe pedido na Braslab com esta OS — no modo ENVIAR o robô não faria outro')
  }

  // entra (se ainda não entrou) e abre "Lentes+servicos" pelo menu, como uma pessoa faria (a página não abre direto pelo endereço)
  await entrar()
  await page.goto(`${BRASLAB}/`, { waitUntil: 'domcontentloaded' })
  await page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {})
  const menu = page.locator('a', { hasText: /^\s*Lentes\s*\+\s*servi/i }).first()
  if (await menu.count()) { await menu.evaluate((el) => el.click()).catch(() => {}); await page.waitForURL(/laboratorio/, { timeout: TEMPO }).catch(() => {}) }
  else anota('menu Lentes+servicos não encontrado na página inicial')
  await page.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {})
  const pronto = await page.locator('#oc, #longeEsfericoOD, [role=tab]').first().waitFor({ state: 'attached', timeout: 30000 }).then(() => true).catch(() => false)
  const diag = await page.evaluate(() => ({ caminho: location.pathname, titulo: document.title.slice(0, 60), campos: document.querySelectorAll('input,select').length,
    texto: (document.body?.innerText || '').replace(/\s+/g, ' ').slice(0, 300) })).catch(() => ({}))
  anota(`tela do pedido ${pronto ? 'carregou' : 'NÃO carregou'}: ${JSON.stringify(diag)}`)
  if (!pronto) { await foto('tela'); throw new Error('A tela Lentes+serviços não carregou: ' + JSON.stringify(diag).slice(0, 250)) }
  await page.waitForTimeout(1500)
  // aceita o aviso de entrada ("Estou de acordo"), se aparecer
  const acordo = page.getByRole('button', { name: 'Estou de acordo' })
  if (await acordo.isVisible().catch(() => false)) { await acordo.click(); anota('aviso inicial: estou de acordo') }
  const inv0 = await inventario()

  // 1. Pedido
  await aba('Pedido')
  await preencher('#autorizou', (p.aprovado_por || 'IDEALIZE').slice(0, 30), 'solicitante')
  await preencher('#oc', p.oc, 'ordem de compra')
  await foto('1 Pedido')

  // 2. Receita
  await aba('Receita')
  // 1º o grau (mexer no grau apaga a lente escolhida), depois a lente
  for (const o of ['OD', 'OE']) {
    const x = rx(o)
    await preencher('#longeEsferico' + o, grau(x.esf ?? 0), 'esférico ' + o)
    await preencher('#longeCilindrico' + o, x.cil ? grau(x.cil) : '', 'cilíndrico ' + o)
    await preencher('#longeEixo' + o, x.cil ? x.eixo : '', 'eixo ' + o)
    await preencher('#adicao' + o, x.ad ? grau(x.ad) : '', 'adição ' + o)
    await preencher('#dnp' + o, x.dnp, 'DNP ' + o)
    await preencher('#altura' + o, x.alt, 'altura ' + o)
  }
  await page.waitForTimeout(1500)
  // com "ambos os olhos" marcado, escolher a lente do OD já copia para o OE (escolher o OE depois apaga o OD)
  await escolher('tipoOD', tipoCod, 'tipo OD')
  await page.waitForTimeout(1500)
  await escolherProduto('linhaOD', p.braslab_produto)
  await page.waitForTimeout(2000)
  anota(`lentes antes de incluir: ${await estadoLentes()}`)
  await foto('2a Receita antes de incluir')
  const incluir = page.getByText(/INCLUIR\s*\/?\s*ATUALIZAR PRODUTO/i)
  if (await incluir.count()) { await incluir.first().click().catch(() => {}); await page.waitForTimeout(2500); anota('clicou INCLUIR/ATUALIZAR PRODUTO') }
  else anota('botão INCLUIR/ATUALIZAR PRODUTO não encontrado')
  await foto('2 Receita')
  await fecharAlerta('incluir produto')
  anota(`lentes depois de incluir: ${await estadoLentes()}`)
  const inv2 = await inventario()

  // 3. Serviços
  await aba('Serviços')
  anota('serviços na página: ' + await page.evaluate(() => [...document.querySelectorAll('input,select,textarea,button,a,[onclick]')].filter((e) => /servi/i.test((e.id || '') + (e.name || '') + (e.placeholder || '') + (e.getAttribute('onclick') || '') + (e.className || ''))).slice(0, 30).map((e) => `${e.tagName}#${e.id || ''}[${e.name || ''}] ph=${(e.placeholder || '').slice(0, 30)} vis=${!!e.offsetParent} oc=${(e.getAttribute('onclick') || '').slice(0, 50)}`).join(' | ')).catch((x) => 'erro ' + x.message))
  if (servico) {
    // abre a lista de serviços de tratamento (ícone do portal) e busca pelo nome
    const ab = await page.evaluate(() => { if (typeof window.buscarServicos !== 'function') return 'função buscarServicos não existe'; window.buscarServicos('T', false); return 'ok' }).catch((x) => 'erro ' + x.message)
    anota('abrir serviços (T): ' + ab)
    await page.waitForTimeout(3000)
    const busca = page.locator('#inputSearchServico')
    if (await busca.isVisible().catch(() => false)) { await busca.fill(servico); await busca.press('Enter').catch(() => {}); await page.waitForTimeout(2500) }
    else anota('campo de busca de serviço continua escondido')
    anota('lista de serviços: ' + await page.evaluate(() => { const m = [...document.querySelectorAll('.modal.show, .modal.in, [id*=ervico]')].find((e) => e.offsetParent); return m ? m.innerText.replace(/\s+/g, ' ').slice(0, 600) : 'nenhuma janela de serviços visível' }).catch((x) => 'erro ' + x.message))
    await foto('3a Serviços lista')
    await guardarServicos(p.braslab_produto).catch((x) => anota('catálogo de serviços: ' + String(x.message).slice(0, 80)))
    // na lista "Serviços / Tratamentos", acha a linha do serviço (ignorando pontos e espaços) e clica no "+"
    const alvoSv = servico.normalize('NFD').replace(/[^A-Za-z0-9]/g, '').toUpperCase()
    const add = await page.evaluate((alvo) => {
      const n = (t) => String(t).normalize('NFD').replace(/[^A-Za-z0-9]/g, '').toUpperCase()
      const linhas = [...document.querySelectorAll('tr')].filter((tr) => tr.offsetParent && tr.cells.length >= 3)
      const tr = linhas.find((l) => n(l.cells[1]?.innerText || '').includes(alvo))
      if (!tr) return 'não achei na lista (' + linhas.slice(0, 12).map((l) => (l.cells[1]?.innerText || '').trim()).join(' | ') + ')'
      const b = tr.querySelector('button, a, i, img, [onclick]') && [...tr.querySelectorAll('button, a, [onclick], i, img')].pop()
      if (!b) return 'achei "' + tr.cells[1].innerText.trim() + '" mas sem botão +'
      b.click(); return 'adicionado: ' + tr.cells[0].innerText.trim() + ' ' + tr.cells[1].innerText.trim()
    }, alvoSv).catch((x) => 'erro ' + x.message)
    anota('serviço ' + servico + ': ' + add)
    await page.waitForTimeout(2000)
    await fecharAlerta('serviço')
    await foto('3b Serviço adicionado')
    await page.locator('#close_servicos').click({ timeout: 3000 }).catch(() => page.keyboard.press('Escape').catch(() => {}))
    await page.waitForTimeout(1000)
  }
  await foto('3 Serviços')

  // 4. Armação
  await aba('Armação')
  if (p.arm_modelo) {
    const r = await page.evaluate((n) => { if (typeof window.selecionarModelo === 'function') { window.selecionarModelo(n); return 'ok' } return 'função selecionarModelo não existe' }, Number(p.arm_modelo)).catch((x) => 'erro ' + x.message)
    anota(`modelo ${p.arm_modelo}: ${r}`)
  }
  if (p.arm_tipo_codigo != null) await escolher('armacao', p.arm_tipo_codigo, 'tipo de armação')
  await preencher('#mha', p.arm_mha, 'MHA'); await preencher('#mva', p.arm_mva, 'MVA')
  await preencher('#ponte', p.arm_ponte, 'ponte'); await preencher('#dma', p.arm_dma, 'DMA')
  await preencher('#diametro', p.arm_diametro, 'diâmetro')
  await escolher('situacaoAro', p.arm_situacao === 'USADO' ? 'USADO' : 'NOVO', 'situação do aro')   // a loja monta: sempre aro novo
  await foto('4 Armação')
  // clip-on: a Braslab pergunta quando o grau positivo (longe ou perto) chega a +5,00 — a loja não usa clip-on: marca "NÃO"
  // (aprovado pelo Diego em 24/12/2026). Escolhe pela palavra escrita ao lado da bolinha, não pelo valor interno do portal.
  const cl = await page.evaluate(() => {
    const radios = [...document.querySelectorAll('input[type=radio][name=Radio_Clipon]')]
    if (!radios.length || !radios.some((r) => r.offsetParent)) return { tem: false }
    const rot = (r) => { const l = (r.id && document.querySelector(`label[for="${r.id}"]`)) || r.closest('label'); let t = l ? l.innerText : ''
      if (!t) { let n = r.nextSibling; while (n && !t) { t = (n.textContent || '').trim(); n = n.nextSibling } }
      return String(t).replace(/\s+/g, ' ').trim() }
    const ops = radios.map((r) => ({ r, t: rot(r) }))
    const nao = ops.find((o) => /^n[aã]o\.?$/i.test(o.t))
    if (!nao) return { tem: true, ok: false, ops: ops.map((o) => `${o.r.id}=${o.r.value}:"${o.t}"`).join(' | ') }
    nao.r.click(); nao.r.checked = true; nao.r.dispatchEvent(new Event('change', { bubbles: true }))
    return { tem: true, ok: nao.r.checked, escolhido: `${nao.r.id}=${nao.r.value}:"${nao.t}"`, ops: ops.map((o) => `${o.r.id}=${o.r.value}:"${o.t}"`).join(' | ') }
  }).catch((x) => ({ tem: true, ok: false, ops: 'erro ' + x.message }))
  if (cl.tem) {
    anota('clip-on: ' + (cl.ok ? 'marcado NÃO (' + cl.escolhido + ')' : 'não achei a opção NÃO') + ' · opções ' + cl.ops)
    if (!cl.ok) throw new Error('A Braslab pede a informação de clip-on e não achei a opção "NÃO" na tela. Nada foi pedido. Mostre ao Claude.')
    await foto('4b Clip-on')
  }
  const inv4 = await inventario()

  // 5. Paciente e Obs.
  await aba('Paciente')
  await preencher('#paciente', String(p.cliente || '').slice(0, 60), 'paciente')
  await foto('5 Paciente')
  await aba('Obs.')
  if (p.observacao) await preencher('#message', p.observacao, 'observação')
  await foto('6 Obs')
  const inv6 = await inventario()

  if (!modoEnvio) {
    return { situacao: 'SIMULADO', relatorio: { passos: [...passos], rede: [...rede], bloqueadas: [...bloqueadas], campos: { inicio: inv0, receita: inv2, armacao: inv4, obs: inv6 } } }
  }
  // ---- modo ENVIAR ----
  const texto = await enviarPedido()
  const doTexto = (texto.match(/pedido[^0-9]{0,40}(\d{5,})/i) || [])[1] || null
  const daConsulta = await consultarPorOC(p.oc)
  const numero = daConsulta || doTexto
  const relatorio = { passos: [...passos], rede: [...rede], textoEnvio: texto.slice(0, 1500) }
  if (!numero) {
    const avisos = await lerAvisosDaTela()
    if (avisos) anota('mensagens na tela depois de enviar: ' + avisos)
    relatorio.passos = [...passos]
    const semEnvio = !rede.some((r) => /formaspagtos|modalcomprovantes|consultaDetalhada/i.test(r))
    throw Object.assign(new Error(semEnvio
      ? 'A Braslab não aceitou o pedido (o envio não saiu do portal)' + (avisos ? ': ' + avisos.slice(0, 200) : '. Veja os prints de Armação/Receita.') + ' Nada foi pedido.'
      : 'Cliquei em ENVIAR PEDIDO mas não achei o número. CONFIRA NO PORTAL antes de colocar na fila de novo.'), { relatorio })
  }
  return { situacao: 'ENVIADO', pedido: numero, relatorio }
}

// lê o valor que a Braslab mostra para cada lente com a receita do pedido (não envia nada)
async function testarPrecos(p, produtos, zerar = true) {
  if (zerar) { passos.length = 0; prints.length = 0 }
  const rx = (o) => (p.receita || []).find((x) => x.olho === o) || {}
  await entrar()
  await page.goto(`${BRASLAB}/`, { waitUntil: 'domcontentloaded' })
  await page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {})
  const menu = page.locator('a', { hasText: /^\s*Lentes\s*\+\s*servi/i }).first()
  await menu.evaluate((el) => el.click()).catch(() => {}); await page.waitForURL(/laboratorio/, { timeout: TEMPO }).catch(() => {})
  await page.locator('#longeEsfericoOD').first().waitFor({ state: 'attached', timeout: 30000 })
  await page.waitForTimeout(1500)
  const acordo = page.getByRole('button', { name: 'Estou de acordo' })
  if (await acordo.isVisible().catch(() => false)) await acordo.click()
  // a Braslab só calcula o valor com a ordem de compra preenchida (isso não grava pedido)
  await aba('Pedido')
  await preencher('#oc', p.os, 'ordem de compra')
  await aba('Receita')
  for (const o of ['OD', 'OE']) {
    const x = rx(o)
    await preencher('#longeEsferico' + o, grau(x.esf ?? 0), 'esférico ' + o)
    await preencher('#longeCilindrico' + o, x.cil ? grau(x.cil) : '', 'cilíndrico ' + o)
    await preencher('#longeEixo' + o, x.cil ? x.eixo : '', 'eixo ' + o)
    await preencher('#adicao' + o, x.ad ? grau(x.ad) : '', 'adição ' + o)
    await preencher('#dnp' + o, x.dnp, 'DNP ' + o)
    await preencher('#altura' + o, x.alt, 'altura ' + o)
  }
  await page.waitForTimeout(1500)
  const itens = []
  let k = 0
  for (const prod of produtos) {
    k++
    await escolher('tipoOD', 'M', 'tipo OD')
    await page.waitForTimeout(1500)
    const ok = await escolherProduto('linhaOD', prod)
    await page.waitForTimeout(2000)
    const incluir = page.getByText(/INCLUIR\s*\/?\s*ATUALIZAR PRODUTO/i)
    if (ok && await incluir.count()) { await incluir.first().click().catch(() => {}); await page.waitForTimeout(3500) }
    await fecharAlerta('incluir ' + prod)
    // tudo que parece preço na tela (R$), com o texto em volta
    const precos = await page.evaluate(() => [...document.querySelectorAll('body *')].filter((e) => e.offsetParent && e.childElementCount === 0 && /R\$\s*[\d.,]+/.test(e.textContent || ''))
      .map((e) => { const caixa = e.closest('tr,li,div'); return (caixa ? caixa.innerText : e.textContent).replace(/\s+/g, ' ').trim().slice(0, 140) }).filter((t, i, a) => a.indexOf(t) === i).slice(0, 25)).catch(() => [])
    // valor do par = valor final da linha desta lente ÷ quantidade (0,50 = 1 lente)
    const esc = prod.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const re = new RegExp(esc + '(?:\\s+SURF)?\\s+PR\\s+([\\d,]+)\\s+R\\$\\s*[\\d.,]+\\s+[\\d.,]+%\\s+R\\$\\s*([\\d.,]+)', 'i')
    const num = (v) => Number(String(v).replace(/\./g, '').replace(',', '.'))
    let par = null
    for (const t of precos) { const m = t.match(re); if (m && num(m[1]) > 0) { par = Math.round(num(m[2]) / num(m[1]) * 100) / 100; break } }
    anota(`${prod}: ${ok ? 'escolhido' : 'NÃO achado'} · par ${par != null ? 'R$ ' + par.toFixed(2) : 'sem valor'} · preços na tela: ${precos.join(' || ')}`)
    itens.push({ produto: prod, achado: ok, par, precos })
    await foto(`T${k} ${prod}`)
  }
  return { itens }
}

// tela de Lentes prontas: escolhe o "Tipo de Produtos", desliga FAVORITOS e liga/desliga PEDIDO EM GRADE
async function prepararProntas(tipo, grade) {
  const r = await page.evaluate(({ tipo, grade }) => {
    const n = (s) => String(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().trim()
    const out = []
    const sel = [...document.querySelectorAll('select')].find((s) => [...s.options].some((o) => /MULTIFOCAL ACABADO/i.test(o.text)))
    if (sel) {
      const o = [...sel.options].find((x) => n(x.text) === n(tipo))
      out.push('select#' + sel.id + ' opções: ' + [...sel.options].map((x) => x.text).join('|'))
      if (o && sel.value !== o.value) { if (window.jQuery) window.jQuery(sel).val(o.value).trigger('change'); else { sel.value = o.value; sel.dispatchEvent(new Event('change', { bubbles: true })) } out.push('tipo → ' + o.text) }
      else out.push(o ? 'tipo já era ' + o.text : 'tipo ' + tipo + ' não existe')
    } else out.push('select de tipo não achado')
    const fav = document.getElementById('switchFavoritos'); if (fav && fav.checked) { fav.click(); out.push('favoritos desligado') }
    const gr = document.getElementById('EscolhaGrade'); if (gr && gr.checked !== !!grade) { gr.click(); out.push('grade ' + (grade ? 'ligada' : 'desligada')) }
    return out.join(' · ')
  }, { tipo, grade }).catch((x) => 'erro ' + x.message)
  anota('tela de prontas: ' + r)
  await page.waitForTimeout(3000); await page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {})
}
// código da grade da Braslab para a C.O. A.R. 1.56: A156+025-050 (esf +0,25 cil -0,50); id do campo troca + por __ e - por _
function chaveGrade(prefixo, esf, cil) {
  const p = (v) => (Number(v) < 0 ? '-' : '+') + String(Math.round(Math.abs(Number(v)) * 100)).padStart(3, '0')
  const nome = prefixo + p(esf) + p(cil)
  return { nome, id: nome.replace(/\+/g, '__').replace(/-/g, '_') }
}
// pedido de estoque pela grade das Lentes prontas: itens = [{esf, cil, lentes}]; enviar=false para no carrinho, mostra e esvazia
async function gradeEstoque(produto, itens, enviar) {
  passos.length = 0; prints.length = 0; pusNoCarrinho = false
  await entrar()
  await page.goto(`${BRASLAB}/`, { waitUntil: 'domcontentloaded' })
  await page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {})
  const qIni = await qtdCarrinho()
  anota('carrinho antes: ' + qIni)
  if (qIni) { pusNoCarrinho = true; if (!(await esvaziarCarrinho('antes do estoque'))) throw new Error('Carrinho da Braslab com itens e não consegui esvaziar.'); await page.goto(`${BRASLAB}/`, { waitUntil: 'domcontentloaded' }) }
  const menu = page.locator('a', { hasText: /^\s*Lentes\s*prontas/i }).first()
  await menu.evaluate((el) => el.click()).catch(() => {}); await page.waitForTimeout(4000)
  await page.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {})
  await prepararProntas('VISÃO SIMPLES', true)
  const busca = page.locator('#consultaItem').first()
  if (await busca.count()) { await busca.fill(produto).catch(() => {}); await busca.press('Enter').catch(() => {}); await page.waitForTimeout(4000) }
  const alvo = norm(produto)
  const abriu = await page.evaluate((alvo) => { const n = (s) => String(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/\s+/g, ' ').trim(); const el = [...document.querySelectorAll('a,button,div,h5,h6,span,p')].filter((e) => e.offsetParent && n(e.textContent) === alvo)[0]; if (!el) return 'não achei'; (el.closest('a,button,[onclick],.card') || el).click(); return 'ok' }, alvo).catch((x) => 'erro ' + x.message)
  anota('abrir ' + alvo + ': ' + abriu)
  if (abriu !== 'ok') throw new Error('Lente de estoque não encontrada: ' + produto)
  await page.waitForTimeout(5000); await page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {})
  const prefixo = await page.evaluate(() => { const i = document.querySelector('input[data-codigo-prod]'); return i ? i.getAttribute('data-codigo-prod').replace(/[+-]\d{3}[+-]\d{3}$/, '') : null }).catch(() => null)
  anota('prefixo da grade: ' + prefixo)
  if (!prefixo) throw new Error('A grade da lente não carregou.')
  // preenche cada grau (quantidade em pares: 1 lente = 0,50)
  const res = await page.evaluate(({ itens, prefixo }) => {
    const p = (v) => (Number(v) < 0 ? '-' : '+') + String(Math.round(Math.abs(Number(v)) * 100)).padStart(3, '0')
    return itens.map((it) => {
      const nome = prefixo + p(it.esf) + p(it.cil), id = nome.replace(/\+/g, '__').replace(/-/g, '_')
      const el = document.getElementById(id)
      if (!el) return { ...it, ok: false, motivo: 'grau não existe na grade (' + nome + ')' }
      const v = (it.lentes / 2).toFixed(2).replace('.', ',')
      el.focus(); el.dispatchEvent(new Event('focus'))
      el.value = v
      el.dispatchEvent(new Event('input', { bubbles: true }))
      el.dispatchEvent(new Event('change', { bubbles: true }))
      el.dispatchEvent(new Event('blur')); el.blur()
      return { ...it, ok: true, nome, valor: el.value, estoqueBraslab: el.getAttribute('data-stock') }
    })
  }, { itens, prefixo })
  anota('grade preenchida: ' + res.map((r) => `${r.esf}/${r.cil}=${r.ok ? r.valor + ' PR' : r.motivo}${r.estoqueBraslab ? ' (disp. ' + r.estoqueBraslab + ')' : ''}`).join(' · '))
  await page.waitForTimeout(1500)
  anota('valores na tela: ' + (await txt(4000)).match(/Valores dos Itens.{0,160}/)?.[0])
  await foto('G1 Grade preenchida')
  // botão de pôr no carrinho
  const botoes = await page.evaluate(() => [...document.querySelectorAll('button,a,[onclick]')].filter((e) => e.offsetParent).map((e) => ((e.innerText || '').trim() || e.title || e.id || e.className || '').toString().replace(/\s+/g, ' ').slice(0, 40) + '{' + (e.getAttribute('onclick') || '').slice(0, 60) + '}').filter((t) => /carrinho|adicion|cart|incluir/i.test(t))).catch(() => [])
  anota('botões de carrinho: ' + botoes.join(' | '))
  const add = await page.evaluate(() => { const el = [...document.querySelectorAll('.BtnAdicionarCarrinho, #BtnAdicionarCarrinho')].find((e) => e.offsetParent) || document.querySelector('.BtnAdicionarCarrinho'); if (el) { el.click(); return 'cliquei BtnAdicionarCarrinho' } if (typeof window.add === 'function') { window.add(); return 'chamei add()' } return 'não achei' }).catch((x) => 'erro ' + x.message)
  anota('adicionar: ' + add)
  if (/não achei|erro/.test(add)) throw new Error('Botão de adicionar a grade ao carrinho não encontrado.')
  pusNoCarrinho = true
  await page.waitForTimeout(4000)
  const aviso = await page.evaluate(() => { const m = document.querySelector('.swal2-popup, .swal-modal, .sweet-alert'); return m && m.offsetParent !== null ? m.innerText.replace(/\s+/g, ' ').slice(0, 200) : '' }).catch(() => '')
  anota('aviso: ' + aviso)
  await page.locator('.swal2-cancel, .swal2-deny, button:has-text("Continuar Comprando")').first().click({ timeout: 3000 }).catch(() => {})
  await page.waitForTimeout(2000)
  const esperado = res.filter((r) => r.ok).reduce((a, r) => a + r.lentes / 2, 0)
  // o contador do topo demora a atualizar (18/12 leu 0 com 6 pares no carrinho): espera até bater
  let qtd = -1
  for (let i = 0; i < 8; i++) {
    qtd = await qtdCarrinho()
    if (Math.abs(qtd - esperado) < 0.01) break
    await page.waitForTimeout(2500)
    if (i === 3) { await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {}); await page.waitForTimeout(3000) }
  }
  anota(`carrinho (topo): ${qtd} pares (esperado ${esperado})`)
  await abrirFinalizar()
  const itF = await itensFinalizar()
  anota('tela de finalizar: ' + itF.linhas.join(' | '))
  // a quantidade que vale é a da tela de finalizar (linha do produto: "... PR 6,00 R$ ...")
  const qFin = itF.linhas.map((l) => l.match(/^\s*\d+\s.*?\bPR\s+([\d.,]+)\s+R\$/)).filter(Boolean).reduce((a, m) => a + Number(m[1].replace(/\./g, '').replace(',', '.')), 0)
  anota(`carrinho (tela de finalizar): ${qFin} pares`)
  if (qFin > 0) qtd = qFin
  await foto('G2 Tela de finalizar')
  if (!enviar) {
    const ok = await esvaziarCarrinho('fim do teste de estoque'); pusNoCarrinho = !ok
    await foto('G3 Carrinho esvaziado')
    return { situacao: 'SIMULADO', itens: res, carrinho: qtd, esperado, esvaziado: ok }
  }
  return { situacao: 'PRONTO_PARA_ENVIAR', itens: res, carrinho: qtd, esperado }
}
async function explorarEstoque(te) {
  passos.length = 0; prints.length = 0
  const limpo = (h) => h.replace(/\s(style|class)="[^"]*"/g, '').replace(/<svg[\s\S]*?<\/svg>/g, '<svg/>').replace(/<img[^>]*>/g, '<img/>').replace(/\s+/g, ' ')
  await entrar()
  await page.goto(`${BRASLAB}/`, { waitUntil: 'domcontentloaded' })
  await page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {})
  anota('carrinho: ' + await qtdCarrinho())
  const menu = page.locator('a', { hasText: /^\s*Lentes\s*prontas/i }).first()
  await menu.evaluate((el) => el.click()).catch(() => {}); await page.waitForTimeout(4000)
  await page.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {})
  // 1) IMPORTAR ARQUIVOS: como é o botão (input de arquivo?) e o texto de ajuda
  const modal = await page.evaluate(() => { const b = [...document.querySelectorAll('a,button,label,div')].find((e) => e.childElementCount <= 1 && /IMPORTAR ARQUIVOS/i.test(e.textContent || '')); const box = b && (b.closest('div')?.parentElement || b); const files = [...document.querySelectorAll('input[type=file]')].map((f) => f.outerHTML).join(' '); const ajuda = [...document.querySelectorAll('*')].find((e) => e.childElementCount > 0 && /Modelos para realizar importa/i.test(e.textContent || '') && e.textContent.length < 800); return 'BOTÃO: ' + (box ? box.outerHTML : '') + ' || FILES: ' + files + ' || AJUDA: ' + (ajuda ? ajuda.outerHTML : '') }).catch(() => '')
  anota('IMPORTAR ARQUIVOS (html): ' + limpo(modal).slice(0, 5000))
  const imgs = await page.evaluate(() => [...document.querySelectorAll('.modal img, [role=dialog] img')].filter((e) => e.offsetParent).map((e) => e.src).slice(0, 5)).catch(() => [])
  anota('imagens do modal: ' + imgs.join(' | '))
  await foto('E1 Importar arquivos')
  await page.keyboard.press('Escape').catch(() => {}); await page.waitForTimeout(1000)
  await page.locator('.modal.show .close, .modal.show [data-dismiss=modal], .modal.show button:has-text("Fechar")').first().click({ timeout: 2000 }).catch(() => {})
  await page.waitForTimeout(1000)
  // 2) PEDIDO EM GRADE: tipo VISÃO SIMPLES, sem favoritos, grade ligada; busca a lente e abre
  await prepararProntas('VISÃO SIMPLES', true)
  const busca = page.locator('#consultaItem').first()
  if (await busca.count()) { await busca.fill(te.produto || 'C.O. A.R. 1.56').catch(() => {}); await busca.press('Enter').catch(() => {}); await page.waitForTimeout(4000) }
  const alvo = norm(te.produto || 'C.O. A.R. 1.56')
  const abriu = await page.evaluate((alvo) => { const n = (s) => String(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/\s+/g, ' ').trim(); const el = [...document.querySelectorAll('a,button,div,h5,h6,span,p')].filter((e) => e.offsetParent && n(e.textContent) === alvo)[0]; if (!el) return 'não achei'; (el.closest('a,button,[onclick],.card') || el).click(); return 'ok' }, alvo).catch((x) => 'erro ' + x.message)
  anota('abrir ' + alvo + ': ' + abriu)
  await page.waitForTimeout(5000); await page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {})
  anota('tela: ' + new URL(page.url()).pathname + ' · ' + (await txt(1500)))
  const inv = await page.evaluate(() => [...document.querySelectorAll('input,select,textarea')].filter((e) => e.offsetParent).map((e) => `${e.tagName}:${e.type}#${e.id}[${e.name}]=${String(e.value).slice(0, 15)}`).slice(0, 60)).catch(() => [])
  anota('campos (' + inv.length + '): ' + inv.join(' | '))
  const tab = await page.evaluate(() => { const t = [...document.querySelectorAll('table')].filter((e) => e.offsetParent).sort((a, b) => b.querySelectorAll('input').length - a.querySelectorAll('input').length)[0]; return t ? t.outerHTML : '' }).catch(() => '')
  anota('maior tabela (html): ' + limpo(tab).slice(0, 4000))
  await foto('E2 Pedido em grade')
  await page.mouse.wheel(0, 600).catch(() => {}); await page.waitForTimeout(800); await foto('E3 Pedido em grade (rolado)')
  return { ok: true }
}

// ---------- pedido de estoque (20h) ----------
const salvarEstoque = (token, id, dados) => adm('rpc/estoque_pedido_salvar', { method: 'POST', body: JSON.stringify({ p_token: token, p_id: id, p_dados: dados }) })
async function principalEstoque(token) {
  const ok = await adm('rpc/robo_lente_token_ok', { method: 'POST', body: JSON.stringify({ p: token || '' }) })
  if (ok !== true) return { status: 401, corpo: { erro: 'acesso negado' } }
  const E = ((await adm('robo_regras?select=valor&chave=eq.estoque'))[0] || {}).valor || {}
  const modo = String(E.modo || 'DESLIGADO').toUpperCase()
  if (modo === 'DESLIGADO') return { status: 200, corpo: { estoque: 'desligado' } }
  const un = E.unidade || 'saovicente', min = Number(E.min), max = Number(E.max)
  if (!(min > 0 && max >= min)) return { status: 200, corpo: { estoque: 'regras inválidas' } }
  // não pede duas vezes no mesmo dia (vale só para pedido de verdade)
  const hoje = new Date(Date.now() - 3 * 3600000).toISOString().slice(0, 10)
  const doDia = await adm(`estoque_pedidos?select=id,situacao&unidade=eq.${un}&criado_em=gte.${hoje}T03:00:00Z&situacao=not.in.(SIMULADO,ERRO)`)
  if (modo === 'ENVIAR' && doDia.length) return { status: 200, corpo: { estoque: 'já foi feito hoje', id: doDia[0].id } }
  // saldo do Sistema ADM e o que já foi pedido e não chegou
  const saldo = await adm(`estoque_${un}?select=esf,cil,qty`)
  const pend = await adm(`estoque_pedidos?select=itens&unidade=eq.${un}&situacao=in.(AGUARDANDO,PARCIAL,ATRASADO,ENVIANDO)`)
  const k = (e, c) => Number(e).toFixed(2) + '|' + Number(c).toFixed(2), falta = {}
  pend.forEach((p) => (p.itens || []).forEach((i) => { const f = Math.max(0, (i.lentes || 0) - (i.chegou || 0)); if (f) falta[k(i.esf, i.cil)] = (falta[k(i.esf, i.cil)] || 0) + f }))
  const itens = saldo.filter((x) => Number(x.qty) < min).map((x) => ({ esf: Number(x.esf), cil: Number(x.cil), saldo: Number(x.qty), pendente: falta[k(x.esf, x.cil)] || 0 }))
    .map((x) => ({ ...x, lentes: Math.max(0, max - x.saldo - x.pendente) })).filter((x) => x.lentes > 0)
    .sort((a, b) => a.esf - b.esf || b.cil - a.cil)
  if (!itens.length) return { status: 200, corpo: { estoque: 'nada para pedir' } }
  const enviar = modo === 'ENVIAR'
  const id = await salvarEstoque(token, null, { unidade: un, situacao: enviar ? 'ENVIANDO' : 'SIMULANDO', itens: itens.map((i) => ({ ...i, chegou: 0 })) })
  modoEnvio = enviar; liberaCarrinho = true
  await abrir()
  try {
    const out = await gradeEstoque(E.lente || 'C.O. A.R. 1.56', itens, enviar)
    const naoFoi = out.itens.filter((i) => !i.ok)
    if (naoFoi.length) anota('graus que a grade não tem: ' + naoFoi.map((i) => i.esf + '/' + i.cil).join(', '))
    const pedidos = out.itens.filter((i) => i.ok).map((i) => ({ esf: i.esf, cil: i.cil, saldo: i.saldo, pendente: i.pendente, lentes: i.lentes, chegou: 0 }))
    if (!enviar) {
      await salvarEstoque(token, id, { situacao: 'SIMULADO', itens: pedidos, mensagem: passos.join(' | ').slice(0, 8000), prints: JSON.stringify(prints) })
      return { status: 200, corpo: { estoque: 'simulado', id, lentes: pedidos.reduce((a, i) => a + i.lentes, 0) } }
    }
    // de verdade: confere o carrinho, preenche a ordem de compra e envia
    if (Math.abs(out.carrinho - out.esperado) > 0.01) { const ok = await esvaziarCarrinho('quantidade diferente'); pusNoCarrinho = !ok; throw new Error(`Carrinho com ${out.carrinho} pares e o pedido pede ${out.esperado}. Não enviei.`) }
    const oc = 'EST' + hoje.slice(2).replace(/-/g, '')
    await preencher('#oc', oc, 'ordem de compra')
    const texto = await enviarPedido()
    pusNoCarrinho = false
    const numero = (texto.match(/ID do pedido\s*:?\s*(\d{5,})/i) || texto.match(/pedido[^0-9]{0,40}(\d{5,})/i) || [])[1] || await consultarPorOC(oc)
    await salvarEstoque(token, id, { situacao: numero ? 'AGUARDANDO' : 'ERRO', braslab_pedido: numero || null, itens: pedidos,
      mensagem: (numero ? '' : 'CLIQUEI EM ENVIAR MAS NÃO ACHEI O NÚMERO — CONFIRA NO PORTAL (OC ' + oc + '). ') + passos.join(' | ').slice(0, 7000), prints: JSON.stringify(prints) })
    return { status: 200, corpo: { estoque: numero ? 'enviado' : 'sem número', id, pedido: numero } }
  } catch (e) {
    await foto('erro estoque')
    if (pusNoCarrinho) await esvaziarCarrinho('depois do erro').catch(() => {})
    await salvarEstoque(token, id, { situacao: 'ERRO', mensagem: String(e.message).slice(0, 300) + ' | ' + passos.join(' | ').slice(0, 7000), prints: JSON.stringify(prints) }).catch(() => {})
    return { status: 200, corpo: { estoque: 'erro', erro: e.message } }
  } finally { liberaCarrinho = false }
}

// ---------- principal ----------
async function principal(token) {
  const ok = await adm('rpc/robo_lente_token_ok', { method: 'POST', body: JSON.stringify({ p: token || '' }) })
  if (ok !== true) return { status: 401, corpo: { erro: 'acesso negado' } }
  const regras = await adm('robo_regras?select=chave,valor')
  const R = {}; (regras || []).forEach((x) => { R[x.chave] = x.valor })
  modoEnvio = String(R.robo_modo || 'TESTE').toUpperCase() === 'ENVIAR'
  // exploração da tela de estoque na Braslab (pedido em grade / importar arquivos): só olha, não põe no carrinho
  if (R.teste_estoque && R.teste_estoque.modo) {
    const te = R.teste_estoque
    await adm('robo_regras?chave=eq.teste_estoque', { method: 'PATCH', body: JSON.stringify({ valor: {} }) })
    modoEnvio = false
    await abrir()
    let out
    try {
      if (te.modo === 'carrinho') { liberaCarrinho = true; out = await gradeEstoque(te.produto || 'C.O. A.R. 1.56', te.itens || [], false) }
      else out = await explorarEstoque(te)
    } catch (e) {
      out = { erro: String(e.message).slice(0, 300) }
      if (pusNoCarrinho) { const ok = await esvaziarCarrinho('depois do erro').catch(() => false); out.carrinho = ok ? 'esvaziado' : 'NÃO ESVAZIOU' }
    } finally { liberaCarrinho = false }
    await adm('robo_regras?on_conflict=chave', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify([{ chave: 'teste_estoque_resultado', valor: { em: new Date().toISOString(), ...out, passos: [...passos], prints } }]) })
    return { status: 200, corpo: { teste_estoque: 'feito' } }
  }
  // mapa da Haytek (Claude liga em robo_regras.teste_haytek = { modo: 'mapa', urls? }): só lê, nada é enviado
  if (R.teste_haytek && R.teste_haytek.modo) {
    const th = R.teste_haytek
    await adm('robo_regras?chave=eq.teste_haytek', { method: 'PATCH', body: JSON.stringify({ valor: {} }) })
    await abrir()
    let out
    try {
      if (th.modo === 'catalogo') {
        passos.length = 0; prints.length = 0; rede.length = 0; bloqueadas.length = 0; soLeitura = true; modoEnvio = false
        await haytekEntrar(); await haytekEmpresa((R.haytek || {}).empresa || 'SP3485')
        out = { ...(await haytekCatalogo()), bloqueadas: [...new Set(bloqueadas)] }
      } else if (th.modo === 'limpar') {
        passos.length = 0; prints.length = 0; rede.length = 0; bloqueadas.length = 0; soLeitura = true; modoEnvio = false
        await haytekEntrar(); await haytekEmpresa((R.haytek || {}).empresa || 'SP3485')
        out = { ...(await haytekLimparCarrinho()), bloqueadas: [...new Set(bloqueadas)], rede: [...new Set(rede)].slice(0, 60) }
      } else if (th.modo === 'preencher') {
        passos.length = 0; prints.length = 0; rede.length = 0; bloqueadas.length = 0; soLeitura = true; modoEnvio = false
        const ped = (await adm(`pedidos_lente?select=*&os=eq.${encodeURIComponent(th.os)}&order=oculos.asc&limit=1`))[0]
        if (!ped) throw new Error('OS não encontrada')
        ped.oc = String(ped.os)
        const pr = await haytekPreencher(ped, R)
        if (th.carrinho) await haytekCarrinhoTeste(ped, R)
        out = { os: th.os, ...pr, bloqueadas: [...new Set(bloqueadas)], rede: [...new Set(rede)].slice(0, 60) }
      } else out = await haytekMapa(th, R)
    } catch (e) { await foto('Haytek · erro'); out = { erro: String(e.message).slice(0, 300), bloqueadas: [...new Set(bloqueadas)], rede: [...new Set(rede)].slice(0, 60) } } finally { soLeitura = false; haytekCarrinho = false }
    await adm('robo_regras?on_conflict=chave', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify([{ chave: 'teste_haytek_resultado', valor: { em: new Date().toISOString(), ...out, passos: [...passos], prints } }]) })
    return { status: 200, corpo: { teste_haytek: 'feito' } }
  }
  // teste de preço (Cadastros/Claude liga em robo_regras.teste_preco = {os, produtos}): só lê valores, não envia nada
  if (R.teste_preco && R.teste_preco.os) {
    const tp = R.teste_preco
    await adm('robo_regras?chave=eq.teste_preco', { method: 'PATCH', body: JSON.stringify({ valor: {} }) })
    const ped = (await adm(`pedidos_lente?select=*&os=eq.${encodeURIComponent(tp.os)}&limit=1`))[0]
    if (!ped) return { status: 200, corpo: { teste_preco: 'OS não encontrada' } }
    modoEnvio = false
    await abrir()
    let out
    try { out = await testarPrecos(ped, tp.produtos || []) } catch (e) { out = { erro: String(e.message).slice(0, 300) } }
    await adm('robo_regras?on_conflict=chave', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify([{ chave: 'teste_preco_resultado', valor: { em: new Date().toISOString(), os: tp.os, ...out, passos: [...passos], prints } }]) })
    return { status: 200, corpo: { teste_preco: 'feito' } }
  }
  const inicio = Date.now()
  const proximo = async () => (await adm(`pedidos_lente?select=*&status=eq.APROVADO&robo_situacao=eq.AGUARDANDO&order=aprovado_em.asc&limit=1`))[0]
  const fila = [await proximo()].filter(Boolean)
  const res = { fila: fila.length, modo: modoEnvio ? 'ENVIAR' : 'TESTE', feitos: [] }
  if (!fila.length) return { status: 200, corpo: res }
  // outra chamada ainda trabalhando (pedido em PROCESSANDO há menos de 6 min): não entra junto
  const ocupado = await adm(`pedidos_lente?select=id&robo_situacao=eq.PROCESSANDO&robo_em=gt.${new Date(Date.now() - 6 * 60000).toISOString()}&limit=1`).catch(() => [])
  if (ocupado && ocupado.length) return { status: 200, corpo: { ...res, ocupado: true } }
  await abrir()
  for (let n = 0; n < MAX_PEDIDOS; n++) {
    const p0 = n === 0 ? fila[0] : (Date.now() - inicio < LIMITE_NOVO_MS ? await proximo() : null)
    if (!p0) break
    // reserva o pedido (se outra chamada já pegou, pula)
    const r = await patch(p0.id, { robo_situacao: 'PROCESSANDO', robo_em: new Date().toISOString(), robo_tentativas: (p0.robo_tentativas || 0) + 1 }, '&robo_situacao=eq.AGUARDANDO')
    if (!r || !r.length) continue
    const p = r[0]
    try {
      // ordem de compra: OS sozinha, ou OS-óculos quando a mesma OS tem mais de um pedido (6183-1, 6183-2)
      const irmaos = await adm(`pedidos_lente?select=id&os_card_id=eq.${encodeURIComponent(p.os_card_id || '')}&status=neq.CANCELADO`).catch(() => [])
      p.oc = (irmaos || []).length > 1 ? `${p.os}-${p.oculos || 1}` : String(p.os)
      lentePedida = null
      const out = await fazer(p, R)
      const agora = new Date().toISOString()
      const corpo = { robo_situacao: out.situacao, robo_mensagem: JSON.stringify(out.relatorio).slice(0, 60000), robo_print: JSON.stringify(prints), robo_em: agora }
      if (out.situacao === 'ENVIADO' && out.pedido) {
        if (lentePedida && !out.jaExistia) Object.assign(corpo, lentePedida)   // a tela mostra a lente que foi pedida de fato
        Object.assign(corpo, { status: 'ENVIADO', braslab_pedido: String(out.pedido), enviado_em: agora,
          historico: [...(p.historico || []), { em: agora, por: 'ROBÔ', acao: (out.jaExistia ? 'JÁ EXISTIA NA BRASLAB · PEDIDO ' : 'ENVIADO À BRASLAB · PEDIDO ') + out.pedido }] })
      }
      await patch(p.id, corpo)
      res.feitos.push(out.situacao)
    } catch (e) {
      await foto('erro')
      await patch(p.id, { robo_situacao: 'ERRO', robo_mensagem: JSON.stringify({ erro: String(e.message).slice(0, 300), passos, rede, bloqueadas, envio: e.relatorio?.textoEnvio }).slice(0, 60000), robo_print: JSON.stringify(prints), robo_em: new Date().toISOString() }).catch(() => {})
      res.feitos.push('ERRO')
    }
  }
  return { status: 200, corpo: res }
}

export default async function handler(req, res) {
  const token = req.headers['x-robo-token'] || (req.query && req.query.t)
  try {
    const r = (req.query && req.query.estoque) ? await principalEstoque(token) : await principal(token)
    res.status(r.status).json(r.corpo)
  } catch (e) {
    console.error('Falha geral:', e.message)
    res.status(500).json({ erro: 'falha geral', detalhe: String(e.message || e).replace(/\s+/g, ' ').slice(-900) })
  } finally {
    await navegador?.close().catch(() => {}); navegador = null
  }
}
