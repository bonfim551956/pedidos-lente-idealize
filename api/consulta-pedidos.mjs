// Robô da Consulta de Pedidos (Central Idealize) — aprovado pelo Diego em 19/12/2026 ("PODE FAZER").
// Mesmo robô que rodava no GitHub (robos-idealize/consulta-pedidos), agora na Vercel em São Paulo, porque a Braslab
// bloqueia acesso de fora do Brasil. SÓ LEITURA: abre a consulta, digita o número e lê o status. Nunca cria, altera,
// cancela ou envia nada; qualquer POST suspeito é bloqueado no navegador.
// Acordado pela função consulta-pedido do Central (que manda a chave do robô no cabeçalho x-consulta-chave).
// Atende a fila por alguns minutos e desliga sozinho. O log só mostra contagens: nenhum dado de cliente, nenhuma senha.
import { chromium } from 'playwright-core'
import chromiumBin from '@sparticuz/chromium'
process.env.AWS_LAMBDA_JS_RUNTIME ||= 'nodejs22.x'

const { BRASLAB_LOGIN, BRASLAB_SENHA, HAYTEK_EMAIL, HAYTEK_SENHA } = process.env
const CENTRAL_URL = 'https://ifqaukdkurkirmahpuky.supabase.co'
const CENTRAL_CHAVE_PUBLICA = 'sb_publishable_K0XKMUMbZoWD1nP54G8tpA_b3fm5ZUr'
const BRASLAB = 'https://web.braslaboptical.com.br'
const HAYTEK = 'https://www.haytek.com.br'
const OCIOSO_MS = 45000        // desliga depois de 45 s sem consulta nova
const LIMITE_MS = 120000       // nunca passa disso numa rodada (a função tem 150 s)
const TEMPO_PAGINA = 30000

const espera = (ms) => new Promise((r) => setTimeout(r, ms))

// ---------- regras (as mesmas do robô do GitHub) ----------
function identificar(numero) {
  const n = String(numero || '').replace(/\s/g, '').toUpperCase()
  if (/^\d{6,12}$/.test(n)) return { numero: n, laboratorio: 'braslab', empresa: null }
  const h = n.match(/^(SP2277|SP3485)-\d{6}-\d{1,6}$/)
  if (h) return { numero: n, laboratorio: 'haytek', empresa: h[1] }
  return null
}
function statusBraslab(etapas) {
  const lista = (etapas || []).filter((e) => e && e.nome)
  if (!lista.length) return null
  let atual = lista.findIndex((e) => !e.concluida)
  if (atual === -1) atual = lista.length - 1
  return {
    status: lista[atual].nome,
    etapas: lista.map((e, i) => ({ nome: e.nome.slice(0, 60), concluida: !!e.concluida, atual: i === atual })),
  }
}
const limparTexto = (t) => String(t || '').replace(/\s+/g, ' ').trim()
const PROIBIDO = /cancel|exclu|delet|remov|upload|anexo|carrinho|cart|checkout|pagamento|payment|cupom|coupon|frete|leilao|novo-?pedido|criar|create|salvar|save|alterar|editar|update|senha|password|perfil|profile/i
const SEMPRE_OK = /\/auth\/login|\/login|\/signin|\/session|\/token/i
function requisicaoPermitida(metodo, url) {
  const m = String(metodo || 'GET').toUpperCase()
  if (m === 'GET' || m === 'HEAD' || m === 'OPTIONS') return true
  if (m === 'PUT' || m === 'PATCH' || m === 'DELETE') return false
  let caminho = ''
  try { const u = new URL(url); caminho = u.pathname + u.search } catch { return false }
  if (SEMPRE_OK.test(caminho)) return true
  return !PROIBIDO.test(caminho)
}
function etapasDaPagina(lis) {
  return lis.map((li) => ({
    nome: (li.querySelector('.LabelStep')?.innerText || '').replace(/\s+/g, ' ').trim(),
    concluida: !!li.querySelector('.BadgeStatus img[src*="StepOK"]'),
  }))
}
function linhaHaytek(num) {
  const tabela = [...document.querySelectorAll('table')].find((t) => /Pedido Haytek/i.test(t.innerText))
  if (!tabela) return null
  const cab = [...tabela.querySelectorAll('thead th')].map((th) => th.innerText.trim())
  const iStatus = cab.findIndex((c) => /^Status$/i.test(c))
  const iPedido = cab.findIndex((c) => /Pedido Haytek/i.test(c))
  if (iPedido < 0 || iStatus < 0) return null
  for (const tr of tabela.querySelectorAll('tbody tr')) {
    const tds = [...tr.querySelectorAll('td')].map((td) => td.innerText.trim())
    if (tds[iPedido] === num) return { status: tds[iStatus] }
  }
  return { vazio: true }
}

