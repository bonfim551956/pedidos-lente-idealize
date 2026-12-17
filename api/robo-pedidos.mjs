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

const { BRASLAB_LOGIN, BRASLAB_SENHA } = process.env
const ADM_URL = 'https://xxmrdadnchxdsfinvzsp.supabase.co'
const ADM_CHAVE = process.env.ADM_CHAVE || 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Inh4bXJkYWRuY2h4ZHNmaW52enNwIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODM0MzI2NDgsImV4cCI6MjA5OTAwODY0OH0.vq3SGXJjmqJ68rcl-nplayx4L_xhy7VMtOAkbvlsep8'
const BRASLAB = 'https://web.braslaboptical.com.br'
const TEMPO = 30000
const MAX_PEDIDOS = 1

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
      // no modo TESTE nada que pareça gravar pedido sai do navegador
      if (!modoEnvio && PERIGO.test(caminho) && !/auth|login/i.test(caminho)) { bloqueadas.push(`${m} ${caminho}`); return route.abort() }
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
  return (R.prontas || []).find((r) => r.tipo === tipo && String(r.tratamento || '').toUpperCase() === trat && (!r.indice || String(r.indice) === idx)) || null
}
// grau de cada olho para a pronta: cilíndrico sempre negativo (transposição); visão simples só com adição = óculos de perto
function grausPronta(p, multifocal) {
  const rx = p.receita || []
  const soPerto = !multifocal && rx.every((x) => x.esf == null && !Number(x.cil)) && rx.some((x) => Number(x.ad))
  return ['OD', 'OE'].map((o) => {
    const x = rx.find((y) => y.olho === o) || {}
    let esf = Number(x.esf || 0), cil = Number(x.cil || 0)
    if (soPerto) esf = Number(x.ad || 0)
    if (cil > 0) { esf = esf + cil; cil = -cil }
    return { olho: o, esf, cil, ad: multifocal ? Number(x.ad || 0) : null, perto: soPerto }
  })
}
async function fazerPronta(p, R, regra) {
  // prontas ainda em teste: bloqueia tudo que pareça gravar (carrinho/pedido) mesmo com o envio do multifocal ligado
  const envioAntes = modoEnvio; modoEnvio = false
  try { return await fazerProntaTeste(p, R, regra) } finally { modoEnvio = envioAntes }
}
async function fazerProntaTeste(p, R, regra) {
  const multifocal = regra.tipo !== 'VISÃO SIMPLES'
  const graus = grausPronta(p, multifocal)
  anota(`LENTES PRONTAS · regra ${regra.tipo} ${regra.indice || ''} ${regra.tratamento} → ${regra.produto} · modo ${String(R.prontas_modo || 'TESTE')}`)
  anota('graus: ' + graus.map((g) => `${g.olho} esf ${grau(g.esf)} cil ${grau(g.cil)}${g.ad ? ' ad ' + grau(g.ad) : ''}${g.perto ? ' (PERTO: esf = adição)' : ''}`).join(' · '))
  await entrar()
  const existente = await consultarPorOC(p.os)
  if (existente) anota('ATENÇÃO: já existe pedido na Braslab com esta OS')
  await page.goto(`${BRASLAB}/`, { waitUntil: 'domcontentloaded' })
  await page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {})
  const menu = page.locator('a', { hasText: /^\s*Lentes\s*prontas/i }).first()
  if (await menu.count()) { await menu.evaluate((el) => el.click()).catch(() => {}); await page.waitForTimeout(4000) }
  else anota('menu Lentes prontas não encontrado')
  await page.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {})
  const txt = async (n) => (await page.locator('body').innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, n)
  anota('tela de prontas: ' + new URL(page.url()).pathname + ' · ' + (await txt(700)))
  await foto('P1 Lentes prontas')
  const inv1 = await inventario()
  // busca o produto pelo nome
  const busca = page.locator('input[type=search], input[placeholder*="esquis" i], input[placeholder*="usca" i], input[placeholder*="roduto" i]').first()
  const termo = multifocal ? 'MULTI' : regra.produto
  if (await busca.count()) { await busca.fill(termo).catch(() => {}); await busca.press('Enter').catch(() => {}); await page.waitForTimeout(4000); anota('buscou: ' + termo) }
  else anota('campo de busca não encontrado na tela de prontas')
  await foto('P2 Busca')
  const cards = await page.evaluate(() => [...document.querySelectorAll('a,button,div,span,h5,h6,p')].filter((e) => e.offsetParent && e.childElementCount === 0 && /C\.?O\.?|MULTI|LINCE|R\$/i.test(e.textContent || '')).map((e) => e.textContent.replace(/\s+/g, ' ').trim()).filter((t) => t.length > 3 && t.length < 90).slice(0, 60)).catch(() => [])
  anota('itens na tela: ' + [...new Set(cards)].join(' | '))
  // abre o produto que bate com a regra
  const alvo = norm(regra.produto)
  const abriu = await page.evaluate((alvo) => {
    const n = (s) => String(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/\s+/g, ' ').trim()
    const els = [...document.querySelectorAll('a,button,div,h5,h6,span,p')].filter((e) => e.offsetParent && n(e.textContent) === alvo)
    const el = els[0]; if (!el) return 'não achei "' + alvo + '"'
    const clic = el.closest('a,button,[onclick],.card') || el; clic.click(); return 'cliquei em ' + clic.tagName
  }, alvo).catch((x) => 'erro ' + x.message)
  anota('abrir produto: ' + abriu)
  await page.waitForTimeout(4000)
  await page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {})
  anota('tela do produto: ' + new URL(page.url()).pathname + ' · ' + (await txt(900)))
  await foto('P3 Produto')
  const inv3 = await inventario()
  // tenta preencher o grau do OD e pesquisar a disponibilidade (só consulta; não põe no carrinho)
  const g = graus[0]
  const campo = async (re) => page.evaluate((src) => { const re = new RegExp(src, 'i'); const l = [...document.querySelectorAll('label')].find((x) => re.test(x.textContent)); const i = l && (document.getElementById(l.htmlFor) || l.parentElement.querySelector('input,select')); return i ? (i.id ? '#' + i.id : null) : null }, re).catch(() => null)
  const cEsf = await campo('esf'), cCil = await campo('cil'), cAd = await campo('adi')
  anota(`campos de grau: esf=${cEsf} cil=${cCil} ad=${cAd}`)
  if (cEsf) await preencher(cEsf, grau(g.esf), 'esférico pronta')
  if (cCil) await preencher(cCil, grau(g.cil), 'cilíndrico pronta')
  if (cAd && g.ad) await preencher(cAd, grau(g.ad), 'adição pronta')
  const pesq = page.getByText(/PESQUISAR PRODUTOS/i).first()
  if (await pesq.count()) { await pesq.click().catch(() => {}); await page.waitForTimeout(5000); anota('clicou PESQUISAR PRODUTOS') }
  anota('resultado: ' + (await txt(1500)))
  await foto('P4 Disponibilidade')
  return { situacao: 'SIMULADO', relatorio: { passos: [...passos], rede: [...rede], bloqueadas: [...bloqueadas], campos: { prontas: inv1, produto: inv3 } } }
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
  const corpo = (await page.locator('body').innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, 600)
  return textos.join(' || ') + ' || ' + corpo
}

