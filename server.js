require('dotenv').config();
// Ambiente corporativo com inspeção SSL — necessário para que o fetch chegue à D-ID API
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
const express    = require('express');
const cors       = require('cors');
const fetch      = require('node-fetch');
const path       = require('path');
const fs         = require('fs');

const app  = express();
const PORT = process.env.PORT || 3000;
const DID_API_BASE = 'https://api.d-id.com';

// System prompt base — conciso por design (usado na criação e no patch de arranque)
const AGENT_SYSTEM_PROMPT =
  'Você é Luena, assistente virtual do Banco bai. ' +
  'Responda SEMPRE em português europeu (pt-PT). ' +
  'REGRAS ABSOLUTAS: máximo de 2 frases curtas por resposta; ' +
  'seja directa e objectiva; nunca use listas, tópicos ou enumerações; ' +
  'se precisar de mais detalhes pergunte numa frase. ' +
  'IMPORTANTE: escreva sempre "bai" em minúsculas — nunca "BAI" em maiúsculas.';

// Normaliza texto para TTS: "BAI" maiúsculo faz o sintetizador soletrar B-A-I
function normalizeTTS(text) {
  if (!text) return text;
  return text.replace(/\bBAI\b/g, 'bai');
}

// Captura erros não tratados para que crashes mostrem a causa real
process.on('uncaughtException',  err => console.error('[CRASH uncaughtException]', err));
process.on('unhandledRejection', err => console.error('[CRASH unhandledRejection]', err));

// ─── Middleware ───────────────────────────────────────────────────────────────
app.use(cors({ origin: '*' }));
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true }));

// Serve o frontend estático
app.use(express.static(path.join(__dirname, 'public')));

// ─── Helpers ──────────────────────────────────────────────────────────────────
function getApiKey(req) {
  // Prioridade: header da requisição → variável de ambiente
  return req.headers['x-did-api-key'] || process.env.DID_API_KEY || '';
}

function buildDIDHeaders(apiKey, { strictAuth = false, includeElevenLabs = false } = {}) {
  // /agents, /credits, /clips/presenters, /clips, /consents → key direto
  // /clips/avatars (GET e POST) → Base64(key) obrigatório (strict HTTP Basic Auth)
  const token = strictAuth ? Buffer.from(apiKey).toString('base64') : apiKey;
  const headers = {
    'Authorization': `Basic ${token}`,
    'Content-Type': 'application/json',
    'Accept': 'application/json',
  };
  // Header obrigatório para D-ID usar vozes externas da ElevenLabs (BYOK)
  if (includeElevenLabs && process.env.ELEVENLABS_API_KEY) {
    headers['x-api-key-external'] = JSON.stringify({ elevenlabs: process.env.ELEVENLABS_API_KEY });
  }
  return headers;
}

function log(method, path, status, ms) {
  const color = status >= 400 ? '\x1b[31m' : '\x1b[32m';
  const reset = '\x1b[0m';
  console.log(`${color}[${method}]${reset} ${path} → ${status} (${ms}ms)`);
}

// ─── Proxy Universal ──────────────────────────────────────────────────────────
// Qualquer rota /api/* é encaminhada para api.d-id.com
// Express 5 exige named wildcard: /api/*path
app.all('/api/*path', async (req, res) => {
  const start   = Date.now();
  const apiKey  = getApiKey(req);

  if (!apiKey) {
    return res.status(401).json({
      error: 'API key não informada',
      hint: 'Defina DID_API_KEY no .env ou envie o header x-did-api-key'
    });
  }

  // Remove o prefixo /api do path
  const didPath   = req.path.replace(/^\/api/, '');
  const qs        = req._parsedUrl?.search || '';
  const url       = `${DID_API_BASE}${didPath}${qs}`;

  const options = {
    method:  req.method,
    headers: buildDIDHeaders(apiKey),
  };

  if (['POST', 'PUT', 'PATCH'].includes(req.method) && req.body) {
    options.body = JSON.stringify(req.body);
  }

  try {
    const upstream = await fetch(url, options);
    const data     = await upstream.json().catch(() => ({}));

    res.status(upstream.status).json(data);
    log(req.method, didPath, upstream.status, Date.now() - start);
  } catch (err) {
    console.error('[PROXY ERROR]', err.message);
    res.status(502).json({ error: 'Falha ao conectar com api.d-id.com', detail: err.message });
  }
});

// ─── Rotas de atalho ─────────────────────────────────────────────────────────

// POST /test-url  →  testa se uma URL de vídeo é acessível publicamente
app.post('/test-url', async (req, res) => {
  const { url } = req.body;
  if (!url) return res.status(400).json({ error: 'url é obrigatório' });

  const controller = new AbortController();
  const timer      = setTimeout(() => controller.abort(), 12000);

  try {
    const start    = Date.now();
    const response = await fetch(url, {
      method:  'GET',
      redirect: 'follow',
      signal:  controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; DID-Proxy/1.0)',
        'Range':      'bytes=0-2047',
      },
    });
    clearTimeout(timer);

    const ms          = Date.now() - start;
    const contentType = response.headers.get('content-type') || '';
    const isVideo     = contentType.startsWith('video/') || /\.(mp4|mov|webm|avi)(\?|$)/i.test(url);
    const isHtml      = contentType.includes('text/html');
    const accessible  = response.status === 200 || response.status === 206;

    let warning = null;
    if      (isHtml)       warning = '⚠ A URL devolve HTML — página de confirmação (ex: Google Drive). D-ID não consegue descarregar.';
    else if (!accessible)  warning = `⚠ Servidor devolveu HTTP ${response.status} — URL bloqueada ou expirada.`;
    else if (!isVideo)     warning = `⚠ Content-Type "${contentType}" não é video/* — confirma que é um MP4 direto.`;

    const contentLength = response.headers.get('content-length');
    const sizeMB        = contentLength ? (parseInt(contentLength) / 1024 / 1024).toFixed(1) : null;

    // Estima duração mínima: vídeo 1080p H.264 ≈ 10–15 Mbps → 5 min ≈ 375–562 MB
    // Avisa se o ficheiro parece demasiado pequeno para 5 minutos
    let sizeWarning = null;
    if (sizeMB) {
      const mb = parseFloat(sizeMB);
      if (mb < 50) {
        sizeWarning = `⚠ Ficheiro apenas ${sizeMB} MB — demasiado pequeno para avatar Premium+. Vídeo 1080p H.264 com 5 min ≈ 300–600 MB.`;
      } else if (mb < 200) {
        sizeWarning = `⚠ Ficheiro ${sizeMB} MB — pode ser curto para 5 minutos (D-ID requer mín. 5 min para v3 Pro). 5 min a 1080p ≈ 300–600 MB.`;
      }
    }

    res.json({
      ok:            accessible && !isHtml,
      status:        response.status,
      content_type:  contentType,
      is_video:      !!isVideo,
      is_html_page:  isHtml,
      ms,
      warning,
      size_warning:  sizeWarning,
      file_size_mb:  sizeMB,
      final_url:     response.url,
      headers_received: {
        'content-type':   contentType,
        'content-length': response.headers.get('content-length'),
        'accept-ranges':  response.headers.get('accept-ranges'),
      },
    });
  } catch (err) {
    clearTimeout(timer);
    const isTimeout = err.name === 'AbortError';
    // Devolve 200 com ok:false para o frontend conseguir ler o erro
    res.json({
      ok:      false,
      status:  null,
      error:   isTimeout ? 'Timeout — servidor não respondeu em 12s' : err.message,
      warning: isTimeout
        ? '⚠ A URL demorou demasiado a responder — pode estar offline ou bloquear pedidos de servidor.'
        : `⚠ Falha de rede: ${err.message}`,
    });
  }
});

