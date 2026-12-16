// Teste de acesso: só abre a tela de login da Braslab a partir do servidor da Vercel em São Paulo
// e mostra o código da resposta. Não faz login, não envia nada.
module.exports = async (req, res) => {
  const inicio = Date.now()
  const r = { regiao: process.env.VERCEL_REGION || '?', quando: new Date().toISOString() }
  try {
    const resp = await fetch('https://web.braslaboptical.com.br/auth/login?acesso=braslab-prod&sistema=otica', { redirect: 'manual' })
    const texto = await resp.text()
    r.status = resp.status
    r.servidor = resp.headers.get('server')
    r.titulo = (texto.match(/<title>([^<]*)/i) || [])[1] || ''
    r.temCampoLogin = /Informe seu login/i.test(texto)
    r.inicio = texto.replace(/\s+/g, ' ').slice(0, 200)
  } catch (e) { r.erro = String(e.message || e) }
  r.ms = Date.now() - inicio
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Cache-Control', 'no-store')
  res.status(200).send(JSON.stringify(r, null, 2))
}