class ErroConsulta extends Error {
  constructor(publico, interno) { super(interno || publico); this.publico = publico }
}

// ---------- estado de uma rodada ----------
let CHAVE = ''
let navegador = null
let contextos = {}
let bloqueadas = []

async function rpc(fn, corpo) {
  const r = await fetch(`${CENTRAL_URL}/rest/v1/rpc/${fn}`, {
    method: 'POST',
    headers: { apikey: CENTRAL_CHAVE_PUBLICA, Authorization: `Bearer ${CENTRAL_CHAVE_PUBLICA}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ p_chave: CHAVE, ...corpo }),
  })
  if (!r.ok) throw new Error(`${fn}: HTTP ${r.status} ${(await r.text()).slice(0, 160)}`)
  return r.json().catch(() => null)
}

async function pagina(lab) {
  if (navegador && !navegador.isConnected()) { navegador = null; contextos = {} }
  if (contextos[lab]) return contextos[lab].page
  if (!navegador) {
    const exe = await chromiumBin.executablePath()
    if (!String(process.env.LD_LIBRARY_PATH || '').includes('/tmp/al2023/lib')) process.env.LD_LIBRARY_PATH = ['/tmp/al2023/lib', process.env.LD_LIBRARY_PATH].filter(Boolean).join(':')
    process.env.FONTCONFIG_PATH ||= '/tmp/fonts'
    navegador = await chromium.launch({ executablePath: exe, args: chromiumBin.args, headless: true, env: { ...process.env } })
  }
  const context = await navegador.newContext({ locale: 'pt-BR', timezoneId: 'America/Sao_Paulo', viewport: { width: 1366, height: 900 } })
  await context.route('**/*', (route) => {
    const req = route.request()
    if (requisicaoPermitida(req.method(), req.url())) return route.continue()
    try { bloqueadas.push(`${req.method()} ${new URL(req.url()).pathname}`) } catch { bloqueadas.push(req.method()) }
    return route.abort()
  })
  context.setDefaultTimeout(TEMPO_PAGINA)
  const page = await context.newPage()
  page.on('dialog', (d) => d.dismiss().catch(() => {}))   // nunca confirma nada
  contextos[lab] = { context, page, logado: false, empresa: null }
  return page
}
async function diagnostico(page) {
  return page.evaluate(() => ({ caminho: location.pathname, titulo: document.title.slice(0, 60) })).catch(() => ({}))
}

// ---------- Braslab (WebPedidos) ----------
async function braslabEntrar(page) {
  if (!BRASLAB_LOGIN || !BRASLAB_SENHA) throw new ErroConsulta('Login da Braslab não configurado.')
  const resp = await page.goto(`${BRASLAB}/auth/login?acesso=braslab-prod&sistema=otica`, { waitUntil: 'domcontentloaded' })
  if (resp && resp.status() >= 400) throw new ErroConsulta('A Braslab bloqueou o acesso do robô (código ' + resp.status() + ').')
  if (!new URL(page.url()).pathname.startsWith('/auth')) { contextos.braslab.logado = true; return }
  await page.waitForTimeout(3000)
  // mesmos campos que o robô de pedidos usa
  const usuario = page.locator('#usuario, input[name=usuario]').first()
  const achou = await usuario.waitFor({ timeout: 20000 }).then(() => true).catch(() => false)
  if (!achou) throw new ErroConsulta('O portal da Braslab mudou ou não respondeu.', 'login braslab: ' + JSON.stringify(await diagnostico(page)))
  await usuario.fill(BRASLAB_LOGIN)
  await page.locator('#senha, input[name=senha]').first().fill(BRASLAB_SENHA)
  await page.locator('form button[type=submit], form button:has-text("ENTRAR"), form input[type=submit]').first().click()
  const saiu = await page.waitForURL((u) => !u.pathname.startsWith('/auth'), { timeout: TEMPO_PAGINA }).then(() => true).catch(() => false)
  if (!saiu) {
    const texto = await page.locator('body').innerText().catch(() => '')
    if (/captcha|verifica[çc][ãa]o|c[óo]digo/i.test(texto)) throw new ErroConsulta('A Braslab pediu verificação extra no login. Avise a administração.')
    throw new ErroConsulta('A Braslab recusou o login do robô. Avise a administração.')
  }
  contextos.braslab.logado = true
}

async function braslabConsultar(numero, tentativa = 1) {
  const page = await pagina('braslab')
  if (!contextos.braslab.logado) await braslabEntrar(page)
  await page.goto(`${BRASLAB}/consultarapida?id=${encodeURIComponent(numero)}`, { waitUntil: 'domcontentloaded' })
  if (new URL(page.url()).pathname.startsWith('/auth')) {
    contextos.braslab.logado = false
    if (tentativa > 1) throw new ErroConsulta('A sessão da Braslab não se manteve.')
    return braslabConsultar(numero, tentativa + 1)
  }
  const pronto = await page.waitForFunction(() => {
    const t = document.body?.innerText || ''
    if (/Nenhum pedido encontrado|Pedido n[aã]o encontrado/i.test(t)) return 'nao'
    return /ID do Pedido\s+\d+/.test(t) ? 'sim' : false
  }, null, { timeout: 40000 }).then((h) => h.jsonValue()).catch(() => null)
  if (!pronto) throw new ErroConsulta('O portal da Braslab mudou ou não respondeu.', 'braslab consulta: ' + JSON.stringify(await diagnostico(page)))
  if (pronto === 'nao') return { situacao: 'nao_localizado' }
  // o portal também acha por "Ordem de Compra": só vale se o ID mostrado for exatamente o número pedido
  const texto = await page.locator('body').innerText()
  const id = (texto.match(/ID do Pedido\s+(\d+)/) || [])[1]
  if (id !== numero) return { situacao: 'nao_localizado' }
  await page.waitForTimeout(1500)   // termina de desenhar os selos das etapas
  const etapas = await page.$$eval('.Steps ol li', etapasDaPagina).catch(() => [])
  const r = statusBraslab(etapas)
  if (r) return { situacao: 'encontrado', status: r.status, etapas: r.etapas }
  // sem a linha de etapas: usa o campo "Status" da própria tela
  const st = (texto.match(/\bStatus(?: do pedido)?\s*:?\s*\n?\s*([^\n]{2,60})/i) || [])[1]
  if (st) return { situacao: 'encontrado', status: limparTexto(st), etapas: null }
  // diagnóstico só com os rótulos da tela (sem dados de cliente)
  // diagnóstico: abre o menu "três pontos" do pedido e o que ele oferecer de acompanhamento
  const visiveis = () => page.evaluate(() => [...document.querySelectorAll('a,button,li,[onclick]')].filter((e) => e.offsetParent)
    .map((e) => `${e.tagName}|${(e.innerText || e.title || '').replace(/\s+/g, ' ').trim().slice(0, 30)}|${(e.getAttribute('href') || '').slice(0, 60)}|${(e.getAttribute('onclick') || '').slice(0, 60)}`)).catch(() => [])
  const antes = new Set(await visiveis())
  await page.locator('[onclick*="tresPontos"]').first().click().catch(() => {})
  await page.waitForTimeout(3000)
  const menu = (await visiveis()).filter((x) => !antes.has(x)).slice(0, 30)
  const alvo = page.locator('a,button,li,[onclick]').filter({ hasText: /acompanh|status|rastre|etapa|detalh|andamento|hist/i }).first()
  let depois = null
  if (await alvo.isVisible().catch(() => false)) {
    await alvo.click().catch(() => {})
    await page.waitForTimeout(4000)
    depois = await page.evaluate(() => ({ url: location.href,
      steps: [...document.querySelectorAll('[class*=Step],[class*=step],[class*=Status],[class*=status],[class*=timeline],[class*=Timeline]')].filter((e) => e.offsetParent).map((e) => e.tagName + '.' + String(e.className).slice(0, 40) + '=' + (e.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 60)).slice(0, 40),
      modal: [...document.querySelectorAll('.modal.show, .modal.in, [class*=modal][style*="block"], [role=dialog]')].map((m) => (m.innerText || '').replace(/\s+/g, ' ').slice(0, 1500)) })).catch(() => ({}))
  }
  const rotulos = { menu, depois }
  throw new ErroConsulta('O portal da Braslab mudou ou não respondeu.', 'braslab sem etapas: ' + JSON.stringify(rotulos).slice(0, 4000))
}

// ---------- Haytek ----------
async function haytekEntrar(page) {
  if (!HAYTEK_EMAIL || !HAYTEK_SENHA) throw new ErroConsulta('Login da Haytek não configurado.')
  await page.goto(`${HAYTEK}/admin/dashboard`, { waitUntil: 'domcontentloaded' })
  await page.waitForTimeout(2500)
  const jaDentro = await page.getByText('Trocar empresa').first().isVisible().catch(() => false)
  if (jaDentro) { contextos.haytek.logado = true; return }
  await page.goto(`${HAYTEK}/`, { waitUntil: 'domcontentloaded' })
  const email = page.locator('input[type="email"], input[name*="mail" i], input[placeholder*="mail" i]').first()
  const achou = await email.waitFor().then(() => true).catch(() => false)
  if (!achou) throw new ErroConsulta('O portal da Haytek mudou ou não respondeu.', 'login haytek: ' + JSON.stringify(await diagnostico(page)))
  await email.fill(HAYTEK_EMAIL)
  await page.locator('input[type="password"]').first().fill(HAYTEK_SENHA)
  await page.getByRole('button', { name: /^Entrar$/ }).first().click()
  const entrou = await page.waitForURL((u) => u.pathname.startsWith('/admin'), { timeout: TEMPO_PAGINA }).then(() => true).catch(() => false)
  if (!entrou) throw new ErroConsulta('A Haytek recusou o login do robô. Avise a administração.')
  contextos.haytek.logado = true
}

// Mesmo acesso, duas empresas (SP2277 Sorocaba, SP3485 São Vicente): seleciona a do número antes de buscar
async function haytekEmpresa(page, empresa) {
  if (contextos.haytek.empresa === empresa) return
  await page.goto(`${HAYTEK}/admin/dashboard#modal-change-company`, { waitUntil: 'domcontentloaded' })
  let linha = page.locator('tr', { hasText: empresa }).filter({ has: page.getByRole('button', { name: 'Selecionar' }) }).first()
  let achou = await linha.waitFor({ timeout: 8000 }).then(() => true).catch(() => false)
  if (!achou) {   // o modal não abriu pelo endereço: abre pelo botão "Trocar empresa"
    await page.getByText('Trocar empresa').first().click().catch(() => {})
    linha = page.locator('tr', { hasText: empresa }).filter({ has: page.getByRole('button', { name: 'Selecionar' }) }).first()
    achou = await linha.waitFor({ timeout: TEMPO_PAGINA }).then(() => true).catch(() => false)
  }
  if (!achou) throw new ErroConsulta('A empresa deste pedido não está no acesso da Haytek.', 'haytek sem empresa ' + empresa)
  await linha.getByRole('button', { name: 'Selecionar' }).click()
  await page.waitForTimeout(2500)
  contextos.haytek.empresa = empresa
}

async function haytekConsultar(numero, empresa, tentativa = 1) {
  const page = await pagina('haytek')
  if (!contextos.haytek.logado) await haytekEntrar(page)
  await haytekEmpresa(page, empresa)
  await page.goto(`${HAYTEK}/admin/meuspedidos`, { waitUntil: 'domcontentloaded' })
  const campo = page.locator('input[name=orderId]').first()
  const achou = await campo.waitFor().then(() => true).catch(() => false)
  if (!achou) {
    if (!new URL(page.url()).pathname.startsWith('/admin') && tentativa === 1) {
      Object.assign(contextos.haytek, { logado: false, empresa: null })
      return haytekConsultar(numero, empresa, 2)
    }
    const d = await page.evaluate(() => ({ caminho: location.pathname, titulo: document.title.slice(0, 60),
      links: [...document.querySelectorAll('a[href]')].map((a) => (a.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 30) + '>' + a.getAttribute('href')).filter((x) => /pedido|rastre|order/i.test(x)).slice(0, 20),
      campos: [...document.querySelectorAll('input,button')].map((e) => `${e.tagName}:${e.type || ''}:${e.name || e.id || ''}:${e.placeholder || e.getAttribute('aria-label') || (e.innerText || '').slice(0, 20)}`).slice(0, 25),
      texto: (document.body?.innerText || '').replace(/\s+/g, ' ').slice(0, 300) })).catch(() => ({}))
    throw new ErroConsulta('O portal da Haytek mudou ou não respondeu.', 'haytek busca: ' + JSON.stringify(d).slice(0, 3000))
  }
  const empresaAtiva = await page.getByText(empresa, { exact: true }).first().isVisible().catch(() => false)
  if (!empresaAtiva) {
    contextos.haytek.empresa = null
    if (tentativa === 1) return haytekConsultar(numero, empresa, 2)
    throw new ErroConsulta('Não foi possível selecionar a empresa na Haytek.')
  }
  await campo.fill(numero)
  await campo.press('Enter')
  await page.waitForTimeout(3000)
  let achado = null
  for (let i = 0; i < 12 && !achado; i++) {
    await page.waitForTimeout(750)
    achado = await page.evaluate(linhaHaytek, numero)
    if (achado?.vazio) achado = i >= 6 ? achado : null
  }
  if (!achado) {
    const lista = await page.evaluate(() => ({ th: [...document.querySelectorAll('th')].map((x) => x.innerText.trim()).slice(0, 20),
      texto: (document.body?.innerText || '').replace(/\s+/g, ' ').slice(500, 2500) })).catch(() => ({}))
    await page.goto(`${HAYTEK}/track/order/${encodeURIComponent(numero)}`, { waitUntil: 'domcontentloaded' }).catch(() => {})
    await page.waitForTimeout(5000)
    const trk = await page.evaluate(() => (document.body?.innerText || '').split('\n').map((l) => l.trim()).filter(Boolean).map((l) => l.slice(0, 80)).slice(0, 80)).catch(() => [])
    throw new ErroConsulta('O portal da Haytek mudou ou não respondeu.', 'haytek sem tabela: ' + JSON.stringify({ lista, trk }).slice(0, 4000))
  }
  if (achado.vazio) return { situacao: 'nao_localizado' }
  const status = limparTexto(achado.status)
  if (!status) throw new ErroConsulta('O portal da Haytek mudou ou não respondeu.', 'haytek sem status')
  return { situacao: 'encontrado', status, etapas: null }
}

// ---------- fila ----------
async function processar(item, falhas) {
  const alvo = identificar(item.numero)
  if (!alvo || alvo.laboratorio !== item.laboratorio) {
    await rpc('consulta_pedido_robo_resultado', { p_numero: item.numero, p_situacao: 'erro', p_status: null, p_etapas: null, p_erro: 'Número de pedido inválido.' })
    return 'erro'
  }
  try {
    const r = alvo.laboratorio === 'braslab' ? await braslabConsultar(alvo.numero) : await haytekConsultar(alvo.numero, alvo.empresa)
    await rpc('consulta_pedido_robo_resultado', { p_numero: alvo.numero, p_situacao: r.situacao, p_status: r.status ?? null, p_etapas: r.etapas ?? null, p_erro: null })
    return r.situacao
  } catch (e) {
    falhas.push(`[${alvo.laboratorio}] ${String(e.message || e).slice(0, 4500)}`)
    // a sessão pode ter ficado num estado ruim: começa do zero na próxima (fecha o navegador inteiro; fechar só
    // a aba derruba o Chromium da Vercel)
    await navegador?.close().catch(() => {}); navegador = null; contextos = {}
    await rpc('consulta_pedido_robo_resultado', {
      p_numero: alvo.numero, p_situacao: 'erro', p_status: null, p_etapas: null, p_erro: e.publico || 'Não foi possível consultar o laboratório.',
    }).catch(() => {})
    return 'erro'
  }
}

export default async function handler(req, res) {
  CHAVE = String(req.headers['x-consulta-chave'] || '')
  if (!/^[0-9a-f]{64}$/.test(CHAVE)) return res.status(401).json({ erro: 'sem chave' })
  navegador = null; contextos = {}; bloqueadas = []
  const conta = { encontrado: 0, nao_localizado: 0, erro: 0 }
  const falhas = []
  const inicio = Date.now()
  let ultimo = Date.now()
  try {
    while (true) {
      const fila = (await rpc('consulta_pedido_robo_fila', {})) || []   // chave errada → erro aqui, nada é feito
      if (fila.length) {
        for (const item of fila) conta[await processar(item, falhas)]++
        ultimo = Date.now()
        continue
      }
      const tempo = Date.now() - inicio
      if (Date.now() - ultimo > OCIOSO_MS || tempo > LIMITE_MS) {
        if (await rpc('consulta_pedido_robo_sair', {})) break
        if (tempo > LIMITE_MS + 15000) break
        continue
      }
      await espera(2000)
    }
    res.status(200).json({ ...conta, falhas, bloqueadas: [...new Set(bloqueadas)].slice(0, 10) })
  } catch (e) {
    console.error('consulta-pedidos: falha geral', String(e.message || e).slice(0, 200))
    res.status(500).json({ erro: 'falha geral', detalhe: String(e.message || e).slice(0, 300), ...conta, falhas })
  } finally {
    await navegador?.close().catch(() => {}); navegador = null
  }
}
