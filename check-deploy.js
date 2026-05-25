#!/usr/bin/env node

/**
 * Script de verificação pré-deploy
 * Valida que todas as configurações necessárias estão corretas
 */

require('dotenv').config();

const checks = {
  passed: [],
  failed: [],
  warnings: []
};

console.log('🔍 Verificando configuração para deploy...\n');

// ─── Check 1: Node.js version ───────────────────────────────────────────────
const nodeVersion = process.version;
const majorVersion = parseInt(nodeVersion.slice(1).split('.')[0]);

if (majorVersion >= 18) {
  checks.passed.push(`✅ Node.js ${nodeVersion} (>= 18 requerido)`);
} else {
  checks.failed.push(`❌ Node.js ${nodeVersion} é muito antigo. Requer >= 18.0.0`);
}

// ─── Check 2: Variáveis de ambiente obrigatórias ────────────────────────────
const requiredEnvVars = ['DID_API_KEY'];
const optionalEnvVars = ['ELEVENLABS_API_KEY', 'OPENAI_API_KEY'];

requiredEnvVars.forEach(varName => {
  if (process.env[varName]) {
    checks.passed.push(`✅ ${varName} configurado`);
  } else {
    checks.failed.push(`❌ ${varName} não encontrado no .env`);
  }
});

optionalEnvVars.forEach(varName => {
  if (process.env[varName]) {
    checks.passed.push(`✅ ${varName} configurado`);
  } else {
    checks.warnings.push(`⚠️  ${varName} não configurado (opcional)`);
  }
});

// ─── Check 3: Formato da DID_API_KEY ────────────────────────────────────────
if (process.env.DID_API_KEY) {
  const key = process.env.DID_API_KEY;
  if (key.includes(':')) {
    checks.passed.push('✅ DID_API_KEY tem formato correto (base64:secret)');
  } else {
    checks.warnings.push('⚠️  DID_API_KEY pode estar em formato incorreto (esperado: base64:secret)');
  }
}

// ─── Check 4: Arquivos necessários ──────────────────────────────────────────
const fs = require('fs');
const requiredFiles = [
  'server.js',
  'package.json',
  'public/index.html',
  'public/agent.html'
];

requiredFiles.forEach(file => {
  if (fs.existsSync(file)) {
    checks.passed.push(`✅ ${file} existe`);
  } else {
    checks.failed.push(`❌ ${file} não encontrado`);
  }
});

// ─── Check 5: package.json válido ───────────────────────────────────────────
try {
  const pkg = require('./package.json');
  if (pkg.scripts && pkg.scripts.start) {
    checks.passed.push('✅ Script "start" definido no package.json');
  } else {
    checks.failed.push('❌ Script "start" não encontrado no package.json');
  }
  
  if (pkg.engines && pkg.engines.node) {
    checks.passed.push(`✅ Versão Node.js especificada: ${pkg.engines.node}`);
  } else {
    checks.warnings.push('⚠️  Versão Node.js não especificada em package.json');
  }
} catch (err) {
  checks.failed.push('❌ package.json inválido ou não encontrado');
}

// ─── Check 6: .gitignore ────────────────────────────────────────────────────
if (fs.existsSync('.gitignore')) {
  const gitignore = fs.readFileSync('.gitignore', 'utf8');
  if (gitignore.includes('.env')) {
    checks.passed.push('✅ .env está no .gitignore');
  } else {
    checks.failed.push('❌ .env NÃO está no .gitignore (RISCO DE SEGURANÇA!)');
  }
  if (gitignore.includes('node_modules')) {
    checks.passed.push('✅ node_modules está no .gitignore');
  } else {
    checks.warnings.push('⚠️  node_modules não está no .gitignore');
  }
} else {
  checks.warnings.push('⚠️  .gitignore não encontrado');
}

// ─── Relatório Final ────────────────────────────────────────────────────────
console.log('\n📊 RELATÓRIO DE VERIFICAÇÃO\n');

if (checks.passed.length > 0) {
  console.log('✅ PASSOU:\n');
  checks.passed.forEach(msg => console.log(`   ${msg}`));
  console.log('');
}

if (checks.warnings.length > 0) {
  console.log('⚠️  AVISOS:\n');
  checks.warnings.forEach(msg => console.log(`   ${msg}`));
  console.log('');
}

if (checks.failed.length > 0) {
  console.log('❌ FALHOU:\n');
  checks.failed.forEach(msg => console.log(`   ${msg}`));
  console.log('');
}

// ─── Conclusão ──────────────────────────────────────────────────────────────
console.log('─'.repeat(60));

if (checks.failed.length === 0) {
  console.log('\n🎉 PRONTO PARA DEPLOY!\n');
  console.log('Próximos passos:');
  console.log('1. git add .');
  console.log('2. git commit -m "Preparar para deploy"');
  console.log('3. git push origin main');
  console.log('4. Conectar repositório no Render.com');
  console.log('\nVer DEPLOY.md para instruções completas.\n');
  process.exit(0);
} else {
  console.log('\n❌ CORRIGE OS ERROS ANTES DE FAZER DEPLOY\n');
  console.log(`${checks.failed.length} erro(s) encontrado(s).`);
  console.log('Ver mensagens acima para detalhes.\n');
  process.exit(1);
}
