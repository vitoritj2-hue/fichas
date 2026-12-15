// API PÚBLICA da ficha do atendimento PAGO (não exige login).
// Por ser pública, ela faz só o mínimo que o formulário precisa e nada além disso:
//   1) listar os terapeutas (somente campos públicos, nunca usuário/senha/contato);
//   2) contar quantos pacientes ativos cada terapeuta tem (só números);
//   3) gravar uma ficha nova (somente os campos do formulário, nas tabelas do pago).
// Não existe leitura de fichas, nem atualização, nem exclusão por aqui.
import { neon } from '@neondatabase/serverless';

const sql = neon(process.env.DATABASE_URL);
const T = (t) => `public."${t}"`; // tabelas do atendimento pago

// Campos que cada ficha pode conter: exatamente os enviados por submitTriagem() no index.html.
// Se o formulário ganhar um campo novo, ele precisa ser incluído aqui (senão a API responde 400).
const CAMPOS = {
  fichas_triagem: [
    'tipo', 'nome', 'nasc', 'cpf', 'tel', 'email', 'sexo', 'ecivil', 'cidade', 'queixa', 'terapia', 'med',
    'sintomas', 'religiao', 'renda', 'auxilio', 'motivacao', 'expectativa', 'assinatura_consentimento',
    'escola', 'reside', 'resp', 'parent', 'hist',
    'status', 'sessoes', 'devolutiva', 'obs', 'devolutivas', 'therapistId', 'preferenciaT', 'horarioPreferido',
  ],
  fichas_casal: [
    'p1_nome', 'p1_idade', 'p1_profissao', 'p1_telefone', 'p1_religiao', 'p1_ecivil',
    'p2_nome', 'p2_idade', 'p2_profissao', 'p2_telefone', 'p2_religiao', 'p2_ecivil',
    'tempo_juntos', 'filhos', 'motivacao', 'conflitos', 'conflito_outro', 'ansiedade', 'depressao',
    'crises_emocionais', 'terapia_anterior', 'conexao_emocional', 'expectativas', 'dedicacao_p1', 'dedicacao_p2',
    'assinatura_consentimento', 'status', 'sessoes', 'therapistId', 'horarioPreferido',
  ],
};
// Campos que só a equipe define: o paciente não escolhe, o servidor impõe o valor inicial.
const FORCADOS = {
  fichas_triagem: { status: 'espera', sessoes: 0, devolutiva: '', obs: '', devolutivas: {} },
  fichas_casal: { status: 'espera', sessoes: 0 },
};
const OBRIGATORIOS = { fichas_triagem: ['nome'], fichas_casal: ['p1_nome', 'p2_nome'] };

// Colunas de "terapeutas" que a vitrine da ficha realmente usa. Tudo o mais
// (usuário, senha, e-mail, WhatsApp, CRP...) nunca sai desta API.
const TERAPEUTA_PUBLICO = [
  'id', 'nome', 'bio', 'bloqueado', 'categorias', 'subcategorias', 'disponibilidade', 'disp_obs',
  'nivel', 'genero', 'formacao', 'foto', 'esp', 'especialidades', 'nomeExibicao',
  'corCard', 'corCard2', 'iconeAbordagem',
];

const MAX_TEXTO = 10000;       // caracteres por campo
const MAX_ENVIOS_POR_MIN = 20; // por IP (freio simples; vale por instância do servidor)
const envios = new Map();

const SAFE_IDENTIFIER = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

function limitarTaxa(ip) {
  const agora = Date.now();
  const lista = (envios.get(ip) || []).filter(t => agora - t < 60000);
  lista.push(agora);
  envios.set(ip, lista);
  if (envios.size > 5000) for (const [k, v] of envios) if (!v.some(t => agora - t < 60000)) envios.delete(k);
  return lista.length <= MAX_ENVIOS_POR_MIN;
}

function validarFicha(table, data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return 'Dados inválidos.';
  const permitidos = new Set(CAMPOS[table]);
  const desconhecidos = Object.keys(data).filter(k => !permitidos.has(k));
  if (desconhecidos.length) return 'Campo não permitido: ' + desconhecidos.slice(0, 3).join(', ');
  const limpo = {};
  for (const [k, v] of Object.entries(data)) {
    if (!SAFE_IDENTIFIER.test(k)) return 'Nome de campo inválido.';
    if (k in FORCADOS[table]) continue; // será imposto pelo servidor
    if (v === null || typeof v === 'number' || typeof v === 'boolean') { limpo[k] = v; continue; }
    if (typeof v !== 'string') return 'Valor inválido em ' + k + '.';
    if (v.length > MAX_TEXTO) return 'Texto longo demais em ' + k + '.';
    limpo[k] = v;
  }
  for (const k of OBRIGATORIOS[table]) {
    if (typeof limpo[k] !== 'string' || !limpo[k].trim()) return 'Campo obrigatório: ' + k + '.';
  }
  if (limpo.therapistId !== undefined && limpo.therapistId !== null && limpo.therapistId !== '') {
    if (typeof limpo.therapistId !== 'string' || limpo.therapistId.length > 100) return 'Terapeuta inválido.';
  }
  return { ok: { ...limpo, ...FORCADOS[table] } };
}

