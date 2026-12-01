const wppconnect = require('@wppconnect-team/wppconnect');
const admin = require('firebase-admin');
const express = require('express');
const cors = require('cors');
const axios = require('axios');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const FormData = require('form-data');
const { SESClient, SendEmailCommand } = require('@aws-sdk/client-ses');
const Stripe = require('stripe');
const { registerEmailCampaignRoutes } = require('./emailCampaigns');
require('dotenv').config({ path: path.join(__dirname, '.env') });

// Inicializar AWS SES
let sesClient = null;
if (process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY) {
  sesClient = new SESClient({
    region: process.env.AWS_SES_REGION || 'us-east-1',
    credentials: {
      accessKeyId: process.env.AWS_ACCESS_KEY_ID,
      secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY
    }
  });
  console.log('✅ AWS SES inicializado');
  console.log('   Região:', process.env.AWS_SES_REGION || 'us-east-1');
  console.log('   Email remetente:', process.env.AWS_SES_FROM_EMAIL || 'não configurado');
} else {
  console.log('⚠️ AWS SES não configurado - Configure AWS_ACCESS_KEY_ID e AWS_SECRET_ACCESS_KEY');
  console.log('   Verifique se o arquivo .env existe na pasta backend/');
  console.log('   Variáveis encontradas:', {
    AWS_ACCESS_KEY_ID: process.env.AWS_ACCESS_KEY_ID ? '✅' : '❌',
    AWS_SECRET_ACCESS_KEY: process.env.AWS_SECRET_ACCESS_KEY ? '✅' : '❌'
  });
}

const APP_ID = 'whatsapp-sales-agent';
/** Modelo predefinido para respostas do assistente no WhatsApp (janela grande vs gpt-3.5 8k). */
const DEFAULT_OPENAI_ASSISTANT_MODEL = 'gpt-4o-mini';

/** Pedido explícito de NF/comprovante: resposta fixa no WhatsApp (sem fluxo no chat). */
const DOCUMENT_REQUEST_REPLY_EMAIL = 'wplay.tv.breu@gmail.com';
const INVOICE_COMPROVANTE_REDIRECT_MESSAGE = `Comprovantes de Pagamentos e Notas Fiscais deverão ser solicitadas via e-mail: ${DOCUMENT_REQUEST_REPLY_EMAIL}`;

function detectInvoiceComprovanteDocumentRequest(text) {
  if (!text || typeof text !== 'string') return false;
  const raw = text.trim();
  if (!raw) return false;
  const t = raw
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');

  if (t.includes('nota fiscal')) return true;
  if (t.includes('nota fisc')) return true;
  if (t.includes('comprovante')) return true;
  if (/\b(nfe|nfc)\b/.test(t)) return true;
  if (/\bnf[s]?\b/.test(t)) return true;
  if (t.includes('segunda via')) return true;
  if (/\b2\s*a\s*via\b/.test(t)) return true;
  if (/\b2\s*via\b/.test(t)) return true;
  if (t.includes('comprovativo')) return true;
  if (
    t.includes('recibo') &&
    (t.includes('pag') || t.includes('compra') || t.includes('pedido') || t.includes('pix'))
  ) {
    return true;
  }
  if (
    /\bfatura\b/.test(t) &&
    (t.includes('nota') || t.includes('pag') || t.includes('compra') || t.includes('pedido'))
  ) {
    return true;
  }
  if (t.includes('invoice')) return true;
  if (t.includes('danfe')) return true;
  if (t.includes('xml da nota')) return true;
  if (t.includes('emitir') && t.includes('fiscal')) return true;
  return false;
}

console.log('🚀 Iniciando servidor WPPConnect + IA...');

// Inicializar Firebase Admin
let serviceAccount;

// Função para inicializar Firebase (chamada apenas quando necessário)
function initializeFirebase() {
  if (serviceAccount) {
    return; // Já inicializado
  }

  // Tentar carregar de arquivo (desenvolvimento local)
  const serviceAccountPath = path.join(__dirname, 'serviceAccountKey.json');
  if (fs.existsSync(serviceAccountPath)) {
    try {
      const serviceAccountFile = fs.readFileSync(serviceAccountPath, 'utf8');
      serviceAccount = JSON.parse(serviceAccountFile);
      console.log('✅ serviceAccountKey.json carregado do arquivo');
      return;
    } catch (error) {
      console.error('⚠️ Erro ao ler serviceAccountKey.json:', error.message);
      // Continuar para tentar variável de ambiente
    }
  }

  // Se não encontrar arquivo, tentar variável de ambiente (produção)
  if (process.env.SERVICE_ACCOUNT_KEY) {
    try {
      serviceAccount = JSON.parse(process.env.SERVICE_ACCOUNT_KEY);
      console.log('✅ serviceAccountKey carregado da variável de ambiente');
      return;
    } catch (parseError) {
      console.error('❌ Erro ao fazer parse da variável SERVICE_ACCOUNT_KEY:', parseError.message);
      throw new Error('Erro ao fazer parse da variável SERVICE_ACCOUNT_KEY');
    }
  }

  // Se chegou aqui, não encontrou nenhuma credencial
  console.error('❌ Erro: serviceAccountKey não encontrado!');
  console.log('📝 Para desenvolvimento local, baixe o arquivo do Firebase Console:');
  console.log('   1. Vá para: https://console.firebase.google.com');
  console.log('   2. Selecione seu projeto: ia-agente-b2f46');
  console.log('   3. Project Settings → Service Accounts');
  console.log('   4. "Generate New Private Key"');
  console.log('   5. Salve como: backend/serviceAccountKey.json');
  console.log('');
  console.log('📝 Para produção (Railway/Render), adicione a variável de ambiente:');
  console.log('   SERVICE_ACCOUNT_KEY = [conteúdo completo do JSON]');
  throw new Error('serviceAccountKey não encontrado');
}

// Inicializar Firebase (chamado apenas quando o servidor iniciar)
try {
  initializeFirebase();
  
  // IMPORTANTE: Forçar uso do banco secundário onde estão os dados do Firestore
  // NÃO usar a variável de ambiente que pode estar apontando para o banco default vazio
  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount),
    databaseURL: 'https://ia-agente-b2f46.firebaseio.com', // Banco secundário com dados
    storageBucket:
      process.env.FIREBASE_STORAGE_BUCKET ||
      process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET ||
      'ia-agente-b2f46.firebasestorage.app'
  });
  console.log('✅ Firebase Admin inicializado');
  console.log('   Storage bucket:', admin.app().options.storageBucket);
} catch (error) {
  console.error('❌ Erro ao inicializar Firebase:', error.message);
  console.log('⚠️ O servidor não pode iniciar sem as credenciais do Firebase.');
  console.log('   Configure SERVICE_ACCOUNT_KEY no Railway antes de fazer deploy.');
  // Não fazer exit durante o build, apenas logar o erro
  if (process.env.NODE_ENV === 'production' && !process.env.SERVICE_ACCOUNT_KEY) {
    console.error('❌ Deploy falhou: SERVICE_ACCOUNT_KEY não configurado no Railway');
    process.exit(1);
  }
}

const db = admin.database();
const firestore = admin.firestore();
const panelService = require('./services/panelService');
const masterPush = require('./masterPushNotifications');

/** Evita spam de push quando o token continua inválido (401 periódico + chamadas reais). */
let lastPanelBearerInvalidPushAt = 0;

function panelBearerInvalidNotifyCooldownMs() {
  const v = parseInt(process.env.PANEL_BEARER_INVALID_NOTIFY_COOLDOWN_MS || '3600000', 10);
  return Number.isFinite(v) && v >= 0 ? v : 3600000;
}

function panelBearerHealthIntervalMs() {
  const v = parseInt(process.env.PANEL_BEARER_HEALTHCHECK_INTERVAL_MS || '300000', 10);
  return Number.isFinite(v) && v >= 60000 ? v : 300000;
}

async function schedulePanelBearerInvalidNotify(reason) {
  const now = Date.now();
  const cd = panelBearerInvalidNotifyCooldownMs();
  if (lastPanelBearerInvalidPushAt && now - lastPanelBearerInvalidPushAt < cd) return;
  lastPanelBearerInvalidPushAt = now;
  try {
    await masterPush.notifyMastersPanelBearerInvalid({ reason: String(reason || '') });
  } catch (e) {
    console.warn('[PUSH] panel bearer invalid:', e.message);
  }
}

async function tickPanelBearerHealthCheck() {
  if (process.env.PANEL_BEARER_HEALTHCHECK === 'false') return;
  try {
    await panelService.tryProactivePanelTokenRefresh();
    const r = await panelService.probePanelBearerHealth();
    if (r.status === 'invalid') {
      const refreshed = await panelService.tryAutoRefreshPanelToken('healthcheck');
      if (refreshed) {
        const r2 = await panelService.probePanelBearerHealth();
        if (r2.status === 'valid') {
          lastPanelBearerInvalidPushAt = 0;
          console.log('✅ [panel-health] Token renovado automaticamente');
          return;
        }
      }
      console.warn('[panel-health] token inválido', r.source, r.detail || '');
      await schedulePanelBearerInvalidNotify(r.detail || r.source);
    } else if (r.status === 'valid') {
      lastPanelBearerInvalidPushAt = 0;
    }
  } catch (e) {
    console.warn('[panel-health]', e.message);
  }
}

/** Estado anterior de `status` por login TV (evita push duplicado). Chave: `${uid}/${loginId}`. */
const tvLoginPrevStatus = new Map();
const tvLoginWatchedUids = new Set();

async function attachTvLoginWatchersForUid(uid) {
  if (!uid || tvLoginWatchedUids.has(uid)) return;
  tvLoginWatchedUids.add(uid);
  const baseRef = db.ref(`users/data/${uid}/tv_logins`);
  try {
    const seed = await baseRef.once('value');
    if (seed.exists()) {
      seed.forEach((ch) => {
        tvLoginPrevStatus.set(`${uid}/${ch.key}`, (ch.val() && ch.val().status) || null);
      });
    }
  } catch (e) {
    console.warn('[PUSH] TV seed', uid, e.message);
  }

  baseRef.on('child_changed', (snap) => {
    const data = snap.val() || {};
    const key = `${uid}/${snap.key}`;
    const prev = tvLoginPrevStatus.get(key);
    const next = data.status;
    tvLoginPrevStatus.set(key, next);
    if (next === 'sold' && prev !== 'sold') {
      const planName = data.soldItemName || data.planName || '';
      const planKey = data.planKey || '';
      masterPush
        .notifyMastersTvLoginSold({
          sellerUserId: uid,
          planName: planName || 'TV/Wplay',
          planKey
        })
        .catch((err) => console.warn('[PUSH] tv sold notify:', err.message));
    }
  });

  baseRef.on('child_added', (snap) => {
    const data = snap.val() || {};
    const key = `${uid}/${snap.key}`;
    const already = tvLoginPrevStatus.has(key);
    tvLoginPrevStatus.set(key, data.status);
    if (!already && data.status === 'sold') {
      const planName = data.soldItemName || data.planName || '';
      const planKey = data.planKey || '';
      masterPush
        .notifyMastersTvLoginSold({
          sellerUserId: uid,
          planName: planName || 'TV/Wplay',
          planKey
        })
        .catch((err) => console.warn('[PUSH] tv sold notify (added):', err.message));
    }
  });

  baseRef.on('child_removed', (snap) => {
    tvLoginPrevStatus.delete(`${uid}/${snap.key}`);
  });
}

/**
 * Notifica masters quando qualquer `tv_logins/*` passa a `sold` (manual, agente ou Stripe),
 * ouvindo o Realtime Database no servidor.
 */
async function initTvLoginSoldPushWatchers() {
  let regSnap;
  try {
    regSnap = await db.ref('users/registered').once('value');
  } catch (e) {
    console.warn('[PUSH] TV watchers: users/registered', e.message);
    return;
  }
  if (!regSnap.exists()) return;
  const raw = regSnap.val() || {};
  const uids = [];
  Object.values(raw).forEach((u) => {
    if (u && typeof u.uid === 'string' && u.uid) uids.push(u.uid);
  });
  const unique = [...new Set(uids)];
  for (const uid of unique) {
    await attachTvLoginWatchersForUid(uid);
  }
  try {
    const dataSnap = await db.ref('users/data').once('value');
    if (dataSnap.exists()) {
      dataSnap.forEach((userSnap) => {
        const uid = userSnap.key;
        const v = userSnap.val();
        if (v && v.tv_logins && typeof v.tv_logins === 'object' && !tvLoginWatchedUids.has(uid)) {
          attachTvLoginWatchersForUid(uid).catch((e) =>
            console.warn('[PUSH] TV watcher fallback users/data', uid, e.message)
          );
        }
      });
    }
  } catch (e) {
    console.warn('[PUSH] TV watchers fallback users/data', e.message);
  }
  db.ref('users/registered').on('child_added', (snap) => {
    const u = snap.val();
    const uid = u && typeof u.uid === 'string' ? u.uid : '';
    if (!uid) return;
    attachTvLoginWatchersForUid(uid).catch((e) =>
      console.warn('[PUSH] TV watcher novo vendedor', uid, e.message)
    );
  });
  console.log(`📺 [PUSH] watchers tv_logins→sold: ${unique.length} vendedor(es) inicial(is)`);
}

/** Cooldown entre testes automáticos por conversa (evita spam à API do painel). */
const PANEL_TEST_AUTO_COOLDOWN_MS = 75_000;
const panelTestAutoLastByChat = new Map();

const PANEL_TEST_QUOTA_SUBPATH = 'panel_test_quotas';
const DEFAULT_PANEL_FOLLOWUP_MSG_PT =
  'Olá! Tudo bem com o teste? Conseguiu usar normalmente?\n\nSe quiser seguir com a adesão do plano, diga por aqui que eu te ajudo no próximo passo. 😊';

const PANEL_TEST_LIMIT_CLIENT_PT =
  'Disponibilizamos apenas um teste por cliente. Se precisar de ajuda adicional, fale com o suporte.';

function panelTestQuotaUtcYyyyMmDd(d = new Date()) {
  return d.toISOString().slice(0, 10);
}

function panelTestCustomerDigits(s) {
  return String(s || '').replace(/\D/g, '');
}

/** Máx. 1 teste por cliente (chave = dígitos) por dia civil UTC. */
async function assertPanelTestDailyQuota(ownerUserId, customerDigits) {
  const d = panelTestCustomerDigits(customerDigits);
  if (d.length < 8) return;
  const key = `${d}_${panelTestQuotaUtcYyyyMmDd()}`;
  const snap = await db.ref(`users/data/${ownerUserId}/${PANEL_TEST_QUOTA_SUBPATH}/${key}`).once('value');
  if (snap.exists() && Number(snap.val()) >= 1) {
    const err = new Error('PANEL_TEST_QUOTA_EXCEEDED');
    err.code = 'PANEL_TEST_DAILY_LIMIT';
    err.publicMessage = PANEL_TEST_LIMIT_CLIENT_PT;
    throw err;
  }
}

async function markPanelTestDailyQuota(ownerUserId, customerDigits) {
  const d = panelTestCustomerDigits(customerDigits);
  if (d.length < 8) return;
  const key = `${d}_${panelTestQuotaUtcYyyyMmDd()}`;
  await db.ref(`users/data/${ownerUserId}/${PANEL_TEST_QUOTA_SUBPATH}/${key}`).set(1);
}

async function enqueuePanelTestFollowUp(ownerUserId, targetJid, messageText) {
  if (!ownerUserId || !targetJid) return;
  const dueAt = Date.now() + 60 * 60 * 1000;
  await db.ref(`users/data/${ownerUserId}/panel_test_follow_up_queue`).push({
    dueAt,
    targetJid: String(targetJid),
    sent: false,
    createdAt: new Date().toISOString(),
    messageText: String(messageText || DEFAULT_PANEL_FOLLOWUP_MSG_PT)
  });
}

const app = express();

function isCorsOriginAllowed(origin) {
  if (!origin) return true;
  const exact = new Set([
    'http://localhost:3000',
    'http://localhost:3001',
    'https://ia-agente.vercel.app',
    'https://www.dadosia.com.br',
    'https://dadosia.com.br'
  ]);
  if (exact.has(origin)) return true;
  try {
    const host = new URL(origin).hostname.toLowerCase();
    if (host === 'dadosia.com.br' || host.endsWith('.dadosia.com.br')) return true;
    if (host.endsWith('.vercel.app')) return true;
  } catch (_) {
    /* ignore */
  }
  const extra = String(process.env.CORS_EXTRA_ORIGINS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return extra.includes(origin);
}

app.use(
  cors({
    origin(origin, callback) {
      if (isCorsOriginAllowed(origin)) return callback(null, true);
      console.warn('[CORS] origem bloqueada:', origin || '(sem Origin)');
      return callback(null, false);
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With']
  })
);

const ENABLE_ASAAS_LEGACY = process.env.ENABLE_ASAAS_LEGACY === 'true';

/** URL pública do API (Railway, etc.) — usada no link curto de pagamento. */
function getPublicServerBaseUrl() {
  return String(process.env.PUBLIC_SERVER_URL || process.env.BACKEND_URL || '').replace(/\/$/, '');
}

const PAY_REDIRECT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Gera URL curta tipo https://api.../p/a1b2c3d4e5f6g7h8 que redireciona ao Stripe.
 * Sem PUBLIC_SERVER_URL/BACKEND_URL, devolve o URL longo original.
 */
async function createShortPaymentUrl(targetUrl, { userId, orderId } = {}) {
  if (!targetUrl || typeof targetUrl !== 'string' || !/^https?:\/\//i.test(targetUrl)) {
    return targetUrl;
  }
  const base = getPublicServerBaseUrl();
  if (!base) {
    console.warn('⚠️ [PAY] Defina PUBLIC_SERVER_URL ou BACKEND_URL para link curto de pagamento no WhatsApp.');
    return targetUrl;
  }
  const token = crypto.randomBytes(8).toString('hex');
  const now = Date.now();
  await db.ref(`pay_redirects/${token}`).set({
    targetUrl,
    userId: userId || null,
    orderId: orderId || null,
    createdAt: new Date().toISOString(),
    expiresAt: now + PAY_REDIRECT_TTL_MS
  });
  return `${base}/p/${token}`;
}

// Redirecionamento curto → Stripe (abre no browser do cliente)
app.get('/p/:token', async (req, res) => {
  try {
    const { token } = req.params;
    if (!/^[a-f0-9]{16}$/i.test(token)) {
      return res.status(400).type('text').send('Link inválido.');
    }
    const snap = await db.ref(`pay_redirects/${token.toLowerCase()}`).once('value');
    const row = snap.val();
    if (!row?.targetUrl) {
      return res.status(404).type('text').send('Link não encontrado ou já utilizado.');
    }
    if (row.expiresAt && Date.now() > row.expiresAt) {
      return res.status(410).type('text').send('Este link expirou. Peça um novo ao vendedor.');
    }
    return res.redirect(302, row.targetUrl);
  } catch (e) {
    console.error('❌ [PAY] redirect /p/:', e.message);
    return res.status(500).type('text').send('Erro ao abrir o link.');
  }
});

// Stripe Webhook (precisa de body raw)
app.post('/api/stripe/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  try {
    const signature = req.headers['stripe-signature'];
    const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
    if (!webhookSecret) {
      return res.status(400).send('STRIPE_WEBHOOK_SECRET não configurado');
    }

    const stripe = new Stripe(process.env.STRIPE_API_KEY || 'dummy', { apiVersion: '2023-10-16' });
    let event;
    try {
      event = stripe.webhooks.constructEvent(req.body, signature, webhookSecret);
    } catch (err) {
      console.error('❌ Stripe webhook signature inválida:', err.message);
      return res.status(400).send(`Webhook Error: ${err.message}`);
    }

    if (event.type === 'checkout.session.completed') {
      const session = event.data.object;
      const userId = session.metadata?.userId;
      const orderId = session.metadata?.orderId;
      const isSubscription = session.mode === 'subscription';
      const nowIso = new Date().toISOString();

      if (userId && orderId) {
        const orderRef = db.ref(`orders/${userId}/${orderId}`);
        await orderRef.update({
          status: 'paid',
          paidAt: nowIso,
          paymentProvider: 'stripe'
        });
        const paidOrderSnap = await orderRef.once('value');
        const paidOrderData = paidOrderSnap.val() || {};
        if (!isSubscription) {
          await deliverTvLoginsForPaidOrder(userId, orderId, paidOrderData);
        }
        console.log('✅ Pedido atualizado via Stripe webhook:', { userId, orderId });
      }

      if (isSubscription && userId && session.subscription) {
        const subscriptionsRef = db.ref(`subscriptions/${userId}`);
        const subscriptionsSnapshot = await subscriptionsRef.once('value');
        let subscriptionKey = null;
        let subscriptionData = null;

        if (subscriptionsSnapshot.exists()) {
          subscriptionsSnapshot.forEach((sub) => {
            const subVal = sub.val();
            if (
              subVal.stripeSessionId === session.id ||
              subVal.stripeSubscriptionId === session.subscription
            ) {
              subscriptionKey = sub.key;
              subscriptionData = subVal;
            }
          });
        }

        if (!subscriptionKey && session.metadata?.subscriptionKey) {
          const sk = String(session.metadata.subscriptionKey);
          const snap = await db.ref(`subscriptions/${userId}/${sk}`).once('value');
          if (snap.exists()) {
            subscriptionKey = sk;
            subscriptionData = snap.val();
          }
        }

        if (subscriptionKey && subscriptionData) {
          await db.ref(`subscriptions/${userId}/${subscriptionKey}`).update({
            status: 'active',
            stripeSubscriptionId: session.subscription,
            lastPaymentDate: nowIso,
            updatedAt: nowIso
          });

          const now = new Date();
          const isYearly = subscriptionData.cycle === 'YEARLY';
          const nextDueDate = new Date(now);
          nextDueDate.setDate(nextDueDate.getDate() + (isYearly ? 365 : 30));

          await db.ref(`users/data/${userId}/activePlan`).set({
            planId: subscriptionData.planId || session.metadata?.planId || null,
            planName: subscriptionData.planName || session.metadata?.planName || 'Plano',
            status: 'active',
            startDate: nowIso,
            nextDueDate: nextDueDate.toISOString(),
            subscriptionId: session.subscription,
            stripeSubscriptionId: session.subscription,
            paymentProvider: 'stripe',
            limits: subscriptionData.limits || {},
            updatedAt: nowIso
          });
          console.log('✅ Assinatura Stripe ativada via webhook:', { userId, subscriptionKey });

          const freshSubSnap = await db.ref(`subscriptions/${userId}/${subscriptionKey}`).once('value');
          const freshSub = freshSubSnap.val() || subscriptionData;
          const tvLine =
            freshSub?.tvLoginProduct && normalizePlanKey(freshSub.tvPlanKey || '')
              ? freshSub
              : (Array.isArray(freshSub?.items)
                  ? freshSub.items.find(
                      (l) => l?.tvLoginProduct && normalizePlanKey(l.tvPlanKey || '')
                    )
                  : null);
          if (tvLine && session.subscription) {
            await handleTvSubscriptionStripeInvoice({
              buyerUserId: userId,
              subscriptionKey,
              subData: {
                ...freshSub,
                tvLoginProduct: true,
                tvPlanKey: freshSub.tvPlanKey || tvLine.tvPlanKey,
                stripeSubscriptionId: session.subscription
              },
              invoice: {
                billing_reason: 'subscription_create',
                subscription: session.subscription
              }
            });
          }
        } else {
          console.log('⚠️ Assinatura Stripe não encontrada para sessão:', session.id);
        }
      }
    } else if (event.type === 'invoice.payment_succeeded' || event.type === 'invoice.payment_failed') {
      const invoice = event.data.object;
      const stripeSubscriptionId = invoice.subscription;
      if (stripeSubscriptionId) {
        const allSubscriptionsSnapshot = await db.ref('subscriptions').once('value');
        let targetUserId = null;
        let targetSubKey = null;
        let targetSubData = null;

        if (allSubscriptionsSnapshot.exists()) {
          allSubscriptionsSnapshot.forEach((userSubs) => {
            userSubs.forEach((sub) => {
              const subVal = sub.val();
              if (subVal?.stripeSubscriptionId === stripeSubscriptionId) {
                targetUserId = userSubs.key;
                targetSubKey = sub.key;
                targetSubData = subVal;
              }
            });
          });
        }

        if (!targetSubKey && stripeSubscriptionId) {
          try {
            const stripeKey = process.env.STRIPE_API_KEY;
            if (stripeKey) {
              const stripeClient = new Stripe(stripeKey, { apiVersion: '2023-10-16' });
              const stripeSub = await stripeClient.subscriptions.retrieve(String(stripeSubscriptionId));
              const metaKey = stripeSub.metadata?.subscriptionKey;
              const metaUserId = stripeSub.metadata?.userId || stripeSub.metadata?.sellerUserId;
              if (metaKey && metaUserId) {
                const snap = await db.ref(`subscriptions/${metaUserId}/${metaKey}`).once('value');
                if (snap.exists()) {
                  targetUserId = metaUserId;
                  targetSubKey = metaKey;
                  targetSubData = snap.val();
                  await db.ref(`subscriptions/${metaUserId}/${metaKey}`).update({
                    stripeSubscriptionId: stripeSubscriptionId,
                    updatedAt: new Date().toISOString()
                  });
                }
              }
            }
          } catch (metaErr) {
            console.warn('⚠️ [Stripe] Fallback metadata assinatura:', metaErr.message);
          }
        }

        if (targetUserId && targetSubKey) {
          const paid = event.type === 'invoice.payment_succeeded';
          const nowIso = new Date().toISOString();
          const periodEndUnix = invoice.lines?.data?.[0]?.period?.end || null;
          const nextDueDate = periodEndUnix ? new Date(periodEndUnix * 1000).toISOString() : null;

          await db.ref(`subscriptions/${targetUserId}/${targetSubKey}`).update({
            status: paid ? 'active' : 'past_due',
            lastPayment: invoice.payment_intent || invoice.id,
            ...(paid ? { lastPaymentDate: nowIso } : {}),
            ...(nextDueDate ? { nextDueDate } : {}),
            updatedAt: nowIso
          });

          if (paid) {
            const activePlanRef = db.ref(`users/data/${targetUserId}/activePlan`);
            const activePlanSnapshot = await activePlanRef.once('value');
            const existingPlan = activePlanSnapshot.val() || {};
            await activePlanRef.update({
              status: 'active',
              paymentProvider: 'stripe',
              subscriptionId: stripeSubscriptionId,
              stripeSubscriptionId: stripeSubscriptionId,
              planId: existingPlan.planId || targetSubData?.planId || null,
              planName: existingPlan.planName || targetSubData?.planName || 'Plano',
              ...(nextDueDate ? { nextDueDate } : {}),
              updatedAt: nowIso
            });

            await handleTvSubscriptionStripeInvoice({
              buyerUserId: targetUserId,
              subscriptionKey: targetSubKey,
              subData: targetSubData,
              invoice
            });
          }

          console.log(`✅ Webhook Stripe ${event.type} processado:`, {
            userId: targetUserId,
            subscriptionKey: targetSubKey
          });
        } else {
          console.log('⚠️ Assinatura Stripe não encontrada para invoice:', stripeSubscriptionId);
        }
      }
    } else if (event.type === 'customer.subscription.deleted') {
      const subscription = event.data.object;
      const stripeSubscriptionId = subscription.id;
      const allSubscriptionsSnapshot = await db.ref('subscriptions').once('value');
      let targetUserId = null;
      let targetSubKey = null;

      if (allSubscriptionsSnapshot.exists()) {
        allSubscriptionsSnapshot.forEach((userSubs) => {
          userSubs.forEach((sub) => {
            const subVal = sub.val();
            if (subVal?.stripeSubscriptionId === stripeSubscriptionId) {
              targetUserId = userSubs.key;
              targetSubKey = sub.key;
            }
          });
        });
      }

      if (targetUserId && targetSubKey) {
        const nowIso = new Date().toISOString();
        await db.ref(`subscriptions/${targetUserId}/${targetSubKey}`).update({
          status: 'cancelled',
          updatedAt: nowIso
        });

        const activePlanRef = db.ref(`users/data/${targetUserId}/activePlan`);
        const activePlanSnapshot = await activePlanRef.once('value');
        const activePlan = activePlanSnapshot.val();
        if (activePlan && (activePlan.stripeSubscriptionId === stripeSubscriptionId || activePlan.subscriptionId === stripeSubscriptionId)) {
          await activePlanRef.update({
            status: 'cancelled',
            updatedAt: nowIso
          });
        }
        console.log('✅ Cancelamento de assinatura Stripe processado:', { targetUserId, targetSubKey });
      }
    } else if (event.type === 'checkout.session.expired') {
      const session = event.data.object;
      const userId = session.metadata?.userId;
      const orderId = session.metadata?.orderId;
      if (userId && orderId) {
        await releaseTvReservationsForOrder(userId, orderId);
        await db.ref(`orders/${userId}/${orderId}`).update({
          status: 'checkout_expired',
          updatedAt: new Date().toISOString()
        });
        console.log('✅ Checkout expirado — reservas TV liberadas:', { userId, orderId });
      }
    }

    return res.json({ received: true });
  } catch (error) {
    console.error('❌ Erro no webhook Stripe:', error);
    return res.status(500).send('Erro interno');
  }
});

app.use(express.json({ limit: '25mb' }));
app.use(express.urlencoded({ extended: true, limit: '25mb' }));

panelService.setTokenExpiredNotifier(() => {
  console.error(
    '🔐 [PANEL API] TOKEN_EXPIRED — atualize no Firestore: coleção configs, documento api_panel, campo bearer_token'
  );
  schedulePanelBearerInvalidNotify('api_401').catch(() => {});
});

// Armazenar clientes WPPConnect ativos
const activeClients = new Map();

/** Processa follow-ups agendados (1h) para sessões WhatsApp ativas. */
async function processPanelTestFollowUpQueueTick() {
  for (const ownerId of [...activeClients.keys()]) {
    const client = activeClients.get(ownerId);
    if (!client) continue;
    let snap;
    try {
      snap = await db.ref(`users/data/${ownerId}/panel_test_follow_up_queue`).once('value');
    } catch (_) {
      continue;
    }
    if (!snap.exists()) continue;
    const jobs = snap.val();
    const now = Date.now();
    for (const [jobId, job] of Object.entries(jobs)) {
      if (!job || job.sent) continue;
      const due = Number(job.dueAt);
      if (!Number.isFinite(due) || due > now) continue;
      const jid = String(job.targetJid || '');
      const txt = String(job.messageText || DEFAULT_PANEL_FOLLOWUP_MSG_PT);
      if (!jid) continue;
      try {
        const finalText = await replaceTemplateVariables(txt, ownerId, jid);
        await client.sendText(jid, finalText);
        await db.ref(`users/data/${ownerId}/panel_test_follow_up_queue/${jobId}`).update({
          sent: true,
          sentAt: new Date().toISOString()
        });
      } catch (e) {
        console.error(`❌ [panel-followup] ${ownerId} ${jobId}:`, e.message);
      }
    }
  }
}
/** Uma fila de checkout Stripe por conversa — evita corrida / webhook duplicado a reservar estoque duas vezes. */
const stripeCheckoutQueues = new Map();
/** Evita dois wppconnect.create em paralelo para o mesmo user (mesmo userDataDir → "browser already running") */
const wppSessionCreationInFlight = new Map();
const wppHealthCheckIntervals = new Map();
/** Fallback: poll de não-lidas quando onMessage falha após reload do WhatsApp Web. */
const wppUnreadPollIntervals = new Map();
/** Dedup de messageId entre onMessage / onAnyMessage / poll. */
const wppHandledMessageIds = new Map();
/** Último chat.t processado por user → chatId (para não depender de unreadCount) */
const wppLastSeenChatT = new Map();
/** Evita duas réplicas a criar a mesma sessão em paralelo (log por arranque). */
if (process.env.RAILWAY_REPLICA_ID) {
  console.log(`🚂 [WPP] Railway replica: ${process.env.RAILWAY_REPLICA_ID} — use 1 réplica no serviço WhatsApp`);
}
/** Chave sanitizada do wid da linha WhatsApp atual (histórico separado por número conectado) */
const wppConnectedLineByUser = new Map();
/** WID serializado da última linha amarrada (detecta troca de número sem desligar pela app) */
const wppBoundWidByUser = new Map();

// ============================================
// FUNÇÕES AUXILIARES
// ============================================

/** Só um launch de browser em todo o processo (Railway: evita EAGAIN por excesso de processos). */
let wppGlobalLaunchMutex = Promise.resolve();

function withWppGlobalLaunchLock(fn) {
  const run = wppGlobalLaunchMutex.then(() => fn());
  wppGlobalLaunchMutex = run.catch(() => {}).then(() => undefined);
  return run;
}

const WPP_CHROMIUM_CANDIDATE_PATHS = [
  process.env.PUPPETEER_EXECUTABLE_PATH,
  process.env.CHROME_BIN,
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/google-chrome'
].filter(Boolean);

/** Chromium do sistema (Docker/Railway) em vez do cache Puppeteer — mais estável e menos processos. */
function resolveChromiumExecutablePath() {
  for (const p of WPP_CHROMIUM_CANDIDATE_PATHS) {
    const resolved = path.resolve(String(p).trim());
    try {
      if (fs.existsSync(resolved)) {
        console.log(`🌐 [WPP] Chromium: ${resolved}`);
        return resolved;
      }
    } catch (_) {
      /* ignore */
    }
  }
  console.warn(
    '⚠️ [WPP] Chromium do sistema não encontrado — Puppeteer usará cache (~/.cache/puppeteer). ' +
      'No Railway, use a imagem Docker com pacote chromium.'
  );
  return undefined;
}

function isPuppeteerSpawnEagain(err) {
  const m = String(err?.message || err || '');
  return m.includes('EAGAIN') || m.includes('Resource temporarily unavailable');
}

function isPuppeteerTargetCrashed(err) {
  const m = String(err?.message || err || '').toLowerCase();
  return m.includes('target crashed') || m.includes('target closed') || m.includes('session closed');
}

function getWppPuppeteerChromeArgs() {
  const args = [
    '--no-sandbox',
    '--disable-setuid-sandbox',
    '--disable-dev-shm-usage',
    '--disable-accelerated-2d-canvas',
    '--no-first-run',
    '--no-zygote',
    '--disable-gpu',
    '--disable-software-rasterizer',
    '--disable-dev-profile',
    '--disable-features=IsolateOrigins,site-per-process',
    '--disable-site-isolation-trials',
    '--disable-web-security',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-sync',
    '--metrics-recording-only',
    '--mute-audio',
    '--disable-gpu-sandbox',
    '--disable-breakpad',
    '--disable-crash-reporter',
    '--disable-crashpad',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--disable-features=TranslateUI',
    '--disable-ipc-flooding-protection',
    '--renderer-process-limit=1',
    '--in-process-gpu'
  ];
  if (process.env.WPP_CHROME_SINGLE_PROCESS === 'true') {
    args.push('--single-process');
  }
  return args;
}

/** Pasta base dos tokens WPPConnect (volume persistente no Railway: ex. /data/wpp-tokens) */
function getWppTokensBase() {
  const raw = (process.env.WPP_TOKENS_BASE || process.env.WPP_FOLDER_TOKEN || '/tokens').trim();
  return path.resolve(raw);
}

function getWppChromeProfileDir(userId) {
  return path.join(getWppTokensBase(), `chrome_profile_${userId}`);
}

/** ms a partir de env; permite 0 (ex.: WPP_AUTO_CLOSE_MS=0). */
function parseEnvMs(key, defaultMs) {
  const v = process.env[key];
  if (v === undefined || v === '') return defaultMs;
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? Math.max(0, n) : defaultMs;
}

/**
 * Tempo máximo com QR à espera de leitura antes do WPPConnect fechar o browser.
 * Valores muito baixos (ex. 70s) fazem falhar quem demora a abrir o painel após deploy.
 * WPP_AUTO_CLOSE_MS=0 desliga o timer (QR não expira por tempo no servidor).
 */
function getWppAutoCloseMs() {
  const DEFAULT_MS = 900000; // 15 min (só enquanto espera QR)
  const d = parseEnvMs('WPP_AUTO_CLOSE_MS', DEFAULT_MS);
  if (d === 0) return 0;
  const MIN_MS = 300000; // 5 min — 180s era curto demais após deploy
  if (d < MIN_MS) {
    console.warn(
      `⚠️ [WPP] WPP_AUTO_CLOSE_MS=${d} é curto demais; a usar ${MIN_MS} ms (mínimo). Para desligar: WPP_AUTO_CLOSE_MS=0`
    );
    return MIN_MS;
  }
  return d;
}

/** Com tokens no disco ou no Firebase, não aplicar timer de QR (evita autoclose após já logado). */
async function resolveWppAutoCloseMs(userId, tokenDir) {
  const configured = getWppAutoCloseMs();
  if (configured === 0) return 0;
  try {
    if (fs.existsSync(tokenDir)) {
      const files = fs.readdirSync(tokenDir);
      if (files.length > 0) {
        console.log('📱 [WPP] autoClose=0 (sessão em disco — sem timer de QR)');
        return 0;
      }
    }
  } catch (_) {
    /* ignore */
  }
  try {
    const snap = await db.ref(`whatsapp_sessions/${userId}/sessionToken`).once('value');
    const tok = snap.val();
    if (tok && String(tok).length > 20) {
      console.log('📱 [WPP] autoClose=0 (token Firebase — sem timer de QR)');
      return 0;
    }
  } catch (_) {
    /* ignore */
  }
  return configured;
}

const wppLastAutoReconnectAt = new Map();
const wppHealthFailStreak = new Map();
/** Timestamp em que a sessão ficou connected (evita healthcheck fechar durante SYNCING/PAIRING). */
const wppConnectedAtByUser = new Map();
/** Fecho iniciado pelo servidor (disconnect API, healthcheck, deploy) — ignorar browserClose espúrio. */
const wppClosingIntentionally = new Set();

function canAutoReconnectWpp(userId) {
  const cd = parseEnvMs('WPP_RECONNECT_COOLDOWN_MS', 300000);
  const last = wppLastAutoReconnectAt.get(userId) || 0;
  if (Date.now() - last < cd) {
    console.log(`⏳ [WPP] Reconexão automática em cooldown (${userId.slice(0, 8)}…)`);
    return false;
  }
  wppLastAutoReconnectAt.set(userId, Date.now());
  return true;
}

/** Ficheiros de lock / estado do Chrome em qualquer profundidade (órfãos após deploy). */
const CHROME_LOCK_FILE_NAMES = new Set([
  'SingletonLock',
  'SingletonCookie',
  'SingletonSocket',
  'lockfile',
  'DevToolsActivePort'
]);

/** Remove locks do Chrome em todo o userDataDir (recursivo). */
function cleanChromiumSingletonArtifacts(profileDir) {
  if (!profileDir || !fs.existsSync(profileDir)) return;
  function walk(dir) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (e) {
      return;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else if (CHROME_LOCK_FILE_NAMES.has(ent.name)) {
        try {
          fs.rmSync(full, { force: true });
          console.log(`🧹 [WPP] Removido: ${path.relative(profileDir, full)}`);
        } catch (e) {
          console.warn(`⚠️ [WPP] Não foi possível remover ${full}:`, e.message);
        }
      }
    }
  }
  walk(profileDir);
}

/**
 * Após falhas com "outro computador", apagar o perfil Chrome e recriar pasta vazia.
 * Por defeito ATIVO no Railway (RAILWAY_ENVIRONMENT). Desligar: WPP_RESET_CHROME_PROFILE_ON_LOCK=false
 */
function shouldNuclearResetChromeProfile() {
  if (process.env.WPP_RESET_CHROME_PROFILE_ON_LOCK === 'false') return false;
  if (process.env.WPP_RESET_CHROME_PROFILE_ON_LOCK === 'true') return true;
  return !!process.env.RAILWAY_ENVIRONMENT;
}

/** Tokens WPPConnect em disco (pasta user_${userId} no WPP_TOKENS_BASE). */
function hasWppFileTokens(userId) {
  if (!userId) return false;
  try {
    const dir = path.join(getWppTokensBase(), `user_${userId}`);
    if (!fs.existsSync(dir)) return false;
    const files = fs.readdirSync(dir);
    return files.some((f) => f && !f.startsWith('.'));
  } catch (_) {
    return false;
  }
}

/** Motivos em que vale restaurar do disco sem novo QR (se o token ainda for válido). */
const WPP_RECOVERABLE_DISCONNECT_REASONS = new Set([
  '',
  'browserClose',
  'browser_stale',
  'deploy_cleanup'
]);

/**
 * Após deploy, restaurar sessão se estava ligado OU há tokens no volume mas o Firebase
 * ficou em qrcode/error/disconnected recuperável (evita "só QR" sem tentar restaurar primeiro).
 */
function shouldRestoreWhatsAppSessionOnStartup(session, userId) {
  if (!session || typeof session !== 'object') return false;
  if (session.needsRelink) return false;
  const reason = String(session.disconnectReason || '').trim();
  if (reason === 'manual') return false;
  if (['UNPAIRED', 'CONFLICT', 'UNLAUNCHED', 'disconnectedMobile', 'qrReadFail'].includes(reason)) {
    return false;
  }
  if (session.status === 'connected') return true;
  if (!hasWppFileTokens(userId)) return false;
  if (session.status === 'disconnected') {
    return WPP_RECOVERABLE_DISCONNECT_REASONS.has(reason);
  }
  return true;
}

function isWppInHealthcheckGrace(userId) {
  const at = wppConnectedAtByUser.get(userId);
  if (!at) return false;
  const grace = parseEnvMs('WPP_HEALTHCHECK_GRACE_MS', 900000);
  return Date.now() - at < grace;
}

/** OPENING/PAIRING/CONNECTED contam como saudável — isConnected() falha durante sync inicial. */
async function isWppClientHealthy(client) {
  if (!client) return false;
  try {
    if (typeof client.getConnectionState === 'function') {
      const st = await client.getConnectionState();
      if (st === 'CONNECTED' || st === 'OPENING' || st === 'PAIRING') return true;
      if (st === 'CONFLICT' || st === 'UNLAUNCHED' || st === 'TIMEOUT') return false;
    }
    if (typeof client.isConnected === 'function') {
      return await client.isConnected();
    }
  } catch (_) {
    return false;
  }
  return false;
}

function scheduleWppRecoverAfterBrowserClose(userId) {
  if (wppClosingIntentionally.has(userId)) return;
  if (wppSessionCreationInFlight.has(userId) || activeClients.has(userId)) return;
  if (!hasWppFileTokens(userId)) return;
  if (!canAutoReconnectWpp(userId)) return;
  console.log(`🔄 [WPP] browserClose inesperado — a restaurar sessão em 8s (${userId.slice(0, 8)}…)`);
  setTimeout(() => {
    if (activeClients.has(userId)) return;
    createSession(userId).catch((e) =>
      console.error(`❌ [WPP] Falha ao restaurar após browserClose (${userId.slice(0, 8)}…):`, e.message)
    );
  }, 8000);
}

function clearWppUnreadPoll(userId) {
  const pollId = wppUnreadPollIntervals.get(userId);
  if (pollId) {
    clearInterval(pollId);
    wppUnreadPollIntervals.delete(userId);
  }
}

function clearWppHealthCheck(userId) {
  const id = wppHealthCheckIntervals.get(userId);
  if (id) {
    clearInterval(id);
    wppHealthCheckIntervals.delete(userId);
  }
  // NÃO limpar o poll de mensagens aqui — era isso que matava o auto-reply
  // (attach inicia o poll, depois clearWppHealthCheck no create apagava o interval)
}

function getWppMessageDedupeKey(message) {
  if (!message) return '';
  const id = message.id;
  if (typeof id === 'string' && id.trim()) return id.trim();
  if (id && typeof id === 'object') {
    if (id._serialized) return String(id._serialized);
    if (id.id != null) {
      return `${id.fromMe ? 1 : 0}:${id.remote || message.from || ''}:${id.id}`;
    }
  }
  const body = String(message.body || message.content || '').slice(0, 80);
  const t = message.t || message.timestamp || '';
  return `${message.from || ''}|${t}|${body}`;
}

function claimWppMessageForProcessing(userId, message) {
  const key = getWppMessageDedupeKey(message);
  if (!key) return true;
  let set = wppHandledMessageIds.get(userId);
  if (!set) {
    set = new Set();
    wppHandledMessageIds.set(userId, set);
  }
  if (set.has(key)) return false;
  set.add(key);
  if (set.size > 800) {
    const drop = [...set].slice(0, set.size - 500);
    drop.forEach((k) => set.delete(k));
  }
  return true;
}

function releaseWppMessageClaim(userId, message) {
  const key = getWppMessageDedupeKey(message);
  if (!key) return;
  const set = wppHandledMessageIds.get(userId);
  if (set) set.delete(key);
}

function normalizeWppIncomingMessage(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const from =
    raw.from ||
    raw.chatId ||
    (raw.id && typeof raw.id === 'object' ? raw.id.remote : null) ||
    '';
  if (!from) return null;
  const isFromMe =
    raw.isFromMe === true ||
    raw.fromMe === true ||
    (raw.id && typeof raw.id === 'object' && raw.id.fromMe === true) ||
    raw.self === 'out';
  return {
    ...raw,
    from: String(from),
    to: raw.to || '',
    body: raw.body != null ? String(raw.body) : raw.content != null ? String(raw.content) : '',
    type: raw.type || 'chat',
    isFromMe: !!isFromMe,
    isGroupMsg: !!raw.isGroupMsg || String(from).includes('@g.us'),
    id: raw.id?._serialized || raw.id || raw.messageId || '',
    pushName: raw.pushName || raw.notifyName || null,
    notifyName: raw.notifyName || null
  };
}

/**
 * getMessages/WAPI falha em chats @lid na WA Web atual.
 * Lê via várias APIs do WA-JS / Store no browser.
 */
async function fetchChatMessagesViaWppJs(client, chatId, count = 12, opts = {}) {
  // allowOpen=false no poll/debug: openChat marca vistos azuis sem responder
  const allowOpen = opts.allowOpen === true;
  const page = client?.page || client?.pupPage;
  if (!page || typeof page.evaluate !== 'function' || !chatId) {
    return { messages: [], debug: { error: 'no-page' } };
  }
  try {
    const result = await page.evaluate(
      async (cid, cnt, canOpen) => {
        const out = { messages: [], debug: { methods: [], allowOpen: !!canOpen } };
        const pushMethod = (name, extra) => out.debug.methods.push({ name, ...(extra || {}) });

        const serializeMsg = (m, fallbackChat) => {
          if (!m) return null;
          const idObj = m.id || {};
          const remote =
            (idObj.remote && (idObj.remote._serialized || idObj.remote)) ||
            m.from ||
            m.author ||
            fallbackChat ||
            cid;
          const body =
            m.body ||
            m.caption ||
            m.content ||
            m.conversation ||
            (m.text && m.text) ||
            '';
          return {
            id: idObj._serialized || (typeof idObj.id !== 'undefined' ? `${!!idObj.fromMe}_${remote}_${idObj.id}` : null),
            idObj: {
              fromMe: !!idObj.fromMe,
              remote: typeof remote === 'string' ? remote : String(remote),
              id: idObj.id || null,
              _serialized: idObj._serialized || null
            },
            body: typeof body === 'string' ? body : String(body || ''),
            type: m.type || 'chat',
            from: typeof remote === 'string' ? remote : String(remote),
            to: m.to || '',
            t: m.t || m.timestamp || 0,
            fromMe: !!idObj.fromMe || !!m.fromMe || !!m.isSentByMe,
            notifyName: m.notifyName || m.pushname || m.pushName || null,
            isNewMsg: !!m.isNewMsg
          };
        };

        try {
          // Diagnóstico: o que existe no browser
          try {
            out.debug.wppKeys = window.WPP ? Object.keys(window.WPP).slice(0, 30) : [];
            out.debug.hasWhatsapp = !!(window.WPP && window.WPP.whatsapp);
            out.debug.hasStore = !!window.Store;
            if (window.WPP && window.WPP.whatsapp) {
              out.debug.whatsappKeys = Object.keys(window.WPP.whatsapp).slice(0, 40);
            }
          } catch (_) {
            /* ignore */
          }

          // Abrir chat só se Store/WPP não devolver msgs (openChat marca como lida → vistos azuis)
          const tryLoadFromStore = async () => {
            try {
              const ChatStore =
                (window.WPP && WPP.whatsapp && (WPP.whatsapp.ChatStore || WPP.whatsapp.Chat)) ||
                (window.Store && (window.Store.Chat || window.Store.ChatStore)) ||
                null;
              if (ChatStore && typeof ChatStore.get === 'function') {
                let chat = ChatStore.get(cid);
                if (!chat && typeof ChatStore.find === 'function') {
                  try {
                    chat = await ChatStore.find(cid);
                  } catch (_) {
                    /* ignore */
                  }
                }
                pushMethod('ChatStore.get', { ok: !!chat });
                if (chat) {
                  if (chat.msgs && typeof chat.msgs.getModelsArray === 'function') {
                    const models = chat.msgs.getModelsArray() || [];
                    const arr = models.slice(-cnt).map((m) => serializeMsg(m, cid)).filter(Boolean);
                    pushMethod('chat.msgs.getModelsArray', { ok: true, n: arr.length });
                    if (arr.length) {
                      out.messages = arr;
                      return true;
                    }
                  }
                  if (chat.lastMessage) {
                    const one = serializeMsg(chat.lastMessage, cid);
                    pushMethod('chat.lastMessage', {
                      ok: !!one,
                      body: one && one.body ? one.body.slice(0, 40) : null
                    });
                    if (one && one.body) {
                      out.messages = [one];
                      return true;
                    }
                  }
                }
              }
            } catch (e) {
              pushMethod('ChatStore', { ok: false, err: String(e.message || e) });
            }
            return false;
          };

          if (window.WPP && WPP.chat) {
            try {
              if (typeof WPP.chat.find === 'function') await WPP.chat.find(cid);
              pushMethod('find', { ok: true });
            } catch (e) {
              pushMethod('find', { ok: false, err: String(e.message || e) });
            }
          }

          if (await tryLoadFromStore()) {
            return out;
          }

          // Tentativas sem abrir o chat (não marca como lida)
          try {
            const MsgStore =
              (window.WPP && WPP.whatsapp && (WPP.whatsapp.MsgStore || WPP.whatsapp.Msg)) ||
              (window.Store && (window.Store.Msg || window.Store.MsgStore)) ||
              null;
            if (MsgStore && typeof MsgStore.getModelsArray === 'function') {
              const all = MsgStore.getModelsArray() || [];
              const filtered = all.filter((m) => {
                const remote =
                  (m.id && m.id.remote && (m.id.remote._serialized || m.id.remote)) || m.from;
                return String(remote) === String(cid);
              });
              const arr = filtered.slice(-cnt).map((m) => serializeMsg(m, cid)).filter(Boolean);
              pushMethod('MsgStore.filter', { ok: true, n: arr.length });
              if (arr.length) {
                out.messages = arr;
                return out;
              }
            } else {
              pushMethod('MsgStore', { ok: false, err: 'no MsgStore' });
            }
          } catch (e) {
            pushMethod('MsgStore', { ok: false, err: String(e.message || e) });
          }

          if (window.WPP && WPP.chat && typeof WPP.chat.getMessages === 'function') {
            try {
              const msgs = await WPP.chat.getMessages(cid, { count: cnt });
              const arr = (msgs || []).map((m) => serializeMsg(m, cid)).filter(Boolean);
              pushMethod('WPP.chat.getMessages', { ok: true, n: arr.length });
              if (arr.length) {
                out.messages = arr;
                return out;
              }
            } catch (e) {
              pushMethod('WPP.chat.getMessages', { ok: false, err: String(e.message || e) });
            }
          }

          // Só abrir o chat quando explicitamente permitido (marca unread → vistos azuis)
          if (!canOpen) {
            pushMethod('skip_openChat', { reason: 'allowOpen=false' });
            return out;
          }

          if (window.WPP && WPP.chat) {
            try {
              if (typeof WPP.chat.openChatBottom === 'function') {
                await WPP.chat.openChatBottom(cid);
                pushMethod('openChatBottom', { ok: true });
                await new Promise((r) => setTimeout(r, 600));
              }
            } catch (e) {
              pushMethod('openChatBottom', { ok: false, err: String(e.message || e) });
            }
          }

          if (await tryLoadFromStore()) {
            return out;
          }

          if (window.WAPI && typeof WAPI.loadAndGetAllMessagesInChat === 'function') {
            try {
              const msgs = await WAPI.loadAndGetAllMessagesInChat(cid, true, false);
              const arr = (msgs || []).slice(-cnt).map((m) => serializeMsg(m, cid)).filter(Boolean);
              pushMethod('WAPI.loadAndGetAllMessagesInChat', { ok: true, n: arr.length });
              if (arr.length) {
                out.messages = arr;
                return out;
              }
            } catch (e) {
              pushMethod('WAPI.loadAndGetAllMessagesInChat', { ok: false, err: String(e.message || e) });
            }
          }

          // Último recurso: texto visível no DOM do chat aberto
          try {
            const nodes = Array.from(
              document.querySelectorAll(
                'div.message-in span.selectable-text, div.message-in span.copyable-text, div.message-in [data-testid="msg-text"]'
              )
            );
            const texts = nodes
              .map((n) => (n.innerText || n.textContent || '').trim())
              .filter((t) => t.length > 0);
            const uniq = [...new Set(texts)].slice(-cnt);
            if (uniq.length) {
              const now = Math.floor(Date.now() / 1000);
              out.messages = uniq.map((body, i) => ({
                id: `dom_${cid}_${now}_${i}`,
                idObj: { fromMe: false, remote: cid, id: `dom_${i}`, _serialized: null },
                body,
                type: 'chat',
                from: cid,
                to: '',
                t: now - (uniq.length - i),
                fromMe: false,
                notifyName: null,
                isNewMsg: true
              }));
              pushMethod('DOM.selectable-text', { ok: true, n: out.messages.length });
              return out;
            }
            pushMethod('DOM.selectable-text', { ok: false, n: 0 });
          } catch (e) {
            pushMethod('DOM.selectable-text', { ok: false, err: String(e.message || e) });
          }

          return out;
        } catch (e) {
          out.debug.error = String(e && e.message ? e.message : e);
          return out;
        }
      },
      String(chatId),
      count,
      allowOpen
    );

    if (!result || typeof result !== 'object') {
      return { messages: [], debug: { error: 'empty-evaluate' } };
    }
    return {
      messages: Array.isArray(result.messages) ? result.messages : [],
      debug: result.debug || {}
    };
  } catch (e) {
    return { messages: [], debug: { error: e.message } };
  }
}

/** Compat: devolve só o array de mensagens. Por defeito NÃO abre o chat. */
async function fetchChatMessagesViaWppJsList(client, chatId, count = 12, opts = {}) {
  const r = await fetchChatMessagesViaWppJs(client, chatId, count, {
    allowOpen: false,
    ...opts
  });
  return r.messages || [];
}

function extractLastMessageFromChat(chat, chatIdStr) {
  const lm =
    chat?.lastMessage ||
    chat?.last_message ||
    chat?.lastMsg ||
    chat?.previewMessage ||
    chat?.__x_lastMessage ||
    (typeof chat?.msgs?.last === 'function' ? chat.msgs.last() : null) ||
    null;
  if (!lm || typeof lm !== 'object') {
    // Alguns listChats só trazem texto de preview
    const preview =
      chat?.lastReceivedKey ||
      null;
    const bodyOnly =
      chat?.body ||
      chat?.lastBody ||
      chat?.formattedTitle ||
      null;
    // Sem objeto de mensagem — não inventar fromMe
    if (typeof chat?.unreadCount === 'number' && chat.unreadCount > 0 && chat?.lastMessageText) {
      return {
        id: `preview_${chatIdStr}_${chat.t || Date.now()}`,
        body: String(chat.lastMessageText),
        type: 'chat',
        from: chatIdStr,
        to: '',
        t: chat.t || Math.floor(Date.now() / 1000),
        fromMe: false,
        isFromMe: false,
        notifyName: chat.name || chat.contact?.name || null
      };
    }
    void preview;
    void bodyOnly;
    return null;
  }
  const fromMe = !!(lm.id && lm.id.fromMe) || !!lm.fromMe || lm.self === 'out';
  const remote =
    (lm.id && (lm.id.remote?._serialized || lm.id.remote)) ||
    lm.from ||
    chatIdStr;
  const body = lm.body || lm.caption || lm.content || lm.conversation || lm.preview || '';
  return {
    id: lm.id?._serialized || lm.id || null,
    body: typeof body === 'string' ? body : String(body || ''),
    type: lm.type || 'chat',
    from: String(remote),
    to: lm.to || '',
    t: lm.t || lm.timestamp || 0,
    fromMe,
    isFromMe: fromMe,
    notifyName: lm.notifyName || chat?.name || null
  };
}

/**
 * Processa mensagens novas: unreadCount>0 OU chat.t mais recente que o último visto.
 * Não depende só de unread — o telemóvel da linha marca lida (vistos azuis) antes do poll.
 */
async function drainUnreadChats(userId, client, opts = {}) {
  const maxChats = opts.maxChats ?? 8;
  const allowOpen = opts.allowOpen === true;
  const source = opts.source || 'drain-unread';
  const lookbackMs = opts.lookbackMs ?? Math.max(60000, parseEnvMs('WPP_RECENT_MSG_LOOKBACK_MS', 15 * 60 * 1000));
  const results = [];
  if (!client || !userId) return results;

  patchClientSafeSendText(client);
  let chats = [];
  try {
    if (typeof client.listChats === 'function') {
      chats = await client.listChats({ count: 20, onlyUsers: true });
    }
  } catch (e) {
    console.warn(`⚠️ [WPP] drain listChats:`, e.message);
    return results;
  }

  if (!wppLastSeenChatT.has(userId)) wppLastSeenChatT.set(userId, new Map());
  const seenT = wppLastSeenChatT.get(userId);
  const sinceSec = Math.floor((Date.now() - lookbackMs) / 1000);
  const seeding = seenT.size === 0;

  const candidates = [];
  let unreadTotal = 0;
  for (const chat of chats || []) {
    const chatId =
      (chat.id && chat.id._serialized) ||
      (typeof chat.id === 'string' ? chat.id : null);
    if (!chatId) continue;
    const chatIdStr = String(chatId);
    if (chatIdStr.includes('@g.us') || chatIdStr.includes('status@')) continue;

    const unreadN = Number(chat.unreadCount ?? chat.unread ?? 0) || 0;
    if (unreadN > 0) unreadTotal += 1;

    const chatT = Number(chat.t || 0);
    const chatTSec = chatT > 1e12 ? Math.floor(chatT / 1000) : chatT;
    const prevT = Number(seenT.get(chatIdStr) || 0);
    const isNewT = chatTSec > 0 && chatTSec > prevT;
    const inLookback = !chatTSec || chatTSec >= sinceSec;

    // Primeiro scan: só unread (evita responder histórico inteiro). Depois: unread OU chat.t novo.
    if (unreadN > 0 || (!seeding && isNewT && inLookback)) {
      candidates.push({ chat, chatIdStr, unreadN, chatTSec });
    } else if (seeding && chatTSec) {
      seenT.set(chatIdStr, chatTSec);
    }
  }

  // Priorizar unread; limitar
  candidates.sort((a, b) => (b.unreadN || 0) - (a.unreadN || 0) || (b.chatTSec || 0) - (a.chatTSec || 0));
  const toProcess = candidates.slice(0, maxChats);

  if (source.startsWith('interval') || source.includes('startup') || toProcess.length || unreadTotal) {
    console.log(
      `📥 [WPP] drain scan · unreadChats=${unreadTotal} candidates=${toProcess.length} · ${source} · ${userId.slice(0, 8)}…`
    );
  }

  if (!toProcess.length) {
    return results;
  }

  for (const item of toProcess) {
    const { chat, chatIdStr, unreadN, chatTSec } = item;

    let msgs = [];
    // 1) Sempre tentar leitura profunda sem abrir (funciona no debug-inbox)
    try {
      const deep = await fetchChatMessagesViaWppJs(client, chatIdStr, 6, { allowOpen: false });
      msgs = (deep.messages || []).filter((m) => !m.fromMe && !m.isFromMe && String(m.body || '').trim());
    } catch (e) {
      console.warn(`⚠️ [WPP] drain fetch ${chatIdStr}:`, e.message);
    }
    if (!msgs.length) {
      const listed = extractLastMessageFromChat(chat, chatIdStr);
      if (listed && !listed.fromMe && String(listed.body || '').trim()) {
        msgs = [listed];
      }
    }
    if (!msgs.length && allowOpen) {
      const deep = await fetchChatMessagesViaWppJs(client, chatIdStr, 8, { allowOpen: true });
      msgs = (deep.messages || []).filter((m) => !m.fromMe && String(m.body || '').trim());
    }

    // Atualizar cursor de tempo mesmo sem body (evita loop)
    if (chatTSec) seenT.set(chatIdStr, chatTSec);

    if (!msgs.length) {
      if (unreadN > 0) {
        console.warn(`⚠️ [WPP] drain ${chatIdStr}: unread=${unreadN} sem body`);
        results.push({ chatId: chatIdStr, ok: false, error: 'no_body' });
      }
      continue;
    }

    const raw = msgs[msgs.length - 1];
    const msgT = Number(raw.t || raw.timestamp || 0);
    const msgTSec = msgT > 1e12 ? Math.floor(msgT / 1000) : msgT;
    // Ignorar inbound antigo fora do lookback (exceto unread explícito)
    if (msgTSec && msgTSec < sinceSec && unreadN <= 0) {
      continue;
    }

    const message = normalizeWppIncomingMessage({
      ...raw,
      from: raw.from || chatIdStr,
      isFromMe: false,
      fromMe: false
    });
    if (!message) {
      results.push({ chatId: chatIdStr, ok: false, error: 'normalize_fail' });
      continue;
    }

    if (!claimWppMessageForProcessing(userId, message)) {
      results.push({ chatId: chatIdStr, ok: true, dup: true });
      continue;
    }

    console.log(
      `📨 [${source}] unread=${unreadN} ${chatIdStr}:`,
      String(message.body || '').slice(0, 80)
    );
    try {
      const ok = await handleIncomingMessage(userId, message, client);
      if (ok === false) {
        releaseWppMessageClaim(userId, message);
        results.push({ chatId: chatIdStr, ok: false, error: 'handle_failed' });
      } else {
        results.push({
          chatId: chatIdStr,
          ok: true,
          bodyPreview: String(message.body || '').slice(0, 80)
        });
      }
    } catch (e) {
      releaseWppMessageClaim(userId, message);
      console.error(`❌ [WPP] drain handle:`, e.message);
      results.push({ chatId: chatIdStr, ok: false, error: e.message });
    }
  }
  return results;
}

/**
 * onMessage por vezes deixa de disparar após reload do WhatsApp Web (MAIN).
 * Regista onMessage + onAnyMessage e um poll de não-lidas como rede de segurança.
 */
function attachWhatsAppMessageHandlers(userId, client) {
  patchClientSafeSendText(client);
  const onIncoming = async (raw, source) => {
    let message = null;
    try {
      message = normalizeWppIncomingMessage(raw);
      if (!message) return false;
      if (message.isFromMe) return true;
      if (message.isGroupMsg || message.from === 'status@broadcast') return true;
      if (!claimWppMessageForProcessing(userId, message)) return 'dup';
      console.log(`📨 [${source}] Mensagem de ${message.from}:`, message.body || `[${message.type}]`);
      const ok = await handleIncomingMessage(userId, message, client);
      if (ok === false) {
        releaseWppMessageClaim(userId, message);
        console.warn(`⚠️ [WPP] Processamento falhou — claim libertado para retry (${source})`);
        return false;
      }
      return true;
    } catch (e) {
      if (message) releaseWppMessageClaim(userId, message);
      console.error(`❌ [WPP] handler ${source}:`, e.message);
      return false;
    }
  };

  try {
    client.onMessage((msg) => onIncoming(msg, 'onMessage'));
  } catch (e) {
    console.warn('⚠️ [WPP] onMessage falhou ao registar:', e.message);
  }

  try {
    if (typeof client.onAnyMessage === 'function') {
      client.onAnyMessage((msg) => onIncoming(msg, 'onAnyMessage'));
    }
  } catch (e) {
    console.warn('⚠️ [WPP] onAnyMessage falhou ao registar:', e.message);
  }

  try {
    if (typeof client.onInterfaceChange === 'function') {
      client.onInterfaceChange((state) => {
        const info = state?.displayInfo || state?.mode || state;
        console.log('🖥️ [WPP] Interface:', info, 'para:', userId);
        const ready =
          String(info || '').toUpperCase().includes('NORMAL') ||
          String(info || '').toUpperCase().includes('MAIN');
        if (ready) {
          // Assim que o WA Web fica MAIN/NORMAL, processar unread imediatamente (como antes de 31/07)
          setTimeout(() => {
            drainUnreadChats(userId, client, { source: 'interface-normal', maxChats: 8 }).catch(
              (e) => console.warn('⚠️ [WPP] drain interface:', e.message)
            );
          }, 1500);
        }
      });
    }
  } catch (_) {
    /* ignore */
  }

  // Ponte Node←browser: window.onAnyMessage some após reload do WA Web
  const reinjectNativeHook = async () => {
    try {
      const page = client.page || client?.pupPage;
      if (!page || typeof page.evaluate !== 'function') return;

      if (!client.__iaAgenteBridgeExposed) {
        try {
          await page.exposeFunction('__iaAgenteOnIncoming', (payload) => {
            Promise.resolve(onIncoming(payload, 'native-bridge')).catch((e) => {
              console.error('❌ [WPP] native-bridge:', e.message);
            });
          });
          client.__iaAgenteBridgeExposed = true;
          console.log('🔌 [WPP] Ponte __iaAgenteOnIncoming exposta');
        } catch (e) {
          const m = String(e.message || e);
          if (/already|been registered/i.test(m)) {
            client.__iaAgenteBridgeExposed = true;
          } else {
            console.warn('⚠️ [WPP] exposeFunction:', m.slice(0, 160));
          }
        }
      }

      const r = await page.evaluate(() => {
        try {
          if (!window.WPP || typeof window.WPP.on !== 'function') return 'no-wpp';
          if (window.__iaAgenteChatHookV2) return 'already';
          window.__iaAgenteChatHookV2 = true;
          window.WPP.on('chat.new_message', (msg) => {
            try {
              if (!msg || msg.isStatusV3) return;
              if (msg.id && msg.id.fromMe) return;
              const from =
                (msg.id && msg.id.remote && (msg.id.remote._serialized || msg.id.remote)) ||
                (msg.chatId && (msg.chatId._serialized || msg.chatId)) ||
                msg.from ||
                '';
              if (!from || String(from).includes('@g.us')) return;
              const body = msg.body || msg.caption || msg.content || '';
              if (!String(body).trim() && (msg.type === 'chat' || !msg.type)) return;
              const payload = {
                id: (msg.id && msg.id._serialized) || msg.id || null,
                body: String(body),
                type: msg.type || 'chat',
                from: typeof from === 'string' ? from : String(from),
                to: '',
                isFromMe: false,
                fromMe: false,
                isGroupMsg: false,
                notifyName: msg.notifyName || msg.pushName || null,
                t: msg.t || Math.floor(Date.now() / 1000)
              };
              if (typeof window.__iaAgenteOnIncoming === 'function') {
                window.__iaAgenteOnIncoming(payload);
              } else if (typeof window.onAnyMessage === 'function') {
                window.onAnyMessage(payload);
              }
            } catch (_) {
              /* ignore */
            }
          });
          return 'ok';
        } catch (e) {
          return String(e && e.message ? e.message : e);
        }
      });
      if (r && r !== 'already') console.log(`🔌 [WPP] Hook nativo chat.new_message: ${r}`);
    } catch (_) {
      /* ignore */
    }
  };
  reinjectNativeHook();
  setTimeout(reinjectNativeHook, 8000);
  setTimeout(reinjectNativeHook, 30000);

  const pollMs = Math.max(4000, parseEnvMs('WPP_UNREAD_POLL_MS', 5000));
  if (wppUnreadPollIntervals.has(userId)) {
    clearInterval(wppUnreadPollIntervals.get(userId));
  }
  let pollTicks = 0;
  let pollBusy = false;

  const runDrainPoll = async (reason) => {
    if (pollBusy) {
      console.warn(`⏳ [WPP] drain ocupado — skip (${reason}) · ${userId.slice(0, 8)}…`);
      return;
    }
    pollBusy = true;
    const busyTimer = setTimeout(() => {
      console.error(`🚨 [WPP] drain timeout — libertar busy (${reason})`);
      pollBusy = false;
    }, 90000);
    try {
      const c = activeClients.get(userId);
      if (!c) return;
      // Não fazer drain enquanto aguarda QR ou sessão morta (evita protocolTimeout e bloqueia QR)
      if (typeof c.getConnectionState === 'function') {
        try {
          const st = await c.getConnectionState();
          if (st !== 'CONNECTED') {
            if (pollTicks <= 5 || pollTicks % 12 === 0) {
              console.log(`⏸️ [WPP] drain skip — state=${st || '?'} (${reason})`);
            }
            return;
          }
        } catch (_) {
          return;
        }
      }
      pollTicks += 1;
      if (pollTicks === 1 || pollTicks % 6 === 0) {
        reinjectNativeHook();
      }
      const results = await drainUnreadChats(userId, c, {
        source: reason || 'interval',
        maxChats: 6,
        allowOpen: false
      });
      const done = results.filter((r) => r.ok && !r.dup).length;
      const dups = results.filter((r) => r.dup).length;
      console.log(
        `📬 [WPP] drain tick ${pollTicks} (${reason}): results=${results.length} ok=${done} dup=${dups} · ${userId.slice(0, 8)}…`
      );
    } catch (e) {
      console.warn('⚠️ [WPP] drain poll:', String(e.message || e).slice(0, 200));
    } finally {
      clearTimeout(busyTimer);
      pollBusy = false;
    }
  };

  // Primeiro drain cedo (não esperar o intervalo)
  setTimeout(() => runDrainPoll('startup'), 2500);
  setTimeout(() => runDrainPoll('startup+8s'), 8000);

  const pollId = setInterval(() => runDrainPoll('interval'), pollMs);
  wppUnreadPollIntervals.set(userId, pollId);
  console.log(
    `📬 [WPP] Poll DRAIN a cada ${Math.round(pollMs / 1000)}s (mesmo código do force-process)`
  );
}

async function forceCloseWhatsAppSession(userId, intentional = true) {
  if (intentional) wppClosingIntentionally.add(userId);
  clearWppHealthCheck(userId);
  clearWppUnreadPoll(userId);
  wppConnectedLineByUser.delete(userId);
  wppBoundWidByUser.delete(userId);
  wppConnectedAtByUser.delete(userId);
  wppHandledMessageIds.delete(userId);
  wppLastSeenChatT.delete(userId);
  const client = activeClients.get(userId);
  if (client) {
    try {
      await client.close();
    } catch (e) {
      console.warn('⚠️ [WPP] Erro ao fechar cliente:', e.message);
    }
    activeClients.delete(userId);
  }
  cleanChromiumSingletonArtifacts(getWppChromeProfileDir(userId));
  if (intentional) {
    setTimeout(() => wppClosingIntentionally.delete(userId), 5000);
  }
}

/**
 * Identifica o número/WID da linha conectada e grava em Firebase + cache.
 * Mensagens passam a ir para conversations/.../lines/{lineKey}/...
 */
async function bindWhatsAppLineKey(userId) {
  if (!userId) return null;
  const client = activeClients.get(userId);
  if (!client) return null;
  try {
    let serialized = null;
    if (typeof client.getWid === 'function') {
      const wid = await client.getWid();
      if (typeof wid === 'string') serialized = wid;
      else if (wid && wid._serialized) serialized = wid._serialized;
      else if (wid && wid.user && wid.server) serialized = `${wid.user}@${wid.server}`;
    }
    if (!serialized && typeof client.getHostDevice === 'function') {
      const h = await client.getHostDevice();
      const w = h && h.wid;
      if (typeof w === 'string') serialized = w;
      else if (w && w._serialized) serialized = w._serialized;
      else if (w && w.user && w.server) serialized = `${w.user}@${w.server}`;
    }
    if (!serialized) {
      console.warn('⚠️ [WPP] Não foi possível obter WID da linha para userId:', userId);
      return null;
    }
    const lineKey = sanitizePhoneNumber(serialized);
    const prevWid = wppBoundWidByUser.get(userId);
    const prevLine = wppConnectedLineByUser.get(userId);
    if (prevWid === serialized && prevLine === lineKey) {
      return lineKey;
    }
    if (prevWid != null && prevWid !== serialized) {
      console.log('📌 [WPP] Linha WhatsApp alterada (troca de número/conta):', prevWid, '→', serialized);
    }
    wppBoundWidByUser.set(userId, serialized);
    wppConnectedLineByUser.set(userId, lineKey);
    await db.ref(`whatsapp_sessions/${userId}`).update({
      connectedWid: serialized,
      connectedLineKey: lineKey,
      lineBoundAt: new Date().toISOString()
    });
    console.log('📌 [WPP] Histórico amarrado à linha:', serialized, '→', lineKey);
    return lineKey;
  } catch (e) {
    console.warn('⚠️ bindWhatsAppLineKey:', e.message);
    return null;
  }
}

/**
 * Ref às mensagens do contacto, por linha WhatsApp conectada (evita misturar números antigos).
 * Recomendado nas regras do Realtime Database: ".indexOn": "timestamp" no nó `.../messages`
 * (evita aviso "unspecified index" e leituras pesadas).
 */
function conversationMessagesRef(userId, contactSanitized) {
  const lineKey = wppConnectedLineByUser.get(userId);
  if (lineKey) {
    return db.ref(`conversations/${userId}/lines/${lineKey}/${contactSanitized}/messages`);
  }
  return db.ref(`conversations/${userId}/${contactSanitized}/messages`);
}

/** Metadados do assistente por conversa (ex.: fotos de catálogo já enviadas). */
function conversationAssistantMetaRef(userId, contactSanitized) {
  const lineKey = wppConnectedLineByUser.get(userId);
  if (lineKey) {
    return db.ref(`conversations/${userId}/lines/${lineKey}/${contactSanitized}/assistant_meta`);
  }
  return db.ref(`conversations/${userId}/${contactSanitized}/assistant_meta`);
}

function catalogImageDedupeKey(item) {
  if (item.catalogItemId) {
    return String(item.catalogItemId).replace(/[.#$\[\]/]/g, '_');
  }
  const n = String(item.name || '').toLowerCase();
  let h = 0;
  for (let i = 0; i < n.length; i++) {
    h = (Math.imul(31, h) + n.charCodeAt(i)) | 0;
  }
  return `n_${(h >>> 0).toString(36)}`;
}

function normalizeMessageForIntent(userMessage) {
  return String(userMessage || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

/** Cliente pediu ver a foto de novo (sem pedir card completo por si só). */
function userWantsCatalogPhotoResend(userMessage) {
  const t = normalizeMessageForIntent(userMessage);
  if (t.length < 3) return false;
  if (/\b(foto|fotos|imagem|imagens|picture|photos?)\b/.test(t)) return true;
  if (/\b(quero ver|ver (a |o )?(foto|imagem))\b/.test(t)) return true;
  if (/\b(manda|envia|reenvia|mandar|enviar|reenviar).{0,48}\b(foto|imagem|picture)\b/.test(t)) {
    return true;
  }
  if (/\b(mostra|mostrar).{0,24}\b(foto|imagem)\b/.test(t)) return true;
  return false;
}

/**
 * Cliente pediu card completo de novo: preço, descrição, link, detalhes.
 * Evita falsos positivos como "e quanto a jogos?" (idem "quanto aos") — não é "quanto custa".
 */
function userWantsCatalogFullCardResend(userMessage) {
  const t = normalizeMessageForIntent(userMessage);
  if (t.length < 3) return false;
  if (/\b(e )?quanto a[s]?\b/.test(t)) {
    // "e quanto a X?" / "quanto aos" — só conta se houver outro sinal de preço/detalhe explícito
    const explicitPrice = /\b(quanto\s+(custa|custam|e|fica|cobra|vale)|qual\s+(e\s+)?(o\s+|a\s+)?(preco|valor))\b/.test(
      t
    );
    const explicitDetail = /\b(descricao|detalhe|detalhes|informacao|informacoes|mais info|manda.{0,40}(link|preco|valor))\b/.test(
      t
    );
    if (!explicitPrice && !explicitDetail) return false;
  }
  if (/\bquanto\s+(custa|custam|e|fica|cobra|vale)\b/.test(t)) return true;
  if (/\bqual\s+(e\s+)?(o\s+|a\s+)?(preco|valor)\b/.test(t)) return true;
  if (/\b(preco|precos)\s+(do|da|dos|das|deste|desta|disso|disto|desse|dessa)\b/.test(t)) {
    return true;
  }
  if (/\b(me\s+)?(fala|passa|diz|informa)\s+(o\s+|a\s+)?(preco|valor)\b/.test(t)) return true;
  if (/\b(manda|envia|reenvia).{0,48}\b(link|preco|valor|descricao|card)\b/.test(t)) return true;
  if (/\b(descricao|detalhe|detalhes|informacao|informacoes|mais info)\b/.test(t)) return true;
  if (/\b(de novo|novamente|outra vez).{0,40}\b(foto|imagem|preco|valor|descricao|link|card|informacao)\b/.test(t)) {
    return true;
  }
  if (/\b(foto|imagem).{0,40}\b(de novo|novamente|outra vez)\b/.test(t)) return true;
  if (/\b(precio|precios)\s+(del|de la|de los)\b/.test(t)) return true;
  if (/\bcuanto\s+(cuesta|cuestan|vale)\b/.test(t)) return true;
  if (/\b(cual\s+(es\s+)?(el\s+)?(precio|valor))\b/.test(t)) return true;
  if (/\b(mandame|mandame el|de nuevo).{0,30}\b(link|precio|foto|imagen|info)\b/.test(t)) return true;
  if (/\b(prezzo|descrizione|quanto costa)\b/.test(t)) return true;
  if (/\b(price|how much|cost of|send (me )?(the )?(link|details|info))\b/.test(t)) return true;
  if (/\b(repete|repetir|again)\b.{0,30}\b(preco|valor|descricao|link|card|info)\b/.test(t)) return true;
  return false;
}

function userWantsCatalogAuxResend(userMessage) {
  return userWantsCatalogPhotoResend(userMessage) || userWantsCatalogFullCardResend(userMessage);
}

async function markSentCatalogAux(userId, contactSanitized, dedupeKey, name) {
  try {
    await conversationAssistantMetaRef(userId, contactSanitized)
      .child(`sent_catalog_aux/${dedupeKey}`)
      .set({ at: new Date().toISOString(), name });
  } catch (e) {
    console.warn('⚠️ assistant_meta sent_catalog_aux:', e.message);
  }
}

/** Último produto oferecido no chat — usado pelo Stripe quando o histórico recente só tem nome/e-mail. */
async function setLastOfferedCheckoutProduct(userId, contactSanitized, item) {
  if (!item?.name) return;
  try {
    await conversationAssistantMetaRef(userId, contactSanitized)
      .child('last_offered_checkout_product')
      .set({
        name: item.name,
        catalogItemId: item.catalogItemId || null,
        updatedAt: new Date().toISOString()
      });
  } catch (e) {
    console.warn('⚠️ last_offered_checkout_product:', e.message);
  }
}

/** Evita segunda geração de sessão / reserva se já enviámos link há pouco (ex.: dois eventos onMessage). */
async function hasRecentStripePaymentLink(userId, contactSanitized, maxAgeMs) {
  try {
    const snap = await conversationMessagesRef(userId, contactSanitized)
      .orderByChild('timestamp')
      .limitToLast(35)
      .once('value');
    if (!snap.exists()) return false;
    const now = Date.now();
    let found = false;
    snap.forEach((child) => {
      const m = child.val();
      if (m?.type === 'payment_link' && m.timestamp) {
        const t = new Date(m.timestamp).getTime();
        if (!Number.isNaN(t) && now - t < maxAgeMs) found = true;
      }
    });
    return found;
  } catch (e) {
    console.warn('⚠️ [Stripe] hasRecentStripePaymentLink:', e.message);
    return false;
  }
}

async function enqueueStripeCheckoutForChat(userId, phone, sanitizedNumber, pricingRef = null) {
  const key = `${userId}:${sanitizedNumber}`;
  const prev = stripeCheckoutQueues.get(key) || Promise.resolve();
  const run = prev.then(() => tryAutoGenerateStripeLink(userId, phone, sanitizedNumber, pricingRef));
  stripeCheckoutQueues.set(
    key,
    run.catch((err) => {
      console.error('❌ [Stripe] Fila por conversa:', err?.message || err);
    })
  );
  await run;
}

async function resolveConversationLineKey(userId) {
  let lk = wppConnectedLineByUser.get(userId);
  if (lk) return lk;
  const snap = await db.ref(`whatsapp_sessions/${userId}`).once('value');
  const session = snap.val() || {};
  lk = session.connectedLineKey || null;
  if (lk) wppConnectedLineByUser.set(userId, lk);
  if (typeof session.connectedWid === 'string' && session.connectedWid) {
    wppBoundWidByUser.set(userId, session.connectedWid);
  }
  return lk;
}

/** Mapa contactKey → { messages } para a linha atual (ou legado sem lines/). */
async function loadConversationThreadsMap(userId) {
  const lineKey = await resolveConversationLineKey(userId);
  if (lineKey) {
    const snap = await db.ref(`conversations/${userId}/lines/${lineKey}`).once('value');
    return { lineKey, threads: snap.val() || {} };
  }
  // Já existe pasta lines/ — não ler raiz legada (evita misturar outras linhas / lixo antigo)
  const linesRootSnap = await db.ref(`conversations/${userId}/lines`).once('value');
  if (linesRootSnap.exists()) {
    return { lineKey: null, threads: {} };
  }
  const snap = await db.ref(`conversations/${userId}`).once('value');
  const raw = snap.val() || {};
  const threads = {};
  Object.keys(raw).forEach((k) => {
    if (k === 'lines') return;
    threads[k] = raw[k];
  });
  return { lineKey: null, threads };
}

function sleepMs(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function isPuppeteerUserDataDirConflict(err) {
  const m = String(err?.message || err || '');
  return (
    m.includes('already running') ||
    m.includes('userDataDir') ||
    m.includes('Browser is already')
  );
}

/** Lock do perfil noutro processo/host — limpar locks locais não resolve (ex.: 2 réplicas Railway no mesmo volume). */
function isChromiumProfileRemoteLock(err) {
  const m = String(err?.message || err || '');
  return (
    m.includes('profile appears to be in use') ||
    m.includes('Code: 21') ||
    m.includes("doesn't get corrupted")
  );
}

function formatWhatsAppLaunchError(err) {
  const raw = err?.message || String(err || '');
  const lower = raw.toLowerCase();
  if (lower.includes('auto close') || lower.includes('autoclose')) {
    return (
      'O servidor fechou a sessão porque o QR Code não foi lido a tempo (limite “auto close” do WPPConnect). ' +
      'Isto é frequente após um deploy: o backend gera um novo QR e, se ninguém escanear dentro desse tempo, a ligação encerra com “Auto Close Called”. ' +
      'O que fazer: (1) abra já esta página, clique em Conectar e escaneie o QR assim que aparecer; ' +
      '(2) no Railway, defina WPP_AUTO_CLOSE_MS=900000 (15 minutos) ou WPP_AUTO_CLOSE_MS=0 para desligar o fecho automático; ' +
      '(3) se precisar, use “Limpar sessão no servidor” e conecte de novo. ' +
      `Técnico: ${raw.slice(0, 180)}`
    );
  }
  if (isChromiumProfileRemoteLock(err)) {
    return (
      'Perfil do Chrome bloqueado: outro processo usa o mesmo diretório (muito comum com 2+ réplicas no Railway a partilhar o volume). ' +
      'Solução: no painel do hosting, defina exatamente 1 réplica para o serviço que corre o WhatsApp, ou não monte o mesmo volume em várias instâncias. '
      + `Detalhe técnico: ${raw.slice(0, 400)}`
    );
  }
  if (isPuppeteerSpawnEagain(err)) {
    return (
      'O servidor não conseguiu abrir o Chrome (limite de processos ou memória no Railway — erro EAGAIN). ' +
      'Aguarde 1–2 minutos sem clicar várias vezes em Conectar, depois tente de novo. ' +
      'Confirme: 1 réplica no serviço, volume em WPP_TOKENS_BASE, e aguarde o deploy Docker com Chromium do sistema. '
      + `Técnico: ${raw.slice(0, 220)}`
    );
  }
  if (isPuppeteerTargetCrashed(err)) {
    return (
      'O Chrome do servidor abriu mas crashou ao iniciar (comum quando há pouca RAM ou várias tentativas seguidas). ' +
      'Aguarde 1 minuto, use «Limpar sessão no servidor» uma vez e clique em Conectar. '
      + `Técnico: ${raw.slice(0, 220)}`
    );
  }
  return raw.slice(0, 800);
}

function ensureDirSync(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (e) {
    console.warn('⚠️ ensureDirSync:', dir, e.message);
  }
}

/**
 * Cria ou restaura sessão WPPConnect. Chamadas concorrentes para o mesmo userId serializam-se
 * (evita erro "The browser is already running for ... userDataDir").
 */
async function createSession(userId) {
  if (!userId) throw new Error('userId obrigatório');
  if (wppSessionCreationInFlight.has(userId)) {
    console.log(`⏳ [WPP] Sessão ${userId}: criação já em andamento — aguardando a mesma Promise`);
    return wppSessionCreationInFlight.get(userId);
  }
  const task = createSessionInternal(userId).finally(() => {
    wppSessionCreationInFlight.delete(userId);
  });
  wppSessionCreationInFlight.set(userId, task);
  return task;
}

async function wipeWppTokenDir(userId) {
  const tokenDir = path.join(getWppTokensBase(), `user_${userId}`);
  try {
    if (fs.existsSync(tokenDir)) {
      fs.rmSync(tokenDir, { recursive: true, force: true });
      console.log('🧹 [WPP] Tokens apagados (forçar novo QR):', tokenDir);
    }
  } catch (e) {
    console.warn('⚠️ [WPP] Erro ao apagar tokens:', e.message);
  }
}

/** Apaga tokens + perfil Chrome — obrigatório após “Desconectar” para o QR voltar a aparecer. */
async function wipeWppSessionData(userId) {
  await wipeWppTokenDir(userId);
  const profileDir = getWppChromeProfileDir(userId);
  try {
    if (fs.existsSync(profileDir)) {
      fs.rmSync(profileDir, { recursive: true, force: true });
      console.log('🧹 [WPP] Perfil Chrome apagado (forçar novo QR):', profileDir);
    }
  } catch (e) {
    console.warn('⚠️ [WPP] Erro ao apagar perfil Chrome:', e.message);
    cleanChromiumSingletonArtifacts(profileDir);
  }
}

async function createSessionInternal(userId) {
  console.log(`📱 Verificando sessão WhatsApp para usuário: ${userId}`);
  
  const sessionRef = db.ref(`whatsapp_sessions/${userId}`);
  const sessionSnap = await sessionRef.once('value');
  const sessionMeta = sessionSnap.val() || {};
  const disconnectReason = String(sessionMeta.disconnectReason || '').trim();
  const needsFreshQr =
    !!sessionMeta.needsRelink ||
    disconnectReason === 'manual' ||
    ['disconnectedMobile', 'UNPAIRED', 'CONFLICT', 'UNLAUNCHED', 'qrReadFail'].includes(
      disconnectReason
    );
  const shouldCloseExisting =
    !!sessionMeta.needsRelink ||
    sessionMeta.status !== 'connected' ||
    ['disconnectedMobile', 'UNPAIRED', 'CONFLICT', 'UNLAUNCHED', 'qrReadFail', 'error'].includes(
      sessionMeta.status
    ) ||
    ['disconnectedMobile', 'UNPAIRED', 'CONFLICT', 'UNLAUNCHED', 'qrReadFail'].includes(
      disconnectReason
    );

  const tokensBase = getWppTokensBase();
  ensureDirSync(tokensBase);

  try {
    // Cliente em memória mas Firebase diz desligado → fechar e gerar QR de novo
    const existingClient = activeClients.get(userId);
    if (existingClient) {
      if (shouldCloseExisting) {
        console.log('🔄 [WPP] Sessão em memória inválida — a fechar para novo QR');
        await forceCloseWhatsAppSession(userId);
        await sleepMs(2000);
      } else {
        const healthy = await isWppClientHealthy(existingClient);
        if (healthy) {
          console.log('✅ Sessão JÁ EXISTE e está ativa em memória');
          await sessionRef.update({
            status: 'connected',
            lastActivity: new Date().toISOString()
          });
          return existingClient;
        }
        console.log('⚠️ [WPP] Cliente em memória não saudável — a recriar');
        await forceCloseWhatsAppSession(userId);
        await sleepMs(2000);
      }
    }

    await sessionRef.update({
      status: 'connecting',
      lastActivity: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });
    
    console.log(`📂 WPP tokens base: ${tokensBase}`);
    const tokenDir = path.join(tokensBase, `user_${userId}`);
    
    if (needsFreshQr) {
      await wipeWppSessionData(userId);
    } else if (fs.existsSync(tokenDir)) {
      const files = fs.readdirSync(tokenDir);
      if (files.length > 0) {
        console.log(`✅ Sessão encontrada nos arquivos (${files.length} arquivos)`);
        console.log('🔄 WPPConnect vai reutilizar automaticamente');
      }
    } else {
      console.log('🆕 Primeira conexão - criando nova sessão');
    }
    
    const profileDir = getWppChromeProfileDir(userId);
    ensureDirSync(profileDir);
    clearWppHealthCheck(userId);
    wppHealthFailStreak.delete(userId);
    cleanChromiumSingletonArtifacts(profileDir);
    console.log(`🖥️ [WPP] Hostname deste container: ${os.hostname()} | perfil: ${profileDir}`);

    const autoCloseMs = await resolveWppAutoCloseMs(userId, tokenDir);
    let deviceSyncMs = parseEnvMs('WPP_DEVICE_SYNC_TIMEOUT_MS', 600000);
    if (autoCloseMs === 0) {
      deviceSyncMs = 0;
      console.log('📱 [WPP] deviceSyncTimeout=0 (alinhado a autoClose=0 — sem timer pós-login)');
    }
    
    // 🔥 Configuração do cliente WPPConnect
    // O WPPConnect gerencia automaticamente a persistência via tokenStore: 'file'
    const clientOptions = {
      session: `user_${userId}`,
      // 🔥 NOVO: Habilitar persistência de sessão
      tokenStore: 'file',
      folderNameToken: tokensBase,
      // 🔥 CRÍTICO: Flags adicionais para evitar conflitos de perfil
      disableWelcome: true,
      updatesLog: false,
      catchQR: (base64Qr, asciiQR) => {
        console.log('📷 QR Code gerado para:', userId);
        // Salvar QR Code no Realtime Database
        sessionRef.update({
          status: 'qrcode',
          qrCode: base64Qr,
          lastActivity: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        });
      },
      statusFind: async (statusSession, session) => {
        console.log('📊 Status da sessão:', statusSession, 'para:', userId);
        
        if (statusSession === 'isLogged' || statusSession === 'qrReadSuccess') {
          wppConnectedAtByUser.set(userId, Date.now());
          wppHealthFailStreak.delete(userId);
          // Atualizar status inicial
          await sessionRef.update({
            status: 'connected',
            connectedAt: new Date().toISOString(),
            lastActivity: new Date().toISOString(),
            qrCode: null,
            disconnectReason: null,
            needsRelink: null
          });
          
          console.log('✅ WhatsApp conectado para:', userId);
          setTimeout(() => bindWhatsAppLineKey(userId).catch((e) => console.warn('bindWhatsAppLineKey:', e.message)), 2500);
          
          // 🔥 Salvar token após o client estar pronto (com delay)
          setTimeout(async () => {
            try {
              const activeClient = activeClients.get(userId);
              if (activeClient) {
                const sessionTokenRaw = await activeClient.getSessionTokenBrowser();
                
                // 🔥 CRÍTICO: Converter token para string se for object
                let sessionToken;
                if (typeof sessionTokenRaw === 'object' && sessionTokenRaw !== null) {
                  sessionToken = JSON.stringify(sessionTokenRaw);
                  console.log('💾 Token convertido de object para string (JSON)');
                } else if (typeof sessionTokenRaw === 'string') {
                  sessionToken = sessionTokenRaw;
                } else {
                  console.error('⚠️ Token em formato inválido:', typeof sessionTokenRaw);
                  return;
                }
                
                console.log('💾 Salvando token de sessão no Firebase...');
                console.log(`   Tipo: ${typeof sessionToken}`);
                console.log(`   Tamanho: ${sessionToken.length} caracteres`);
                
                await sessionRef.update({
                  sessionToken: sessionToken,
                  sessionSaved: true,
                  tokenSavedAt: new Date().toISOString()
                });
                
                console.log('✅ Token de sessão PERSISTIDO no Firebase como STRING!');
              }
            } catch (tokenError) {
              console.error('⚠️ Erro ao salvar token:', tokenError.message);
            }
          }, 2000); // Aguardar 2 segundos para o client estar pronto
        } else if (statusSession === 'notLogged') {
          console.log('ℹ️ [WPP] notLogged (aguardando QR/restauração) — sem marcar desconectado:', userId);
        } else if (statusSession === 'browserClose') {
          wppConnectedAtByUser.delete(userId);
          await sessionRef.update({
            status: 'disconnected',
            lastActivity: new Date().toISOString(),
            disconnectReason: statusSession,
            qrCode: null
          });
          console.log('❌ WhatsApp desconectado para:', userId, statusSession);
          scheduleWppRecoverAfterBrowserClose(userId);
        } else if (
          statusSession === 'qrReadFail' ||
          statusSession === 'disconnectedMobile'
        ) {
          wppConnectedAtByUser.delete(userId);
          await sessionRef.update({
            status: 'disconnected',
            lastActivity: new Date().toISOString(),
            disconnectReason: statusSession,
            qrCode: null,
            needsRelink: true
          });
          console.log('❌ WhatsApp desconectado para:', userId, statusSession);
          clearWppHealthCheck(userId);
          forceCloseWhatsAppSession(userId).catch((e) =>
            console.warn('[WPP] fecho após disconnectedMobile:', e.message)
          );
        } else if (
          statusSession === 'autocloseCalled' ||
          statusSession === 'qrReadError' ||
          statusSession === 'QRReadError'
        ) {
          const friendly = formatWhatsAppLaunchError(new Error('Auto Close Called'));
          sessionRef.update({
            status: 'error',
            qrCode: null,
            error: friendly,
            lastActivity: new Date().toISOString()
          });
          console.log('❌ WhatsApp: QR / auto-close para:', userId, statusSession);
        }
      },
      headless: true,
      devtools: false,
      useChrome: true,
      debug: false,
      logQR: false,
      disableWelcome: true,
      updatesLog: false,
      // WPPConnect: tempo máx. com QR sem login (ms). 0 = desligado. Com sessão guardada usamos 0.
      autoClose: autoCloseMs,
      deviceSyncTimeout: deviceSyncMs,
      puppeteerOptions: {
        headless: true,
        executablePath: resolveChromiumExecutablePath(),
        userDataDir: profileDir,
        protocolTimeout: parseEnvMs('WPP_PROTOCOL_TIMEOUT_MS', 180000),
        args: getWppPuppeteerChromeArgs()
      }
    };

    console.log(
      '📱 [WPP] autoClose (ms):',
      clientOptions.autoClose,
      clientOptions.autoClose === 0 ? '(desligado)' : `≈${Math.round(clientOptions.autoClose / 1000)}s QR`
    );
    console.log('📱 [WPP] deviceSyncTimeout (ms):', clientOptions.deviceSyncTimeout);
    
    // 🔥 Criar/Restaurar client WPPConnect (retry + opcional reset total do perfil Chrome no Railway)
    console.log('🚀 Iniciando WPPConnect...');
    let client = null;
    let lastCreateErr = null;
    const maxAttempts = 5;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (attempt > 0) {
        console.warn(`🔄 [WPP] Nova tentativa de launch (${attempt + 1}/${maxAttempts}) após limpeza de locks`);
      }
      try {
        client = await withWppGlobalLaunchLock(() => wppconnect.create(clientOptions));
        lastCreateErr = null;
        break;
      } catch (e) {
        lastCreateErr = e;
        const remoteLock = isChromiumProfileRemoteLock(e);
        const localConflict = isPuppeteerUserDataDirConflict(e);
        const spawnEagain = isPuppeteerSpawnEagain(e);
        const targetCrashed = isPuppeteerTargetCrashed(e);
        if (
          attempt < maxAttempts - 1 &&
          (remoteLock || localConflict || spawnEagain || targetCrashed)
        ) {
          if (spawnEagain || targetCrashed) {
            console.warn(
              `⚠️ [WPP] Chrome EAGAIN/crash (tentativa ${attempt + 1}) — limpando locks e aguardando...`
            );
          } else if (remoteLock) {
            console.warn(
              '⚠️ [WPP] Lock de perfil (hostname antigo no volume?). Limpeza recursiva Singleton* e retry...'
            );
          } else {
            console.warn('⚠️ [WPP] Conflito de browser/perfil — fechando, limpando locks e aguardando...');
          }
          await forceCloseWhatsAppSession(userId, false);
          cleanChromiumSingletonArtifacts(getWppChromeProfileDir(userId));
          const waitMs = spawnEagain || targetCrashed ? 4000 + attempt * 3000 : remoteLock ? 2000 : 2500;
          await sleepMs(waitMs);
          continue;
        }
        break;
      }
    }

    if (
      !client &&
      lastCreateErr &&
      isChromiumProfileRemoteLock(lastCreateErr) &&
      shouldNuclearResetChromeProfile()
    ) {
      console.error(
        '🔥 [WPP] Lock persistente — a APAGAR o diretório do perfil Chrome e a tentar de novo. ' +
          'Pode ser necessário voltar a escanear o QR. (Desligar: WPP_RESET_CHROME_PROFILE_ON_LOCK=false)'
      );
      await forceCloseWhatsAppSession(userId);
      try {
        fs.rmSync(profileDir, { recursive: true, force: true });
        console.log('🧹 [WPP] Perfil Chrome removido:', profileDir);
      } catch (rmErr) {
        console.warn('⚠️ [WPP] Erro ao apagar perfil:', rmErr.message);
      }
      ensureDirSync(profileDir);
      cleanChromiumSingletonArtifacts(profileDir);
      await sleepMs(2000);
      try {
        client = await wppconnect.create(clientOptions);
        lastCreateErr = null;
      } catch (e3) {
        lastCreateErr = e3;
        console.error('❌ [WPP] Falhou mesmo após reset do perfil:', e3.message);
      }
    }

    if (!client) throw lastCreateErr || new Error('Falha ao iniciar WPPConnect');

    // Listeners + poll de não-lidas (onMessage sozinho falha após alguns reloads do WA Web)
    attachWhatsAppMessageHandlers(userId, client);

    // 🔥 NOVO: Monitorar desconexão e reconectar automaticamente
    client.onStateChange((state) => {
      console.log('🔄 Estado do WhatsApp mudou:', state, 'para:', userId);

      if (state === 'CONFLICT' || state === 'UNPAIRED' || state === 'UNLAUNCHED') {
        sessionRef.update({
          status: 'disconnected',
          lastActivity: new Date().toISOString(),
          disconnectReason: state,
          qrCode: null,
          needsRelink: true
        });
        console.log(
          '⚠️ [WPP] Sessão desvinculada no telemóvel (',
          state,
          '). Abra o CRM e use Conectar WhatsApp para novo QR — sem reconexão automática.'
        );
        clearWppHealthCheck(userId);
        forceCloseWhatsAppSession(userId).catch((e) =>
          console.warn('[WPP] fecho após UNPAIRED:', e.message)
        );
      }
    });

    // Salvar cliente ativo
    activeClients.set(userId, client);
    
    console.log('✅ Sessão criada com sucesso para:', userId);
    setTimeout(() => bindWhatsAppLineKey(userId).catch((e) => console.warn('bindWhatsAppLineKey (post-create):', e.message)), 4000);
    
    clearWppHealthCheck(userId);
    const healthCheckInterval = setInterval(async () => {
      try {
        const c = activeClients.get(userId);
        if (!c) {
          clearWppHealthCheck(userId);
          return;
        }
        if (isWppInHealthcheckGrace(userId)) {
          return;
        }
        const healthy = await isWppClientHealthy(c);
        const failThreshold = Math.max(2, parseInt(process.env.WPP_HEALTHCHECK_FAIL_STREAK || '4', 10) || 4);

        if (healthy) {
          wppHealthFailStreak.delete(userId);
          await sessionRef.update({
            lastActivity: new Date().toISOString()
          });
        } else {
          const streak = (wppHealthFailStreak.get(userId) || 0) + 1;
          wppHealthFailStreak.set(userId, streak);
          if (streak < failThreshold) {
            console.log(
              `⚠️ [Healthcheck] ${userId.slice(0, 8)}… offline (${streak}/${failThreshold}) — aguardando`
            );
            return;
          }
          const stSnap = await sessionRef.child('status').once('value');
          const st = stSnap.val();
          if (st === 'qrcode' || st === 'disconnected') {
            console.log('⚠️ [Healthcheck] sem reconexão automática (status:', st, ')');
            clearWppHealthCheck(userId);
            return;
          }
          if (!canAutoReconnectWpp(userId)) return;
          console.log('⚠️ [Healthcheck] WhatsApp desconectado — reconectando:', userId);
          clearWppHealthCheck(userId);
          await forceCloseWhatsAppSession(userId);
          await sleepMs(2000);
          try {
            await createSession(userId);
          } catch (error) {
            console.error('❌ Erro ao reconectar:', error.message);
          }
        }
      } catch (error) {
        const errStr = String(error.message || error);
        console.error('❌ [Healthcheck] Erro:', errStr);
        if (
          errStr.includes('detached') ||
          errStr.includes('Target closed') ||
          errStr.includes('Protocol error') ||
          errStr.includes('Execution context')
        ) {
          clearWppHealthCheck(userId);
          await forceCloseWhatsAppSession(userId);
          try {
            await sessionRef.update({
              status: 'disconnected',
              lastActivity: new Date().toISOString(),
              disconnectReason: 'browser_stale'
            });
          } catch (_) { /* ignore */ }
        }
      }
    }, parseEnvMs('WPP_HEALTHCHECK_INTERVAL_MS', 60000));
    wppHealthCheckIntervals.set(userId, healthCheckInterval);
    
    return client;
    
  } catch (error) {
    console.error('❌ Erro ao criar sessão:', error);
    const errorText = formatWhatsAppLaunchError(error);
    sessionRef.update({
      status: 'error',
      error: errorText,
      lastActivity: new Date().toISOString()
    });
    throw error;
  }
}

// Função para sanitizar número do WhatsApp para uso como chave no Firebase
// Remove caracteres proibidos: ".", "#", "$", "[", "]", "@"
function sanitizePhoneNumber(phoneNumber) {
  return phoneNumber.replace(/[\.\#\$\[\]@]/g, '_');
}

/**
 * Chave Firebase `customerData/{uid}/{key}` — mesma lógica da thread de conversa:
 * use `customerDataKeyFromChatKey(sanitizedNumber)` (ex.: `…_lid` vira só dígitos) para alinhar leitura/escrita ao histórico.
 */
function customerDataKeyFromChatKey(sanitizedOrJid) {
  const d = String(sanitizedOrJid || '').replace(/\D/g, '');
  if (d.length >= 8 && d.length <= 20) return d;
  return String(sanitizedOrJid || '').trim() || 'unknown';
}

function waJidForSendFromCustomer(c) {
  const j = c?.whatsappJid || c?.phone || c?.originalPhone || '';
  return typeof j === 'string' ? j.trim() : '';
}

function formatSoldToDisplayFromCustomer(c) {
  if (!c) return '—';
  const mobile = c.mobilePhone ? String(c.mobilePhone).replace(/\D/g, '') : '';
  if (mobile.length >= 8) return `+${mobile}`;
  const jid = waJidForSendFromCustomer(c);
  if (!jid) return '—';
  if (/@c\.us$/i.test(jid)) {
    const d = jid.replace(/@c\.us/i, '').replace(/\D/g, '');
    return d ? `+${d}` : jid;
  }
  if (/@lid$/i.test(jid)) {
    return `${jid} (LID WhatsApp — confirme o número no fluxo do agente)`;
  }
  return jid;
}

async function enrichOrderCustomerWithCrmMobile(sellerUserId, customer) {
  const c = { ...(customer || {}) };
  const jid = waJidForSendFromCustomer(c);
  const chatDigits = jid.replace(/\D/g, '');
  if (chatDigits.length >= 8) {
    try {
      const snap = await db.ref(`customerData/${sellerUserId}/${chatDigits}`).once('value');
      const crm = snap.val();
      if (crm) {
        const m = crm?.mobilePhone ? String(crm.mobilePhone).replace(/\D/g, '') : '';
        if (m.length >= 8) {
          const cur = c.mobilePhone ? String(c.mobilePhone).replace(/\D/g, '') : '';
          if (cur.length < 8) c.mobilePhone = m;
        }
        if (crm.name && !c.name) c.name = crm.name;
        if (crm.email && !c.email) c.email = crm.email;
      }
    } catch (e) {
      console.warn('⚠️ enrichOrderCustomerWithCrmMobile:', e.message);
    }
  }
  return c;
}

async function mirrorCustomerDataUnderMobileKey(userId, chatDigitsKey, waJid, customerData) {
  const mobile = customerData?.mobilePhone ? String(customerData.mobilePhone).replace(/\D/g, '') : '';
  if (!mobile || mobile.length < 10 || mobile === chatDigitsKey) return;
  try {
    const patch = {
      mobilePhone: mobile,
      phone: waJid,
      originalPhone: waJid,
      whatsappJid: waJid,
      mirroredFromChatKey: chatDigitsKey,
      updatedAt: customerData.updatedAt || new Date().toISOString()
    };
    if (customerData.name) patch.name = customerData.name;
    if (customerData.email) patch.email = customerData.email;
    await db.ref(`customerData/${userId}/${mobile}`).update(patch);
    console.log('🔗 CRM também indexado pelo telefone móvel:', mobile);
  } catch (e) {
    console.warn('⚠️ mirrorCustomerDataUnderMobileKey:', e.message);
  }
}

function resolveTvResendTargetJid(login, bodyPhone) {
  if (bodyPhone && String(bodyPhone).includes('@')) return String(bodyPhone).trim();
  if (bodyPhone) {
    const d = String(bodyPhone).replace(/\D/g, '');
    if (d.length >= 10) return `${d}@c.us`;
  }
  if (login?.soldToWhatsAppJid && String(login.soldToWhatsAppJid).includes('@')) {
    return String(login.soldToWhatsAppJid).trim();
  }
  const st = login?.soldToPhone;
  if (st && String(st).includes('@')) return String(st).trim();
  const digits = String(st || '').replace(/\D/g, '');
  if (digits.length >= 10) return `${digits}@c.us`;
  return st || null;
}

/** JID do chat (ex.: 5511...@c.us) a partir do objeto id do WPPConnect */
function widSerializedFromChat(chat) {
  const id = chat?.id;
  if (!id) return '';
  if (typeof id === 'string') return id;
  if (id._serialized) return id._serialized;
  if (id.user && id.server) return `${id.user}@${id.server}`;
  return '';
}

function previewFromWaLastMessage(lm) {
  if (!lm) return { body: '', ts: null };
  const body =
    lm.body ||
    lm.caption ||
    (lm.type && lm.type !== 'chat' ? `[${lm.type}]` : '') ||
    '';
  let ts = null;
  if (lm.timestamp) ts = new Date(lm.timestamp).toISOString();
  else if (typeof lm.t === 'number') ts = new Date(lm.t * 1000).toISOString();
  return { body: String(body).slice(0, 500), ts };
}

// ============================================
// FUNÇÕES DE ÁUDIO
// ============================================

// Função para buscar API Key do master para áudio
async function getMasterApiKeyForAudio() {
  try {
    let masterUserId = null;
    
    // Estratégia 1: Buscar master em users/registered
    const usersSnapshot = await db.ref('users/registered').once('value');
    
    if (usersSnapshot.exists()) {
      const users = usersSnapshot.val();
      const masterUser = Object.values(users).find(u => 
        u.email === 'brayan.italy@gmail.com' || u.isMaster === true
      );
      
      if (masterUser && masterUser.uid) {
        masterUserId = masterUser.uid;
        console.log('✅ Master encontrado em users/registered:', masterUser.email, 'UID:', masterUserId);
      }
    }
    
    // Estratégia 2: Se não encontrou, buscar todas as configurações em users/data até encontrar uma com API Key
    if (!masterUserId) {
      console.log('🔍 Master não encontrado em users/registered, buscando em users/data...');
      
      const allDataSnapshot = await db.ref('users/data').once('value');
      
      if (allDataSnapshot.exists()) {
        const allUsersData = allDataSnapshot.val();
        for (const [uid, userData] of Object.entries(allUsersData)) {
          if (userData.assistant_settings && userData.assistant_settings.apiKey) {
            // Verificar se é master
            const userRegisteredSnapshot = await db.ref(`users/registered/${uid}`).once('value');
            if (userRegisteredSnapshot.exists()) {
              const userRegistered = userRegisteredSnapshot.val();
              if (userRegistered.isMaster || userRegistered.email === 'brayan.italy@gmail.com') {
                masterUserId = uid;
                console.log('✅ Master encontrado em users/data, UID:', masterUserId);
                break;
              }
            }
          }
        }
      }
    }
    
    // Estratégia 3: Se ainda não encontrou, buscar qualquer usuário com API Key (fallback)
    if (!masterUserId) {
      console.log('🔍 Master não encontrado, buscando qualquer API Key disponível...');
      
      const allDataSnapshot = await db.ref('users/data').once('value');
      if (allDataSnapshot.exists()) {
        const allUsersData = allDataSnapshot.val();
        for (const [uid, userData] of Object.entries(allUsersData)) {
          if (userData.assistant_settings && userData.assistant_settings.apiKey) {
            masterUserId = uid;
            console.log('✅ Usando API Key encontrada no UID:', uid, '(fallback)');
            break;
          }
        }
      }
    }
    
    // Buscar configuração do master encontrado
    if (masterUserId) {
      const masterConfigSnapshot = await db.ref(`users/data/${masterUserId}/assistant_settings`).once('value');
      const masterConfig = masterConfigSnapshot.val();
      
      if (masterConfig && masterConfig.apiKey) {
        console.log('✅ API Key do master encontrada para áudio (primeiros 10 caracteres):', masterConfig.apiKey.substring(0, 10) + '...');
        return masterConfig.apiKey;
      } else {
        console.log('⚠️ Master encontrado mas sem API Key configurada');
      }
    }
    
    console.log('⚠️ API Key do master não encontrada para áudio');
    return null;
  } catch (error) {
    console.error('❌ Erro ao buscar API Key do master:', error.message);
    return null;
  }
}

// Função para transcrever áudio usando OpenAI Whisper (sempre usa API Key do master)
async function transcribeAudio(audioBuffer) {
  try {
    // Sempre buscar API Key do master
    const apiKey = await getMasterApiKeyForAudio();
    
    if (!apiKey) {
      console.log('⚠️ API Key do master não encontrada para transcrição');
      return null;
    }

    // Criar arquivo temporário
    const tempDir = os.tmpdir();
    const tempFile = path.join(tempDir, `audio_${Date.now()}.ogg`);
    fs.writeFileSync(tempFile, audioBuffer);

    // Fazer upload e transcrever usando OpenAI Whisper
    const formData = new FormData();
    formData.append('file', fs.createReadStream(tempFile));
    formData.append('model', 'whisper-1');

    const response = await axios.post('https://api.openai.com/v1/audio/transcriptions', formData, {
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        ...formData.getHeaders()
      }
    });

    // Limpar arquivo temporário
    fs.unlinkSync(tempFile);

    if (response.data && response.data.text) {
      console.log('✅ Áudio transcrito:', response.data.text);
      return response.data.text;
    }

    return null;
  } catch (error) {
    console.error('❌ Erro ao transcrever áudio:', error.message);
    return null;
  }
}

// Função para mapear voz selecionada para voz da OpenAI
function mapVoiceToOpenAI(voice, language) {
  // OpenAI TTS suporta apenas estas 6 vozes: alloy, echo, fable, onyx, nova, shimmer
  // As vozes são universais e funcionam com qualquer idioma
  
  if (!voice || voice === '') {
    // Voz padrão: nova (feminina natural)
    return 'nova';
  }
  
  // Se a voz já é uma das vozes da OpenAI, usar diretamente
  const openAIVoices = ['alloy', 'echo', 'fable', 'onyx', 'nova', 'shimmer'];
  if (openAIVoices.includes(voice.toLowerCase())) {
    return voice.toLowerCase();
  }
  
  // Compatibilidade com vozes antigas (Google TTS) - mapear para OpenAI
  if (voice.includes('Standard-A') || voice.includes('Wavenet-A') || voice.includes('Wavenet-C')) {
    // Voz feminina antiga -> mapear para nova ou shimmer
    if (voice.includes('Wavenet-C') || voice.includes('Jovem')) {
      return 'shimmer';
    }
    return 'nova';
  } else if (voice.includes('Standard-B') || voice.includes('Wavenet-B') || voice.includes('Wavenet-D')) {
    // Voz masculina antiga -> mapear para onyx ou echo
    if (voice.includes('Wavenet-D') || voice.includes('Jovem')) {
      return 'echo';
    }
    return 'onyx';
  }
  
  // Fallback: usar nova (feminina natural)
  return 'nova';
}

// Função para gerar áudio a partir de texto (TTS) usando OpenAI TTS API
async function generateAudioFromText(text, language = 'pt-BR', voice = null) {
  try {
    // Buscar API Key do master para TTS
    const apiKey = await getMasterApiKeyForAudio();
    
    if (!apiKey) {
      console.log('⚠️ API Key do master não encontrada para TTS');
      return null;
    }
    
    // Mapear voz para voz da OpenAI
    const openAIVoice = mapVoiceToOpenAI(voice, language);
    
    // OpenAI TTS suporta: alloy, echo, fable, onyx, nova, shimmer
    // Modelo: tts-1 (rápido) ou tts-1-hd (alta qualidade)
    const model = 'tts-1-hd'; // Usar HD para melhor qualidade
    
    console.log(`🎤 Gerando áudio com OpenAI TTS (voz: ${openAIVoice}, idioma: ${language})`);
    
    const response = await axios.post(
      'https://api.openai.com/v1/audio/speech',
      {
        model: model,
        input: text,
        voice: openAIVoice,
        response_format: 'mp3' // Formato mp3 para compatibilidade com WhatsApp
      },
      {
        headers: {
          'Authorization': `Bearer ${apiKey}`,
          'Content-Type': 'application/json'
        },
        responseType: 'arraybuffer'
      }
    );

    if (response.data) {
      console.log(`✅ Áudio gerado com sucesso (voz OpenAI: ${openAIVoice}, idioma: ${language})`);
      return Buffer.from(response.data);
    }

    return null;
  } catch (error) {
    console.error('❌ Erro ao gerar áudio:', error.message);
    if (error.response) {
      console.error('❌ Detalhes do erro:', error.response.data);
    }
    return null;
  }
}

/** Regista geração de teste (sem guardar senha) para histórico no CRM. */
async function savePanelTestGenerationLog(ownerUserId, entry) {
  if (!ownerUserId || !entry || typeof entry !== 'object') return;
  try {
    await db.ref(`users/data/${ownerUserId}/panel_test_logs`).push({
      ...entry,
      createdAt: entry.createdAt || new Date().toISOString()
    });
  } catch (e) {
    console.error('❌ [panel_test_logs]', e.message);
  }
}

/** Heurística: cliente pede conta / login de teste IPTV. */
function wantsPanelIptvFreeTestMessage(messageText) {
  const t = String(messageText || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim();
  if (t.length < 4) return false;
  // "teste 7", "teste2" = diagnóstico do bot, NÃO pedido de conta IPTV
  if (/^teste\s*\d{1,4}$/.test(t)) return false;
  // Mensagem só com "teste" (muito comum no WhatsApp)
  if (/^teste[!?.…]{0,4}$/.test(t)) return true;
  const patterns = [
    /\bconta\s+de\s+teste\b/,
    /\bconta\s+teste\b/,
    /\bteste\s+iptv\b/,
    /\biptv\s+teste\b/,
    /\b(outro|novo)\s+teste\b/,
    /\b(teste|trial)\s+(gratis|gratis)\b/,
    /\b(quero|preciso|da|da)\s+(um\s+)?teste\b/,
    /\benvia\s+teste\b/,
    /\bmanda\s+teste\b/,
    /\bcria(r)?\s+uma?\s+conta\s+teste\b/,
    /\blogin\s+de\s+teste\b/,
    /\bsenha\s+de\s+teste\b/,
    /\bpreciso\s+de\s+um\s+teste\b/,
    /\bme\s+manda\s+um\s+teste\b/,
    /\btestar\s+(o\s+)?(iptv|painel|app|servico|serviço)\b/
  ];
  return patterns.some((re) => re.test(t));
}

function panelTestAndroidUrlLooksLikeApk(url) {
  const u = String(url || '').trim();
  if (!/^https?:\/\//i.test(u)) return false;
  try {
    return decodeURIComponent(u).toLowerCase().includes('.apk');
  } catch {
    return /\.apk/i.test(u);
  }
}

/** Lista fixa Android → iOS → TV: envia tudo o que estiver preenchido, sem perguntar aparelho. */
function buildPanelTestAppsLinksSection(aiConfig) {
  const uploadedApk = String(aiConfig?.panelTestAndroidApkUrl || '').trim();
  const androidLink = String(aiConfig?.panelTestAndroidLink || '').trim();
  const ios = String(aiConfig?.panelTestIosLink || '').trim();
  const tv = String(aiConfig?.panelTestTvOrOtherLink || '').trim();
  const hasAndroid = !!(uploadedApk || androidLink);
  if (!hasAndroid && !ios && !tv) return { textSuffix: '', androidApkUrl: null, androidApkForce: false };

  const apk = !!uploadedApk || panelTestAndroidUrlLooksLikeApk(androidLink);
  const part = (emoji, title, url) => (url ? `${emoji} *${title}:*\n${url}` : '');
  const lines = [
    apk
      ? `📱 *Android (celular):*\n_Enviamos o ficheiro APK na mensagem seguinte. Se não receber, peça o link ao suporte._`
      : part('📱', 'Android (celular)', androidLink),
    part('🍎', 'iPhone / iOS', ios),
    part('📺', 'TV e outros aparelhos', tv)
  ].filter(Boolean);
  if (!lines.length) return { textSuffix: '', androidApkUrl: null, androidApkForce: false };
  const androidApkUrl = apk ? uploadedApk || androidLink : null;
  return {
    textSuffix: `\n\n📲 *Apps e leitores*\n\n${lines.join('\n\n')}`,
    androidApkUrl,
    androidApkForce: !!uploadedApk
  };
}

async function trySendPanelTestAndroidApk(client, toJid, url, opts = {}) {
  const u = String(url || '').trim();
  if (!u) return false;
  if (!opts.forceApk && !panelTestAndroidUrlLooksLikeApk(u)) return false;
  const tmp = path.join(
    os.tmpdir(),
    `panel-apk-${Date.now()}-${Math.random().toString(16).slice(2)}.apk`
  );
  try {
    const r = await axios.get(u, {
      responseType: 'arraybuffer',
      timeout: 120000,
      maxContentLength: 45 * 1024 * 1024,
      validateStatus: (s) => s >= 200 && s < 400
    });
    fs.writeFileSync(tmp, Buffer.from(r.data));
    await client.sendFile(toJid, tmp, 'Wplay TV.apk', '📱 App Android');
    return true;
  } catch (e) {
    console.warn('⚠️ [panel-test] envio APK:', e.message);
    return false;
  } finally {
    try {
      fs.unlinkSync(tmp);
    } catch (_) {
      /* ignore */
    }
  }
}

/**
 * Gera teste do painel e envia por WhatsApp (só conta master).
 */
async function tryAutoPanelTestFromChat(
  userId,
  messageFrom,
  message,
  sanitizedNumber,
  messageText,
  client,
  aiConfig
) {
  if (!aiConfig) return { sent: false };
  if (!wantsPanelIptvFreeTestMessage(messageText)) return { sent: false };
  if (!(await isRegisteredMasterUid(userId))) return { sent: false };

  try {
    await assertPanelTestDailyQuota(userId, sanitizedNumber);
  } catch (quotaErr) {
    if (quotaErr.code === 'PANEL_TEST_DAILY_LIMIT') {
      try {
        await client.sendText(messageFrom, quotaErr.publicMessage || quotaErr.message);
        return { sent: true };
      } catch (e) {
        console.warn('⚠️ panel test quota msg:', e.message);
        // Envio falhou — NÃO marcar sent, para a IA normal ainda poder responder
        return { sent: false, error: e.message };
      }
    }
    throw quotaErr;
  }

  const coolKey = `${userId}:${sanitizedNumber}`;
  const last = panelTestAutoLastByChat.get(coolKey) || 0;
  if (Date.now() - last < PANEL_TEST_AUTO_COOLDOWN_MS) {
    try {
      await client.sendText(
        messageFrom,
        'Acabei de enviar um teste há pouco. Aguarde cerca de 1 minuto antes de pedir outro, por favor.'
      );
    } catch (e) {
      console.warn('⚠️ panel test cooldown msg:', e.message);
    }
    return { sent: true };
  }

  let pushName = message?.pushName || message?.notifyName || null;
  try {
    if (!pushName) {
      const c = await client.getContactById(messageFrom);
      pushName = c?.pushname || c?.name || null;
    }
  } catch (_) {
    /* ignore */
  }
  const recipientLabel = pushName || sanitizedNumber || messageFrom;
  const recipientPhone = messageFrom || null;

  try {
    const out = await panelService.generateTestAccount({});
    panelTestAutoLastByChat.set(coolKey, Date.now());
    await markPanelTestDailyQuota(userId, sanitizedNumber);
    const bodyMsg =
      `✅ *Conta de teste*\n\n` +
      `👤 *Utilizador:* ${out.usuario}\n` +
      `🔑 *Senha:* ${out.senha}\n` +
      `⏱️ *Expira em cerca de 1 hora* após o envio desta mensagem.\n\n` +
      `_Em caso de dúvida, fale com o suporte._`;
    const { textSuffix, androidApkUrl, androidApkForce } = buildPanelTestAppsLinksSection(aiConfig);
    await client.sendText(messageFrom, bodyMsg + textSuffix);
    if (androidApkUrl) {
      const ok = await trySendPanelTestAndroidApk(client, messageFrom, androidApkUrl, {
        forceApk: !!androidApkForce
      });
      if (!ok) {
        try {
          await client.sendText(
            messageFrom,
            `📱 *Link Android (fallback):*\n${androidApkUrl}`
          );
        } catch (e2) {
          console.warn('⚠️ [panel-test] fallback link:', e2.message);
        }
      }
    }
    await savePanelTestGenerationLog(userId, {
      usuario: out.usuario,
      expiresAt: out.expiresAt,
      recipientLabel,
      recipientPhone,
      source: 'whatsapp_auto',
      channel: 'whatsapp'
    });
    if (aiConfig.panelTestFollowUpAfterOneHour) {
      const customFu = String(aiConfig.panelTestFollowUpMessage || '').trim();
      await enqueuePanelTestFollowUp(
        userId,
        messageFrom,
        customFu || DEFAULT_PANEL_FOLLOWUP_MSG_PT
      );
    }
    return { sent: true };
  } catch (error) {
    console.error('❌ [panel] auto test WhatsApp:', error.message);
    let reply =
      'Não consegui gerar o teste agora. Tente de novo em instantes ou fale com o suporte.';
    if (error.code === 'TOKEN_EXPIRED' || error.status === 401) {
      reply = 'Estamos gerando seu teste e em breve o enviaremos.';
    }
    try {
      await client.sendText(messageFrom, reply);
    } catch (e) {
      console.warn('⚠️ panel test err msg:', e.message);
    }
    return { sent: true };
  }
}

// Handler de mensagens recebidas
async function handleIncomingMessage(userId, message, client) {
  try {
    console.log(`📨 Mensagem recebida de ${message.from}:`, message.body || `[${message.type}]`);
    
    // Ignorar mensagens de status e grupos
    if (message.isGroupMsg || message.from === 'status@broadcast') {
      return true;
    }
    
    // Sanitizar número do WhatsApp para usar como chave no Firebase
    const sanitizedNumber = sanitizePhoneNumber(message.from);
    
    // ============================================
    // PROCESSAR MENSAGENS DE ÁUDIO
    // ============================================
    let messageText = message.body || '';
    let isAudioMessage = false;
    let audioBase64 = null; // Armazenar áudio em Base64 para salvar no Firebase
    
    if (message.type === 'ptt' || message.type === 'audio') {
      console.log('🎤 Mensagem de áudio detectada!');
      isAudioMessage = true;
      
      try {
        // Baixar áudio
        const audioBuffer = await client.decryptFile(message);
        
        if (audioBuffer) {
          // Salvar áudio em Base64 para poder reproduzir depois
          audioBase64 = audioBuffer.toString('base64');
          
          // Transcrever áudio (sempre usa API Key do master)
          messageText = await transcribeAudio(audioBuffer);
          if (messageText && messageText.trim() !== '') {
            console.log('✅ Áudio transcrito com sucesso:', messageText);
          } else {
            console.log('⚠️ Não foi possível transcrever o áudio ou transcrição vazia');
            messageText = null; // Não processar se não conseguir transcrever
          }
        } else {
          console.log('⚠️ Buffer de áudio vazio');
          messageText = null;
        }
      } catch (error) {
        console.error('❌ Erro ao processar áudio:', error.message);
        messageText = null; // Não processar se houver erro
      }
    }
    
    // Se messageText estiver vazio ou for uma mensagem de erro, não processar
    if (!messageText || messageText.trim() === '') {
      if (isAudioMessage) {
        console.log('⚠️ Mensagem de áudio não pôde ser transcrita, não processando');
        await client.sendText(message.from, 'Desculpe, não consegui entender o áudio. Pode repetir ou enviar por texto?');
      } else {
        console.log('⚠️ Mensagem de texto vazia, não processando');
      }
      return;
    }

    await bindWhatsAppLineKey(userId);

    // Salvar mensagem no Realtime Database
    const messageRef = conversationMessagesRef(userId, sanitizedNumber).push();
    await messageRef.set({
      from: message.from || '',
      to: message.to || '',
      body: messageText,
      timestamp: new Date().toISOString(),
      type: message.type || 'chat',
      isFromMe: message.isFromMe || false,
      messageId: message.id || '',
      isAudio: isAudioMessage,
      audioBase64: audioBase64 || null
    });
    
    console.log('💾 Mensagem salva no banco de dados');
    
    // ============================================
    // NF / COMPROVANTE: resposta fixa por e-mail (antes do CRM/IA)
    // ============================================
    const hasEmailInMessage = /\b[^\s@]+@[^\s@]+\.[^\s@]+\b/.test(String(messageText || ''));
    if (
      !message.isFromMe &&
      messageText &&
      detectInvoiceComprovanteDocumentRequest(messageText) &&
      !hasEmailInMessage
    ) {
      try {
        await client.sendText(message.from, INVOICE_COMPROVANTE_REDIRECT_MESSAGE);
        const docRef = conversationMessagesRef(userId, sanitizedNumber).push();
        await docRef.set({
          from: message.to || '',
          to: message.from || '',
          body: INVOICE_COMPROVANTE_REDIRECT_MESSAGE,
          timestamp: new Date().toISOString(),
          type: 'invoice_comprovante_email_info',
          isFromMe: true,
          autoReply: true
        });
        await incrementMessageUsage(userId);
        console.log('📄 Resposta automática (NF/comprovante → e-mail) enviada');
      } catch (e) {
        console.error('❌ Erro ao enviar resposta NF/comprovante:', e.message);
      }
      return;
    }
    
    // ============================================
    // DETECÇÃO E SALVAMENTO AUTOMÁTICO DE DADOS DO CLIENTE
    // ============================================
    if (!message.isFromMe && messageText) {
      // Obter nome do perfil do WhatsApp (pushName ou notifyName)
      let whatsappProfileName = null;
      let prefetchedWaContact = null;
      try {
        whatsappProfileName = message.pushName || message.notifyName || null;
        if (client && typeof client.getContactById === 'function') {
          prefetchedWaContact = await client.getContactById(message.from);
        }
        if (!whatsappProfileName) {
          whatsappProfileName = prefetchedWaContact?.pushname || prefetchedWaContact?.name || null;
        }
        if (whatsappProfileName) {
          console.log('👤 Nome do perfil WhatsApp:', whatsappProfileName);
        }
      } catch (error) {
        console.log('⚠️ Não foi possível obter nome do perfil WhatsApp:', error.message);
      }
      
      await detectAndSaveCustomerData(
        userId,
        message.from,
        messageText,
        sanitizedNumber,
        whatsappProfileName,
        client,
        prefetchedWaContact,
        message
      );
    }
    
    // Se não for mensagem enviada pelo usuário, processar com IA
    if (!message.isFromMe && messageText) {
      // Buscar configuração de IA do usuário
      const aiConfigSnapshot = await db.ref(`users/data/${userId}/assistant_settings`).once('value');
      let aiConfig = aiConfigSnapshot.val();
      
      // Se o usuário não tiver API Key (usuário comum), buscar do master
      if (aiConfig && !aiConfig.apiKey) {
        console.log('📌 Usuário comum detectado, buscando API Key do master...');
        
        let masterUserId = null;
        
        // Estratégia 1: Buscar em users/registered
        const usersSnapshot = await db.ref('users/registered').once('value');
        
        if (usersSnapshot.exists()) {
          const users = usersSnapshot.val();
          console.log('🔍 Buscando master entre', Object.keys(users).length, 'usuários em users/registered...');
          
          const masterUser = Object.values(users).find(u => 
            u.email === 'brayan.italy@gmail.com' || u.isMaster === true
          );
          
          if (masterUser) {
            masterUserId = masterUser.uid;
            console.log('✅ Master encontrado em users/registered:', masterUser.email, 'UID:', masterUserId);
          }
        }
        
        // Estratégia 2: Se não encontrou, buscar todas as configurações em users/data até encontrar uma com API Key
        if (!masterUserId) {
          console.log('🔍 Master não encontrado em users/registered, buscando em users/data...');
          
          const allDataSnapshot = await db.ref('users/data').once('value');
          
          if (allDataSnapshot.exists()) {
            const allUsersData = allDataSnapshot.val();
            console.log('🔍 Verificando', Object.keys(allUsersData).length, 'usuários em users/data...');
            
            // Procurar o primeiro usuário que tem API Key configurada
            for (const [uid, userData] of Object.entries(allUsersData)) {
              if (userData.assistant_settings && userData.assistant_settings.apiKey) {
                masterUserId = uid;
                console.log('✅ Encontrada API Key no UID:', uid);
                break;
              }
            }
          }
        }
        
        // Se encontrou o master, buscar suas configurações
        if (masterUserId) {
          const masterConfigSnapshot = await db.ref(`users/data/${masterUserId}/assistant_settings`).once('value');
          const masterConfig = masterConfigSnapshot.val();
          
          console.log('🔍 Configuração do master:', masterConfig ? 'Encontrada' : 'Não encontrada');
          
          if (masterConfig && masterConfig.apiKey) {
            // Usar API Key do master, mas manter outras configs do usuário
            aiConfig = {
              ...aiConfig,
              apiKey: masterConfig.apiKey,
              aiProvider: masterConfig.aiProvider || 'openai',
              model: aiConfig.model || masterConfig.model || DEFAULT_OPENAI_ASSISTANT_MODEL
            };
            console.log('✅ Usando API Key do master (primeiros 10 caracteres):', masterConfig.apiKey.substring(0, 10) + '...');
          } else {
            console.log('❌ Master não tem API Key configurada');
          }
        } else {
          console.log('❌ Nenhuma API Key de master encontrada no sistema');
        }
      }
      
      if (aiConfig && aiConfig.apiKey) {
        console.log('🤖 Gerando resposta com IA...');
        
        // Verificar limites do plano
        const limitCheck = await checkPlanLimits(userId, 'messagesPerMonth');
        
        if (!limitCheck.allowed) {
          console.log('⚠️ [PLANO] Mensagem bloqueada por limite do plano');
          await client.sendText(message.from, limitCheck.message);
          return;
        }

        const tvCredResend = await tryAutoResendTvCredentialsForChat(
          userId,
          message.from,
          sanitizedNumber,
          messageText,
          client
        );
        if (tvCredResend.sent) {
          return;
        }

        const panelAuto = await tryAutoPanelTestFromChat(
          userId,
          message.from,
          message,
          sanitizedNumber,
          messageText,
          client,
          aiConfig
        );
        if (panelAuto.sent) {
          return;
        }

        /** @lid: inferir moeda/preço via CRM ou número real do contato */
        const pricingWaRef = await resolvePricingWhatsAppRef(userId, message.from, sanitizedNumber, client, message);
        
        // Gerar resposta com IA usando o texto transcrito (ou texto original)
        console.log(`💬 Processando mensagem para IA: "${messageText}" (${isAudioMessage ? 'transcrita de áudio' : 'texto'})`);
        const aiResult = await generateAIResponse(userId, sanitizedNumber, messageText, aiConfig, pricingWaRef);
        let aiResponse = aiResult.text;
        
        if (!aiResponse || aiResponse.trim() === '') {
          console.log('⚠️ Resposta da IA vazia, não enviando');
          return;
        }
        
        // Substituir variáveis na resposta da IA antes de enviar
        aiResponse = await replaceTemplateVariables(aiResponse, userId, sanitizedNumber);
        
        const { cleaned: aiResponseStripped, fromMarker: stripeCheckoutFromMarker } =
          extractStripeCheckoutMarker(aiResponse);
        aiResponse = aiResponseStripped;
        aiResponse = sanitizeAiClientVisibleText(aiResponse);

        let catalogClosingDeferred = false;
        let textToSendClient = aiResponse;
        if (!isAudioMessage) {
          const mentionedEarly = detectMentionedProducts(
            aiResponse,
            aiResult.catalogItemsMap,
            messageText
          );
          const sendProductImagesEarly = aiConfig?.showCatalogImagesWhenOffering !== false;
          const catalogImagesOnceEarly = aiConfig?.catalogImagesOncePerConversation !== false;
          const allowCatalogAuxEarly = userWantsCatalogAuxResend(messageText);
          catalogClosingDeferred = await willSendFullCatalogImageCard(
            userId,
            sanitizedNumber,
            mentionedEarly,
            sendProductImagesEarly,
            catalogImagesOnceEarly,
            allowCatalogAuxEarly,
            messageText
          );
          if (catalogClosingDeferred) {
            textToSendClient = stripCatalogClosingQuestion(aiResponse);
          }
        }

        // Variável para armazenar o áudio da resposta (se houver)
        let responseAudioBase64 = null;
        
        // Se a mensagem original foi áudio, tentar responder também em áudio
        if (isAudioMessage) {
          try {
            console.log('🎤 Gerando resposta em áudio...');
            
            // Buscar configurações de áudio do usuário
            const audioLanguage = aiConfig.audioLanguage || 'pt-BR';
            const audioVoice = aiConfig.audioVoice || null;
            
            const audioBuffer = await generateAudioFromText(aiResponse, audioLanguage, audioVoice);
            
            if (audioBuffer) {
              // Salvar áudio em Base64 para salvar no Firebase
              responseAudioBase64 = audioBuffer.toString('base64');
              
              // Salvar áudio temporariamente
              const tempDir = os.tmpdir();
              const tempAudioFile = path.join(tempDir, `response_${Date.now()}.mp3`);
              fs.writeFileSync(tempAudioFile, audioBuffer);
              
              // Enviar áudio como PTT (push-to-talk) - formato de áudio do WhatsApp
              // WPPConnect pode ter sendPtt, mas se não tiver, usar sendFile com base64
              try {
                // Tentar usar sendPtt se disponível
                if (client.sendPtt) {
                  const audioBase64 = audioBuffer.toString('base64');
                  await client.sendPtt(message.from, audioBase64);
                  console.log(`✅ Resposta em áudio PTT enviada (idioma: ${audioLanguage}${audioVoice ? `, voz: ${audioVoice}` : ''})`);
                } else {
                  // Fallback: usar sendFile
                  await client.sendFile(message.from, tempAudioFile, 'audio.mp3', aiResponse);
                  console.log(`✅ Resposta em áudio enviada via sendFile (idioma: ${audioLanguage}${audioVoice ? `, voz: ${audioVoice}` : ''})`);
                }
              } catch (sendError) {
                console.error('❌ Erro ao enviar áudio:', sendError.message);
                // Tentar fallback com sendFile
                await client.sendFile(message.from, tempAudioFile, 'audio.mp3', aiResponse);
              }
              
              // Limpar arquivo temporário
              fs.unlinkSync(tempAudioFile);
            } else {
              // Se falhar, enviar como texto
              await client.sendText(message.from, textToSendClient);
              console.log('✅ Resposta enviada como texto (fallback)');
            }
          } catch (audioError) {
            console.error('❌ Erro ao enviar áudio, enviando como texto:', audioError.message);
            await client.sendText(message.from, textToSendClient);
          }
        } else {
          // Enviar resposta de texto normalmente
          await client.sendText(message.from, textToSendClient);
          console.log('✅ Resposta enviada:', textToSendClient);
        }
        
        // Incrementar contador de uso
        await incrementMessageUsage(userId);
        
        // Salvar resposta da IA
        const responseRef = conversationMessagesRef(userId, sanitizedNumber).push();
        await responseRef.set({
          from: message.to || '',
          to: message.from || '',
          body: (isAudioMessage ? aiResponse : textToSendClient) || '',
          timestamp: new Date().toISOString(),
          type: isAudioMessage ? 'ptt' : 'chat',
          isFromMe: true,
          aiGenerated: true,
          isAudio: isAudioMessage,
          audioBase64: responseAudioBase64 || null
        });
        
        // ============================================
        // STRIPE: antes de detectAgentQuestion — evita que “whatsapp/e-mail” na mesma frase do link quebre o fluxo
        // ============================================
        const paymentProvider = (aiConfig?.paymentProvider || 'stripe').toLowerCase();
        const stripeTrigger = shouldRunAutoStripeCheckout(
          aiResponse,
          paymentProvider,
          stripeCheckoutFromMarker
        );
        const aiTriggeredStripeCheckout = stripeTrigger.go;
        if (aiTriggeredStripeCheckout) {
          console.log(
            `🎯 Checkout Stripe (${stripeTrigger.reason}) — gerando link de pagamento...`
          );
          await sleepMs(450);
          await enqueueStripeCheckoutForChat(userId, message.from, sanitizedNumber, pricingWaRef);
        }
        
        // ============================================
        // DETECTAR SE O AGENTE FEZ UMA PERGUNTA (nome, cpf, email)
        // ============================================
        await detectAgentQuestion(userId, sanitizedNumber, aiResponse);
        
        // ============================================
        // DETECTAR E SALVAR AGENDAMENTOS AUTOMATICAMENTE
        // ============================================
        await detectAndSaveAppointment(userId, message.from, aiResponse, sanitizedNumber);
        
        // Detectar produtos mencionados e enviar imagens automaticamente
        const mentionedItems = detectMentionedProducts(
          aiResponse,
          aiResult.catalogItemsMap,
          messageText
        );
        const sendProductImages = aiConfig?.showCatalogImagesWhenOffering !== false;
        const catalogImagesOncePerConversation = aiConfig?.catalogImagesOncePerConversation !== false;
        const allowCatalogAuxResend = userWantsCatalogAuxResend(messageText);
        const catalogPhotoResendOnly =
          userWantsCatalogPhotoResend(messageText) && !userWantsCatalogFullCardResend(messageText);

        let sentFullCatalogImageThisMessage = false;
        
        if (mentionedItems.length > 0) {
          console.log(`📸 Detectados ${mentionedItems.length} produto(s) na resposta`);
          
          // Enviar produtos/serviços mencionados
          for (const item of mentionedItems) {
            try {
              const dedupeKey = catalogImageDedupeKey(item);
              const metaRef = conversationAssistantMetaRef(userId, sanitizedNumber);
              const auxSnap = await metaRef.child(`sent_catalog_aux/${dedupeKey}`).once('value');
              const legacyImgSnap = await metaRef.child(`sent_catalog_images/${dedupeKey}`).once('value');
              const hadPriorCatalogOffer = auxSnap.exists() || legacyImgSnap.exists();
              
              if (catalogImagesOncePerConversation && !allowCatalogAuxResend && hadPriorCatalogOffer) {
                const photoNeverSent = !!(item.image && sendProductImages && !legacyImgSnap.exists());
                if (!photoNeverSent) {
                  if (!auxSnap.exists() && legacyImgSnap.exists()) {
                    await markSentCatalogAux(userId, sanitizedNumber, dedupeKey, item.name);
                    console.log(
                      `📋 Migrado legado sent_catalog_images → omitindo card extra para: ${item.name}`
                    );
                  } else {
                    console.log(
                      `📋 Card do catálogo já enviado para: ${item.name} — omitindo mensagem extra`
                    );
                  }
                  continue;
                }
                console.log(
                  `📸 Card em texto já registado, mas a foto de ${item.name} ainda não saiu — enviando agora`
                );
              }
              
              let skipImageAlreadySent = false;
              if (
                catalogImagesOncePerConversation &&
                sendProductImages &&
                item.image &&
                !allowCatalogAuxResend
              ) {
                const sentSnap = await metaRef.child(`sent_catalog_images/${dedupeKey}`).once('value');
                if (sentSnap.exists()) {
                  skipImageAlreadySent = true;
                  console.log(`📸 Foto já enviada nesta conversa para: ${item.name} (${dedupeKey})`);
                }
              }
              
              const shouldSendProductImage =
                item.image && sendProductImages && !skipImageAlreadySent;
              
              // Texto completo do card (legenda longa). Na 2ª vez, se só pediram foto: legenda mínima.
              let productCardText = `📦 *${item.name}*\n`;
              
              // Adicionar preço preferindo moeda do país do cliente, quando configurada no catálogo.
              const customerPrice = selectCatalogPriceForCustomer(item, pricingWaRef);
              const priceLine = customerPrice
                ? formatCatalogPriceForMessage(customerPrice.price, customerPrice.currency)
                : formatCatalogPriceForMessage(item.price, item.currency);
              if (priceLine) {
                productCardText += `💰 ${priceLine}\n\n`;
              } else {
                productCardText += `\n`;
              }
              
              // Adicionar descrição se disponível
              if (item.description) {
                productCardText += `${item.description}\n\n`;
              }
              
              // Adicionar link se disponível
              if (item.link) {
                if (!customerPrice && (item.price === null || item.price === undefined)) {
                  productCardText += `🔗 Acesse o link para ver o preço e mais informações:\n${item.link}`;
                } else {
                  productCardText += `🔗 Link para adesão: ${item.link}`;
                }
              }
              
              const usePhotoOnlyCaption =
                catalogImagesOncePerConversation &&
                catalogPhotoResendOnly &&
                hadPriorCatalogOffer &&
                shouldSendProductImage;
              const imageCaption = usePhotoOnlyCaption ? `📦 *${item.name}*` : productCardText;
              
              // Se tiver imagem e envio de fotos ativo, enviar imagem com legenda
              if (shouldSendProductImage) {
                console.log(
                  usePhotoOnlyCaption
                    ? `📤 Reenviando só a foto (legenda curta): ${item.name}`
                    : `📤 Enviando imagem de: ${item.name}`
                );

                const media = await prepareCatalogMediaForWhatsApp(item.image);
                if (!media) {
                  throw new Error(
                    'foto do catálogo vazia ou num formato que o servidor não conseguiu ler'
                  );
                }
                console.log(
                  `📤 Mídia pronta (${media.kind}, ${Math.round(media.dataUrl.length / 1024)} KB em base64) para: ${item.name}`
                );
                await sendWhatsAppCatalogImage(client, message.from, media, imageCaption);

                console.log(`✅ Imagem enviada: ${item.name}`);

                if (!usePhotoOnlyCaption) {
                  sentFullCatalogImageThisMessage = true;
                }
                
                if (catalogImagesOncePerConversation) {
                  try {
                    await metaRef.child(`sent_catalog_images/${dedupeKey}`).set({
                      at: new Date().toISOString(),
                      name: item.name
                    });
                  } catch (metaErr) {
                    console.warn('⚠️ assistant_meta sent_catalog_images:', metaErr.message);
                  }
                  await markSentCatalogAux(userId, sanitizedNumber, dedupeKey, item.name);
                }
                
                // Salvar envio da imagem no histórico
                const imageRef = conversationMessagesRef(userId, sanitizedNumber).push();
                const historyMedia =
                  media.dataUrl && media.dataUrl.length <= 400000 ? media.dataUrl : null;
                await imageRef.set({
                  from: message.to || '',
                  to: message.from || '',
                  body: imageCaption,
                  imageUrl: media.kind === 'image' && /^https?:\/\//i.test(item.image) ? item.image : null,
                  imageBase64: historyMedia,
                  timestamp: new Date().toISOString(),
                  type: media.kind === 'video' ? 'video' : 'image',
                  isFromMe: true,
                  aiGenerated: true,
                  productName: item.name
                });

                await setLastOfferedCheckoutProduct(userId, sanitizedNumber, item);
                
                // Aguardar um pouco entre imagens para não sobrecarregar
                await new Promise(resolve => setTimeout(resolve, 1000));
              } else if (item.link && !shouldSendProductImage) {
                // Sem envio de imagem nesta rodada: texto com link (ou só link)
                console.log(`📤 Enviando informações de: ${item.name} (texto com link)`);
                
                await client.sendText(message.from, productCardText);
                
                console.log(`✅ Informações enviadas: ${item.name}`);
                
                if (catalogImagesOncePerConversation) {
                  await markSentCatalogAux(userId, sanitizedNumber, dedupeKey, item.name);
                }
                
                // Salvar envio no histórico
                const textRef = conversationMessagesRef(userId, sanitizedNumber).push();
                await textRef.set({
                  from: message.to || '',
                  to: message.from || '',
                  body: productCardText,
                  timestamp: new Date().toISOString(),
                  type: 'text',
                  isFromMe: true,
                  aiGenerated: true,
                  productName: item.name,
                  productLink: item.link
                });

                await setLastOfferedCheckoutProduct(userId, sanitizedNumber, item);
                
                // Aguardar um pouco entre mensagens
                await new Promise(resolve => setTimeout(resolve, 1000));
              } else if (item.image && (!sendProductImages || skipImageAlreadySent)) {
                console.log(
                  `📤 Enviando só texto (${!sendProductImages ? 'fotos desativadas' : 'foto já enviada nesta conversa'}): ${item.name}`
                );
                await client.sendText(message.from, productCardText);
                if (catalogImagesOncePerConversation) {
                  await markSentCatalogAux(userId, sanitizedNumber, dedupeKey, item.name);
                }
                const textRef = conversationMessagesRef(userId, sanitizedNumber).push();
                await textRef.set({
                  from: message.to || '',
                  to: message.from || '',
                  body: productCardText,
                  timestamp: new Date().toISOString(),
                  type: 'text',
                  isFromMe: true,
                  aiGenerated: true,
                  productName: item.name
                });

                await setLastOfferedCheckoutProduct(userId, sanitizedNumber, item);
                await new Promise(resolve => setTimeout(resolve, 1000));
              }
            } catch (itemError) {
              console.error(`❌ Erro ao processar item ${item.name}:`, formatUnknownError(itemError));
              // Continuar mesmo se houver erro
            }
          }

          if (
            catalogClosingDeferred &&
            sentFullCatalogImageThisMessage &&
            !isAudioMessage
          ) {
            await client.sendText(message.from, CATALOG_CLOSING_QUESTION_PT);
            const closingRef = conversationMessagesRef(userId, sanitizedNumber).push();
            await closingRef.set({
              from: message.to || '',
              to: message.from || '',
              body: CATALOG_CLOSING_QUESTION_PT,
              timestamp: new Date().toISOString(),
              type: 'chat',
              isFromMe: true,
              aiGenerated: true,
              catalogClosingAfterCard: true
            });
            console.log('✅ Pergunta de fecho enviada após card do catálogo');
          }
        }
        
        // Pedido explícito do link ou frase de compra (não só "sim" isolado — isso fica para o gatilho da resposta da IA)
        // (tryAutoGenerateStripeLink resolve o item pelas últimas mensagens / last_offered_checkout_product)
        const paymentProviderForIntent = (aiConfig?.paymentProvider || 'stripe').toLowerCase();
        const wantsPaymentLink =
          detectExplicitPaymentLinkRequest(message.body) ||
          detectPurchaseIntentExcludingBareAffirmation(message.body);
        
        if (
          paymentProviderForIntent === 'stripe' &&
          wantsPaymentLink &&
          !aiTriggeredStripeCheckout
        ) {
          await sleepMs(450);
          await enqueueStripeCheckoutForChat(userId, message.from, sanitizedNumber, pricingWaRef);
        } else if (paymentProviderForIntent === 'manual' && wantsPaymentLink) {
          const integrations = await getIntegrationsConfig(userId);
          const manualMessage = aiConfig?.paymentManualMessage || 'Pagamento manual selecionado. Aguarde o envio do link.';
          const paymentNotice = manualMessage;
          await client.sendText(message.from, paymentNotice);

          const paymentMsgRef = conversationMessagesRef(userId, sanitizedNumber).push();
          await paymentMsgRef.set({
            from: message.to || '',
            to: message.from || '',
            body: paymentNotice,
            timestamp: new Date().toISOString(),
            type: 'payment_notice',
            isFromMe: true
          });
        }
      } else {
        console.log('⚠️ Configuração de IA não encontrada ou incompleta');
      }
    }
  } catch (error) {
    console.error('❌ Erro ao processar mensagem:', error);
    return false;
  }
  return true;
}

// Função para substituir variáveis de template pelos dados do cliente do CRM
async function replaceTemplateVariables(text, userId, contactNumber) {
  if (!text || typeof text !== 'string') {
    return text;
  }
  
  // Verificar se há variáveis no texto
  if (!text.includes('{{')) {
    return text;
  }
  
  try {
    // Buscar dados do cliente no CRM
    const crmKey = customerDataKeyFromChatKey(contactNumber);
    const customerDataRef = db.ref(`customerData/${userId}/${crmKey}`);
    const customerSnapshot = await customerDataRef.once('value');
    const customerData = customerSnapshot.val() || {};
    
    const telefoneFmt =
      customerData.mobilePhone && String(customerData.mobilePhone).replace(/\D/g, '').length >= 8
        ? `+${String(customerData.mobilePhone).replace(/\D/g, '')}`
        : String(customerData.phone || customerData.originalPhone || '')
            .replace(/@c\.us$/i, '')
            .replace(/@lid$/i, ' (WhatsApp LID)')
            .trim() || 'telefone não cadastrado';
    
    // Mapeamento de variáveis para dados do cliente
    const variables = {
      // Dados básicos
      '{{nome}}': customerData.name || 'Cliente',
      '{{name}}': customerData.name || 'Cliente',
      '{{email}}': customerData.email || 'email não cadastrado',
      '{{telefone}}': telefoneFmt,
      '{{phone}}': telefoneFmt,
      '{{cpf}}': customerData.cpfCnpj || 'CPF não cadastrado',
      '{{cpfCnpj}}': customerData.cpfCnpj || 'CPF/CNPJ não cadastrado',
      '{{cnpj}}': customerData.cpfCnpj || 'CNPJ não cadastrado',
      
      // Endereço
      '{{endereco}}': customerData.address ? 
        `${customerData.address.street || ''}, ${customerData.address.number || ''}`.trim() || 
        'endereço não cadastrado' : 'endereço não cadastrado',
      '{{address}}': customerData.address ? 
        `${customerData.address.street || ''}, ${customerData.address.number || ''}`.trim() || 
        'endereço não cadastrado' : 'endereço não cadastrado',
      '{{rua}}': customerData.address?.street || 'rua não cadastrada',
      '{{street}}': customerData.address?.street || 'rua não cadastrada',
      '{{numero}}': customerData.address?.number || 'número não cadastrado',
      '{{number}}': customerData.address?.number || 'número não cadastrado',
      '{{complemento}}': customerData.address?.complement || 'sem complemento',
      '{{complement}}': customerData.address?.complement || 'sem complemento',
      '{{bairro}}': customerData.address?.neighborhood || 'bairro não cadastrado',
      '{{neighborhood}}': customerData.address?.neighborhood || 'bairro não cadastrado',
      '{{cidade}}': customerData.address?.city || 'cidade não cadastrada',
      '{{city}}': customerData.address?.city || 'cidade não cadastrada',
      '{{estado}}': customerData.address?.state || 'estado não cadastrado',
      '{{state}}': customerData.address?.state || 'estado não cadastrado',
      '{{cep}}': customerData.address?.cep || 'CEP não cadastrado',
      
      // Dados customizados do CRM (ex: {{campo_customizado}})
    };
    
    // Substituir variáveis básicas
    let replacedText = text;
    for (const [variable, value] of Object.entries(variables)) {
      const regex = new RegExp(variable.replace(/[{}]/g, '\\$&'), 'gi');
      replacedText = replacedText.replace(regex, value);
    }
    
    // Processar dados customizados do CRM (campos que o usuário criou)
    if (customerData.customData && typeof customerData.customData === 'object') {
      for (const [key, value] of Object.entries(customerData.customData)) {
        // Permitir {{campo_customizado}} ou {{campoCustomizado}}
        const variableName = key.replace(/([A-Z])/g, '_$1').toLowerCase(); // Converter camelCase para snake_case
        const regex1 = new RegExp(`\\{\\{${key}\\}\\}`, 'gi');
        const regex2 = new RegExp(`\\{\\{${variableName}\\}\\}`, 'gi');
        replacedText = replacedText.replace(regex1, String(value || 'não cadastrado'));
        replacedText = replacedText.replace(regex2, String(value || 'não cadastrado'));
      }
    }
    
    console.log('🔄 Variáveis substituídas no texto:', text !== replacedText ? 'Sim' : 'Não');
    if (text !== replacedText) {
      console.log('   Original:', text.substring(0, 100) + (text.length > 100 ? '...' : ''));
      console.log('   Substituído:', replacedText.substring(0, 100) + (replacedText.length > 100 ? '...' : ''));
    }
    
    return replacedText;
  } catch (error) {
    console.error('❌ Erro ao substituir variáveis de template:', error);
    // Em caso de erro, retornar texto original
    return text;
  }
}

// Gerar resposta com IA
function formatCatalogPriceForMessage(price, currencyCode) {
  if (price === null || price === undefined || price === '') return null;
  const num = Number(price);
  if (!Number.isFinite(num)) return null;
  const code = String(currencyCode || 'BRL').toUpperCase();
  try {
    return new Intl.NumberFormat('pt-BR', { style: 'currency', currency: code }).format(num);
  } catch {
    return `${code} ${num.toFixed(2)}`;
  }
}

/**
 * Chars por token (estimativa). PT + emoji + markdown gasta mais tokens que inglês;
 * 3.5 subestimava (~6800 est. vs ~9500 reais na API).
 */
const AI_CHARS_PER_TOKEN_EST = 2.25;
function estimateTokensFromText(text) {
  return Math.ceil(String(text || '').length / AI_CHARS_PER_TOKEN_EST);
}

function truncateAiBlock(text, maxLen, suffix) {
  const s = String(text || '');
  if (s.length <= maxLen) return s;
  const suf = suffix || '…';
  const n = Math.max(0, maxLen - suf.length);
  return s.slice(0, n) + suf;
}

/** Orçamento de tokens de entrada conforme modelo (evita context_length_exceeded). */
function getMaxInputTokenBudget(modelId, responseMaxTokens) {
  const m = String(modelId || '').toLowerCase();
  const out = Math.min(4096, Math.max(256, Number(responseMaxTokens) || 1024));
  const margin = 320;
  const shortWindow = Math.max(2800, 8192 - out - margin);

  if (m.includes('128k') || m.includes('128000')) return 100000;
  if (m.includes('32k')) return 28000;
  if (m.includes('16k')) return 14000;
  if (m.includes('gpt-4o-mini')) return 120000;
  if (m.includes('gpt-4o')) return 120000;
  if (m.includes('o1') || m.includes('o3')) return 80000;
  if (m.includes('gpt-4-turbo') || m.includes('turbo-preview')) return 100000;
  if (m.includes('gpt-4-32k')) return Math.max(8000, 32768 - out - margin);
  if (m.includes('gpt-3.5-turbo') && m.includes('16k')) return 14000;
  if (m.includes('gpt-3.5-turbo')) return shortWindow;
  if (m.includes('gpt-4.')) return 120000;
  if (m.includes('gpt-4')) return shortWindow;
  return shortWindow;
}

/** Modelos com janela grande (não aplicar corte agressivo de orçamento). */
function isLongContextModelId(modelId) {
  const m = String(modelId || '').toLowerCase();
  return (
    m.includes('128k') ||
    m.includes('128000') ||
    m.includes('32k') ||
    (m.includes('16k') && !m.includes('8k')) ||
    m.includes('gpt-4o') ||
    m.includes('o1') ||
    m.includes('o3') ||
    m.includes('gpt-4-turbo') ||
    m.includes('turbo-preview') ||
    m.includes('gpt-4-32k') ||
    /gpt-4\.\d/.test(m)
  );
}

/**
 * Folga para modelos ~8k: a contagem real da OpenAI costuma ser > estimativa por caracteres.
 */
function applyInputBudgetSafetyMargin(nominalBudget, modelId) {
  if (nominalBudget > 10000 || isLongContextModelId(modelId)) return nominalBudget;
  return Math.max(2000, Math.floor(nominalBudget * 0.52));
}

/**
 * Reduz sistema + histórico + última mensagem até caber em maxInputTokens.
 */
function shrinkChatPromptToBudget(systemPrompt, historyMessages, lastUserContent, maxInputTokens) {
  let sys = String(systemPrompt || '');
  let hist = (historyMessages || []).map((x) => ({
    role: x.role === 'assistant' ? 'assistant' : 'user',
    content: String(x.content || '').slice(0, 4000)
  }));
  let user = String(lastUserContent || 'Olá').slice(0, 4000);

  const totalEst = () =>
    estimateTokensFromText(sys) +
    hist.reduce((a, h) => a + estimateTokensFromText(h.content), 0) +
    estimateTokensFromText(user);

  if (hist.length > 8) {
    hist = hist.slice(-8);
  }

  let iterations = 0;
  while (totalEst() > maxInputTokens && iterations < 80) {
    iterations++;
    if (hist.length > 1) {
      hist.shift();
      continue;
    }
    if (sys.length > 10000) {
      sys = truncateAiBlock(
        sys,
        Math.floor(sys.length * 0.8),
        '\n\n[… contexto truncado por limite do modelo — priorize instruções e catálogo acima.]'
      );
      continue;
    }
    if (user.length > 600) {
      user = truncateAiBlock(user, 600, '…');
      continue;
    }
    if (hist.length === 1 && hist[0].content.length > 500) {
      hist = [
        {
          ...hist[0],
          content: truncateAiBlock(hist[0].content, Math.floor(hist[0].content.length * 0.7), '…')
        }
      ];
      continue;
    }
    if (sys.length > 5000) {
      sys = truncateAiBlock(sys, 5000, '\n[…]');
      continue;
    }
    break;
  }

  if (iterations > 0) {
    console.warn('⚠️ [IA] Contexto ajustado para o limite do modelo:', {
      iterations,
      estTokensApprox: totalEst(),
      maxInputTokens,
      mensagensHistorico: hist.length,
      charsSistema: sys.length
    });
  }
  return { systemPrompt: sys, history: hist, user };
}

const MAX_CATALOG_ITEMS_AI = 30;
const MAX_CATALOG_DESC_CHARS_AI = 300;

async function generateAIResponse(userId, contactNumber, userMessage, aiConfig, pricingRef = null) {
  try {
    const catalogPricingRef = pricingRef || contactNumber;
    const HISTORY_FETCH = 12;
    const messagesSnapshot = await conversationMessagesRef(userId, contactNumber)
      .orderByChild('timestamp')
      .limitToLast(HISTORY_FETCH)
      .once('value');

    const rawRows = [];
    messagesSnapshot.forEach((child) => {
      const msg = child.val();
      if (msg.body && typeof msg.body === 'string' && msg.body.trim() !== '') {
        rawRows.push({
          ts: msg.timestamp || '',
          role: msg.isFromMe ? 'assistant' : 'user',
          content: msg.body.trim()
        });
      }
    });
    rawRows.sort((a, b) => String(a.ts).localeCompare(String(b.ts)));

    let messages = rawRows.map(({ role, content }) => ({ role, content }));

    const userTrim = String(userMessage || '').trim();
    if (userTrim && messages.length > 0) {
      const last = messages[messages.length - 1];
      if (last.role === 'user' && last.content.trim() === userTrim) {
        messages = messages.slice(0, -1);
      }
    }
    
    // Buscar dados da empresa para contexto
    const companySnapshot = await db.ref(`users/data/${userId}/company_profile`).once('value');
    const company = companySnapshot.val() || {};
    
    // Buscar configurações do assistente para verificar o que incluir
    const assistantSettingsSnapshot = await db.ref(`users/data/${userId}/assistant_settings`).once('value');
    const assistantSettings = assistantSettingsSnapshot.val() || {};
    
    // Buscar catálogo de produtos/serviços (respeitando as configurações)
    const catalogSnapshot = await db.ref(`users/data/${userId}/catalog_items`).once('value');
    const catalogProducts = [];
    const catalogServices = [];
    const catalogItemsMap = {}; // Mapa para buscar itens por nome
    
    const catalogProductCategories = (assistantSettings.catalogProductCategories || []).map((c) => String(c).toLowerCase());
    const catalogServiceCategories = (assistantSettings.catalogServiceCategories || []).map((c) => String(c).toLowerCase());

    if (catalogSnapshot.exists()) {
      catalogSnapshot.forEach((child) => {
        const item = child.val();
        if (item.type === 'product' && assistantSettings.includeCatalogProducts) {
          const categoryMatch = !catalogProductCategories.length ||
            (item.category && catalogProductCategories.includes(String(item.category).toLowerCase()));
          if (!categoryMatch) return;
          const productData = {
            catalogItemId: child.key,
            name: item.name,
            description: item.description || '',
            price: item.price !== null && item.price !== undefined && item.price !== '' ? item.price : null,
            currency: String(item.currency || 'BRL').toUpperCase() || 'BRL',
            pricesByCurrency: normalizeCatalogPricesByCurrency(item.pricesByCurrency),
            stock: item.stockQuantity || 0,
            image: item.image || null,
            link: item.link || null,
            category: item.category || '',
            tvLoginProduct: !!item.tvLoginProduct,
            tvPlanKey: item.tvPlanKey || ''
          };
          catalogProducts.push(productData);
          catalogItemsMap[item.name.toLowerCase()] = productData;
        } else if (item.type === 'service' && assistantSettings.includeCatalogServices) {
          const categoryMatch = !catalogServiceCategories.length ||
            (item.category && catalogServiceCategories.includes(String(item.category).toLowerCase()));
          if (!categoryMatch) return;
          const serviceData = {
            catalogItemId: child.key,
            name: item.name,
            description: item.description || '',
            price: item.price !== null && item.price !== undefined && item.price !== '' ? item.price : null,
            currency: String(item.currency || 'BRL').toUpperCase() || 'BRL',
            pricesByCurrency: normalizeCatalogPricesByCurrency(item.pricesByCurrency),
            capacity: item.stockQuantity || 0,
            image: item.image || null,
            link: item.link || null,
            category: item.category || ''
          };
          catalogServices.push(serviceData);
          catalogItemsMap[item.name.toLowerCase()] = serviceData;
        }
      });
    }

    if (catalogProducts.length > MAX_CATALOG_ITEMS_AI) {
      catalogProducts.splice(MAX_CATALOG_ITEMS_AI);
    }
    if (catalogServices.length > MAX_CATALOG_ITEMS_AI) {
      catalogServices.splice(MAX_CATALOG_ITEMS_AI);
    }
    
    // Acessos TV realmente disponíveis (exclui vendidos e reservas ainda ativas — NUNCA enviar credenciais ao modelo)
    const tvLoginsSnapshot = await db.ref(`users/data/${userId}/tv_logins`).once('value');
    const tvStockByPlan = {};
    if (tvLoginsSnapshot.exists()) {
      const nowTv = Date.now();
      tvLoginsSnapshot.forEach((child) => {
        const item = child.val() || {};
        if (!tvLoginRowIsAvailable(item, nowTv)) return;
        const pk = normalizePlanKey(item.planKey || item.planName || '');
        if (!pk) return;
        tvStockByPlan[pk] = (tvStockByPlan[pk] || 0) + 1;
      });
    }
    const tvReserveMinAi = getTvReservationMinutes();

    // Construir prompt do sistema com contexto (base limitada para não estourar o modelo)
    let systemPrompt = truncateAiBlock(
      aiConfig.systemPrompt || 'Você é um assistente virtual prestativo.',
      14000,
      '\n\n[… instruções iniciais truncadas — mantenha tom e regras já descritos acima.]'
    );

    // Reconhecer cliente que já comprou (LID @lid vs número real no CRM)
    const crmKeyCtx = customerDataKeyFromChatKey(contactNumber);
    const crmSnapCtx = await db.ref(`customerData/${userId}/${crmKeyCtx}`).once('value');
    const crmCtx = crmSnapCtx.val() || {};
    const mobileCtx = crmCtx.mobilePhone ? String(crmCtx.mobilePhone).replace(/\D/g, '') : '';
    if (tvLoginsSnapshot.exists()) {
      const planNames = [];
      tvLoginsSnapshot.forEach((child) => {
        const v = child.val() || {};
        if (v.status !== 'sold') return;
        const jidSrc = v.soldToWhatsAppJid || v.soldToPhone || '';
        const jDigits = String(jidSrc).replace(/\D/g, '');
        const blobD = `${v.soldToPhone || ''}|${v.soldToWhatsAppJid || ''}`.replace(/\D/g, '');
        const matchChat = crmKeyCtx && jDigits && jDigits === crmKeyCtx;
        const matchMobile = mobileCtx.length >= 8 && blobD.includes(mobileCtx);
        if (matchChat || matchMobile) {
          planNames.push(v.planName || v.planKey || 'TV/Wplay');
        }
      });
      if (planNames.length) {
        systemPrompt += `\n\n📌 **Cliente / pagamento (uso interno):** ${
          mobileCtx ? `Telefone salvo no CRM deste chat: +${mobileCtx}. ` : ''
        }Consta venda de acesso já registrada para este WhatsApp ou este número: ${[...new Set(planNames)].join(
          ', '
        )}. Se o cliente disser que já comprou, perguntar se é cliente ou citar o próprio número (${mobileCtx ? `ex.: +${mobileCtx}` : 'número informado no cadastro'}), confirme que consta como cliente com acesso — não diga que não encontra o cadastro por causa só do formato do WhatsApp (LID).`;
      }
    }
    
    // IMPORTANTE: NÃO substituir variáveis no systemPrompt ainda!
    // As variáveis {{nome}}, {{email}}, etc. devem permanecer no prompt
    // para que a IA as inclua na resposta, e depois substituímos na resposta final
    
    if (company.companyName) {
      systemPrompt += `\n\nVocê trabalha para a empresa: ${company.companyName}`;
    }
    
    if (company.whatsappNumber) {
      systemPrompt += `\nNúmero de contato: ${company.whatsappNumber}`;
    }
    
    // Incluir produtos no contexto se habilitado
    if (catalogProducts.length > 0) {
      systemPrompt += `\n\n📦 PRODUTOS DISPONÍVEIS:\n`;
      catalogProducts.forEach((product, index) => {
        systemPrompt += `${index + 1}. ${product.name}`;
        const priceForCustomer = selectCatalogPriceForCustomer(product, catalogPricingRef);
        const priceLbl = priceForCustomer
          ? formatCatalogPriceForMessage(priceForCustomer.price, priceForCustomer.currency)
          : formatCatalogPriceForMessage(product.price, product.currency);
        if (priceLbl) {
          systemPrompt += ` - ${priceLbl}`;
        } else {
          systemPrompt += ` - Preço disponível no link`;
        }
        if (product.description) {
          systemPrompt += ` - ${truncateAiBlock(product.description, MAX_CATALOG_DESC_CHARS_AI)}`;
        }
        if (product.tvLoginProduct && product.tvPlanKey) {
          const pk = normalizePlanKey(product.tvPlanKey);
          const tvN = tvStockByPlan[pk] || 0;
          systemPrompt += ` [TV/WPLAY — chave do plano: ${pk}`;
          if (tvN < 1) {
            systemPrompt += ` — SEM ACESSOS DISPONÍVEIS (vendidos/reservados); oriente o cliente a tentar de novo em ~${tvReserveMinAi} min]`;
          } else {
            systemPrompt += ` — ${tvN} acesso(s) livre(s) agora]`;
          }
        } else if (typeof product.stock === 'number' && product.stock < 1) {
          systemPrompt += ` [FORA DE ESTOQUE — não finalize venda nem envie link de pagamento]`;
        }
        if (product.image) systemPrompt += ` [TEM FOTO DISPONÍVEL]`;
        if (product.link) systemPrompt += ` [TEM LINK PARA ADESÃO DISPONÍVEL]`;
        systemPrompt += '\n';
      });
    }
    
    // Incluir serviços no contexto se habilitado
    if (catalogServices.length > 0) {
      systemPrompt += `\n\n🛠️ SERVIÇOS DISPONÍVEIS:\n`;
      catalogServices.forEach((service, index) => {
        systemPrompt += `${index + 1}. ${service.name}`;
        const priceForCustomer = selectCatalogPriceForCustomer(service, catalogPricingRef);
        const priceLbl = priceForCustomer
          ? formatCatalogPriceForMessage(priceForCustomer.price, priceForCustomer.currency)
          : formatCatalogPriceForMessage(service.price, service.currency);
        if (priceLbl) {
          systemPrompt += ` - ${priceLbl}`;
        } else {
          systemPrompt += ` - Preço disponível no link`;
        }
        if (service.description) {
          systemPrompt += ` - ${truncateAiBlock(service.description, MAX_CATALOG_DESC_CHARS_AI)}`;
        }
        if (typeof service.capacity === 'number' && service.capacity < 1) {
          systemPrompt += ` [SEM CAPACIDADE/VAGAS — não finalize venda nem envie link de pagamento]`;
        }
        if (service.image) systemPrompt += ` [TEM FOTO DISPONÍVEL]`;
        if (service.link) systemPrompt += ` [TEM LINK PARA ADESÃO DISPONÍVEL]`;
        systemPrompt += '\n';
      });
    }
    
    // Instruções adicionais se houver produtos/serviços
    if (catalogProducts.length > 0 || catalogServices.length > 0) {
      const sendCatalogImages = assistantSettings.showCatalogImagesWhenOffering !== false;
      const catalogImagesOncePerConversation = assistantSettings.catalogImagesOncePerConversation !== false;
      const imageInstruction = sendCatalogImages
        ? catalogImagesOncePerConversation
          ? '- Catálogo com foto: na primeira vez que você oferecer cada item (nome completo), o sistema envia o card completo (foto + legenda com preço/descrição/link). Nas menções seguintes do MESMO item, o sistema NÃO manda card nem foto — responda só no texto (dúvidas como “e quanto a futebol?” não disparam reenvio). Se o cliente pedir explicitamente foto/imagem de novo, o sistema manda só a foto com legenda curta; se pedir preço, descrição, detalhes ou link de novo, reenvia o card completo'
          : '- Os itens do catálogo têm foto cadastrada: ao mencionar o nome completo do produto/serviço, o sistema pode enviar a imagem automaticamente no WhatsApp em cada menção'
        : '- O envio automático de fotos no WhatsApp está desativado nas configurações do assistente: descreva bem os itens em texto e não prometa envio automático de imagens';
      const catalogCardMinimalOffer = sendCatalogImages
        ? `\n\n🖼️ **PRIMEIRA OFERTA COM FOTO NO CATÁLOGO (OBRIGATÓRIO):**
- O WhatsApp recebe **logo a seguir** à tua mensagem o **card** (imagem + legenda com preço e toda a descrição/benefícios). **Não escrevas** no texto: preço, valores em moeda, listas numeradas, bullets nem parágrafos que repitam o que já vai na legenda do card.
- A tua mensagem fica **só** com: **(A)** saudação/apresentação (Felipe + Wplay/TV conforme as tuas regras), no máximo 2 frases curtas; **(B)** uma linha com o **nome completo exato** do produto/serviço tal como no catálogo (obrigatório para o sistema enviar o card). **Não** coloques pergunta de fecho nem call-to-action nesta mensagem — o sistema envia **automaticamente**, numa mensagem separada **depois** do card, a frase exata: Deseja aproveitar esse valor e fechar agora?
- **Proibido** escrever qualquer texto entre colchetes [assim] na resposta ao cliente (ex.: instruções internas tipo “envia imagem”); o cliente vê tudo o que escreves. **Proibido** escrever “Quer aproveitar…” ou “Deseja aproveitar…” — isso só o servidor envia, depois do card.
- **Não** antecipar nesta mensagem FAQs longas, “informações importantes”, compatibilidade de aparelhos ou suporte — isso só quando o cliente **perguntar** noutra mensagem.
- **Checkout Stripe nesta mesma resposta:** se for o momento do pagamento, a **última linha** da tua mensagem deve ser **apenas** ${STRIPE_CHECKOUT_MARKER} (o sistema trata o link). Nesse caso também **não** escrevas a pergunta de fecho no texto.`
        : '';
      const payProvCat = (aiConfig?.paymentProvider || 'stripe').toLowerCase();
      const stripeMarkerInstr =
        payProvCat === 'stripe'
          ? `\n💳 **PAGAMENTO STRIPE (OBRIGATÓRIO quando for enviar o link de checkout):**
- Quando já tiveres os dados pedidos (nome, e-mail, etc.) e for o momento de gerar o pagamento, na **última linha** da tua resposta coloca **apenas** isto: ${STRIPE_CHECKOUT_MARKER}
- O sistema remove essa linha antes do cliente ver e **garante** o envio do link. Nas linhas anteriores, escreve em linguagem natural (ex.: que envias o link já a seguir).
- Não uses esta linha se ainda estiveres a recolher dados ou se não for para pagar neste momento.`
          : '';
      systemPrompt += `\n⚠️ INSTRUÇÕES IMPORTANTES:
- Você DEVE mencionar e oferecer esses produtos/serviços quando relevante
- Seja proativo e sugira produtos/serviços que possam ajudar o cliente quando fizer sentido
- Quando listar itens **sem** envio de card (sem foto no catálogo ou item já oferecido antes nesta conversa só em texto), podes usar até 1 linha de descrição. Na **primeira oferta com card** (foto + legenda automáticos), **não** descrevas preço nem benefícios no texto — regra 🖼️ acima.
- Itens marcados como FORA DE ESTOQUE, SEM CAPACIDADE ou SEM ACESSOS TV: informe o cliente com clareza; NÃO prometa venda nem link de pagamento para esse item. Para TV indisponível, explique que pode tentar de novo em cerca de ${tvReserveMinAi} minutos (reservas temporárias expiram).
- Para itens disponíveis, não precisa citar números de estoque na conversa
${imageInstruction}
${catalogCardMinimalOffer}
${stripeMarkerInstr}

🎯 **CRÍTICO - CONFIRMAÇÃO DE PRODUTO:**
- Quando o cliente escolher/clicar em um produto, inclua sempre o **nome COMPLETO exato** na resposta.
- Na **primeira oferta com card automático** (foto), **não** ponha a pergunta de fecho no texto — o servidor envia-a após o card (regra 🖼️). Se for checkout Stripe na mesma resposta, última linha só com o marcador.
- Noutras fases (ex.: quantidade, confirmação de pedido), pode perguntar de forma curta (ex.: unidades), mantendo o nome completo do item.
- Isso é ESSENCIAL para o sistema processar o pedido corretamente

📄 **COMPROVANTES E NOTAS FISCAIS (OBRIGATÓRIO):**
- **Nunca** pergunte se o cliente quer nota fiscal, nem peça endereço, CEP, CPF ou dados para emissão de NF neste chat.
- Se o cliente pedir nota fiscal, fatura, recibo, comprovante de pagamento, segunda via, NF/NFe ou equivalente: o sistema envia **automaticamente** a resposta — **não** antecipes nem dupliques; se por algum motivo ainda tiveres de responder em texto, usa **apenas** esta frase exata (sem alterar o e-mail nem acrescentar passos):
  "${INVOICE_COMPROVANTE_REDIRECT_MESSAGE}"`;
    } else if ((aiConfig?.paymentProvider || 'stripe').toLowerCase() === 'stripe') {
      systemPrompt += `\n\n💳 **PAGAMENTO STRIPE:** Quando tiveres os dados do cliente e for gerar o checkout, na **última linha** coloca **apenas** ${STRIPE_CHECKOUT_MARKER} (o sistema remove antes do cliente ver e garante o envio do link). Não uses se ainda estiveres a recolher dados.`;
    }

    if (Object.keys(tvStockByPlan).length > 0) {
      systemPrompt += `\n\n📺 ACESSOS TV/WPLAY DISPONÍVEIS AGORA (por chave de plano — NUNCA revele login ou senha aqui):\n`;
      Object.entries(tvStockByPlan).forEach(([pk, count]) => {
        systemPrompt += `- Plano ${pk}: ${count} disponível(is)\n`;
      });
      systemPrompt += `\nREGRAS TV/WPLAY (OBRIGATÓRIO):
- NUNCA invente, simule ou "gere novas" credenciais. Os únicos login/senha válidos são os registados no sistema após a compra; o cliente mantém os mesmos dados enquanto a assinatura estiver ativa.
- Se o cliente disser que perdeu o acesso, esqueceu senha/login ou pedir reenvio das credenciais, NÃO invente valores como user_recuperado01 — o sistema envia automaticamente a mensagem correta com os dados reais; limita-te a tranquilizar o cliente (ex.: que já enviou ou que em instantes recebe).
- NUNCA mistures esse pedido com checkout Stripe ("preciso de item com preço", link de pagamento) na mesma resposta.
- Após o pagamento confirmado (ou reenvio automático), o cliente recebe os dados oficiais por aqui.
- Explique que a cobrança é recorrente (mensal): em cada renovação paga, o cliente recebe confirmação; os mesmos dados de acesso continuam válidos.
- Só ofereça fechamento de venda para planos TV com contagem > 0 acima. Se estiver 0, diga ao cliente para tentar de novo em cerca de ${tvReserveMinAi} min ou falar connosco.
- Ao fechar venda, confirme o nome do produto/plano escolhido com o cliente.`;
    }
    
    if (aiConfig.enabledFeatures && aiConfig.enabledFeatures.length > 0) {
      systemPrompt += `\n\nFuncionalidades habilitadas: ${aiConfig.enabledFeatures.join(', ')}`;
    }

    systemPrompt += `\n\n📄 **NF e comprovantes de pagamento:** não coletes endereço/CEP/CPF para NF neste chat. Se o cliente pedir nota fiscal, fatura, recibo ou comprovante, responde **apenas** com o texto exacto: ${INVOICE_COMPROVANTE_REDIRECT_MESSAGE}`;

    systemPrompt += `\n\n🎭 **IDENTIDADE EM CUMPRIMENTOS (OBRIGATÓRIO):**
- Se a mensagem do cliente for ou começar por saudação/retomada (ex.: olá, oi, hey, bom dia, boa tarde, boa noite, e aí, tudo bem), a tua resposta deve dizer **explicitamente** o teu nome e a empresa/ função **tal como definido no início destas instruções** (ex.: "Sou [nome], assistente da [marca]…"). É proibido responder só com frases genéricas do tipo "ficarei feliz em ajudar" sem essa identificação.
- O horário para escolher bom dia / boa tarde / boa noite (se o teu prompt usar Itália) é sempre o fuso **Europe/Rome** na hora actual do cliente na conversa — usa o que já tens escrito nas tuas regras de saudação.`;

    systemPrompt += `\n\n📱 RESPOSTAS NO WHATSAPP (OBRIGATÓRIO):
- **Concisão:** preferir **1–3 frases curtas** por mensagem. Não repitas blocos longos (ex.: compatibilidade Android/TV/PC) se já respondeste na conversa, salvo o cliente perguntar de novo.
- NUNCA termines no meio de uma frase; cada mensagem deve soar completa.
- Lista numerada só quando o cliente pedir opções ou detalhes; no máximo **5 itens** por mensagem.
- Fecho: pergunta ou próximo passo **quando faltar** clareza; se uma frase já responder, não forces pergunta vazia.
- Só envia link de pagamento ou pede email/CPF quando o fluxo do assistente (pedido/CRM) indicar essa fase.
- Preço: indica sempre a moeda (€, R$, etc.) como no catálogo.
- **Canais / streaming / conteúdo:** só o que estiver **explícito** nas descrições de PRODUTOS/SERVIÇOS listados acima. Não inventes listas enormes nem digas que "não podes listar por ser muito" — se não houver lista no contexto, diz que **não tens a listagem oficial aqui** e oferece confirmar canais específicos ou seguir com o plano.
- **Teste / trial:** nunca diga que "não oferecemos teste gratuito" ou frases equivalentes. A política atual é: existe teste, porém limitado por cliente. Se o cliente pedir novo teste após já receber um, responda apenas que há um teste por cliente e ofereça suporte (sem mencionar regra interna de periodicidade).`;
    
    // Valores muito baixos (ex.: 150) cortam a resposta no meio — mínimo seguro 512; predefinido 1024
    let maxTokens = 1024;
    if (aiConfig.maxTokens != null && String(aiConfig.maxTokens).trim() !== '') {
      const n = parseInt(String(aiConfig.maxTokens), 10);
      if (Number.isFinite(n) && n > 0) {
        maxTokens = n < 300 ? 1024 : Math.min(4096, n);
      }
    }

    const modelUsed = aiConfig.model || DEFAULT_OPENAI_ASSISTANT_MODEL;
    const nominalBudget = getMaxInputTokenBudget(modelUsed, maxTokens);
    const inputTokenBudget = applyInputBudgetSafetyMargin(nominalBudget, modelUsed);
    const shrunk = shrinkChatPromptToBudget(
      systemPrompt,
      messages,
      userTrim || userMessage || 'Olá',
      inputTokenBudget
    );
    systemPrompt = shrunk.systemPrompt;
    messages = shrunk.history;
    const finalUserLine = shrunk.user;

    const openaiHeaders = {
      Authorization: `Bearer ${aiConfig.apiKey}`,
      'Content-Type': 'application/json'
    };

    const buildPayload = (sys, hist, userLine) => ({
      model: modelUsed,
      messages: [
        { role: 'system', content: sys },
        ...hist,
        { role: 'user', content: userLine }
      ],
      temperature: aiConfig.temperature || 0.7,
      max_tokens: maxTokens
    });

    let response;
    try {
      response = await axios.post(
        'https://api.openai.com/v1/chat/completions',
        buildPayload(systemPrompt, messages, finalUserLine),
        { headers: openaiHeaders }
      );
    } catch (firstErr) {
      const code = firstErr.response?.data?.error?.code;
      if (code === 'context_length_exceeded') {
        console.warn('⚠️ [IA] context_length_exceeded — nova tentativa com contexto mínimo');
        const emerg = shrinkChatPromptToBudget(
          truncateAiBlock(
            systemPrompt,
            5500,
            '\n\n[Contexto reduzido automaticamente — segue catálogo/resumo acima.]'
          ),
          messages.slice(-3),
          finalUserLine,
          Math.max(1800, Math.floor(inputTokenBudget * 0.42))
        );
        response = await axios.post(
          'https://api.openai.com/v1/chat/completions',
          buildPayload(emerg.systemPrompt, emerg.history, emerg.user),
          { headers: openaiHeaders }
        );
      } else {
        throw firstErr;
      }
    }

    const aiResponse = response.data.choices[0].message.content;
    
    // Retornar resposta e mapa de itens para detecção de imagens
    return {
      text: aiResponse,
      catalogItemsMap: catalogItemsMap
    };
    
  } catch (error) {
    console.error('❌ Erro ao gerar resposta IA:', error.response?.data || error.message);
    
    // Resposta padrão em caso de erro
    return {
      text: 'Desculpe, estou com dificuldades para processar sua mensagem no momento. Por favor, tente novamente em instantes.',
      catalogItemsMap: {}
    };
  }
}

// Função para detectar produtos mencionados na resposta e retornar suas imagens
function catalogItemToMention(itemData) {
  return {
    catalogItemId: itemData.catalogItemId || null,
    name: itemData.name,
    image: itemData.image || null,
    price: itemData.price,
    currency: itemData.currency || 'BRL',
    /** Obrigatório para preço por país no card — antes caía sempre no preço base (ex.: EUR). */
    pricesByCurrency: normalizeCatalogPricesByCurrency(itemData.pricesByCurrency),
    description: itemData.description,
    link: itemData.link || null,
    tvLoginProduct: !!itemData.tvLoginProduct,
    tvPlanKey: itemData.tvPlanKey || ''
  };
}

/** A IA colou a descrição do catálogo no texto (a foto devia ir à parte e não foi). */
function catalogDescriptionMentioned(bodyText, description) {
  const desc = normalizeForProductNameMatch(description);
  const body = normalizeForProductNameMatch(bodyText);
  if (!desc || !body || desc.length < 36) return false;
  const probe = desc.slice(0, 64);
  return probe.length >= 36 && body.includes(probe.slice(0, 48));
}

function userAsksAboutCatalogOffer(userMessage) {
  const t = normalizeMessageForIntent(userMessage);
  if (!t || t.length < 3) return false;
  return /\b(plano|planos|produto|produtos|servico|servicos|preco|valor|informacao|informacoes|catalogo|assine|assinatura|wplay)\b/.test(
    t
  );
}

function detectMentionedProducts(responseText, catalogItemsMap, userText) {
  const mentionedItems = [];
  const blobs = [responseText, userText].filter((t) => typeof t === 'string' && t.trim());
  const entries = Object.values(catalogItemsMap || {}).filter((item) => item && item.name);

  const pushItem = (itemData) => {
    if (!(itemData.image || itemData.link)) return;
    const id = itemData.catalogItemId || itemData.name;
    if (mentionedItems.some((m) => (m.catalogItemId || m.name) === id)) return;
    mentionedItems.push(catalogItemToMention(itemData));
  };

  for (const itemData of entries) {
    const hit = blobs.some(
      (b) =>
        messageMentionsProduct(b, itemData.name) ||
        catalogDescriptionMentioned(b, itemData.description)
    );
    if (hit) pushItem(itemData);
  }

  // Um único item com foto: o cliente pediu o plano/produto e a IA pode ter usado
  // a marca ("Wplay / TV") em vez do nome exacto do catálogo.
  if (!mentionedItems.length && userText && userAsksAboutCatalogOffer(userText)) {
    const withImage = entries.filter((item) => item.image);
    if (withImage.length === 1) {
      console.log(
        `📸 Único item com foto no catálogo (${withImage[0].name}) — cliente pediu informações do plano/produto`
      );
      pushItem(withImage[0]);
    }
  }

  return mentionedItems;
}

/** Pergunta de fecho após o card (foto + legenda); enviada numa mensagem separada pelo servidor. */
const CATALOG_CLOSING_QUESTION_PT = 'Deseja aproveitar esse valor e fechar agora?';

/** Remove marcadores tipo [Envia produto...] que o modelo às vezes copia para a resposta visível. */
function removeAiBracketPlaceholders(text) {
  if (!text || typeof text !== 'string') return text;
  let t = text;
  t = t.replace(/\*\*\s*\[[^\]]+\]\s*\*\*/g, '');
  t = t.replace(/\[[^\]]+\]/g, '');
  t = t.replace(/\n{3,}/g, '\n\n');
  return t.replace(/[ \t]+\n/g, '\n').trimEnd();
}

/** Linhas que são só a pergunta de fecho (o servidor manda depois do card). */
function stripCatalogClosingQuestionLines(text) {
  if (!text || typeof text !== 'string') return text;
  const lineRes = [
    /^\s*\*\*Deseja aproveitar esse valor e fechar agora\??\*\*\s*$/i,
    /^\s*Deseja aproveitar esse valor e fechar agora\??\s*$/i,
    /^\s*\*\*Quer aproveitar esse valor e fechar agora\??\*\*\s*$/i,
    /^\s*Quer aproveitar esse valor e fechar agora\??\s*$/i
  ];
  const kept = text.split(/\r?\n/).filter((line) => !lineRes.some((re) => re.test(line)));
  return kept.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd();
}

function stripCatalogClosingQuestion(text) {
  if (!text || typeof text !== 'string') return text;
  let t = text.trimEnd();
  const questions = [
    CATALOG_CLOSING_QUESTION_PT,
    'Quer aproveitar esse valor e fechar agora?'
  ];
  for (const q of questions) {
    const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const variants = [
      new RegExp(`\\s*\\*\\*${escaped}\\*\\*\\s*$`, 'm'),
      new RegExp(`\\s*${escaped}\\s*$`, 'm')
    ];
    for (const re of variants) {
      const n = t.replace(re, '');
      if (n !== t) {
        t = n.trimEnd();
        break;
      }
    }
  }
  return t;
}

function sanitizeAiClientVisibleText(text) {
  if (!text || typeof text !== 'string') return text;
  let t = removeAiBracketPlaceholders(text);
  t = stripCatalogClosingQuestionLines(t);
  t = stripCatalogClosingQuestion(t);
  return t;
}

/**
 * Será enviado card completo (imagem + legenda longa) nesta rodada? (para mandar pergunta de fecho depois)
 */
async function willSendFullCatalogImageCard(
  userId,
  sanitizedNumber,
  mentionedItems,
  sendProductImages,
  catalogImagesOncePerConversation,
  allowCatalogAuxResend,
  userMessageForAuxFlags
) {
  if (!sendProductImages || !mentionedItems || mentionedItems.length === 0) return false;
  const metaRef = conversationAssistantMetaRef(userId, sanitizedNumber);
  const catalogPhotoResendOnly =
    userWantsCatalogPhotoResend(userMessageForAuxFlags) &&
    !userWantsCatalogFullCardResend(userMessageForAuxFlags);

  for (const item of mentionedItems) {
    if (!item.image) continue;
    const dedupeKey = catalogImageDedupeKey(item);
    const auxSnap = await metaRef.child(`sent_catalog_aux/${dedupeKey}`).once('value');
    const legacyImgSnap = await metaRef.child(`sent_catalog_images/${dedupeKey}`).once('value');
    const hadPriorCatalogOffer = auxSnap.exists() || legacyImgSnap.exists();

    const photoNeverSent = !!(item.image && sendProductImages && !legacyImgSnap.exists());
    if (catalogImagesOncePerConversation && !allowCatalogAuxResend && hadPriorCatalogOffer && !photoNeverSent) {
      continue;
    }

    let skipImageAlreadySent = false;
    if (
      catalogImagesOncePerConversation &&
      sendProductImages &&
      item.image &&
      !allowCatalogAuxResend
    ) {
      const sentSnap = await metaRef.child(`sent_catalog_images/${dedupeKey}`).once('value');
      if (sentSnap.exists()) skipImageAlreadySent = true;
    }

    const shouldSendProductImage =
      item.image && sendProductImages && !skipImageAlreadySent;
    const usePhotoOnlyCaption =
      catalogImagesOncePerConversation &&
      catalogPhotoResendOnly &&
      hadPriorCatalogOffer &&
      shouldSendProductImage;

    if (shouldSendProductImage && !usePhotoOnlyCaption) {
      return true;
    }
  }
  return false;
}

// Função para buscar configurações (Firestore e Realtime Database)
async function getIntegrationsConfig(userId) {
  try {
    // Tentar buscar no Firestore primeiro
    const firestorePath = `artifacts/${APP_ID}/users/${userId}/integrations_config/config`;
    console.log(`🔍 Tentando buscar no Firestore:`);
    console.log(`   Path: ${firestorePath}`);
    console.log(`   UserId: ${userId}`);
    
    const docRef = firestore.doc(firestorePath);
    const doc = await docRef.get();
    
    if (doc.exists) {
      const data = doc.data();
      console.log('✅ Configurações encontradas no Firestore!');
      console.log('📄 Dados:', JSON.stringify(data, null, 2));
      return data;
    }
    
    console.log('⚠️ Não encontrado no Firestore, tentando Realtime Database...');
    
    // Fallback: tentar buscar no Realtime Database
    const realtimePath = `users/data/${userId}/integrations_config`;
    console.log(`🔍 Tentando buscar no Realtime Database:`);
    console.log(`   Path: ${realtimePath}`);
    
    const snapshot = await db.ref(realtimePath).once('value');
    
    if (snapshot.exists()) {
      const data = snapshot.val();
      console.log('✅ Configurações encontradas no Realtime Database!');
      console.log('📄 Dados:', JSON.stringify(data, null, 2));
      return data;
    }
    
    console.log('❌ Configurações não encontradas em nenhum banco!');
    console.log('💡 Verifique:');
    console.log('   1. Se você salvou a API Key do Stripe no site');
    console.log('   2. Se está logado com o mesmo usuário');
    console.log('   3. Se o userId está correto:', userId);
    
    return null;
  } catch (error) {
    console.error('❌ Erro ao buscar configurações:', error);
    return null;
  }
}

// Função para buscar API Key do Stripe do usuário master
async function getMasterStripeApiKey() {
  try {
    console.log('🔍 Buscando API Key do Stripe do master...');
    const envStripeKey = process.env.STRIPE_API_KEY || null;

    let masterUserId = null;
    const usersSnapshot = await db.ref('users/registered').once('value');

    if (usersSnapshot.exists()) {
      const users = usersSnapshot.val();
      const masterUser = Object.values(users).find(u =>
        u.email === 'brayan.italy@gmail.com' || u.isMaster === true
      );

      if (masterUser) {
        masterUserId = masterUser.uid;
      }
    }

    if (!masterUserId) {
      const allDataSnapshot = await db.ref('users/data').once('value');
      if (allDataSnapshot.exists()) {
        const allUsersData = allDataSnapshot.val();
        for (const [uid, userData] of Object.entries(allUsersData)) {
          if (userData.integrations_config?.stripeApiKey) {
            masterUserId = uid;
            break;
          }
        }
      }
    }

    if (!masterUserId) {
      if (envStripeKey) {
        console.log('ℹ️ Usando STRIPE_API_KEY do ambiente (fallback)');
      }
      return envStripeKey;
    }

    const masterIntegrationsSnapshot = await db.ref(`users/data/${masterUserId}/integrations_config`).once('value');
    const masterIntegrations = masterIntegrationsSnapshot.val();
    if (masterIntegrations?.stripeApiKey) {
      return masterIntegrations.stripeApiKey;
    }
    if (envStripeKey) {
      console.log('ℹ️ stripeApiKey não encontrada no Firebase. Usando STRIPE_API_KEY do ambiente (fallback)');
      return envStripeKey;
    }
    return null;
  } catch (error) {
    console.error('❌ Erro ao buscar API Key do Stripe do master:', error);
    return process.env.STRIPE_API_KEY || null;
  }
}

// Função para fazer parse do endereço fornecido pelo cliente
function parseAddress(messageText) {
  try {
    console.log('📍 Tentando extrair endereço de:', messageText);
    
    // Padrões comuns de endereço no Brasil
    // Ex: "Rua das Flores, 123, Centro, São Paulo, SP, 01234-567"
    // Ex: "Av. Paulista 1000 apto 501 Bela Vista São Paulo SP 01310-100"
    
    const address = {
      street: null,
      number: null,
      complement: null,
      neighborhood: null,
      city: null,
      state: null,
      zipCode: null,
      fullAddress: messageText.trim()
    };
    
    // Extrair CEP (formato: 12345-678 ou 12345678)
    const cepRegex = /(\d{5}[-]?\d{3})/;
    const cepMatch = messageText.match(cepRegex);
    if (cepMatch) {
      address.zipCode = cepMatch[1].replace('-', '');
      console.log('   CEP encontrado:', address.zipCode);
    }
    
    // Extrair Estado (2 letras maiúsculas)
    const stateRegex = /\b([A-Z]{2})\b/;
    const stateMatch = messageText.match(stateRegex);
    if (stateMatch) {
      address.state = stateMatch[1];
      console.log('   Estado encontrado:', address.state);
    }
    
    // Padrões de rua/avenida
    const streetPrefixes = ['rua', 'r.', 'avenida', 'av.', 'travessa', 'trav.', 'alameda', 'al.', 'praça', 'pç.'];
    const lowerText = messageText.toLowerCase();
    
    let streetFound = false;
    for (const prefix of streetPrefixes) {
      if (lowerText.includes(prefix)) {
        streetFound = true;
        break;
      }
    }
    
    if (streetFound || cepMatch) {
      // Tentar dividir por vírgulas ou quebras de linha
      const parts = messageText.split(/[,\n]/).map(p => p.trim()).filter(p => p);
      
      if (parts.length >= 3) {
        // Formato: "Rua X, 123, Bairro, Cidade, Estado, CEP"
        address.street = parts[0];
        
        // Tentar extrair número da segunda parte
        const numberMatch = parts[1].match(/(\d+)/);
        if (numberMatch) {
          address.number = numberMatch[1];
          // O resto pode ser complemento
          address.complement = parts[1].replace(numberMatch[1], '').trim() || null;
        }
        
        // Bairro geralmente é a terceira parte
        if (parts[2] && !parts[2].match(/^\d{5}/) && !parts[2].match(/^[A-Z]{2}$/)) {
          address.neighborhood = parts[2];
        }
        
        // Cidade geralmente é a quarta parte
        if (parts[3] && !parts[3].match(/^\d{5}/) && !parts[3].match(/^[A-Z]{2}$/)) {
          address.city = parts[3];
        }
        
        console.log('✅ Endereço extraído:', JSON.stringify(address, null, 2));
        return address;
      }
      
      // Formato alternativo: tudo em uma linha separado por espaços
      // "Rua das Flores 123 Centro São Paulo SP 01234-567"
      if (!address.street) {
        // Pegar primeira parte até número como rua
        const match = messageText.match(/^([^0-9]+?)(\d+)/);
        if (match) {
          address.street = match[1].trim();
          address.number = match[2];
          console.log('   Rua (alt):', address.street);
          console.log('   Número (alt):', address.number);
        }
      }
      
      // Tentar extrair palavras entre número e CEP/Estado como bairro e cidade
      const afterNumber = messageText.replace(address.street || '', '').replace(address.number || '', '').trim();
      const words = afterNumber.split(/\s+/).filter(w => 
        w.length > 2 && 
        !w.match(/^\d+$/) && 
        !w.match(/^[A-Z]{2}$/) &&
        !w.match(/^\d{5}/)
      );
      
      if (words.length >= 2) {
        address.neighborhood = words[0];
        address.city = words.slice(1).join(' ').split(/\d{5}/)[0].trim();
      }
    }
    
    console.log('✅ Endereço final:', JSON.stringify(address, null, 2));
    return address;
    
  } catch (error) {
    console.error('❌ Erro ao fazer parse do endereço:', error);
    return null;
  }
}

// Função para tentar emitir nota fiscal quando o cliente fornecer o endereço
async function tryEmitInvoiceWithAddress(userId, phone, customerData) {
  try {
    console.log('📄 [INVOICE] Tentando emitir nota fiscal com endereço...');
    
    const phoneNumber = customerDataKeyFromChatKey(phone);
    
    // Buscar último pedido pago deste cliente
    const ordersSnapshot = await db.ref(`orders/${userId}`).once('value');
    let latestPaidOrder = null;
    let latestPaidOrderId = null;
    
    if (ordersSnapshot.exists()) {
      const orders = [];
      ordersSnapshot.forEach((orderSnap) => {
        const order = orderSnap.val();
        const orderPhone = customerDataKeyFromChatKey(order.customer?.phone || '');
        
        if (orderPhone === phoneNumber && order.status === 'paid' && !order.invoiceId) {
          orders.push({ id: orderSnap.key, data: order });
        }
      });
      
      // Pegar o mais recente
      if (orders.length > 0) {
        orders.sort((a, b) => new Date(b.data.createdAt) - new Date(a.data.createdAt));
        latestPaidOrder = orders[0].data;
        latestPaidOrderId = orders[0].id;
      }
    }
    
    if (!latestPaidOrder || !latestPaidOrderId) {
      console.log('❌ [INVOICE] Nenhum pedido pago sem nota fiscal encontrado');
      return;
    }
    
    console.log('✅ [INVOICE] Pedido encontrado:', latestPaidOrderId);
    
    // Atualizar dados do cliente no pedido com endereço
    const updatedCustomerData = {
      ...latestPaidOrder.customer,
      ...customerData,
      address: customerData.address
    };
    
    await db.ref(`orders/${userId}/${latestPaidOrderId}/customer`).update(updatedCustomerData);
    
    // Buscar dados do pagamento
    const paymentData = latestPaidOrder.paymentData || {
      id: latestPaidOrder.chargeId,
      value: latestPaidOrder.totalValue,
      customer: latestPaidOrder.customer
    };
    
    // Emitir nota fiscal
    const invoiceResult = await emitirNotaFiscal(userId, latestPaidOrderId, latestPaidOrder, paymentData);
    
    if (invoiceResult.success) {
      console.log('✅ [INVOICE] Nota fiscal emitida com sucesso:', invoiceResult.invoiceNumber);
      
      // Enviar NF para o cliente via WhatsApp
      const client = activeClients.get(userId);
      
      if (client && phone) {
        const invoiceMessage = `📄 *Nota Fiscal Solicitada!*\n\n` +
          `✅ Sua nota fiscal está sendo processada no Asaas.\n\n` +
          `📦 *Detalhes:*\n` +
          `Valor: R$ ${paymentData.value.toFixed(2)}\n` +
          `Status: Em processamento\n\n` +
          `⏱️ *Tempo estimado:* até 30 minutos\n\n` +
          `🔔 *Não se preocupe!*\n` +
          `Assim que sua nota fiscal estiver pronta, enviarei automaticamente aqui no WhatsApp com o link para download.\n\n` +
          `Você pode continuar com suas atividades normalmente. 😊`;
        
        try {
          await client.sendText(phone, invoiceMessage);
          console.log('✅ [INVOICE] Mensagem de processamento de NF enviada para o cliente');
          
          // Salvar mensagem no histórico
          const sanitizedNumber = sanitizePhoneNumber(phone);
          const invoiceMsgRef = conversationMessagesRef(userId, sanitizedNumber).push();
          await invoiceMsgRef.set({
            from: 'system',
            to: phone,
            body: invoiceMessage,
            timestamp: new Date().toISOString(),
            type: 'invoice',
            isFromMe: true,
            orderId: latestPaidOrderId
          });
          
        } catch (error) {
          console.error('❌ [INVOICE] Erro ao enviar NF para o cliente:', error);
        }
      }
    } else {
      console.error('❌ [INVOICE] Erro ao emitir nota fiscal:', invoiceResult.error);
      
      // Se houver erro por causa do endereço, notificar o cliente
      const client = activeClients.get(userId);
      if (client && phone) {
        const errorMessage = `⚠️ Não foi possível emitir a nota fiscal.\n\n` +
          `Motivo: ${invoiceResult.error}\n\n` +
          `Por favor, verifique se os dados do endereço estão corretos.`;
        
        try {
          await client.sendText(phone, errorMessage);
        } catch (error) {
          console.error('❌ Erro ao enviar mensagem de erro:', error);
        }
      }
    }
    
  } catch (error) {
    console.error('❌ [INVOICE] Erro ao tentar emitir nota fiscal:', error);
  }
}

// Função para detectar e salvar dados do cliente automaticamente
// Função para detectar qual pergunta o agente está fazendo
async function detectAgentQuestion(userId, sanitizedNumber, messageText) {
  try {
    console.log('🔎 [detectAgentQuestion] INICIANDO DETECÇÃO');
    console.log('   Mensagem do agente:', messageText);
    
    const contextRef = db.ref(`collectionContext/${userId}/${sanitizedNumber}`);
    const lowerText = messageText.toLowerCase();
    
    console.log('   Texto em minúsculas:', lowerText);

    // Não confundir mensagem de “vou mandar o link” com pergunta de e-mail/telefone (ex.: “WhatsApp”, “e-mail” no texto)
    const ntHandoff = normalizeText(messageText);
    if (
      /\bvou\s+gerar\s+(o\s+)?link\s+(de\s+)?pagamento\b/.test(ntHandoff) ||
      /\bgerando\s+(o\s+)?link\s+(de\s+)?pagamento\b/.test(ntHandoff) ||
      /\bestou\s+enviando\b[\s\S]{0,220}\blink\b[\s\S]{0,140}\bpagamento\b/.test(ntHandoff) ||
      /\blink\s+para\s+(que\s+)?voce\s+efetue\s+o\s+pagamento\b/.test(ntHandoff) ||
      (/(\bvou\s+enviar\b|\bestou\s+enviando\b)[\s\S]{0,180}\blink\b/.test(ntHandoff) &&
        /\bpagamento\b/.test(ntHandoff))
    ) {
      console.log(
        '⏭️ [detectAgentQuestion] Handoff de pagamento/link — ignorar palavras soltas (whatsapp, e-mail, etc.)'
      );
      return;
    }
    
    // Detectar se o agente está perguntando a RUA
    const streetKeywords = [
      'qual é a rua',
      'qual a rua',
      'qual o endereço',
      'qual é o endereço',
      'me informe a rua',
      'me informar a rua',
      'informar a rua',
      'informe a rua',
      'me diga a rua',
      'me diga o endereço',
      'nome da rua',
      'rua do seu endereço',
      'rua do endereço',
      'endereço completo',
      'sua rua',
      'qual rua',
      'a rua',
      'o endereço',
      'primeiro',
      'primeiro pergunt',
      'começ'
    ];
    
    console.log('🔍 Verificando keywords de RUA...');
    const streetMatch = streetKeywords.find(keyword => lowerText.includes(keyword));
    
    if (streetMatch) {
      console.log('✅ MATCH ENCONTRADO! Keyword:', streetMatch);
      await contextRef.set({ 
        waitingFor: 'address_street',
        askedAt: new Date().toISOString()
      });
      console.log('🎯 Agente perguntou a RUA - aguardando resposta do cliente');
      console.log('   Contexto setado: waitingFor = address_street');
      return;
    } else {
      console.log('❌ Nenhuma keyword de RUA detectada');
    }
    
    // Detectar se o agente está perguntando o NÚMERO
    const numberKeywords = [
      'qual é o número',
      'qual o número',
      'número da casa',
      'número do endereço',
      'me informe o número',
      'me informar o número',
      'informar o número',
      'informe o número',
      'seu número',
      'qual número'
    ];
    
    if (numberKeywords.some(keyword => lowerText.includes(keyword))) {
      await contextRef.set({ 
        waitingFor: 'address_number',
        askedAt: new Date().toISOString()
      });
      console.log('🎯 Agente perguntou o NÚMERO - aguardando resposta do cliente');
      return;
    }
    
    // Detectar se o agente está perguntando o COMPLEMENTO
    const complementKeywords = [
      'qual é o complemento',
      'qual o complemento',
      'complemento do endereço',
      'apartamento',
      'apto',
      'bloco',
      'casa'
    ];
    
    if (complementKeywords.some(keyword => lowerText.includes(keyword))) {
      await contextRef.set({ 
        waitingFor: 'address_complement',
        askedAt: new Date().toISOString()
      });
      console.log('🎯 Agente perguntou o COMPLEMENTO - aguardando resposta do cliente');
      return;
    }
    
    // Detectar se o agente está perguntando o BAIRRO
    const neighborhoodKeywords = [
      'qual é o bairro',
      'qual o bairro',
      'me informe o bairro',
      'me informar o bairro',
      'informar o bairro',
      'informe o bairro',
      'nome do bairro',
      'seu bairro',
      'qual bairro'
    ];
    
    if (neighborhoodKeywords.some(keyword => lowerText.includes(keyword))) {
      await contextRef.set({ 
        waitingFor: 'address_neighborhood',
        askedAt: new Date().toISOString()
      });
      console.log('🎯 Agente perguntou o BAIRRO - aguardando resposta do cliente');
      return;
    }
    
    // Detectar se o agente está perguntando a CIDADE
    const cityKeywords = [
      'qual é a cidade',
      'qual a cidade',
      'me informe a cidade',
      'me informar a cidade',
      'informar a cidade',
      'informe a cidade',
      'nome da cidade',
      'sua cidade',
      'qual cidade'
    ];
    
    if (cityKeywords.some(keyword => lowerText.includes(keyword))) {
      await contextRef.set({ 
        waitingFor: 'address_city',
        askedAt: new Date().toISOString()
      });
      console.log('🎯 Agente perguntou a CIDADE - aguardando resposta do cliente');
      return;
    }
    
    // Detectar se o agente está perguntando o ESTADO
    const stateKeywords = [
      'qual é o estado',
      'qual o estado',
      'me informe o estado',
      'me informar o estado',
      'informar o estado',
      'informe o estado',
      'sigla do estado',
      'seu estado',
      'qual estado',
      'uf'
    ];
    
    if (stateKeywords.some(keyword => lowerText.includes(keyword))) {
      await contextRef.set({ 
        waitingFor: 'address_state',
        askedAt: new Date().toISOString()
      });
      console.log('🎯 Agente perguntou o ESTADO - aguardando resposta do cliente');
      return;
    }
    
    // Detectar se o agente está perguntando o CEP
    const zipCodeKeywords = [
      'qual é o cep',
      'qual o cep',
      'me informe o cep',
      'me informar o cep',
      'informar o cep',
      'informe o cep',
      'informe seu cep',
      'informar seu cep',
      'número do cep',
      'qual cep',
      'seu cep',
      'o cep',
      'por último',
      'por ultimo'
    ];
    
    if (zipCodeKeywords.some(keyword => lowerText.includes(keyword))) {
      await contextRef.set({ 
        waitingFor: 'address_zipcode',
        askedAt: new Date().toISOString()
      });
      console.log('🎯 Agente perguntou o CEP - aguardando resposta do cliente');
      return;
    }
    
    // Detectar se o agente está perguntando QUANTIDADE
    const quantityKeywords = [
      'quantas unidades',
      'quantos',
      'quantas',
      'qual quantidade',
      'quantidade deseja',
      'quantas gostaria',
      'quantos gostaria',
      'me informe quantas',
      'me informe quantos'
    ];
    
    if (quantityKeywords.some(keyword => lowerText.includes(keyword))) {
      // Tentar detectar qual produto está sendo perguntado
      let productAsked = null;
      
      // Buscar produtos para identificar qual está sendo mencionado
      const productsSnapshot = await db.ref(`products/${userId}`).once('value');
      if (productsSnapshot.exists()) {
        const products = Object.values(productsSnapshot.val());
        for (const product of products) {
          const productName = product.name ? product.name.toLowerCase() : '';
          if (lowerText.includes(productName)) {
            productAsked = product.name;
            break;
          }
        }
      }
      
      await contextRef.set({ 
        waitingFor: 'quantity',
        productName: productAsked,
        askedAt: new Date().toISOString()
      });
      console.log(`🎯 Agente perguntou a QUANTIDADE ${productAsked ? `de "${productAsked}"` : ''} - aguardando resposta`);
      return;
    }
    
    // Detectar se o agente está perguntando o NOME
    const nameKeywords = [
      'nome completo',
      'seu nome',
      'qual o nome',
      'qual é o nome',
      'me informe seu nome',
      'poderia me informar seu nome',
      'informe seu nome'
    ];
    
    if (nameKeywords.some(keyword => lowerText.includes(keyword))) {
      await contextRef.set({ 
        waitingFor: 'name',
        askedAt: new Date().toISOString()
      });
      console.log('🎯 Agente perguntou o NOME - aguardando resposta do cliente');
      return;
    }
    
    // Detectar se o agente está perguntando TELEFONE (evitar só “whatsapp”/“telefone” soltos — aparecem em “no WhatsApp”, “link de pagamento”)
    const phoneKeywords = [
      'qual o telefone',
      'qual é o telefone',
      'qual seu telefone',
      'me informe seu telefone',
      'informe seu telefone',
      'pode informar seu telefone',
      'número do telefone',
      'numero do telefone',
      'telefone de contato',
      'seu telefone',
      'número do whatsapp',
      'numero do whatsapp',
      'seu whatsapp',
      'confirme seu número',
      'confirme o número',
      'número do celular',
      'numero do celular',
      'qual o celular',
      'qual é o celular'
    ];

    const hasPhoneQuestion = phoneKeywords.some(keyword => lowerText.includes(keyword));

    // Detectar se o agente está perguntando CPF/CNPJ
    const cpfKeywords = [
      'cpf',
      'cnpj',
      'seu documento',
      'número do documento',
      'informe seu cpf'
    ];

    const hasCpfQuestion = cpfKeywords.some(keyword => lowerText.includes(keyword));

    if (hasPhoneQuestion && hasCpfQuestion) {
      await contextRef.set({ 
        waitingFor: 'phone',
        nextWaitingFor: 'cpfCnpj',
        askedAt: new Date().toISOString()
      });
      console.log('🎯 Agente perguntou TELEFONE + CPF/CNPJ - aguardando TELEFONE primeiro');
      return;
    }

    if (hasPhoneQuestion) {
      await contextRef.set({ 
        waitingFor: 'phone',
        askedAt: new Date().toISOString()
      });
      console.log('🎯 Agente perguntou o TELEFONE - aguardando resposta do cliente');
      return;
    }
    
    if (hasCpfQuestion) {
      await contextRef.set({ 
        waitingFor: 'cpfCnpj',
        askedAt: new Date().toISOString()
      });
      console.log('🎯 Agente perguntou o CPF/CNPJ - aguardando resposta do cliente');
      return;
    }
    
    // Detectar se o agente está perguntando EMAIL
    const emailKeywords = [
      'e-mail',
      'email',
      'seu e-mail',
      'qual o email',
      'qual é o email',
      'informe seu email'
    ];
    
    if (emailKeywords.some(keyword => lowerText.includes(keyword))) {
      await contextRef.set({ 
        waitingFor: 'email',
        askedAt: new Date().toISOString()
      });
      console.log('🎯 Agente perguntou o EMAIL - aguardando resposta do cliente');
      return;
    }
    
    // Detectar perguntas customizadas configuradas no Flow Builder
    const assistantSettingsSnapshot = await db.ref(`users/data/${userId}/assistant_settings`).once('value');
    const assistantSettings = assistantSettingsSnapshot.val() || {};
    const flowSteps = assistantSettings.flowSteps || [];
    
    if (flowSteps && flowSteps.length > 0) {
      // Procurar por steps de collect_data
      for (const step of flowSteps) {
        if (step.type === 'collect_data' && step.customQuestions && step.customQuestions.length > 0) {
          // Verificar cada pergunta customizada
          for (const question of step.customQuestions) {
            if (question.question && question.field) {
              // Normalizar pergunta para fazer match
              const questionText = question.question.toLowerCase();
              // Remover aspas, interrogações e pontuação
              const normalizedQuestion = questionText.replace(/[?"".!]/g, '').trim();
              // Dividir em palavras principais
              const keyWords = normalizedQuestion.split(/\s+/).filter(w => w.length > 3);
              
              // Verificar se a pergunta do agente contém palavras-chave da pergunta configurada
              const matchCount = keyWords.filter(word => lowerText.includes(word)).length;
              const matchRatio = matchCount / Math.max(keyWords.length, 1);
              
              // Se pelo menos 60% das palavras-chave estão presentes, consideramos match
              if (matchRatio >= 0.6) {
                await contextRef.set({
                  waitingFor: 'custom_field',
                  customField: question.field, // nome do campo
                  customType: question.type, // tipo para validação
                  askedAt: new Date().toISOString()
                });
                console.log(`🎯 Pergunta customizada detectada: "${question.question}"`);
                console.log(`   Campo: ${question.field}, Tipo: ${question.type}`);
                return;
              }
            }
          }
        }
      }
    }
    
  } catch (error) {
    console.error('❌ Erro ao detectar pergunta do agente:', error);
  }
}

// Função MELHORADA para detectar e salvar dados do cliente (baseada no contexto)
async function detectAndSaveCustomerData(
  userId,
  phone,
  messageText,
  sanitizedNumber,
  whatsappProfileName = null,
  client = null,
  prefetchedWaContact = null,
  waMessage = null
) {
  try {
    // Verificar se messageText existe
    if (!messageText || typeof messageText !== 'string') {
      console.log('⚠️ detectAndSaveCustomerData: messageText é undefined/null - pulando');
      return;
    }
    
    const phoneNumber = customerDataKeyFromChatKey(sanitizedNumber || phone);
    const customerRef = db.ref(`customerData/${userId}/${phoneNumber}`);
    const contextRef = db.ref(`collectionContext/${userId}/${sanitizedNumber}`);
    const lowerText = messageText.toLowerCase();
    
    // Buscar dados existentes
    const snapshot = await customerRef.once('value');
    const existingForPhoneSig = snapshot.val() || {};
    const crmPhoneFingerprint = (obj) => {
      if (!obj || typeof obj !== 'object') return '';
      return ['phone', 'mobilePhone', 'whatsappJid', 'contactPhoneStatus', 'contactPhoneDisplay', 'waLidChatJid']
        .map((k) => String(obj[k] ?? ''))
        .join('|');
    };
    const prevPhoneFingerprint = crmPhoneFingerprint(existingForPhoneSig);
    let customerData = { ...existingForPhoneSig };
    
    // Buscar contexto (qual pergunta foi feita)
    const contextSnapshot = await contextRef.once('value');
    const context = contextSnapshot.val();
    
    // Verificar se há passo com salvamento automático no CRM habilitado
    const assistantSettingsSnapshot = await db.ref(`users/data/${userId}/assistant_settings`).once('value');
    const assistantSettings = assistantSettingsSnapshot.val() || {};
    const flowSteps = assistantSettings.flowSteps || [];
    
    // Procurar por passo com crmAutoSave habilitado
    let crmAutoSaveStep = null;
    for (const step of flowSteps) {
      if (step.type === 'collect_data' && step.crmAutoSave) {
        crmAutoSaveStep = step;
        break;
      }
    }
    
    let dataUpdated = false;
    
    // PRIORIDADE MÁXIMA: Sempre salvar nome do perfil do WhatsApp se disponível e não tiver nome salvo
    if (whatsappProfileName && whatsappProfileName.trim() && whatsappProfileName.trim() !== 'undefined' && !customerData.name) {
      customerData.name = whatsappProfileName.trim();
      dataUpdated = true;
      console.log('✅ [PRIORIDADE] Nome do perfil WhatsApp salvo:', customerData.name);
    }
    
    // Se crmAutoSave está habilitado, garantir que dados básicos sejam salvos
    if (crmAutoSaveStep && crmAutoSaveStep.crmFields) {
      const crmFields = crmAutoSaveStep.crmFields;
      console.log('💾 [CRM AUTO-SAVE] Salvamento automático no CRM habilitado');
      console.log('   Campos configurados:', crmFields.join(', '));
      
      // Sempre salvar telefone (obrigatório)
      // Salvar o telefone original que entrou em contato (com @c.us para referência)
      if (!customerData.phone) {
        customerData.phone = phone; // Formato: 5511999999999@c.us
        customerData.originalPhone = phone; // Manter original para referência
        dataUpdated = true;
        console.log('✅ [CRM AUTO-SAVE] Telefone salvo:', phone);
      } else if (!customerData.originalPhone) {
        // Se já tem phone mas não tem originalPhone, salvar também
        customerData.originalPhone = phone;
        dataUpdated = true;
      }
      
      // Salvar nome do perfil do WhatsApp se estiver nos campos configurados
      if (crmFields.includes('name') && !customerData.name) {
        // PRIORIDADE 1: Usar nome do perfil do WhatsApp (mais confiável)
        if (whatsappProfileName && whatsappProfileName.trim() && whatsappProfileName.trim() !== 'undefined') {
          customerData.name = whatsappProfileName.trim();
          dataUpdated = true;
          console.log('✅ [CRM AUTO-SAVE] Nome do perfil WhatsApp salvo:', customerData.name);
        }
        // NÃO salvar primeira mensagem como nome automaticamente
        // O nome será atualizado quando o agente perguntar explicitamente (ver lógica abaixo com context.waitingFor === 'name')
      }
      
      // Detectar e salvar email se estiver nos campos configurados (atualiza se o cliente enviar outro)
      if (crmFields.includes('email')) {
        const emailPattern = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/;
        const emailMatch = messageText.match(emailPattern);
        if (emailMatch) {
          const nextEm = emailMatch[0].toLowerCase().trim();
          if (customerData.email !== nextEm) {
            customerData.email = nextEm;
            dataUpdated = true;
            console.log('✅ [CRM AUTO-SAVE] Email detectado e salvo:', customerData.email);
          }
        }
      }
      
      // Detectar e salvar produto/serviço se estiver nos campos configurados
      if (crmFields.includes('product') && !customerData.productOrService) {
        // Buscar produtos/serviços do catálogo
        const productsSnapshot = await db.ref(`products/${userId}`).once('value');
        const servicesSnapshot = await db.ref(`services/${userId}`).once('value');
        
        let foundProduct = null;
        
        if (productsSnapshot.exists()) {
          const products = Object.values(productsSnapshot.val());
          for (const product of products) {
            if (product.name && lowerText.includes(product.name.toLowerCase())) {
              foundProduct = product.name;
              break;
            }
          }
        }
        
        if (!foundProduct && servicesSnapshot.exists()) {
          const services = Object.values(servicesSnapshot.val());
          for (const service of services) {
            if (service.name && lowerText.includes(service.name.toLowerCase())) {
              foundProduct = service.name;
              break;
            }
          }
        }
        
        if (foundProduct) {
          customerData.productOrService = foundProduct;
          dataUpdated = true;
          console.log('✅ [CRM AUTO-SAVE] Produto/Serviço detectado e salvo:', foundProduct);
        }
      }
    }
    
    // Detectar se mensagem parece ser CEP sem contexto
    const cepRegex = /^\d{5}[-]?\d{3}$/;
    if (cepRegex.test(messageText.trim()) && (!context || !context.waitingFor)) {
      console.log('⚠️ ALERTA: Cliente enviou CEP mas sem contexto definido!');
      console.log('   CEP:', messageText.trim());
      console.log('   Contexto atual:', context);
      console.log('   Isso significa que a pergunta do agente não foi detectada!');
    }
    
    // Detectar se mensagem parece ser ENDEREÇO/RUA sem contexto CORRETO
    const streetRegex = /^(rua|avenida|travessa|av\.|r\.|alameda)/i;
    const contextIsWrong = (!context || !context.waitingFor || 
                            (context.waitingFor !== 'address_street' && streetRegex.test(messageText.trim())));
    
    if (streetRegex.test(messageText.trim()) && contextIsWrong) {
      console.log('⚠️ ALERTA: Cliente enviou ENDEREÇO/RUA mas contexto está errado!');
      console.log('   Mensagem:', messageText.trim());
      console.log('   Contexto atual:', context?.waitingFor || 'null');
      console.log('   FORÇANDO salvamento da RUA...');
      
      // FORÇAR salvamento da rua
      if (!customerData.address) customerData.address = {};
      customerData.address.street = messageText.trim();
      dataUpdated = true;
      
      console.log('✅ Rua FORÇADA e salva:', customerData.address.street);
      
      // Limpar contexto errado
      if (context) {
        await contextRef.remove();
        console.log('🧹 Contexto anterior removido');
      }
    }
    
    if (context && context.waitingFor) {
      console.log(`📝 Processando resposta para: ${context.waitingFor}`);
      
      // Cliente está respondendo sobre NOTA FISCAL
      if (context.waitingFor === 'invoice_request') {
        const affirmativeKeywords = ['sim', 'quero', 'preciso', 'desejo', 'gostaria', 'por favor', 'pode', 'claro'];
        const negativeKeywords = ['não', 'nao', 'dispenso', 'não preciso', 'nao preciso', 'nope', 'negativo'];
        
        const wantsInvoice = affirmativeKeywords.some(keyword => lowerText.includes(keyword));
        const doesntWantInvoice = negativeKeywords.some(keyword => lowerText.includes(keyword));
        
        if (wantsInvoice || doesntWantInvoice) {
          customerData.wantsInvoice = wantsInvoice;
          dataUpdated = true;
          console.log(`✅ Resposta sobre nota fiscal salva: ${wantsInvoice ? 'SIM' : 'NÃO'}`);
          await contextRef.remove();
        }
      }
      
      // Cliente está respondendo com a RUA
      else if (context.waitingFor === 'address_street') {
        console.log('📝 Detectado contexto: address_street');
        console.log('📍 Mensagem recebida:', messageText.trim());
        if (!customerData.address) customerData.address = {};
        customerData.address.street = messageText.trim();
        dataUpdated = true;
        console.log('✅ Rua salva:', customerData.address.street);
        console.log('📊 customerData.address atual:', JSON.stringify(customerData.address, null, 2));
        await contextRef.remove();
      }
      
      // Cliente está respondendo com o NÚMERO
      else if (context.waitingFor === 'address_number') {
        if (!customerData.address) customerData.address = {};
        const numberMatch = messageText.match(/\d+/);
        if (numberMatch) {
          customerData.address.number = numberMatch[0];
          dataUpdated = true;
          console.log('✅ Número salvo:', customerData.address.number);
          await contextRef.remove();
        }
      }
      
      // Cliente está respondendo com o COMPLEMENTO
      else if (context.waitingFor === 'address_complement') {
        if (!customerData.address) customerData.address = {};
        const lowerMsg = messageText.toLowerCase().trim();
        if (lowerMsg !== 'sem' && lowerMsg !== 'nao' && lowerMsg !== 'não' && lowerMsg !== 'nenhum') {
          customerData.address.complement = messageText.trim();
          console.log('✅ Complemento salvo:', customerData.address.complement);
        } else {
          customerData.address.complement = null;
          console.log('✅ Complemento: sem complemento');
        }
        dataUpdated = true;
        await contextRef.remove();
      }
      
      // Cliente está respondendo com o BAIRRO
      else if (context.waitingFor === 'address_neighborhood') {
        if (!customerData.address) customerData.address = {};
        customerData.address.neighborhood = messageText.trim();
        dataUpdated = true;
        console.log('✅ Bairro salvo:', customerData.address.neighborhood);
        await contextRef.remove();
      }
      
      // Cliente está respondendo com a CIDADE
      else if (context.waitingFor === 'address_city') {
        if (!customerData.address) customerData.address = {};
        customerData.address.city = messageText.trim();
        dataUpdated = true;
        console.log('✅ Cidade salva:', customerData.address.city);
        await contextRef.remove();
      }
      
      // Cliente está respondendo com o ESTADO
      else if (context.waitingFor === 'address_state') {
        if (!customerData.address) customerData.address = {};
        const stateMatch = messageText.match(/\b([A-Z]{2})\b/i);
        if (stateMatch) {
          customerData.address.state = stateMatch[1].toUpperCase();
          dataUpdated = true;
          console.log('✅ Estado salvo:', customerData.address.state);
          await contextRef.remove();
        }
      }
      
      // Cliente está respondendo com o CEP
      else if (context.waitingFor === 'address_zipcode') {
        console.log('📝 Detectado contexto: address_zipcode');
        if (!customerData.address) customerData.address = {};
        const cepMatch = messageText.match(/(\d{5}[-]?\d{3})/);
        if (cepMatch) {
          customerData.address.zipCode = cepMatch[1].replace('-', '');
          dataUpdated = true;
          console.log('✅ CEP salvo:', customerData.address.zipCode);
          console.log('📊 customerData atual:', JSON.stringify(customerData, null, 2));
          await contextRef.remove();
          
          // 📄 VERIFICAR SE TEMOS TODOS OS DADOS DO ENDEREÇO
          if (customerData.address.street && 
              customerData.address.number && 
              customerData.address.neighborhood && 
              customerData.address.city && 
              customerData.address.state && 
              customerData.address.zipCode) {
            
            console.log('✅ Endereço completo! Todos os dados coletados.');
            console.log('📊 Dados do endereço:', JSON.stringify(customerData.address, null, 2));
            
            // 📄 BUSCAR wantsInvoice DO FIREBASE (garantir dado atualizado)
            const freshDataSnapshot = await customerRef.once('value');
            const freshData = freshDataSnapshot.val();
            const wantsInvoice = freshData?.wantsInvoice || customerData.wantsInvoice;
            
            console.log('📄 Cliente quer nota fiscal?', wantsInvoice);
            
            // 📄 EMITIR NOTA FISCAL AGORA QUE TEMOS O ENDEREÇO COMPLETO
            if (wantsInvoice) {
              console.log('📄 Cliente quer nota fiscal e forneceu endereço completo - iniciando emissão...');
              
              // Usar dados atualizados do Firebase
              const dataToEmit = { ...freshData, address: customerData.address };
              await tryEmitInvoiceWithAddress(userId, phone, dataToEmit);
            } else {
              console.log('⚠️ Cliente não solicitou nota fiscal ou wantsInvoice não está setado');
            }
          } else {
            console.log('⚠️ Endereço INCOMPLETO. Faltam dados:');
            console.log('   Rua:', customerData.address.street || '❌');
            console.log('   Número:', customerData.address.number || '❌');
            console.log('   Bairro:', customerData.address.neighborhood || '❌');
            console.log('   Cidade:', customerData.address.city || '❌');
            console.log('   Estado:', customerData.address.state || '❌');
            console.log('   CEP:', customerData.address.zipCode || '❌');
          }
        }
      }
      
      // Cliente está respondendo à pergunta de QUANTIDADE
      if (context.waitingFor === 'quantity') {
        const numbersOnly = messageText.replace(/[^0-9]/g, '');
        const quantity = parseInt(numbersOnly);
        
        if (quantity > 0 && quantity <= 1000) {
          // Salvar quantidade no customerData com referência ao produto
          if (!customerData.quantities) {
            customerData.quantities = {};
          }
          
          // Se sabemos qual produto, salvar com o nome do produto
          if (context.productName) {
            customerData.quantities[context.productName] = quantity;
            console.log(`✅ Quantidade detectada e salva: ${quantity}x ${context.productName}`);
          } else {
            // Se não sabemos o produto específico, salvar como quantidade geral (última mencionada)
            customerData.lastQuantity = quantity;
            console.log(`✅ Quantidade detectada e salva: ${quantity} unidades`);
          }
          
          dataUpdated = true;
          await contextRef.remove();

          // Não gerar link Stripe aqui: o fluxo costuma seguir para CRM e só depois a IA envia a frase-gatilho
          // de pagamento. Gerar na quantidade causava erro duplicado e mensagem "não foi possível gerar o link"
          // antes dos dados do cliente, enquanto o bot continuava o atendimento normalmente.
        }
      }
      
      // Cliente está respondendo à pergunta do TELEFONE
      else if (context.waitingFor === 'phone') {
        const numbersOnly = messageText.replace(/[^0-9]/g, '');
        if (numbersOnly.length >= 10 && numbersOnly.length <= 15) {
          customerData.mobilePhone = numbersOnly;
          dataUpdated = true;
          console.log('✅ Telefone de contato salvo:', numbersOnly);
          if (context.nextWaitingFor) {
            await contextRef.set({
              waitingFor: context.nextWaitingFor,
              askedAt: new Date().toISOString()
            });
          } else {
            await contextRef.remove();
          }
        } else {
          console.log('⚠️ Telefone inválido recebido. Mantendo TELEFONE pendente.');
        }
      }
      
      // Cliente está respondendo à pergunta do NOME
      else if (context.waitingFor === 'name') {
        // Se o agente perguntou o nome, SEMPRE atualizar com a resposta do cliente
        // (mesmo que já exista um nome do perfil WhatsApp, a resposta do cliente tem prioridade)
        const words = messageText.trim().split(/\s+/);
        const hasNoNumbers = !/\d/.test(messageText);
        const hasNoSpecialChars = !/[@#$%&*()_+=\[\]{}|\\:;"'<>,.?/]/.test(messageText);
        const isReasonableLength = messageText.length >= 2 && messageText.length <= 100;
        
        if (words.length >= 1 && hasNoNumbers && hasNoSpecialChars && isReasonableLength) {
          const oldName = customerData.name || 'nenhum';
          customerData.name = messageText.trim();
          dataUpdated = true;
          console.log(`✅ Nome atualizado no CRM: "${oldName}" → "${customerData.name}"`);
          console.log('   (Resposta do cliente tem prioridade sobre nome do perfil WhatsApp)');
        } else {
          console.log('⚠️ Resposta não parece ser um nome válido, mantendo nome atual');
        }
        
        // Limpar contexto após processar
        await contextRef.remove();
      }
      
      // Cliente está respondendo à pergunta do CPF/CNPJ
      else if (context.waitingFor === 'cpfCnpj' && !customerData.cpfCnpj) {
        const numbersOnly = messageText.replace(/[^0-9]/g, '');
        
        // CPF: 11 dígitos
        if (numbersOnly.length === 11) {
          if (validateCPF(numbersOnly)) {
            customerData.cpfCnpj = numbersOnly;
            dataUpdated = true;
            console.log('✅ CPF detectado e salvo:', numbersOnly);
            await contextRef.remove();
          } else {
            // Evitar salvar telefone como CPF quando a pergunta inclui CPF/CNPJ
            if (!customerData.mobilePhone) {
              customerData.mobilePhone = numbersOnly;
              dataUpdated = true;
              console.log('⚠️ Resposta parece telefone. Salvando como telefone e mantendo CPF pendente:', numbersOnly);
            } else {
              console.log('⚠️ CPF inválido recebido. Mantendo CPF pendente.');
            }
          }
        }
        // CNPJ: 14 dígitos
        else if (numbersOnly.length === 14) {
          if (validateCNPJ(numbersOnly)) {
            customerData.cpfCnpj = numbersOnly;
            dataUpdated = true;
            console.log('✅ CNPJ detectado e salvo (14 dígitos):', numbersOnly);
            await contextRef.remove();
          } else {
            console.log('⚠️ CNPJ inválido recebido. Mantendo CPF/CNPJ pendente.');
          }
        }
      }
      
      // Cliente está respondendo à pergunta do EMAIL (sempre atualiza o valor no mesmo contacto)
      else if (context.waitingFor === 'email') {
        const emailRegex = /[\w\.-]+@[\w\.-]+\.\w+/;
        const emailMatch = messageText.match(emailRegex);
        
        if (emailMatch) {
          const nextEm = emailMatch[0].toLowerCase().trim();
          if (customerData.email !== nextEm) {
            customerData.email = nextEm;
            dataUpdated = true;
            console.log('✅ Email detectado e salvo:', customerData.email);
          }
          await contextRef.remove();
        }
      }
      
      // Cliente está respondendo a uma pergunta customizada
      else if (context.waitingFor === 'custom_field' && context.customField) {
        const fieldName = context.customField;
        const fieldType = context.customType || 'text';
        let isValid = false;
        let value = null;
        
        console.log(`📝 Processando resposta customizada: campo="${fieldName}", tipo="${fieldType}"`);
        
        // Validar conforme o tipo
        if (fieldType === 'number') {
          const numberMatch = messageText.match(/\d+/);
          if (numberMatch) {
            value = parseInt(numberMatch[0]);
            isValid = true;
          }
        } else if (fieldType === 'email') {
          const emailRegex = /[\w\.-]+@[\w\.-]+\.\w+/;
          const emailMatch = messageText.match(emailRegex);
          if (emailMatch) {
            value = emailMatch[0].toLowerCase().trim();
            isValid = true;
          }
        } else if (fieldType === 'phone') {
          const numbersOnly = messageText.replace(/[^0-9]/g, '');
          if (numbersOnly.length >= 10 && numbersOnly.length <= 15) {
            value = numbersOnly;
            isValid = true;
          }
        } else if (fieldType === 'date') {
          // Aceitar formato de data comum
          const datePatterns = [
            /\d{2}\/\d{2}\/\d{4}/, // DD/MM/YYYY
            /\d{4}-\d{2}-\d{2}/,   // YYYY-MM-DD
            /\d{2}\.\d{2}\.\d{4}/  // DD.MM.YYYY
          ];
          const hasDate = datePatterns.some(pattern => pattern.test(messageText));
          if (hasDate || messageText.trim().length >= 5) {
            value = messageText.trim();
            isValid = true;
          }
        } else {
          // tipo 'text' - aceitar qualquer texto não vazio
          if (messageText.trim().length > 0) {
            value = messageText.trim();
            isValid = true;
          }
        }
        
        if (isValid && value !== null) {
          // Garantir que customData existe
          if (!customerData.customData) {
            customerData.customData = {};
          }
          
          customerData.customData[fieldName] = value;
          dataUpdated = true;
          console.log(`✅ Campo customizado salvo: ${fieldName} = "${value}"`);
          await contextRef.remove();
        } else {
          console.log(`⚠️ Resposta inválida para campo ${fieldName} (tipo ${fieldType})`);
        }
      }
    }

    // Frases explícitas de nome (mesmo contacto / mesma chave) — atualiza sem criar novo registo
    if (
      crmAutoSaveStep &&
      crmAutoSaveStep.crmFields &&
      crmAutoSaveStep.crmFields.includes('name') &&
      !(context && context.waitingFor)
    ) {
      const m1 = messageText.match(/^(?:meu\s+nome\s+(?:é|e|eh)\s+|chamo-me\s+|sou\s+(?:o\s+|a\s+)?)(.+)$/i);
      const m2 = messageText.match(/\bnome\s*(?:é|e|eh|:)\s*(.+)$/i);
      const raw = (m1 && m1[1]) || (m2 && m2[1]);
      if (raw) {
        const candidate = raw.trim();
        if (
          candidate.length >= 2 &&
          candidate.length <= 100 &&
          !/^\d+$/.test(candidate) &&
          customerData.name !== candidate
        ) {
          customerData.name = candidate;
          dataUpdated = true;
          console.log('✅ [CRM] Nome atualizado (frase explícita):', candidate);
        }
      }
    }

    const waResolved = await resolveBestCusJidWithClient(client, phone, waMessage, prefetchedWaContact);
    finalizeCustomerPhoneForCrmRecord(customerData, phone, waResolved);
    if (waResolved?.jid) {
      console.log('📞 Número WhatsApp resolvido para CRM/preço:', waResolved.mobileDigits, `(${waResolved.source})`);
    } else if (/@lid$/i.test(String(phone || ''))) {
      console.log('📞 Número não exposto pelo WhatsApp (LID) — CRM: desconhecido até haver cadastro ou API.');
    }
    const phoneFieldsChanged = crmPhoneFingerprint(customerData) !== prevPhoneFingerprint;
    
    // Se algum dado foi atualizado (incl. resolução de telefone @c.us), salvar no Firebase
    if (dataUpdated || phoneFieldsChanged) {
      customerData.updatedAt = new Date().toISOString();
      
      // Usar update() ao invés de set() para não sobrescrever dados existentes
      await customerRef.update(customerData);
      const waJidForMirror = customerData.whatsappJid || customerData.phone || phone;
      await mirrorCustomerDataUnderMobileKey(userId, phoneNumber, waJidForMirror, customerData);
      console.log('💾 Dados do cliente atualizados no Firebase');
      
      // Log de resumo dos dados coletados
      console.log('📊 Dados coletados até agora:');
      console.log('   Nome:', customerData.name || '❌ Ainda não coletado');
      console.log('   Email:', customerData.email || '❌ Ainda não coletado');
      console.log('   CPF/CNPJ:', customerData.cpfCnpj || '❌ Ainda não coletado');
    }
    
  } catch (error) {
    console.error('❌ Erro ao detectar/salvar dados do cliente:', error);
  }
}

// 📅 Função para detectar e salvar agendamentos criados pelo agente
async function detectAndSaveAppointment(userId, phone, messageText, sanitizedNumber) {
  try {
    // Verificar se messageText existe
    if (!messageText || typeof messageText !== 'string') {
      return;
    }
    
    // Buscar configurações do assistente para ver se agendamentos estão habilitados
    const assistantSettingsSnapshot = await db.ref(`users/data/${userId}/assistant_settings`).once('value');
    const assistantSettings = assistantSettingsSnapshot.val() || {};
    
    if (!assistantSettings.enableAppointments) {
      return; // Agendamentos não habilitados
    }
    
    const appointmentTypes = assistantSettings.appointmentTypes || [];
    if (appointmentTypes.length === 0) {
      return; // Nenhum tipo de agendamento configurado
    }
    
    console.log('📅 [APPOINTMENT] Verificando se mensagem contém agendamento...');
    console.log('   Tipos permitidos:', appointmentTypes.join(', '));
    
    const lowerText = messageText.toLowerCase();
    
    // Padrões para detectar agendamento
    const appointmentKeywords = [
      'agendado', 'agendamento', 'marcado', 'confirmado', 'reservado',
      'horário confirmado', 'data confirmada', 'agendei', 'marquei'
    ];
    
    const hasAppointmentKeyword = appointmentKeywords.some(keyword => lowerText.includes(keyword));
    
    if (!hasAppointmentKeyword) {
      return; // Não parece ser um agendamento
    }
    
    console.log('📅 [APPOINTMENT] Detectado palavra-chave de agendamento!');
    
    // Tentar extrair informações do agendamento
    const dateRegex = /(\d{1,2}[\/\-]\d{1,2}[\/\-]\d{2,4}|\d{4}[\/\-]\d{1,2}[\/\-]\d{1,2})/;
    const timeRegex = /(\d{1,2}[:h]\d{2})/;
    
    const dateMatch = messageText.match(dateRegex);
    const timeMatch = messageText.match(timeRegex);
    
    if (!dateMatch || !timeMatch) {
      console.log('📅 [APPOINTMENT] Data ou horário não encontrado, pulando...');
      return;
    }
    
    // Detectar tipo de agendamento
    let detectedType = null;
    const typeMap = {
      'retirada': ['retirada', 'retirar', 'buscar'],
      'servico': ['serviço', 'servico', 'atendimento'],
      'visita': ['visita', 'visitar'],
      'entrega': ['entrega', 'entregar', 'delivery'],
      'ligacao': ['ligação', 'ligacao', 'ligar', 'telefone', 'call'],
      'consulta': ['consulta', 'consultar', 'atendimento', 'médico', 'medico'],
      'reuniao': ['reunião', 'reuniao', 'meeting', 'encontro']
    };
    
    for (const [type, keywords] of Object.entries(typeMap)) {
      if (appointmentTypes.includes(type) && keywords.some(keyword => lowerText.includes(keyword))) {
        detectedType = type;
        break;
      }
    }
    
    if (!detectedType) {
      // Usar o primeiro tipo disponível como padrão
      detectedType = appointmentTypes[0];
    }
    
    console.log('📅 [APPOINTMENT] Informações extraídas:');
    console.log('   Data:', dateMatch[0]);
    console.log('   Horário:', timeMatch[0]);
    console.log('   Tipo:', detectedType);
    
    // Buscar dados do cliente (chave alinhada à thread: sanitizedNumber / LID)
    const phoneNumber = customerDataKeyFromChatKey(sanitizedNumber || phone);
    const customerRef = db.ref(`customerData/${userId}/${phoneNumber}`);
    const customerSnapshot = await customerRef.once('value');
    const customerData = customerSnapshot.val() || {};
    
    // Criar agendamento
    const appointmentData = {
      titulo: `${detectedType.charAt(0).toUpperCase() + detectedType.slice(1)} - ${customerData.name || 'Cliente'}`,
      descricao: `Agendamento criado automaticamente via WhatsApp`,
      tipo: detectedType,
      status: 'confirmado',
      data: dateMatch[0],
      horario: timeMatch[0].replace('h', ':'),
      cliente: customerData.name || 'Cliente',
      telefone: phone,
      observacoes: `Criado automaticamente da conversa`,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      autoCreated: true,
      fromWhatsApp: true
    };
    
    // Salvar no Firebase
    const agendamentosRef = db.ref(`users/data/${userId}/agendamentos`);
    const newAgendamentoRef = agendamentosRef.push();
    await newAgendamentoRef.set(appointmentData);
    
    console.log('✅ [APPOINTMENT] Agendamento salvo com sucesso!');
    console.log('   ID:', newAgendamentoRef.key);
    console.log('   Dados:', JSON.stringify(appointmentData, null, 2));
    
  } catch (error) {
    console.error('❌ [APPOINTMENT] Erro ao detectar/salvar agendamento:', error);
  }
}

// Função para detectar quantidade mencionada no texto
function detectQuantity(messageText, productName) {
  try {
    const lowerText = messageText.toLowerCase();
    const lowerProduct = productName.toLowerCase();
    
    // Padrões de quantidade comuns
    // Ex: "2 sabões", "quero 3", "pode ser 5 unidades", "10 produtos"
    const patterns = [
      // Número + produto: "2 sabões", "3 lavagens"
      new RegExp(`(\\d+)\\s*${lowerProduct}`, 'i'),
      // Número + palavras indicativas + produto: "quero 2 do sabão"
      new RegExp(`(\\d+)\\s*(?:do|de|da)?\\s*${lowerProduct}`, 'i'),
      // Produto + número: "sabão, quero 2"
      new RegExp(`${lowerProduct}[^\\d]*(\\d+)`, 'i'),
      // Número + unidades/produtos: "quero 5 unidades", "pode ser 3 produtos"
      new RegExp(`(\\d+)\\s*(?:unidades?|produtos?|itens?)`, 'i'),
      // Apenas número seguido de espaço: "quero 2", "pode ser 3"
      /(?:quero|pode ser|gostaria de?|vou levar)\s*(\d+)/i
    ];
    
    for (const pattern of patterns) {
      const match = lowerText.match(pattern);
      if (match && match[1]) {
        const quantity = parseInt(match[1]);
        if (quantity > 0 && quantity <= 1000) { // Limite razoável
          console.log(`🔢 Quantidade detectada: ${quantity}x ${productName}`);
          return quantity;
        }
      }
    }
    
    // Se não encontrar quantidade específica, retornar 1
    return 1;
  } catch (error) {
    console.error('❌ Erro ao detectar quantidade:', error);
    return 1;
  }
}

// Função para buscar quantidades salvas dos produtos
async function getProductQuantities(userId, phone, products) {
  try {
    const phoneNumber = customerDataKeyFromChatKey(phone);
    const customerRef = db.ref(`customerData/${userId}/${phoneNumber}`);
    const snapshot = await customerRef.once('value');
    const customerData = snapshot.val();
    
    if (!customerData) {
      console.log('📝 Nenhuma quantidade salva, usando padrão (1)');
      return products.map(p => ({ ...p, quantity: 1 }));
    }
    
    console.log('📝 Buscando quantidades salvas...');
    
    // Para cada produto, buscar quantidade salva
    const productsWithQuantity = products.map(product => {
      let quantity = 1; // Padrão
      
      // Verificar se há quantidade específica salva para este produto
      if (customerData.quantities && customerData.quantities[product.name]) {
        quantity = customerData.quantities[product.name];
        console.log(`✅ Quantidade salva encontrada: ${quantity}x ${product.name}`);
      }
      // Se houver apenas uma última quantidade e só um produto, usar ela
      else if (customerData.lastQuantity && products.length === 1) {
        quantity = customerData.lastQuantity;
        console.log(`✅ Usando última quantidade salva: ${quantity}x ${product.name}`);
      }
      else {
        console.log(`⚠️ Nenhuma quantidade específica para ${product.name}, usando 1`);
      }
      
      return {
        ...product,
        quantity: quantity
      };
    });
    
    return productsWithQuantity;
    
  } catch (error) {
    console.error('❌ Erro ao buscar quantidades:', error);
    return products.map(p => ({ ...p, quantity: 1 }));
  }
}

// Função para detectar intenção de compra
function detectPurchaseIntent(messageText) {
  // Verificar se messageText existe
  if (!messageText || typeof messageText !== 'string') {
    return false;
  }
  
  const purchaseKeywords = [
    'quero comprar',
    'vou comprar',
    'quero levar',
    'pode fazer o pedido',
    'fechar pedido',
    'confirmar pedido',
    'finalizar compra',
    'quero esse',
    'quero este',
    'vou levar',
    'me vende',
    'comprar',
    'adquirir',
    'prosseguir com o pagamento',
    'prosseguir com pagamento',
    'fazer o pagamento',
    'quero pagar',
    'pagar agora',
    'aceito prosseguir',
    'pode prosseguir',
    'pode seguir'
  ];
  
  const lowerText = messageText.toLowerCase().trim().replace(/\s+/g, ' ');
  if (
    /^(ok|okay|sim|pode ser|isso|vamos|bora|fechado|combinado)\s*[!?.]*\s*$/i.test(lowerText)
  ) {
    return true;
  }
  return purchaseKeywords.some((keyword) => lowerText.includes(keyword));
}

/**
 * Igual a detectPurchaseIntent, mas não trata só "sim"/"ok"/etc. como intenção de pagamento.
 * Evita gerar checkout quando o cliente confirma um passo intermédio ("sim" ao catálogo) e a IA ainda pede dados.
 * O checkout por "sim" no fecho fica a cargo das frases da IA / marcador Stripe (shouldRunAutoStripeCheckout).
 */
function detectPurchaseIntentExcludingBareAffirmation(messageText) {
  if (!detectPurchaseIntent(messageText)) return false;
  const lowerText = String(messageText).toLowerCase().trim().replace(/\s+/g, ' ');
  if (/^(sim|ok|okay|pode ser|isso|vamos|bora|fechado|combinado)\s*[!?.]*\s*$/i.test(lowerText)) {
    return false;
  }
  return true;
}

/** Cliente pediu o link de pagamento (ex.: «kd o link», «manda o link»). */
function detectExplicitPaymentLinkRequest(messageText) {
  if (!messageText || typeof messageText !== 'string') return false;
  const t = normalizeText(messageText);
  const phrases = [
    'manda o link',
    'mande o link',
    'me manda o link',
    'me envia o link',
    'me manda o link do pagamento',
    'cadê o link',
    'cade o link',
    'kd o link',
    'que link',
    'onde esta o link',
    'nao recebi o link',
    'nao veio o link',
    'gera o link',
    'gerar o link',
    'link do pagamento',
    'link de pagamento',
    'url do pagamento'
  ];
  return phrases.some((p) => t.includes(p));
}

/** Marcador na última linha da resposta da IA — removido antes de enviar ao cliente; dispara checkout com 100% de intenção. */
const STRIPE_CHECKOUT_MARKER = '__SEND_STRIPE_CHECKOUT__';

function extractStripeCheckoutMarker(text) {
  if (!text || typeof text !== 'string' || !text.includes(STRIPE_CHECKOUT_MARKER)) {
    return { cleaned: text, fromMarker: false };
  }
  let cleaned = text.split(STRIPE_CHECKOUT_MARKER).join('');
  cleaned = cleaned.replace(/[ \t]*\n{3,}/g, '\n\n').trim();
  return { cleaned, fromMarker: true };
}

/**
 * Fallback: promessa de link + pagamento com verbos de envio (quando o texto varia muito do regex principal).
 * Mantido conservador para evitar disparo em "não enviamos link".
 */
function aiResponseSuggestsPaymentLinkBroad(aiResponse) {
  if (!aiResponse || typeof aiResponse !== 'string') return false;
  const n = normalizeText(aiResponse);
  if (/não\s+(vou|enviarei|mandarei|consigo|podemos)\s+enviar\s+.*\blink/.test(n)) return false;
  if (/não\s+temos\s+link|sem\s+link\s+de\s+pagamento|não\s+aceitamos\s+link/.test(n)) return false;
  const hasLink = /\blink\b/.test(n) || /https?:\/\//.test(aiResponse);
  if (!hasLink) return false;
  if (!/\b(pagamento|pagar|checkout|efetue|efetuar|concluir\s+a\s+compra|finalizar\s+a\s+compra)\b/.test(n)) {
    return false;
  }
  return /\b(enviando|enviar|segue|seguido|gerar|gerando|gerado|acesse|abaixo|instante|momento|stripe|clique)\b/.test(
    n
  );
}

function shouldRunAutoStripeCheckout(aiResponseCleaned, paymentProvider, fromMarker) {
  const prov = (paymentProvider || 'stripe').toLowerCase();
  if (prov !== 'stripe') return { go: false, reason: 'not_stripe' };
  if (fromMarker) return { go: true, reason: 'marker' };
  if (aiResponseShouldTriggerStripeCheckout(aiResponseCleaned)) return { go: true, reason: 'phrase_match' };
  if (aiResponseSuggestsPaymentLinkBroad(aiResponseCleaned)) return { go: true, reason: 'broad_heuristic' };
  return { go: false, reason: 'none' };
}

/**
 * A IA prometeu gerar/enviar o link (não só a frase fixa antiga).
 * Evita respostas do tipo «Estou gerando o link…» sem chamar o Stripe.
 */
function aiResponseShouldTriggerStripeCheckout(aiResponse) {
  if (!aiResponse || typeof aiResponse !== 'string') return false;
  const legacy = 'Perfeito! Vou enviar abaixo seu Link para que efetue o Pagamento.';
  if (aiResponse.includes(legacy)) return true;
  const n = normalizeText(aiResponse);
  if (n.includes(normalizeText(legacy))) return true;
  return (
    /gerando\s+(o\s+)?link\s+(de\s+)?pagamento/.test(n) ||
    /vou\s+gerar\s+(o\s+)?link\s+(de\s+)?pagamento/.test(n) ||
    /vou\s+(te\s+)?enviar\s+(o\s+)?link\s+(de\s+)?pagamento/.test(n) ||
    /estou\s+enviando\b[\s\S]{0,120}\blink\b[\s\S]{0,80}\bpagamento/.test(n) ||
    /estou\s+enviando\s+(abaixo\s+)?(o\s+|seu\s+)?link\b/.test(n) &&
      /\bpagamento\b/.test(n) ||
    /link\s+para\s+(que\s+)?voce\s+(efetue|possa)/.test(n) ||
    /\blink\s+para\s+que\s+efetue\s+o\s+pagamento/.test(n) ||
    /receber[a]?\s+.*\blink\b.*\bpagamento/.test(n) ||
    /(em breve|logo)\s+.*\blink\b.*\bpagamento/.test(n) ||
    /segue\s+(o\s+|abaixo\s+)?(o\s+)?link\s+(de\s+)?pagamento/.test(n)
  );
}

function normalizeText(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

function hasValidCatalogPrice(p) {
  if (p === null || p === undefined || p === '') return false;
  const n = Number(p);
  return Number.isFinite(n) && n >= 0;
}

const SUPPORTED_CATALOG_CURRENCIES = new Set(['BRL', 'USD', 'EUR', 'GBP', 'AUD']);

function normalizeCatalogCurrency(code, fallback = 'BRL') {
  const c = String(code || '').toUpperCase().trim();
  if (SUPPORTED_CATALOG_CURRENCIES.has(c)) return c;
  return String(fallback || 'BRL').toUpperCase().trim() || 'BRL';
}

function normalizeCatalogPricesByCurrency(mapLike) {
  const out = {};
  if (!mapLike || typeof mapLike !== 'object') return out;
  Object.entries(mapLike).forEach(([rawCode, rawPrice]) => {
    const code = normalizeCatalogCurrency(rawCode, '');
    if (!code) return;
    const n = Number(rawPrice);
    if (Number.isFinite(n) && n >= 0) {
      out[code] = n;
    }
  });
  return out;
}

function currencyByPhoneCountry(phoneOrJid) {
  const d = String(phoneOrJid || '').replace(/\D/g, '');
  if (!d) return null;
  if (d.startsWith('55')) return 'BRL'; // Brasil
  if (d.startsWith('44')) return 'GBP'; // Reino Unido
  if (d.startsWith('61')) return 'AUD'; // Austrália
  if (d.startsWith('1')) return 'USD'; // EUA/Canadá
  return null;
}

function digitsLookLikeInternationalMsisdn(d) {
  return typeof d === 'string' && /^\d{10,15}$/.test(d);
}

/**
 * WA-JS: mapeia LID → PN (@c.us) quando o WhatsApp Web já tem o par na sessão.
 * @see https://wppconnect.io/wa-js/functions/contact.getPnLidEntry.html
 */
async function tryGetPnFromLidViaWajs(client, lidJid) {
  const lid = String(lidJid || '').trim();
  if (!/@lid$/i.test(lid)) return null;
  const page = client && (client.waPage || client.page);
  if (!page || typeof page.evaluate !== 'function') return null;
  try {
    const evaluated = await page.evaluate(async (lidArg) => {
      try {
        const W = typeof window !== 'undefined' ? window.WPP : null;
        if (!W || !W.contact || typeof W.contact.getPnLidEntry !== 'function') {
          return { ok: false, reason: 'no_wpp' };
        }
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline) {
          const ok =
            W.isReady === true || (typeof W.isReady === 'function' && W.isReady());
          if (ok) break;
          await new Promise((r) => setTimeout(r, 80));
        }
        const r = await W.contact.getPnLidEntry(lidArg);
        const pn = r && r.phoneNumber;
        if (!pn) return { ok: false, reason: 'no_pn' };
        const ser =
          typeof pn._serialized === 'string'
            ? pn._serialized
            : pn.user && pn.server
              ? `${pn.user}@${pn.server}`
              : null;
        return { ok: true, serialized: ser };
      } catch (err) {
        return { ok: false, reason: 'err', message: err && err.message ? String(err.message) : String(err) };
      }
    }, lid);
    if (!evaluated || evaluated.ok !== true || !evaluated.serialized) {
      if (evaluated && evaluated.reason && evaluated.reason !== 'no_pn') {
        console.log('ℹ️ getPnLidEntry:', lid, evaluated.reason, evaluated.message || '');
      }
      return null;
    }
    const ser = String(evaluated.serialized).trim();
    if (!/@c\.us$/i.test(ser)) return null;
    const d = ser.replace(/@c\.us/i, '').replace(/\D/g, '');
    if (!digitsLookLikeInternationalMsisdn(d)) return null;
    console.log('✅ LID → número (getPnLidEntry):', lid, '→', `${d}@c.us`);
    return { jid: `${d}@c.us`, mobileDigits: d, source: 'wa_js_getPnLidEntry' };
  } catch (e) {
    console.warn('⚠️ tryGetPnFromLidViaWajs:', e.message);
    return null;
  }
}

/**
 * Mesma escolha de JID do texto: chat @lid só recebe no @lid.
 * Cair para @c.us deixa ack 0 (mensagem fantasma no Web, não chega no telemóvel).
 */
async function resolveOutboundChatJids(client, originalJid) {
  const jid = String(originalJid || '').trim();
  if (!jid) return [];
  const candidates = [];
  if (/@lid$/i.test(jid)) {
    console.log(`📤 [WPP] Envio só via LID (sem mapear para @c.us): ${jid}`);
    candidates.push(jid);
    return candidates;
  }
  if (/@c\.us$/i.test(jid)) {
    try {
      const page0 = client && (client.page || client.waPage || client.pupPage);
      if (page0 && typeof page0.evaluate === 'function') {
        const lid = await page0.evaluate(async (pn) => {
          try {
            if (!window.WPP?.contact?.queryExists) return null;
            const r = await WPP.contact.queryExists(pn);
            const wid = r && (r.wid || r.id || r);
            const ser =
              (wid && wid._serialized) ||
              (typeof wid === 'string' ? wid : null);
            return ser && String(ser).includes('@lid') ? String(ser) : null;
          } catch (_) {
            return null;
          }
        }, jid);
        if (lid && lid !== jid) {
          candidates.push(lid);
          console.log(`📤 [WPP] PN→LID para envio: ${jid} → ${lid}`);
        }
      }
    } catch (_) {
      /* ignore */
    }
  }
  candidates.push(jid);
  return candidates;
}

function formatUnknownError(err) {
  if (!err) return 'erro desconhecido';
  if (typeof err === 'string') return err;
  if (err.message) return String(err.message);
  if (err.text) return String(err.text);
  try {
    return JSON.stringify(err);
  } catch (_) {
    return String(err);
  }
}

/** Legenda de imagem/vídeo no WhatsApp: acima disto o envio da mídia é recusado. */
function truncateWhatsAppCaption(text) {
  const s = String(text || '');
  const max = 1024;
  if (s.length <= max) return s;
  return `${s.slice(0, max - 1).trimEnd()}…`;
}

let sharpModule;
function getSharp() {
  if (sharpModule !== undefined) return sharpModule;
  try {
    sharpModule = require('sharp');
  } catch (e) {
    console.warn('⚠️ sharp indisponível para fotos do catálogo:', e.message);
    sharpModule = null;
  }
  return sharpModule;
}

function looksLikeVideoBuffer(buffer) {
  if (!buffer || buffer.length < 12) return false;
  if (buffer.slice(4, 8).toString('ascii') === 'ftyp') return true;
  if (buffer[0] === 0x1a && buffer[1] === 0x45 && buffer[2] === 0xdf && buffer[3] === 0xa3) return true;
  return false;
}

async function bufferToJpegDataUrl(buffer) {
  const sharp = getSharp();
  if (!sharp) return null;
  const resizeOpts = { width: 1280, height: 1280, fit: 'inside', withoutEnlargement: true };
  let jpeg;
  try {
    jpeg = await sharp(buffer, { failOn: 'none', animated: false })
      .rotate()
      .resize(resizeOpts)
      .jpeg({ quality: 82, mozjpeg: true })
      .toBuffer();
  } catch (e) {
    jpeg = await sharp(buffer, { failOn: 'none' })
      .rotate()
      .resize(resizeOpts)
      .jpeg({ quality: 82 })
      .toBuffer();
  }
  if (!jpeg || !jpeg.length) return null;
  return `data:image/jpeg;base64,${jpeg.toString('base64')}`;
}

async function downloadRemoteMedia(url) {
  const r = await axios.get(url, {
    responseType: 'arraybuffer',
    timeout: 20000,
    maxContentLength: 16 * 1024 * 1024,
    maxBodyLength: 16 * 1024 * 1024,
    headers: {
      'User-Agent': 'Mozilla/5.0 (compatible; DadosIA/1.0)',
      Accept: '*/*'
    },
    validateStatus: (s) => s >= 200 && s < 400
  });
  const contentType = String(r.headers?.['content-type'] || '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  return { buffer: Buffer.from(r.data), contentType };
}

/**
 * A foto do catálogo ia pelo sendImage nativo: nome com "/" (ex. "Wplay / TV"),
 * base64 grande e MIME que o WhatsApp recusa (webp/heic) faziam o envio cair
 * no catch — o texto seguia, a foto não. Normaliza para JPEG pequeno, ou vídeo.
 */
async function prepareCatalogMediaForWhatsApp(image) {
  const raw = String(image || '').trim();
  if (!raw) return null;

  const videoFromBuffer = (buffer, contentType) => {
    const mime = String(contentType || '').startsWith('video/') ? contentType : 'video/mp4';
    return {
      dataUrl: `data:${mime};base64,${buffer.toString('base64')}`,
      kind: 'video',
      filename: 'catalogo.mp4'
    };
  };

  if (raw.startsWith('data:video/')) {
    return { dataUrl: raw, kind: 'video', filename: 'catalogo.mp4' };
  }

  if (raw.startsWith('data:image/')) {
    const comma = raw.indexOf(',');
    if (comma < 0) return { dataUrl: raw, kind: 'image', filename: 'catalogo.jpg' };
    try {
      const jpegUrl = await bufferToJpegDataUrl(Buffer.from(raw.slice(comma + 1), 'base64'));
      if (jpegUrl) return { dataUrl: jpegUrl, kind: 'image', filename: 'catalogo.jpg' };
    } catch (e) {
      console.warn('⚠️ [foto] sharp não converteu data URL:', e.message);
    }
    return { dataUrl: raw, kind: 'image', filename: 'catalogo.jpg' };
  }

  if (/^https?:\/\//i.test(raw)) {
    const remote = await downloadRemoteMedia(raw);
    const videoByExt = /\.(mp4|webm|mov|m4v)(\?|#|$)/i.test(raw);
    if (videoByExt || remote.contentType.startsWith('video/') || looksLikeVideoBuffer(remote.buffer)) {
      return videoFromBuffer(remote.buffer, remote.contentType);
    }
    try {
      const jpegUrl = await bufferToJpegDataUrl(remote.buffer);
      if (jpegUrl) return { dataUrl: jpegUrl, kind: 'image', filename: 'catalogo.jpg' };
    } catch (e) {
      console.warn('⚠️ [foto] sharp não converteu URL:', e.message);
    }
    if (remote.contentType.startsWith('image/')) {
      return {
        dataUrl: `data:${remote.contentType};base64,${remote.buffer.toString('base64')}`,
        kind: 'image',
        filename: 'catalogo.jpg'
      };
    }
    return null;
  }

  return null;
}

/**
 * Envia a mídia pelo mesmo WPP.chat.sendFileMessage do texto (não pelo sendImage
 * nativo, que parte no getMessageById / nome de ficheiro inválido).
 */
/**
 * WhatsApp Web (out/2026) separou prepRawMedia do módulo MediaPrep.
 * O wa-js 4.4.3 que estava fixo no projeto fica com MediaPrep undefined e
 * sendFileMessage rebenta em todas as fotos/áudios/vídeos. O texto não usa
 * esse caminho, por isso a resposta chega e a foto não.
 * O 4.7.2 já corrige o binding; este patch cobre a sessão se o bundle antigo
 * ainda estiver injectado até o browser reiniciar.
 */
async function patchWhatsAppMediaPrep(client) {
  const page = client && (client.page || client.waPage || client.pupPage);
  if (!page || typeof page.evaluate !== 'function') return { ok: false, reason: 'no_page' };
  try {
    const result = await page.evaluate(() => {
      try {
        const W = window.WPP;
        if (!W || !W.whatsapp) return { ok: false, reason: 'no_wpp' };
        const current = W.whatsapp.MediaPrep;
        const prepOf = (mod) => {
          if (!mod) return null;
          if (typeof mod.prepRawMedia === 'function') return mod.prepRawMedia;
          if (mod.default && typeof mod.default.prepRawMedia === 'function') return mod.default.prepRawMedia;
          return null;
        };
        if (prepOf(current)) return { ok: true, reason: 'already' };
        const req =
          typeof window.require === 'function'
            ? window.require
            : typeof require === 'function'
              ? require
              : null;
        if (!req) return { ok: false, reason: 'no_require' };
        let prepFn = null;
        let legacy = null;
        try {
          prepFn = prepOf(req('WAWebPrepRawMedia'));
        } catch (_) {}
        try {
          legacy = req('WAWebMediaPrep');
        } catch (_) {}
        if (typeof prepFn !== 'function') return { ok: false, reason: 'no_prepRawMedia' };
        const merged = Object.assign(
          {},
          legacy || {},
          legacy && legacy.default ? legacy.default : {},
          { prepRawMedia: prepFn }
        );
        try {
          Object.defineProperty(W.whatsapp, 'MediaPrep', {
            configurable: true,
            get: () => merged
          });
        } catch (_) {
          W.whatsapp.MediaPrep = merged;
        }
        return { ok: !!prepOf(W.whatsapp.MediaPrep), reason: 'patched' };
      } catch (e) {
        return { ok: false, reason: String((e && e.message) || e).slice(0, 200) };
      }
    });
    if (result && result.reason === 'patched') {
      console.log('🩹 [WPP] MediaPrep religado (prepRawMedia do WhatsApp Web novo)');
    } else if (result && !result.ok && result.reason !== 'already') {
      console.warn('⚠️ [WPP] MediaPrep não religado:', result.reason);
    }
    return result || { ok: false, reason: 'empty' };
  } catch (e) {
    console.warn('⚠️ [WPP] patch MediaPrep:', e.message);
    return { ok: false, reason: e.message };
  }
}

function logWaJsVersionOnce() {
  if (logWaJsVersionOnce.done) return;
  logWaJsVersionOnce.done = true;
  try {
    const pkgPath = require.resolve('@wppconnect/wa-js/package.json');
    const pkg = require(pkgPath);
    console.log('📦 [WPP] wa-js:', pkg.version);
  } catch (e) {
    console.warn('⚠️ [WPP] versão wa-js:', e.message);
  }
}

async function sendWhatsAppCatalogImage(client, to, media, caption) {
  logWaJsVersionOnce();
  await patchWhatsAppMediaPrep(client);
  await new Promise((r) => setTimeout(r, 400));
  const cap = truncateWhatsAppCaption(caption);
  const dataUrl = media.dataUrl;
  const filename = media.filename || (media.kind === 'video' ? 'catalogo.mp4' : 'catalogo.jpg');
  const kind = media.kind === 'video' ? 'video' : 'image';
  const page = client && (client.page || client.waPage || client.pupPage);
  const candidates = await resolveOutboundChatJids(client, to);
  const errors = [];

  if (!candidates.length) {
    throw new Error('foto do catálogo: destinatário vazio');
  }
  if (dataUrl.length > 8 * 1024 * 1024) {
    throw new Error('mídia do catálogo grande demais para o WhatsApp (máx. ~6 MB)');
  }

  if (page && typeof page.evaluate === 'function') {
    for (const jid of candidates) {
      try {
        const result = await page.evaluate(
          async (cid, b64, fname, capText, mediaKind) => {
            const out = { ok: false, ack: null, id: null, error: null };
            try {
              if (!window.WPP?.chat?.sendFileMessage) {
                out.error = 'no_sendFileMessage';
                return out;
              }
              try {
                if (typeof WPP.chat.find === 'function') await WPP.chat.find(cid);
              } catch (_) {}
              const r = await WPP.chat.sendFileMessage(cid, b64, {
                type: mediaKind,
                filename: fname,
                caption: capText || '',
                waitForAck: false
              });
              out.ack = typeof r?.ack === 'number' ? r.ack : null;
              out.id =
                (r && r.id && (r.id._serialized || (typeof r.id === 'string' ? r.id : null))) ||
                null;
              out.ok = true;
              return out;
            } catch (e) {
              out.error = String((e && (e.message || e.text)) || e).slice(0, 300);
              return out;
            }
          },
          jid,
          dataUrl,
          filename,
          cap,
          kind
        );
        if (result && result.ok) {
          console.log(
            `✅ [WPP] mídia catálogo (${kind}) → ${jid} ack=${result.ack} id=${result.id || '?'}`
          );
          return result;
        }
        errors.push(`${jid}:${result && result.error}`);
        console.warn(`⚠️ [WPP] mídia catálogo falhou → ${jid}:`, result && result.error);
      } catch (e) {
        errors.push(`${jid}:${e.message}`);
        console.warn(`⚠️ [WPP] mídia catálogo exception → ${jid}:`, e.message);
      }
    }
  }

  if (kind === 'image' && client && typeof client.sendImageFromBase64 === 'function') {
    for (const jid of candidates) {
      try {
        const r = await client.sendImageFromBase64(jid, dataUrl, filename, cap);
        console.log(`✅ [WPP] mídia catálogo nativa → ${jid}`);
        return r;
      } catch (e) {
        const msg = formatUnknownError(e);
        errors.push(`native:${jid}:${msg}`);
        console.warn(`⚠️ [WPP] sendImageFromBase64 → ${jid}:`, msg.slice(0, 220));
      }
    }
  }

  throw new Error(errors.filter(Boolean).join(' | ') || 'falha ao enviar foto do catálogo');
}

/**
 * sendText do WPPConnect chama WAPI.getMessageById após enviar — na WA Web atual
 * MsgStore.get está undefined. Enviamos só via WPP.chat (sem softOk falso).
 */
function patchClientSafeSendText(client) {
  if (!client || client.__iaSafeSendTextPatched) return;
  const originalSendText =
    typeof client.sendText === 'function' ? client.sendText.bind(client) : null;

  async function sendViaWppChat(page, chatId, text) {
    return page.evaluate(
      async (cid, body) => {
        const out = { ok: false, chatId: cid, steps: [], errors: [] };
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

        const pickId = (r) =>
          (r && r.id && (r.id._serialized || r.id)) ||
          (r && r.sendMsgResult && r.sendMsgResult.messageSendResult) ||
          (typeof r === 'string' ? r : null);

        const readLastMineAck = async () => {
          try {
            if (typeof WPP.chat.getMessages !== 'function') return null;
            const recent = await WPP.chat.getMessages(cid, { count: 8 });
            const mine = (recent || []).filter(
              (m) => m && (m.id?.fromMe || m.fromMe) && String(m.body || '') === String(body)
            );
            const last = mine[mine.length - 1] || null;
            if (!last) {
              const anyMine = (recent || []).filter((m) => m && (m.id?.fromMe || m.fromMe));
              const l2 = anyMine[anyMine.length - 1];
              if (l2 && typeof l2.ack === 'number') return { ack: l2.ack, id: l2.id?._serialized || null };
              return null;
            }
            return {
              ack: typeof last.ack === 'number' ? last.ack : null,
              id: last.id?._serialized || null
            };
          } catch (_) {
            return null;
          }
        };

        /** ack 0 = relógio; esperar subir para >=1 (enviado ao servidor) */
        const waitAckOk = async (initialAck, initialId) => {
          let ack = typeof initialAck === 'number' ? initialAck : null;
          let id = initialId || null;
          if (ack !== null && ack >= 1) return { ack, id };
          if (ack !== null && ack < 0) return { ack, id };
          const deadline = Date.now() + 15000;
          while (Date.now() < deadline) {
            await sleep(600);
            const cur = await readLastMineAck();
            if (cur && typeof cur.ack === 'number') {
              ack = cur.ack;
              id = cur.id || id;
              if (ack >= 1) return { ack, id };
              if (ack < 0) return { ack, id };
            }
          }
          return { ack, id };
        };

        const trySend = async (label, fn) => {
          try {
            const r = await fn();
            let ack =
              typeof r?.ack === 'number'
                ? r.ack
                : typeof r?.sendMsgResult?.messageSendResult === 'number'
                  ? r.sendMsgResult.messageSendResult
                  : null;
            let id = pickId(r);
            out.steps.push(label + '_sent_ack0=' + String(ack));

            const waited = await waitAckOk(ack, id);
            ack = waited.ack;
            id = waited.id || id;
            out.steps.push(label + '_final_ack=' + String(ack));

            if (ack !== null && ack < 1) {
              out.errors.push(label + ':ack=' + ack);
              return false;
            }
            // Sem ack legível mas há id: aceitar só após wait (já esperámos 15s)
            if (ack === null && !id) {
              out.errors.push(label + ':no_ack_no_id');
              return false;
            }
            if (ack === null) {
              // Ainda sem ack após wait — não mentir sucesso
              out.errors.push(label + ':ack_unknown');
              return false;
            }

            out.ok = true;
            out.id = id;
            out.ack = ack;
            out.via = label;
            out.steps.push(label + '_ok');
            return true;
          } catch (e) {
            const msg = String(e && e.message ? e.message : e);
            out.steps.push(label + '_fail');
            out.errors.push(label + ':' + msg.slice(0, 160));
            return false;
          }
        };

        try {
          if (!window.WPP || !WPP.chat) {
            out.error = 'no_WPP.chat';
            return out;
          }

          try {
            if (typeof WPP.chat.find === 'function') {
              await WPP.chat.find(cid);
              out.steps.push('find');
            }
          } catch (e) {
            out.steps.push('find_fail:' + String(e.message || e).slice(0, 80));
          }

          if (typeof WPP.chat.sendTextMessage === 'function') {
            if (
              await trySend('sendTextMessage', () =>
                WPP.chat.sendTextMessage(cid, body, {
                  createChat: true,
                  waitForAck: true,
                  markIsRead: false
                })
              )
            ) {
              return out;
            }
            // Segunda tentativa sem waitForAck (alguns builds resolvem cedo demais)
            if (
              await trySend('sendTextMessage_nowait', () =>
                WPP.chat.sendTextMessage(cid, body, {
                  createChat: true,
                  waitForAck: false,
                  markIsRead: false
                })
              )
            ) {
              return out;
            }
          } else {
            out.steps.push('no_sendTextMessage');
          }

          if (typeof WPP.chat.sendMessage === 'function') {
            if (
              await trySend('sendMessage', () =>
                WPP.chat.sendMessage(cid, body, { waitForAck: true })
              )
            ) {
              return out;
            }
          }

          // Abrir chat + DOM composer (último recurso)
          try {
            if (typeof WPP.chat.openChatBottom === 'function') {
              await WPP.chat.openChatBottom(cid);
              out.steps.push('open');
              await sleep(500);
            }
          } catch (e) {
            out.steps.push('open_fail:' + String(e.message || e).slice(0, 80));
          }

          if (typeof WPP.chat.sendTextMessage === 'function') {
            if (
              await trySend('sendTextMessage_after_open', () =>
                WPP.chat.sendTextMessage(cid, body, { waitForAck: true, markIsRead: false })
              )
            ) {
              return out;
            }
          }

          try {
            const editable =
              document.querySelector('div[contenteditable="true"][data-tab="10"]') ||
              document.querySelector('footer div[contenteditable="true"]') ||
              document.querySelector('div[contenteditable="true"][role="textbox"]');
            if (editable) {
              editable.focus();
              try {
                document.execCommand('selectAll', false, null);
                document.execCommand('insertText', false, body);
              } catch (_) {
                const dt = new DataTransfer();
                dt.setData('text/plain', body);
                editable.dispatchEvent(
                  new ClipboardEvent('paste', { clipboardData: dt, bubbles: true })
                );
              }
              await sleep(300);
              const sendBtn =
                document.querySelector('button[aria-label="Enviar"]') ||
                document.querySelector('button[aria-label="Send"]') ||
                document.querySelector('span[data-icon="send"]')?.closest('button') ||
                document.querySelector('button[data-tab="11"]');
              if (sendBtn) {
                sendBtn.click();
                out.steps.push('dom_clicked');
                const waited = await waitAckOk(null, null);
                out.steps.push('dom_final_ack=' + String(waited.ack));
                if (waited.ack !== null && waited.ack >= 1) {
                  out.ok = true;
                  out.ack = waited.ack;
                  out.id = waited.id;
                  out.via = 'dom_composer';
                  return out;
                }
                out.errors.push('dom:ack=' + String(waited.ack));
              } else {
                out.steps.push('dom_no_send_btn');
              }
            } else {
              out.steps.push('dom_no_composer');
            }
          } catch (e) {
            out.errors.push('dom:' + String(e.message || e).slice(0, 120));
          }

          out.error = out.errors.join(' | ') || 'all_send_paths_failed';
          return out;
        } catch (e) {
          out.error = String(e && e.message ? e.message : e);
          return out;
        }
      },
      String(chatId),
      String(text)
    );
  }

  client.sendText = async (to, content) => {
    const text = content == null ? '' : String(content);
    const originalJid = String(to || '').trim();
    if (!originalJid) throw new Error('sendText: destinatário vazio');
    if (!text.trim()) throw new Error('sendText: texto vazio');

    const candidates = await resolveOutboundChatJids(client, originalJid);
    if (!candidates.length) throw new Error('sendText: destinatário vazio');

    const page = client.page || client.waPage || client.pupPage;
    if (!page || typeof page.evaluate !== 'function') {
      throw new Error('sendText: page Puppeteer indisponível');
    }

    const attempts = [];
    for (const jid of candidates) {
      try {
        const result = await sendViaWppChat(page, jid, text);
        attempts.push(result);
        if (result && result.ok) {
          console.log(`✅ [WPP] sendText OK → ${jid} id=${result.id || '?'}`);
          return result;
        }
        console.warn(`⚠️ [WPP] sendText falhou → ${jid}:`, result && (result.error || result.steps));
      } catch (e) {
        attempts.push({ ok: false, chatId: jid, error: e.message });
        console.warn(`⚠️ [WPP] sendText exception → ${jid}:`, e.message);
      }
    }

    // Último recurso: sendText nativo (pode crashar no getMessageById DEPOIS de enviar)
    if (originalSendText) {
      for (const jid of candidates) {
        try {
          const r = await originalSendText(jid, text);
          console.log(`✅ [WPP] sendText nativo OK → ${jid}`);
          return r;
        } catch (e) {
          const m = String(e && e.message ? e.message : e);
          console.warn(`⚠️ [WPP] sendText nativo → ${jid}:`, m.slice(0, 180));
          // getMessageById parte DEPOIS do envio — verificar se a msg ficou com ack>=1
          if (/reading 'get'|getMessageById|MsgStore/i.test(m)) {
            try {
              const check = await page.evaluate(
                async (cid, body) => {
                  try {
                    if (!window.WPP?.chat?.getMessages) return { ack: null };
                    await new Promise((r) => setTimeout(r, 1500));
                    const recent = await WPP.chat.getMessages(cid, { count: 6 });
                    const mine = (recent || []).filter(
                      (x) => x && (x.id?.fromMe || x.fromMe) && String(x.body || '') === String(body)
                    );
                    const last = mine[mine.length - 1];
                    return {
                      ack: last && typeof last.ack === 'number' ? last.ack : null,
                      id: last?.id?._serialized || null
                    };
                  } catch (err) {
                    return { ack: null, error: String(err.message || err) };
                  }
                },
                jid,
                text
              );
              if (check && typeof check.ack === 'number' && check.ack >= 1) {
                console.log(`✅ [WPP] nativo enviou apesar do getMessageById (ack=${check.ack}) → ${jid}`);
                return { ok: true, id: check.id, ack: check.ack, via: 'native_ack_after_get_error' };
              }
              console.warn(`⚠️ [WPP] nativo pós-erro ack=${check && check.ack}`);
            } catch (_) {
              /* ignore */
            }
          }
        }
      }
    }

    const err = new Error(
      'Falha ao enviar WhatsApp: ' +
        attempts.map((a) => `${a.chatId}:${a.error || (a.steps || []).join(',')}`).join(' | ')
    );
    err.attempts = attempts;
    throw err;
  };

  client.__iaSafeSendTextPatched = true;
  console.log('🩹 [WPP] sendText patch ativo (WPP.chat only, sem softOk falso)');
  logWaJsVersionOnce();
  patchWhatsAppMediaPrep(client).catch((e) => console.warn('⚠️ [WPP] MediaPrep:', e.message));
}

function pushWppStringCandidate(out, v) {
  if (v == null) return;
  if (typeof v === 'string') {
    const t = v.trim();
    if (t) out.push(t);
    return;
  }
  if (typeof v === 'object' && v._serialized) pushWppStringCandidate(out, v._serialized);
}

/** Strings candidatas a número real (Contact + payload da mensagem WA). */
function collectWppPhoneCandidates(ct, waMsg) {
  const out = [];
  if (waMsg && typeof waMsg === 'object') {
    pushWppStringCandidate(out, waMsg.senderPn);
    pushWppStringCandidate(out, waMsg.author);
    const d = waMsg._data;
    if (d && typeof d === 'object') {
      pushWppStringCandidate(out, d.senderPn);
      pushWppStringCandidate(out, d.notifyName);
      if (d.from) pushWppStringCandidate(out, d.from);
      if (d.id) {
        if (typeof d.id === 'string') pushWppStringCandidate(out, d.id);
        else if (d.id.user && d.id.server) pushWppStringCandidate(out, `${d.id.user}@${d.id.server}`);
      }
    }
  }
  if (ct && typeof ct === 'object') {
    pushWppStringCandidate(out, ct.number);
    pushWppStringCandidate(out, ct.formattedNumber);
    pushWppStringCandidate(out, ct.shortPhone);
    pushWppStringCandidate(out, ct.notifyName);
    if (ct.id) {
      if (typeof ct.id === 'string') pushWppStringCandidate(out, ct.id);
      else {
        pushWppStringCandidate(out, ct.id._serialized);
        if (ct.id.user && ct.id.server) pushWppStringCandidate(out, `${ct.id.user}@${ct.id.server}`);
      }
    }
    if (ct.wid) {
      if (typeof ct.wid === 'string') pushWppStringCandidate(out, ct.wid);
      else pushWppStringCandidate(out, ct.wid._serialized);
    }
  }
  return out;
}

/**
 * Extrai JID @c.us + dígitos a partir do Contact / mensagem (chats @lid costumam expor `number`).
 * @returns {{ jid: string|null, mobileDigits: string|null, source: string }}
 */
function extractBestCusJidFromWppContact(ct, chatJid, waMsg = null) {
  const from = String(chatJid || '').trim();
  if (/@c\.us$/i.test(from)) {
    const d = from.replace(/@c\.us/i, '').replace(/\D/g, '');
    if (digitsLookLikeInternationalMsisdn(d)) {
      return { jid: `${d}@c.us`, mobileDigits: d, source: 'chat_jid_c_us' };
    }
  }
  const cands = collectWppPhoneCandidates(ct, waMsg);
  if (/@c\.us$/i.test(from)) cands.unshift(from);
  const seen = new Set();
  for (const raw0 of cands) {
    const raw = String(raw0 || '').trim();
    if (!raw) continue;
    const lk = raw.toLowerCase();
    if (seen.has(lk)) continue;
    seen.add(lk);
    if (/@lid$/i.test(raw) || /@g\.us$/i.test(raw) || /@newsletter\b/i.test(raw)) continue;
    if (/@c\.us$/i.test(raw) || /@s\.whatsapp\.net$/i.test(raw)) {
      const d = raw.replace(/@c\.us/i, '').replace(/@s\.whatsapp\.net/i, '').replace(/\D/g, '');
      if (digitsLookLikeInternationalMsisdn(d)) {
        return { jid: `${d}@c.us`, mobileDigits: d, source: 'candidate_jid' };
      }
      continue;
    }
    if (raw.includes('@')) continue;
    const digits = raw.replace(/\D/g, '');
    if (digitsLookLikeInternationalMsisdn(digits)) {
      return { jid: `${digits}@c.us`, mobileDigits: digits, source: 'candidate_digits' };
    }
  }
  return { jid: null, mobileDigits: null, source: 'none' };
}

async function resolveBestCusJidWithClient(client, chatJid, waMsg = null, prefetchedCt = null) {
  const from = String(chatJid || '').trim();
  let fromCt = extractBestCusJidFromWppContact(prefetchedCt, from, waMsg);
  if (fromCt.jid) return fromCt;

  if (!prefetchedCt && client && typeof client.getContactById === 'function') {
    try {
      const ct = await client.getContactById(from);
      fromCt = extractBestCusJidFromWppContact(ct, from, waMsg);
      if (fromCt.jid) return fromCt;
    } catch (e) {
      console.warn('⚠️ resolveBestCusJidWithClient getContactById:', e.message);
    }
  }

  if (client && /@lid$/i.test(from)) {
    const lidRes = await tryGetPnFromLidViaWajs(client, from);
    if (lidRes && lidRes.jid) return lidRes;
  }

  return fromCt;
}

/** Garante phone / whatsappJid / mobilePhone coerentes no CRM; @lid sem número → desconhecido. */
function finalizeCustomerPhoneForCrmRecord(customerData, rawChatJid, waResolved) {
  const raw = String(rawChatJid || '').trim();
  const resolved = waResolved && waResolved.jid && waResolved.mobileDigits ? waResolved : null;
  const mobExisting = customerData.mobilePhone ? String(customerData.mobilePhone).replace(/\D/g, '') : '';
  if (!resolved && digitsLookLikeInternationalMsisdn(mobExisting)) {
    const jid = `${mobExisting}@c.us`;
    customerData.mobilePhone = mobExisting;
    customerData.whatsappJid = jid;
    customerData.phone = jid;
    customerData.contactPhoneStatus = 'resolved';
    delete customerData.contactPhoneDisplay;
    if (/@lid$/i.test(raw)) customerData.waLidChatJid = raw;
    return;
  }
  if (resolved) {
    customerData.mobilePhone = resolved.mobileDigits;
    customerData.whatsappJid = resolved.jid;
    customerData.phone = resolved.jid;
    if (!customerData.originalPhone || /@lid$/i.test(String(customerData.originalPhone))) {
      customerData.originalPhone = resolved.jid;
    }
    if (/@lid$/i.test(raw)) customerData.waLidChatJid = raw;
    customerData.contactPhoneStatus = 'resolved';
    delete customerData.contactPhoneDisplay;
    return;
  }
  if (/@lid$/i.test(raw)) {
    customerData.waLidChatJid = raw;
    customerData.contactPhoneStatus = 'unknown';
    customerData.contactPhoneDisplay = 'desconhecido';
    if (!/@c\.us$/i.test(String(customerData.phone || ''))) {
      customerData.phone = raw;
    }
    return;
  }
  if (!customerData.phone) customerData.phone = raw;
  if (!customerData.originalPhone) customerData.originalPhone = raw;
}

/**
 * Chats @lid não trazem DDI no JID — API do contato + CRM (mobilePhone / @c.us).
 */
async function resolvePricingWhatsAppRef(userId, messageFrom, sanitizedNumber, client = null, waMsg = null) {
  const from = String(messageFrom || '').trim();
  if (!from) return from;

  const apiFirst = await resolveBestCusJidWithClient(client, from, waMsg, null);
  if (apiFirst.jid) return apiFirst.jid;

  if (/@c\.us$/i.test(from)) {
    const d = from.replace(/@c\.us/i, '').replace(/\D/g, '');
    if (d.length >= 10 && d.length <= 15) return from.replace(/@C\.US$/i, '@c.us');
  }

  const keysToTry = new Set();
  const chatThreadKey = customerDataKeyFromChatKey(sanitizedNumber || from);
  if (/^[0-9]{8,20}$/.test(String(chatThreadKey))) keysToTry.add(chatThreadKey);
  const digitsFromJid = from.replace(/[^0-9]/g, '');
  if (digitsFromJid && digitsFromJid.length >= 8 && digitsFromJid.length <= 20) keysToTry.add(digitsFromJid);
  const alt = String(sanitizedNumber || '')
    .replace(/_lid$/i, '')
    .replace(/\D/g, '');
  if (alt && alt.length >= 8 && alt.length <= 20 && alt !== digitsFromJid) keysToTry.add(alt);

  for (const key of keysToTry) {
    try {
      const snap = await db.ref(`customerData/${userId}/${key}`).once('value');
      const c = snap.val() || {};
      const mob = c.mobilePhone ? String(c.mobilePhone).replace(/\D/g, '') : '';
      if (mob.length >= 10 && mob.length <= 15) return `${mob}@c.us`;
      for (const fld of ['originalPhone', 'phone', 'whatsappJid']) {
        const raw = String(c[fld] || '').trim();
        if (!raw) continue;
        if (/@c\.us$/i.test(raw)) {
          const d2 = raw.replace(/@c\.us/i, '').replace(/\D/g, '');
          if (d2.length >= 10 && d2.length <= 15) return raw.replace(/@C\.US$/i, '@c.us');
        }
        if (/@lid$/i.test(raw)) continue;
        const only = raw.replace(/\D/g, '');
        if (only.length >= 10 && only.length <= 15) return `${only}@c.us`;
      }
    } catch (e) {
      console.warn('⚠️ resolvePricingWhatsAppRef CRM:', e.message);
    }
  }

  return from;
}

function selectCatalogPriceForCustomer(item, phoneOrJid) {
  if (!item) return null;
  const baseCurrency = normalizeCatalogCurrency(item.currency || 'BRL');
  const basePrice = hasValidCatalogPrice(item.price) ? Number(item.price) : null;
  const byCurrency = normalizeCatalogPricesByCurrency(item.pricesByCurrency);
  if (basePrice !== null && byCurrency[baseCurrency] === undefined) {
    byCurrency[baseCurrency] = basePrice;
  }
  const customerCurrency = currencyByPhoneCountry(phoneOrJid);
  if (customerCurrency && hasValidCatalogPrice(byCurrency[customerCurrency])) {
    return {
      price: Number(byCurrency[customerCurrency]),
      currency: customerCurrency,
      source: 'country_currency'
    };
  }
  if (basePrice !== null) {
    return { price: basePrice, currency: baseCurrency, source: 'base_price' };
  }
  const first = Object.entries(byCurrency).find(([, v]) => hasValidCatalogPrice(v));
  if (first) {
    return { price: Number(first[1]), currency: first[0], source: 'fallback_map' };
  }
  return null;
}

function stripeCurrencyCode(currencyCode) {
  const c = String(currencyCode || 'BRL').toLowerCase().trim();
  return /^[a-z]{3}$/.test(c) ? c : 'brl';
}

/** products/{uid} pode ficar sem price; o catálogo canônico é users/data/.../catalog_items */
async function mergeProductPriceFromCatalog(userId, product) {
  if (!product) return null;
  if (hasValidCatalogPrice(product.price)) {
    return {
      ...product,
      price: Number(product.price),
      currency: String(product.currency || 'BRL').toUpperCase(),
      pricesByCurrency: normalizeCatalogPricesByCurrency(product.pricesByCurrency),
      paymentMode: product.paymentMode,
      billingCycle: product.billingCycle
    };
  }

  const pid = product.id;
  if (pid) {
    const snap = await db.ref(`users/data/${userId}/catalog_items/${pid}`).once('value');
    if (snap.exists()) {
      const cat = snap.val();
      if (cat && hasValidCatalogPrice(cat.price)) {
        return {
          ...product,
          price: Number(cat.price),
          description: product.description || cat.description || '',
          tvLoginProduct: !!(product.tvLoginProduct || cat.tvLoginProduct),
          tvPlanKey: product.tvPlanKey || cat.tvPlanKey || '',
          paymentMode: cat.paymentMode || product.paymentMode,
          billingCycle: cat.billingCycle || product.billingCycle,
          currency: String(cat.currency || product.currency || 'BRL').toUpperCase(),
          pricesByCurrency: normalizeCatalogPricesByCurrency(
            cat.pricesByCurrency || product.pricesByCurrency
          )
        };
      }
    }
  }

  const catalogSnap = await db.ref(`users/data/${userId}/catalog_items`).once('value');
  if (!catalogSnap.exists()) return product;
  const want = normalizeForProductNameMatch(product.name || '');
  let match = null;
  catalogSnap.forEach((child) => {
    const c = child.val();
    if (!c || !c.name) return;
    if (normalizeForProductNameMatch(c.name) === want && hasValidCatalogPrice(c.price)) {
      match = { id: child.key, ...c };
    }
  });
  if (match) {
    return {
      ...product,
      id: match.id || product.id,
      price: Number(match.price),
      description: product.description || match.description || '',
      tvLoginProduct: !!(product.tvLoginProduct || match.tvLoginProduct),
      tvPlanKey: product.tvPlanKey || match.tvPlanKey || '',
      paymentMode: match.paymentMode || product.paymentMode,
      billingCycle: match.billingCycle || product.billingCycle,
      currency: String(match.currency || product.currency || 'BRL').toUpperCase(),
      pricesByCurrency: normalizeCatalogPricesByCurrency(
        match.pricesByCurrency || product.pricesByCurrency
      )
    };
  }
  return product;
}

/** Remove emojis (ex.: 📺 no nome do catálogo) para casar com o texto da IA */
function stripEmojisForMatch(text) {
  return String(text || '')
    .replace(/\uFE0F/g, '')
    .replace(/\p{Extended_Pictographic}/gu, '')
    .replace(/[\u{1F1E6}-\u{1F1FF}]/gu, '') // flags (regional indicators)
    .replace(/\s+/g, ' ')
    .trim();
}

/** Texto da mensagem vs nome do catálogo (espaços, barras, acentos, sem emoji) */
function normalizeForProductNameMatch(text) {
  const base = String(text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[*_`~]/g, ' ')
    .replace(/[^\p{L}\p{N}/\s-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\s*\/\s*/g, '/')
    .trim();
  return stripEmojisForMatch(base);
}

const PRODUCT_MATCH_STOPWORDS = new Set([
  'de', 'da', 'do', 'das', 'dos', 'e', 'em', 'no', 'na', 'nos', 'nas',
  'um', 'uma', 'o', 'a', 'os', 'as', 'para', 'com', 'por', 'ao', 'aos'
]);

function relaxedMessageMentionsProduct(bodyText, productName) {
  const p = normalizeForProductNameMatch(productName);
  const m = normalizeForProductNameMatch(bodyText);
  if (!p || !m) return false;
  const tokens = p
    .replace(/\//g, ' ')
    .split(/\s+/)
    .map((x) => x.trim())
    .filter((x) => x.length >= 2 && !PRODUCT_MATCH_STOPWORDS.has(x));
  if (!tokens.length) return false;
  if (tokens.length === 1 && tokens[0].length < 4) return false;
  const matched = tokens.filter((tk) => m.includes(tk)).length;
  const need = tokens.length === 1 ? 1 : Math.max(2, Math.ceil(tokens.length * 0.6));
  return matched >= need;
}

function messageMentionsProduct(bodyText, productName) {
  const p = normalizeForProductNameMatch(productName);
  if (!p) return false;
  const m = normalizeForProductNameMatch(bodyText);
  if (p.length < 4) {
    const escaped = p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`(?:^|[^a-z0-9])${escaped}(?:[^a-z0-9]|$)`).test(m)) return true;
  } else if (m.includes(p)) {
    return true;
  }
  const parts = p.split('/').map((s) => s.trim()).filter((s) => s.length >= 2);
  if (parts.length >= 2) {
    return parts.every((part) => {
      if (part.length >= 4) return m.includes(part);
      return new RegExp(`(?:^|[^a-z0-9])${part}(?:[^a-z0-9]|$)`).test(m);
    });
  }
  return relaxedMessageMentionsProduct(m, p);
}

/**
 * Lista produtos para casar com a conversa: une products/{uid} e catalog_items.
 * Muitos ambientes só têm dados completos em catalog_items; products/ pode estar vazio.
 */
async function resolveProductsForStripeMatching(userId) {
  const merged = new Map();
  const ps = await db.ref(`products/${userId}`).once('value');
  if (ps.exists()) {
    ps.forEach((child) => {
      merged.set(child.key, { id: child.key, ...child.val() });
    });
  }
  const cs = await db.ref(`users/data/${userId}/catalog_items`).once('value');
  if (cs.exists()) {
    cs.forEach((child) => {
      const c = child.val();
      if (!c || !c.name) return;
      const prev = merged.get(child.key);
      if (prev) {
        merged.set(child.key, {
          ...c,
          ...prev,
          name: prev.name || c.name,
          price: hasValidCatalogPrice(prev.price) ? prev.price : c.price,
          currency: prev.currency || c.currency,
          pricesByCurrency:
            prev.pricesByCurrency && Object.keys(prev.pricesByCurrency).length
              ? prev.pricesByCurrency
              : c.pricesByCurrency || {},
          description: prev.description || c.description || '',
          tvLoginProduct: !!(prev.tvLoginProduct || c.tvLoginProduct),
          tvPlanKey: prev.tvPlanKey || c.tvPlanKey || '',
          paymentMode: prev.paymentMode || c.paymentMode,
          billingCycle: prev.billingCycle || c.billingCycle
        });
      } else {
        merged.set(child.key, { id: child.key, ...c });
      }
    });
  }
  return Array.from(merged.values());
}

function normalizePlanKey(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

async function enrichOrderItemsWithCatalog(sellerUserId, items) {
  if (!items || !Array.isArray(items)) return [];
  const catalogSnap = await db.ref(`users/data/${sellerUserId}/catalog_items`).once('value');
  const catalog = catalogSnap.val() || {};
  const byName = {};
  Object.keys(catalog).forEach((id) => {
    const c = catalog[id];
    if (c && c.name) {
      byName[normalizeText(c.name)] = { id, ...c };
    }
  });

  return items.map((line) => {
    const enriched = { ...line };
    let cat = null;
    if (line.catalogItemId && catalog[line.catalogItemId]) {
      cat = { id: line.catalogItemId, ...catalog[line.catalogItemId] };
    } else if (line.name) {
      cat = byName[normalizeText(line.name)] || null;
    }
    if (cat) {
      enriched.catalogItemId = cat.id;
      enriched.tvLoginProduct = !!(cat.tvLoginProduct || line.tvLoginProduct);
      enriched.tvPlanKey = normalizePlanKey(
        cat.tvPlanKey || cat.planName || line.tvPlanKey || ''
      );
      enriched.paymentMode = resolveCatalogPaymentMode({ ...enriched, ...cat });
      enriched.billingCycle = line.billingCycle || cat.billingCycle || 'monthly';
      enriched.pricesByCurrency = normalizeCatalogPricesByCurrency(cat.pricesByCurrency);
      if (!line.lockedPrice) {
        if (hasValidCatalogPrice(cat.price)) enriched.price = Number(cat.price);
        if (cat.currency) enriched.currency = String(cat.currency).toUpperCase();
      }
    }
    return enriched;
  });
}

/** Duração da reserva de login TV no checkout (min). Depois volta a contar como disponível se ninguém pagar. Env: TV_RESERVATION_MINUTES (padrão 3, máx. 1440). */
function getTvReservationMinutes() {
  const n = parseInt(process.env.TV_RESERVATION_MINUTES, 10);
  if (Number.isFinite(n) && n >= 1 && n <= 1440) return n;
  return 3;
}

function tvLoginRowIsAvailable(item, nowMs = Date.now()) {
  if (!item || item.status === 'sold' || !item.login || !item.password) return false;
  if (item.status === 'reserved') {
    const until = item.reservedUntil ? new Date(item.reservedUntil).getTime() : 0;
    if (until && until > nowMs) return false;
  }
  return true;
}

function countAvailableTvForPlan(snap, planKeyNorm) {
  if (!snap || !snap.exists() || !planKeyNorm) return 0;
  const now = Date.now();
  let n = 0;
  snap.forEach((child) => {
    const item = child.val() || {};
    if (!tvLoginRowIsAvailable(item, now)) return;
    const rowKey = normalizePlanKey(item.planKey || item.planName || '');
    if (rowKey && rowKey === planKeyNorm) n += 1;
  });
  return n;
}

function findAvailableTvLoginRecord(snap, planKeyNorm) {
  let picked = null;
  if (!snap || !snap.exists()) return null;
  const now = Date.now();
  snap.forEach((child) => {
    if (picked) return;
    const item = child.val() || {};
    if (!tvLoginRowIsAvailable(item, now)) return;
    const rowKey = normalizePlanKey(item.planKey || item.planName || '');
    if (rowKey && planKeyNorm && rowKey === planKeyNorm) {
      picked = { id: child.key, ...item };
    }
  });
  return picked;
}

function customerMessageOutOfStock(itemName) {
  return (
    `📦 No momento o item "${itemName}" está sem estoque. ` +
    `Entre em contacto connosco ou tente novamente mais tarde.`
  );
}

function customerMessageTvUnavailable(itemName, minutes) {
  return (
    `📺 No momento todos os acessos de "${itemName}" estão vendidos ou reservados. ` +
    `Pode tentar de novo em cerca de ${minutes} minutos — as reservas temporárias expiram automaticamente. ` +
    `Se precisar de ajuda, fale connosco.`
  );
}

/**
 * Bloqueia checkout se não houver stock (catálogo) ou acessos TV livres para a quantidade pedida.
 */
async function assertCheckoutAvailability(userId, enrichedItems) {
  if (!userId || !Array.isArray(enrichedItems) || !enrichedItems.length) {
    return { ok: true };
  }
  const catalogSnap = await db.ref(`users/data/${userId}/catalog_items`).once('value');
  const catalog = catalogSnap.val() || {};
  const tvSnap = await db.ref(`users/data/${userId}/tv_logins`).once('value');
  const minutes = getTvReservationMinutes();

  const needTvByPlan = {};
  for (const line of enrichedItems) {
    const qty = Math.max(1, parseInt(line.quantity, 10) || 1);
    const cat = line.catalogItemId && catalog[line.catalogItemId] ? catalog[line.catalogItemId] : null;
    const planKey = normalizePlanKey(line.tvPlanKey || cat?.tvPlanKey || '');
    const tvLine = !!(line.tvLoginProduct || cat?.tvLoginProduct) && !!planKey;
    if (tvLine) {
      needTvByPlan[planKey] = (needTvByPlan[planKey] || 0) + qty;
    }
  }
  for (const pk of Object.keys(needTvByPlan)) {
    const need = needTvByPlan[pk];
    const have = countAvailableTvForPlan(tvSnap, pk);
    if (have < need) {
      const line = enrichedItems.find((l) => {
        const cat = l.catalogItemId && catalog[l.catalogItemId] ? catalog[l.catalogItemId] : null;
        const pkLine = normalizePlanKey(l.tvPlanKey || cat?.tvPlanKey || '');
        return (l.tvLoginProduct || cat?.tvLoginProduct) && pkLine === pk;
      });
      const cat = line?.catalogItemId && catalog[line.catalogItemId] ? catalog[line.catalogItemId] : null;
      const lineName = line?.name || cat?.name || 'este plano';
      return {
        ok: false,
        code: 'tv_unavailable',
        userMessage: customerMessageTvUnavailable(lineName, minutes)
      };
    }
  }

  for (const line of enrichedItems) {
    const qty = Math.max(1, parseInt(line.quantity, 10) || 1);
    const cat = line.catalogItemId && catalog[line.catalogItemId] ? catalog[line.catalogItemId] : null;
    const planKey = normalizePlanKey(line.tvPlanKey || cat?.tvPlanKey || '');
    const tvLine = !!(line.tvLoginProduct || cat?.tvLoginProduct) && !!planKey;
    if (tvLine) continue;

    const lineName = line.name || cat?.name || 'este item';
    if (cat) {
      const sq = parseInt(cat.stockQuantity, 10);
      if (Number.isFinite(sq) && sq < qty) {
        return {
          ok: false,
          code: 'out_of_stock',
          userMessage: customerMessageOutOfStock(lineName)
        };
      }
    }
  }

  return { ok: true };
}

function findTvLoginReservedForOrder(snap, planKeyNorm, orderId) {
  let picked = null;
  if (!snap || !snap.exists() || !orderId) return null;
  snap.forEach((child) => {
    if (picked) return;
    const item = child.val() || {};
    if (item.status !== 'reserved' || item.reservedOrderId !== orderId) return;
    if (!item.login || !item.password) return;
    const rowKey = normalizePlanKey(item.planKey || item.planName || '');
    if (rowKey && planKeyNorm && rowKey === planKeyNorm) {
      picked = { id: child.key, ...item };
    }
  });
  return picked;
}

async function appendTvLoginHistory(masterUserId, tvLoginId, entry) {
  try {
    const ref = db.ref(`users/data/${masterUserId}/tv_logins/${tvLoginId}/history`);
    const snap = await ref.once('value');
    let arr = snap.val();
    if (!Array.isArray(arr)) arr = [];
    arr.push({ ...entry, at: entry.at || new Date().toISOString() });
    await ref.set(arr.slice(-50));
  } catch (e) {
    console.error('❌ [TV LOGIN] appendTvLoginHistory:', e.message);
  }
}

async function releaseTvReservationsForOrder(userId, orderId) {
  if (!userId || !orderId) return;
  const snap = await db.ref(`users/data/${userId}/tv_logins`).once('value');
  if (!snap.exists()) return;
  const tasks = [];
  snap.forEach((child) => {
    const item = child.val() || {};
    if (item.status === 'reserved' && item.reservedOrderId === orderId) {
      const id = child.key;
      tasks.push(
        db.ref(`users/data/${userId}/tv_logins/${id}`).update({
          status: 'available',
          reservedOrderId: null,
          reservedUntil: null,
          updatedAt: new Date().toISOString()
        })
      );
      tasks.push(
        appendTvLoginHistory(userId, id, { event: 'reservation_released', orderId })
      );
    }
  });
  await Promise.all(tasks);
}

function resolveTvLineFromEnrichedItem(line, catalog) {
  const cat =
    line.catalogItemId && catalog && catalog[line.catalogItemId]
      ? catalog[line.catalogItemId]
      : null;
  const planKeyNorm = normalizePlanKey(
    line.tvPlanKey || cat?.tvPlanKey || cat?.planName || ''
  );
  const isTv = !!(line.tvLoginProduct || cat?.tvLoginProduct) && !!planKeyNorm;
  return { isTv, planKeyNorm, cat };
}

async function reserveTvLoginsForCheckoutOrder(userId, orderId, enrichedItems) {
  if (!userId || !orderId || !Array.isArray(enrichedItems)) return;
  const catalogSnap = await db.ref(`users/data/${userId}/catalog_items`).once('value');
  const catalog = catalogSnap.val() || {};
  const minutes = getTvReservationMinutes();

  for (const line of enrichedItems) {
    const { isTv, planKeyNorm } = resolveTvLineFromEnrichedItem(line, catalog);
    if (!isTv) {
      console.log('ℹ️ [TV] Reserva ignorada (item sem TV/planKey):', line.name || line.catalogItemId);
      continue;
    }
    const snap = await db.ref(`users/data/${userId}/tv_logins`).once('value');
    const login = findAvailableTvLoginRecord(snap, planKeyNorm);
    if (!login) {
      console.warn('⚠️ [TV] Sem estoque para reservar:', {
        planKey: planKeyNorm,
        orderId,
        item: line.name
      });
      continue;
    }
    const until = new Date(Date.now() + minutes * 60 * 1000).toISOString();
    await db.ref(`users/data/${userId}/tv_logins/${login.id}`).update({
      status: 'reserved',
      reservedOrderId: orderId,
      reservedUntil: until,
      planKey: login.planKey || planKeyNorm,
      updatedAt: new Date().toISOString()
    });
    await appendTvLoginHistory(userId, login.id, {
      event: 'reserved',
      orderId,
      reservedUntil: until
    });
    console.log('✅ [TV] Login reservado:', {
      loginId: login.id,
      planKey: planKeyNorm,
      orderId,
      reservedUntil: until,
      minutes
    });
  }
}

async function markTvLoginAllocated(masterUserId, tvLoginId, patch) {
  const soldAt = new Date().toISOString();
  await db.ref(`users/data/${masterUserId}/tv_logins/${tvLoginId}`).update({
    status: 'sold',
    soldAt,
    reservedOrderId: null,
    reservedUntil: null,
    ...patch,
    updatedAt: soldAt
  });
  await appendTvLoginHistory(masterUserId, tvLoginId, {
    event: 'sold',
    soldOrderId: patch.soldOrderId || null,
    at: soldAt
  });
}

async function sendTvLoginWhatsApp(masterUserId, customerPhone, text) {
  if (!customerPhone || !text) return;
  const client = activeClients.get(masterUserId);
  if (!client) {
    console.log('⚠️ [TV LOGIN] WPP offline — não foi possível enviar credenciais agora.');
    return;
  }
  try {
    await client.sendText(customerPhone, text);
  } catch (e) {
    console.error('❌ [TV LOGIN] Erro ao enviar WhatsApp:', e.message);
  }
}

async function saveTvMessageToConversation(masterUserId, customerPhone, body) {
  try {
    const sanitized = sanitizePhoneNumber(customerPhone);
    const msgRef = conversationMessagesRef(masterUserId, sanitized).push();
    await msgRef.set({
      from: '',
      to: customerPhone,
      body,
      timestamp: new Date().toISOString(),
      type: 'tv_credentials',
      isFromMe: true
    });
  } catch (e) {
    console.error('❌ [TV LOGIN] Erro ao salvar mensagem no histórico:', e.message);
  }
}

async function deliverTvLoginsForPaidOrder(sellerUserId, orderId, orderData) {
  try {
    if (!sellerUserId || !orderId || !orderData?.items || !Array.isArray(orderData.items)) return;
    const customer = await enrichOrderCustomerWithCrmMobile(sellerUserId, orderData.customer);
    const deliveryJid = waJidForSendFromCustomer(customer);
    if (!deliveryJid) {
      console.warn('⚠️ [TV LOGIN] Pedido pago sem JID WhatsApp (customer.phone)');
      return;
    }
    const soldToDisplay = formatSoldToDisplayFromCustomer(customer);

    const { tvAppDownloadUrl } = await getAssistantPaymentExtras(sellerUserId);
    const loginsSnap = await db.ref(`users/data/${sellerUserId}/tv_logins`).once('value');
    for (const line of orderData.items) {
      if (!line.tvLoginProduct || !line.tvPlanKey) continue;
      const planKeyNorm = normalizePlanKey(line.tvPlanKey);
      if (!planKeyNorm) continue;
      const qty = Math.max(1, parseInt(line.quantity, 10) || 1);
      for (let i = 0; i < qty; i++) {
        const freshSnap = await db.ref(`users/data/${sellerUserId}/tv_logins`).once('value');
        let login =
          findTvLoginReservedForOrder(freshSnap, planKeyNorm, orderId) ||
          findAvailableTvLoginRecord(freshSnap, planKeyNorm);
        if (!login) {
          console.error('❌ [TV LOGIN] Sem estoque para plano:', planKeyNorm);
          await sendTvLoginWhatsApp(
            sellerUserId,
            deliveryJid,
            `⚠️ Pagamento confirmado, mas não há login disponível no estoque para o plano (${line.name}). Nossa equipe vai te atender em instantes.`
          );
          continue;
        }
        await markTvLoginAllocated(sellerUserId, login.id, {
          soldOrderId: orderId,
          soldToPhone: soldToDisplay,
          soldToWhatsAppJid: deliveryJid,
          soldItemName: line.name || null,
          deliveryChannel: 'order_paid',
          soldBuyerName: customer?.name ? String(customer.name).trim() || null : null,
          soldBuyerEmail: customer?.email ? String(customer.email).trim() || null : null
        });
        let msg =
          `✅ *Pagamento confirmado!*\n\n` +
          `📺 *Acesso Wplay*\n` +
          `Plano: ${login.planName || line.name || '—'}\n` +
          `Login: ${login.login}\n` +
          `Senha: ${login.password}\n\n` +
          `_Guarde estes dados com segurança. Em caso de renovação mensal, seu acesso permanece ativo enquanto a assinatura estiver em dia._`;
        msg = appendTvAppDownloadFooter(msg, tvAppDownloadUrl);
        await sendTvLoginWhatsApp(sellerUserId, deliveryJid, msg);
        await saveTvMessageToConversation(sellerUserId, deliveryJid, msg);
      }
    }
  } catch (error) {
    console.error('❌ [TV LOGIN] Erro na entrega (pedido):', error.message);
  }
}

async function sendTvSubscriptionRenewalMessage(masterUserId, customerPhone, planName) {
  const text =
    `✅ *Mensalidade confirmada!*\n\n` +
    `Seu acesso *${planName || 'Wplay'}* continua ativo.\n` +
    `_Os mesmos login e senha enviados na primeira compra permanecem válidos._`;
  await sendTvLoginWhatsApp(masterUserId, customerPhone, text);
  await saveTvMessageToConversation(masterUserId, customerPhone, text);
}

async function handleTvSubscriptionStripeInvoice({ buyerUserId, subscriptionKey, subData, invoice }) {
  try {
    if (!invoice) return;

    let sellerUid = null;
    let planKeyNorm = null;
    let planName = 'Wplay';

    const catalogTvLine = Array.isArray(subData?.items)
      ? subData.items.find((l) => l?.tvLoginProduct && normalizePlanKey(l.tvPlanKey || ''))
      : null;

    if (
      (subData?.sellerUserId && subData?.tvPlanKey && subData?.tvLoginProduct) ||
      (subData?.sellerUserId && catalogTvLine)
    ) {
      sellerUid = subData.sellerUserId;
      planKeyNorm = normalizePlanKey(
        subData.tvPlanKey || catalogTvLine?.tvPlanKey || ''
      );
      planName =
        subData.planName || subData.catalogItemName || catalogTvLine?.name || 'Wplay';
    } else {
      const planId = subData?.planId;
      if (!planId) return;

      const planSnap = await db.ref(`plans/${planId}`).once('value');
      const plan = planSnap.val();
      if (!plan?.tvLoginProduct || !plan.tvPlanKey) return;

      sellerUid = plan.ownerUid;
      if (!sellerUid) {
        console.error('❌ [TV LOGIN] Plano sem ownerUid (vendedor). Configure o plano no painel.');
        return;
      }
      planKeyNorm = normalizePlanKey(plan.tvPlanKey);
      planName = plan.name || 'Wplay';
    }

    if (!sellerUid || !planKeyNorm) return;

    const customerMerged = await enrichOrderCustomerWithCrmMobile(sellerUid, {
      ...subData.customer,
      phone: subData.customer?.phone || subData.customer?.originalPhone || ''
    });
    let deliveryJid = waJidForSendFromCustomer(customerMerged);
    if (!deliveryJid && subData.customer?.mobilePhone) {
      const d = String(subData.customer.mobilePhone).replace(/\D/g, '');
      if (d.length >= 10) deliveryJid = `${d}@c.us`;
    }
    if (!deliveryJid) {
      console.error('❌ [TV LOGIN] Assinatura sem JID WhatsApp ou telefone do cliente.');
      return;
    }
    const soldToDisplay = formatSoldToDisplayFromCustomer(customerMerged);

    const billingReason = invoice.billing_reason || '';

    if (billingReason === 'subscription_cycle') {
      await sendTvSubscriptionRenewalMessage(sellerUid, deliveryJid, planName);
      return;
    }

    const subRef = db.ref(`subscriptions/${buyerUserId}/${subscriptionKey}`);
    const subFresh = (await subRef.once('value')).val() || {};
    if (subFresh.tvCredentialsDelivered) {
      return;
    }

    const { tvAppDownloadUrl } = await getAssistantPaymentExtras(sellerUid);
    const loginsSnap = await db.ref(`users/data/${sellerUid}/tv_logins`).once('value');
    const login =
      findTvLoginReservedForOrder(loginsSnap, planKeyNorm, subscriptionKey) ||
      findAvailableTvLoginRecord(loginsSnap, planKeyNorm);
    if (!login) {
      console.error('❌ [TV LOGIN] Sem estoque TV para assinatura, plano:', planKeyNorm, 'sub:', subscriptionKey);
      await sendTvLoginWhatsApp(
        sellerUid,
        deliveryJid,
        `⚠️ Pagamento recebido, mas não há login disponível no estoque (${planName}). Entraremos em contato.`
      );
      return;
    }

    const stripeSubId = subData.stripeSubscriptionId || invoice.subscription || null;
    await markTvLoginAllocated(sellerUid, login.id, {
      soldOrderId: subscriptionKey,
      soldToPhone: soldToDisplay,
      soldToWhatsAppJid: deliveryJid,
      soldItemName: planName || null,
      stripeSubscriptionId: stripeSubId,
      buyerUserId,
      deliveryChannel: 'subscription_first_invoice',
      recurring: true,
      soldBuyerName: customerMerged?.name ? String(customerMerged.name).trim() || null : null,
      soldBuyerEmail: customerMerged?.email ? String(customerMerged.email).trim() || null : null
    });

    await subRef.update({
      tvCredentialsDelivered: true,
      tvLoginId: login.id,
      tvCredentialsDeliveredAt: new Date().toISOString()
    });

    let msg =
      `✅ *Assinatura ativa!*\n\n` +
      `📺 *Acesso Wplay — ${planName}*\n` +
      `Login: ${login.login}\n` +
      `Senha: ${login.password}\n\n` +
      `_Cobrança recorrente mensal: a cada pagamento confirmado você recebe confirmação; os dados de acesso são os mesmos._`;
    msg = appendTvAppDownloadFooter(msg, tvAppDownloadUrl);
    await sendTvLoginWhatsApp(sellerUid, deliveryJid, msg);
    await saveTvMessageToConversation(sellerUid, deliveryJid, msg);
  } catch (error) {
    console.error('❌ [TV LOGIN] Erro na entrega (assinatura):', error.message);
  }
}

// Função para criar sessão de checkout no Stripe
async function createStripeCheckoutSession(stripeApiKey, customerData, items, userId, successUrl, cancelUrl, metadata = {}) {
  try {
    const stripe = new Stripe(stripeApiKey, { apiVersion: '2023-10-16' });
    const lineItems = items.map(item => {
      const price = item.price !== null && item.price !== undefined ? parseFloat(item.price) : null;
      if (price === null || Number.isNaN(price)) {
        throw new Error(`Item sem preço: ${item.name}`);
      }
      const currency = stripeCurrencyCode(item.currency);
      return {
        price_data: {
          currency,
          product_data: {
            name: item.name,
            ...(item.description ? { description: item.description } : {})
          },
          unit_amount: Math.round(price * 100)
        },
        quantity: item.quantity || 1
      };
    });

    const lineCurrencies = [...new Set(lineItems.map((li) => String(li.price_data.currency || '').toLowerCase()))];
    const allLineItemsBrl = lineCurrencies.length === 1 && lineCurrencies[0] === 'brl';

    const sessionParams = {
      mode: 'payment',
      line_items: lineItems,
      success_url: successUrl,
      cancel_url: cancelUrl,
      customer_email: customerData?.email || undefined,
      locale: 'pt-BR',
      metadata: {
        userId: userId || '',
        phone: customerData?.originalPhone || customerData?.phone || '',
        ...metadata
      }
    };
    /** Pix só em BRL; lista explícita evita o Checkout omitir Pix com lista 100% dinâmica. */
    if (allLineItemsBrl) {
      sessionParams.payment_method_types = ['card', 'pix'];
    }

    const session = await stripe.checkout.sessions.create(sessionParams);

    const totalValue = items.reduce((sum, item) => {
      const price = item.price !== null && item.price !== undefined ? parseFloat(item.price) : 0;
      return sum + (price * (item.quantity || 1));
    }, 0);

    const firstCur = items[0]?.currency ? stripeCurrencyCode(items[0].currency) : 'brl';
    return {
      success: true,
      sessionId: session.id,
      checkoutUrl: session.url,
      value: totalValue,
      currency: firstCur
    };
  } catch (error) {
    console.error('❌ Erro ao criar sessão Stripe:', error.message);
    return { success: false, error: error.message };
  }
}

async function createStripeSubscriptionCheckoutSession(stripeApiKey, customerData, planData, userId, successUrl, cancelUrl) {
  try {
    const stripe = new Stripe(stripeApiKey, { apiVersion: '2023-10-16' });
    const amount = Math.round(parseFloat(planData.price || 0) * 100);
    if (!amount || Number.isNaN(amount) || amount <= 0) {
      throw new Error('Valor do plano inválido para assinatura Stripe');
    }

    const interval = planData.billingCycle === 'yearly' ? 'year' : 'month';
    const currency = stripeCurrencyCode(planData.currency || 'eur');
    const session = await stripe.checkout.sessions.create({
      mode: 'subscription',
      success_url: successUrl,
      cancel_url: cancelUrl,
      customer_email: customerData?.email || undefined,
      locale: 'pt-BR',
      line_items: [
        {
          price_data: {
            currency,
            recurring: { interval },
            product_data: {
              name: planData.name || 'Plano de Assinatura'
            },
            unit_amount: amount
          },
          quantity: 1
        }
      ],
      metadata: {
        userId: userId || '',
        planId: planData?.id || '',
        planName: planData?.name || '',
        billingCycle: planData?.billingCycle || 'monthly',
        tvLoginProduct: planData?.tvLoginProduct ? '1' : '0',
        tvPlanKey: planData?.tvPlanKey ? normalizePlanKey(planData.tvPlanKey) : ''
      }
    });

    return {
      success: true,
      subscriptionId: session.subscription || null,
      stripeSessionId: session.id,
      checkoutUrl: session.url,
      invoiceUrl: session.url,
      value: parseFloat(planData.price || 0),
      cycle: interval === 'year' ? 'YEARLY' : 'MONTHLY',
      nextDueDate: null
    };
  } catch (error) {
    console.error('❌ Erro ao criar assinatura Stripe:', error.message);
    return { success: false, error: error.message };
  }
}

/** one_time | recurring — explícito no catálogo; TV com tvPlanKey mantém recorrente por defeito. */
function resolveCatalogPaymentMode(line) {
  const raw = String(line?.paymentMode || '').toLowerCase().trim();
  if (raw === 'recurring' || raw === 'subscription') return 'recurring';
  if (raw === 'one_time' || raw === 'onetime' || raw === 'one-time') return 'one_time';
  const pk = normalizePlanKey(line?.tvPlanKey || '');
  if (line?.tvLoginProduct && pk) return 'recurring';
  return 'one_time';
}

function catalogLineIsRecurring(line) {
  return resolveCatalogPaymentMode(line) === 'recurring';
}

function checkoutItemsAreAllRecurring(enrichedItems) {
  if (!Array.isArray(enrichedItems) || !enrichedItems.length) return false;
  return enrichedItems.every((line) => catalogLineIsRecurring(line));
}

function checkoutItemsHaveMixedPaymentModes(enrichedItems) {
  if (!Array.isArray(enrichedItems) || enrichedItems.length < 2) return false;
  const modes = enrichedItems.map((line) => resolveCatalogPaymentMode(line));
  return modes.includes('one_time') && modes.includes('recurring');
}

/** @deprecated use checkoutItemsAreAllRecurring */
function checkoutItemsAreAllTvSubscription(enrichedItems) {
  return checkoutItemsAreAllRecurring(enrichedItems);
}

async function createStripeCatalogTvSubscriptionCheckoutSession(
  stripeApiKey,
  customerData,
  catalogLine,
  sellerUserId,
  successUrl,
  cancelUrl,
  metadata = {}
) {
  try {
    const stripe = new Stripe(stripeApiKey, { apiVersion: '2023-10-16' });
    const price = parseFloat(catalogLine.price);
    const amount = Math.round(price * 100);
    if (!amount || Number.isNaN(amount) || amount <= 0) {
      throw new Error('Preço inválido para assinatura recorrente');
    }
    const billingCycle = catalogLine.billingCycle === 'yearly' ? 'yearly' : 'monthly';
    const interval = billingCycle === 'yearly' ? 'year' : 'month';
    const currency = stripeCurrencyCode(catalogLine.currency || 'eur');
    const tvPlanKey = normalizePlanKey(catalogLine.tvPlanKey || '');
    const isTv = !!catalogLine.tvLoginProduct && !!tvPlanKey;
    const subMeta = {
      userId: sellerUserId || '',
      subscriptionKey: metadata.subscriptionKey || '',
      catalogItemId: catalogLine.catalogItemId || '',
      catalogItemName: catalogLine.name || '',
      planName: catalogLine.name || 'Assinatura',
      billingCycle,
      paymentMode: 'recurring',
      tvLoginProduct: isTv ? '1' : '0',
      tvPlanKey: isTv ? tvPlanKey : '',
      sellerUserId: sellerUserId || '',
      checkoutSource: metadata.checkoutSource || 'whatsapp_catalog',
      customerPhone: customerData?.originalPhone || customerData?.phone || ''
    };

    const session = await stripe.checkout.sessions.create({
      mode: 'subscription',
      success_url: successUrl,
      cancel_url: cancelUrl,
      customer_email: customerData?.email || undefined,
      locale: 'pt-BR',
      line_items: [
        {
          price_data: {
            currency,
            recurring: { interval },
            product_data: {
              name: catalogLine.name || 'Assinatura',
              ...(catalogLine.description
                ? { description: String(catalogLine.description).slice(0, 500) }
                : {})
            },
            unit_amount: amount
          },
          quantity: Math.max(1, parseInt(catalogLine.quantity, 10) || 1)
        }
      ],
      metadata: subMeta,
      subscription_data: {
        metadata: { ...subMeta }
      }
    });

    return {
      success: true,
      subscriptionId: session.subscription || null,
      sessionId: session.id,
      stripeSessionId: session.id,
      checkoutUrl: session.url,
      value: price,
      currency,
      cycle: interval === 'year' ? 'YEARLY' : 'MONTHLY',
      billingCycle
    };
  } catch (error) {
    console.error('❌ Erro ao criar assinatura Stripe (catálogo TV):', error.message);
    return { success: false, error: error.message };
  }
}

function subscriptionCycleLabelPt(billingCycle) {
  return billingCycle === 'yearly' ? 'ano' : 'mês';
}

/** Texto antes do link Stripe + URL do app (pós-pagamento TV), em assistant_settings */
async function getAssistantPaymentExtras(userId) {
  try {
    const snap = await db.ref(`users/data/${userId}/assistant_settings`).once('value');
    const s = snap.val() || {};
    const messageBeforePaymentLink = String(
      s.messageBeforePaymentLink || s.paymentStripeMessage || ''
    ).trim();
    const tvAppDownloadUrl = String(s.tvAppDownloadUrl || '').trim();
    return { messageBeforePaymentLink, tvAppDownloadUrl };
  } catch (e) {
    return { messageBeforePaymentLink: '', tvAppDownloadUrl: '' };
  }
}

function appendTvAppDownloadFooter(text, appUrl) {
  if (!text || !String(appUrl || '').trim()) return text;
  const u = String(appUrl).trim();
  return `${text}\n\n📲 *Download do app*\n${u}`;
}

/** Últimas mensagens do assistente (concatenadas) para interpretar "sim" após pergunta sobre credenciais. */
async function getRecentAssistantContextForTv(userId, sanitizedNumber) {
  try {
    const snap = await conversationMessagesRef(userId, sanitizedNumber)
      .orderByChild('timestamp')
      .limitToLast(80)
      .once('value');
    const rows = [];
    snap.forEach((ch) => {
      const v = ch.val();
      if (v && v.isFromMe && v.body && String(v.body).trim()) {
        rows.push({ t: v.timestamp || '', body: String(v.body).trim() });
      }
    });
    rows.sort((a, b) => String(a.t).localeCompare(String(b.t)));
    return rows
      .slice(-8)
      .map((r) => r.body)
      .join('\n')
      .slice(-2800);
  } catch (e) {
    console.warn('⚠️ getRecentAssistantContextForTv:', e.message);
    return '';
  }
}

/** Logins TV vendidos e atribuídos a este chat (LID / @c.us / CRM mobile). */
function findSoldTvLoginsForChat(snap, crmKeyCtx, mobileCtx, waFrom) {
  const out = [];
  if (!snap || !snap.exists()) return out;
  const fromNorm = String(waFrom || '').trim().toLowerCase();
  snap.forEach((child) => {
    const v = child.val() || {};
    if (v.status !== 'sold' || !v.login || !v.password) return;
    const jidRaw = String(v.soldToWhatsAppJid || '').trim().toLowerCase();
    const jidSrc = v.soldToWhatsAppJid || v.soldToPhone || '';
    const jDigits = String(jidSrc).replace(/\D/g, '');
    const blobD = `${v.soldToPhone || ''}|${v.soldToWhatsAppJid || ''}`.replace(/\D/g, '');
    const matchChat = crmKeyCtx && jDigits && String(crmKeyCtx) === jDigits;
    const matchMobile =
      mobileCtx && String(mobileCtx).length >= 8 && blobD.includes(String(mobileCtx));
    const matchJid = Boolean(jidRaw && fromNorm && jidRaw === fromNorm);
    if (matchChat || matchMobile || matchJid) {
      out.push({ id: child.key, ...v });
    }
  });
  return out;
}

function detectTvCredentialRecoveryIntent(text) {
  const n = normalizeText(text);
  if (!n || n.length < 4) return false;
  if (
    /\b(quero\s+comprar|fazer\s+pedido|primeira\s+vez|assinar\s+agora|checkout|nova\s+assinatura)\b/.test(
      n
    )
  ) {
    return false;
  }
  /** login, usuario (pt/en normalizado), senha, password, acesso, creden(ciais) */
  const kw = /\b(login|usuario|senha|password|acesso)\b/;
  const kwc = /\b(login|usuario|senha|password|acesso|creden)\b/;

  if (/\bperdi\b/.test(n) && kw.test(n)) return true;
  if (/\besqueci\b/.test(n) && kw.test(n)) return true;
  if (/\bnao\s+consigo\s+entrar\b/.test(n) || /\bnao\s+entra\b/.test(n)) return true;
  if (/\brecuperar\b/.test(n) && kw.test(n)) return true;
  if (/\b(minhas|meus)\s+antig/.test(n)) return true;
  if (/\bqual\b/.test(n) && kw.test(n)) return true;
  if (
    /\b(manda|envia|reenvia|reenvie|preciso|quero|me\s+manda|me\s+passa|passa|mande|envie|me\s+envia)\b/.test(
      n
    ) &&
    kwc.test(n)
  ) {
    return true;
  }
  if (/\breenvia\b/.test(n) && kwc.test(n)) return true;
  if (/\blogin\b/.test(n) && /\b(senha|creden|password|usuario)\b/.test(n)) return true;
  if (/\bsenha\b/.test(n) && /\b(login|usuario|password)\b/.test(n)) return true;
  if (/\bpassword\b/.test(n) && /\b(login|usuario|senha)\b/.test(n)) return true;
  if (/\busuario\b/.test(n) && /\b(senha|login|password)\b/.test(n)) return true;
  return false;
}

/** Respostas curtas afirmativas após o bot falar em credenciais / acesso / reenvio. */
function isAffirmativeTvCredentialFollowup(userText, mergedAssistantContext) {
  const n = normalizeText(userText);
  if (!n || n.length > 120) return false;
  /** Não usar "ok" — é gatilho genérico demais em conversas normais. */
  if (
    !/^(sim|pode|claro|isso|manda|envia|confirmo|confirmado|quero|desejo|prossiga|prosseguir|yes|si)\b/.test(
      n
    )
  ) {
    return false;
  }
  const la = normalizeText(mergedAssistantContext || '');
  if (!la) return false;
  const hasCredTopic = /\b(creden|senha|login|usuario|password|reenvi|acesso|wplay)\b/.test(la);
  const hasOfferOrConfirm =
    /\b(gerar|nova|novo|enviar|mandar|reenvi|confirm|deseja|prossegu|segue|substitu|prosseguir)\b/.test(
      la
    ) ||
    /\b(posso|pode)\s+(te\s+)?(enviar|mandar|reenvia)/.test(la) ||
    /\b(mandar|enviar)\s+(as\s+|os\s+)?(creden|dados)\b/.test(la);
  return hasCredTopic && hasOfferOrConfirm;
}

/**
 * Pedido explícito de credenciais / perda de acesso: envia SEMPRE os dados reais do Firebase
 * e não chama a IA (evita inventar logins e misturar com checkout Stripe).
 */
async function tryAutoResendTvCredentialsForChat(userId, waFrom, sanitizedNumber, userText, client) {
  try {
    if (!client || !userText) return { sent: false };
    const crmKeyCtx = customerDataKeyFromChatKey(sanitizedNumber);
    const crmSnap = await db.ref(`customerData/${userId}/${crmKeyCtx}`).once('value');
    const crmCtx = crmSnap.val() || {};
    const mobileCtx = crmCtx.mobilePhone ? String(crmCtx.mobilePhone).replace(/\D/g, '') : '';
    const tvSnap = await db.ref(`users/data/${userId}/tv_logins`).once('value');
    const soldRows = findSoldTvLoginsForChat(tvSnap, crmKeyCtx, mobileCtx, waFrom);
    const asstCtx = await getRecentAssistantContextForTv(userId, sanitizedNumber);
    const credIntent =
      detectTvCredentialRecoveryIntent(userText) ||
      isAffirmativeTvCredentialFollowup(userText, asstCtx);
    if (!credIntent || soldRows.length === 0) {
      return { sent: false };
    }
    const { tvAppDownloadUrl } = await getAssistantPaymentExtras(userId);
    let msg = `✅ *Seguem seus dados de acesso* (registrados na sua compra):\n\n`;
    soldRows.forEach((row) => {
      msg +=
        `📺 *${row.planName || row.planKey || 'Acesso Wplay'}*\n` +
        `Login: ${row.login}\n` +
        `Senha: ${row.password}\n\n`;
    });
    msg += `_São sempre os mesmos dados enquanto a sua assinatura estiver ativa. Guarde com segurança._`;
    msg = appendTvAppDownloadFooter(msg, tvAppDownloadUrl);
    await client.sendText(waFrom, msg);
    await saveTvMessageToConversation(userId, waFrom, msg);
    for (const row of soldRows) {
      await appendTvLoginHistory(userId, row.id, {
        event: 'auto_resend_chat',
        at: new Date().toISOString()
      });
    }
    await incrementMessageUsage(userId);
    console.log('📺 [TV] Reenvio automático de credenciais (pedido no chat)');
    return { sent: true };
  } catch (e) {
    console.error('❌ [TV] tryAutoResendTvCredentialsForChat:', e.message);
    return { sent: false };
  }
}

const CRM_CHECKOUT_FIELD_LABELS_PT = {
  name: 'nome completo',
  phone: 'telefone',
  product: 'produto ou serviço de interesse',
  email: 'e-mail',
  cpfCnpj: 'CPF ou CNPJ'
};

async function getCollectDataCrmFieldsForCheckout(userId) {
  const assistantSettingsSnapshot = await db.ref(`users/data/${userId}/assistant_settings`).once('value');
  const flowSteps = assistantSettingsSnapshot.val()?.flowSteps || [];
  for (const step of flowSteps) {
    if (
      step?.type === 'collect_data' &&
      step.crmAutoSave &&
      Array.isArray(step.crmFields) &&
      step.crmFields.length > 0
    ) {
      return { crmFields: step.crmFields };
    }
  }
  return null;
}

async function hasCheckoutProductHintInMeta(userId, sanitizedNumber) {
  try {
    const hintSnap = await conversationAssistantMetaRef(userId, sanitizedNumber)
      .child('last_offered_checkout_product')
      .once('value');
    const v = hintSnap.val();
    return !!(v && (v.name || v.catalogItemId));
  } catch {
    return false;
  }
}

function isNonEmptyTrimmedString(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

/**
 * Exige campos do passo collect_data (CRM auto-save) antes de criar sessão Stripe no WhatsApp.
 * Telefone não é validado (vem do próprio chat). Produto pode ser satisfeito por productOrService no CRM ou último card oferecido.
 */
/**
 * Junta `customerData` de todas as chaves possíveis (LID, @c.us, espelho por mobile)
 * para o gate do Stripe não falhar quando nome/email ficaram noutro nó Firebase.
 */
async function fetchMergedCustomerDataForStripeGate(userId, phone, sanitizedNumber, pricingRef) {
  const keys = new Set();
  const addKeyFrom = (raw) => {
    const k = customerDataKeyFromChatKey(String(raw || '').trim());
    if (k && k !== 'unknown' && /^[0-9]{8,20}$/.test(String(k))) keys.add(k);
  };
  addKeyFrom(sanitizedNumber);
  addKeyFrom(phone);
  addKeyFrom(pricingRef);

  const rows = [];
  for (const k of keys) {
    try {
      const snap = await db.ref(`customerData/${userId}/${k}`).once('value');
      if (snap.exists()) rows.push({ key: k, val: snap.val() || {} });
    } catch (e) {
      console.warn('⚠️ fetchMergedCustomerDataForStripeGate:', k, e.message);
    }
  }
  rows.sort((a, b) => {
    const aw = a.val.mirroredFromChatKey ? 1 : 0;
    const bw = b.val.mirroredFromChatKey ? 1 : 0;
    return aw - bw;
  });
  const merged = {};
  for (const { val } of rows) {
    if (!val || typeof val !== 'object') continue;
    for (const [field, v] of Object.entries(val)) {
      if (v == null || v === '') continue;
      if (merged[field] == null || merged[field] === '') merged[field] = v;
    }
  }
  if (rows.length > 1) {
    console.log('📇 [Stripe] CRM merge para gate:', rows.map((r) => r.key).join(' + '));
  }
  return merged;
}

async function assertCrmDataReadyForStripeCheckout(userId, phone, sanitizedNumber, customerData) {
  const cfg = await getCollectDataCrmFieldsForCheckout(userId);
  if (!cfg) {
    return { ok: true, missing: [], reason: 'no_collect_step' };
  }
  const missing = [];
  const fields = [...new Set(cfg.crmFields)];
  for (const field of fields) {
    if (field === 'phone') continue;
    let satisfied = false;
    switch (field) {
      case 'name':
        satisfied = isNonEmptyTrimmedString(customerData?.name);
        break;
      case 'email': {
        const em = customerData?.email;
        satisfied =
          isNonEmptyTrimmedString(em) && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(em).trim());
        break;
      }
      case 'product':
        satisfied =
          isNonEmptyTrimmedString(customerData?.productOrService) ||
          (await hasCheckoutProductHintInMeta(userId, sanitizedNumber));
        break;
      case 'cpfCnpj':
        satisfied = isNonEmptyTrimmedString(customerData?.cpfCnpj);
        break;
      default:
        satisfied = isNonEmptyTrimmedString(customerData?.customData?.[field]);
        break;
    }
    if (!satisfied) missing.push(field);
  }
  if (!missing.length) {
    return { ok: true, missing: [], reason: 'ok' };
  }
  const labels = missing.map((f) => CRM_CHECKOUT_FIELD_LABELS_PT[f] || f);
  const userMessage = `Para enviar o link de pagamento com segurança, preciso primeiro de: ${labels.join(', ')}. Pode enviar aqui no chat?`;
  return { ok: false, missing, userMessage, reason: 'crm_incomplete' };
}

// 🎯 Função para tentar gerar link automático do Stripe quando houver intenção de compra
async function tryAutoGenerateStripeLink(userId, phone, sanitizedNumber, pricingRef = null) {
  try {
    const client = activeClients.get(userId);
    if (!client) return;

    if (await hasRecentStripePaymentLink(userId, sanitizedNumber, 120000)) {
      console.log(
        '⏭️ [Stripe] Link de pagamento já enviado há menos de 2 min nesta conversa — ignorando chamada duplicada.'
      );
      return;
    }

    const customerRowForGate = await fetchMergedCustomerDataForStripeGate(
      userId,
      phone,
      sanitizedNumber,
      pricingRef
    );
    const crmGate = await assertCrmDataReadyForStripeCheckout(
      userId,
      phone,
      sanitizedNumber,
      customerRowForGate
    );
    if (!crmGate.ok) {
      console.log('⏸️ [Stripe] Checkout adiado — dados do CRM incompletos:', crmGate.missing.join(', '));
      await client.sendText(phone, crmGate.userMessage);
      return;
    }

    const integrations = await getIntegrationsConfig(userId);
    const stripeApiKey = integrations?.stripeApiKey || null;
    if (!stripeApiKey) {
      await client.sendText(phone, 'Integração Stripe não configurada. Aguarde contato para envio do link.');
      return;
    }

    const successUrl = process.env.STRIPE_SUCCESS_URL;
    const cancelUrl = process.env.STRIPE_CANCEL_URL;
    if (!successUrl || !cancelUrl) {
      await client.sendText(phone, 'Configuração do Stripe incompleta. Aguarde contato para envio do link.');
      return;
    }

    const messagesSnapshot = await conversationMessagesRef(userId, sanitizedNumber)
      .orderByChild('timestamp')
      .limitToLast(40)
      .once('value');

    if (!messagesSnapshot.exists()) return;

    const products = await resolveProductsForStripeMatching(userId);
    if (!products.length) {
      console.warn('⚠️ [Stripe] Nenhum item em products/ nem catalog_items para userId:', userId);
      await client.sendText(phone, 'Para finalizar a compra, preciso de um item com preço definido.');
      return;
    }

    let lastMentionedProduct = null;
    try {
      const hintSnap = await conversationAssistantMetaRef(userId, sanitizedNumber)
        .child('last_offered_checkout_product')
        .once('value');
      const hint = hintSnap.val();
      if (hint?.catalogItemId) {
        lastMentionedProduct = products.find((p) => p.id === hint.catalogItemId) || null;
      }
      if (!lastMentionedProduct && hint?.name) {
        lastMentionedProduct =
          products.find((p) => p.name === hint.name) ||
          products.find((p) => messageMentionsProduct(hint.name, p.name)) ||
          null;
      }
      if (lastMentionedProduct) {
        console.log('✅ [Stripe] Produto do checkout a partir do último card oferecido:', lastMentionedProduct.name);
      }
    } catch (e) {
      console.warn('⚠️ [Stripe] last_offered_checkout_product:', e.message);
    }

    // Uma única linha no checkout: última menção ao produto nas mensagens recentes vence (se ainda não houver hint).
    if (!lastMentionedProduct) {
      messagesSnapshot.forEach((messageSnap) => {
        const msg = messageSnap.val();
        const raw = msg.body ? String(msg.body) : '';
        if (!raw.trim()) return;
        for (const product of products) {
          if (messageMentionsProduct(raw, product.name)) {
            lastMentionedProduct = product;
          }
        }
      });
    }

    if (!lastMentionedProduct) {
      const combined = [];
      messagesSnapshot.forEach((messageSnap) => {
        const b = messageSnap.val()?.body;
        if (b) combined.push(String(b));
      });
      const blob = combined.join('\n');
      for (const product of products) {
        if (messageMentionsProduct(blob, product.name)) {
          lastMentionedProduct = product;
          break;
        }
      }
    }

    if (!lastMentionedProduct) {
      console.warn('⚠️ [Stripe] Nenhum produto do catálogo citado nas últimas mensagens. Produtos:', products.map((p) => p.name));
      await client.sendText(phone, 'Para finalizar a compra, preciso de um item com preço definido.');
      return;
    }

    lastMentionedProduct = await mergeProductPriceFromCatalog(userId, lastMentionedProduct);

    const selectedCustomerPrice = selectCatalogPriceForCustomer(lastMentionedProduct, pricingRef || phone);
    if (!selectedCustomerPrice || !hasValidCatalogPrice(selectedCustomerPrice.price)) {
      console.warn('⚠️ [Stripe] Produto sem preço em products/ e catalog_items:', lastMentionedProduct?.name);
      await client.sendText(phone, 'Para finalizar a compra, preciso de um item com preço definido.');
      return;
    }

    const orderItems = [{
      name: lastMentionedProduct.name,
      price: selectedCustomerPrice.price,
      currency: selectedCustomerPrice.currency || lastMentionedProduct.currency || 'BRL',
      quantity: 1,
      description: lastMentionedProduct.description,
      catalogItemId: lastMentionedProduct.id,
      pricesByCurrency: normalizeCatalogPricesByCurrency(lastMentionedProduct.pricesByCurrency),
      lockedPrice: true,
      tvLoginProduct: !!lastMentionedProduct.tvLoginProduct,
      tvPlanKey: normalizePlanKey(lastMentionedProduct.tvPlanKey || lastMentionedProduct.planName || ''),
      paymentMode: resolveCatalogPaymentMode(lastMentionedProduct),
      billingCycle: lastMentionedProduct.billingCycle || 'monthly'
    }];

    const enrichedOrderItems = await enrichOrderItemsWithCatalog(userId, orderItems);

    if (checkoutItemsHaveMixedPaymentModes(enrichedOrderItems)) {
      await client.sendText(
        phone,
        'Não consigo gerar um único link com itens de pagamento único e recorrente juntos. Separe o pedido ou ajuste o modo de cobrança no catálogo.'
      );
      return;
    }

    const stockCheck = await assertCheckoutAvailability(userId, enrichedOrderItems);
    if (!stockCheck.ok) {
      await client.sendText(phone, stockCheck.userMessage);
      return;
    }

    const savedCustomerData = customerRowForGate;

    const customerData = {
      name: savedCustomerData?.name || 'Cliente WhatsApp',
      email: savedCustomerData?.email || undefined,
      originalPhone: phone
    };

    const orderMobileDigits =
      savedCustomerData?.mobilePhone &&
      String(savedCustomerData.mobilePhone).replace(/\D/g, '').length >= 8
        ? String(savedCustomerData.mobilePhone).replace(/\D/g, '')
        : undefined;

    const customerToSave = {
      name: customerData.name || 'Cliente',
      phone: phone,
      whatsappJid: phone,
      ...(orderMobileDigits && { mobilePhone: orderMobileDigits }),
      ...(customerData.email && { email: customerData.email })
    };

    const useRecurringCheckout = checkoutItemsAreAllRecurring(enrichedOrderItems);
    let result;
    let payLinkForWhatsApp;
    let checkoutRefKey;

    if (useRecurringCheckout) {
      const catalogLine = enrichedOrderItems[0];
      const subscriptionRef = db.ref(`subscriptions/${userId}`).push();
      checkoutRefKey = subscriptionRef.key;
      console.log('🔄 [Stripe] Checkout assinatura (recorrente) para:', catalogLine.name);
      result = await createStripeCatalogTvSubscriptionCheckoutSession(
        stripeApiKey,
        customerData,
        catalogLine,
        userId,
        successUrl,
        cancelUrl,
        { subscriptionKey: checkoutRefKey, checkoutSource: 'whatsapp_catalog' }
      );
      if (result.success) {
        await subscriptionRef.set({
          subscriptionId: checkoutRefKey,
          catalogItemId: catalogLine.catalogItemId || null,
          catalogItemName: catalogLine.name || null,
          sellerUserId: userId,
          planName: catalogLine.name || 'Assinatura',
          tvPlanKey: normalizePlanKey(catalogLine.tvPlanKey || ''),
          tvLoginProduct: !!catalogLine.tvLoginProduct,
          paymentMode: 'recurring',
          checkoutSource: 'whatsapp_catalog',
          customer: customerToSave,
          items: enrichedOrderItems,
          value: result.value,
          cycle: result.cycle,
          billingCycle: result.billingCycle || catalogLine.billingCycle || 'monthly',
          status: 'pending_payment',
          createdAt: new Date().toISOString(),
          paymentUrl: result.checkoutUrl,
          stripeSessionId: result.stripeSessionId,
          paymentProvider: 'stripe'
        });
        payLinkForWhatsApp = await createShortPaymentUrl(result.checkoutUrl, {
          userId,
          orderId: checkoutRefKey
        });
        if (payLinkForWhatsApp !== result.checkoutUrl) {
          await subscriptionRef.update({ paymentUrlShort: payLinkForWhatsApp });
        }
        try {
          await reserveTvLoginsForCheckoutOrder(userId, checkoutRefKey, enrichedOrderItems);
        } catch (e) {
          console.error('❌ [TV] Reserva pós-checkout (assinatura):', e.message);
        }
      } else {
        console.error('❌ [Stripe] Falha ao criar assinatura:', result.error);
      }
    } else {
      const orderRef = db.ref(`orders/${userId}`).push();
      checkoutRefKey = orderRef.key;
      result = await createStripeCheckoutSession(
        stripeApiKey,
        customerData,
        enrichedOrderItems,
        userId,
        successUrl,
        cancelUrl,
        { orderId: checkoutRefKey }
      );
      if (result.success) {
        await orderRef.set({
          orderId: checkoutRefKey,
          stripeSessionId: result.sessionId,
          customer: customerToSave,
          items: enrichedOrderItems,
          totalValue: result.value,
          status: 'pending',
          createdAt: new Date().toISOString(),
          paymentUrl: result.checkoutUrl,
          paymentProvider: 'stripe'
        });
        payLinkForWhatsApp = await createShortPaymentUrl(result.checkoutUrl, {
          userId,
          orderId: checkoutRefKey
        });
        if (payLinkForWhatsApp !== result.checkoutUrl) {
          await orderRef.update({ paymentUrlShort: payLinkForWhatsApp });
        }
        try {
          await reserveTvLoginsForCheckoutOrder(userId, checkoutRefKey, enrichedOrderItems);
        } catch (e) {
          console.error('❌ [TV] Reserva pós-checkout:', e.message);
        }
      }
    }

    if (!result.success) {
      console.error('❌ Stripe checkout (auto):', result.error || 'erro desconhecido');
      await client.sendText(
        phone,
        'Não foi possível gerar o link de pagamento agora. Confirme se o Stripe está configurado no painel e se o servidor tem STRIPE_SUCCESS_URL e STRIPE_CANCEL_URL. Tente novamente em instantes.'
      );
      return;
    }

    const { messageBeforePaymentLink } = await getAssistantPaymentExtras(userId);
    if (messageBeforePaymentLink) {
      await client.sendText(phone, messageBeforePaymentLink);
      const preRef = conversationMessagesRef(userId, sanitizedNumber).push();
      await preRef.set({
        from: '',
        to: phone,
        body: messageBeforePaymentLink,
        timestamp: new Date().toISOString(),
        type: 'payment_preface',
        isFromMe: true
      });
    }

    const totalCur = enrichedOrderItems[0]?.currency || 'EUR';
    const totalFmt = formatCatalogPriceForMessage(result.value, totalCur) || String(result.value);
    const cycleLbl = useRecurringCheckout
      ? subscriptionCycleLabelPt(result.billingCycle || enrichedOrderItems[0]?.billingCycle)
      : null;
    const paymentMessage = useRecurringCheckout
      ? `✅ *Assinatura criada!*\n\n` +
        `📦 *${enrichedOrderItems[0].name}*\n` +
        `💰 *${totalFmt}/${cycleLbl}* (cobrança recorrente no cartão)\n\n` +
        (enrichedOrderItems[0]?.tvLoginProduct
          ? `_Após o pagamento você recebe login e senha por aqui. As renovações são automáticas._\n\n`
          : `_A cobrança renova automaticamente no cartão até cancelar._\n\n`) +
        `🔗 *Pagamento:*\n${payLinkForWhatsApp}`
      : `✅ *Pedido Criado!*\n\n` +
        `📦 Itens:\n` +
        enrichedOrderItems
          .map((item) => {
            const line = formatCatalogPriceForMessage(item.price, item.currency);
            return `• ${item.quantity}x ${item.name} - ${line || parseFloat(item.price).toFixed(2)}`;
          })
          .join('\n') +
        `\n\n💰 *Total: ${totalFmt}*\n\n` +
        `🔗 *Pagamento:*\n${payLinkForWhatsApp}`;

    await client.sendText(phone, paymentMessage);

    const paymentMsgRef = conversationMessagesRef(userId, sanitizedNumber).push();
    await paymentMsgRef.set({
      from: '',
      to: phone,
      body: paymentMessage,
      timestamp: new Date().toISOString(),
      type: 'payment_link',
      isFromMe: true,
      stripeSessionId: result.stripeSessionId || result.sessionId || null,
      orderId: checkoutRefKey,
      subscriptionKey: useRecurringCheckout ? checkoutRefKey : null
    });
  } catch (error) {
    console.error('❌ Erro ao gerar link Stripe:', error);
  }
}

// Função para verificar se usuário tem plano ativo
async function getUserActivePlan(userId) {
  try {
    const activePlanSnapshot = await db.ref(`users/data/${userId}/activePlan`).once('value');
    const activePlan = activePlanSnapshot.val();
    
    if (!activePlan) {
      return null;
    }
    
    // Verificar se o plano ainda está ativo (não expirou)
    const now = new Date();
    const nextDueDate = new Date(activePlan.nextDueDate);
    
    if (nextDueDate < now) {
      console.log('⚠️ [PLANO] Plano expirado para usuário:', userId);
      // Marcar plano como expirado
      await db.ref(`users/data/${userId}/activePlan`).update({ status: 'expired' });
      return null;
    }
    
    return activePlan;
  } catch (error) {
    console.error('❌ Erro ao verificar plano do usuário:', error);
    return null;
  }
}

// Função para verificar limites do plano antes de enviar mensagem
async function checkPlanLimits(userId, limitType = 'messagesPerMonth') {
  try {
    const activePlan = await getUserActivePlan(userId);
    
    // Se não tiver plano ativo, verificar se é master
    if (!activePlan) {
      const userSnapshot = await db.ref(`users/registered`).once('value');
      const users = userSnapshot.val() || {};
      const userEntry = Object.values(users).find(u => u.uid === userId);
      
      // Master não tem limites
      if (userEntry && userEntry.isMaster) {
        return { allowed: true, message: null };
      }
      
      // Usuário sem plano - bloquear tudo
      return {
        allowed: false,
        message: 'Você precisa de um plano ativo para usar esta funcionalidade. Acesse o dashboard para contratar um plano.'
      };
    }
    
    // Verificar limites do plano
    const limits = activePlan.limits || {};
    const limit = limits[limitType];
    
    // Se limit for null ou -1, é ilimitado
    if (limit === null || limit === -1) {
      return { allowed: true, message: null, planInfo: activePlan };
    }
    
    // Verificar uso atual (ajustar conforme necessário)
    const usageKey = `${limitType}Usage`;
    const currentUsageSnapshot = await db.ref(`users/data/${userId}/${usageKey}`).once('value');
    const currentUsage = currentUsageSnapshot.val() || 0;
    
    if (currentUsage >= limit) {
      return {
        allowed: false,
        message: `Limite de ${limitType === 'messagesPerMonth' ? 'mensagens mensais' : 'conversas'} atingido. Contrate um plano superior ou aguarde a renovação.`,
        planInfo: activePlan,
        usage: currentUsage,
        limit: limit
      };
    }
    
    return {
      allowed: true,
      message: null,
      planInfo: activePlan,
      usage: currentUsage,
      limit: limit
    };
    
  } catch (error) {
    console.error('❌ Erro ao verificar limites:', error);
    return { allowed: true, message: null }; // Em caso de erro, permitir
  }
}

// Função para incrementar uso de mensagens
async function incrementMessageUsage(userId) {
  try {
    const activePlan = await getUserActivePlan(userId);
    
    if (!activePlan) {
      return; // Usuário sem plano
    }
    
    const now = new Date();
    const monthKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    const usageRef = db.ref(`users/data/${userId}/messagesUsage/${monthKey}`);
    
    const usageSnapshot = await usageRef.once('value');
    const currentCount = usageSnapshot.val() || 0;
    
    await usageRef.set(currentCount + 1);
    
    console.log(`📊 [USAGE] Mensagem incrementada. Total do mês: ${currentCount + 1}`);
  } catch (error) {
    console.error('❌ Erro ao incrementar uso:', error);
  }
}

// ============================================
// FUNÇÕES DE NOTA FISCAL
// ============================================

// Função para emitir Nota Fiscal no Asaas
// Função para atualizar cadastro do cliente no Asaas com endereço
async function updateAsaasCustomerAddress(asaasApiKey, customerId, customerData) {
  try {
    if (!ENABLE_ASAAS_LEGACY) {
      return { success: false, error: 'Asaas legado desabilitado' };
    }
    console.log('📝 [ASAAS] Atualizando cadastro do cliente no Asaas...');
    console.log('   Customer ID:', customerId);
    
    if (!customerData.address) {
      console.log('⚠️ [ASAAS] Cliente não tem endereço para atualizar');
      return { success: false, error: 'Sem endereço' };
    }
    
    // Detectar ambiente
    const isProductionKey = asaasApiKey.includes('_prod_');
    const asaasEnv = isProductionKey ? 'production' : 'sandbox';
    const asaasUrl = asaasEnv === 'production' 
      ? `https://api.asaas.com/v3/customers/${customerId}`
      : `https://sandbox.asaas.com/api/v3/customers/${customerId}`;
    
    // Limpar telefone e remover "55" inicial se presente
    let cleanPhone = customerData.phone?.replace(/[@c.us]/g, '').replace(/\D/g, '') || '';
    
    // REGRA: Se começa com 55, remover esses 2 dígitos
    if (cleanPhone.startsWith('55') && cleanPhone.length > 10) {
      console.log('📞 [ASAAS] Telefone original:', cleanPhone);
      cleanPhone = cleanPhone.substring(2); // Remove "55"
      console.log('📞 [ASAAS] Telefone sem 55:', cleanPhone);
    }
    
    const updateData = {
      name: customerData.name,
      cpfCnpj: customerData.cpfCnpj,
      email: customerData.email,
      phone: cleanPhone,
      mobilePhone: cleanPhone,
      postalCode: customerData.address.zipCode?.replace(/\D/g, ''),
      address: customerData.address.street,
      addressNumber: customerData.address.number,
      complement: customerData.address.complement || '',
      province: customerData.address.neighborhood,
      // O Asaas não aceita cityName, precisa do ID da cidade
      // Por ora vamos enviar os dados principais
    };
    
    console.log('📍 [ASAAS] Dados do endereço que será enviado:');
    console.log('   - CEP:', updateData.postalCode);
    console.log('   - Rua:', updateData.address);
    console.log('   - Número:', updateData.addressNumber);
    console.log('   - Complemento:', updateData.complement);
    console.log('   - Bairro:', updateData.province);
    
    const response = await axios.put(asaasUrl, updateData, {
      headers: {
        'access_token': asaasApiKey,
        'Content-Type': 'application/json'
      }
    });
    
    console.log('✅ [ASAAS] Cliente atualizado com sucesso no Asaas!');
    console.log('   ID:', response.data.id);
    console.log('   Nome:', response.data.name);
    console.log('   CEP:', response.data.postalCode);
    
    return { success: true, data: response.data };
    
  } catch (error) {
    console.error('❌ [ASAAS] Erro ao atualizar cliente:', error.response?.data || error.message);
    return { success: false, error: error.response?.data || error.message };
  }
}

async function emitirNotaFiscal(userId, orderId, orderData, payment) {
  try {
    if (!ENABLE_ASAAS_LEGACY) {
      return { success: false, error: 'Emissão via Asaas desabilitada' };
    }
    console.log('📄 [NF] Iniciando emissão de nota fiscal...');
    console.log('   Pedido:', orderId);
    console.log('   Valor:', payment.value);
    
    // 1. Buscar API Key do Asaas
    const integrations = await getIntegrationsConfig(userId);
    let asaasApiKey = null;

    if (integrations) {
      if (integrations.asaasConfig && integrations.asaasConfig.asaasApiKey) {
        asaasApiKey = integrations.asaasConfig.asaasApiKey;
      } else if (integrations.asaasApiKey) {
        asaasApiKey = integrations.asaasApiKey;
      }
    }

    if (!asaasApiKey) {
      console.log('❌ [NF] API Key do Asaas não encontrada');
      return { success: false, error: 'API Key não encontrada' };
    }
    
    console.log('✅ [NF] API Key encontrada');
    
    // 2. Verificar se emissão de NF está habilitada
    // Verificar primeiro em integrations (fiscalEnabled)
    let nfEnabled = false;
    
    if (integrations && integrations.fiscalEnabled === true) {
      nfEnabled = true;
      console.log('✅ [NF] Emissão habilitada via integrations.fiscalEnabled');
    } else {
      // Se não encontrar em integrations, tentar fiscal_config (formato antigo)
      const fiscalConfigRef = db.ref(`users/data/${userId}/fiscal_config`);
      const fiscalConfigSnapshot = await fiscalConfigRef.once('value');
      const fiscalConfig = fiscalConfigSnapshot.val();
      
      if (fiscalConfig && fiscalConfig.enabled === true) {
        nfEnabled = true;
        console.log('✅ [NF] Emissão habilitada via fiscal_config.enabled');
      }
    }
    
    if (!nfEnabled) {
      console.log('⚠️ [NF] Emissão de nota fiscal não está habilitada');
      console.log('   Dica: Habilite em Integrações > Nota Fiscal > fiscalEnabled: true');
      return { success: false, error: 'Emissão de NF não habilitada' };
    }
    
    console.log('✅ [NF] Emissão de nota fiscal está HABILITADA!');
    
    // 3. Buscar configurações fiscais completas (taxas, etc)
    const fiscalConfigRef = db.ref(`users/data/${userId}/fiscal_config`);
    const fiscalConfigSnapshot = await fiscalConfigRef.once('value');
    const fiscalConfig = fiscalConfigSnapshot.val() || {
      // Valores padrão se não houver configuração
      retainIss: false,
      issRate: 0,
      cofinsRate: 0,
      csllRate: 0,
      inssRate: 0,
      irRate: 0,
      pisRate: 0,
      deductions: 0,
      observations: 'Nota fiscal emitida automaticamente'
    };
    
    console.log('✅ [NF] Configurações fiscais carregadas');
    
    // 4. BUSCAR DADOS ATUALIZADOS DO CLIENTE DO FIREBASE
    console.log('📊 [NF] Buscando dados atualizados do cliente...');
    console.log('   orderData.customer:', JSON.stringify(orderData.customer, null, 2));
    
    const customerPhone = orderData.customer?.phone || orderData.customer?.mobilePhone;
    console.log('   customerPhone original:', customerPhone);
    
    const sanitizedPhone = customerPhone?.replace(/[@c.us]/g, '').replace(/\D/g, '');
    console.log('   sanitizedPhone:', sanitizedPhone);
    
    let customerData = orderData.customer; // Dados padrão do pedido
    
    if (sanitizedPhone) {
      const customerPath = `customerData/${userId}/${sanitizedPhone}`;
      console.log('   Caminho do Firebase:', customerPath);
      
      const customerRef = db.ref(customerPath);
      const customerSnapshot = await customerRef.once('value');
      const freshCustomerData = customerSnapshot.val();
      
      console.log('   Dados encontrados no Firebase?', !!freshCustomerData);
      
      if (freshCustomerData) {
        console.log('✅ [NF] Dados frescos do cliente encontrados no Firebase');
        console.log('   - Nome:', freshCustomerData.name);
        console.log('   - Email:', freshCustomerData.email);
        console.log('   - CPF/CNPJ:', freshCustomerData.cpfCnpj);
        console.log('   - Endereço existe?', !!freshCustomerData.address);
        
        if (freshCustomerData.address) {
          console.log('📍 [NF] Dados do endereço:');
          console.log('   - Rua:', freshCustomerData.address.street);
          console.log('   - Número:', freshCustomerData.address.number);
          console.log('   - Bairro:', freshCustomerData.address.neighborhood);
          console.log('   - Cidade:', freshCustomerData.address.city);
          console.log('   - Estado:', freshCustomerData.address.state);
          console.log('   - CEP:', freshCustomerData.address.zipCode);
        } else {
          console.log('⚠️ [NF] Endereço NÃO encontrado nos dados frescos do cliente!');
        }
        
        // Usar dados frescos ao invés dos dados antigos do pedido
        customerData = freshCustomerData;
      } else {
        console.log('⚠️ [NF] Dados frescos não encontrados no caminho padrão');
        console.log('   Tentando caminhos alternativos...');
        
        // Tentar sem sanitização
        const altPhone = customerPhone?.replace(/[@c.us]/g, '');
        if (altPhone && altPhone !== sanitizedPhone) {
          console.log('   Tentando com:', altPhone);
          const altRef = db.ref(`customerData/${userId}/${altPhone}`);
          const altSnapshot = await altRef.once('value');
          const altData = altSnapshot.val();
          
          if (altData) {
            console.log('✅ [NF] Dados encontrados no caminho alternativo!');
            customerData = altData;
          }
        }
        
        if (!customerData.address) {
          console.log('⚠️ [NF] NENHUM endereço encontrado - usando dados do pedido sem endereço');
        }
      }
    } else {
      console.log('⚠️ [NF] Telefone não disponível para buscar dados');
    }
    
    console.log('📊 [NF] customerData final (que será usado):');
    console.log('   - Nome:', customerData?.name);
    console.log('   - Email:', customerData?.email);
    console.log('   - CPF:', customerData?.cpfCnpj);
    console.log('   - Telefone:', customerData?.phone);
    console.log('   - Tem endereço?', !!customerData?.address);
    console.log('   - Tipo do endereço:', typeof customerData?.address);
    
    if (customerData?.address) {
      console.log('   - Endereço completo:', JSON.stringify(customerData.address, null, 2));
      
      // VERIFICAR SE ENDEREÇO É STRING (ERRO!)
      if (typeof customerData.address === 'string') {
        console.log('⚠️ [NF] ALERTA CRÍTICO: Endereço é STRING ao invés de OBJETO!');
        console.log('   String atual:', customerData.address);
        console.log('   Isso vai causar falha na verificação de endereço completo!');
        console.log('   ⛔ ENDEREÇO PRECISA SER OBJETO: { street, number, zipCode, ... }');
      }
    }
    
    // 4.5. ATUALIZAR CADASTRO DO CLIENTE NO ASAAS COM ENDEREÇO
    if (customerData?.address && 
        customerData.address.zipCode && 
        customerData.address.street && 
        customerData.address.number) {
      
      console.log('📝 [NF] Cliente tem endereço COMPLETO - atualizando cadastro no Asaas...');
      const updateResult = await updateAsaasCustomerAddress(asaasApiKey, payment.customer, customerData);
      
      if (updateResult.success) {
        console.log('✅ [NF] Cadastro do cliente atualizado no Asaas com sucesso!');
      } else {
        console.log('⚠️ [NF] Não foi possível atualizar cadastro do cliente no Asaas');
        console.log('   Erro:', updateResult.error);
        console.log('   Tentando emitir NF mesmo assim...');
      }
    } else {
      console.log('⚠️ [NF] Cliente NÃO tem endereço completo - pulando atualização no Asaas');
      console.log('   ⛔ A EMISSÃO DA NF VAI FALHAR SEM ENDEREÇO!');
      console.log('   ⛔ Endereço atual:', JSON.stringify(customerData?.address || 'NENHUM', null, 2));
    }
    
    // 5. Preparar dados da nota fiscal
    const serviceDescription = orderData.items.map(item => 
      `${item.quantity}x ${item.name}${item.description ? ` - ${item.description}` : ''}`
    ).join(', ');
    
    const invoiceData = {
      customer: payment.customer, // ID do cliente no Asaas
      
      // ✅ CAMPO OBRIGATÓRIO: Nome do tomador (cliente)
      name: customerData?.name || customerData?.nomeCompleto || payment.customerName || 'Nome não informado',
      
      // ✅ CAMPO OBRIGATÓRIO: Código e descrição do serviço municipal
      municipalServiceCode: '101',
      municipalServiceDescription: 'Analise e desenvolvimento de sistemas',
      
      // Descrição do serviço
      serviceDescription: serviceDescription,
      
      // Valor da nota
      value: payment.value,
      
      // Dados do tomador (cliente) - CPF/CNPJ se houver
      cpfCnpj: customerData?.cpfCnpj || customerData?.cpf || null,
      email: customerData?.email || null,
      phone: customerData?.phone || null,
      
      // 📍 ENDEREÇO DO CLIENTE (obrigatório para emissão de NF)
      ...(customerData?.address && {
        postalCode: customerData.address.zipCode?.replace(/\D/g, ''),
        address: customerData.address.street,
        addressNumber: customerData.address.number,
        complement: customerData.address.complement || null,
        province: customerData.address.neighborhood,
        cityName: customerData.address.city
      }),
      
      // Deduções
      deductions: fiscalConfig.deductions || 0,
      
      // Data de competência (data de hoje)
      effectiveDate: new Date().toISOString().split('T')[0], // Data de hoje YYYY-MM-DD
      
      // Configurações de impostos
      taxes: {
        retainIss: fiscalConfig.retainIss || false,
        iss: fiscalConfig.issRate || 0, // Alíquota ISS em %
        cofins: fiscalConfig.cofinsRate || 0,
        csll: fiscalConfig.csllRate || 0,
        inss: fiscalConfig.inssRate || 0,
        ir: fiscalConfig.irRate || 0,
        pis: fiscalConfig.pisRate || 0
      },
      
      // Observações
      observations: fiscalConfig.observations || 'Nota fiscal emitida automaticamente via WhatsApp'
    };
    
    console.log('📝 [NF] Dados da nota fiscal preparados:');
    console.log('   - Nome cliente:', invoiceData.name);
    console.log('   - CPF/CNPJ:', invoiceData.cpfCnpj);
    console.log('   - Email:', invoiceData.email);
    console.log('   - Código serviço:', invoiceData.municipalServiceCode);
    console.log('   - Descrição municipal:', invoiceData.municipalServiceDescription);
    console.log('   - Valor:', invoiceData.value);
    
    // Log detalhado do endereço que será enviado
    if (invoiceData.postalCode) {
      console.log('📍 [NF] ENDEREÇO que será enviado para Asaas:');
      console.log('   - CEP (postalCode):', invoiceData.postalCode);
      console.log('   - Rua (address):', invoiceData.address);
      console.log('   - Número (addressNumber):', invoiceData.addressNumber);
      console.log('   - Complemento (complement):', invoiceData.complement);
      console.log('   - Bairro (province):', invoiceData.province);
      console.log('   - Cidade (cityName):', invoiceData.cityName);
    } else {
      console.log('⚠️ [NF] ATENÇÃO: Nenhum endereço será enviado para Asaas!');
      console.log('   Isso pode causar erro: "Endereço do cliente incompleto"');
    }
    
    // 6. Detectar ambiente automaticamente pela chave
    // Chaves de produção começam com $aact_prod_
    // Chaves de sandbox começam com $aact_ (sem prod)
    const isProductionKey = asaasApiKey.includes('_prod_');
    const asaasEnv = process.env.ASAAS_ENV || (isProductionKey ? 'production' : 'sandbox');
    
    const asaasUrl = asaasEnv === 'production' 
      ? 'https://api.asaas.com/v3/invoices'
      : 'https://sandbox.asaas.com/api/v3/invoices';
    
    console.log('🌐 [NF] Ambiente detectado:', asaasEnv, '(chave tipo:', isProductionKey ? 'PRODUÇÃO' : 'SANDBOX', ')');
    console.log('🌐 [NF] Enviando para Asaas:', asaasUrl);
    
    const response = await axios.post(asaasUrl, invoiceData, {
      headers: {
        'access_token': asaasApiKey,
        'Content-Type': 'application/json'
      }
    });
    
    console.log('✅ [NF] Nota fiscal criada no Asaas');
    console.log('   ID:', response.data.id);
    console.log('   Número:', response.data.number);
    
    if (!response.data.number) {
      console.log('⚠️ [NF] ATENÇÃO: Número da NF é NULL!');
      console.log('   Isso geralmente indica que a NF não foi emitida completamente.');
      console.log('   Possíveis causas: endereço incompleto, CEP inválido, etc.');
    }
    
    // 7. Salvar dados da nota fiscal no Firebase
    const invoiceRef = db.ref(`invoices/${userId}/${orderId}`);
    await invoiceRef.set({
      invoiceId: response.data.id,
      invoiceNumber: response.data.number,
      orderId: orderId,
      chargeId: payment.id,
      customer: customerData, // Usar customerData com endereço atualizado
      value: payment.value,
      items: orderData.items,
      status: response.data.status,
      effectiveDate: response.data.effectiveDate,
      taxes: invoiceData.taxes,
      pdfUrl: response.data.pdfUrl || null,
      xmlUrl: response.data.xmlUrl || null,
      createdAt: new Date().toISOString(),
      asaasData: response.data
    });
    
    console.log('✅ [NF] Nota fiscal salva no Firebase');
    
    // 7. Atualizar pedido com ID da nota fiscal
    await db.ref(`orders/${userId}/${orderId}`).update({
      invoiceId: response.data.id,
      invoiceNumber: response.data.number,
      invoiceStatus: response.data.status,
      invoiceEmittedAt: new Date().toISOString()
    });
    
    console.log('✅ [NF] Pedido atualizado com dados da NF');
    
    return {
      success: true,
      invoiceId: response.data.id,
      invoiceNumber: response.data.number,
      invoiceUrl: response.data.pdfUrl || response.data.xmlUrl,
      status: response.data.status
    };
    
  } catch (error) {
    console.error('❌ [NF] Erro ao emitir nota fiscal:', error.response?.data || error.message);
    
    // Salvar erro no Firebase para análise
    try {
      await db.ref(`invoices/${userId}/${orderId}_error`).set({
        orderId: orderId,
        error: error.response?.data || error.message,
        attemptedAt: new Date().toISOString()
      });
    } catch (saveError) {
      console.error('❌ [NF] Erro ao salvar log de erro:', saveError);
    }
    
    return {
      success: false,
      error: error.response?.data?.errors?.[0]?.description || error.message
    };
  }
}

// ============================================
// ROTAS DA API
// ============================================

// Rota de teste / healthcheck
app.get('/', (req, res) => {
  console.log('🏥 Healthcheck recebido');
  res.json({
    status: 'online',
    service: 'WhatsApp IA Backend',
    version: '1.0.21-email-send-modal',
    activeSessions: activeClients.size,
    timestamp: new Date().toISOString()
  });
});

// Criar/Conectar sessão WhatsApp.
// O Chrome + QR demoram mais do que o gateway (504 em api.dadosia.com.br).
// A resposta volta já; o QR e o erro chegam pelo Firebase.
app.post('/api/sessions/create', async (req, res) => {
  try {
    const { userId, forceReconnect } = req.body;
    
    if (!userId) {
      return res.status(400).json({ error: 'userId é obrigatório' });
    }

    if (wppSessionCreationInFlight.has(userId)) {
      return res.json({
        status: 'success',
        message: 'O QR Code já está a ser gerado. Aguarde nesta página.'
      });
    }

    const sessionSnap = await db.ref(`whatsapp_sessions/${userId}`).once('value');
    const session = sessionSnap.val() || {};
    const reason = String(session.disconnectReason || '').trim();
    const resetForQr =
      forceReconnect === true ||
      !!session.needsRelink ||
      reason === 'manual' ||
      session.status === 'disconnected' ||
      session.status === 'error' ||
      ['disconnectedMobile', 'UNPAIRED', 'CONFLICT', 'UNLAUNCHED', 'qrReadFail'].includes(reason);

    if (!resetForQr && activeClients.has(userId)) {
      const client = activeClients.get(userId);
      const healthy = client ? await isWppClientHealthy(client) : false;
      if (healthy) {
        return res.json({
          status: 'already_active',
          message: 'Sessão já está ativa'
        });
      }
    }

    await db.ref(`whatsapp_sessions/${userId}`).update({
      status: 'connecting',
      lastActivity: new Date().toISOString(),
      error: null,
      qrCode: null,
      ...(resetForQr
        ? { needsRelink: true, disconnectReason: null, disconnectedAt: null }
        : {})
    });

    createSession(userId).catch((error) => {
      console.error('❌ Erro ao criar sessão (background):', error);
    });

    res.json({
      status: 'success',
      message: 'Sessão a iniciar. O QR Code aparece nesta página em seguida.'
    });
  } catch (error) {
    console.error('❌ Erro ao criar sessão:', error);
    res.status(500).json({ 
      error: error.message,
      status: 'error'
    });
  }
});

// Desconectar sessão WhatsApp
app.post('/api/sessions/disconnect', async (req, res) => {
  try {
    const { userId } = req.body;
    
    if (!userId) {
      return res.status(400).json({ error: 'userId é obrigatório' });
    }
    
    await forceCloseWhatsAppSession(userId);
    await wipeWppSessionData(userId);
    await db.ref(`whatsapp_sessions/${userId}`).update({
      status: 'disconnected',
      lastActivity: new Date().toISOString(),
      disconnectReason: 'manual',
      needsRelink: true,
      qrCode: null,
      connectedWid: null,
      connectedLineKey: null,
      sessionToken: null,
      sessionSaved: false,
      phoneNumber: null
    });
    console.log('✅ Sessão desconectada (tokens limpos):', userId);
    
    await sleepMs(500);
    
    res.json({ 
      status: 'success',
      message: 'Sessão desconectada' 
    });
    
  } catch (error) {
    console.error('❌ Erro ao desconectar:', error);
    res.status(500).json({ error: error.message });
  }
});

// Obter status da sessão
app.get('/api/sessions/status/:userId', async (req, res) => {
  try {
    const { userId } = req.params;
    
    const sessionSnapshot = await db.ref(`whatsapp_sessions/${userId}`).once('value');
    const session = sessionSnapshot.val();
    
    const isActive = activeClients.has(userId);
    
    res.json({
      status: session?.status || 'disconnected',
      qrCode: session?.qrCode || null,
      phoneNumber: session?.phoneNumber || null,
      connectedAt: session?.connectedAt || null,
      isActive: isActive
    });
    
  } catch (error) {
    console.error('❌ Erro ao buscar status:', error);
    res.status(500).json({ error: error.message });
  }
});

/**
 * Saúde real da sessão WA (conn/stream + ack da última msg enviada).
 * Se isOnline=false ou lastOutboundAck<1, o bot “vê” chats mas NÃO entrega — precisa QR novo.
 */
app.get('/api/sessions/debug-conn-health/:userId', async (req, res) => {
  const { userId } = req.params;
  const client = activeClients.get(userId);
  if (!client) {
    return res.status(404).json({ ok: false, error: 'Sessão não ativa' });
  }
  try {
    const page = client.page || client.waPage || client.pupPage;
    if (!page) {
      return res.json({ ok: false, error: 'sem page' });
    }
    const health = await page.evaluate(async () => {
      const out = {
        hasWpp: !!window.WPP,
        conn: {},
        stream: null,
        lastOutbound: null
      };
      try {
        if (window.WPP && WPP.conn) {
          out.conn = {
            state: typeof WPP.conn.getState === 'function' ? WPP.conn.getState() : null,
            isMainReady:
              typeof WPP.conn.isMainReady === 'function' ? WPP.conn.isMainReady() : null,
            isOnline: typeof WPP.conn.isOnline === 'function' ? WPP.conn.isOnline() : null,
            isAuthenticated:
              typeof WPP.conn.isAuthenticated === 'function' ? WPP.conn.isAuthenticated() : null,
            isMainLoaded:
              typeof WPP.conn.isMainLoaded === 'function' ? WPP.conn.isMainLoaded() : null
          };
        }
      } catch (e) {
        out.connError = String(e.message || e);
      }
      try {
        const Stream =
          (window.WPP && WPP.whatsapp && WPP.whatsapp.Stream) ||
          (window.Store && window.Store.Stream) ||
          null;
        if (Stream) {
          out.stream = {
            displayInfo: Stream.displayInfo || null,
            mode: Stream.mode || null,
            state: Stream.state || null
          };
        }
      } catch (_) {
        /* ignore */
      }
      try {
        if (window.WPP && WPP.chat && typeof WPP.chat.list === 'function') {
          const chats = await WPP.chat.list({ count: 3, onlyUsers: true });
          const first = (chats || [])[0];
          const cid = first && first.id && (first.id._serialized || first.id);
          if (cid && typeof WPP.chat.getMessages === 'function') {
            const msgs = await WPP.chat.getMessages(cid, { count: 8 });
            const mine = (msgs || []).filter((m) => m && (m.id?.fromMe || m.fromMe));
            const last = mine[mine.length - 1];
            if (last) {
              out.lastOutbound = {
                chatId: String(cid),
                body: String(last.body || last.caption || '').slice(0, 80),
                ack: typeof last.ack === 'number' ? last.ack : null,
                t: last.t || null,
                id: last.id?._serialized || null
              };
            }
          }
        }
      } catch (e) {
        out.lastOutboundError = String(e.message || e);
      }
      return out;
    });
    const ack = health?.lastOutbound?.ack;
    const online = health?.conn?.isOnline;
    const hint =
      online === false || (typeof ack === 'number' && ack < 1)
        ? 'Sessão fantasma ou envio sem ack — no CRM: Desconectar WhatsApp e escanear QR de novo no telemóvel da linha.'
        : 'Conn parece OK; se o cliente não recebe, ainda assim tente relink QR (comum após updates WA desde ~31/07).';
    return res.json({ ok: true, health, hint });
  } catch (e) {
    return res.status(500).json({ ok: false, error: e.message });
  }
});

/** Diagnóstico: a sessão “vê” chats/mensagens? (onMessage pode estar surdo). */
app.get('/api/sessions/debug-inbox/:userId', async (req, res) => {
  try {
    const { userId } = req.params;
    const client = activeClients.get(userId);
    if (!client) {
      return res.status(404).json({ ok: false, error: 'Sessão não ativa em memória' });
    }
    let waVersion = null;
    try {
      if (typeof client.getWAVersion === 'function') waVersion = await client.getWAVersion();
    } catch (_) {
      /* ignore */
    }
    let state = null;
    try {
      if (typeof client.getConnectionState === 'function') state = await client.getConnectionState();
    } catch (_) {
      /* ignore */
    }
    let chats = [];
    let chatError = null;
    try {
      if (typeof client.listChats === 'function') {
        chats = await client.listChats({ count: 10, onlyUsers: true });
      } else if (typeof client.getAllChats === 'function') {
        chats = await client.getAllChats();
      }
    } catch (e) {
      chatError = e.message;
    }
    const sample = [];
    for (const chat of (chats || []).slice(0, 5)) {
      const chatId =
        (chat.id && chat.id._serialized) ||
        (typeof chat.id === 'string' ? chat.id : null);
      if (!chatId) continue;
      let lastBody = null;
      let lastT = null;
      let lastFromMe = null;
      let via = null;
      // NÃO abrir chats aqui — isso causava vistos azuis sem resposta
      const lm = extractLastMessageFromChat(chat, chatId);
      if (lm && String(lm.body || '').trim()) {
        lastBody = String(lm.body || '').slice(0, 120);
        lastT = lm.t || null;
        lastFromMe = !!lm.fromMe;
        via = 'chat.lastMessage';
      } else {
        try {
          const deep = await fetchChatMessagesViaWppJs(client, chatId, 3, { allowOpen: false });
          const msgs = deep.messages || [];
          const last = Array.isArray(msgs) && msgs.length ? msgs[msgs.length - 1] : null;
          if (last) {
            lastBody = String(last.body || last.content || '').slice(0, 120);
            lastT = last.t || null;
            lastFromMe = !!last.fromMe;
            via = 'wpp-js-no-open';
          } else {
            via = 'empty';
          }
        } catch (e) {
          via = e.message;
        }
      }
      sample.push({
        chatId,
        unreadCount: chat.unreadCount ?? chat.unread ?? null,
        lastBody,
        lastT,
        lastFromMe,
        via
      });
    }
    let unreadCount = null;
    let unreadError = null;
    try {
      if (typeof client.getAllUnreadMessages === 'function') {
        const u = await client.getAllUnreadMessages();
        unreadCount = Array.isArray(u) ? u.length : null;
      }
    } catch (e) {
      unreadError = e.message;
    }
    return res.json({
      ok: true,
      waVersion,
      connectionState: state,
      chatsListed: Array.isArray(chats) ? chats.length : 0,
      chatError,
      unreadCount,
      unreadError,
      sample,
      pollIntervalMs: parseEnvMs('WPP_UNREAD_POLL_MS', 12000),
      hint:
        sample.length === 0
          ? 'listChats vazio ou falhou — o Chrome pode estar “ligado” sem acesso real às conversas'
          : 'Se sample tem lastBody mas o bot não responde, o listener está surdo e o poll deve apanhar'
    });
  } catch (error) {
    console.error('❌ debug-inbox:', error);
    return res.status(500).json({ ok: false, error: error.message });
  }
});

/**
 * TESTE: envia uma mensagem curta fixa para o 1º chat (ou ?chatId=).
 * Isola se o problema é só o envio WhatsApp (sem passar pela IA).
 */
app.post('/api/sessions/debug-send-test/:userId', async (req, res) => {
  const { userId } = req.params;
  const client = activeClients.get(userId);
  if (!client) {
    return res.status(404).json({ ok: false, error: 'Sessão não ativa' });
  }
  try {
    patchClientSafeSendText(client);
    let chatId = String(req.query.chatId || req.body?.chatId || '').trim();
    if (!chatId) {
      const chats = typeof client.listChats === 'function'
        ? await client.listChats({ count: 5, onlyUsers: true })
        : [];
      const first = (chats || [])[0];
      chatId =
        (first && first.id && first.id._serialized) ||
        (first && typeof first.id === 'string' ? first.id : null);
    }
    if (!chatId) {
      return res.json({ ok: false, error: 'Sem chatId' });
    }
    const text =
      String(req.body?.text || '').trim() ||
      `🧪 Teste automático dadosIA ${new Date().toISOString()}`;
    console.log(`🧪 [debug-send-test] → ${chatId}: ${text.slice(0, 80)}`);
    const result = await client.sendText(chatId, text);
    return res.json({
      ok: true,
      chatId,
      textPreview: text.slice(0, 120),
      result,
      hint: 'Se esta mensagem aparecer no WhatsApp do cliente, o envio funciona.'
    });
  } catch (e) {
    console.error('❌ debug-send-test:', e);
    return res.status(500).json({
      ok: false,
      error: e.message,
      attempts: e.attempts || null,
      stack: String(e.stack || '').slice(0, 500)
    });
  }
});

/**
 * TESTE controlado (sem adivinhar): força processar 1 mensagem unread via o mesmo handleIncomingMessage.
 * Se isto responder no WhatsApp, a leitura+IA+Firebase OK e o buraco é só o listener/poll automático.
 */
app.post('/api/sessions/debug-process-unread/:userId', async (req, res) => {
  const { userId } = req.params;
  const force = String(req.query.force || '') === '1';
  const client = activeClients.get(userId);
  if (!client) {
    return res.status(404).json({ ok: false, error: 'Sessão não ativa em memória' });
  }
  try {
    let results = await drainUnreadChats(userId, client, {
      source: 'debug-process-unread',
      maxChats: 5,
      allowOpen: true
    });
    if (!results.length && force) {
      // force: processar 1º chat mesmo sem unread
      let chats = [];
      if (typeof client.listChats === 'function') {
        chats = await client.listChats({ count: 5, onlyUsers: true });
      }
      const target = (chats || [])[0];
      if (target) {
        const prevUnread = target.unreadCount;
        target.unreadCount = 1;
        results = await drainUnreadChats(userId, client, {
          source: 'debug-process-force',
          maxChats: 1,
          allowOpen: true
        });
        // drain filtra unreadCount>0 — se o 1º já tem 0, sintetizar
        if (!results.length) {
          const chatId =
            (target.id && target.id._serialized) ||
            (typeof target.id === 'string' ? target.id : null);
          if (chatId) {
            let msgs = [];
            const deep = await fetchChatMessagesViaWppJs(client, chatId, 8, { allowOpen: true });
            msgs = (deep.messages || []).filter((m) => !m.fromMe && String(m.body || '').trim());
            if (msgs.length) {
              const raw = msgs[msgs.length - 1];
              const message = normalizeWppIncomingMessage({
                ...raw,
                from: raw.from || chatId,
                isFromMe: false,
                fromMe: false
              });
              const key = getWppMessageDedupeKey(message);
              const set = wppHandledMessageIds.get(userId);
              if (set && key) set.delete(key);
              if (message && claimWppMessageForProcessing(userId, message)) {
                const ok = await handleIncomingMessage(userId, message, client);
                results = [
                  {
                    chatId,
                    ok: ok !== false,
                    bodyPreview: String(message.body || '').slice(0, 80),
                    forced: true,
                    prevUnread
                  }
                ];
              }
            }
          }
        }
      }
    }
    if (!results.length) {
      return res.json({
        ok: false,
        error: 'Nenhum chat com unreadCount > 0',
        hint: 'Envia uma mensagem nova e chama de novo, ou usa ?force=1'
      });
    }
    const failed = results.filter((r) => !r.ok && !r.dup);
    return res.json({
      ok: failed.length === 0,
      forced: force,
      results,
      hint: 'Se o cliente recebeu resposta, o envio funciona; o auto usa este mesmo drain.'
    });
  } catch (e) {
    console.error('❌ debug-process-unread:', e);
    return res.status(500).json({ ok: false, error: e.message, stack: String(e.stack || '').slice(0, 400) });
  }
});

// Enviar mensagem manualmente
app.post('/api/messages/send', async (req, res) => {
  try {
    const { userId, to, message } = req.body;
    
    if (!userId || !to || !message) {
      return res.status(400).json({ error: 'userId, to e message são obrigatórios' });
    }
    
    // Verificar limites do plano
    const limitCheck = await checkPlanLimits(userId, 'messagesPerMonth');
    
    if (!limitCheck.allowed) {
      return res.status(403).json({ error: limitCheck.message });
    }
    
    const client = activeClients.get(userId);
    if (!client) {
      return res.status(404).json({ error: 'Sessão não encontrada ou inativa' });
    }

    patchClientSafeSendText(client);
    const sendResult = await client.sendText(to, message);
    
    // Incrementar contador de uso
    await incrementMessageUsage(userId);
    
    await bindWhatsAppLineKey(userId);
    // Salvar mensagem enviada (sanitizar número para Firebase)
    const sanitizedNumber = sanitizePhoneNumber(to);
    const messageRef = conversationMessagesRef(userId, sanitizedNumber).push();
    await messageRef.set({
      from: 'me',
      to: to,
      body: message,
      timestamp: new Date().toISOString(),
      type: 'chat',
      isFromMe: true,
      manual: true
    });
    
    res.json({ 
      status: 'success',
      message: 'Mensagem enviada',
      sendResult: sendResult || null
    });
    
  } catch (error) {
    console.error('❌ Erro ao enviar mensagem:', error);
    res.status(500).json({
      error: error.message,
      attempts: error.attempts || null
    });
  }
});

// Enviar mensagem de áudio manualmente
app.post('/api/messages/send-audio', async (req, res) => {
  try {
    const { userId, to, text, language } = req.body;
    
    if (!userId || !to || !text) {
      return res.status(400).json({ error: 'userId, to e text são obrigatórios' });
    }
    
    // Verificar limites do plano
    const limitCheck = await checkPlanLimits(userId, 'messagesPerMonth');
    
    if (!limitCheck.allowed) {
      return res.status(403).json({ error: limitCheck.message });
    }
    
    const client = activeClients.get(userId);
    if (!client) {
      return res.status(404).json({ error: 'Sessão não encontrada ou inativa' });
    }
    
    // Buscar configurações de áudio do usuário
    const aiConfigSnapshot = await db.ref(`users/data/${userId}/assistant_settings`).once('value');
    const aiConfig = aiConfigSnapshot.val() || {};
    
    const audioLanguage = language || aiConfig.audioLanguage || 'pt-BR';
    const audioVoice = aiConfig.audioVoice || null;
    
    // Gerar áudio a partir do texto
    const audioBuffer = await generateAudioFromText(text, audioLanguage, audioVoice);
    
    if (!audioBuffer) {
      return res.status(500).json({ error: 'Erro ao gerar áudio' });
    }
    
    // Salvar áudio temporariamente
    const tempDir = os.tmpdir();
    const tempAudioFile = path.join(tempDir, `audio_${Date.now()}_${userId}.mp3`);
    fs.writeFileSync(tempAudioFile, audioBuffer);
    
    try {
      // Enviar áudio como PTT (push-to-talk) - formato de áudio do WhatsApp
      try {
        // Tentar usar sendPtt se disponível
        if (client.sendPtt) {
          const audioBase64 = audioBuffer.toString('base64');
          await client.sendPtt(to, audioBase64);
          console.log(`✅ Áudio PTT enviado manualmente`);
        } else {
          // Fallback: usar sendFile
          await client.sendFile(to, tempAudioFile, 'audio.mp3', text);
          console.log(`✅ Áudio enviado via sendFile`);
        }
      } catch (sendError) {
        console.error('❌ Erro ao enviar áudio:', sendError.message);
        // Tentar fallback com sendFile
        await client.sendFile(to, tempAudioFile, 'audio.mp3', text);
      }
      
      // Incrementar contador de uso
      await incrementMessageUsage(userId);
      
      await bindWhatsAppLineKey(userId);
      // Salvar mensagem enviada (sanitizar número para Firebase)
      const sanitizedNumber = sanitizePhoneNumber(to);
      
      // Salvar áudio em Base64 para poder reproduzir depois
      let audioBase64 = null;
      if (audioBuffer) {
        audioBase64 = audioBuffer.toString('base64');
      }
      
      const messageRef = conversationMessagesRef(userId, sanitizedNumber).push();
      await messageRef.set({
        from: 'me',
        to: to,
        body: text,
        timestamp: new Date().toISOString(),
        type: 'ptt',
        isFromMe: true,
        manual: true,
        isAudio: true,
        audioBase64: audioBase64 || null
      });
      
      res.json({ 
        status: 'success',
        message: 'Áudio enviado com sucesso' 
      });
    } finally {
      // Limpar arquivo temporário
      if (fs.existsSync(tempAudioFile)) {
        fs.unlinkSync(tempAudioFile);
      }
    }
    
  } catch (error) {
    console.error('❌ Erro ao enviar áudio:', error);
    res.status(500).json({ error: error.message });
  }
});

// Obter conversas (lista alinhada ao WhatsApp conectado — não todo o arquivo em Firebase)
app.get('/api/conversations/:userId', async (req, res) => {
  try {
    const { userId } = req.params;
    const client = activeClients.get(userId);

    const buildFromFirebaseArchive = async () => {
      const { threads } = await loadConversationThreadsMap(userId);
      const conversations = [];
      Object.keys(threads).forEach((contactNumber) => {
        const data = threads[contactNumber];
        if (!data || typeof data !== 'object') return;
        let lastMessage = null;
        if (data.messages) {
          const messages = Object.values(data.messages);
          lastMessage = messages[messages.length - 1];
        }
        conversations.push({
          contactNumber,
          jid: null,
          displayName: null,
          lastMessage: lastMessage?.body || '',
          lastMessageTime: lastMessage?.timestamp || null,
          messageCount: data.messages ? Object.keys(data.messages).length : 0
        });
      });
      return conversations;
    };

    if (!client) {
      return res.json({
        conversations: [],
        source: 'no_session',
        message: 'WhatsApp não conectado ao servidor — conecte para ver as conversas desta conta.'
      });
    }

    let connected = false;
    try {
      connected = await client.isConnected();
    } catch (e) {
      console.warn('⚠️ [conversations] isConnected falhou:', e.message);
    }

    if (!connected) {
      return res.json({
        conversations: [],
        source: 'disconnected',
        message: 'Sessão WhatsApp inativa — reconecte no painel.'
      });
    }

    await bindWhatsAppLineKey(userId);

    let chats = [];
    try {
      if (typeof client.listChats === 'function') {
        try {
          chats = await client.listChats({ onlyUsers: true });
        } catch (e1) {
          console.warn('⚠️ listChats(onlyUsers) falhou, tentando listChats completo:', e1.message);
          chats = await client.listChats();
        }
      } else {
        chats = await client.getAllChats(false);
      }
    } catch (e) {
      console.error('❌ Erro listChats/getAllChats:', e.message);
      const fallback = await buildFromFirebaseArchive();
      return res.json({
        conversations: fallback,
        source: 'firebase_fallback',
        message: 'Não foi possível ler a lista do WhatsApp; exibindo histórico salvo no painel.'
      });
    }

    chats = (chats || []).filter((c) => {
      const jid = widSerializedFromChat(c);
      if (!jid || jid === 'status@broadcast') return false;
      if (jid.endsWith('@g.us')) return false;
      return true;
    });

    const { threads: fbData } = await loadConversationThreadsMap(userId);

    const conversations = [];
    for (const chat of chats) {
      const jid = widSerializedFromChat(chat);
      if (!jid) continue;
      const contactNumber = sanitizePhoneNumber(jid);
      const thread = fbData[contactNumber];
      let lastMessage = '';
      let lastMessageTime = null;
      let messageCount = 0;
      if (thread?.messages) {
        const msgs = Object.values(thread.messages);
        messageCount = msgs.length;
        const last = msgs[msgs.length - 1];
        lastMessage = last?.body || '';
        lastMessageTime = last?.timestamp || null;
      }
      const waPrev = previewFromWaLastMessage(chat.lastMessage);
      if (!lastMessage && waPrev.body) {
        lastMessage = waPrev.body;
        lastMessageTime = waPrev.ts || lastMessageTime;
      }
      const displayName =
        chat.name ||
        chat.pushname ||
        chat.formattedTitle ||
        chat.contact?.pushname ||
        chat.contact?.name ||
        null;
      conversations.push({
        contactNumber,
        jid,
        displayName,
        lastMessage,
        lastMessageTime,
        messageCount
      });
    }

    conversations.sort((a, b) => {
      const ta = a.lastMessageTime ? new Date(a.lastMessageTime).getTime() : 0;
      const tb = b.lastMessageTime ? new Date(b.lastMessageTime).getTime() : 0;
      return tb - ta;
    });

    res.json({ conversations, source: 'whatsapp' });
  } catch (error) {
    console.error('❌ Erro ao buscar conversas:', error);
    res.status(500).json({ error: error.message });
  }
});

// Obter informações do plano do usuário
app.get('/api/user/plan/:userId', async (req, res) => {
  try {
    const { userId } = req.params;
    
    const activePlan = await getUserActivePlan(userId);
    
    if (!activePlan) {
      // Verificar se é master
      const usersSnapshot = await db.ref('users/registered').once('value');
      const users = usersSnapshot.val() || {};
      const userEntry = Object.values(users).find(u => u.uid === userId);
      
      if (userEntry && userEntry.isMaster) {
        return res.json({
          hasActivePlan: true,
          isMaster: true,
          message: 'Usuário master - sem limites'
        });
      }
      
      return res.json({
        hasActivePlan: false,
        message: 'Nenhum plano ativo'
      });
    }
    
    // Buscar uso atual
    const now = new Date();
    const monthKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    const usageSnapshot = await db.ref(`users/data/${userId}/messagesUsage/${monthKey}`).once('value');
    const currentUsage = usageSnapshot.val() || 0;
    
    res.json({
      hasActivePlan: true,
      plan: activePlan,
      usage: {
        messagesPerMonth: {
          used: currentUsage,
          limit: activePlan.limits?.messagesPerMonth || null,
          unlimited: activePlan.limits?.messagesPerMonth === null || activePlan.limits?.messagesPerMonth === -1
        }
      },
      nextDueDate: activePlan.nextDueDate
    });
    
  } catch (error) {
    console.error('❌ Erro ao buscar plano do usuário:', error);
    res.status(500).json({ error: error.message });
  }
});

// Criar cobrança Asaas
// Função para validar dígitos verificadores de CPF
function validateCPF(cpf) {
  cpf = cpf.replace(/[^\d]/g, '');
  
  if (cpf.length !== 11) return false;
  if (/^(\d)\1{10}$/.test(cpf)) return false; // CPF com todos dígitos iguais
  
  let sum = 0;
  let remainder;
  
  // Validar primeiro dígito verificador
  for (let i = 1; i <= 9; i++) {
    sum += parseInt(cpf.substring(i - 1, i)) * (11 - i);
  }
  remainder = (sum * 10) % 11;
  if (remainder === 10 || remainder === 11) remainder = 0;
  if (remainder !== parseInt(cpf.substring(9, 10))) return false;
  
  // Validar segundo dígito verificador
  sum = 0;
  for (let i = 1; i <= 10; i++) {
    sum += parseInt(cpf.substring(i - 1, i)) * (12 - i);
  }
  remainder = (sum * 10) % 11;
  if (remainder === 10 || remainder === 11) remainder = 0;
  if (remainder !== parseInt(cpf.substring(10, 11))) return false;
  
  return true;
}

// Função para validar dígitos verificadores de CNPJ
function validateCNPJ(cnpj) {
  cnpj = cnpj.replace(/[^\d]/g, '');
  
  if (cnpj.length !== 14) return false;
  if (/^(\d)\1{13}$/.test(cnpj)) return false; // CNPJ com todos dígitos iguais
  
  let length = cnpj.length - 2;
  let numbers = cnpj.substring(0, length);
  const digits = cnpj.substring(length);
  let sum = 0;
  let pos = length - 7;
  
  // Validar primeiro dígito verificador
  for (let i = length; i >= 1; i--) {
    sum += numbers.charAt(length - i) * pos--;
    if (pos < 2) pos = 9;
  }
  let result = sum % 11 < 2 ? 0 : 11 - sum % 11;
  if (result !== parseInt(digits.charAt(0))) return false;
  
  // Validar segundo dígito verificador
  length = length + 1;
  numbers = cnpj.substring(0, length);
  sum = 0;
  pos = length - 7;
  for (let i = length; i >= 1; i--) {
    sum += numbers.charAt(length - i) * pos--;
    if (pos < 2) pos = 9;
  }
  result = sum % 11 < 2 ? 0 : 11 - sum % 11;
  if (result !== parseInt(digits.charAt(1))) return false;
  
  return true;
}

// Endpoint Stripe para criar cliente e validar CPF/CNPJ
async function handleCreateStripeCustomer(req, res) {
  try {
    const { name, email, cpfCnpj, phone, mobilePhone } = req.body;

    if (!name || !email || !cpfCnpj) {
      return res.status(400).json({
        success: false,
        error: 'Nome, email e CPF/CNPJ são obrigatórios'
      });
    }

    const cleanCpfCnpj = cpfCnpj.replace(/[^\d]/g, '');
    const isCPF = cleanCpfCnpj.length === 11;
    const isCNPJ = cleanCpfCnpj.length === 14;

    if (!isCPF && !isCNPJ) {
      return res.status(400).json({
        success: false,
        error: 'CPF deve ter 11 dígitos ou CNPJ deve ter 14 dígitos'
      });
    }

    if (isCPF && !validateCPF(cleanCpfCnpj)) {
      return res.json({
        success: false,
        valid: false,
        type: 'CPF',
        error: 'CPF inválido: dígitos verificadores incorretos'
      });
    }

    if (isCNPJ && !validateCNPJ(cleanCpfCnpj)) {
      return res.json({
        success: false,
        valid: false,
        type: 'CNPJ',
        error: 'CNPJ inválido: dígitos verificadores incorretos'
      });
    }

    const stripeApiKey = await getMasterStripeApiKey();
    if (!stripeApiKey) {
      return res.status(400).json({
        success: false,
        error: 'API Key do Stripe não configurada no sistema'
      });
    }

    const stripe = new Stripe(stripeApiKey, { apiVersion: '2023-10-16' });
    const customer = await stripe.customers.create({
      name,
      email,
      phone: (phone || mobilePhone || '').replace(/[^\d+]/g, '') || undefined,
      metadata: { cpfCnpj: cleanCpfCnpj }
    });

    return res.json({
      success: true,
      valid: true,
      customerId: customer.id,
      customer,
      type: isCPF ? 'CPF' : 'CNPJ',
      message: `${isCPF ? 'CPF' : 'CNPJ'} válido e cliente criado no Stripe`
    });
  } catch (error) {
    console.error('❌ Erro ao criar cliente no Stripe:', error);
    return res.status(500).json({
      success: false,
      error: error.message || 'Erro ao criar cliente no Stripe'
    });
  }
}

app.post('/api/stripe/create-customer', handleCreateStripeCustomer);

// Endpoint Stripe para validar CPF/CNPJ (validação local)
async function handleValidateDocumentStripe(req, res) {
  try {
    const { cpfCnpj } = req.body;
    if (!cpfCnpj) {
      return res.status(400).json({
        success: false,
        error: 'CPF/CNPJ é obrigatório'
      });
    }

    const cleanCpfCnpj = cpfCnpj.replace(/[^\d]/g, '');
    const isCPF = cleanCpfCnpj.length === 11;
    const isCNPJ = cleanCpfCnpj.length === 14;

    if (!isCPF && !isCNPJ) {
      return res.status(400).json({
        success: false,
        error: 'CPF deve ter 11 dígitos ou CNPJ deve ter 14 dígitos'
      });
    }

    if (isCPF) {
      const valid = validateCPF(cleanCpfCnpj);
      return res.json({
        success: true,
        valid,
        type: 'CPF',
        ...(valid ? { message: 'CPF válido' } : { error: 'CPF inválido: dígitos verificadores incorretos' })
      });
    }

    const valid = validateCNPJ(cleanCpfCnpj);
    return res.json({
      success: true,
      valid,
      type: 'CNPJ',
      ...(valid ? { message: 'CNPJ válido' } : { error: 'CNPJ inválido: dígitos verificadores incorretos' })
    });
  } catch (error) {
    console.error('❌ Erro ao validar documento (Stripe):', error);
    return res.status(500).json({
      success: false,
      error: error.message || 'Erro ao validar documento'
    });
  }
}

app.post('/api/stripe/validate-document', handleValidateDocumentStripe);

async function handleCreateStripeCheckout(req, res) {
  try {
    const { userId, customerData, items } = req.body;
    
    if (!userId || !customerData || !items) {
      return res.status(400).json({ error: 'userId, customerData e items são obrigatórios' });
    }
    
    const integrations = await getIntegrationsConfig(userId);
    const stripeApiKey = integrations?.stripeApiKey || process.env.STRIPE_API_KEY || null;

    if (!stripeApiKey) {
      return res.status(400).json({ error: 'API Key do Stripe não configurada' });
    }

    const successUrl = process.env.STRIPE_SUCCESS_URL;
    const cancelUrl = process.env.STRIPE_CANCEL_URL;
    if (!successUrl || !cancelUrl) {
      return res.status(400).json({ error: 'STRIPE_SUCCESS_URL e STRIPE_CANCEL_URL são obrigatórios' });
    }

    const enrichedItems = await enrichOrderItemsWithCatalog(userId, items);
    if (checkoutItemsHaveMixedPaymentModes(enrichedItems)) {
      return res.status(400).json({
        success: false,
        error:
          'Não é possível misturar itens de pagamento único e recorrente no mesmo checkout. Separe o pedido.',
        code: 'mixed_payment_modes'
      });
    }
    const stockCheck = await assertCheckoutAvailability(userId, enrichedItems);
    if (!stockCheck.ok) {
      return res.status(409).json({
        success: false,
        error: stockCheck.userMessage,
        code: stockCheck.code
      });
    }

    const customerToSave = {
      name: customerData.name || 'Cliente',
      phone: customerData.originalPhone || customerData.phone || customerData.mobilePhone,
      ...(customerData.cpfCnpj && { cpfCnpj: customerData.cpfCnpj }),
      ...(customerData.email && { email: customerData.email }),
      ...(customerData.address && { address: customerData.address })
    };

    const useRecurringCheckout = checkoutItemsAreAllRecurring(enrichedItems);
    let result;
    let checkoutRefKey;

    if (useRecurringCheckout) {
      const catalogLine = enrichedItems[0];
      const subscriptionRef = db.ref(`subscriptions/${userId}`).push();
      checkoutRefKey = subscriptionRef.key;
      result = await createStripeCatalogTvSubscriptionCheckoutSession(
        stripeApiKey,
        customerData,
        catalogLine,
        userId,
        successUrl,
        cancelUrl,
        { subscriptionKey: checkoutRefKey, checkoutSource: 'api_catalog' }
      );
      if (result.success) {
        await subscriptionRef.set({
          subscriptionId: checkoutRefKey,
          catalogItemId: catalogLine.catalogItemId || null,
          catalogItemName: catalogLine.name || null,
          sellerUserId: userId,
          planName: catalogLine.name || 'Assinatura',
          tvPlanKey: normalizePlanKey(catalogLine.tvPlanKey || ''),
          tvLoginProduct: !!catalogLine.tvLoginProduct,
          paymentMode: 'recurring',
          checkoutSource: 'api_catalog',
          customer: customerToSave,
          items: enrichedItems,
          value: result.value,
          cycle: result.cycle,
          billingCycle: result.billingCycle || catalogLine.billingCycle || 'monthly',
          status: 'pending_payment',
          createdAt: new Date().toISOString(),
          paymentUrl: result.checkoutUrl,
          stripeSessionId: result.stripeSessionId,
          paymentProvider: 'stripe'
        });
        const shortCheckoutUrl = await createShortPaymentUrl(result.checkoutUrl, {
          userId,
          orderId: checkoutRefKey
        });
        if (shortCheckoutUrl !== result.checkoutUrl) {
          await subscriptionRef.update({ paymentUrlShort: shortCheckoutUrl });
        }
        try {
          await reserveTvLoginsForCheckoutOrder(userId, checkoutRefKey, enrichedItems);
        } catch (e) {
          console.error('❌ [TV] Reserva pós-checkout (API assinatura):', e.message);
        }
        return res.json({
          success: true,
          subscriptionId: checkoutRefKey,
          recurring: true,
          shortCheckoutUrl: shortCheckoutUrl !== result.checkoutUrl ? shortCheckoutUrl : undefined,
          ...result
        });
      }
    } else {
      const orderRef = db.ref(`orders/${userId}`).push();
      checkoutRefKey = orderRef.key;
      result = await createStripeCheckoutSession(
        stripeApiKey,
        customerData,
        enrichedItems,
        userId,
        successUrl,
        cancelUrl,
        { orderId: checkoutRefKey }
      );
      if (result.success) {
        await orderRef.set({
          orderId: checkoutRefKey,
          stripeSessionId: result.sessionId,
          customer: customerToSave,
          items: enrichedItems,
          totalValue: result.value,
          status: 'pending',
          createdAt: new Date().toISOString(),
          paymentUrl: result.checkoutUrl,
          paymentProvider: 'stripe'
        });
        const shortCheckoutUrl = await createShortPaymentUrl(result.checkoutUrl, {
          userId,
          orderId: checkoutRefKey
        });
        if (shortCheckoutUrl !== result.checkoutUrl) {
          await orderRef.update({ paymentUrlShort: shortCheckoutUrl });
        }
        try {
          await reserveTvLoginsForCheckoutOrder(userId, checkoutRefKey, enrichedItems);
        } catch (e) {
          console.error('❌ [TV] Reserva pós-checkout (API):', e.message);
        }
        return res.json({
          success: true,
          orderId: checkoutRefKey,
          shortCheckoutUrl: shortCheckoutUrl !== result.checkoutUrl ? shortCheckoutUrl : undefined,
          ...result
        });
      }
    }

    return res.status(400).json(result);
    
  } catch (error) {
    console.error('❌ Erro ao criar checkout Stripe:', error);
    return res.status(500).json({ error: error.message });
  }
}

app.post('/api/stripe/create-checkout', handleCreateStripeCheckout);

async function handleCreateStripeSubscription(req, res) {
  try {
    const { userId, customerData, planData } = req.body;
    
    if (!userId || !customerData || !planData) {
      return res.status(400).json({ error: 'userId, customerData e planData são obrigatórios' });
    }
    
    const stripeApiKey = await getMasterStripeApiKey();
    if (!stripeApiKey) {
      return res.status(400).json({ error: 'API Key do Stripe não configurada no sistema' });
    }

    const successUrl = process.env.STRIPE_SUCCESS_URL;
    const cancelUrl = process.env.STRIPE_CANCEL_URL;
    if (!successUrl || !cancelUrl) {
      return res.status(400).json({ error: 'STRIPE_SUCCESS_URL e STRIPE_CANCEL_URL são obrigatórios' });
    }

    const result = await createStripeSubscriptionCheckoutSession(
      stripeApiKey,
      customerData,
      planData,
      userId,
      successUrl,
      cancelUrl
    );
    
    if (result.success) {
      // Salvar assinatura no Firebase
      const subscriptionRef = db.ref(`subscriptions/${userId}`).push();
      
      await subscriptionRef.set({
        subscriptionId: subscriptionRef.key,
        stripeSubscriptionId: result.subscriptionId,
        stripeSessionId: result.stripeSessionId,
        planId: planData.id,
        planName: planData.name,
        customer: customerData,
        value: result.value,
        cycle: result.cycle,
        status: 'pending_payment',
        nextDueDate: result.nextDueDate,
        createdAt: new Date().toISOString(),
        paymentUrl: result.invoiceUrl,
        paymentProvider: 'stripe',
        limits: planData.limits || {}
      });
      
      // NÃO vincular plano ao usuário ainda - só após pagamento confirmado via webhook
      
      return res.json({
        success: true,
        subscriptionId: subscriptionRef.key,
        ...result
      });
    }

    return res.status(400).json(result);
    
  } catch (error) {
    console.error('❌ Erro ao criar assinatura:', error);
    return res.status(500).json({ error: error.message });
  }
}

// Novo endpoint Stripe para assinatura
app.post('/api/stripe/create-subscription', handleCreateStripeSubscription);

/** Lista cobranças da conta Stripe (recibo hospedado em receipt_url quando disponível). Só master. */
async function handleStripePaymentReceipts(req, res) {
  try {
    const userId = req.query.userId;
    const limit = Math.min(Math.max(parseInt(String(req.query.limit || '50'), 10) || 50, 1), 100);
    if (!userId) {
      return res.status(400).json({ error: 'userId obrigatório' });
    }

    const regSnap = await db.ref('users/registered').once('value');
    let isMaster = false;
    if (regSnap.exists()) {
      const users = regSnap.val();
      const entry = Object.values(users).find((u) => u && u.uid === userId);
      if (entry) {
        isMaster =
          entry.isMaster === true ||
          String(entry.email || '').toLowerCase() === 'brayan.italy@gmail.com';
      }
    }
    if (!isMaster) {
      return res.status(403).json({ error: 'Apenas o utilizador master pode consultar recibos' });
    }

    const stripeApiKey = await getMasterStripeApiKey();
    if (!stripeApiKey) {
      return res.status(400).json({ error: 'API Key do Stripe não configurada' });
    }

    const stripe = new Stripe(stripeApiKey, { apiVersion: '2023-10-16' });
    const charges = await stripe.charges.list({ limit });

    const payments = charges.data.map((ch) => ({
      id: ch.id,
      amount: ch.amount,
      currency: ch.currency,
      status: ch.status,
      created: ch.created,
      description: ch.description || null,
      receiptUrl: ch.receipt_url || null,
      customerEmail: ch.billing_details?.email || null,
      paymentMethodType: ch.payment_method_details?.type || null
    }));

    return res.json({
      success: true,
      payments,
      hasMore: charges.has_more
    });
  } catch (error) {
    console.error('❌ Erro ao listar recibos Stripe:', error);
    return res.status(500).json({ error: error.message || 'Erro ao listar pagamentos' });
  }
}

app.get('/api/stripe/payment-receipts', handleStripePaymentReceipts);

app.post('/api/tv/resend-credentials', async (req, res) => {
  try {
    const { userId, tvLoginId, phone } = req.body;
    if (!userId || !tvLoginId) {
      return res.status(400).json({ error: 'userId e tvLoginId são obrigatórios' });
    }
    const snap = await db.ref(`users/data/${userId}/tv_logins/${tvLoginId}`).once('value');
    const login = snap.val();
    if (!login || !login.login || !login.password) {
      return res.status(404).json({ error: 'Login não encontrado' });
    }
    const targetPhone = resolveTvResendTargetJid(login, phone);
    if (!targetPhone) {
      return res.status(400).json({
        error: 'Informe o telefone (phone) ou use um login já vendido com soldToWhatsAppJid/soldToPhone'
      });
    }
    const { tvAppDownloadUrl } = await getAssistantPaymentExtras(userId);
    let msg =
      `✅ *Reenvio de acesso*\n\n` +
      `📺 *${login.planName || 'Plano'}*\n` +
      `Login: ${login.login}\n` +
      `Senha: ${login.password}\n\n` +
      `_Em caso de dúvida, fale com o suporte._`;
    msg = appendTvAppDownloadFooter(msg, tvAppDownloadUrl);
    await sendTvLoginWhatsApp(userId, targetPhone, msg);
    await saveTvMessageToConversation(userId, targetPhone, msg);
    await appendTvLoginHistory(userId, tvLoginId, { event: 'resend', at: new Date().toISOString() });
    return res.json({ success: true });
  } catch (error) {
    console.error('❌ Erro reenvio TV:', error);
    return res.status(500).json({ error: error.message });
  }
});

/** Gera conta de teste no painel externo (Bearer em Firestore). Só utilizador master. */
async function isRegisteredMasterUid(userId) {
  if (!userId || typeof userId !== 'string') return false;
  const regSnap = await db.ref('users/registered').once('value');
  if (!regSnap.exists()) return false;
  const users = regSnap.val();
  const entry = Object.values(users).find((u) => u && u.uid === userId);
  if (!entry) return false;
  return (
    entry.isMaster === true ||
    String(entry.email || '').toLowerCase() === 'brayan.italy@gmail.com'
  );
}

app.post('/api/panel/generate-test', async (req, res) => {
  try {
    const { userId, payload, recipientLabel, recipientPhone, source, customerWhatsApp } = req.body || {};
    if (!(await isRegisteredMasterUid(userId))) {
      return res.status(403).json({ error: 'Apenas o utilizador master pode gerar testes do painel.' });
    }
    const quotaDigits =
      typeof customerWhatsApp === 'string' && customerWhatsApp.trim()
        ? customerWhatsApp
        : typeof recipientPhone === 'string'
          ? recipientPhone
          : '';
    try {
      await assertPanelTestDailyQuota(userId, quotaDigits);
    } catch (quotaErr) {
      if (quotaErr.code === 'PANEL_TEST_DAILY_LIMIT') {
        return res.status(429).json({
          success: false,
          error: quotaErr.publicMessage || PANEL_TEST_LIMIT_CLIENT_PT,
          code: quotaErr.code
        });
      }
      throw quotaErr;
    }
    const out = await panelService.generateTestAccount(
      payload && typeof payload === 'object' ? payload : {}
    );
    await markPanelTestDailyQuota(userId, quotaDigits);
    const src = source === 'whatsapp_auto' ? 'whatsapp_auto' : 'crm';
    const label =
      (typeof recipientLabel === 'string' && recipientLabel.trim()) ||
      (typeof recipientPhone === 'string' && recipientPhone.trim()) ||
      (src === 'crm' ? 'Manual (CRM)' : 'CRM');
    const phoneForLog =
      (typeof recipientPhone === 'string' && recipientPhone.trim()) ||
      (typeof customerWhatsApp === 'string' && customerWhatsApp.trim()) ||
      null;
    await savePanelTestGenerationLog(userId, {
      usuario: out.usuario,
      expiresAt: out.expiresAt,
      recipientLabel: label,
      recipientPhone: phoneForLog,
      source: src,
      channel: src === 'whatsapp_auto' ? 'whatsapp' : 'crm'
    });
    try {
      await masterPush.notifyMastersPanelTestCreated({
        usuario: out.usuario,
        recipientLabel: label
      });
    } catch (pushErr) {
      console.warn('⚠️ [PUSH] teste painel:', pushErr.message);
    }
    return res.json({
      success: true,
      usuario: out.usuario,
      senha: out.senha,
      expiresAt: out.expiresAt
    });
  } catch (error) {
    if (error.code === 'TOKEN_EXPIRED' || error.status === 401) {
      return res.status(401).json({
        success: false,
        error: error.message,
        code: 'TOKEN_EXPIRED'
      });
    }
    if (error.code === 'CONFIG_NOT_FOUND' || error.code === 'TOKEN_MISSING') {
      return res.status(400).json({ success: false, error: error.message, code: error.code });
    }
    console.error('❌ [PANEL API] generate-test:', error.message);
    return res.status(error.status && error.status >= 400 && error.status < 600 ? error.status : 500).json({
      success: false,
      error: error.message || 'Erro ao gerar teste',
      code: error.code || 'UNKNOWN'
    });
  }
});

/** Grava configs/api_panel (token manual e/ou credenciais para renovação automática). Só master. */
app.post('/api/panel/save-token', async (req, res) => {
  try {
    const { userId, bearer_token, panel_username, panel_password, refresh_now } = req.body || {};
    if (!(await isRegisteredMasterUid(userId))) {
      return res.status(403).json({
        success: false,
        error: 'Apenas o utilizador master pode alterar o token do painel.'
      });
    }

    const patch = {
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    };

    if (bearer_token !== undefined && bearer_token !== null) {
      const token = String(bearer_token || '').trim();
      if (!token) {
        return res.status(400).json({
          success: false,
          error: 'Indique o token ou omita bearer_token para só guardar credenciais.',
          code: 'TOKEN_EMPTY'
        });
      }
      patch.bearer_token = token;
      patch.token_source = 'manual';
    }

    if (panel_username !== undefined && panel_username !== null) {
      patch.panel_username = String(panel_username || '').trim();
    }
    if (panel_password !== undefined && panel_password !== null && String(panel_password).trim()) {
      patch.panel_password = String(panel_password).trim();
    }

    const hasPatchFields = Object.keys(patch).length > 1;
    if (!hasPatchFields) {
      return res.status(400).json({
        success: false,
        error: 'Envie bearer_token e/ou panel_username + panel_password.',
        code: 'EMPTY_PAYLOAD'
      });
    }

    if (patch.panel_username && patch.panel_password) {
      patch.auth_auto_refresh_enabled = true;
    }

    await firestore.collection('configs').doc('api_panel').set(patch, { merge: true });

    let refreshed = false;
    let tokenStatus = null;
    if (refresh_now === true || refresh_now === 'true') {
      try {
        const newToken = await panelService.refreshPanelBearerToken({ reason: 'save_config', force: true });
        refreshed = true;
        const expMs = panelService.jwtExpiryMs(newToken);
        tokenStatus = {
          tokenRefreshedAt: new Date().toISOString(),
          tokenExpiresAt: expMs ? new Date(expMs).toISOString() : null
        };
      } catch (refreshErr) {
        return res.status(refreshErr.status && refreshErr.status >= 400 ? refreshErr.status : 502).json({
          success: false,
          error: refreshErr.message || 'Credenciais guardadas, mas falha ao renovar token.',
          code: refreshErr.code || 'REFRESH_FAILED',
          credentialsSaved: true
        });
      }
    }

    setImmediate(() => {
      tickPanelBearerHealthCheck().catch((e) =>
        console.warn('[panel-health] após save-token:', e.message)
      );
    });

    return res.json({
      success: true,
      message: refreshed
        ? 'Credenciais guardadas e token renovado automaticamente.'
        : 'Configuração do painel guardada.',
      refreshed,
      ...(tokenStatus || {})
    });
  } catch (error) {
    console.error('❌ [PANEL API] save-token:', error.message);
    return res.status(500).json({
      success: false,
      error: error.message || 'Erro ao guardar token'
    });
  }
});

/** Renova bearer_token via POST /auth/static-token (credenciais em Firestore ou env). Só master. */
app.post('/api/panel/refresh-token', async (req, res) => {
  try {
    const { userId } = req.body || {};
    if (!(await isRegisteredMasterUid(userId))) {
      return res.status(403).json({
        success: false,
        error: 'Apenas o utilizador master pode renovar o token do painel.'
      });
    }
    const token = await panelService.refreshPanelBearerToken({ reason: 'api_refresh', force: true });
    const expMs = panelService.jwtExpiryMs(token);
    lastPanelBearerInvalidPushAt = 0;
    return res.json({
      success: true,
      message: 'Token renovado com sucesso.',
      tokenRefreshedAt: new Date().toISOString(),
      tokenExpiresAt: expMs ? new Date(expMs).toISOString() : null
    });
  } catch (error) {
    console.error('❌ [PANEL API] refresh-token:', error.message);
    const status =
      error.code === 'PANEL_CREDENTIALS_MISSING'
        ? 400
        : error.status && error.status >= 400 && error.status < 600
          ? error.status
          : 500;
    return res.status(status).json({
      success: false,
      error: error.message || 'Erro ao renovar token',
      code: error.code || 'REFRESH_FAILED'
    });
  }
});

/** Estado da config do painel (sem expor senha). Só master. */
app.get('/api/panel/config-status', async (req, res) => {
  try {
    const userId = req.query.userId;
    if (!(await isRegisteredMasterUid(userId))) {
      return res.status(403).json({
        success: false,
        error: 'Apenas o utilizador master pode consultar a config do painel.'
      });
    }
    const status = await panelService.getPanelConfigStatus();
    return res.json({ success: true, ...status });
  } catch (error) {
    console.error('❌ [PANEL API] config-status:', error.message);
    return res.status(500).json({
      success: false,
      error: error.message || 'Erro ao ler config do painel'
    });
  }
});

app.get('/api/orders/summary', async (req, res) => {
  try {
    const { userId, start, end } = req.query;
    if (!userId) return res.status(400).json({ error: 'userId obrigatório' });
    const snap = await db.ref(`orders/${userId}`).once('value');
    const startMs = start ? new Date(start).getTime() : 0;
    const endMs = end ? new Date(end).getTime() : Date.now() + 86400000 * 365;
    const rows = [];
    let totalPaid = 0;
    const byStatus = {};
    if (snap.exists()) {
      snap.forEach((child) => {
        const o = child.val() || {};
        const paidAt = o.paidAt || o.createdAt;
        const t = paidAt ? new Date(paidAt).getTime() : 0;
        if (t >= startMs && t <= endMs) {
          rows.push({ id: child.key, ...o });
          const st = o.status || 'unknown';
          byStatus[st] = (byStatus[st] || 0) + 1;
          if (o.status === 'paid' && typeof o.totalValue === 'number') {
            totalPaid += o.totalValue;
          }
        }
      });
    }
    return res.json({
      ok: true,
      count: rows.length,
      totalPaidValue: totalPaid,
      byStatus,
      orders: rows.slice(0, 200)
    });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
});

// Webhook Asaas (legado opcional)
if (ENABLE_ASAAS_LEGACY) {
app.post('/api/asaas/webhook', async (req, res) => {
  try {
    console.log('\n╔════════════════════════════════════════╗');
    console.log('║  📥 WEBHOOK RECEBIDO DO ASAAS         ║');
    console.log('╚════════════════════════════════════════╝');
    console.log('📋 Event:', req.body.event);
    console.log('📋 Body completo:', JSON.stringify(req.body, null, 2));
    console.log('');
    
    const { event, payment, invoice } = req.body;
    
    if (payment) {
      console.log('📋 Detalhes do Payment:');
      console.log('   ID:', payment.id);
      console.log('   Status:', payment.status);
      console.log('   Subscription:', payment.subscription);
      console.log('   PaymentDate:', payment.paymentDate);
      console.log('   ConfirmedDate:', payment.confirmedDate);
      console.log('   Value:', payment.value);
      console.log('');
    }
    
    // ============================================
    // EVENTOS DE NOTA FISCAL
    // ============================================
    const invoiceEvents = [
      'INVOICE_CREATED',
      'INVOICE_UPDATED',
      'INVOICE_SYNCHRONIZED',
      'INVOICE_AUTHORIZED',
      'INVOICE_CANCELED',
      'INVOICE_ERROR',
      'INVOICE_PROCESSING_CANCELLATION',
      'INVOICE_CANCELLATION_DENIED'
    ];
    
    if (invoiceEvents.includes(event)) {
      console.log(`📄 Evento de NOTA FISCAL recebido: ${event}`);
      
      if (!invoice) {
        console.log('⚠️ Webhook de NF sem dados da nota fiscal');
        return res.json({ received: true, ignored: true, reason: 'Sem dados de nota fiscal' });
      }
      
      // Quando a nota fiscal for AUTORIZADA, enviar para o cliente
      if (event === 'INVOICE_AUTHORIZED' || event === 'INVOICE_SYNCHRONIZED') {
        console.log('✅ Nota fiscal AUTORIZADA! Enviando para o cliente...');
        
        // Buscar pedido pelo chargeId da nota fiscal
        const ordersSnapshot = await db.ref('orders').once('value');
        let userId, orderId, orderData;
        
        if (ordersSnapshot.exists()) {
          ordersSnapshot.forEach((userOrders) => {
            userOrders.forEach((order) => {
              const orderVal = order.val();
              // Buscar pelo chargeId ou pelo payment.id
              if (orderVal.chargeId === invoice.payment || 
                  orderVal.chargeId === invoice.externalReference) {
                userId = userOrders.key;
                orderId = order.key;
                orderData = orderVal;
              }
            });
          });
        }
        
        if (!userId || !orderId) {
          console.log('⚠️ Pedido não encontrado para NF:', invoice.id);
          return res.json({ received: true, note: 'Pedido não encontrado' });
        }
        
        // Atualizar pedido com informações da NF
        await db.ref(`orders/${userId}/${orderId}`).update({
          invoiceId: invoice.id,
          invoiceNumber: invoice.number,
          invoiceUrl: invoice.pdfUrl || invoice.xmlUrl,
          invoiceStatus: 'authorized',
          invoiceData: invoice,
          updatedAt: new Date().toISOString()
        });
        
        console.log(`✅ NF ${invoice.number} vinculada ao pedido ${orderId}`);
        
        // Enviar NF para o cliente via WhatsApp
        const client = activeClients.get(userId);
        
        if (client && orderData.customer.phone) {
          const invoiceMessage = `🎉 *Sua Nota Fiscal Está Pronta!*\n\n` +
            `✅ A nota fiscal que você solicitou foi emitida com sucesso!\n\n` +
            `📋 *Informações:*\n` +
            `Número: ${invoice.number || 'N/A'}\n` +
            `Pedido: #${orderId.substring(0, 8)}\n` +
            `Valor: R$ ${invoice.value ? invoice.value.toFixed(2) : orderData.total.toFixed(2)}\n\n` +
            (invoice.pdfUrl ? `📥 *Download PDF:*\n${invoice.pdfUrl}\n\n` : '') +
            (invoice.xmlUrl ? `📋 *Download XML:*\n${invoice.xmlUrl}\n\n` : '') +
            `💚 Obrigado pela sua compra!\n` +
            `Se precisar de algo mais, estou à disposição. 😊`;
          
          try {
            await client.sendText(orderData.customer.phone, invoiceMessage);
            console.log('✅ Nota fiscal enviada para o cliente:', orderData.customer.phone);
          } catch (error) {
            console.error('❌ Erro ao enviar NF para o cliente:', error);
          }
        } else {
          console.log('⚠️ Cliente não conectado ou sem telefone cadastrado');
        }
      }
      
      // Se houver erro na NF, notificar
      if (event === 'INVOICE_ERROR') {
        console.error('❌ Erro na nota fiscal:', invoice);
      }
      
      return res.json({ received: true, processed: true, event });
    }
    
    // ============================================
    // EVENTOS DE ASSINATURA (SUBSCRIPTION)
    // ============================================
    const subscriptionEvents = [
      'SUBSCRIPTION_CREATED',
      'SUBSCRIPTION_UPDATED',
      'SUBSCRIPTION_DELETED',
      'SUBSCRIPTION_ACTIVATED',
      'SUBSCRIPTION_CANCELLED',
      'SUBSCRIPTION_CANCELED',
      'SUBSCRIPTION_DELETED_WITH_PAYMENT',
      'SUBSCRIPTION_PAYMENT'
    ];
    
    if (subscriptionEvents.includes(event)) {
      console.log(`💎 Evento de ASSINATURA recebido: ${event}`);
      
      const subscription = req.body.subscription || req.body;
      
      if (!subscription) {
        console.log('⚠️ Webhook de assinatura sem dados');
        return res.json({ received: true, ignored: true, reason: 'Sem dados de assinatura' });
      }
      
      console.log('📋 Dados da assinatura:', {
        id: subscription.id,
        externalReference: subscription.externalReference,
        status: subscription.status,
        cycle: subscription.cycle
      });
      
      // Extrair userId do externalReference (formato: subscription_userId_planId)
      if (!subscription.externalReference || !subscription.externalReference.startsWith('subscription_')) {
        console.log('⚠️ externalReference inválido:', subscription.externalReference);
        return res.json({ received: true, ignored: true, reason: 'externalReference inválido' });
      }
      
      const externalParts = subscription.externalReference.split('_');
      const userId = externalParts[1];
      const planId = externalParts[2];
      
      if (!userId) {
        console.log('⚠️ Não foi possível extrair userId do externalReference');
        return res.json({ received: true, ignored: true, reason: 'userId não encontrado' });
      }
      
      // Buscar assinatura no Firebase
      const subscriptionsRef = db.ref(`subscriptions/${userId}`);
      const subscriptionsSnapshot = await subscriptionsRef.once('value');
      
      let subscriptionKey = null;
      if (subscriptionsSnapshot.exists()) {
        subscriptionsSnapshot.forEach((sub) => {
          if (sub.val().asaasSubscriptionId === subscription.id) {
            subscriptionKey = sub.key;
          }
        });
      }
      
      if (!subscriptionKey) {
        console.log('⚠️ Assinatura não encontrada no Firebase para:', subscription.id);
        return res.json({ received: true, note: 'Assinatura não encontrada' });
      }
      
      // Atualizar status da assinatura no Firebase
      const updateData = {
        status: subscription.status,
        updatedAt: new Date().toISOString()
      };
      
      if (subscription.nextDueDate) {
        updateData.nextDueDate = subscription.nextDueDate;
      }
      
      await db.ref(`subscriptions/${userId}/${subscriptionKey}`).update(updateData);
      console.log(`✅ Assinatura ${subscriptionKey} atualizada no Firebase`);
      
      // CRÍTICO: NÃO criar/ativar activePlan aqui para eventos de criação/atualização de assinatura
      // O activePlan só deve ser criado quando houver um PAGAMENTO CONFIRMADO (PAYMENT_RECEIVED/CONFIRMED)
      // Eventos SUBSCRIPTION_CREATED ou SUBSCRIPTION_ACTIVATED não significam que houve pagamento
      // O plano só será ativado quando o webhook processar um PAYMENT_RECEIVED/CONFIRMED relacionado à assinatura
      
      console.log(`ℹ️ Assinatura atualizada, mas plano NÃO será ativado até pagamento confirmado`);
      
      return res.json({ received: true, processed: true, event, subscriptionKey });
    }
    
    // ============================================
    // EVENTOS DE PAGAMENTO (código original)
    // ============================================
    const paymentEvents = [
      'PAYMENT_RECEIVED',
      'PAYMENT_CONFIRMED', 
      'PAYMENT_OVERDUE',
      'PAYMENT_DELETED',
      'PAYMENT_CREATED',
      'PAYMENT_UPDATED'
    ];
    
    if (!paymentEvents.includes(event)) {
      console.log(`⚠️ Evento ignorado (não é de pagamento nem NF nem assinatura): ${event}`);
      return res.json({ received: true, ignored: true, reason: 'Evento não reconhecido' });
    }
    
    if (!payment) {
      console.log('⚠️ Webhook sem dados de pagamento');
      return res.json({ received: true, ignored: true, reason: 'Sem dados de pagamento' });
    }
    
    // 🔥 NOVO: Verificar se é pagamento de assinatura PRIMEIRO
    // CRÍTICO: Só processar se o pagamento foi REALMENTE confirmado/recebido
    // NÃO processar eventos PAYMENT_CREATED ou PAYMENT_UPDATED que ainda não foram pagos
    
    // IMPORTANTE: O payment.subscription pode não estar presente no webhook
    // Se não estiver, tentar buscar de múltiplas formas
    let subscriptionIdFromPayment = payment.subscription;
      
    // Log detalhado do payload recebido
    console.log('🔍 Analisando pagamento para encontrar assinatura:');
    console.log('   payment.id:', payment.id);
    console.log('   payment.subscription:', payment.subscription);
    console.log('   payment.externalReference:', payment.externalReference);
    console.log('   payment.invoiceUrl:', payment.invoiceUrl);
    
    if (!subscriptionIdFromPayment) {
        console.log('⚠️ payment.subscription não encontrado, buscando por outras formas...');
        
        // Buscar TODAS as subscriptions e verificar múltiplos critérios
        const allSubsSnapshot = await db.ref('subscriptions').once('value');
        if (allSubsSnapshot.exists()) {
          const allSubs = allSubsSnapshot.val();
          
          // Iterar sobre todas as subscriptions
          for (const userId in allSubs) {
            if (!subscriptionIdFromPayment) { // Só continuar se ainda não encontrou
              const userSubs = allSubs[userId];
              
              for (const subKey in userSubs) {
                if (!subscriptionIdFromPayment) { // Só continuar se ainda não encontrou
                  const subVal = userSubs[subKey];
                  
                  // MÉTODO 1: Verificar se payment.id está no paymentUrl ou invoiceUrl da subscription
                  if (subVal.paymentUrl && payment.id) {
                    // paymentUrl pode ser uma URL completa ou conter o payment ID
                    if (subVal.paymentUrl.includes(payment.id) || subVal.paymentUrl.includes(payment.id.replace('pay_', ''))) {
                      subscriptionIdFromPayment = subVal.asaasSubscriptionId;
                      console.log('✅ Assinatura encontrada pelo paymentUrl (payment.id):', subscriptionIdFromPayment);
                      break; // Sair do loop interno
                    }
                  }
                  
                  // MÉTODO 2: Verificar se invoiceUrl contém payment.id
                  if (!subscriptionIdFromPayment && payment.invoiceUrl && subVal.paymentUrl && payment.invoiceUrl.includes(subVal.paymentUrl.split('?')[0])) {
                    subscriptionIdFromPayment = subVal.asaasSubscriptionId;
                    console.log('✅ Assinatura encontrada pela invoiceUrl:', subscriptionIdFromPayment);
                    break; // Sair do loop interno
                  }
                  
                  // MÉTODO 3: Verificar pelo externalReference do payment (formato: subscription_{userId}_{planId})
                  if (!subscriptionIdFromPayment && payment.externalReference && payment.externalReference.startsWith('subscription_')) {
                    const refParts = payment.externalReference.split('_');
                    if (refParts.length >= 3) {
                      const refUserId = refParts[1];
                      const refPlanId = refParts[2];
                      // Verificar se userId e planId correspondem
                      if (userId === refUserId && subVal.planId === refPlanId) {
                        subscriptionIdFromPayment = subVal.asaasSubscriptionId;
                        console.log('✅ Assinatura encontrada pelo externalReference:', subscriptionIdFromPayment);
                        break; // Sair do loop interno
                      }
                    }
                  }
                  
                  // MÉTODO 4: Se subscription tem lastPayment ou invoiceUrl relacionada, verificar se corresponde
                  if (!subscriptionIdFromPayment && subVal.lastPayment === payment.id) {
                    subscriptionIdFromPayment = subVal.asaasSubscriptionId;
                    console.log('✅ Assinatura encontrada pelo lastPayment:', subscriptionIdFromPayment);
                    break; // Sair do loop interno
                  }
                }
              }
              
              if (subscriptionIdFromPayment) {
                break; // Sair do loop externo se encontrou
              }
            }
          }
      }
      
      if (!subscriptionIdFromPayment) {
        console.log('❌ Não foi possível encontrar a assinatura relacionada ao pagamento');
        console.log('   Tentando busca alternativa por payment ID em todas as subscriptions...');
      }
    }
    
    if (subscriptionIdFromPayment) {
        try {
          console.log('💎 Pagamento relacionado a assinatura detectado!');
          console.log('   Subscription ID:', subscriptionIdFromPayment);
          console.log('   Event:', event);
          console.log('   Payment Status:', payment.status);
          console.log('   Payment Date:', payment.paymentDate);
          console.log('   Confirmed Date:', payment.confirmedDate);
          
          // CRÍTICO: Verificar se o pagamento foi REALMENTE confirmado
          // Só aceitar PAYMENT_RECEIVED ou PAYMENT_CONFIRMED
          // NÃO aceitar PAYMENT_CREATED ou PAYMENT_UPDATED sem confirmação
          const isPaymentConfirmed = 
            (event === 'PAYMENT_RECEIVED' || event === 'PAYMENT_CONFIRMED') &&
            (payment.status === 'RECEIVED' || payment.status === 'CONFIRMED' || payment.status === 'RECEIVED_IN_CASH' || payment.paymentDate || payment.confirmedDate);
          
          if (!isPaymentConfirmed) {
            console.log('⏳ Pagamento ainda não confirmado. Status:', payment.status, 'Event:', event);
            console.log('   Aguardando confirmação real do pagamento...');
            return res.json({ received: true, processed: false, reason: 'Pagamento ainda não confirmado' });
          }
          
          console.log('✅ Pagamento CONFIRMADO! Processando ativação do plano...');
          
          // Buscar assinatura pelo ID do Asaas
          const subscriptionsSnapshot = await db.ref('subscriptions').once('value');
          let subUserId = null;
          let subKey = null;
          
          if (subscriptionsSnapshot.exists()) {
            subscriptionsSnapshot.forEach((userSubs) => {
              userSubs.forEach((sub) => {
                if (sub.val().asaasSubscriptionId === subscriptionIdFromPayment) {
                  subUserId = userSubs.key;
                  subKey = sub.key;
                }
              });
            });
          }
          
          if (subUserId && subKey) {
            console.log(`✅ Assinatura encontrada para usuário: ${subUserId}`);
            console.log(`   Subscription Key: ${subKey}`);
            console.log(`   Asaas Subscription ID: ${subscriptionIdFromPayment}`);
            
            // Buscar dados da assinatura e do plano
            const subDataRef = db.ref(`subscriptions/${subUserId}/${subKey}`);
            const subDataSnapshot = await subDataRef.once('value');
            
            if (!subDataSnapshot.exists()) {
              console.log('⚠️ Dados da assinatura não encontrados no Firebase');
              console.log(`   Caminho: subscriptions/${subUserId}/${subKey}`);
              return res.json({ received: true, processed: true, type: 'subscription_payment', note: 'Assinatura não encontrada' });
            }
            
            const subData = subDataSnapshot.val();
            console.log('📋 Dados da assinatura encontrados:');
            console.log('   PlanId:', subData.planId);
            console.log('   PlanName:', subData.planName);
            console.log('   Status atual:', subData.status);
            const cycle = subData.cycle || 'MONTHLY';
          
          // Buscar dados completos do plano para verificar se é trial
          const planRef = db.ref(`plans/${subData.planId}`);
          const planSnapshot = await planRef.once('value');
          const planData = planSnapshot.exists() ? planSnapshot.val() : null;
          
            // Calcular nextDueDate baseado no tipo de plano
            let nextDueDate;
            if (planData?.isTrialPlan) {
              // Para planos de teste, calcular baseado em horas e minutos
              const hours = planData.trialDurationHours || 0;
              const minutes = planData.trialDurationMinutes || 30;
              const totalMilliseconds = (hours * 60 * 60 * 1000) + (minutes * 60 * 1000);
              const expirationDate = new Date(Date.now() + totalMilliseconds);
              nextDueDate = expirationDate.toISOString();
            } else {
              // Para planos normais, usar cálculo mensal/anual
              const days = cycle === 'YEARLY' ? 365 : 30;
              nextDueDate = new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
            }
            
            // Atualizar assinatura
            // Usar paymentDate do Asaas se disponível, caso contrário usar a data/hora atual
            // O paymentDate do Asaas é mais confiável pois representa quando o pagamento foi realmente processado
            const paymentDate = payment.paymentDate || payment.confirmedDate || payment.dateCreated || new Date().toISOString();
            
            console.log('📅 Datas de pagamento disponíveis:');
            console.log('   payment.paymentDate:', payment.paymentDate);
            console.log('   payment.confirmedDate:', payment.confirmedDate);
            console.log('   payment.dateCreated:', payment.dateCreated);
            console.log('   Usando:', paymentDate);
            
            console.log('📝 Atualizando assinatura no Firebase...');
            await subDataRef.update({
              lastPayment: payment.id,
              lastPaymentDate: paymentDate,
              nextDueDate: nextDueDate,
              status: 'ACTIVE',
              updatedAt: new Date().toISOString()
            });
            console.log('✅ Assinatura atualizada no Firebase');
            
            // Buscar plano para ativar o usuário
            console.log(`🔍 Verificando activePlan para usuário: ${subUserId}`);
            const activePlanRef = db.ref(`users/data/${subUserId}/activePlan`);
            const activePlanSnapshot = await activePlanRef.once('value');
            
            if (activePlanSnapshot.exists()) {
              // Atualizar plano existente - IMPORTANTE: sempre atualizar com dados do novo plano pago
              const existingPlan = activePlanSnapshot.val();
              console.log('📋 ActivePlan existente encontrado:');
              console.log('   PlanId atual:', existingPlan.planId);
              console.log('   PlanName atual:', existingPlan.planName);
              console.log('   Novo PlanId:', subData.planId);
              console.log('   Novo PlanName:', planData?.name || subData.planName);
              
              const updateData = {
                planId: subData.planId, // Garantir que o planId corresponde ao plano pago
                planName: planData?.name || subData.planName,
                subscriptionId: subKey,
                asaasSubscriptionId: subData.asaasSubscriptionId,
                nextDueDate: nextDueDate,
                isTrialPlan: planData?.isTrialPlan || false,
                trialDurationHours: planData?.trialDurationHours || null,
                trialDurationMinutes: planData?.trialDurationMinutes || null,
                allowedFeatures: planData?.allowedFeatures || [],
                limits: subData.limits || {},
                updatedAt: new Date().toISOString()
              };
              
              console.log('📝 Atualizando activePlan existente...');
              await activePlanRef.update(updateData);
              console.log(`✅ Plano existente atualizado com novo plano pago! Plano: ${planData?.name || subData.planName}, Próxima cobrança: ${nextDueDate}`);
            } else {
              // Criar activePlan pela primeira vez (primeira cobrança confirmada)
              console.log('📝 Criando activePlan pela primeira vez...');
              const newPlanData = {
                planId: subData.planId,
                planName: planData?.name || subData.planName,
                subscriptionId: subKey,
                asaasSubscriptionId: subData.asaasSubscriptionId,
                startedAt: new Date().toISOString(),
                nextDueDate: nextDueDate,
                isTrialPlan: planData?.isTrialPlan || false,
                trialDurationHours: planData?.trialDurationHours || null,
                trialDurationMinutes: planData?.trialDurationMinutes || null,
                allowedFeatures: planData?.allowedFeatures || [],
                limits: subData.limits || {},
                updatedAt: new Date().toISOString()
              };
              
              console.log('📋 Dados do activePlan que serão criados:');
              console.log(JSON.stringify(newPlanData, null, 2));
              
              await activePlanRef.set(newPlanData);
              console.log(`✅ Plano ativado pela primeira vez! Próxima cobrança: ${nextDueDate}`);
            }
            
            console.log(`✅ Assinatura renovada! Status: ACTIVE`);
            console.log(`✅ ActivePlan criado/atualizado com sucesso para usuário: ${subUserId}`);
            
            return res.json({ received: true, processed: true, type: 'subscription_payment' });
          } else {
            console.log('⚠️ Assinatura não encontrada no Firebase após encontrar subscriptionId');
            console.log(`   Procurando subscriptionId: ${subscriptionIdFromPayment}`);
            console.log(`   Verificando todas as subscriptions...`);
            
            // Listar todas as subscriptions para debug
            if (subscriptionsSnapshot.exists()) {
              subscriptionsSnapshot.forEach((userSubs) => {
                userSubs.forEach((sub) => {
                  const subVal = sub.val();
                  console.log(`   - User: ${userSubs.key}, Key: ${sub.key}, AsaasId: ${subVal.asaasSubscriptionId}`);
                });
              });
            }
            
            return res.json({ received: true, processed: false, type: 'subscription_payment', reason: 'Subscription não encontrada no Firebase' });
          }
        } catch (error) {
          console.error('❌ ERRO ao processar pagamento de assinatura:', error);
          console.error('   Stack:', error.stack);
          console.error('   Payment ID:', payment.id);
          console.error('   Subscription ID:', subscriptionIdFromPayment);
          return res.json({ received: true, processed: false, type: 'subscription_payment', error: error.message });
        }
      } else {
        console.log('⚠️ Pagamento não relacionado a assinatura ou subscriptionId não encontrado');
      console.log('   payment.subscription:', payment.subscription);
      console.log('   payment.externalReference:', payment.externalReference);
      console.log('   Continuando processamento como pagamento normal de pedido...');
    }
    
    // Buscar pedido pelo externalReference (código original)
    const ordersSnapshot = await db.ref('orders').once('value');
    let userId, orderId, orderData;
    
    if (ordersSnapshot.exists()) {
      ordersSnapshot.forEach((userOrders) => {
        userOrders.forEach((order) => {
          if (order.val().chargeId === payment.id) {
            userId = userOrders.key;
            orderId = order.key;
            orderData = order.val();
          }
        });
      });
    }
    
    if (!userId || !orderId) {
      console.log('⚠️ Pedido não encontrado para chargeId:', payment.id);
      return res.json({ received: true });
    }
    
    // Atualizar status do pedido
    const newStatus = {
      'PAYMENT_RECEIVED': 'paid',
      'PAYMENT_CONFIRMED': 'paid',
      'PAYMENT_OVERDUE': 'overdue',
      'PAYMENT_DELETED': 'cancelled'
    }[event] || 'pending';
    
    await db.ref(`orders/${userId}/${orderId}`).update({
      status: newStatus,
      updatedAt: new Date().toISOString(),
      paymentData: payment
    });

    if (event === 'PAYMENT_RECEIVED' || event === 'PAYMENT_CONFIRMED') {
      const paidSnap = await db.ref(`orders/${userId}/${orderId}`).once('value');
      await deliverTvLoginsForPaidOrder(userId, orderId, paidSnap.val() || orderData);
    }
    
    console.log(`✅ Pedido ${orderId} atualizado para status: ${newStatus}`);
    
    // Se pagamento foi confirmado, enviar mensagem no WhatsApp
    // NOTA: A emissão de nota fiscal agora só acontece quando o cliente solicitar e fornecer o endereço
    if (event === 'PAYMENT_RECEIVED' || event === 'PAYMENT_CONFIRMED') {
      const client = activeClients.get(userId);
      
      console.log('📱 Verificando envio de confirmação:');
      console.log('   - Cliente WPPConnect existe?', !!client);
      console.log('   - Telefone do cliente:', orderData.customer?.phone);
      console.log('   - UserID:', userId);
      
      if (client && orderData.customer.phone) {
        const successMessage = `✅ *Pagamento Confirmado!*\n\n` +
          `Pedido #${orderId.substring(0, 8)}\n` +
          `Valor: R$ ${payment.value.toFixed(2)}\n\n` +
          `Obrigado pela sua compra! 🎉\n` +
          `Em breve você receberá mais informações sobre a entrega.`;
        
        console.log('📤 Tentando enviar mensagem de confirmação...');
        console.log('   Para:', orderData.customer.phone);
        console.log('   Tamanho da mensagem:', successMessage.length, 'caracteres');
        
        try {
          const sendResult = await client.sendText(orderData.customer.phone, successMessage);
          console.log('✅ Mensagem de confirmação enviada');
          console.log('   Resultado:', sendResult);
          
          const sanitizedNumber = sanitizePhoneNumber(orderData.customer.phone);
          
          // Salvar mensagem no histórico
          const confirmMsgRef = conversationMessagesRef(userId, sanitizedNumber).push();
          await confirmMsgRef.set({
            from: 'system',
            to: orderData.customer.phone,
            body: successMessage,
            timestamp: new Date().toISOString(),
            type: 'payment_confirmation',
            isFromMe: true,
            orderId: orderId
          });
          
          // Marcar que o pagamento foi confirmado
          await db.ref(`orders/${userId}/${orderId}`).update({
            paymentConfirmedAt: new Date().toISOString()
          });
          
          // 📄 Pergunta automática sobre NF só com assistant_settings.invoiceChatFlowEnabled === true
          let paymentInvoiceChatEnabled = false;
          try {
            const payAsSnap = await db.ref(`users/data/${userId}/assistant_settings`).once('value');
            paymentInvoiceChatEnabled = payAsSnap.val()?.invoiceChatFlowEnabled === true;
          } catch {
            paymentInvoiceChatEnabled = false;
          }

          if (paymentInvoiceChatEnabled) {
            console.log('📄 Enviando informação NF/comprovante (e-mail) após pagamento...');
            await new Promise((resolve) => setTimeout(resolve, 2000));

            const invoiceInfoMsg = INVOICE_COMPROVANTE_REDIRECT_MESSAGE;
            console.log('📤 Tentando enviar mensagem NF/comprovante...');
            console.log('   Para:', orderData.customer.phone);

            try {
              const invoiceSendResult = await client.sendText(orderData.customer.phone, invoiceInfoMsg);
              console.log('✅ Mensagem NF/comprovante enviada automaticamente');
              console.log('   Resultado:', invoiceSendResult);

              const invoiceQuestionRef = conversationMessagesRef(userId, sanitizedNumber).push();
              await invoiceQuestionRef.set({
                from: 'system',
                to: orderData.customer.phone,
                body: invoiceInfoMsg,
                timestamp: new Date().toISOString(),
                type: 'invoice_comprovante_email_info',
                isFromMe: true,
                orderId: orderId
              });

              await db.ref(`orders/${userId}/${orderId}`).update({
                invoiceQuestionAsked: true,
                invoiceQuestionAskedAt: new Date().toISOString()
              });
            } catch (invoiceError) {
              console.error('❌ Erro ao enviar mensagem NF/comprovante:', invoiceError);
              console.error('   Tipo:', invoiceError.constructor.name);
              console.error('   Mensagem:', invoiceError.message);
              console.error('   Stack:', invoiceError.stack);
            }
          } else {
            console.log('📄 Pergunta automática sobre nota fiscal omitida (invoiceChatFlowEnabled != true)');
          }
          
        } catch (error) {
          console.error('❌ Erro ao enviar mensagem de confirmação:', error);
          console.error('   Tipo:', error.constructor.name);
          console.error('   Mensagem:', error.message);
          console.error('   Stack:', error.stack);
        }
      } else {
        console.log('⚠️ Não foi possível enviar mensagens:');
        console.log('   - Cliente existe?', !!client);
        console.log('   - Telefone existe?', !!orderData.customer?.phone);
      }
    }
    
    res.json({ received: true });
    
  } catch (error) {
    console.error('❌ Erro no webhook Asaas:', error);
    res.status(500).json({ error: error.message });
  }
});
} else {
  app.post('/api/asaas/webhook', async (req, res) => {
    return res.status(410).json({
      success: false,
      error: 'Webhook Asaas desabilitado. Use apenas Stripe.'
    });
  });
}

// ============================================
// ENDPOINTS DE DADOS DO CLIENTE
// ============================================

// Salvar dados do cliente coletados via WhatsApp
app.post('/api/customer-data/save', async (req, res) => {
  try {
    const { userId, phone, data } = req.body;

    if (!userId || !phone || !data) {
      return res.status(400).json({ error: 'userId, phone e data são obrigatórios' });
    }

    console.log(`💾 Salvando dados do cliente: ${phone}`);

    const key = customerDataKeyFromChatKey(phone);
    const r = db.ref(`customerData/${userId}/${key}`);
    const prevSnap = await r.once('value');
    const prev = prevSnap.val() || {};
    const merged = {
      ...prev,
      ...data,
      phone: phone,
      updatedAt: new Date().toISOString()
    };
    if (!merged.createdAt) {
      merged.createdAt = prev.createdAt || new Date().toISOString();
    }
    await r.set(merged);

    console.log('✅ Dados do cliente salvos com sucesso');
    res.json({ success: true, message: 'Dados salvos com sucesso' });

  } catch (error) {
    console.error('❌ Erro ao salvar dados do cliente:', error);
    res.status(500).json({ error: error.message });
  }
});

// Buscar dados do cliente
app.get('/api/customer-data/get/:userId/:phone', async (req, res) => {
  try {
    const { userId, phone } = req.params;
    
    console.log(`🔍 Buscando dados do cliente: ${phone}`);

    const key = customerDataKeyFromChatKey(phone);
    const snapshot = await db.ref(`customerData/${userId}/${key}`).once('value');

    if (snapshot.exists()) {
      console.log('✅ Dados do cliente encontrados');
      res.json({ success: true, data: snapshot.val() });
    } else {
      console.log('⚠️ Dados do cliente não encontrados');
      res.json({ success: false, data: null });
    }

  } catch (error) {
    console.error('❌ Erro ao buscar dados do cliente:', error);
    res.status(500).json({ error: error.message });
  }
});

// ============================================
// ENDPOINTS DE CONFIGURAÇÕES FISCAIS
// ============================================

// Salvar configurações fiscais para emissão de NF
app.post('/api/fiscal-config/save', async (req, res) => {
  try {
    const { userId, config } = req.body;

    if (!userId || !config) {
      return res.status(400).json({ error: 'userId e config são obrigatórios' });
    }

    console.log('💾 Salvando configurações fiscais para userId:', userId);

    const fiscalConfigRef = db.ref(`users/data/${userId}/fiscal_config`);
    await fiscalConfigRef.set({
      ...config,
      updatedAt: new Date().toISOString()
    });

    console.log('✅ Configurações fiscais salvas com sucesso');
    res.json({ success: true, message: 'Configurações fiscais salvas com sucesso' });

  } catch (error) {
    console.error('❌ Erro ao salvar configurações fiscais:', error);
    res.status(500).json({ error: error.message });
  }
});

// Buscar configurações fiscais
app.get('/api/fiscal-config/get/:userId', async (req, res) => {
  try {
    const { userId } = req.params;

    console.log('🔍 Buscando configurações fiscais para userId:', userId);

    const fiscalConfigRef = db.ref(`users/data/${userId}/fiscal_config`);
    const snapshot = await fiscalConfigRef.once('value');

    if (snapshot.exists()) {
      console.log('✅ Configurações fiscais encontradas');
      res.json({ success: true, data: snapshot.val() });
    } else {
      console.log('⚠️ Configurações fiscais não encontradas, usando padrão');
      res.json({
        success: true,
        data: {
          enabled: false,
          issRate: 0,
          retainIss: false,
          cofinsRate: 0,
          csllRate: 0,
          inssRate: 0,
          irRate: 0,
          pisRate: 0,
          deductions: 0,
          observations: ''
        }
      });
    }

  } catch (error) {
    console.error('❌ Erro ao buscar configurações fiscais:', error);
    res.status(500).json({ error: error.message });
  }
});

// Buscar notas fiscais emitidas
app.get('/api/invoices/list/:userId', async (req, res) => {
  try {
    const { userId } = req.params;

    console.log('🔍 Buscando notas fiscais para userId:', userId);

    const invoicesRef = db.ref(`invoices/${userId}`);
    const snapshot = await invoicesRef.once('value');

    if (snapshot.exists()) {
      const invoices = [];
      snapshot.forEach((childSnapshot) => {
        const invoice = childSnapshot.val();
        if (!childSnapshot.key.endsWith('_error')) { // Ignorar logs de erro
          invoices.push({
            id: childSnapshot.key,
            ...invoice
          });
        }
      });

      console.log(`✅ ${invoices.length} nota(s) fiscal(is) encontrada(s)`);
      res.json({ success: true, invoices });
    } else {
      console.log('⚠️ Nenhuma nota fiscal encontrada');
      res.json({ success: true, invoices: [] });
    }

  } catch (error) {
    console.error('❌ Erro ao buscar notas fiscais:', error);
    res.status(500).json({ error: error.message });
  }
});

// ============================================
// FLOW BUILDER - Configuração Visual de Fluxo
// ============================================

/**
 * GET /api/ai-config/:userId
 * Buscar configuração de IA (incluindo flow steps)
 */
app.get('/api/ai-config/:userId', async (req, res) => {
  try {
    const { userId } = req.params;
    
    console.log('📖 [FlowBuilder] Buscando configuração para userId:', userId);
    
    const configRef = db.ref(`users/data/${userId}/ai_config`);
    const snapshot = await configRef.once('value');
    const config = snapshot.val();

    if (!config) {
      console.log('⚠️ [FlowBuilder] Configuração não encontrada, retornando padrão');
      return res.json({
        success: true,
        config: {
          flowSteps: [],
          systemPrompt: 'Você é um assistente virtual prestativo.',
          model: 'gpt-4',
          welcomeMessage: 'Olá! Como posso ajudar?',
          enabledFeatures: []
        }
      });
    }

    console.log('✅ [FlowBuilder] Configuração encontrada');

    res.json({
      success: true,
      config: {
        flowSteps: config.flowSteps || [],
        systemPrompt: config.systemPrompt || '',
        model: config.model || 'gpt-4',
        welcomeMessage: config.welcomeMessage || '',
        enabledFeatures: config.enabledFeatures || []
      }
    });

  } catch (error) {
    console.error('❌ [FlowBuilder] Erro ao buscar configuração:', error);
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

/**
 * PUT /api/ai-config/:userId
 * Salvar configuração de IA (incluindo flow steps)
 */
app.put('/api/ai-config/:userId', async (req, res) => {
  try {
    const { userId } = req.params;
    const { flowSteps, systemPrompt } = req.body;

    console.log('💾 [FlowBuilder] Salvando configuração para userId:', userId);

    if (!userId) {
      return res.status(400).json({
        success: false,
        error: 'userId é obrigatório'
      });
    }

    const configData = {
      updatedAt: new Date().toISOString()
    };

    if (flowSteps !== undefined) {
      configData.flowSteps = flowSteps;
    }

    if (systemPrompt !== undefined) {
      configData.systemPrompt = systemPrompt;
    }

    const configRef = db.ref(`users/data/${userId}/ai_config`);
    await configRef.update(configData);

    console.log('✅ [FlowBuilder] Configuração salva com sucesso');

    res.json({
      success: true,
      message: 'Configuração salva com sucesso'
    });

  } catch (error) {
    console.error('❌ [FlowBuilder] Erro ao salvar configuração:', error);
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

/**
 * POST /api/generate-flow
 * Gerar template de fluxo usando IA
 */
app.post('/api/generate-flow', async (req, res) => {
  try {
    const { description } = req.body;

    console.log('🤖 [AI Generator] Recebida solicitação para gerar fluxo');
    console.log('📝 [AI Generator] Descrição:', description);

    if (!description || description.trim().length === 0) {
      return res.status(400).json({
        success: false,
        error: 'Descrição é obrigatória'
      });
    }

    // Prompt para a IA gerar o template
    const systemPrompt = `Você é um especialista em criar fluxos de atendimento para agentes de IA.

Sua tarefa é analisar a descrição do usuário e gerar um fluxo de atendimento estruturado em passos.

TIPOS DE AÇÃO DISPONÍVEIS:
- greeting: Cumprimentar o cliente
- ask_info: Perguntar informações ao cliente
- collect_data: Coletar dados e salvar no CRM (use quando a descrição mencionar salvar clientes no CRM)
- show_catalog: Mostrar produtos ou serviços
- process_order: Processar pedido do cliente
- request_payment: Solicitar pagamento
- send_confirmation: Enviar confirmação
- ask_invoice: Perguntar sobre nota fiscal
- collect_address: Coletar endereço
- free_text: Texto livre personalizado
- custom: Ação personalizada

Você DEVE retornar APENAS um JSON válido no seguinte formato (sem markdown, sem explicações):

{
  "name": "Nome do Template",
  "description": "Breve descrição",
  "steps": [
    {
      "type": "greeting",
      "title": "Título do Passo",
      "description": "Descrição detalhada do que fazer",
      "condition": ""
    }
  ]
}

IMPORTANTE:
- Crie entre 4 e 8 passos
- Sempre inclua o passo "greeting" como o PRIMEIRO
- No passo "greeting", escreva uma saudação clara e objetiva
- Se houver pagamento, o link deve ser enviado no WhatsApp, nunca por email
- Seja específico nas descrições
- Use os tipos corretos de ação
- Retorne APENAS o JSON, sem texto adicional`;

    const userPrompt = `Crie um fluxo de atendimento para: ${description}`;

    // Chamar a IA (OpenAI)
    const openaiApiKey = process.env.OPENAI_API_KEY;
    
    if (!openaiApiKey) {
      console.error('❌ [AI Generator] OPENAI_API_KEY não configurada');
      return res.status(500).json({
        success: false,
        error: 'Chave da OpenAI não configurada. Configure OPENAI_API_KEY nas variáveis de ambiente.'
      });
    }

    const openaiResponse = await axios.post(
      'https://api.openai.com/v1/chat/completions',
      {
        model: 'gpt-4-turbo-preview',
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt }
        ],
        temperature: 0.7,
        max_tokens: 2000,
        response_format: { type: "json_object" }
      },
      {
        headers: {
          'Authorization': `Bearer ${openaiApiKey}`,
          'Content-Type': 'application/json'
        }
      }
    );

    const aiResponse = openaiResponse.data.choices[0].message.content;
    console.log('🤖 [AI Generator] Resposta da IA:', aiResponse);

    // Parse do JSON
    let template;
    try {
      template = JSON.parse(aiResponse);
    } catch (parseError) {
      console.error('❌ [AI Generator] Erro ao fazer parse do JSON:', parseError);
      return res.status(500).json({
        success: false,
        error: 'Erro ao processar resposta da IA'
      });
    }

    // Garantir que os steps tenham IDs únicos
    if (template.steps) {
      template.steps = template.steps.map((step, index) => ({
        ...step,
        id: Date.now() + index,
        condition: step.condition || ''
      }));
      
      // Se a descrição mencionar salvamento no CRM, adicionar ou atualizar passo collect_data
      const descriptionLower = description.toLowerCase();
      if (descriptionLower.includes('salvar') && (descriptionLower.includes('crm') || descriptionLower.includes('cliente'))) {
        // Verificar se já existe um passo collect_data
        const hasCollectData = template.steps.some(step => step.type === 'collect_data');
        
        if (!hasCollectData) {
          // Adicionar passo de coleta de dados com salvamento no CRM
          const crmStep = {
            id: Date.now() + template.steps.length,
            type: 'collect_data',
            title: 'Salvar Cliente no CRM',
            description: 'Coletar e salvar automaticamente os dados do cliente no CRM (Nome, Telefone, Produto/Serviço de interesse)',
            condition: '',
            crmAutoSave: true,
            crmFields: ['name', 'phone', 'product']
          };
          
          // Inserir após o passo de cumprimento (se houver) ou no início
          const greetingIndex = template.steps.findIndex(step => step.type === 'greeting');
          if (greetingIndex >= 0) {
            template.steps.splice(greetingIndex + 1, 0, crmStep);
          } else {
            template.steps.unshift(crmStep);
          }
        } else {
          // Atualizar passo existente para incluir salvamento no CRM
          const collectDataStep = template.steps.find(step => step.type === 'collect_data');
          if (collectDataStep) {
            collectDataStep.crmAutoSave = true;
            collectDataStep.crmFields = collectDataStep.crmFields || ['name', 'phone', 'product'];
            collectDataStep.title = collectDataStep.title || 'Salvar Cliente no CRM';
            collectDataStep.description = collectDataStep.description || 'Coletar e salvar automaticamente os dados do cliente no CRM';
          }
        }
      }
    }

    console.log('✅ [AI Generator] Template gerado com sucesso');
    console.log('📊 [AI Generator] Steps:', template.steps?.length || 0);

    res.json({
      success: true,
      template: template
    });

  } catch (error) {
    console.error('❌ [AI Generator] Erro:', error.message);
    
    // Tratamento específico para erros da OpenAI
    if (error.response?.data) {
      console.error('📄 [AI Generator] Detalhes:', error.response.data);
    }

    res.status(500).json({
      success: false,
      error: error.message || 'Erro ao gerar template com IA'
    });
  }
});

/**
 * POST /api/test-prompt
 * Testar prompt rapidamente com uma mensagem
 */
app.post('/api/test-prompt', async (req, res) => {
  try {
    const { systemPrompt, userMessage } = req.body;

    console.log('🧪 [Teste Rápido] Recebida solicitação de teste');
    console.log('   - Prompt length:', systemPrompt?.length || 0);
    console.log('   - Message length:', userMessage?.length || 0);

    if (!systemPrompt || !userMessage) {
      return res.status(400).json({
        error: 'systemPrompt e userMessage são obrigatórios'
      });
    }

    // Buscar API Key do ambiente ou usar a padrão
    const apiKey = process.env.OPENAI_API_KEY;

    if (!apiKey) {
      return res.status(400).json({
        error: 'OPENAI_API_KEY não configurada no servidor'
      });
    }

    // Chamar OpenAI API
    const openaiResponse = await axios.post('https://api.openai.com/v1/chat/completions', {
      model: DEFAULT_OPENAI_ASSISTANT_MODEL,
      messages: [
        {
          role: 'system',
          content: systemPrompt
        },
        {
          role: 'user',
          content: userMessage
        }
      ],
      temperature: 0.7,
      max_tokens: 1024
    }, {
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      }
    });

    const aiResponse = openaiResponse.data.choices[0].message.content;

    console.log('✅ [Teste Rápido] Resposta gerada com sucesso');

    res.json({
      response: aiResponse
    });

  } catch (error) {
    console.error('❌ [Teste Rápido] Erro:', error.message);
    
    res.status(500).json({
      error: error.response?.data?.error?.message || error.message
    });
  }
});

/**
 * POST /api/improve-prompt
 * Melhorar prompt usando IA baseado em feedback do usuário
 */
app.post('/api/improve-prompt', async (req, res) => {
  try {
    const { currentPrompt, improvements } = req.body;

    console.log('✨ [Melhorador] Recebida solicitação de melhoria');
    console.log('   - Prompt length:', currentPrompt?.length || 0);
    console.log('   - Improvements length:', improvements?.length || 0);

    if (!currentPrompt || !improvements) {
      return res.status(400).json({
        error: 'currentPrompt e improvements são obrigatórios'
      });
    }

    // Buscar API Key do ambiente
    const apiKey = process.env.OPENAI_API_KEY;

    if (!apiKey) {
      return res.status(400).json({
        error: 'OPENAI_API_KEY não configurada no servidor'
      });
    }

    // Prompt para a IA melhorar o prompt
    const improvementSystemPrompt = `Você é um especialista em criar e melhorar prompts para agentes de IA conversacionais.

Sua tarefa é analisar o prompt atual e as melhorias solicitadas pelo usuário, e retornar um prompt aprimorado que integre perfeitamente todas as melhorias desejadas.

IMPORTANTE:
- Mantenha toda a estrutura e conteúdo original do prompt
- Adicione as melhorias de forma natural e integrada
- Não remova nenhuma funcionalidade existente
- Seja específico e claro nas adições
- Retorne APENAS o prompt melhorado, sem explicações adicionais`;

    // Chamar OpenAI API
    const openaiResponse = await axios.post('https://api.openai.com/v1/chat/completions', {
      model: 'gpt-4',
      messages: [
        {
          role: 'system',
          content: improvementSystemPrompt
        },
        {
          role: 'user',
          content: `PROMPT ATUAL:\n\n${currentPrompt}\n\n\nMELHORIAS SOLICITADAS PELO USUÁRIO:\n${improvements}\n\n\nPor favor, retorne o prompt melhorado abaixo:`
        }
      ],
      temperature: 0.7,
      max_tokens: 2000
    }, {
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      }
    });

    const improvedPrompt = openaiResponse.data.choices[0].message.content;

    console.log('✅ [Melhorador] Prompt melhorado com sucesso');

    res.json({
      improvedPrompt: improvedPrompt
    });

  } catch (error) {
    console.error('❌ [Melhorador] Erro:', error.message);
    
    res.status(500).json({
      error: error.response?.data?.error?.message || error.message
    });
  }
});

/**
 * POST /api/generate-demo-conversation
 * Gerar conversa demonstração completa baseada no prompt configurado
 */
app.post('/api/generate-demo-conversation', async (req, res) => {
  try {
    const { systemPrompt } = req.body;

    console.log('💬 [Demo] Gerando conversa demonstração');
    console.log('   - Prompt length:', systemPrompt?.length || 0);

    if (!systemPrompt) {
      return res.status(400).json({
        error: 'systemPrompt é obrigatório'
      });
    }

    // Buscar API Key do ambiente
    const apiKey = process.env.OPENAI_API_KEY;

    if (!apiKey) {
      return res.status(400).json({
        error: 'OPENAI_API_KEY não configurada no servidor'
      });
    }

    // Prompt para a IA gerar uma conversa demonstração completa
    const demoSystemPrompt = `Você é um especialista em criar conversas de demonstração para agentes de IA.

Sua tarefa é gerar uma conversa completa e realista entre um CLIENTE e um AGENTE DE IA, seguindo exatamente as instruções do prompt do agente.

REQUISITOS:
- Gere uma conversa natural e fluida
- Demonstre pelo menos 3-5 trocas de mensagens
- Comece com uma saudação do cliente
- Mostre diferentes aspectos do agente funcionando (ex: apresentação, atendimento, sugestões, etc)
- Termine de forma positiva (finalização de pedido, agendamento, ou esclarecimento)
- Retorne APENAS um JSON no formato:
{
  "conversation": [
    {"sender": "user", "text": "mensagem do cliente"},
    {"sender": "assistant", "text": "resposta do agente"},
    ...
  ]
}`;

    // Chamar OpenAI API para gerar a conversa
    const openaiResponse = await axios.post('https://api.openai.com/v1/chat/completions', {
      model: 'gpt-4',
      messages: [
        {
          role: 'system',
          content: demoSystemPrompt
        },
        {
          role: 'user',
          content: `PROMPT DO AGENTE:\n\n${systemPrompt}\n\n\nGere uma conversa de demonstração que mostre este agente em ação. Retorne APENAS o JSON no formato especificado.`
        }
      ],
      temperature: 0.8,
      max_tokens: 1500
    }, {
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      }
    });

    const responseContent = openaiResponse.data.choices[0].message.content;
    let demoData;
    
    try {
      // Tentar extrair JSON se vier com texto adicional
      const jsonMatch = responseContent.match(/\{[\s\S]*\}/);
      const jsonToParse = jsonMatch ? jsonMatch[0] : responseContent;
      demoData = JSON.parse(jsonToParse);
      
      // Validar estrutura
      if (!demoData.conversation || !Array.isArray(demoData.conversation)) {
        throw new Error('Estrutura de conversa inválida');
      }
    } catch (parseError) {
      console.error('❌ [Demo] Erro ao fazer parse do JSON:', parseError);
      console.error('   - Resposta recebida:', responseContent);
      return res.status(500).json({
        error: 'Erro ao processar resposta da IA: ' + parseError.message
      });
    }

    console.log('✅ [Demo] Conversa gerada com sucesso');
    console.log('   - Mensagens:', demoData.conversation?.length || 0);

    res.json({
      conversation: demoData.conversation || []
    });

  } catch (error) {
    console.error('❌ [Demo] Erro:', error.message);
    
    res.status(500).json({
      error: error.response?.data?.error?.message || error.message
    });
  }
});

// ============================================
// Notificações push (master) — relatório manual venda TV (CRM)
// ============================================
app.post('/api/notifications/report-tv-sold', async (req, res) => {
  try {
    const authHeader = req.headers.authorization || '';
    const m = authHeader.match(/^Bearer\s+(.+)$/i);
    if (!m) {
      return res.status(401).json({ ok: false, error: 'Token obrigatório' });
    }
    const decoded = await admin.auth().verifyIdToken(m[1].trim());
    const sellerUserId = req.body?.sellerUserId;
    if (!sellerUserId || decoded.uid !== sellerUserId) {
      return res.status(403).json({ ok: false, error: 'Sem permissão' });
    }
    await masterPush.notifyMastersTvLoginSold({
      sellerUserId,
      planName: req.body?.planName || '',
      planKey: req.body?.planKey || ''
    });
    return res.json({ ok: true });
  } catch (e) {
    console.warn('[PUSH] report-tv-sold:', e.message);
    return res.status(401).json({ ok: false, error: e.message || 'Falha na autenticação' });
  }
});

// ============================================
// INICIAR SERVIDOR
// ============================================

const PORT = process.env.PORT || 3001;

app.listen(PORT, '0.0.0.0', async () => {
  console.log('');
  console.log('='.repeat(50));
  console.log(`✅ Servidor WPPConnect + IA rodando!`);
  console.log(`📡 Porta: ${PORT}`);
  console.log(`🌐 URL: http://localhost:${PORT}`);
  console.log(`🔥 Firebase: ${process.env.FIREBASE_DATABASE_URL}`);
  console.log('='.repeat(50));
  console.log('');
  console.log('📝 Endpoints disponíveis:');
  console.log(`   GET  /                              - Status do servidor`);
  console.log(`   POST /api/sessions/create          - Criar sessão WhatsApp`);
  console.log(`   POST /api/sessions/disconnect      - Desconectar WhatsApp`);
  console.log(`   GET  /api/sessions/status/:userId  - Status da sessão`);
  console.log(`   POST /api/messages/send            - Enviar mensagem`);
  console.log(`   GET  /api/conversations/:userId    - Listar conversas`);
  console.log(`   GET  /p/:token                      - Link curto → checkout Stripe`);
  console.log('');
  if (process.env.RAILWAY_ENVIRONMENT || process.env.RAILWAY_SERVICE_NAME) {
    console.log(
      'ℹ️  [WHATSAPP] Hosting tipo Railway: mantenha 1 réplica no serviço que corre WPPConnect. ' +
        'Várias instâncias com o mesmo volume montado em WPP_TOKENS_BASE geram erro de perfil Chrome bloqueado.'
    );
    console.log(
      'ℹ️  [WHATSAPP] Se o lock persistir, o servidor apaga e recria chrome_profile_* (predefinido no Railway). ' +
        'Desativar: WPP_RESET_CHROME_PROFILE_ON_LOCK=false'
    );
    console.log('');
  }

  // Limpeza agressiva no deploy (desligada por padrão — evita QR a cada push)
  if (process.env.WHATSAPP_CLEANUP_SESSIONS_ON_DEPLOY === 'true') {
    console.log('');
    console.log('='.repeat(50));
    console.log('🧹 [CLEANUP] WHATSAPP_CLEANUP_SESSIONS_ON_DEPLOY=true — desconectando todas as sessões...');
    console.log('='.repeat(50));
    try {
      const sessionsSnapshot = await db.ref('whatsapp_sessions').once('value');
      const sessions = sessionsSnapshot.val();
      if (sessions) {
        for (const userId of Object.keys(sessions)) {
          console.log(`🔄 Desconectando: ${userId}`);
          await db.ref(`whatsapp_sessions/${userId}`).update({
            status: 'disconnected',
            qrCode: null,
            sessionToken: null,
            lastActivity: new Date().toISOString(),
            disconnectedAt: new Date().toISOString(),
            disconnectReason: 'deploy_cleanup'
          });
        }
        console.log(`✅ ${Object.keys(sessions).length} sessão(ões) marcadas como desconectadas`);
      }
    } catch (error) {
      console.error('❌ Erro ao limpar sessões:', error.message);
    }
    console.log('='.repeat(50));
  } else {
    console.log('');
    console.log('ℹ️  [WHATSAPP] Limpeza no deploy está DESLIGADA (padrão). Sessões não são resetadas ao reiniciar.');
    console.log('   Só desconecte pelo painel ou pelo telefone; para forçar limpeza em deploy, use WHATSAPP_CLEANUP_SESSIONS_ON_DEPLOY=true');
    console.log(`   📂 WPP_TOKENS_BASE=${getWppTokensBase()} (monte um volume Railway neste caminho para manter login entre deploys)`);
  }

  console.log(`📂 [WHATSAPP] Pasta de tokens: ${getWppTokensBase()}`);

  initTvLoginSoldPushWatchers().catch((e) =>
    console.warn('[PUSH] watchers tv_logins:', e.message)
  );

  // Recriar clientes em memória para quem estava conectado (tokens em WPP_TOKENS_BASE no disco)
  if (process.env.WHATSAPP_AUTO_RESTORE_ON_STARTUP !== 'false') {
    try {
      const sessionsSnapshot = await db.ref('whatsapp_sessions').once('value');
      const sessions = sessionsSnapshot.val();
      if (sessions) {
        const stagger = Math.max(2000, parseInt(process.env.WHATSAPP_RESTORE_STAGGER_MS || '4000', 10) || 4000);
        const toRestore = Object.keys(sessions).filter((uid) =>
          shouldRestoreWhatsAppSessionOnStartup(sessions[uid], uid)
        );
        if (toRestore.length > 0) {
          console.log('');
          console.log('='.repeat(50));
          console.log(`🔄 [WHATSAPP] Restaurando ${toRestore.length} sessão(ões) em background (intervalo ${stagger}ms)...`);
          console.log(`   📂 Tokens: ${getWppTokensBase()} (volume persistente = login mantido entre deploys)`);
          toRestore.forEach((uid) => {
            const st = sessions[uid]?.status;
            const tok = hasWppFileTokens(uid);
            console.log(`   → ${uid}: Firebase=${st}, tokensDisco=${tok ? 'sim' : 'não'}`);
          });
          console.log('='.repeat(50));
          toRestore.forEach((userId, idx) => {
            setTimeout(() => {
              console.log(`🚀 [WHATSAPP] Restaurando sessão: ${userId}`);
              createSession(userId).catch((err) => {
                console.error(`❌ [WHATSAPP] Falha ao restaurar ${userId}:`, err.message);
              });
            }, idx * stagger);
          });
        } else {
          console.log('ℹ️  [WHATSAPP] Nenhuma sessão com status "connected" para restaurar no startup.');
        }
      }
    } catch (e) {
      console.error('❌ [WHATSAPP] Erro ao agendar restauração:', e.message);
    }
  } else {
    console.log('ℹ️  [WHATSAPP] Auto-restore desligado (WHATSAPP_AUTO_RESTORE_ON_STARTUP=false)');
  }

  setInterval(() => {
    processPanelTestFollowUpQueueTick().catch((e) =>
      console.error('❌ [panel-followup] tick:', e.message)
    );
  }, 60_000);

  if (process.env.PANEL_BEARER_HEALTHCHECK !== 'false') {
    const phMs = panelBearerHealthIntervalMs();
    setTimeout(() => {
      tickPanelBearerHealthCheck().catch((e) => console.warn('[panel-health] primeira:', e.message));
    }, 90_000);
    setInterval(() => {
      tickPanelBearerHealthCheck().catch((e) => console.warn('[panel-health]', e.message));
    }, phMs);
    console.log(
      `📋 [panel-health] verificação do Bearer do painel a cada ${phMs / 60000} min (desligar: PANEL_BEARER_HEALTHCHECK=false)`
    );
  } else {
    console.log('ℹ️  [panel-health] verificação periódica do token DESLIGADA (PANEL_BEARER_HEALTHCHECK=false)');
  }

  if (process.env.PANEL_TOKEN_AUTO_REFRESH !== 'false') {
    const proactiveMs = parseInt(process.env.PANEL_TOKEN_PROACTIVE_INTERVAL_MS, 10) || 30 * 60 * 1000;
    setInterval(() => {
      panelService.tryProactivePanelTokenRefresh().catch((e) =>
        console.warn('[panel-api] refresh proativo:', e.message)
      );
    }, proactiveMs);
    console.log(
      `🔄 [panel-api] renovação proativa do token a cada ${proactiveMs / 60000} min (desligar: PANEL_TOKEN_AUTO_REFRESH=false)`
    );
  }

  console.log('');
});

// Tratamento de erros não capturados
process.on('unhandledRejection', (reason, promise) => {
  console.error('❌ [ERRO CRÍTICO] Unhandled Rejection:', reason);
  console.error('   Promise:', promise);
  console.error('   Stack:', reason?.stack);
  // NÃO CRASHAR - apenas logar
});

process.on('uncaughtException', (error) => {
  console.error('❌ [ERRO CRÍTICO] Uncaught Exception:', error);
  console.error('   Message:', error.message);
  console.error('   Stack:', error.stack);
  // NÃO CRASHAR - apenas logar
  // Em produção, idealmente deveríamos reiniciar o processo de forma controlada
});

process.on('SIGINT', async () => {
  console.log('\n🛑 Encerrando servidor...');
  for (const uid of [...wppHealthCheckIntervals.keys()]) {
    clearWppHealthCheck(uid);
  }
  for (const userId of [...activeClients.keys()]) {
    try {
      await forceCloseWhatsAppSession(userId);
      console.log(`✅ Sessão fechada: ${userId}`);
    } catch (error) {
      console.error(`❌ Erro ao fechar sessão ${userId}:`, error);
    }
  }
  
  process.exit(0);
});

// ============================================
// ENDPOINT: Enviar Email via AWS SES
// ============================================
app.post('/api/email/send', async (req, res) => {
  try {
    const { templateId, template, recipients, userId } = req.body;

    if (!template || !recipients || !userId) {
      return res.status(400).json({ 
        success: false, 
        error: 'Template, recipients e userId são obrigatórios' 
      });
    }

    if (!(await isRegisteredMasterUid(userId))) {
      return res.status(403).json({
        success: false,
        error: 'Apenas o utilizador master pode enviar emails.'
      });
    }

    if (!sesClient) {
      return res.status(500).json({ 
        success: false, 
        error: 'AWS SES não configurado. Configure AWS_ACCESS_KEY_ID e AWS_SECRET_ACCESS_KEY no backend.' 
      });
    }

    // Buscar lista de destinatários
    let recipientList = [];
    
    if (recipients === 'all') {
      // Buscar todos os usuários do Firebase
      const usersSnapshot = await db.ref('users/registered').once('value');
      if (usersSnapshot.exists()) {
        const usersData = usersSnapshot.val();
        recipientList = Object.values(usersData)
          .filter((u) => u && u.email)
          .map((u) => ({
            email: u.email,
            name: u.name || u.email,
            uid: u.uid
          }));
      }
    } else if (Array.isArray(recipients)) {
      // Os utilizadores ficam em users/registered/{pushId} com o campo uid,
      // não em users/registered/{uid}.
      const usersSnapshot = await db.ref('users/registered').once('value');
      const usersData = usersSnapshot.exists() ? usersSnapshot.val() : {};
      const wanted = new Set(recipients.map((id) => String(id)));
      for (const [key, userData] of Object.entries(usersData)) {
        if (!userData) continue;
        const uid = userData.uid || key;
        if (!wanted.has(String(uid)) && !wanted.has(String(key))) continue;
        if (!userData.email) continue;
        recipientList.push({
          email: userData.email,
          name: userData.name || userData.email,
          uid
        });
      }
    }

    if (recipientList.length === 0) {
      return res.status(400).json({ 
        success: false, 
        error: 'Nenhum destinatário encontrado' 
      });
    }

    // Buscar dados da empresa do master para variáveis
    let companyData = {};
    try {
      const companySnapshot = await db.ref(`users/data/${userId}/company_profile`).once('value');
      if (companySnapshot.exists()) {
        companyData = companySnapshot.val();
      }
    } catch (error) {
      console.error('Erro ao buscar dados da empresa:', error);
    }

    // Enviar emails
    let sentCount = 0;
    let failedCount = 0;
    const errors = [];

    for (const recipient of recipientList) {
      try {
        // Substituir variáveis no assunto e HTML
        let subject = template.subject || 'Sem assunto';
        let html = template.html || '';

        // Variáveis disponíveis
        const variables = {
          clientName: recipient.name || recipient.email.split('@')[0],
          clientEmail: recipient.email,
          companyName: companyData.companyName || 'Nossa Empresa'
        };

        // Substituir variáveis no assunto
        Object.keys(variables).forEach(key => {
          const regex = new RegExp(`{{${key}}}`, 'g');
          subject = subject.replace(regex, variables[key]);
        });

        // Substituir variáveis no HTML
        Object.keys(variables).forEach(key => {
          const regex = new RegExp(`{{${key}}}`, 'g');
          html = html.replace(regex, variables[key]);
        });

        // Enviar via AWS SES
        const fromEmail = process.env.AWS_SES_FROM_EMAIL || 'noreply@ia-agente.com';
        
        const command = new SendEmailCommand({
          Source: fromEmail,
          Destination: {
            ToAddresses: [recipient.email]
          },
          Message: {
            Subject: {
              Data: subject,
              Charset: 'UTF-8'
            },
            Body: {
              Html: {
                Data: html,
                Charset: 'UTF-8'
              }
            }
          }
        });

        await sesClient.send(command);
        sentCount++;

        // Salvar histórico no Firebase
        const sendRef = db.ref(`email_sends`).push();
        await sendRef.set({
          templateId: templateId,
          templateName: template.name,
          recipientEmail: recipient.email,
          recipientName: recipient.name,
          recipientUid: recipient.uid,
          status: 'sent',
          sentAt: new Date().toISOString(),
          sentBy: userId
        });

        console.log(`✅ Email enviado para: ${recipient.email}`);
      } catch (error) {
        console.error(`❌ Erro ao enviar para ${recipient.email}:`, error);
        failedCount++;
        errors.push({
          email: recipient.email,
          error: error.message
        });

        // Salvar histórico de falha
        const sendRef = db.ref(`email_sends`).push();
        await sendRef.set({
          templateId: templateId,
          templateName: template.name,
          recipientEmail: recipient.email,
          recipientName: recipient.name,
          recipientUid: recipient.uid,
          status: 'failed',
          error: error.message,
          sentAt: new Date().toISOString(),
          sentBy: userId
        });
      }
    }

    const allFailed = sentCount === 0;
    res.status(allFailed ? 502 : 200).json({
      success: !allFailed,
      sentCount: sentCount,
      failedCount: failedCount,
      total: recipientList.length,
      error: allFailed
        ? (errors[0]?.error || 'Nenhum email foi aceite pelo servidor de envio.')
        : undefined,
      errors: errors.length > 0 ? errors : undefined
    });

  } catch (error) {
    console.error('❌ Erro ao processar envio de email:', error);
    res.status(500).json({ 
      success: false, 
      error: error.message 
    });
  }
});

// Campanhas em massa (master) + tracking + SNS
registerEmailCampaignRoutes(app, { db, sesClient });