async function fazer(p, R) {
  passos.length = 0; prints.length = 0; rede.length = 0; bloqueadas.length = 0
  const pronta = escolherPronta(p, R)
  if (pronta) return fazerPronta(p, R, pronta)
  const rx = (o) => (p.receita || []).find((x) => x.olho === o) || {}
  const tipoCod = TIPO_COD[norm(p.braslab_tipo) === 'VS SURFACADO' ? 'VS SURFAÇADO' : (p.braslab_tipo || '').toUpperCase()]
  if (!p.braslab_produto || !tipoCod) throw new Error('Pedido sem tipo/produto da Braslab.')
  // visão simples vai por "Lentes prontas" (ainda não automatizado): o robô não faz, para não pedir pelo caminho errado
  if (tipoCod === 'L') throw new Error('VISÃO SIMPLES sem regra de lente pronta para esta lente: o diretor decide (faça manualmente e marque como enviado).')
  const servico = servicoSugerido(p, R)
  anota(`modo ${modoEnvio ? 'ENVIAR' : 'TESTE'} · tipo ${p.braslab_tipo} (${tipoCod}) · produto ${p.braslab_produto} · serviço ${servico || 'nenhum'}`)

  // antes de tudo: se já existe pedido na Braslab com esta ordem de compra, não faz outro
  await entrar()
  const existente = await consultarPorOC(p.os)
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
  await preencher('#oc', p.os, 'ordem de compra')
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
  if (p.arm_situacao) await escolher('situacaoAro', p.arm_situacao === 'USADO' ? 'USADO' : 'NOVO', 'situação do aro')
  await foto('4 Armação')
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
  const daConsulta = await consultarPorOC(p.os)
  const numero = daConsulta || doTexto
  const relatorio = { passos: [...passos], rede: [...rede], textoEnvio: texto.slice(0, 1500) }
  if (!numero) throw Object.assign(new Error('Cliquei em ENVIAR PEDIDO mas não achei o número. CONFIRA NO PORTAL antes de colocar na fila de novo.'), { relatorio })
  return { situacao: 'ENVIADO', pedido: numero, relatorio }
}

// ---------- principal ----------
async function principal(token) {
  const ok = await adm('rpc/robo_lente_token_ok', { method: 'POST', body: JSON.stringify({ p: token || '' }) })
  if (ok !== true) return { status: 401, corpo: { erro: 'acesso negado' } }
  const regras = await adm('robo_regras?select=chave,valor')
  const R = {}; (regras || []).forEach((x) => { R[x.chave] = x.valor })
  modoEnvio = String(R.robo_modo || 'TESTE').toUpperCase() === 'ENVIAR'
  const fila = await adm(`pedidos_lente?select=*&status=eq.APROVADO&robo_situacao=eq.AGUARDANDO&order=aprovado_em.asc&limit=${MAX_PEDIDOS}`)
  const res = { fila: fila.length, modo: modoEnvio ? 'ENVIAR' : 'TESTE', feitos: [] }
  if (!fila.length) return { status: 200, corpo: res }
  await abrir()
  for (const p0 of fila) {
    // reserva o pedido (se outra chamada já pegou, pula)
    const r = await patch(p0.id, { robo_situacao: 'PROCESSANDO', robo_em: new Date().toISOString(), robo_tentativas: (p0.robo_tentativas || 0) + 1 }, '&robo_situacao=eq.AGUARDANDO')
    if (!r || !r.length) continue
    const p = r[0]
    try {
      const out = await fazer(p, R)
      const agora = new Date().toISOString()
      const corpo = { robo_situacao: out.situacao, robo_mensagem: JSON.stringify(out.relatorio).slice(0, 60000), robo_print: JSON.stringify(prints), robo_em: agora }
      if (out.situacao === 'ENVIADO' && out.pedido) {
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
    const r = await principal(token)
    res.status(r.status).json(r.corpo)
  } catch (e) {
    console.error('Falha geral:', e.message)
    res.status(500).json({ erro: 'falha geral', detalhe: String(e.message || e).replace(/\s+/g, ' ').slice(-900) })
  } finally {
    await navegador?.close().catch(() => {}); navegador = null
  }
}