export default async function handler(req, res) {
  // Sem CORS de propósito: só o próprio site da ficha (mesma origem) usa esta API.
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ data: null, error: 'Método não permitido.' });

  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = null; } }
  if (!body || typeof body !== 'object') return res.status(400).json({ data: null, error: 'Requisição inválida.' });
  const { action, table, data } = body;

  try {
    if (action === 'select') {
      if (table !== 'terapeutas') return res.status(400).json({ data: null, error: 'Ação não permitida.' });
      const rows = await sql(`SELECT * FROM ${T('terapeutas')} ORDER BY "nome" ASC LIMIT 500`);
      const publico = rows.filter(r => !r.bloqueado).map(r => {
        const o = {};
        for (const c of TERAPEUTA_PUBLICO) if (c in r) o[c] = r[c];
        return o;
      });
      return res.json({ data: publico, error: null });
    }

    if (action === 'therapistLoad') {
      // Apenas a CONTAGEM de pacientes ativos por terapeuta. Nunca expõe dados de pacientes.
      const rows = await sql(`
        SELECT "therapistId", SUM(cnt)::int AS cnt FROM (
          SELECT "therapistId", COUNT(*) AS cnt FROM ${T('fichas_triagem')}
            WHERE "therapistId" IS NOT NULL AND status NOT IN ('finalizado','inativo')
            GROUP BY "therapistId"
          UNION ALL
          SELECT "therapistId", COUNT(*) AS cnt FROM ${T('fichas_casal')}
            WHERE "therapistId" IS NOT NULL AND status NOT IN ('finalizado','inativo')
            GROUP BY "therapistId"
        ) combined
        GROUP BY "therapistId"
      `);
      return res.json({ data: rows, error: null });
    }

    if (action === 'insert') {
      if (!CAMPOS[table]) return res.status(400).json({ data: null, error: 'Ação não permitida.' });
      const ip = String((req.headers && (req.headers['x-forwarded-for'] || req.headers['x-real-ip'])) || 'desconhecido').split(',')[0].trim();
      if (!limitarTaxa(ip)) return res.status(429).json({ data: null, error: 'Muitas tentativas. Aguarde um minuto.' });

      const v = validarFicha(table, data);
      if (typeof v === 'string') return res.status(400).json({ data: null, error: v });
      const ficha = v.ok;

      // O terapeuta escolhido precisa existir (evita ficha "órfã" apontando para um id inventado).
      if (ficha.therapistId) {
        const t = await sql(`SELECT 1 FROM ${T('terapeutas')} WHERE id = $1 LIMIT 1`, [ficha.therapistId]);
        if (!t.length) return res.status(400).json({ data: null, error: 'Terapeuta não encontrado.' });
      }

      const keys = Object.keys(ficha);
      const cols = keys.map(k => `"${k}"`).join(', ');
      const placeholders = keys.map((_, i) => `$${i + 1}`).join(', ');
      const queryStr = `INSERT INTO ${T(table)} (${cols}) VALUES (${placeholders}) RETURNING *`;
      const vals = keys.map(k => ficha[k]);
      try {
        const rows = await sql(queryStr, vals);
        return res.json({ data: rows[0], error: null });
      } catch (e) {
        // Auto-migração: se um campo do formulário ainda não existe como coluna, cria e tenta de novo.
        // Só chega aqui com campos da lista CAMPOS (validada acima), nunca com nomes arbitrários.
        if (e.message && e.message.includes('does not exist')) {
          for (const k of keys) await sql(`ALTER TABLE ${T(table)} ADD COLUMN IF NOT EXISTS "${k}" TEXT`);
          const rows = await sql(queryStr, vals);
          return res.json({ data: rows[0], error: null });
        }
        throw e;
      }
    }

    return res.status(400).json({ data: null, error: 'Ação inválida.' });
  } catch (e) {
    console.error('ficha-gratuito/api/db:', e && e.message);
    return res.status(500).json({ data: null, error: 'Erro ao processar. Tente novamente.' });
  }
}
