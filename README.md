# 🤖 Avatar D-ID — BancoBai

Servidor proxy Node.js que gerencia avatares conversacionais D-ID com voz ElevenLabs para o Banco bai.

**🌐 Demo Online**: [https://did-avatar-bancobai.onrender.com](https://did-avatar-bancobai.onrender.com)

---

## 📋 Funcionalidades

✅ Criação de avatares Premium+ (v3 Pro)  
✅ Integração com voz ElevenLabs (português PT)  
✅ Chat conversacional com GPT-4o  
✅ Interface web completa para gestão  
✅ WebRTC para streaming de vídeo + áudio  
✅ Sistema de consentimento D-ID  

---

## 🚀 Deploy Rápido (Recomendado)

### Opção 1: Render.com (100% Gratuito)

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy)

**Instruções completas**: Ver [DEPLOY.md](./DEPLOY.md)

**Resumo**:
1. Faz fork deste repositório
2. Cria conta em [render.com](https://render.com)
3. Conecta o repositório
4. Adiciona as variáveis de ambiente
5. Deploy automático em 2 minutos

---

## 💻 Instalação Local

```bash
# 1. Clonar repositório
git clone https://github.com/SEU-USUARIO/did-avatar-bancobai.git
cd did-avatar-bancobai

# 2. Instalar dependências
npm install

# 3. Configurar variáveis de ambiente
# Copia .env.example para .env e preenche as API keys

# 4. Iniciar servidor
npm start
# ou com hot-reload:
npm run dev
```

Acessa: **http://localhost:3000**

---

## 📁 Estrutura do Projeto

```
did-proxy/
├── server.js              # Servidor Express (proxy + rotas)
├── package.json           # Dependências e scripts
├── .env                   # Variáveis de ambiente (não commitar!)
├── render.yaml            # Configuração Render.com
├── DEPLOY.md              # Guia completo de deploy
└── public/
    ├── index.html         # Interface de criação de avatares
    └── agent.html         # Interface do agente conversacional
```

---

## 🔑 Variáveis de Ambiente

Cria um arquivo `.env` na raiz do projeto:


# Servidor
PORT=3000
```

---

## Endpoints disponíveis

| Método | Rota | Descrição |
|--------|------|-----------|
| GET | /status | Créditos da conta D-ID |
| GET | /avatars | Listar todos avatares |
| POST | /create-avatar | Criar avatar v3 Pro |
| GET | /avatar/:id | Status de um avatar |
| GET | /agents | Listar todos agentes |
| POST | /create-agent | Criar agente D-ID |
| GET | /agent/:id | Detalhes de um agente |
| POST | /agent/:id/chat | Enviar mensagem ao agente |
| DELETE | /agent/:id | Remover agente |
| ALL | /api/* | Proxy universal → api.d-id.com |

---

## Exemplos de uso

### Criar Avatar v3 Pro
```bash
curl -X POST http://localhost:3000/create-avatar \
  -H "Content-Type: application/json" \
  -d '{
    "source_url": "https://videos.viddynest.com/uploads/eM7sRRuiHB/Luena_Filda.mp4",
    "name": "Priscila BancoBai",
    "gender": "female"
  }'
```

### Criar Agente
```bash
curl -X POST http://localhost:3000/create-agent \
  -H "Content-Type: application/json" \
  -d '{
    "presenter_id": "v2_private_auth0_...",
    "name": "Assistente BancoBai",
    "system_prompt": "Você é um assistente virtual do BancoBai...",
    "language": "pt-PT",
    "voice_id": "pt-PT-RaquelNeural"
  }'
```

---

## 🌐 URLs Importantes

Após o deploy:

- **Interface de Criação**: `https://SEU-APP.onrender.com/`
- **Agente Conversacional**: `https://SEU-APP.onrender.com/agent.html`
- **API Status**: `https://SEU-APP.onrender.com/status`
- **Listar Agentes**: `https://SEU-APP.onrender.com/agents`

---

## 🔧 Tecnologias

- **Backend**: Node.js 18+ / Express 5
- **APIs**: D-ID + ElevenLabs + OpenAI
- **Frontend**: HTML5 + Vanilla JS
- **Streaming**: WebRTC
- **Deploy**: Render.com (gratuito)

---

## 📞 Suporte

**Documentação completa**: [DEPLOY.md](./DEPLOY.md)  
**Guia ElevenLabs**: [elevenlabs_implement.md](./elevenlabs_implement.md)

---

## 📄 Licença

ISC © BancoBai