// GET /consent/:id  →  verifica status do registo de consentimento
app.get('/consent/:id', async (req, res) => {
  const apiKey = getApiKey(req);
  if (!apiKey) return res.status(401).json({ error: 'API key ausente' });
  try {
    const r    = await fetch(`${DID_API_BASE}/consents/${req.params.id}`, { headers: buildDIDHeaders(apiKey) });
    const data = await r.json();
    console.log(`[CONSENT STATUS] ${req.params.id}:`, JSON.stringify(data, null, 2));
    res.status(r.status).json(data);
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// GET /consents  →  lista todos os consents da conta
app.get('/consents', async (req, res) => {
  const apiKey = getApiKey(req);
  if (!apiKey) return res.status(401).json({ error: 'API key ausente' });
  try {
    const r    = await fetch(`${DID_API_BASE}/consents`, { headers: buildDIDHeaders(apiKey) });
    const data = await r.json();
    console.log('[CONSENTS LIST]', JSON.stringify(data, null, 2));
    res.status(r.status).json(data);
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// GET /status → créditos da conta
app.get('/status', async (req, res) => {
  const apiKey = getApiKey(req);
  if (!apiKey) return res.status(401).json({ error: 'API key ausente' });
  try {
    const r    = await fetch(`${DID_API_BASE}/credits`, { headers: buildDIDHeaders(apiKey) });
    const data = await r.json();
    res.status(r.status).json({ ok: r.ok, credits: data });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// GET /diagnose → diagnóstico completo com hash SHA-256 igual ao D-ID
app.get('/diagnose', async (req, res) => {
  const crypto = require('crypto');
  const apiKey = getApiKey(req);

  // Computa o hash SHA-256 da chave — mesmo método que D-ID usa no erro
  const keyHash = apiKey
    ? crypto.createHash('sha256').update(apiKey).digest('base64')
    : '(chave vazia)';

  const results = {
    keyLength:  apiKey.length,
    keyPreview: apiKey.slice(0, 15) + '...' + apiKey.slice(-8),
    keyHash_sha256_base64: keyHash,
    authHeaderSent: `Basic ${apiKey.slice(0, 15)}...${apiKey.slice(-8)}`,
    tests: {},
  };

  const endpoints = ['/credits', '/agents', '/clips/presenters', '/clips/avatars'];
  for (const ep of endpoints) {
    try {
      const r    = await fetch(`${DID_API_BASE}${ep}`, { headers: buildDIDHeaders(apiKey) });
      const body = await r.json().catch(() => ({}));
      results.tests[ep] = { status: r.status, ok: r.ok, message: body.message || body.description || '' };
    } catch (e) {
      results.tests[ep] = { error: e.message };
    }
  }

  console.log('[DIAGNOSE]', JSON.stringify(results, null, 2));
  res.json(results);
});

// GET /presenters → lista presenters disponíveis no plano
app.get('/presenters', async (req, res) => {
  const apiKey = getApiKey(req);
  if (!apiKey) return res.status(401).json({ error: 'API key ausente' });
  try {
    const r    = await fetch(`${DID_API_BASE}/clips/presenters`, { headers: buildDIDHeaders(apiKey) });
    const data = await r.json();
    res.status(r.status).json(data);
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// POST /create-consent  →  cria registo de consentimento
app.post('/create-consent', async (req, res) => {
  const apiKey = getApiKey(req);
  if (!apiKey) return res.status(401).json({ error: 'API key ausente' });

  const { language = 'Portuguese' } = req.body;

  try {
    const r    = await fetch(`${DID_API_BASE}/consents`, {
      method:  'POST',
      headers: buildDIDHeaders(apiKey),
      body:    JSON.stringify({ language }),
    });
    const data = await r.json();
    // Log completo para diagnóstico — mostra todos os campos incluindo o challenge
    console.log('[CREATE-CONSENT] Resposta completa da D-ID:');
    console.log(JSON.stringify(data, null, 2));
    res.status(r.status).json(data);
    log('POST', '/consents', r.status, 0);
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// POST /upload-consent/:id  →  faz upload do vídeo de consentimento
app.post('/upload-consent/:id', async (req, res) => {
  const apiKey = getApiKey(req);
  if (!apiKey) return res.status(401).json({ error: 'API key ausente' });

  const { source_url, name = 'consent_video' } = req.body;
  if (!source_url) return res.status(400).json({ error: 'source_url é obrigatório' });

  try {
    const r    = await fetch(`${DID_API_BASE}/consents/${req.params.id}`, {
      method:  'POST',
      headers: buildDIDHeaders(apiKey),
      body:    JSON.stringify({ source_url, name }),
    });
    const data = await r.json();
    res.status(r.status).json(data);
    log('POST', `/consents/${req.params.id}`, r.status, 0);
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// POST /create-avatar  →  cria Premium+ Avatar via /clips/avatars
app.post('/create-avatar', async (req, res) => {
  const apiKey = getApiKey(req);
  if (!apiKey) return res.status(401).json({ error: 'API key ausente' });

  const { source_url, name = 'Avatar Banco bai', gender = 'female', consent_id, webhook } = req.body;
  if (!source_url) return res.status(400).json({ error: 'source_url é obrigatório' });

  const payload = { source_url, name, gender };
  if (consent_id) payload.consent_id = consent_id;
  if (webhook)    payload.webhook    = webhook;

  try {
    const r    = await fetch(`${DID_API_BASE}/clips/avatars`, {
      method:  'POST',
      headers: buildDIDHeaders(apiKey),
      body:    JSON.stringify(payload),
    });
    const data = await r.json();
    console.log('[CREATE-AVATAR] Status HTTP:', r.status);
    console.log('[CREATE-AVATAR] Resposta D-ID:', JSON.stringify(data, null, 2));
    res.status(r.status).json(data);
    log('POST', '/clips/avatars', r.status, 0);
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// GET /avatar/:id  →  consulta status do avatar em processamento
// GET /clips/avatars/{id} requer AWS SigV4, por isso combina duas fontes acessíveis:
//   1. GET /clips/avatars  (lista) → devolve status real: created/processing/done/error
//   2. GET /clips/presenters       → confirma disponibilidade quando done
app.get('/avatar/:id', async (req, res) => {
  const apiKey     = getApiKey(req);
  if (!apiKey) return res.status(401).json({ error: 'API key ausente' });

  const targetId = req.params.id;

  try {
    // ── Fonte 0: GET /clips/avatars/{id} direto (docs confirmam basic auth) ──
    let avatarDirect = null;
    const rDirect = await fetch(`${DID_API_BASE}/clips/avatars/${targetId}`, { headers: buildDIDHeaders(apiKey) });
    if (rDirect.ok) {
      avatarDirect = await rDirect.json();
    }

    // ── Fonte 1: lista de avatars (fallback) ─────────────────────────────────
    let avatarEntry = avatarDirect || null;
    if (!avatarEntry) {
      const rAv = await fetch(`${DID_API_BASE}/clips/avatars`, { headers: buildDIDHeaders(apiKey) });
      if (rAv.ok) {
        const avData = await rAv.json();
        const avList = Array.isArray(avData) ? avData : (avData.avatars || avData.clips || []);
        avatarEntry = avList.find(a =>
          a.id           === targetId ||
          a.training_id  === targetId ||
          a.presenter_id === targetId
        );
      }
    }

    // ── Fonte 2: lista de presenters (confirma que ficou disponível) ──────────
    let presenterEntry = null;
    const rPr = await fetch(`${DID_API_BASE}/clips/presenters`, { headers: buildDIDHeaders(apiKey) });
    if (rPr.ok) {
      const prData = await rPr.json();
      const prList = Array.isArray(prData) ? prData : (prData.presenters || prData.clips || []);
      presenterEntry = prList.find(p =>
        p.id          === targetId ||
        p.training_id === targetId ||
        p.presenter_id === targetId ||
        p.source_id   === targetId
      );
    }

    // ── Decisão ───────────────────────────────────────────────────────────────
    if (presenterEntry) {
      const pid = presenterEntry.presenter_id || presenterEntry.id;
      const s   = (presenterEntry.status || '').toLowerCase();
      if (s === 'rejected' || s === 'error' || s === 'failed') {
        return res.status(422).json({
          status:  'rejected',
          message: presenterEntry.error?.description || presenterEntry.error?.kind || `Avatar rejeitado (status: ${s})`,
          presenter: presenterEntry,
        });
      }
      return res.json({ status: 'done', presenter_id: pid, presenter: presenterEntry });
    }

    if (avatarEntry) {
      const s = (avatarEntry.status || '').toLowerCase();
      if (s === 'done' || s === 'ready') {
        return res.json({ status: 'done', presenter_id: avatarEntry.presenter_id || avatarEntry.id, avatar: avatarEntry });
      }
      if (s === 'error' || s === 'failed') {
        return res.status(422).json({
          status:  'error',
          message: `Processamento falhou: ${avatarEntry.error_message || avatarEntry.message || s}`,
          avatar:  avatarEntry,
        });
      }
      return res.json({
        status:      avatarEntry.status || 'processing',
        training_id: targetId,
        message:     `Avatar em processamento (status D-ID: ${avatarEntry.status || '—'})`,
        hint:        'Aguarde alguns minutos e verifique novamente.',
        avatar:      avatarEntry,
      });
    }

    // Não encontrado em nenhuma das duas fontes
    return res.status(404).json({
      status:  'not_found',
      message: `ID "${targetId}" não encontrado na lista de avatars nem nos presenters.`,
      hint:    'Confirma o ID na resposta de criação do avatar (campo "id").',
    });

  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// POST /create-agent  →  cria agente D-ID
app.post('/create-agent', async (req, res) => {
  const apiKey = getApiKey(req);
  if (!apiKey) return res.status(401).json({ error: 'API key ausente' });

  const {
    name          = 'Assistente Banco bai',
    presenter_id,
    system_prompt = AGENT_SYSTEM_PROMPT,
    language      = 'pt-PT',
    voice_type    = 'microsoft',
    voice_id      = 'pt-PT-RaquelNeural',
    llm_model     = 'gpt-4o-global',
    llm_provider  = 'openai',
  } = req.body;

  if (!presenter_id) return res.status(400).json({ error: 'presenter_id é obrigatório' });

  // D-ID valida combinações provider+model — mapeamos para os correctos
  const LLM_MODELS = {
    openai:  ['gpt-4o-global','gpt-4o-mini','gpt-4.1','gpt-4.1-mini','gpt-4.1-nano','gpt-5-mini','gpt-5-nano'],
    google:  ['gemini-2.5-flash','gemini-2.5-flash-lite','gemini-3-flash'],
    'did':   ['gpt-oss-120b'],
    'd-id':  ['gpt-oss-120b'],
  };
  const validModels = LLM_MODELS[llm_provider] || LLM_MODELS['openai'];
  const resolvedModel    = validModels.includes(llm_model) ? llm_model : validModels[0];
  const resolvedProvider = llm_provider === 'd-id' ? 'd-id' : llm_provider;

  const payload = {
    preview_name: name,
    presenter: {
      type:         'clip',
      presenter_id,
      voice:        { type: voice_type, voice_id },
    },
    llm: {
      provider:     resolvedProvider,
      model:        resolvedModel,
      instructions: system_prompt,
    },
    language,
  };

  try {
    const r    = await fetch(`${DID_API_BASE}/agents`, {
      method:  'POST',
      headers: buildDIDHeaders(apiKey),
      body:    JSON.stringify(payload),
    });
    const data = await r.json();
    console.log('[CREATE-AGENT] Status HTTP:', r.status);
    console.log('[CREATE-AGENT] Resposta D-ID:', JSON.stringify(data, null, 2));
    res.status(r.status).json(data);
    log('POST', '/agents', r.status, 0);
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// GET /agent/:id  →  consulta agente
app.get('/agent/:id', async (req, res) => {
  const apiKey = getApiKey(req);
  if (!apiKey) return res.status(401).json({ error: 'API key ausente' });
  try {
    const r    = await fetch(`${DID_API_BASE}/agents/${req.params.id}`, { headers: buildDIDHeaders(apiKey) });
    const data = await r.json();
    res.status(r.status).json(data);
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// PATCH /agent/:id  →  actualiza agente (voz, system_prompt, llm, etc.)
// Aceita qualquer subconjunto dos campos do agente — faz merge com o estado actual
app.patch('/agent/:id', async (req, res) => {
  const apiKey = getApiKey(req);
  if (!apiKey) return res.status(401).json({ error: 'API key ausente' });

  // Lê estado actual para fazer merge seguro
  let current = {};
  try {
    const rGet = await fetch(`${DID_API_BASE}/agents/${req.params.id}`, { headers: buildDIDHeaders(apiKey) });
    if (rGet.ok) current = await rGet.json();
  } catch (_) { /* continua mesmo sem leitura prévia */ }

  // Extrai apenas o que o cliente enviou
  const {
    name, system_prompt,
    voice_type, voice_id, voice_provider,
    llm_model, llm_provider,
    language,
    elevenlabs_voice_id, elevenlabs_stability, elevenlabs_similarity,
    elevenlabs_api_key,
  } = req.body;

  // ElevenLabs API key: body > env
  const elKey = elevenlabs_api_key || process.env.ELEVENLABS_API_KEY || '';

  // Constrói payload de actualização (só os campos presentes)
  const patch = {};

  if (name) patch.preview_name = name;
  if (language) patch.language = language;

  // Voz — permite mudar provider (microsoft/elevenlabs/amazon/google)
  if (voice_type || voice_id || voice_provider || elevenlabs_voice_id) {
    const currentVoice = current.presenter?.voice || {};
    const resolvedType = voice_type || voice_provider || currentVoice.type || 'microsoft';
    const elVoiceId    = elevenlabs_voice_id || voice_id || currentVoice.voice_id;
    const resolvedId   = elVoiceId || 'pt-BR-FranciscaNeural';

    const voiceObj = { type: resolvedType, voice_id: resolvedId };

    if (resolvedType === 'elevenlabs') {
      // api_key é obrigatório para ElevenLabs — D-ID usa para chamar a API deles
      if (elKey) voiceObj.api_key = elKey;
      const stability  = elevenlabs_stability  !== undefined ? Number(elevenlabs_stability)  : 0.5;
      const similarity = elevenlabs_similarity !== undefined ? Number(elevenlabs_similarity) : 0.75;
      voiceObj.settings = { stability, similarity_boost: similarity };
    }

    patch.presenter = {
      ...(current.presenter || {}),
      voice: voiceObj,
    };
  }

  // LLM
  if (llm_model || llm_provider || system_prompt) {
    const LLM_MODELS = {
      openai:  ['gpt-4o-global','gpt-4o-mini','gpt-4.1','gpt-4.1-mini','gpt-4.1-nano'],
      google:  ['gemini-2.5-flash','gemini-2.5-flash-lite'],
      'd-id':  ['gpt-oss-120b'],
    };
    const currentLlm   = current.llm || {};
    const provider     = llm_provider || currentLlm.provider || 'openai';
    const validModels  = LLM_MODELS[provider] || LLM_MODELS['openai'];
    const model        = validModels.includes(llm_model) ? llm_model : (currentLlm.model || validModels[0]);

    patch.llm = {
      ...currentLlm,
      ...(provider      ? { provider } : {}),
      ...(model         ? { model }    : {}),
      ...(system_prompt ? { instructions: system_prompt } : {}),
    };
  }

  if (Object.keys(patch).length === 0) {
    return res.status(400).json({ error: 'Nenhum campo para actualizar fornecido' });
  }

  console.log('[PATCH AGENT]', req.params.id, JSON.stringify(patch, null, 2));

  try {
    const r    = await fetch(`${DID_API_BASE}/agents/${req.params.id}`, {
      method:  'PATCH',
      headers: buildDIDHeaders(apiKey),
      body:    JSON.stringify(patch),
    });
    const data = await r.json().catch(() => ({}));
    console.log('[PATCH AGENT] Status:', r.status, JSON.stringify(data, null, 2));
    res.status(r.status).json(data);
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// DELETE /agent/:id
app.delete('/agent/:id', async (req, res) => {
  const apiKey = getApiKey(req);
  if (!apiKey) return res.status(401).json({ error: 'API key ausente' });
  try {
    const r    = await fetch(`${DID_API_BASE}/agents/${req.params.id}`, {
      method:  'DELETE',
      headers: buildDIDHeaders(apiKey),
    });
    const data = await r.json().catch(() => ({ deleted: true }));
    res.status(r.status).json(data);
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// POST /agent/:id/chat  →  envia mensagem ao agente
app.post('/agent/:id/chat', async (req, res) => {
  const apiKey = getApiKey(req);
  if (!apiKey) return res.status(401).json({ error: 'API key ausente' });

  const { message, session_id } = req.body;
  if (!message) return res.status(400).json({ error: 'message é obrigatório' });

  const payload = { messages: [{ role: 'user', content: message }] };
  if (session_id) payload.session_id = session_id;

  try {
    const r    = await fetch(`${DID_API_BASE}/agents/${req.params.id}/chat`, {
      method:  'POST',
      headers: buildDIDHeaders(apiKey),
      body:    JSON.stringify(payload),
    });
    const data = await r.json();
    res.status(r.status).json(data);
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// GET /avatars  →  lista avatares Premium+ criados pela conta
app.get('/avatars', async (req, res) => {
  const apiKey = getApiKey(req);
  if (!apiKey) return res.status(401).json({ error: 'API key ausente' });
  try {
    const r    = await fetch(`${DID_API_BASE}/clips/avatars`, { headers: buildDIDHeaders(apiKey) });
    const data = await r.json();
    res.status(r.status).json(data);
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// GET /agents  →  lista todos agentes
app.get('/agents', async (req, res) => {
  const apiKey = getApiKey(req);
  if (!apiKey) return res.status(401).json({ error: 'API key ausente' });
  try {
    const r    = await fetch(`${DID_API_BASE}/agents`, { headers: buildDIDHeaders(apiKey) });
    const data = await r.json();
    res.status(r.status).json(data);
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// ─── Client Key management ───────────────────────────────────────────────────
// GET  /client-key              → devolve client_key actual + allowed_domains
// POST /client-key              → cria/substitui client_key com allowed_domains
// PATCH /client-key/add         → adiciona domínio(s) à lista existente
// POST /client-key/ensure       → garante que um domínio está na lista (com verificação)
// POST /client-key/reset        → recria client_key com localhost + domínios extras

app.get('/client-key', async (req, res) => {
  const apiKey = getApiKey(req);
  if (!apiKey) return res.status(401).json({ error: 'API key ausente' });
  try {
    const r    = await fetch(`${DID_API_BASE}/agents/client-key`, { headers: buildDIDHeaders(apiKey) });
    const data = await r.json();
    console.log('[CLIENT-KEY GET]', JSON.stringify(data, null, 2));
    res.status(r.status).json(data);
  } catch (err) { res.status(502).json({ error: err.message }); }
});

app.post('/client-key', async (req, res) => {
  const apiKey = getApiKey(req);
  if (!apiKey) return res.status(401).json({ error: 'API key ausente' });
  const { allowed_domains = ['http://localhost:3000'] } = req.body;
  try {
    const r    = await fetch(`${DID_API_BASE}/agents/client-key`, {
      method: 'POST', headers: buildDIDHeaders(apiKey),
      body: JSON.stringify({ allowed_domains }),
    });
    const data = await r.json();
    console.log('[CLIENT-KEY CREATE]', JSON.stringify(data, null, 2));
    res.status(r.status).json(data);
  } catch (err) { res.status(502).json({ error: err.message }); }
});

app.patch('/client-key/add', async (req, res) => {
  const apiKey = getApiKey(req);
  if (!apiKey) return res.status(401).json({ error: 'API key ausente' });
  const { domain } = req.body;
  if (!domain) return res.status(400).json({ error: 'domain é obrigatório' });
  try {
    // Lê domínios actuais
    const rGet  = await fetch(`${DID_API_BASE}/agents/client-key`, { headers: buildDIDHeaders(apiKey) });
    const curr  = await rGet.json();
    const existing = curr.allowed_domains || [];
    if (existing.includes(domain)) {
      return res.json({ message: 'Domínio já existe', allowed_domains: existing, client_key: curr.client_key });
    }
    const newDomains = [...existing, domain];
    const rPatch = await fetch(`${DID_API_BASE}/agents/client-key`, {
      method: 'PATCH', headers: buildDIDHeaders(apiKey),
      body: JSON.stringify({ allowed_domains: newDomains }),
    });
    // PATCH devolve 204 sem body
    if (rPatch.status === 204) {
      console.log('[CLIENT-KEY PATCH] Domínios actualizados:', newDomains);
      return res.json({ ok: true, allowed_domains: newDomains, client_key: curr.client_key });
    }
    const data = await rPatch.json().catch(() => ({}));
    res.status(rPatch.status).json(data);
  } catch (err) { res.status(502).json({ error: err.message }); }
});

// POST /client-key/ensure  →  garante que o domínio está na lista, com relatório completo
app.post('/client-key/ensure', async (req, res) => {
  const apiKey = getApiKey(req);
  if (!apiKey) return res.status(401).json({ error: 'API key ausente' });

  // Formatos de localhost que D-ID pode aceitar
  const LOCAL_VARIANTS = [
    'http://localhost:3000',
    'http://localhost',
    'localhost:3000',
    'localhost',
  ];
  const { domains: extraDomains = [] } = req.body;
  const report = { steps: [], ok: false };

  try {
    // ─ Passo 1: GET estado actual ────────────────────────────────────────────
    const rGet = await fetch(`${DID_API_BASE}/agents/client-key`, { headers: buildDIDHeaders(apiKey) });
    const curr = await rGet.json();
    report.steps.push({ step: 'GET /agents/client-key', status: rGet.status, body: curr });
    report.client_key_before = curr.client_key;
    report.domains_before    = curr.allowed_domains || [];

    const existing = curr.allowed_domains || [];
    const hasLocalhost = LOCAL_VARIANTS.some(v => existing.includes(v));

    if (hasLocalhost) {
      // Já tem algum formato de localhost — devolve sem modificar
      report.action  = 'already_ok';
      report.ok      = true;
      report.client_key    = curr.client_key;
      report.allowed_domains = existing;
      report.message = 'localhost já está autorizado (formatos detectados: ' + LOCAL_VARIANTS.filter(v => existing.includes(v)).join(', ') + ')';
      console.log('[ENSURE] já OK:', report.message);
      return res.json(report);
    }

    // ─ Passo 2: PATCH a adicionar todas as variantes de localhost ────────────
    const newDomains = [...existing, ...LOCAL_VARIANTS, ...extraDomains].filter((v, i, a) => a.indexOf(v) === i);
    const rPatch = await fetch(`${DID_API_BASE}/agents/client-key`, {
      method: 'PATCH', headers: buildDIDHeaders(apiKey),
      body: JSON.stringify({ allowed_domains: newDomains }),
    });
    const patchBody = rPatch.status === 204 ? {} : await rPatch.json().catch(() => ({}));
    report.steps.push({ step: 'PATCH /agents/client-key', status: rPatch.status, body: patchBody });

    if (rPatch.status !== 204 && rPatch.status !== 200) {
      report.error = `PATCH falhou com status ${rPatch.status}`;
      return res.status(400).json(report);
    }

    // ─ Passo 3: GET de verificação ───────────────────────────────────────────
    const rVerify = await fetch(`${DID_API_BASE}/agents/client-key`, { headers: buildDIDHeaders(apiKey) });
    const verified = await rVerify.json();
    report.steps.push({ step: 'GET /agents/client-key (verify)', status: rVerify.status, body: verified });

    const verifiedDomains = verified.allowed_domains || [];
    const verifiedOk = LOCAL_VARIANTS.some(v => verifiedDomains.includes(v));

    report.action          = verifiedOk ? 'added_and_verified' : 'patch_ok_but_not_verified';
    report.ok              = verifiedOk;
    report.client_key      = verified.client_key;
    report.allowed_domains = verifiedDomains;
    report.message         = verifiedOk
      ? 'localhost adicionado e verificado com sucesso'
      : 'PATCH retornou 204 mas GET de verificação não mostra localhost — propagação pendente';

    console.log('[ENSURE]', JSON.stringify(report, null, 2));
    res.json(report);
  } catch (err) {
    report.error = err.message;
    res.status(502).json(report);
  }
});

// POST /client-key/reset  →  recria o client_key com localhost + domínios opcionais
app.post('/client-key/reset', async (req, res) => {
  const apiKey = getApiKey(req);
  if (!apiKey) return res.status(401).json({ error: 'API key ausente' });

  const { extra_domains = [] } = req.body;
  const domains = [
    'http://localhost:3000',
    'http://localhost',
    'localhost:3000',
    ...extra_domains,
  ].filter((v, i, a) => a.indexOf(v) === i);

  try {
    const r    = await fetch(`${DID_API_BASE}/agents/client-key`, {
      method: 'POST', headers: buildDIDHeaders(apiKey),
      body: JSON.stringify({ allowed_domains: domains }),
    });
    const data = await r.json();
    console.log('[CLIENT-KEY RESET] Status:', r.status, JSON.stringify(data, null, 2));
    res.status(r.status).json({ ...data, allowed_domains_sent: domains });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// ─── Agent frame ─────────────────────────────────────────────────────────────
// Serve uma página HTML com o script D-ID embutido no HTML (não injectado por JS)
// Necessário porque o SDK lê data-* via document.currentScript — não funciona em injecção dinâmica
app.get('/agent-frame', (req, res) => {
  const { agent = '', key = '', mode = 'fabio', position = 'center' } = req.query;

  if (!agent || !key) {
    return res.status(400).send(`
      <html><body style="font-family:sans-serif;padding:20px;background:#07070F;color:#ef4444">
        <b>Erro:</b> parâmetros <code>agent</code> e <code>key</code> são obrigatórios.<br>
        Exemplo: <code>/agent-frame?agent=v2_agt_xxx&key=ck_xxx</code>
      </body></html>`);
  }

  // Sanitiza — permite apenas caracteres seguros para data attributes
  const safe = v => v.replace(/[^a-zA-Z0-9_\-@.]/g, '');
  const safeAgent = safe(agent);
  const safeKey   = safe(key);
  const safeMode  = ['fabio','regular'].includes(mode) ? mode : 'fabio';
  const safePos   = ['bottom-right','bottom-left','center'].includes(position) ? position : 'bottom-right';

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(`<!DOCTYPE html>
<html lang="pt-PT">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1">
<title>Luena — Banco bai</title>
<style>
  *{margin:0;padding:0;box-sizing:border-box}
  html,body{height:100%;background:#07070F;overflow:hidden}

  /* Limita largura ao nativo do stream (1280px) para evitar upscale com DPI > 1 */
  body { display:flex; justify-content:center; align-items:center; }
  body > :not(#did-fade) { max-width:1280px; max-height:720px; width:100%; height:100%; }

  /* Overlay de crossfade — blur suave em vez de flash escuro */
  #did-fade {
    position: fixed; inset: 0;
    background: rgba(7, 7, 15, 0.45);
    -webkit-backdrop-filter: blur(14px) brightness(0.7);
    backdrop-filter: blur(14px) brightness(0.7);
    opacity: 0;
    pointer-events: none;
    z-index: 9999;
    transition: opacity 160ms ease-in;
  }
  #did-fade.active { opacity: 1; }
  #did-fade.fadeout { transition: opacity 420ms ease-out; }

</style>
</head>
<body>

<!-- Overlay para suavizar transição fala → idle -->
<div id="did-fade"></div>


<!-- D-ID Agent SDK — DEVE estar no HTML inicial; document.currentScript é null em injecção dinâmica -->
<script
  type="module"
  src="https://agent.d-id.com/v2/index.js"
  data-name="did-agent"
  data-mode="${safeMode}"
  data-client-key="${safeKey}"
  data-agent-id="${safeAgent}"
  data-position="${safePos}"
  data-auto-connect="true"
  data-language="pt-PT"
></script>

<script>
// ── Diagnóstico WebRTC: captura resolução/bitrate real do stream ──────────────
// Interceta RTCPeerConnection antes do SDK criar a ligação
(function diagWebRTC() {
  const OrigPC = window.RTCPeerConnection;
  if (!OrigPC) return;
  window.RTCPeerConnection = new Proxy(OrigPC, {
    construct(Target, args) {
      const pc = Reflect.construct(Target, args);
      let reported = false;
      async function checkStats() {
        if (pc.connectionState === 'closed' || pc.connectionState === 'failed') return;
        try {
          const stats = await pc.getStats();
          stats.forEach(r => {
            if (r.type === 'inbound-rtp' && r.kind === 'video') {
              const w = r.frameWidth, h = r.frameHeight, fps = Math.round(r.framesPerSecond || 0);
              const kbps = Math.round((r.bytesReceived || 0) * 8 / 1000);
              if (w && !reported) {
                reported = true;
                console.warn('[Banco bai] ═══ STREAM REAL ═══');
                console.warn('[Banco bai] Resolução WebRTC:', w, 'x', h, '@', fps, 'fps');
                console.warn('[Banco bai] Bytes recebidos:', kbps, 'kb total');
              }
            }
          });
        } catch(_) {}
        if (!reported) setTimeout(checkStats, 2000);
      }
      pc.addEventListener('connectionstatechange', () => {
        if (pc.connectionState === 'connected') setTimeout(checkStats, 1500);
      });
      return pc;
    },
  });
})();


// ── Crossfade: suaviza transição entre vídeo de fala e idle ──────────────────
// Quando o D-ID SDK troca de stream (fala→idle ou idle→fala) o overlay
// aparece brevemente e depois desaparece, mascarando o corte abrupto.
(function initTransition() {
  const overlay = document.getElementById('did-fade');
  let fadeTimer  = null;
  let lastSrcObjId = null;
  let talkEnded    = false;

  function doCrossfade(holdMs) {
    if (fadeTimer) { clearTimeout(fadeTimer); overlay.classList.remove('fadeout'); }
    overlay.classList.remove('fadeout');
    overlay.classList.add('active');
    fadeTimer = setTimeout(() => {
      overlay.classList.add('fadeout');
      overlay.classList.remove('active');
      setTimeout(() => overlay.classList.remove('fadeout'), 450);
    }, holdMs);
  }

  // ── Intercepta troca de srcObject no elemento <video> ─────────────────────
  // D-ID alterna entre streams WebRTC (fala vs idle): damos crossfade nesse momento
  const _nativeSrcObjectSetter = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'srcObject')?.set;

  function patchVideo(video) {
    if (video._didPatched) return;
    video._didPatched = true;

    video.setAttribute('playsinline', '');
    video.setAttribute('webkit-playsinline', '');

    // Diagnóstico: mostra resolução nativa do stream no console
    video.addEventListener('loadedmetadata', () => {
      console.log('[Banco bai] resolução do stream:', video.videoWidth, 'x', video.videoHeight,
        '| container:', video.offsetWidth, 'x', video.offsetHeight);
    });
    video.addEventListener('resize', () => {
      console.log('[Banco bai] stream resize →', video.videoWidth, 'x', video.videoHeight);
    });

    let _srcObj = video.srcObject;
    Object.defineProperty(video, 'srcObject', {
      configurable: true,
      get() { return _srcObj; },
      set(newStream) {
        const prevId = _srcObj?.id || null;
        const newId  = newStream?.id  || null;
        _srcObj = newStream;

        // Sempre chama o setter nativo para que o vídeo reproduza o novo stream
        if (_nativeSrcObjectSetter) {
          _nativeSrcObjectSetter.call(video, newStream);
        }

        if (prevId && newId && prevId !== newId) {
          // Troca de stream confirmada → crossfade
          console.log('[Banco bai] stream switch detected:', prevId.slice(-6), '→', newId.slice(-6));
          doCrossfade(220);
          // Re-monta AudioContext no novo stream
          audioAnalyser = null;
          if (audioCheckInterval) { clearInterval(audioCheckInterval); audioCheckInterval = null; }
          setTimeout(() => setupAudioMonitor(video), 400);
        }
      }
    });

    // Evento 'playing' como fallback se o defineProperty não funcionar
    video.addEventListener('playing', () => {
      const sid = video.srcObject?.id || video.src || '';
      if (sid && sid !== lastSrcObjId) {
        lastSrcObjId = sid;
        if (talkEnded) {
          doCrossfade(200);
          talkEnded = false;
        }
      }
    });
  }

  // Observa novos elementos <video> adicionados ao DOM (o SDK injeta depois)
  new MutationObserver(mutations => {
    mutations.forEach(m => m.addedNodes.forEach(node => {
      if (!node || node.nodeType !== 1) return;
      if (node.tagName === 'VIDEO') patchVideo(node);
      node.querySelectorAll && node.querySelectorAll('video').forEach(patchVideo);
    }));
  }).observe(document.documentElement, { childList: true, subtree: true });

  // Patch em vídeos já existentes
  document.querySelectorAll('video').forEach(patchVideo);

  // ── Eventos D-ID SDK (múltiplos formatos de nome testados) ───────────────
  const TALK_END_EVENTS = [
    'TALK_STREAM_COMPLETED', 'TALK_COMPLETE', 'talk_stream_completed',
    'stream/completed', 'stream:completed',
    'did:stream:completed', 'agent:idle', 'agent-idle',
  ];
  const TALK_START_EVENTS = [
    'TALK_STREAM_STARTED', 'talk_stream_started',
    'stream/started', 'stream:started',
    'did:stream:started', 'agent:talking', 'agent-talking',
  ];

  TALK_END_EVENTS.forEach(name => {
    window.addEventListener(name, () => {
      console.log('[Banco bai] talk-end event:', name);
      talkEnded = true;
      doCrossfade(240);
    });
  });

  TALK_START_EVENTS.forEach(name => {
    window.addEventListener(name, () => {
      console.log('[Banco bai] talk-start event:', name);
      doCrossfade(180);
    });
  });

  // ── Audio ended: proxy para detectar fim de fala via AudioContext ────────
  // Cria um AudioContext ligado ao stream de vídeo para detectar silêncio
  let audioAnalyser = null;
  let audioCheckInterval = null;

  function setupAudioMonitor(video) {
    if (audioAnalyser) return;
    const stream = video.srcObject;
    if (!stream || !stream.getAudioTracks().length) return;

    try {
      const ctx = new AudioContext();
      const src = ctx.createMediaStreamSource(stream);
      audioAnalyser = ctx.createAnalyser();
      audioAnalyser.fftSize = 256;
      src.connect(audioAnalyser);

      const buf = new Uint8Array(audioAnalyser.frequencyBinCount);
      let silentFrames = 0;

      audioCheckInterval = setInterval(() => {
        audioAnalyser.getByteFrequencyData(buf);
        const sum = buf.reduce((a, b) => a + b, 0);
        const isSilent = (sum / buf.length) < 2;

        if (isSilent) {
          silentFrames++;
          // ~15 frames silenciosos consecutivos (~500ms a 30fps) → fim de fala
          if (silentFrames === 15) {
            console.log('[Banco bai] silence detected → crossfade');
            doCrossfade(250);
          }
        } else {
          silentFrames = 0;
        }
      }, 33);
    } catch(e) {
      console.warn('[Banco bai] AudioContext não disponível:', e.message);
    }
  }

  // Inicia monitor de áudio quando o primeiro vídeo tiver stream
  document.addEventListener('click', function tryAudio() {
    const v = document.querySelector('video');
    if (v?.srcObject) setupAudioMonitor(v);
  }, { once: true });
})();

// ── SDK config: stream options ────────────────────────────────────────────────
(function waitForSDK(tries) {
  if (tries <= 0) return;
  if (window.DID_AGENTS_API && typeof window.DID_AGENTS_API.configure === 'function') {
    try {
      window.DID_AGENTS_API.configure({
        streamOptions: {
          compatibilityMode: 'off',   // força H.264 — melhor lip sync e qualidade
          streamWarmup: true,
          fluent: true,
          sessionTimeout: 600,
          outputResolution: 1080,     // máxima resolução de stream
        },
        language: 'pt-PT',
        recognitionLanguage: 'pt-PT',
        speech: { language: 'pt-PT', recognitionLanguage: 'pt-PT' },
      });
      console.log('[Banco bai] configured: H.264 forçado, warmup, fluent, 1080p, lang=pt-PT');

      // ── Auto-reconexão: detecta desconexão e reinicia o agente ─────────────
      (function setupAutoReconnect() {
        let reconnectTimer = null;
        let reconnectAttempts = 0;
        const MAX_ATTEMPTS = 5;

        function tryReconnect() {
          if (reconnectAttempts >= MAX_ATTEMPTS) {
            console.warn('[Banco bai] Máximo de tentativas de reconexão atingido');
            return;
          }
          reconnectAttempts++;
          const delay = Math.min(2000 * reconnectAttempts, 10000);
          console.log('[Banco bai] Reconexão', reconnectAttempts + '/' + MAX_ATTEMPTS, 'em', delay + 'ms');
          reconnectTimer = setTimeout(() => {
            try {
              if (window.DID_AGENTS_API && typeof window.DID_AGENTS_API.connect === 'function') {
                window.DID_AGENTS_API.connect();
                console.log('[Banco bai] connect() chamado');
              } else {
                // Fallback: recarrega a página se não houver método connect()
                window.location.reload();
              }
            } catch(e) {
              console.warn('[Banco bai] Erro ao reconectar:', e.message);
            }
          }, delay);
        }

        // Eventos de desconexão do SDK D-ID
        const DISCONNECT_EVENTS = [
          'DISCONNECTED', 'disconnected', 'agent:disconnected',
          'CONNECTION_FAILED', 'connection_failed',
          'STREAM_DISCONNECTED', 'stream_disconnected',
        ];
        const CONNECT_EVENTS = [
          'CONNECTED', 'connected', 'agent:connected',
          'STREAM_READY', 'stream_ready',
        ];

        DISCONNECT_EVENTS.forEach(name => {
          window.addEventListener(name, () => {
            console.warn('[Banco bai] Desconectado (' + name + ') — a reconectar…');
            if (reconnectTimer) clearTimeout(reconnectTimer);
            tryReconnect();
          });
        });

        CONNECT_EVENTS.forEach(name => {
          window.addEventListener(name, () => {
            if (reconnectAttempts > 0) {
              console.log('[Banco bai] Reconectado com sucesso (' + name + ')');
            }
            reconnectAttempts = 0;
            if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
          });
        });

        // Keepalive: verifica o estado da ligação a cada 30s
        setInterval(() => {
          try {
            const state = window.DID_AGENTS_API?.connectionState
                       || window.DID_AGENTS_API?.state
                       || window.DID_AGENTS_API?.getConnectionState?.();
            if (state && (state === 'disconnected' || state === 'failed' || state === 'closed')) {
              console.warn('[Banco bai] Keepalive detectou estado:', state, '— a reconectar…');
              tryReconnect();
            }
          } catch(_) {}
        }, 30000);
      })();

// Tenta patch de vídeos existentes agora que o SDK arrancou
      document.querySelectorAll('video').forEach(v => {
        if (!v._didPatched) {
          const event = new Event('video-ready');
          v.dispatchEvent(event);
        }
      });

      // Injeta CSS nos shadow DOMs do SDK para garantir smooth scaling do vídeo
      const QUALITY_CSS = 'video{object-fit:cover;}';
      setTimeout(() => {
        document.querySelectorAll('*').forEach(el => {
          try {
            if (el.shadowRoot && !el.shadowRoot.querySelector('[data-bai-q]')) {
              const s = document.createElement('style');
              s.setAttribute('data-bai-q', '1');
              s.textContent = QUALITY_CSS;
              el.shadowRoot.appendChild(s);
            }
          } catch(_) {}
        });
        console.log('[Banco bai] quality CSS → shadow DOMs');

      // Pesquisa vídeos dentro de shadow DOMs e lê resolução nativa
      setTimeout(() => {
        document.querySelectorAll('*').forEach(el => {
          if (!el.shadowRoot) return;
          el.shadowRoot.querySelectorAll('video').forEach(v => {
            const logRes = () => console.warn('[Banco bai] shadow video:', v.videoWidth, 'x', v.videoHeight,
              '| container:', v.offsetWidth, 'x', v.offsetHeight,
              '| src:', v.src ? 'url' : (v.srcObject ? 'stream' : 'none'));
            if (v.readyState >= 1) logRes();
            else v.addEventListener('loadedmetadata', logRes, { once: true });
          });
        });
      }, 2000);
      }, 1500);
    } catch(e) {
      console.warn('[Banco bai] configure() falhou:', e.message);
    }
  } else {
    setTimeout(() => waitForSDK(tries - 1), 500);
  }
})(20);

</script>

</body>
</html>`);
});

// ─── ElevenLabs TTS proxy ────────────────────────────────────────────────────
// POST /speak  →  gera áudio MP3 com ElevenLabs (voz clonada Priscila Baptista)
// Devolve audio/mpeg directamente ao browser para testar
app.post('/speak', async (req, res) => {
  let { text, voice_id, model_id = 'eleven_multilingual_v2', stability = 0.5, similarity_boost = 0.75 } = req.body;
  if (!text) return res.status(400).json({ error: 'text é obrigatório' });
  text = normalizeTTS(text);

  const elKey     = process.env.ELEVENLABS_API_KEY;
  const elVoiceId = voice_id || process.env.ELEVENLABS_VOICE_ID;

  if (!elKey || !elVoiceId) return res.status(500).json({ error: 'ELEVENLABS_API_KEY ou ELEVENLABS_VOICE_ID não configurados' });

  try {
    const r = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${elVoiceId}`, {
      method: 'POST',
      headers: {
        'xi-api-key': elKey,
        'Content-Type': 'application/json',
        'Accept': 'audio/mpeg',
      },
      body: JSON.stringify({ text, model_id, voice_settings: { stability, similarity_boost, use_speaker_boost: true } }),
    });

    if (!r.ok) {
      const err = await r.text();
      return res.status(r.status).json({ error: `ElevenLabs ${r.status}: ${err.slice(0, 200)}` });
    }

    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('X-Voice-Id', elVoiceId);
    r.body.pipe(res);
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// POST /speak-clip  →  gera vídeo D-ID usando áudio ElevenLabs (presenter v3 Pro)
// Fluxo: texto → ElevenLabs MP3 → base64 → D-ID /clips com audio_url inline
app.post('/speak-clip', async (req, res) => {
  const {
    text,
    presenter_id = process.env.DID_PRESENTER_ID || '',
    voice_id, model_id = 'eleven_multilingual_v2',
    stability = 0.5, similarity_boost = 0.75,
  } = req.body;

  if (!text)         return res.status(400).json({ error: 'text é obrigatório' });
  if (!presenter_id) return res.status(400).json({ error: 'presenter_id é obrigatório (ou define DID_PRESENTER_ID no .env)' });

  const apiKey    = getApiKey(req);
  const elKey     = process.env.ELEVENLABS_API_KEY;
  const elVoiceId = voice_id || process.env.ELEVENLABS_VOICE_ID;

  try {
    // Passo 1: gera áudio com ElevenLabs
    const elRes = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${elVoiceId}/stream`, {
      method: 'POST',
      headers: { 'xi-api-key': elKey, 'Content-Type': 'application/json', 'Accept': 'audio/mpeg' },
      body: JSON.stringify({ text, model_id, voice_settings: { stability, similarity_boost, use_speaker_boost: true } }),
    });
    if (!elRes.ok) {
      const err = await elRes.text();
      return res.status(elRes.status).json({ error: `ElevenLabs ${elRes.status}: ${err.slice(0,200)}` });
    }

    // Converte para base64 (D-ID aceita data URI em audio_url)
    const chunks = [];
    for await (const chunk of elRes.body) chunks.push(chunk);
    const audioB64 = Buffer.concat(chunks).toString('base64');
    const audioDataUri = `data:audio/mpeg;base64,${audioB64}`;

    // Passo 2: cria clip D-ID com audio_url inline
    const clipPayload = {
      presenter_id,
      script: { type: 'audio', audio_url: audioDataUri },
    };

    const clipRes = await fetch(`${DID_API_BASE}/clips`, {
      method: 'POST', headers: buildDIDHeaders(apiKey),
      body: JSON.stringify(clipPayload),
    });
    const clipData = await clipRes.json();
    console.log('[SPEAK-CLIP] Status:', clipRes.status, JSON.stringify(clipData).slice(0, 300));
    res.status(clipRes.status).json(clipData);
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// ─── Modo Alta Qualidade: Clips 1080p ────────────────────────────────────────
// POST /clips-response  →  LLM via agente + gera clip 1080p pré-renderizado
// GET  /clip-status/:id →  polling do estado do clip
// GET  /clips-frame     →  interface de chat com player de vídeo 1080p

app.post('/clips-response', async (req, res) => {
  const apiKey = getApiKey(req);
  if (!apiKey) return res.status(401).json({ error: 'API key ausente' });

  const {
    message,
    session_id,
    presenter_id = process.env.DID_PRESENTER_ID || '',
    voice_id     = 'pt-PT-RaquelNeural',
    manual_text,  // modo manual: usa este texto directamente sem LLM
  } = req.body;

  if (!message && !manual_text) return res.status(400).json({ error: 'message ou manual_text é obrigatório' });
  if (!presenter_id)            return res.status(400).json({ error: 'presenter_id ausente' });

  try {
    let responseText = '';
    let newSessionId = session_id;

    // ── Modo manual: texto fornecido directamente ─────────────────────────────
    if (manual_text) {
      responseText = manual_text;

    // ── OpenAI directo (se OPENAI_API_KEY estiver configurado) ────────────────
    } else if (process.env.OPENAI_API_KEY) {
      const SYSTEM_PROMPT = AGENT_SYSTEM_PROMPT;

      const history = Array.isArray(session_id) ? session_id : [];
      history.push({ role: 'user', content: message });

      const oaRes = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${process.env.OPENAI_API_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: 'gpt-4.1',
          messages: [{ role: 'system', content: SYSTEM_PROMPT }, ...history],
          max_tokens: 300,
          temperature: 0.7,
        }),
      });
      const oaData = await oaRes.json();
      if (!oaRes.ok) return res.status(oaRes.status).json({ error: 'OpenAI falhou', detail: oaData });

      responseText = oaData.choices?.[0]?.message?.content || '';
      history.push({ role: 'assistant', content: responseText });
      newSessionId = history; // guarda histórico como session_id

    // ── Sem LLM configurado ───────────────────────────────────────────────────
    } else {
      return res.status(503).json({
        error: 'LLM não configurado',
        hint: 'Adiciona OPENAI_API_KEY ao .env — ou usa manual_text para testar qualidade de vídeo',
      });
    }

    if (!responseText) return res.status(502).json({ error: 'LLM devolveu texto vazio' });
    responseText = normalizeTTS(responseText);
    console.log('[CLIPS-RESPONSE] resposta:', responseText.slice(0, 100));

    // 2 — Criar clip D-ID (1080p pré-renderizado)
    const clipRes = await fetch(`${DID_API_BASE}/clips`, {
      method: 'POST',
      headers: buildDIDHeaders(apiKey),
      body: JSON.stringify({
        presenter_id,
        script: {
          type: 'text',
          subtitles: false,
          provider: { type: 'microsoft', voice_id },
          input: responseText,
        },
        config: { result_format: 'mp4', fluent: true, stitch: true, pad_audio: 0.3 },
      }),
    });
    const clipData = await clipRes.json();
    if (!clipRes.ok) return res.status(clipRes.status).json({ error: 'Clip falhou', detail: clipData, response_text: responseText });

    console.log('[CLIPS-RESPONSE] clip id:', clipData.id);
    res.json({ clip_id: clipData.id, response_text: responseText, session_id: newSessionId });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

app.get('/clip-status/:id', async (req, res) => {
  const apiKey = getApiKey(req);
  if (!apiKey) return res.status(401).json({ error: 'API key ausente' });
  try {
    const r    = await fetch(`${DID_API_BASE}/clips/${req.params.id}`, { headers: buildDIDHeaders(apiKey) });
    const data = await r.json();
    res.status(r.status).json(data);
  } catch (err) { res.status(502).json({ error: err.message }); }
});

app.get('/clips-frame', async (req, res) => {
  const apiKey = getApiKey(req);

  // Lê presenter_id e idle_video do agente (com fallbacks hardcoded)
  let presenterIdForClips = process.env.DID_PRESENTER_ID || '';
  let idleVideoUrl = 'https://agents-results.d-id.com/auth0%7C69ce89bd364c76383e2b731a/v2_agt_h5G4Iq1N/idle_1779165168075.mp4';
  try {
    const agentId = process.env.DID_AGENT_ID || '';
    if (agentId && apiKey) {
      const r = await fetch(`${DID_API_BASE}/agents/${agentId}`, { headers: buildDIDHeaders(apiKey) });
      if (r.ok) {
        const a = await r.json();
        if (!presenterIdForClips) presenterIdForClips = a.presenter?.presenter_id || '';
        const fetchedIdle = (a.presenter?.idle_video || '').split('?')[0];
        if (fetchedIdle) idleVideoUrl = fetchedIdle;
      }
    }
  } catch (_) {}

  const hasOpenAI = !!(process.env.OPENAI_API_KEY);
  const safePresenter = presenterIdForClips.replace(/[^a-zA-Z0-9_\-@.]/g, '');
  const safeIdle      = idleVideoUrl.replace(/['"<>\\]/g, '');
  const safeAgent     = (process.env.DID_AGENT_ID || '').replace(/[^a-zA-Z0-9_\-]/g, '');

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(`<!DOCTYPE html>
<html lang="pt">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1">
<title>Luena — Banco bai Alta Qualidade</title>
<style>
  *{margin:0;padding:0;box-sizing:border-box}
  html,body{height:100%;background:#07070F;overflow:hidden;font-family:system-ui,sans-serif;color:#fff}

  #wrap{width:100%;height:100%;display:flex;justify-content:center;align-items:center}
  #avatar{max-width:100%;max-height:100%;width:auto;height:100%;object-fit:contain;background:#07070F}

  /* Loading */
  #loading{display:none;position:fixed;inset:0;z-index:100;background:rgba(7,7,15,.85);
    flex-direction:column;justify-content:center;align-items:center;gap:14px}
  #loading.on{display:flex}
  .spin{width:44px;height:44px;border:3px solid #ffffff25;border-top-color:#fff;
    border-radius:50%;animation:sp .75s linear infinite}
  @keyframes sp{to{transform:rotate(360deg)}}
  #load-txt{font-size:13px;color:#ccc;text-align:center;max-width:240px;line-height:1.6}
  #pbar-bg{width:200px;height:3px;background:#ffffff20;border-radius:2px;overflow:hidden;margin-top:4px}
  #pbar{height:100%;width:0%;background:#60a5fa;border-radius:2px;transition:width .8s linear}

  /* Subtítulo */
  #sub{position:fixed;bottom:76px;left:12px;right:12px;text-align:center;font-size:14px;
    line-height:1.55;text-shadow:0 1px 5px #000;opacity:0;transition:opacity .3s;pointer-events:none;
    max-height:80px;overflow:hidden}
  #sub.on{opacity:1}

  /* Chat bar */
  #bar{position:fixed;bottom:0;left:0;right:0;z-index:200;padding:10px 12px;
    background:rgba(7,7,15,.88);backdrop-filter:blur(12px);display:flex;gap:8px;align-items:center}
  #inp{flex:1;background:#ffffff18;border:1px solid #ffffff28;color:#fff;
    border-radius:22px;padding:9px 15px;font-size:14px;outline:none}
  #inp::placeholder{color:#ffffff55}
  #inp:focus{border-color:#ffffff50}
  .btn{width:42px;height:42px;border-radius:50%;border:none;cursor:pointer;
    display:flex;align-items:center;justify-content:center;font-size:17px;flex-shrink:0;transition:background .15s}
  #mic{background:#ffffff18;color:#fff}
  #mic.rec{background:#ef4444;animation:pu 1s ease infinite}
  @keyframes pu{0%,100%{transform:scale(1)}50%{transform:scale(1.1)}}
  #snd{background:#1d4ed8;color:#fff}
  #snd:hover{background:#2563eb}
  #snd:disabled{background:#ffffff18;cursor:not-allowed;opacity:.5}

  /* Badge */
  #badge{position:fixed;top:10px;right:10px;z-index:200;background:rgba(7,7,15,.7);
    color:#60a5fa;font-size:10px;padding:3px 7px;border-radius:5px;border:1px solid #60a5fa44}

  /* Error toast */
  #toast{position:fixed;top:16px;left:50%;transform:translateX(-50%);z-index:300;
    background:#7f1d1d;color:#fca5a5;padding:8px 16px;border-radius:8px;font-size:13px;
    opacity:0;transition:opacity .3s;pointer-events:none}
  #toast.on{opacity:1}
</style>
</head>
<body>

<div id="wrap"><video id="avatar" autoplay playsinline loop muted></video></div>

<div id="loading" class="">
  <div class="spin"></div>
  <div id="load-txt">A processar…</div>
  <div id="pbar-bg"><div id="pbar"></div></div>
</div>

<div id="sub"></div>
<div id="badge">🎬 Alta Qualidade · 1080p</div>
<div id="toast"></div>

<div id="bar">
  <button class="btn" id="mic" title="Falar">🎤</button>
  <input id="inp" type="text" placeholder="${hasOpenAI ? 'Escreve uma mensagem…' : 'Escreve o texto que o avatar vai dizer…'}" autocomplete="off">
  <button class="btn" id="snd" title="Enviar">&#9658;</button>
</div>
${!hasOpenAI ? '<div style="position:fixed;top:10px;left:10px;z-index:200;background:rgba(7,7,15,.8);color:#fbbf24;font-size:11px;padding:4px 10px;border-radius:5px;border:1px solid #fbbf2444">⚠ Modo teste — sem LLM (adiciona OPENAI_API_KEY ao .env)</div>' : ''}

<script>
const AGENT_ID     = '${safeAgent}';
const PRESENTER_ID = '${safePresenter}';
const IDLE_URL     = '${safeIdle}';
const HAS_LLM      = ${hasOpenAI};

const avatar  = document.getElementById('avatar');
const loading = document.getElementById('loading');
const loadTxt = document.getElementById('load-txt');
const pbar    = document.getElementById('pbar');
const sub     = document.getElementById('sub');
const mic     = document.getElementById('mic');
const snd     = document.getElementById('snd');
const inp     = document.getElementById('inp');
const toast   = document.getElementById('toast');

let sessionId = null, busy = false, pbarTimer = null, toastTimer = null;

// ── Helpers ────────────────────────────────────────────────────────────────────
function showToast(msg, ms = 4000) {
  toast.textContent = msg;
  toast.classList.add('on');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove('on'), ms);
}
function showLoading(txt, estimatedMs) {
  loadTxt.textContent = txt;
  pbar.style.width = '0%';
  loading.classList.add('on');
  if (pbarTimer) clearInterval(pbarTimer);
  if (estimatedMs) {
    const step = 100 / (estimatedMs / 600);
    let pct = 0;
    pbarTimer = setInterval(() => { pct = Math.min(pct + step, 88); pbar.style.width = pct + '%'; }, 600);
  }
}
function hideLoading() {
  pbar.style.width = '100%';
  if (pbarTimer) { clearInterval(pbarTimer); pbarTimer = null; }
  setTimeout(() => loading.classList.remove('on'), 300);
}
function setSub(txt) { sub.textContent = txt; sub.classList.toggle('on', !!txt); }

// ── Vídeo idle ─────────────────────────────────────────────────────────────────
function playIdle() {
  avatar.loop = true; avatar.muted = true;
  avatar.src = IDLE_URL;
  avatar.play().catch(() => {});
  busy = false; snd.disabled = false;
}

// ── Polling ────────────────────────────────────────────────────────────────────
async function pollClip(id, t0) {
  try {
    const r = await fetch('/clip-status/' + id);
    const d = await r.json();
    if (d.status === 'done' && d.result_url) {
      hideLoading();
      playClip(d.result_url);
    } else if (d.status === 'error') {
      hideLoading(); showToast('⚠ D-ID retornou erro no clip'); playIdle();
    } else {
      loadTxt.textContent = 'A renderizar em 1080p… ' + Math.round((Date.now()-t0)/1000) + 's';
      setTimeout(() => pollClip(id, t0), 2500);
    }
  } catch (e) { hideLoading(); showToast('⚠ Erro de rede: ' + e.message); playIdle(); }
}

// ── Play clip ──────────────────────────────────────────────────────────────────
function playClip(url) {
  avatar.loop = false; avatar.muted = false;
  avatar.src = url;
  const p = avatar.play();
  if (p) p.catch(() => { avatar.muted = true; avatar.play(); });
  avatar.onended = () => { setSub(''); playIdle(); };
}

// ── Enviar mensagem ────────────────────────────────────────────────────────────
async function send(msg) {
  msg = (msg || '').trim();
  if (busy || !msg) return;
  busy = true; snd.disabled = true; inp.value = '';
  setSub('');
  showLoading('A processar com IA…', 8000);

  try {
    const payload = HAS_LLM
      ? { message: msg, session_id: sessionId, presenter_id: PRESENTER_ID }
      : { manual_text: msg, presenter_id: PRESENTER_ID };

    const r = await fetch('/clips-response', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const d = await r.json();
    if (!r.ok) { hideLoading(); showToast('⚠ ' + (d.error || 'Erro')); playIdle(); return; }

    sessionId = d.session_id || sessionId;
    setSub(d.response_text);
    showLoading('A renderizar vídeo em 1080p… (20–40s)', 35000);
    pollClip(d.clip_id, Date.now());
  } catch (e) { hideLoading(); showToast('⚠ ' + e.message); playIdle(); }
}

snd.addEventListener('click', () => send(inp.value));
inp.addEventListener('keydown', e => { if (e.key === 'Enter') send(inp.value); });

// ── Microfone ─────────────────────────────────────────────────────────────────
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
if (SR) {
  const r = new SR();
  r.lang = 'pt-PT'; r.continuous = false; r.interimResults = false;
  r.onresult = e => { inp.value = e.results[0][0].transcript; mic.classList.remove('rec'); send(inp.value); };
  r.onend = () => mic.classList.remove('rec');
  r.onerror = () => mic.classList.remove('rec');
  mic.addEventListener('click', () => {
    mic.classList.contains('rec') ? r.stop() : (mic.classList.add('rec'), r.start());
  });
} else { mic.style.opacity = '.3'; mic.title = 'Microfone não suportado'; }

// ── Init ──────────────────────────────────────────────────────────────────────
playIdle();
if (!PRESENTER_ID) showToast('⚠ DID_PRESENTER_ID não configurado no .env');
</script>
</body>
</html>`);
});

// ─── Webhook receiver ────────────────────────────────────────────────────────
const webhookLog = [];   // guarda os últimos 20 callbacks da D-ID em memória

app.post('/webhook', (req, res) => {
  const payload = req.body;
  const ts      = new Date().toISOString();
  webhookLog.unshift({ ts, payload });
  if (webhookLog.length > 20) webhookLog.pop();
  console.log('\n[WEBHOOK D-ID]', ts);
  console.log(JSON.stringify(payload, null, 2));
  res.sendStatus(200);
});

app.get('/webhooks', (req, res) => {
  res.json(webhookLog);
});

// ─── Fallback → frontend ──────────────────────────────────────────────────────
function serveIndex(req, res) {
  // path.resolve garante caminho absoluto correto em Windows e Linux
  const indexPath = path.resolve(__dirname, 'public', 'index.html');
  console.log('[serveIndex] procurando:', indexPath, '| existe:', fs.existsSync(indexPath));
  if (fs.existsSync(indexPath)) {
    res.sendFile(indexPath);
  } else {
    res.status(404).send(
      '<pre>index.html nao encontrado em: ' + indexPath + '</pre>'
    );
  }
}

app.get('/', serveIndex);
app.get('/*path', serveIndex);

// ─── Helpers de configuração do agente ──────────────────────────────────────

// Garante que o agente D-ID tem language=pt-PT e prompt conciso configurados no backend
async function patchAgentLanguage() {
  const agentId = process.env.DID_AGENT_ID;
  const apiKey  = process.env.DID_API_KEY;
  if (!agentId || !apiKey) return;

  try {
    const r = await fetch(`${DID_API_BASE}/agents/${agentId}`, {
      method:  'PATCH',
      headers: buildDIDHeaders(apiKey, { includeElevenLabs: true }),
      body:    JSON.stringify({
        llm: {
          instructions: AGENT_SYSTEM_PROMPT,
        },
        presenter: {
          voice: {
            type:       'elevenlabs',
            voice_id:   process.env.ELEVENLABS_VOICE_ID,
            language:   'Portuguese (Portugal)',
            model_id:   'eleven_flash_v2_5',
            voice_config: { stability: 0.65, similarity_boost: 0.75, speed: 1.6 },
            access:     'external-private',
          },
        },
      }),
    });
    const data = await r.json().catch(() => ({}));
    if (r.ok || r.status === 200) {
      console.log('🌐  Agente configurado → ElevenLabs voice (Luena_Xerxas), STT=Portuguese(Portugal)');
      console.log('🌐  presenter.voice:', JSON.stringify(data?.presenter?.voice || data).slice(0, 200));
    } else {
      console.warn('⚠  Falha ao configurar agente:', r.status, data.message || JSON.stringify(data).slice(0, 200));
    }
  } catch (err) {
    console.warn('⚠  Erro ao configurar agente:', err.message);
  }
}

// GET /patch-language  →  força language=pt-PT no agente (chamada manual)
app.get('/patch-language', async (req, res) => {
  const agentId = process.env.DID_AGENT_ID;
  const apiKey  = getApiKey(req);
  if (!agentId || !apiKey) return res.status(400).json({ error: 'DID_AGENT_ID ou API key ausente' });

  try {
    const r = await fetch(`${DID_API_BASE}/agents/${agentId}`, {
      method:  'PATCH',
      headers: buildDIDHeaders(apiKey),
      body:    JSON.stringify({ language: 'pt-PT' }),
    });
    const data = await r.json().catch(() => ({}));
    console.log('[PATCH-LANGUAGE] Status:', r.status, JSON.stringify(data, null, 2));
    res.status(r.status).json({ ok: r.ok, status: r.status, data });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// ─── Start ────────────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log('\x1b[36m%s\x1b[0m', '╔══════════════════════════════════════╗');
  console.log('\x1b[36m%s\x1b[0m', '║     D-ID PROXY SERVER — Banco bai     ║');
  console.log('\x1b[36m%s\x1b[0m', '╚══════════════════════════════════════╝');
  console.log(`🚀  http://localhost:${PORT}`);
  console.log(`🔑  API Key: ${process.env.DID_API_KEY ? '✅ carregada do .env' : '⚠  não encontrada no .env'}`);
  console.log('');
  console.log('Rotas disponíveis:');
  console.log('  GET  /status            → créditos da conta');
  console.log('  GET  /avatars           → listar avatares');
  console.log('  POST /create-avatar     → criar avatar v3 Pro');
  console.log('  GET  /avatar/:id        → status do avatar');
  console.log('  GET  /agents            → listar agentes');
  console.log('  POST /create-agent      → criar agente');
  console.log('  GET  /agent/:id         → detalhes do agente');
  console.log('  POST /agent/:id/chat    → chat com agente');
  console.log('  DELETE /agent/:id       → remover agente');
  console.log('  ALL  /api/*             → proxy universal D-ID');
  console.log('');
  console.log('Modo Alta Qualidade (1080p pré-renderizado):');
  console.log('  GET  /clips-frame       → player 1080p com chat');
  console.log('  POST /clips-response    → LLM + gera clip D-ID');
  console.log('  GET  /clip-status/:id   → polling do clip');
  console.log('');

  // Configura idioma pt-PT no agente D-ID (ASR server-side)
  patchAgentLanguage();
});
