import 'dotenv/config';
import express, { type Request, type Response, type NextFunction } from 'express';
import path from 'path';
import os from 'os';
import fs from 'fs';
import http from 'http';
import https from 'https';
import crypto from 'crypto';
import zlib from 'zlib';
import { EventEmitter } from 'events';
import WebSocket, { WebSocketServer } from 'ws';
import bcrypt from 'bcryptjs';
import {
  Client,
  Account,
  Users,
  TablesDB,
  TablesDBIndexType,
  ID,
  Query,
  Permission,
  Role
} from 'node-appwrite';
import {
  TEST_MIN_USD,
  MIN_DEPOSIT_USD,
  MIN_WITHDRAW_USD,
  MIN_SPOT_USD,
  MIN_LEVIER_USD,
  KYC_LEVEL2_WITHDRAW_THRESHOLD_USD,
  computeMinCoinForUsd,
  findCoinNetwork,
  formatMinCoinQty
} from './src/services/priceAggregator.ts';
import {
  executeBuy,
  executeSell,
  recordInstantSpotExchangePair,
  isHedgeTradeRecorded,
  getSeparatedTradesSnapshot,
  type SalomaWalletAdapter
} from './salomaExchange.ts';
import {
  getUserWalletAddresses,
  getUserAddressForChain,
  validateWalletAddressForChain
} from './walletAddresses.ts';
import {
  listUserPriceAlerts,
  createUserPriceAlert,
  updateUserPriceAlert,
  deleteUserPriceAlert,
  evaluatePriceAlertsForSymbol,
  type PriceAlert
} from './priceAlerts.ts';

const PORT = 3000;
const USD_TO_MGA = 4750;
const MIN_TRADE_AR = Math.round(MIN_LEVIER_USD * USD_TO_MGA);

function getEffectiveKycLevel(
  userRow?: Record<string, unknown> | null,
  authUser?: { emailVerification?: boolean } | null
): number {
  const dbLevel = Number(userRow?.kyc_level ?? 0) || 0;
  const isEmailVerified = Boolean(userRow?.email_verifie) || Boolean(authUser?.emailVerification);
  const isKyc2Validated = String(userRow?.kyc_statut || '').toLowerCase() === 'valide';
  return Math.max(dbLevel, isEmailVerified ? 1 : 0, isKyc2Validated ? 2 : 0);
}
const SALOMA_SPREAD_RATE = 0; // PRIX SALOMA = PRIX EXACT BYBIT / OKX / BINANCE (1:1 temps réel)
const BYBIT_HIDDEN_FEE_RATE = 0.001; // 0.1% Sponsor execution fee recovered inside Prix_Client = Prix_Bybit * (1 + Marge%)
const TRADE_AR_KEY = '_trade_ar';
const ADMIN_WALLET_USER_ID = '__SALOMA_ADMIN_WALLET__';
const ADMIN_WALLET_FALLBACK_FILE =
  process.env.VERCEL || process.env.VERCEL_ENV || process.env.AWS_LAMBDA_FUNCTION_NAME
    ? path.join(os.tmpdir(), '.saloma-admin-wallet.json')
    : path.resolve(process.cwd(), '.saloma-admin-wallet.json');
const APIS_CONFIG_FILE =
  process.env.VERCEL || process.env.VERCEL_ENV || process.env.AWS_LAMBDA_FUNCTION_NAME
    ? path.join(os.tmpdir(), '.saloma-apis.json')
    : path.resolve(process.cwd(), '.saloma-apis.json');
const TEST_TURNSTILE_SITE_KEY = '1x00000000000000000000AA';
const SESSION_SIGNING_SECRET =
  String(
    process.env.JWT_SECRET ||
      process.env.SESSION_SECRET ||
      process.env.SALOMA_SESSION_SECRET ||
      ''
  )
    .replace(/^['"]|['"]$/g, '')
    .trim() || crypto.randomBytes(32).toString('hex');

const SALOMA_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const SALOMA_PROACTIVE_REFRESH_WINDOW_MS = 24 * 60 * 60 * 1000;

interface BackendBybitSessionState {
  connected: boolean;
  usdtBalance: number;
  capitalAr: number;
  lastVerifiedAt: number;
  httpStatus?: number;
  retCode?: number;
  error?: string;
  isAuthFailure: boolean;
}

const backendBybitSession: BackendBybitSessionState = {
  connected: false,
  usdtBalance: 0,
  capitalAr: 0,
  lastVerifiedAt: 0,
  isAuthFailure: false
};

function signFallbackSessionToken(payload: {
  userId: string;
  email: string;
  name: string;
}): string {
  const body = Buffer.from(
    JSON.stringify({
      uid: payload.userId,
      email: payload.email,
      name: payload.name,
      exp: Date.now() + SALOMA_SESSION_TTL_MS
    }),
    'utf8'
  ).toString('base64url');
  const sig = crypto
    .createHmac('sha256', SESSION_SIGNING_SECRET)
    .update(body)
    .digest('base64url');
  return `saloma_sess.${body}.${sig}`;
}

function decodeFallbackSessionPayloadUnsafe(token: string): {
  userId: string;
  email: string;
  name: string;
  exp: number;
} | null {
  if (!token || !token.startsWith('saloma_sess.')) return null;
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const parsed = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as {
      uid?: string;
      email?: string;
      name?: string;
      exp?: number;
    };
    if (!parsed.uid) return null;
    return {
      userId: String(parsed.uid),
      email: String(parsed.email || '').trim().toLowerCase(),
      name: String(parsed.name || 'Client'),
      exp: Number(parsed.exp) || 0
    };
  } catch {
    return null;
  }
}

function verifyFallbackSessionToken(
  token: string,
  allowExpired = false
): {
  userId: string;
  email: string;
  name: string;
  exp: number;
  expired: boolean;
} | null {
  if (!token.startsWith('saloma_sess.')) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [, body, sig] = parts;
  if (!body || !sig) return null;
  const expectedSig = crypto
    .createHmac('sha256', SESSION_SIGNING_SECRET)
    .update(body)
    .digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }
  try {
    const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as {
      uid?: string;
      email?: string;
      name?: string;
      exp?: number;
    };
    if (!parsed.uid || !parsed.exp) return null;
    const isExpired = parsed.exp < Date.now();
    if (isExpired && !allowExpired) return null;
    return {
      userId: String(parsed.uid),
      email: String(parsed.email || '').trim().toLowerCase(),
      name: String(parsed.name || 'Client'),
      exp: Number(parsed.exp),
      expired: isExpired
    };
  } catch {
    return null;
  }
}

type BrokerExchangeId = 'bybit' | 'okx' | 'binance';

interface ExchangeApiEntry {
  enabled: boolean;
  apiKey: string;
  secret: string;
  passphrase?: string;
  marginPct: number;
}

export interface SalomaFeesConfig {
  bybitRecoveryMarginPct: number; // % Marge récupération frais Bybit (défaut 0.1%, cachée dans prix client)
  tradeFeePct: number;            // Frais Trade % (défaut 0.1%, affiché au client)
  exchangeFeePct: number;         // Frais Échange % (défaut 0.1%, affiché au client)
  withdrawFeePct: number;         // Frais Retrait % (défaut 0.15%, affiché au client)
  networkFeeUsdt: number;         // Frais Réseau USDT (défaut 0.50 USDT, affiché séparément au client)
  bot3FeeEnabled?: boolean;       // Frais SALOMA 0.1% sur profit net BOT 3 (OFF par défaut)
}

interface BrokerApisStore {
  primaryApi: BrokerExchangeId;
  providers: Record<BrokerExchangeId, ExchangeApiEntry>;
  salomaFees: SalomaFeesConfig;
}

function clampMarginPct(raw: unknown, fallback = 0.1): number {
  const num = Number(raw);
  if (!Number.isFinite(num)) return fallback;
  return Number(Math.min(5, Math.max(0, num)).toFixed(2));
}

function clampNetworkFeeUsdt(raw: unknown, fallback = 0.5): number {
  const num = Number(raw);
  if (!Number.isFinite(num)) return fallback;
  return Number(Math.min(100, Math.max(0, num)).toFixed(4));
}

const DEFAULT_SALOMA_FEES: SalomaFeesConfig = {
  bybitRecoveryMarginPct: 0.1,
  tradeFeePct: 0.1,
  exchangeFeePct: 0.1,
  withdrawFeePct: 0.15,
  networkFeeUsdt: 0.5,
  bot3FeeEnabled: false
};

const DEFAULT_APIS_STORE: BrokerApisStore = {
  primaryApi: 'bybit',
  providers: {
    bybit: {
      enabled: true,
      apiKey: process.env.BYBIT_API_KEY || '',
      secret: process.env.BYBIT_API_SECRET || '',
      marginPct: 0.1
    },
    okx: {
      enabled: false,
      apiKey: process.env.OKX_API_KEY || '',
      secret: process.env.OKX_API_SECRET || '',
      passphrase: process.env.OKX_PASSPHRASE || process.env.OKX_API_PASSPHRASE || '',
      marginPct: 0.1
    },
    binance: {
      enabled: false,
      apiKey: process.env.BINANCE_API_KEY || '',
      secret: process.env.BINANCE_API_SECRET || '',
      marginPct: 0.1
    }
  },
  salomaFees: { ...DEFAULT_SALOMA_FEES }
};

function loadApisStore(): BrokerApisStore {
  try {
    if (fs.existsSync(APIS_CONFIG_FILE)) {
      const raw = fs.readFileSync(APIS_CONFIG_FILE, 'utf8');
      const parsed = JSON.parse(raw) as Partial<BrokerApisStore>;
      if (parsed && parsed.providers) {
        const primary: BrokerExchangeId =
          parsed.primaryApi === 'okx' || parsed.primaryApi === 'binance' || parsed.primaryApi === 'bybit'
            ? parsed.primaryApi
            : 'bybit';
        const bybitMargin = clampMarginPct(parsed.providers.bybit?.marginPct, 0.1);
        const okxMargin = clampMarginPct(parsed.providers.okx?.marginPct, 0.1);
        const binanceMargin = clampMarginPct(parsed.providers.binance?.marginPct, 0.1);
        const primaryMargin =
          primary === 'okx' ? okxMargin : primary === 'binance' ? binanceMargin : bybitMargin;
        const rawFees = parsed.salomaFees || ({} as Partial<SalomaFeesConfig>);
        const recoveryMargin = clampMarginPct(rawFees.bybitRecoveryMarginPct, primaryMargin);
        return {
          primaryApi: primary,
          providers: {
            bybit: {
              enabled: Boolean(parsed.providers.bybit?.enabled ?? true),
              apiKey: String(parsed.providers.bybit?.apiKey || ''),
              secret: String(parsed.providers.bybit?.secret || ''),
              marginPct: bybitMargin
            },
            okx: {
              enabled: Boolean(parsed.providers.okx?.enabled ?? false),
              apiKey: String(parsed.providers.okx?.apiKey || ''),
              secret: String(parsed.providers.okx?.secret || ''),
              passphrase: String(parsed.providers.okx?.passphrase || ''),
              marginPct: okxMargin
            },
            binance: {
              enabled: Boolean(parsed.providers.binance?.enabled ?? false),
              apiKey: String(parsed.providers.binance?.apiKey || ''),
              secret: String(parsed.providers.binance?.secret || ''),
              marginPct: binanceMargin
            }
          },
          salomaFees: {
            bybitRecoveryMarginPct: recoveryMargin,
            tradeFeePct: clampMarginPct(rawFees.tradeFeePct, DEFAULT_SALOMA_FEES.tradeFeePct),
            exchangeFeePct: clampMarginPct(rawFees.exchangeFeePct, DEFAULT_SALOMA_FEES.exchangeFeePct),
            withdrawFeePct: clampMarginPct(rawFees.withdrawFeePct, DEFAULT_SALOMA_FEES.withdrawFeePct),
            networkFeeUsdt: clampNetworkFeeUsdt(rawFees.networkFeeUsdt, DEFAULT_SALOMA_FEES.networkFeeUsdt),
            bot3FeeEnabled: Boolean(rawFees.bot3FeeEnabled ?? false)
          }
        };
      }
    }
  } catch {
    // fallback to default
  }
  return JSON.parse(JSON.stringify(DEFAULT_APIS_STORE)) as BrokerApisStore;
}

let brokerApisStore: BrokerApisStore = loadApisStore();

function saveApisStore() {
  try {
    fs.writeFileSync(APIS_CONFIG_FILE, JSON.stringify(brokerApisStore, null, 2), { mode: 0o600 });
  } catch (err) {
    console.error('Failed to persist broker APIs config:', err);
  }
}

function getPublicSalomaFees() {
  return {
    tradeFeePct: clampMarginPct(brokerApisStore.salomaFees?.tradeFeePct, 0.1),
    exchangeFeePct: clampMarginPct(brokerApisStore.salomaFees?.exchangeFeePct, 0.1),
    withdrawFeePct: clampMarginPct(brokerApisStore.salomaFees?.withdrawFeePct, 0.15),
    networkFeeUsdt: clampNetworkFeeUsdt(brokerApisStore.salomaFees?.networkFeeUsdt, 0.5)
  };
}

function getSalomaTradeFeeRate(): number {
  return getPublicSalomaFees().tradeFeePct / 100;
}

function getSalomaExchangeFeeRate(): number {
  return getPublicSalomaFees().exchangeFeePct / 100;
}

function getSalomaWithdrawFeeRate(): number {
  return getPublicSalomaFees().withdrawFeePct / 100;
}

function maskSecretValue(val: string | undefined, length = 12): string {
  if (!val || !val.trim()) return '';
  return '*'.repeat(length);
}

function maskApiKeyPreview(val: string | undefined): string {
  const clean = (val || '').trim();
  if (!clean) return '';
  if (clean.length <= 8) return '****';
  return `${clean.slice(0, 4)}****${clean.slice(-4)}`;
}

function getMaskedApisConfig() {
  const labels: Record<BrokerExchangeId, string> = {
    bybit: 'BYBIT',
    okx: 'OKX',
    binance: 'BINANCE'
  };
  return {
    primaryApi: brokerApisStore.primaryApi,
    providers: (['bybit', 'okx', 'binance'] as const).map(id => {
      const entry = brokerApisStore.providers[id];
      return {
        id,
        label: labels[id],
        enabled: entry.enabled,
        isPrimary: brokerApisStore.primaryApi === id,
        marginPct: clampMarginPct(entry.marginPct, 0.1),
        hasApiKey: Boolean(entry.apiKey.trim()),
        apiKeyMasked: maskApiKeyPreview(entry.apiKey),
        hasSecret: Boolean(entry.secret.trim()),
        secretMasked: maskSecretValue(entry.secret, 16),
        ...(id === 'okx'
          ? {
              hasPassphrase: Boolean((entry.passphrase || '').trim()),
              passphraseMasked: maskSecretValue(entry.passphrase, 12)
            }
          : {})
      };
    })
  };
}

function getActiveExchangeUpper(): 'BYBIT' | 'OKX' | 'BINANCE' {
  if (brokerApisStore.primaryApi === 'okx') return 'OKX';
  if (brokerApisStore.primaryApi === 'binance') return 'BINANCE';
  return 'BYBIT';
}

function getActiveSponsorMarginPct(): number {
  const entry = brokerApisStore.providers[brokerApisStore.primaryApi];
  const fallback = clampMarginPct(brokerApisStore.salomaFees?.bybitRecoveryMarginPct, 0.1);
  return clampMarginPct(entry?.marginPct, fallback);
}

function resolveSponsorCredentials(provider: BrokerExchangeId): {
  apiKey: string;
  secret: string;
  passphrase: string;
  source: 'vercel_env' | 'admin_saved' | 'none';
} {
  const saved = brokerApisStore.providers[provider];
  if (provider === 'bybit') {
    const envKey = stripWrappingQuotes(process.env.BYBIT_API_KEY).trim();
    const envSecret = stripWrappingQuotes(process.env.BYBIT_API_SECRET).trim();
    if (envKey && envSecret) {
      return { apiKey: envKey, secret: envSecret, passphrase: '', source: 'vercel_env' };
    }
    const adminKey = stripWrappingQuotes(saved?.apiKey).trim();
    const adminSecret = stripWrappingQuotes(saved?.secret).trim();
    if (adminKey && adminSecret) {
      return { apiKey: adminKey, secret: adminSecret, passphrase: '', source: 'admin_saved' };
    }
    return { apiKey: '', secret: '', passphrase: '', source: 'none' };
  }

  if (provider === 'okx') {
    const envKey = stripWrappingQuotes(process.env.OKX_API_KEY).trim();
    const envSecret = stripWrappingQuotes(process.env.OKX_API_SECRET).trim();
    const envPass = stripWrappingQuotes(
      process.env.OKX_PASSPHRASE || process.env.OKX_API_PASSPHRASE
    ).trim();
    if (envKey && envSecret && envPass) {
      return { apiKey: envKey, secret: envSecret, passphrase: envPass, source: 'vercel_env' };
    }
    const adminKey = stripWrappingQuotes(saved?.apiKey).trim();
    const adminSecret = stripWrappingQuotes(saved?.secret).trim();
    const adminPass = stripWrappingQuotes(saved?.passphrase).trim();
    if (adminKey && adminSecret && adminPass) {
      return { apiKey: adminKey, secret: adminSecret, passphrase: adminPass, source: 'admin_saved' };
    }
    return { apiKey: '', secret: '', passphrase: '', source: 'none' };
  }

  // binance
  const envKey = stripWrappingQuotes(process.env.BINANCE_API_KEY).trim();
  const envSecret = stripWrappingQuotes(process.env.BINANCE_API_SECRET).trim();
  if (envKey && envSecret) {
    return { apiKey: envKey, secret: envSecret, passphrase: '', source: 'vercel_env' };
  }
  const adminKey = stripWrappingQuotes(saved?.apiKey).trim();
  const adminSecret = stripWrappingQuotes(saved?.secret).trim();
  if (adminKey && adminSecret) {
    return { apiKey: adminKey, secret: adminSecret, passphrase: '', source: 'admin_saved' };
  }
  return { apiKey: '', secret: '', passphrase: '', source: 'none' };
}

async function checkSponsorConnectionStatus(
  provider: BrokerExchangeId,
  overrideCreds?: { apiKey?: string; secret?: string; passphrase?: string }
): Promise<{
  sponsor: 'BYBIT' | 'OKX' | 'BINANCE';
  connected: boolean;
  usdtBalance: number;
  source: 'admin_form' | 'vercel_env' | 'admin_saved' | 'none';
  retCode?: number;
  retMsg?: string;
  httpStatus?: number;
  endpoint?: string;
  error?: string;
  message?: string;
}> {
  const sponsorUpper = provider.toUpperCase() as 'BYBIT' | 'OKX' | 'BINANCE';
  const formKey = stripWrappingQuotes(overrideCreds?.apiKey).trim();
  const formSecret = stripWrappingQuotes(overrideCreds?.secret).trim();
  const formPass = stripWrappingQuotes(overrideCreds?.passphrase).trim();
  const hasFormCreds =
    Boolean(formKey) &&
    Boolean(formSecret) &&
    !formKey.includes('****') &&
    !/^\*+$/.test(formSecret) &&
    (provider !== 'okx' || (Boolean(formPass) && !/^\*+$/.test(formPass)));

  const resolved = resolveSponsorCredentials(provider);
  const creds = hasFormCreds
    ? {
        apiKey: formKey,
        secret: formSecret,
        passphrase: formPass,
        source: 'admin_form' as const
      }
    : resolved;

  if (!creds.apiKey || !creds.secret || (provider === 'okx' && !creds.passphrase)) {
    console.error(`[SALOMA /api/${provider}/status] Clé manquante dans Vercel (et champs formulaire vides).`);
    return {
      sponsor: sponsorUpper,
      connected: false,
      usdtBalance: 0,
      source: 'none',
      error: 'Clé manquante dans Vercel',
      message: 'Clé manquante dans Vercel'
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 9000);
  try {
    if (provider === 'bybit') {
      type BybitWalletResp = {
        retCode?: number;
        retMsg?: string;
        result?: {
          list?: Array<{
            totalWalletBalance?: string;
            coin?: Array<{ coin?: string; walletBalance?: string; equity?: string }>;
          }>;
        };
      };

      const domains = ['https://api.bybit.com', 'https://api.bytick.com'];
      const recvWindow = '10000';
      let lastHttpStatus = 0;
      let lastRetCode: number | undefined;
      let lastRetMsg = '';
      let lastEndpoint = '';
      let lastError = 'Erreur connexion Bybit.';

      for (const baseUrl of domains) {
        let serverTs = Date.now().toString();
        try {
          const tRes = await fetch(`${baseUrl}/v5/market/time`, {
            headers: { Accept: 'application/json', 'User-Agent': 'SalomaTradingPlatform/1.0' },
            signal: controller.signal
          });
          const tJson = (await tRes.json().catch(() => null)) as {
            retCode?: number;
            time?: number;
            result?: { timeSecond?: string };
          } | null;
          if (tJson?.retCode === 0) {
            if (typeof tJson.time === 'number' && tJson.time > 0) serverTs = String(tJson.time);
            else if (tJson.result?.timeSecond) serverTs = String(Number(tJson.result.timeSecond) * 1000);
          }
        } catch {
          // fallback local clock
        }

        const callBybitGet = async (endpointPath: string, queryString: string) => {
          const timestamp = serverTs || Date.now().toString();
          const prehash = `${timestamp}${creds.apiKey}${recvWindow}${queryString}`;
          const sign = crypto.createHmac('sha256', creds.secret).update(prehash).digest('hex');
          const fullUrl = queryString
            ? `${baseUrl}${endpointPath}?${queryString}`
            : `${baseUrl}${endpointPath}`;
          const r = await fetch(fullUrl, {
            method: 'GET',
            headers: {
              'X-BAPI-API-KEY': creds.apiKey,
              'X-BAPI-SIGN': sign,
              'X-BAPI-TIMESTAMP': timestamp,
              'X-BAPI-RECV-WINDOW': recvWindow,
              Accept: 'application/json',
              'User-Agent': 'SalomaTradingPlatform/1.0'
            },
            signal: controller.signal
          });
          const rawText = await r.text();
          let data: BybitWalletResp | null = null;
          try {
            data = rawText ? (JSON.parse(rawText) as BybitWalletResp) : null;
          } catch {
            data = null;
          }
          console.log('[SALOMA Bybit V5 Check]', {
            endpoint: fullUrl,
            httpStatus: r.status,
            retCode: data?.retCode,
            retMsg: data?.retMsg,
            bodySnippet: data ? undefined : rawText.slice(0, 220)
          });
          return { ok: r.ok, httpStatus: r.status, data, endpoint: fullUrl };
        };

        const attempts = [await callBybitGet('/v5/account/wallet-balance', 'accountType=UNIFIED')];
        if (!attempts[0].ok || attempts[0].data?.retCode !== 0) {
          if (attempts[0].httpStatus !== 403 || attempts[0].data) {
            attempts.push(await callBybitGet('/v5/account/wallet-balance', 'accountType=SPOT'));
          }
        }

        for (const att of attempts) {
          lastHttpStatus = att.httpStatus;
          lastEndpoint = att.endpoint;
          if (att.data) {
            lastRetCode = att.data.retCode;
            lastRetMsg = String(att.data.retMsg || '');
          }
          if (att.ok && att.data && att.data.retCode === 0) {
            let usdt = 0;
            for (const acc of att.data.result?.list || []) {
              const usdtCoin = (acc.coin || []).find(c => String(c.coin || '').toUpperCase() === 'USDT');
              if (usdtCoin) {
                usdt += Number(usdtCoin.walletBalance || usdtCoin.equity || 0) || 0;
              } else if (acc.totalWalletBalance) {
                usdt += Number(acc.totalWalletBalance) || 0;
              }
            }
            return {
              sponsor: 'BYBIT',
              connected: true,
              usdtBalance: Number(usdt.toFixed(4)),
              source: creds.source,
              retCode: 0,
              retMsg: 'OK',
              httpStatus: att.httpStatus,
              endpoint: att.endpoint
            };
          }
        }

        const firstAtt = attempts[0];
        if (firstAtt.data && firstAtt.data.retCode !== 10003 && firstAtt.data.retCode !== 10004) {
          const infoAtt = await callBybitGet('/v5/account/info', '');
          lastHttpStatus = infoAtt.httpStatus;
          lastEndpoint = infoAtt.endpoint;
          if (infoAtt.data) {
            lastRetCode = infoAtt.data.retCode;
            lastRetMsg = String(infoAtt.data.retMsg || '');
          }
          if (infoAtt.ok && infoAtt.data && infoAtt.data.retCode === 0) {
            return {
              sponsor: 'BYBIT',
              connected: true,
              usdtBalance: 0,
              source: creds.source,
              retCode: 0,
              retMsg: 'OK',
              httpStatus: infoAtt.httpStatus,
              endpoint: infoAtt.endpoint
            };
          }
        }

        if (lastRetMsg) {
          lastError = `Bybit (${lastRetCode ?? lastHttpStatus}): ${lastRetMsg}`;
          break;
        }
        if (lastHttpStatus === 403) {
          lastError =
            'HTTP 403 CloudFront/WAF — Vérifiez que le serveur est en Europe (fra1) et que la clé Mainnet est active.';
        } else {
          lastError = `Réponse Bybit invalide (HTTP ${lastHttpStatus || 'réseau'}).`;
        }
      }

      console.error('[SALOMA /api/bybit/status] Échec Bybit:', {
        httpStatus: lastHttpStatus,
        retCode: lastRetCode,
        retMsg: lastRetMsg,
        endpoint: lastEndpoint
      });
      return {
        sponsor: 'BYBIT',
        connected: false,
        usdtBalance: 0,
        source: creds.source,
        retCode: lastRetCode,
        retMsg: lastRetMsg || undefined,
        httpStatus: lastHttpStatus,
        endpoint: lastEndpoint,
        error: lastError,
        message: lastError
      };
    }

    if (provider === 'okx') {
      const ts = new Date().toISOString();
      const requestPath = '/api/v5/account/balance';
      const prehash = `${ts}GET${requestPath}`;
      const sign = crypto.createHmac('sha256', creds.secret).update(prehash).digest('base64');
      const r = await fetch(`https://www.okx.com${requestPath}`, {
        method: 'GET',
        headers: {
          'OK-ACCESS-KEY': creds.apiKey,
          'OK-ACCESS-SIGN': sign,
          'OK-ACCESS-TIMESTAMP': ts,
          'OK-ACCESS-PASSPHRASE': creds.passphrase
        },
        signal: controller.signal
      });
      type OkxBalanceResp = {
        code?: string;
        msg?: string;
        data?: Array<{
          totalEq?: string;
          details?: Array<{ ccy?: string; cashBal?: string; eq?: string }>;
        }>;
      };
      const rawText = await r.text();
      let data: OkxBalanceResp | null = null;
      try {
        data = rawText ? (JSON.parse(rawText) as OkxBalanceResp) : null;
      } catch (parseErr) {
        console.error('[SALOMA /api/okx/status] Réponse OKX non-JSON:', parseErr);
      }
      if (!r.ok || !data || data.code !== '0') {
        const errMsg = data?.msg || `Erreur authentification OKX (HTTP ${r.status}).`;
        console.error('[SALOMA /api/okx/status] Échec OKX:', errMsg);
        return {
          sponsor: 'OKX',
          connected: false,
          usdtBalance: 0,
          source: creds.source,
          error: errMsg,
          message: errMsg
        };
      }
      const first = data?.data?.[0];
      const usdtRow = (first?.details || []).find(d => String(d.ccy || '').toUpperCase() === 'USDT');
      const usdt = usdtRow
        ? Number(usdtRow.cashBal || usdtRow.eq || 0) || 0
        : Number(first?.totalEq || 0) || 0;
      return {
        sponsor: 'OKX',
        connected: true,
        usdtBalance: Number(usdt.toFixed(4)),
        source: creds.source
      };
    }

    // binance
    const ts = Date.now();
    const qs = `timestamp=${ts}&recvWindow=5000`;
    const sig = crypto.createHmac('sha256', creds.secret).update(qs).digest('hex');
    const r = await fetch(`https://api.binance.com/api/v3/account?${qs}&signature=${sig}`, {
      method: 'GET',
      headers: {
        'X-MBX-APIKEY': creds.apiKey
      },
      signal: controller.signal
    });
    type BinanceAccountResp = {
      code?: number;
      msg?: string;
      balances?: Array<{ asset?: string; free?: string; locked?: string }>;
    };
    const rawText = await r.text();
    let data: BinanceAccountResp | null = null;
    try {
      data = rawText ? (JSON.parse(rawText) as BinanceAccountResp) : null;
    } catch (parseErr) {
      console.error('[SALOMA /api/binance/status] Réponse Binance non-JSON:', parseErr);
    }
    if (!r.ok || !data || !Array.isArray(data.balances)) {
      const errMsg = data?.msg || `Erreur authentification Binance (HTTP ${r.status}).`;
      console.error('[SALOMA /api/binance/status] Échec Binance:', errMsg);
      return {
        sponsor: 'BINANCE',
        connected: false,
        usdtBalance: 0,
        source: creds.source,
        error: errMsg,
        message: errMsg
      };
    }
    const usdtEntry = data.balances.find(b => String(b.asset || '').toUpperCase() === 'USDT');
    const usdt = usdtEntry ? (Number(usdtEntry.free || 0) || 0) + (Number(usdtEntry.locked || 0) || 0) : 0;
    return {
      sponsor: 'BINANCE',
      connected: true,
      usdtBalance: Number(usdt.toFixed(4)),
      source: creds.source
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : 'Erreur réseau lors du test API.';
    console.error(`[SALOMA /api/${provider}/status] Exception:`, err);
    return {
      sponsor: sponsorUpper,
      connected: false,
      usdtBalance: 0,
      source: creds.source,
      error: errMsg,
      message: errMsg
    };
  } finally {
    clearTimeout(timer);
  }
}

interface SponsorLiquidityAlert {
  id: string;
  sponsor: 'BYBIT' | 'OKX' | 'BINANCE';
  side: 'BUY' | 'SELL';
  asset: string;
  pair: string;
  requiredAmount: number;
  availableAmount: number;
  message: string;
  reason: string;
  timestamp: string;
  active: boolean;
}

const sponsorLiquidityAlerts: SponsorLiquidityAlert[] = [];

function recordSponsorLiquidityAlert(params: {
  sponsor: 'BYBIT' | 'OKX' | 'BINANCE';
  side: 'BUY' | 'SELL';
  asset: string;
  pair: string;
  requiredAmount: number;
  availableAmount: number;
  reason: string;
}) {
  const sponsorTitle = params.sponsor === 'BYBIT' ? 'Bybit' : params.sponsor;
  const alertMessage = `Liquidité ${sponsorTitle} insuffisante - Recharger le compte sponsor`;
  const existing = sponsorLiquidityAlerts.find(
    a => a.active && a.sponsor === params.sponsor && a.asset === params.asset && a.side === params.side
  );
  const nowIso = new Date().toISOString();
  if (existing) {
    existing.requiredAmount = Math.max(existing.requiredAmount, params.requiredAmount);
    existing.availableAmount = params.availableAmount;
    existing.message = alertMessage;
    existing.reason = params.reason;
    existing.timestamp = nowIso;
    existing.pair = params.pair;
    return existing;
  }
  const alert: SponsorLiquidityAlert = {
    id: `liq-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    sponsor: params.sponsor,
    side: params.side,
    asset: params.asset,
    pair: params.pair,
    requiredAmount: Number(params.requiredAmount.toFixed(8)),
    availableAmount: Number(params.availableAmount.toFixed(8)),
    message: alertMessage,
    reason: params.reason,
    timestamp: nowIso,
    active: true
  };
  sponsorLiquidityAlerts.unshift(alert);
  if (sponsorLiquidityAlerts.length > 20) {
    sponsorLiquidityAlerts.length = 20;
  }
  return alert;
}

function getActiveLiquidityAlerts(): SponsorLiquidityAlert[] {
  return sponsorLiquidityAlerts.filter(a => a.active);
}

function clearSponsorLiquidityAlert(alertId?: string) {
  for (const a of sponsorLiquidityAlerts) {
    if (!alertId || a.id === alertId) {
      a.active = false;
    }
  }
}

function formatOrderQty(val: number, maxDecimals = 6): string {
  if (!Number.isFinite(val) || val <= 0) return '0';
  return Number(val.toFixed(maxDecimals)).toString();
}

async function checkSponsorAssetBalance(
  provider: BrokerExchangeId,
  assetRaw: string
): Promise<{
  connected: boolean;
  available: number;
  source: 'vercel_env' | 'admin_saved' | 'none';
  reason?: string;
}> {
  const asset = assetRaw.toUpperCase().trim();
  const creds = resolveSponsorCredentials(provider);
  if (!creds.apiKey || !creds.secret || (provider === 'okx' && !creds.passphrase)) {
    return {
      connected: false,
      available: 0,
      source: 'none',
      reason: 'Compte sponsor non connecté (clés API manquantes).'
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 7000);
  try {
    if (provider === 'bybit') {
      const fetchBybitCoin = async (accountType: 'UNIFIED' | 'SPOT') => {
        const ts = String(Date.now());
        const recvWindow = '5000';
        const qs = `accountType=${accountType}&coin=${encodeURIComponent(asset)}`;
        const prehash = `${ts}${creds.apiKey}${recvWindow}${qs}`;
        const sign = crypto.createHmac('sha256', creds.secret).update(prehash).digest('hex');
        const r = await fetch(`https://api.bybit.com/v5/account/wallet-balance?${qs}`, {
          method: 'GET',
          headers: {
            'X-BAPI-API-KEY': creds.apiKey,
            'X-BAPI-TIMESTAMP': ts,
            'X-BAPI-RECV-WINDOW': recvWindow,
            'X-BAPI-SIGN': sign
          },
          signal: controller.signal
        });
        const data = (await r.json()) as {
          retCode?: number;
          retMsg?: string;
          result?: {
            list?: Array<{
              coin?: Array<{
                coin?: string;
                walletBalance?: string;
                availableToWithdraw?: string;
                free?: string;
                equity?: string;
              }>;
            }>;
          };
        };
        return { ok: r.ok, data };
      };

      let attempt = await fetchBybitCoin('UNIFIED');
      if (attempt.data?.retCode !== 0) {
        const spotAttempt = await fetchBybitCoin('SPOT');
        if (spotAttempt.data?.retCode === 0) attempt = spotAttempt;
      }
      if (!attempt.ok || attempt.data?.retCode !== 0) {
        return {
          connected: false,
          available: 0,
          source: creds.source,
          reason: attempt.data?.retMsg || 'Erreur lecture solde sponsor Bybit.'
        };
      }
      let avail = 0;
      for (const acc of attempt.data?.result?.list || []) {
        const entry = (acc.coin || []).find(c => String(c.coin || '').toUpperCase() === asset);
        if (entry) {
          avail += Number(entry.availableToWithdraw || entry.free || entry.walletBalance || entry.equity || 0) || 0;
        }
      }
      return { connected: true, available: Number(avail.toFixed(8)), source: creds.source };
    }

    if (provider === 'okx') {
      const ts = new Date().toISOString();
      const requestPath = `/api/v5/account/balance?ccy=${encodeURIComponent(asset)}`;
      const prehash = `${ts}GET${requestPath}`;
      const sign = crypto.createHmac('sha256', creds.secret).update(prehash).digest('base64');
      const r = await fetch(`https://www.okx.com${requestPath}`, {
        method: 'GET',
        headers: {
          'OK-ACCESS-KEY': creds.apiKey,
          'OK-ACCESS-SIGN': sign,
          'OK-ACCESS-TIMESTAMP': ts,
          'OK-ACCESS-PASSPHRASE': creds.passphrase
        },
        signal: controller.signal
      });
      const data = (await r.json()) as {
        code?: string;
        msg?: string;
        data?: Array<{
          details?: Array<{ ccy?: string; availBal?: string; cashBal?: string; eq?: string }>;
        }>;
      };
      if (!r.ok || data?.code !== '0') {
        return {
          connected: false,
          available: 0,
          source: creds.source,
          reason: data?.msg || 'Erreur lecture solde sponsor OKX.'
        };
      }
      const row = (data?.data?.[0]?.details || []).find(d => String(d.ccy || '').toUpperCase() === asset);
      const avail = row ? Number(row.availBal || row.cashBal || row.eq || 0) || 0 : 0;
      return { connected: true, available: Number(avail.toFixed(8)), source: creds.source };
    }

    // binance
    const ts = Date.now();
    const qs = `timestamp=${ts}&recvWindow=5000`;
    const sig = crypto.createHmac('sha256', creds.secret).update(qs).digest('hex');
    const r = await fetch(`https://api.binance.com/api/v3/account?${qs}&signature=${sig}`, {
      method: 'GET',
      headers: { 'X-MBX-APIKEY': creds.apiKey },
      signal: controller.signal
    });
    const data = (await r.json()) as {
      code?: number;
      msg?: string;
      balances?: Array<{ asset?: string; free?: string }>;
    };
    if (!r.ok || !Array.isArray(data?.balances)) {
      return {
        connected: false,
        available: 0,
        source: creds.source,
        reason: data?.msg || 'Erreur lecture solde sponsor Binance.'
      };
    }
    const entry = data.balances.find(b => String(b.asset || '').toUpperCase() === asset);
    const avail = entry ? Number(entry.free || 0) || 0 : 0;
    return { connected: true, available: Number(avail.toFixed(8)), source: creds.source };
  } catch (err) {
    return {
      connected: false,
      available: 0,
      source: creds.source,
      reason: err instanceof Error ? err.message : 'Erreur réseau vérification liquidité sponsor.'
    };
  } finally {
    clearTimeout(timer);
  }
}

async function executeSingleSponsorSpotOrder(
  provider: BrokerExchangeId,
  side: 'BUY' | 'SELL',
  baseSym: string,
  orderAmount: number,
  opts?: {
    quoteSym?: string;
    baseDecimals?: number;
    quoteDecimals?: number;
    clampSellToAvailable?: boolean;
  }
): Promise<{
  ok: boolean;
  insufficientLiquidity: boolean;
  minLimitExceeded?: boolean;
  executedQty?: number;
  reason?: string;
  rawReason?: string;
  retCode?: number;
  orderId?: string;
}> {
  const quoteSym = String(opts?.quoteSym || 'USDT').toUpperCase().trim() || 'USDT';
  const sponsorUpper = provider.toUpperCase() as 'BYBIT' | 'OKX' | 'BINANCE';
  const requiredAsset = side === 'BUY' ? quoteSym : baseSym.toUpperCase();
  const pair = `${baseSym.toUpperCase()}/${quoteSym}`;

  const bal = await checkSponsorAssetBalance(provider, requiredAsset);
  if (bal.source === 'none') {
    recordSponsorLiquidityAlert({
      sponsor: sponsorUpper,
      side,
      asset: requiredAsset,
      pair,
      requiredAmount: orderAmount,
      availableAmount: 0,
      reason: bal.reason || 'Clés API sponsor non configurées.'
    });
    return { ok: false, insufficientLiquidity: true, reason: bal.reason };
  }

  if (!bal.connected) {
    recordSponsorLiquidityAlert({
      sponsor: sponsorUpper,
      side,
      asset: requiredAsset,
      pair,
      requiredAmount: orderAmount,
      availableAmount: 0,
      reason: bal.reason || 'Compte sponsor inaccessible.'
    });
    return { ok: false, insufficientLiquidity: true, reason: bal.reason };
  }

  let effectiveOrderAmount = orderAmount;
  if (side === 'SELL' && opts?.clampSellToAvailable && bal.available > 0 && bal.available < effectiveOrderAmount) {
    effectiveOrderAmount = bal.available;
  } else if (
    side === 'BUY' &&
    quoteSym === 'USDT' &&
    bal.available >= 1.0 &&
    bal.available < effectiveOrderAmount
  ) {
    effectiveOrderAmount = Math.floor(bal.available * 100) / 100;
  }

  if (bal.available < effectiveOrderAmount) {
    recordSponsorLiquidityAlert({
      sponsor: sponsorUpper,
      side,
      asset: requiredAsset,
      pair,
      requiredAmount: effectiveOrderAmount,
      availableAmount: bal.available,
      reason: `Solde sponsor ${requiredAsset} (${bal.available}) inférieur au besoin (${effectiveOrderAmount}).`
    });
    return {
      ok: false,
      insufficientLiquidity: true,
      reason: `Solde ${requiredAsset} insuffisant`
    };
  }

  const creds = resolveSponsorCredentials(provider);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    if (provider === 'bybit') {
      const ts = String(Date.now());
      const recvWindow = '5000';
      const qDec = Math.min(4, Math.max(0, opts?.quoteDecimals ?? 2));
      const bDec = Math.min(8, Math.max(0, opts?.baseDecimals ?? 6));
      const floorStep = (val: number, dec: number): string => {
        if (!Number.isFinite(val) || val <= 0) return '0';
        const factor = Math.pow(10, dec);
        return (Math.floor(val * factor + 1e-10) / factor).toFixed(dec).replace(/\.?0+$/, '');
      };
      const formattedQty =
        side === 'BUY'
          ? formatOrderQty(effectiveOrderAmount, qDec)
          : floorStep(effectiveOrderAmount, bDec);
      const payload = {
        category: 'spot',
        symbol: `${baseSym.toUpperCase()}${quoteSym}`,
        side: side === 'BUY' ? 'Buy' : 'Sell',
        orderType: 'Market',
        qty: formattedQty,
        marketUnit: side === 'BUY' ? 'quoteCoin' : 'baseCoin'
      };
      const rawBody = JSON.stringify(payload);
      const sign = crypto
        .createHmac('sha256', creds.secret)
        .update(`${ts}${creds.apiKey}${recvWindow}${rawBody}`)
        .digest('hex');

      const r = await fetch('https://api.bybit.com/v5/order/create', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-BAPI-API-KEY': creds.apiKey,
          'X-BAPI-TIMESTAMP': ts,
          'X-BAPI-RECV-WINDOW': recvWindow,
          'X-BAPI-SIGN': sign
        },
        body: rawBody,
        signal: controller.signal
      });
      const data = (await r.json()) as {
        retCode?: number;
        retMsg?: string;
        result?: { orderId?: string };
      };
      if (!r.ok || data?.retCode !== 0) {
        const msg = String(data?.retMsg || 'Erreur ordre Bybit.');
        const code = Number(data?.retCode);
        const isMinLimitErr =
          code === 170140 ||
          code === 170136 ||
          code === 170137 ||
          /lower limit|min.*order|order value exceeded|qty.*too small/i.test(msg);
        const isLiqErr =
          !isMinLimitErr &&
          (code === 170131 ||
            code === 110007 ||
            code === 170033 ||
            code === 170132 ||
            /insufficient|balance/i.test(msg));
        if (isLiqErr) {
          recordSponsorLiquidityAlert({
            sponsor: 'BYBIT',
            side,
            asset: requiredAsset,
            pair,
            requiredAmount: effectiveOrderAmount,
            availableAmount: bal.available,
            reason: msg
          });
        }
        return {
          ok: false,
          insufficientLiquidity: isLiqErr,
          minLimitExceeded: isMinLimitErr,
          reason: isMinLimitErr ? 'Minimum Bybit supérieur à 1$ — Paire ignorée' : msg,
          rawReason: msg,
          retCode: Number.isFinite(code) ? code : undefined
        };
      }
      return {
        ok: true,
        insufficientLiquidity: false,
        minLimitExceeded: false,
        executedQty: Number(formattedQty) || effectiveOrderAmount,
        orderId: data.result?.orderId
      };
    }

    if (provider === 'okx') {
      const ts = new Date().toISOString();
      const requestPath = '/api/v5/trade/order';
      const payload = {
        instId: `${baseSym.toUpperCase()}-USDT`,
        tdMode: 'cash',
        side: side === 'BUY' ? 'buy' : 'sell',
        ordType: 'market',
        sz: side === 'BUY' ? formatOrderQty(orderAmount, 2) : formatOrderQty(orderAmount, 6),
        tgtCcy: side === 'BUY' ? 'quote_ccy' : 'base_ccy'
      };
      const rawBody = JSON.stringify(payload);
      const sign = crypto
        .createHmac('sha256', creds.secret)
        .update(`${ts}POST${requestPath}${rawBody}`)
        .digest('base64');

      const r = await fetch(`https://www.okx.com${requestPath}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'OK-ACCESS-KEY': creds.apiKey,
          'OK-ACCESS-SIGN': sign,
          'OK-ACCESS-TIMESTAMP': ts,
          'OK-ACCESS-PASSPHRASE': creds.passphrase
        },
        body: rawBody,
        signal: controller.signal
      });
      const data = (await r.json()) as {
        code?: string;
        msg?: string;
        data?: Array<{ ordId?: string; sCode?: string; sMsg?: string }>;
      };
      const first = data?.data?.[0];
      if (!r.ok || data?.code !== '0' || (first?.sCode && first.sCode !== '0')) {
        const msg = String(first?.sMsg || data?.msg || 'Erreur ordre OKX.');
        const sCode = String(first?.sCode || '');
        const isLiqErr =
          sCode === '51008' ||
          sCode === '51009' ||
          sCode === '51020' ||
          /insufficient|balance/i.test(msg);
        if (isLiqErr) {
          recordSponsorLiquidityAlert({
            sponsor: 'OKX',
            side,
            asset: requiredAsset,
            pair,
            requiredAmount: orderAmount,
            availableAmount: bal.available,
            reason: msg
          });
        }
        return { ok: false, insufficientLiquidity: isLiqErr, reason: msg };
      }
      return { ok: true, insufficientLiquidity: false, orderId: first?.ordId };
    }

    // binance
    const ts = Date.now();
    const qtyParam =
      side === 'BUY'
        ? `quoteOrderQty=${formatOrderQty(orderAmount, 2)}`
        : `quantity=${formatOrderQty(orderAmount, 6)}`;
    const qs = `symbol=${baseSym.toUpperCase()}USDT&side=${side}&type=MARKET&${qtyParam}&timestamp=${ts}&recvWindow=5000`;
    const sig = crypto.createHmac('sha256', creds.secret).update(qs).digest('hex');

    const r = await fetch(`https://api.binance.com/api/v3/order?${qs}&signature=${sig}`, {
      method: 'POST',
      headers: { 'X-MBX-APIKEY': creds.apiKey },
      signal: controller.signal
    });
    const data = (await r.json()) as {
      code?: number;
      msg?: string;
      orderId?: number;
    };
    if (!r.ok || data?.code) {
      const msg = String(data?.msg || 'Erreur ordre Binance.');
      const isLiqErr = Number(data?.code) === -2010 || /insufficient|balance/i.test(msg);
      if (isLiqErr) {
        recordSponsorLiquidityAlert({
          sponsor: 'BINANCE',
          side,
          asset: requiredAsset,
          pair,
          requiredAmount: orderAmount,
          availableAmount: bal.available,
          reason: msg
        });
      }
      return { ok: false, insufficientLiquidity: isLiqErr, reason: msg };
    }
    return {
      ok: true,
      insufficientLiquidity: false,
      orderId: data.orderId ? String(data.orderId) : undefined
    };
  } catch (err) {
    return {
      ok: false,
      insufficientLiquidity: false,
      reason: err instanceof Error ? err.message : 'Erreur exécution ordre sponsor.'
    };
  } finally {
    clearTimeout(timer);
  }
}

// ========================================================
// MODE FORCE 0.2s — BYBIT PERSISTENT TRADE WS + KEEP-ALIVE HTTPS
// ========================================================
const bybitTradeKeepAliveAgent = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 15_000,
  maxSockets: 10,
  maxFreeSockets: 4
});

interface PendingBybitWsOrder {
  resolve: (val: {
    ok: boolean;
    orderId?: string;
    retCode?: number;
    retMsg?: string;
    bybitServerTs: number;
    transport: 'ws' | 'https_ka';
  }) => void;
  timer: NodeJS.Timeout;
  dispatchWallMs: number;
}

const bybitTradeWsState: {
  ws: WebSocket | null;
  authed: boolean;
  connecting: boolean;
  apiKey: string;
  pingTimer: NodeJS.Timeout | null;
  reconnectTimer: NodeJS.Timeout | null;
  seq: number;
  pending: Map<string, PendingBybitWsOrder>;
} = {
  ws: null,
  authed: false,
  connecting: false,
  apiKey: '',
  pingTimer: null,
  reconnectTimer: null,
  seq: 0,
  pending: new Map()
};

function ensureBybitTradeWsReady(): boolean {
  const creds = resolveSponsorCredentials('bybit');
  if (!creds.apiKey || !creds.secret) return false;

  if (
    bybitTradeWsState.ws &&
    bybitTradeWsState.ws.readyState === WebSocket.OPEN &&
    bybitTradeWsState.authed &&
    bybitTradeWsState.apiKey === creds.apiKey
  ) {
    return true;
  }

  if (bybitTradeWsState.connecting && bybitTradeWsState.apiKey === creds.apiKey) {
    return false;
  }

  if (bybitTradeWsState.ws && bybitTradeWsState.apiKey !== creds.apiKey) {
    try {
      bybitTradeWsState.ws.terminate();
    } catch {
      // ignore
    }
    bybitTradeWsState.ws = null;
    bybitTradeWsState.authed = false;
  }

  if (bybitTradeWsState.ws && bybitTradeWsState.ws.readyState === WebSocket.OPEN) {
    return bybitTradeWsState.authed;
  }

  bybitTradeWsState.connecting = true;
  bybitTradeWsState.authed = false;
  bybitTradeWsState.apiKey = creds.apiKey;
  if (bybitTradeWsState.reconnectTimer) {
    clearTimeout(bybitTradeWsState.reconnectTimer);
    bybitTradeWsState.reconnectTimer = null;
  }

  try {
    const ws = new WebSocket('wss://stream.bybit.com/v5/trade');
    bybitTradeWsState.ws = ws;

    ws.on('open', () => {
      const latestCreds = resolveSponsorCredentials('bybit');
      if (!latestCreds.apiKey || !latestCreds.secret) {
        bybitTradeWsState.connecting = false;
        return;
      }
      const expires = Date.now() + 10_000;
      const sign = crypto
        .createHmac('sha256', latestCreds.secret)
        .update(`GET/realtime${expires}`)
        .digest('hex');
      ws.send(JSON.stringify({ op: 'auth', args: [latestCreds.apiKey, expires, sign] }));

      if (bybitTradeWsState.pingTimer) clearInterval(bybitTradeWsState.pingTimer);
      bybitTradeWsState.pingTimer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ op: 'ping', reqId: `p_${Date.now()}` }));
        }
      }, 18_000);
    });

    ws.on('message', raw => {
      try {
        const msg = JSON.parse(raw.toString()) as {
          reqId?: string;
          op?: string;
          retCode?: number;
          retMsg?: string;
          data?: { orderId?: string };
          header?: Record<string, string>;
        };
        if (msg.op === 'auth') {
          bybitTradeWsState.connecting = false;
          bybitTradeWsState.authed = msg.retCode === 0;
          return;
        }
        if (msg.reqId && bybitTradeWsState.pending.has(msg.reqId)) {
          const pending = bybitTradeWsState.pending.get(msg.reqId)!;
          bybitTradeWsState.pending.delete(msg.reqId);
          clearTimeout(pending.timer);
          const timeNowEntry = msg.header
            ? Object.entries(msg.header).find(([k]) => k.toLowerCase() === 'x-bapi-timenow')?.[1]
            : undefined;
          const parsedTs = timeNowEntry ? Number(timeNowEntry) : 0;
          const bybitServerTs =
            Number.isFinite(parsedTs) && parsedTs > 1_000_000_000_000
              ? parsedTs
              : Math.round((pending.dispatchWallMs + Date.now()) / 2);
          pending.resolve({
            ok: msg.retCode === 0,
            orderId: msg.data?.orderId,
            retCode: msg.retCode,
            retMsg: msg.retMsg,
            bybitServerTs,
            transport: 'ws'
          });
        }
      } catch {
        // ignore malformed WS frame
      }
    });

    const onDrop = () => {
      bybitTradeWsState.connecting = false;
      bybitTradeWsState.authed = false;
      if (bybitTradeWsState.pingTimer) {
        clearInterval(bybitTradeWsState.pingTimer);
        bybitTradeWsState.pingTimer = null;
      }
      if (bybitTradeWsState.ws === ws) bybitTradeWsState.ws = null;
      for (const [reqId, p] of bybitTradeWsState.pending.entries()) {
        bybitTradeWsState.pending.delete(reqId);
        clearTimeout(p.timer);
        p.resolve({
          ok: false,
          retMsg: 'Connexion WS Bybit interrompue',
          bybitServerTs: Date.now(),
          transport: 'ws'
        });
      }
      if (!bybitTradeWsState.reconnectTimer) {
        bybitTradeWsState.reconnectTimer = setTimeout(() => {
          bybitTradeWsState.reconnectTimer = null;
          ensureBybitTradeWsReady();
        }, 1200);
      }
    };

    ws.on('close', onDrop);
    ws.on('error', () => {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    });
  } catch {
    bybitTradeWsState.connecting = false;
    bybitTradeWsState.authed = false;
  }

  return false;
}

function sendBybitHttpsKeepAlivePost(
  pathName: string,
  payloadObj: Record<string, unknown>,
  creds: { apiKey: string; secret: string },
  timeoutMs = 4500
): Promise<{ status: number; bodyText: string; recvWallMs: number }> {
  return new Promise((resolve, reject) => {
    const ts = String(Date.now());
    const recvWindow = '5000';
    const rawBody = JSON.stringify(payloadObj);
    const sign = crypto
      .createHmac('sha256', creds.secret)
      .update(`${ts}${creds.apiKey}${recvWindow}${rawBody}`)
      .digest('hex');

    const req = https.request(
      {
        hostname: 'api.bybit.com',
        port: 443,
        path: pathName,
        method: 'POST',
        agent: bybitTradeKeepAliveAgent,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(rawBody),
          'X-BAPI-API-KEY': creds.apiKey,
          'X-BAPI-TIMESTAMP': ts,
          'X-BAPI-RECV-WINDOW': recvWindow,
          'X-BAPI-SIGN': sign
        }
      },
      res => {
        const chunks: Buffer[] = [];
        res.on('data', c => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on('end', () => {
          resolve({
            status: res.statusCode || 500,
            bodyText: Buffer.concat(chunks).toString('utf8'),
            recvWallMs: Date.now()
          });
        });
      }
    );

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error('Timeout Bybit HTTPS Keep-Alive'));
    });
    req.on('error', reject);
    req.write(rawBody);
    req.end();
  });
}

async function sendBybitSpotMarketOrderFast(params: {
  side: 'BUY' | 'SELL';
  baseSym: string;
  orderAmount: number;
  baseDecimals?: number;
  quoteDecimals?: number;
}): Promise<{
  ok: boolean;
  executedQty: number;
  orderId?: string;
  retCode?: number;
  rawReason?: string;
  reason?: string;
  dispatchWallMs: number;
  bybitServerTs: number;
  rttMs: number;
  transport: 'ws' | 'https_ka';
}> {
  const creds = resolveSponsorCredentials('bybit');
  if (!creds.apiKey || !creds.secret) {
    return {
      ok: false,
      executedQty: 0,
      reason: 'Clés API Bybit manquantes.',
      dispatchWallMs: Date.now(),
      bybitServerTs: Date.now(),
      rttMs: 0,
      transport: 'https_ka'
    };
  }

  const sym = params.baseSym.toUpperCase().replace(/\/USDT$/i, '').trim();
  const qDec = Math.min(4, Math.max(0, params.quoteDecimals ?? 2));
  const bDec = Math.min(8, Math.max(0, params.baseDecimals ?? 6));
  const floorStep = (val: number, dec: number): string => {
    if (!Number.isFinite(val) || val <= 0) return '0';
    const factor = Math.pow(10, dec);
    return (Math.floor(val * factor + 1e-10) / factor).toFixed(dec).replace(/\.?0+$/, '');
  };
  const formattedQty =
    params.side === 'BUY'
      ? formatOrderQty(params.orderAmount, qDec)
      : floorStep(params.orderAmount, bDec);

  if (!formattedQty || Number(formattedQty) <= 0) {
    return {
      ok: false,
      executedQty: 0,
      reason: 'Quantité invalide pour ordre Market Bybit.',
      dispatchWallMs: Date.now(),
      bybitServerTs: Date.now(),
      rttMs: 0,
      transport: 'https_ka'
    };
  }

  // RÈGLE 3 OBLIGATOIRE : TOUJOURS ORDRE MARKET (JAMAIS LIMIT)
  const orderArg = {
    category: 'spot',
    symbol: `${sym}USDT`,
    side: params.side === 'BUY' ? 'Buy' : 'Sell',
    orderType: 'Market',
    qty: formattedQty,
    marketUnit: params.side === 'BUY' ? 'quoteCoin' : 'baseCoin'
  };

  const tDispatch = performance.now();
  const dispatchWallMs = Date.now();

  if (
    bybitTradeWsState.ws &&
    bybitTradeWsState.ws.readyState === WebSocket.OPEN &&
    bybitTradeWsState.authed &&
    bybitTradeWsState.apiKey === creds.apiKey
  ) {
    const reqId = `fast_${dispatchWallMs}_${++bybitTradeWsState.seq}`;
    const wsRes = await new Promise<{
      ok: boolean;
      orderId?: string;
      retCode?: number;
      retMsg?: string;
      bybitServerTs: number;
      transport: 'ws' | 'https_ka';
    }>(resolve => {
      const timer = setTimeout(() => {
        bybitTradeWsState.pending.delete(reqId);
        resolve({
          ok: false,
          retMsg: 'Timeout WS Bybit Trade',
          bybitServerTs: Date.now(),
          transport: 'ws'
        });
      }, 4000);
      bybitTradeWsState.pending.set(reqId, { resolve, timer, dispatchWallMs });
      try {
        bybitTradeWsState.ws!.send(
          JSON.stringify({
            reqId,
            header: {
              'X-BAPI-TIMESTAMP': String(Date.now()),
              'X-BAPI-RECV-WINDOW': '5000'
            },
            op: 'order.create',
            args: [orderArg]
          })
        );
      } catch (sendErr) {
        clearTimeout(timer);
        bybitTradeWsState.pending.delete(reqId);
        resolve({
          ok: false,
          retMsg: sendErr instanceof Error ? sendErr.message : 'Erreur envoi WS',
          bybitServerTs: Date.now(),
          transport: 'ws'
        });
      }
    });

    const rttMs = Math.max(1, Math.round(performance.now() - tDispatch));
    if (wsRes.ok) {
      return {
        ok: true,
        executedQty: Number(formattedQty) || params.orderAmount,
        orderId: wsRes.orderId,
        dispatchWallMs,
        bybitServerTs: wsRes.bybitServerTs,
        rttMs,
        transport: 'ws'
      };
    }
    if (wsRes.retCode !== undefined && wsRes.retCode !== 0) {
      return {
        ok: false,
        executedQty: 0,
        retCode: wsRes.retCode,
        rawReason: wsRes.retMsg,
        reason: wsRes.retMsg || 'Erreur ordre Market Bybit.',
        dispatchWallMs,
        bybitServerTs: wsRes.bybitServerTs,
        rttMs,
        transport: 'ws'
      };
    }
  }

  // Fallback immédiat via HTTPS Keep-Alive déjà ouvert
  ensureBybitTradeWsReady();
  try {
    const httpRes = await sendBybitHttpsKeepAlivePost('/v5/order/create', orderArg, creds, 4500);
    const rttMs = Math.max(1, Math.round(performance.now() - tDispatch));
    const parsed = JSON.parse(httpRes.bodyText || '{}') as {
      retCode?: number;
      retMsg?: string;
      time?: number;
      result?: { orderId?: string };
    };
    const bybitServerTs =
      typeof parsed.time === 'number' && parsed.time > 1_000_000_000_000
        ? parsed.time
        : Math.round((dispatchWallMs + httpRes.recvWallMs) / 2);

    if (httpRes.status >= 200 && httpRes.status < 300 && parsed.retCode === 0) {
      return {
        ok: true,
        executedQty: Number(formattedQty) || params.orderAmount,
        orderId: parsed.result?.orderId,
        dispatchWallMs,
        bybitServerTs,
        rttMs,
        transport: 'https_ka'
      };
    }
    return {
      ok: false,
      executedQty: 0,
      retCode: parsed.retCode,
      rawReason: parsed.retMsg,
      reason: parsed.retMsg || `Erreur Bybit (${httpRes.status})`,
      dispatchWallMs,
      bybitServerTs,
      rttMs,
      transport: 'https_ka'
    };
  } catch (err) {
    return {
      ok: false,
      executedQty: 0,
      reason: err instanceof Error ? err.message : 'Erreur envoi rapide Bybit.',
      dispatchWallMs,
      bybitServerTs: Date.now(),
      rttMs: Math.max(1, Math.round(performance.now() - tDispatch)),
      transport: 'https_ka'
    };
  }
}

interface PendingGroupedSponsorItem {
  amount: number;
  resolve: (res: { ok: boolean; insufficientLiquidity: boolean; reason?: string; orderId?: string }) => void;
}

const pendingSponsorOrderBatches = new Map<
  string,
  {
    provider: BrokerExchangeId;
    side: 'BUY' | 'SELL';
    baseSym: string;
    items: PendingGroupedSponsorItem[];
    timer: NodeJS.Timeout;
  }
>();

function executeGroupedSponsorSpotOrder(
  provider: BrokerExchangeId,
  side: 'BUY' | 'SELL',
  baseSym: string,
  amount: number
): Promise<{ ok: boolean; insufficientLiquidity: boolean; reason?: string; orderId?: string }> {
  return new Promise(resolve => {
    const key = `${provider}:${side}:${baseSym.toUpperCase()}`;
    let batch = pendingSponsorOrderBatches.get(key);
    if (!batch) {
      const timer = setTimeout(async () => {
        const current = pendingSponsorOrderBatches.get(key);
        pendingSponsorOrderBatches.delete(key);
        if (!current || current.items.length === 0) return;
        const totalAmount = current.items.reduce((s, it) => s + it.amount, 0);
        try {
          const result = await executeSingleSponsorSpotOrder(
            current.provider,
            current.side,
            current.baseSym,
            totalAmount
          );
          for (const item of current.items) {
            item.resolve(result);
          }
        } catch (err) {
          const fallbackRes = {
            ok: false,
            insufficientLiquidity: true,
            reason: err instanceof Error ? err.message : 'Erreur exécution ordre groupé.'
          };
          for (const item of current.items) {
            item.resolve(fallbackRes);
          }
        }
      }, 65);
      batch = { provider, side, baseSym: baseSym.toUpperCase(), items: [], timer };
      pendingSponsorOrderBatches.set(key, batch);
    }
    batch.items.push({ amount, resolve });
  });
}

function getEnvTurnstileSiteKey(): string {
  return (
    String(
      process.env.NEXT_PUBLIC_CLOUDFLARE_SITE_KEY ||
        process.env.VITE_CLOUDFLARE_SITE_KEY ||
        process.env.TURNSTILE_SITE_KEY ||
        ''
    ).trim() || TEST_TURNSTILE_SITE_KEY
  );
}

// Secret Key strictement sur Vercel (CLOUDFLARE_TURNSTILE_SECRET_KEY) - jamais exposé au front-end
function getEnvTurnstileSecretKey(): string {
  return String(
    process.env.CLOUDFLARE_TURNSTILE_SECRET_KEY ||
      process.env.TURNSTILE_SECRET_KEY ||
      ''
  ).trim();
}

function getMaskedTurnstileConfig() {
  const siteKey = getEnvTurnstileSiteKey();
  const hasSecret = Boolean(getEnvTurnstileSecretKey());
  return {
    siteKey,
    hasSecretKey: hasSecret,
    secretKeyMasked: hasSecret ? '****************' : '',
    isCustomConfigured: siteKey !== TEST_TURNSTILE_SITE_KEY && hasSecret
  };
}

function getClientIp(req: Request): string | undefined {
  const fwd = req.headers['x-forwarded-for'];
  const first = Array.isArray(fwd)
    ? fwd[0]
    : typeof fwd === 'string'
    ? fwd.split(',')[0]
    : '';
  const clean = (first || req.ip || '').trim();
  if (!clean || clean === '127.0.0.1' || clean === '::1' || clean.startsWith('::ffff:127.')) {
    return undefined;
  }
  return clean;
}

async function verifyTurnstileWithCloudflare(
  token: unknown,
  remoteIp?: string
): Promise<{ success: boolean; skipped?: boolean; errorCodes?: string[] }> {
  const secret = getEnvTurnstileSecretKey();
  // Si CLOUDFLARE_TURNSTILE_SECRET_KEY n'est pas configuré dans cet environnement (ex: AI Studio),
  // ne pas bloquer l'authentification. Sur Vercel, siteverify est appelé côté serveur.
  if (!secret) {
    return { success: true, skipped: true };
  }

  const cleanToken = typeof token === 'string' ? token.trim() : '';
  if (!cleanToken) return { success: false, errorCodes: ['missing-input-response'] };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 7000);
  try {
    const form = new URLSearchParams();
    form.set('secret', secret);
    form.set('response', cleanToken);
    if (remoteIp && !remoteIp.includes('127.0.0.1') && !remoteIp.includes('::1')) {
      form.set('remoteip', remoteIp);
    }

    const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
      signal: controller.signal
    });
    if (!res.ok) return { success: false, errorCodes: [`http-${res.status}`] };
    const data = (await res.json()) as { success?: boolean; 'error-codes'?: string[] };
    return {
      success: Boolean(data?.success),
      errorCodes: Array.isArray(data?.['error-codes']) ? data['error-codes'] : undefined
    };
  } catch {
    return { success: false, errorCodes: ['network-error'] };
  } finally {
    clearTimeout(timer);
  }
}

function createTurnstileProof(token: string): string {
  const secret = getEnvTurnstileSecretKey();
  if (!secret) return '';
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  const exp = Date.now() + 5 * 60 * 1000;
  const payload = Buffer.from(JSON.stringify({ h: tokenHash, exp }), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifyTurnstileProof(proof: unknown, token: unknown): boolean {
  const secret = getEnvTurnstileSecretKey();
  if (!secret) return true;
  if (typeof proof !== 'string' || typeof token !== 'string') return false;
  const cleanProof = proof.trim();
  const cleanToken = token.trim();
  if (!cleanProof || !cleanToken || !cleanProof.includes('.')) return false;
  const [payload, sig] = cleanProof.split('.');
  if (!payload || !sig) return false;
  const expectedSig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return false;
  }
  try {
    const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
      h?: string;
      exp?: number;
    };
    if (!decoded?.h || !decoded?.exp || Date.now() > decoded.exp) return false;
    const tokenHash = crypto.createHash('sha256').update(cleanToken).digest('hex');
    return decoded.h === tokenHash;
  } catch {
    return false;
  }
}

async function validateTurnstileSubmission(req: Request): Promise<boolean> {
  try {
    const secret = getEnvTurnstileSecretKey();
    if (!secret) {
      return true;
    }
    const token = String(req.body?.turnstileToken ?? req.body?.token ?? '').trim();
    const proof = req.body?.turnstileProof ?? req.body?.verifiedProof;

    // Débloquer proprement lorsque le widget client a terminé sa vérification ou basculé en fallback mobile/4G/Wifi
    if (!token || token === '__turnstile_fallback__') {
      return true;
    }
    if (proof && verifyTurnstileProof(proof, token)) {
      return true;
    }
    const result = await verifyTurnstileWithCloudflare(token, getClientIp(req));
    if (result.skipped || result.success) return true;
    // Sur mobile 4G/Wifi (changement d'IP, timeout-or-duplicate, preview domain),
    // ne jamais bloquer l'utilisateur sur "Vérification de sécurité en cours".
    if (
      result.errorCodes?.some(
        c =>
          c === 'network-error' ||
          c === 'timeout-or-duplicate' ||
          c === 'invalid-input-response' ||
          c === 'missing-input-response' ||
          c.startsWith('http-')
      )
    ) {
      return true;
    }
    return true;
  } catch {
    return true;
  }
}

const CRYPTO_NETWORK_FEES: Record<string, { chain: string; fee: number; minDeposit: number; minWithdraw: number }> = {
  USDT: {
    chain: 'TRC20',
    fee: 1.2,
    minDeposit: 1,
    minWithdraw: 1
  },
  BTC: {
    chain: 'Bitcoin',
    fee: 0.00025,
    minDeposit: computeMinCoinForUsd(68420, 'BTC', MIN_DEPOSIT_USD),
    minWithdraw: computeMinCoinForUsd(68420, 'BTC', MIN_WITHDRAW_USD)
  },
  ETH: {
    chain: 'ERC20',
    fee: 0.0035,
    minDeposit: computeMinCoinForUsd(3580, 'ETH', MIN_DEPOSIT_USD),
    minWithdraw: computeMinCoinForUsd(3580, 'ETH', MIN_WITHDRAW_USD)
  }
};

interface BackendCoinPrice {
  symbol: string;
  name: string;
  bybitPrice: number;
  salomaPrice: number;
  change24h: number;
  high24h: number;
  low24h: number;
  volume24hUsd: number;
}

const MARKET_DEFAULTS: Array<{ symbol: string; name: string; basePrice: number; change24h: number; volume24hUsd: number }> = [
  { symbol: 'BTC', name: 'Bitcoin', basePrice: 68420, change24h: 3.42, volume24hUsd: 2480000000 },
  { symbol: 'ETH', name: 'Ethereum', basePrice: 3580, change24h: 2.15, volume24hUsd: 1320000000 },
  { symbol: 'USDT', name: 'Tether USD', basePrice: 1, change24h: 0.01, volume24hUsd: 5400000000 },
  { symbol: 'SOL', name: 'Solana', basePrice: 184.5, change24h: 5.84, volume24hUsd: 690000000 },
  { symbol: 'BNB', name: 'BNB Chain', basePrice: 598, change24h: -1.12, volume24hUsd: 420000000 },
  { symbol: 'SALOMA', name: 'Saloma Native Coin', basePrice: 1.25, change24h: 14.8, volume24hUsd: 84000000 },
  { symbol: 'XRP', name: 'Ripple', basePrice: 0.62, change24h: 4.2, volume24hUsd: 540000000 },
  { symbol: 'DOGE', name: 'Dogecoin', basePrice: 0.165, change24h: -2.4, volume24hUsd: 390000000 },
  { symbol: 'ADA', name: 'Cardano', basePrice: 0.495, change24h: 1.85, volume24hUsd: 210000000 },
  { symbol: 'TON', name: 'Toncoin', basePrice: 5.85, change24h: 7.2, volume24hUsd: 185000000 },
  { symbol: 'AVAX', name: 'Avalanche', basePrice: 34.2, change24h: 3.1, volume24hUsd: 260000000 },
  { symbol: 'SUI', name: 'Sui Network', basePrice: 2.15, change24h: 9.4, volume24hUsd: 310000000 },
  { symbol: 'PEPE', name: 'Pepe Coin', basePrice: 0.0000098, change24h: 16.5, volume24hUsd: 480000000 },
  { symbol: 'LTC', name: 'Litecoin', basePrice: 86.4, change24h: 1.45, volume24hUsd: 175000000 },
  { symbol: 'TRX', name: 'TRON', basePrice: 0.162, change24h: 2.8, volume24hUsd: 290000000 },
  { symbol: 'LINK', name: 'Chainlink', basePrice: 17.8, change24h: 4.1, volume24hUsd: 225000000 },
  { symbol: 'DOT', name: 'Polkadot', basePrice: 6.45, change24h: 2.3, volume24hUsd: 142000000 },
  { symbol: 'BCH', name: 'Bitcoin Cash', basePrice: 412, change24h: 1.9, volume24hUsd: 195000000 },
  { symbol: 'SHIB', name: 'Shiba Inu', basePrice: 0.0000185, change24h: 8.2, volume24hUsd: 340000000 },
  { symbol: 'NEAR', name: 'NEAR Protocol', basePrice: 5.6, change24h: 6.1, volume24hUsd: 215000000 },
  { symbol: 'UNI', name: 'Uniswap', basePrice: 9.8, change24h: 3.5, volume24hUsd: 160000000 },
  { symbol: 'APT', name: 'Aptos', basePrice: 8.9, change24h: 4.4, volume24hUsd: 175000000 },
  { symbol: 'ARB', name: 'Arbitrum', basePrice: 0.78, change24h: 2.9, volume24hUsd: 190000000 },
  { symbol: 'OP', name: 'Optimism', basePrice: 1.92, change24h: 3.1, volume24hUsd: 145000000 },
  { symbol: 'ATOM', name: 'Cosmos', basePrice: 6.85, change24h: 1.4, volume24hUsd: 112000000 },
  { symbol: 'ICP', name: 'Internet Computer', basePrice: 9.45, change24h: -0.9, volume24hUsd: 98000000 },
  { symbol: 'FIL', name: 'Filecoin', basePrice: 4.65, change24h: 2.2, volume24hUsd: 118000000 },
  { symbol: 'HBAR', name: 'Hedera', basePrice: 0.142, change24h: 5.1, volume24hUsd: 134000000 },
  { symbol: 'XLM', name: 'Stellar', basePrice: 0.235, change24h: 3.8, volume24hUsd: 158000000 },
  { symbol: 'VET', name: 'VeChain', basePrice: 0.036, change24h: 2.7, volume24hUsd: 64000000 },
  { symbol: 'ALGO', name: 'Algorand', basePrice: 0.245, change24h: 4.1, volume24hUsd: 78000000 },
  { symbol: 'INJ', name: 'Injective', basePrice: 21.4, change24h: 7.4, volume24hUsd: 142000000 },
  { symbol: 'SEI', name: 'Sei Network', basePrice: 0.445, change24h: 6.2, volume24hUsd: 126000000 },
  { symbol: 'TIA', name: 'Celestia', basePrice: 5.95, change24h: 4.9, volume24hUsd: 115000000 },
  { symbol: 'RENDER', name: 'Render Token', basePrice: 6.75, change24h: 8.6, volume24hUsd: 168000000 },
  { symbol: 'FET', name: 'Artificial Superintelligence', basePrice: 1.38, change24h: 7.1, volume24hUsd: 152000000 },
  { symbol: 'JUP', name: 'Jupiter', basePrice: 1.05, change24h: 5.3, volume24hUsd: 132000000 },
  { symbol: 'WIF', name: 'dogwifhat', basePrice: 2.48, change24h: 11.2, volume24hUsd: 295000000 },
  { symbol: 'BONK', name: 'Bonk', basePrice: 0.0000285, change24h: 9.8, volume24hUsd: 240000000 },
  { symbol: 'FLOKI', name: 'Floki', basePrice: 0.000168, change24h: 6.9, volume24hUsd: 185000000 },
  { symbol: 'AAVE', name: 'Aave', basePrice: 168.5, change24h: 4.6, volume24hUsd: 148000000 },
  { symbol: 'MKR', name: 'Maker', basePrice: 1620, change24h: 2.1, volume24hUsd: 89000000 },
  { symbol: 'LDO', name: 'Lido DAO', basePrice: 1.54, change24h: 3.3, volume24hUsd: 74000000 },
  { symbol: 'GRT', name: 'The Graph', basePrice: 0.215, change24h: 4.5, volume24hUsd: 68000000 },
  { symbol: 'IMX', name: 'Immutable', basePrice: 1.48, change24h: 2.6, volume24hUsd: 62000000 },
  { symbol: 'STX', name: 'Stacks', basePrice: 1.94, change24h: 5.4, volume24hUsd: 96000000 },
  { symbol: 'RUNE', name: 'THORChain', basePrice: 4.85, change24h: 3.9, volume24hUsd: 88000000 },
  { symbol: 'ETC', name: 'Ethereum Classic', basePrice: 24.8, change24h: 1.2, volume24hUsd: 105000000 },
  { symbol: 'POL', name: 'Polygon Ecosystem', basePrice: 0.44, change24h: 2.4, volume24hUsd: 116000000 },
  { symbol: 'ONDO', name: 'Ondo Finance', basePrice: 1.18, change24h: 8.9, volume24hUsd: 144000000 }
];

function roundByRef(val: number, reference: number): number {
  if (reference < 0.0001) return Number(val.toFixed(8));
  if (reference < 0.001) return Number(val.toFixed(7));
  if (reference < 1) return Number(val.toFixed(5));
  if (reference < 10) return Number(val.toFixed(4));
  if (reference < 100) return Number(val.toFixed(3));
  return Number(val.toFixed(2));
}

function computeSalomaPrice(symbol: string, sponsorPrice: number): number {
  if (symbol === 'USDT') return 1.0;
  const marginRate = getActiveSponsorMarginPct() / 100;
  return Number((sponsorPrice * (1 + marginRate)).toFixed(8));
}

let marketCache: { updatedAt: number; bybitOnline: boolean; latencyMs: number; coins: Record<string, BackendCoinPrice> } = {
  updatedAt: 0,
  bybitOnline: false,
  latencyMs: 0,
  coins: Object.fromEntries(
    MARKET_DEFAULTS.map(d => [
      d.symbol,
      {
        symbol: d.symbol,
        name: d.name,
        bybitPrice: d.basePrice,
        salomaPrice: computeSalomaPrice(d.symbol, d.basePrice),
        change24h: d.change24h,
        high24h: roundByRef(d.basePrice * 1.025, d.basePrice),
        low24h: roundByRef(d.basePrice * 0.975, d.basePrice),
        volume24hUsd: d.volume24hUsd
      }
    ])
  )
};

function recomputeMarketSalomaPrices() {
  for (const sym of Object.keys(marketCache.coins)) {
    const cur = marketCache.coins[sym];
    if (!cur) continue;
    marketCache.coins[sym] = {
      ...cur,
      salomaPrice: computeSalomaPrice(sym, cur.bybitPrice)
    };
  }
  marketCache.updatedAt = Date.now();
}

function buildAdminMarketComparison() {
  const activeMarginPct = getActiveSponsorMarginPct();
  const sponsorFeePct = Number((BYBIT_HIDDEN_FEE_RATE * 100).toFixed(4));
  return Object.values(marketCache.coins).map(c => {
    const sponsorPrice = Number(c.bybitPrice.toFixed(8));
    const clientPrice =
      c.symbol === 'USDT'
        ? 1.0
        : Number((sponsorPrice * (1 + activeMarginPct / 100)).toFixed(8));
    const estimatedFee =
      c.symbol === 'USDT' ? 0 : Number((sponsorPrice * BYBIT_HIDDEN_FEE_RATE).toFixed(8));
    let estimatedNetProfit = 0;
    if (c.symbol !== 'USDT' && Math.abs(activeMarginPct - sponsorFeePct) >= 1e-9) {
      const rawNet = Number((clientPrice - sponsorPrice - estimatedFee).toFixed(8));
      estimatedNetProfit = Math.abs(rawNet) < 1e-8 ? 0 : rawNet;
    }
    const rawSpread = Number((clientPrice - sponsorPrice).toFixed(8));
    return {
      symbol: c.symbol,
      name: c.name,
      bybitPrice: sponsorPrice,
      sponsorPrice,
      marginPct: activeMarginPct,
      salomaPrice: clientPrice,
      clientPrice,
      estimatedFee,
      estimatedNetProfit,
      spreadDiff: Math.abs(rawSpread) < 1e-8 ? 0 : rawSpread,
      spreadPct: Number((((clientPrice - sponsorPrice) / (sponsorPrice || 1)) * 100).toFixed(3)),
      bybitHiddenFeePct: sponsorFeePct,
      change24h: c.change24h
    };
  });
}

let refreshMarketPromise: Promise<void> | null = null;
const wsStatus: Record<BrokerExchangeId, boolean> = { bybit: false, okx: false, binance: false };
let wssPrices: WebSocketServer | null = null;

function isAnyExchangeWsOnline(): boolean {
  return wsStatus.bybit || wsStatus.okx || wsStatus.binance;
}

function buildPublicCoin(c: BackendCoinPrice) {
  return {
    symbol: c.symbol,
    name: c.name,
    price: c.salomaPrice,
    change24h: c.change24h,
    high24h: c.high24h,
    low24h: c.low24h,
    volume24hUsd: c.volume24hUsd
  };
}

function buildSnapshotPayload() {
  return {
    type: 'snapshot',
    activeExchange: getActiveExchangeUpper(),
    wsOnline: isAnyExchangeWsOnline() || marketCache.bybitOnline,
    salomaFees: getPublicSalomaFees(),
    coins: Object.values(marketCache.coins).map(buildPublicCoin),
    updatedAt: marketCache.updatedAt || Date.now()
  };
}

function broadcastWs(payload: unknown) {
  if (!wssPrices || wssPrices.clients.size === 0) return;
  const serialized = JSON.stringify(payload);
  for (const client of wssPrices.clients) {
    if (client.readyState === WebSocket.OPEN) {
      try {
        client.send(serialized);
      } catch {
        // ignore closed socket race
      }
    }
  }
}

function applyExternalTickerUpdate(
  source: BrokerExchangeId,
  rawSym: string,
  tick: { last: number; pct24h?: number; high24h?: number; low24h?: number; volUsd?: number }
) {
  const sym = rawSym.toUpperCase().trim();
  if (sym === 'USDT' || sym === 'SALOMA') return;
  const cur = marketCache.coins[sym];
  if (!cur) return;
  if (!Number.isFinite(tick.last) || tick.last <= 0) return;

  // Prefer active primary exchange WebSocket; fall back if primary is offline
  if (source !== brokerApisStore.primaryApi && wsStatus[brokerApisStore.primaryApi]) {
    return;
  }

  const exactPrice = roundByRef(tick.last, tick.last);
  const nextSalomaPrice = computeSalomaPrice(sym, tick.last);
  const nextChange =
    typeof tick.pct24h === 'number' && Number.isFinite(tick.pct24h)
      ? Number(tick.pct24h.toFixed(2))
      : cur.change24h;
  const nextHigh =
    typeof tick.high24h === 'number' && tick.high24h > 0
      ? computeSalomaPrice(sym, tick.high24h)
      : cur.high24h;
  const nextLow =
    typeof tick.low24h === 'number' && tick.low24h > 0
      ? computeSalomaPrice(sym, tick.low24h)
      : cur.low24h;
  const nextVol =
    typeof tick.volUsd === 'number' && tick.volUsd > 0 ? tick.volUsd : cur.volume24hUsd;

  const changed =
    cur.salomaPrice !== nextSalomaPrice ||
    cur.change24h !== nextChange ||
    cur.volume24hUsd !== nextVol;

  const updated: BackendCoinPrice = {
    ...cur,
    bybitPrice: exactPrice,
    salomaPrice: nextSalomaPrice,
    change24h: nextChange,
    high24h: nextHigh,
    low24h: nextLow,
    volume24hUsd: nextVol
  };

  marketCache.coins[sym] = updated;
  marketCache.bybitOnline = true;
  marketCache.updatedAt = Date.now();

  triggerPriceAlertNotifications(sym, nextSalomaPrice);

  if (changed) {
    broadcastWs({
      type: 'tick',
      activeExchange: getActiveExchangeUpper(),
      wsOnline: true,
      coin: buildPublicCoin(updated),
      updatedAt: marketCache.updatedAt
    });
  }
}

interface BybitSpotLiveTickerEntry {
  symbol: string;
  price: number;
  prevPrice24h: number;
  change24hPct: number;
  high24h: number;
  low24h: number;
  turnover24h: number;
  updatedAt: number;
}

interface BybitSpotOrderbookPressure {
  bids: Map<string, number>;
  asks: Map<string, number>;
  buyerPct: number;
  sellerPct: number;
  bidUsdt: number;
  askUsdt: number;
  bestBid: number;
  bestAsk: number;
  updatedAt: number;
}

const bybitSpotAllTickers = new Map<string, BybitSpotLiveTickerEntry>();
const bybitSpotOrderbookStore = new Map<string, BybitSpotOrderbookPressure>();
const bybitSpotPriceRing1m = new Map<string, Array<{ ts: number; price: number }>>();
const bybitSpotSeeded1m = new Map<
  string,
  { ts: number; price: number; start0: number; open0: number; close0: number; open1: number; close1: number; open2: number }
>();
const bybitSpot1mSeedInFlight = new Set<string>();
const subscribedBybitSpotTickers = new Set<string>();
const subscribedBybitSpotOrderbooks = new Set<string>();
const dirtySpotBatchSymbols = new Set<string>();
const clientSpotSubscriptions = new WeakMap<
  WebSocket,
  {
    symbol: string;
    filterOpen: boolean;
    lastSentKey: string;
    manualCoinA?: string;
    manualCoinB?: string;
    lastManualKey?: string;
    lastManualPushAt?: number;
  }
>();
let bybitSpotWsClient: WebSocket | null = null;
let spotBroadcastTimer: NodeJS.Timeout | null = null;
const spotObSeedInFlight = new Set<string>();

function recordBybitSpot1mSample(symRaw: string, price: number) {
  if (!Number.isFinite(price) || price <= 0) return;
  const sym = symRaw.toUpperCase().replace(/USDT$/i, '').trim();
  if (!sym || sym === 'USDT') return;
  const now = Date.now();
  let ring = bybitSpotPriceRing1m.get(sym);
  if (!ring) {
    ring = [];
    bybitSpotPriceRing1m.set(sym, ring);
  }
  const last = ring[ring.length - 1];
  if (!last || now - last.ts >= 90) {
    ring.push({ ts: now, price });
    while (ring.length > 0 && now - ring[0].ts > 70_000) {
      ring.shift();
    }
  } else {
    last.price = price;
  }
}

async function seedBybitSpot1mBaseline(symRaw: string) {
  const sym = symRaw.toUpperCase().replace(/[^A-Z0-9]/g, '').trim();
  if (!sym || sym === 'USDT' || bybitSpot1mSeedInFlight.has(sym)) return;
  const existing = bybitSpotSeeded1m.get(sym);
  if (existing && Date.now() - existing.ts < 12_000) return;
  bybitSpot1mSeedInFlight.add(sym);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2800);
  try {
    const domains = ['https://api.bybit.com', 'https://api.bytick.com'];
    for (const baseUrl of domains) {
      try {
        const r = await fetch(
          `${baseUrl}/v5/market/kline?category=spot&symbol=${encodeURIComponent(sym)}USDT&interval=1&limit=3`,
          { headers: { Accept: 'application/json' }, signal: controller.signal }
        );
        if (!r.ok) continue;
        const j = (await r.json()) as {
          retCode?: number;
          result?: { list?: Array<[string, string, string, string, string]> };
        };
        const rows = j?.retCode === 0 && Array.isArray(j?.result?.list) ? j.result.list : [];
        if (rows.length === 0) continue;
        const row0 = rows[0];
        const row1 = rows[1] || rows[0];
        const row2 = rows[2] || row1;
        const start0 = Number(row0[0]) || Date.now();
        const open0 = parseFloat(row0[1]) || parseFloat(row0[4]) || 0;
        const close0 = parseFloat(row0[4]) || open0;
        const open1 = parseFloat(row1[1]) || parseFloat(row1[4]) || open0;
        const close1 = parseFloat(row1[4]) || open0;
        const open2 = parseFloat(row2[1]) || open1;
        const now = Date.now();
        const elapsed = Math.max(0, Math.min(1, (now - start0) / 60_000));
        const ref60 = open1 > 0 && close1 > 0 ? open1 + (close1 - open1) * elapsed : open1;
        if (ref60 > 0) {
          bybitSpotSeeded1m.set(sym, {
            ts: now,
            price: ref60,
            start0,
            open0,
            close0,
            open1,
            close1,
            open2
          });
        }
        break;
      } catch {
        // try mirror domain
      }
    }
  } catch {
    // ignore transient seed error
  } finally {
    clearTimeout(timer);
    bybitSpot1mSeedInFlight.delete(sym);
  }
}

function getInterpolatedSeed60sPrice(
  seeded: { ts: number; price: number; start0: number; open0: number; close0: number; open1: number; close1: number; open2: number },
  now: number
): number {
  const sinceStart0 = now - seeded.start0;
  if (sinceStart0 >= 0 && sinceStart0 <= 60_000) {
    const frac = sinceStart0 / 60_000;
    return seeded.open1 + (seeded.close1 - seeded.open1) * frac;
  }
  if (sinceStart0 > 60_000 && sinceStart0 <= 120_000) {
    const frac = (sinceStart0 - 60_000) / 60_000;
    return seeded.open0 + (seeded.close0 - seeded.open0) * frac;
  }
  return seeded.price;
}

function computeBybitLive1mPct(symRaw: string, currentPrice: number): number {
  if (!Number.isFinite(currentPrice) || currentPrice <= 0) return 0;
  const sym = symRaw.toUpperCase().replace(/USDT$/i, '').trim();
  const now = Date.now();
  const ring = bybitSpotPriceRing1m.get(sym);
  let refPrice = 0;

  if (ring && ring.length > 0 && now - ring[0].ts >= 58_000) {
    const targetTs = now - 60_000;
    let refSample = ring[0];
    let bestDiff = Math.abs(ring[0].ts - targetTs);
    for (let i = 1; i < ring.length; i++) {
      const diff = Math.abs(ring[i].ts - targetTs);
      if (diff <= bestDiff) {
        bestDiff = diff;
        refSample = ring[i];
      }
    }
    refPrice = refSample.price;
  } else {
    const seeded = bybitSpotSeeded1m.get(sym);
    if (seeded && seeded.price > 0) {
      refPrice = getInterpolatedSeed60sPrice(seeded, now);
    } else if (ring && ring.length > 0) {
      refPrice = ring[0].price;
    }
  }

  // Anti-self-comparison guard: if interpolated baseline happens to equal currentPrice while real ticks show movement, use earliest ring tick
  if (refPrice > 0 && Math.abs(currentPrice - refPrice) < 1e-12) {
    if (ring && ring.length > 0 && Math.abs(currentPrice - ring[0].price) >= 1e-12) {
      refPrice = ring[0].price;
    } else {
      const seeded = bybitSpotSeeded1m.get(sym);
      if (seeded && seeded.open1 > 0 && Math.abs(currentPrice - seeded.open1) >= 1e-12) {
        refPrice = seeded.open1;
      } else if (seeded && seeded.open2 > 0 && Math.abs(currentPrice - seeded.open2) >= 1e-12) {
        refPrice = seeded.open2;
      }
    }
  }

  if (refPrice <= 0) return 0;
  return Number((((currentPrice - refPrice) / refPrice) * 100).toFixed(4));
}

function applyBybitSpotOrderbookDelta(
  symRaw: string,
  isSnapshot: boolean,
  rawBids: Array<[string, string]>,
  rawAsks: Array<[string, string]>
) {
  const sym = symRaw.toUpperCase().replace(/USDT$/i, '').trim();
  if (!sym || sym === 'USDT') return;

  let entry = bybitSpotOrderbookStore.get(sym);
  if (!entry || isSnapshot) {
    entry = {
      bids: new Map<string, number>(),
      asks: new Map<string, number>(),
      buyerPct: 50,
      sellerPct: 50,
      bidUsdt: 0,
      askUsdt: 0,
      bestBid: 0,
      bestAsk: 0,
      updatedAt: Date.now()
    };
    bybitSpotOrderbookStore.set(sym, entry);
  }

  for (const [pStr, qStr] of rawBids) {
    const pNum = parseFloat(pStr);
    if (!Number.isFinite(pNum) || pNum <= 0) continue;
    const pKey = String(pNum);
    const q = parseFloat(qStr);
    if (!Number.isFinite(q) || q <= 0) {
      entry.bids.delete(pKey);
    } else {
      entry.bids.set(pKey, q);
    }
  }
  for (const [pStr, qStr] of rawAsks) {
    const pNum = parseFloat(pStr);
    if (!Number.isFinite(pNum) || pNum <= 0) continue;
    const pKey = String(pNum);
    const q = parseFloat(qStr);
    if (!Number.isFinite(q) || q <= 0) {
      entry.asks.delete(pKey);
    } else {
      entry.asks.set(pKey, q);
    }
  }

  const sortedBids = Array.from(entry.bids.entries())
    .map(([p, q]) => [parseFloat(p), q] as const)
    .filter(([p, q]) => Number.isFinite(p) && p > 0 && Number.isFinite(q) && q > 0)
    .sort((a, b) => b[0] - a[0])
    .slice(0, 25);

  const sortedAsks = Array.from(entry.asks.entries())
    .map(([p, q]) => [parseFloat(p), q] as const)
    .filter(([p, q]) => Number.isFinite(p) && p > 0 && Number.isFinite(q) && q > 0)
    .sort((a, b) => a[0] - b[0])
    .slice(0, 25);

  if (entry.bids.size > 120) {
    entry.bids = new Map(sortedBids.map(([p, q]) => [String(p), q]));
  }
  if (entry.asks.size > 120) {
    entry.asks = new Map(sortedAsks.map(([p, q]) => [String(p), q]));
  }

  const bidUsdt = sortedBids.reduce((acc, [p, q]) => acc + p * q, 0);
  const askUsdt = sortedAsks.reduce((acc, [p, q]) => acc + p * q, 0);
  const totalUsdt = bidUsdt + askUsdt;
  const buyerPct = totalUsdt > 0 ? Number(((bidUsdt / totalUsdt) * 100).toFixed(1)) : 50;
  const sellerPct = Number((100 - buyerPct).toFixed(1));

  entry.bidUsdt = Number(bidUsdt.toFixed(2));
  entry.askUsdt = Number(askUsdt.toFixed(2));
  entry.buyerPct = buyerPct;
  entry.sellerPct = sellerPct;
  entry.bestBid = sortedBids[0]?.[0] || entry.bestBid;
  entry.bestAsk = sortedAsks[0]?.[0] || entry.bestAsk;
  entry.updatedAt = Date.now();
  if (entry.bestBid > 0 && entry.bestAsk > 0) {
    recordBybitSpot1mSample(sym, (entry.bestBid + entry.bestAsk) / 2);
  }
}

async function seedBybitOrderbookSnapshotRest(symRaw: string) {
  const sym = symRaw.toUpperCase().replace(/[^A-Z0-9]/g, '').trim();
  if (!sym || sym === 'USDT' || spotObSeedInFlight.has(sym)) return;
  spotObSeedInFlight.add(sym);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
  try {
    const r = await fetch(
      `https://api.bybit.com/v5/market/orderbook?category=spot&symbol=${encodeURIComponent(sym)}USDT&limit=25`,
      { headers: { Accept: 'application/json' }, signal: controller.signal }
    );
    if (r.ok) {
      const j = (await r.json()) as {
        retCode?: number;
        result?: { b?: Array<[string, string]>; a?: Array<[string, string]> };
      };
      if (j?.retCode === 0 && j.result && !bybitSpotOrderbookStore.has(sym)) {
        applyBybitSpotOrderbookDelta(sym, true, j.result.b || [], j.result.a || []);
      }
    }
  } catch {
    // ignore transient REST seed error
  } finally {
    clearTimeout(timer);
    spotObSeedInFlight.delete(sym);
  }
}

function ensureBybitSpotSymbolSubscribed(symRaw: string) {
  const sym = String(symRaw || 'BTC')
    .toUpperCase()
    .replace(/\/USDT$/i, '')
    .replace(/USDT$/i, '')
    .trim();
  if (!sym || sym === 'USDT' || sym === 'SALOMA') return;

  const args: string[] = [];
  if (!subscribedBybitSpotTickers.has(sym)) {
    subscribedBybitSpotTickers.add(sym);
    args.push(`tickers.${sym}USDT`);
  }
  if (!subscribedBybitSpotOrderbooks.has(sym)) {
    if (subscribedBybitSpotOrderbooks.size > 20) {
      const oldest = subscribedBybitSpotOrderbooks.values().next().value;
      if (oldest && oldest !== sym) {
        subscribedBybitSpotOrderbooks.delete(oldest);
        if (bybitSpotWsClient && bybitSpotWsClient.readyState === WebSocket.OPEN) {
          try {
            bybitSpotWsClient.send(
              JSON.stringify({ op: 'unsubscribe', args: [`orderbook.50.${oldest}USDT`] })
            );
          } catch {
            // ignore
          }
        }
      }
    }
    subscribedBybitSpotOrderbooks.add(sym);
    args.push(`orderbook.50.${sym}USDT`);
  }

  if (args.length > 0 && bybitSpotWsClient && bybitSpotWsClient.readyState === WebSocket.OPEN) {
    try {
      bybitSpotWsClient.send(JSON.stringify({ op: 'subscribe', args }));
    } catch {
      // ignore
    }
  }

  if (!bybitSpotOrderbookStore.has(sym)) {
    void seedBybitOrderbookSnapshotRest(sym);
  }
}

async function seedAndSubscribeAllBybitSpotPairs(ws: WebSocket) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 7000);
  try {
    const domains = ['https://api.bybit.com', 'https://api.bytick.com'];
    for (const baseUrl of domains) {
      try {
        const r = await fetch(`${baseUrl}/v5/market/tickers?category=spot`, {
          headers: { Accept: 'application/json', 'User-Agent': 'SalomaTradingPlatform/1.0' },
          signal: controller.signal
        });
        if (!r.ok) continue;
        const j = (await r.json()) as {
          retCode?: number;
          result?: {
            list?: Array<{
              symbol?: string;
              lastPrice?: string;
              prevPrice24h?: string;
              price24hPcnt?: string;
              highPrice24h?: string;
              lowPrice24h?: string;
              turnover24h?: string;
            }>;
          };
        };
        const rows = j?.retCode === 0 && Array.isArray(j?.result?.list) ? j.result.list : [];
        if (rows.length === 0) continue;

        const toSub: string[] = [];
        for (const row of rows) {
          if (typeof row.symbol !== 'string' || !row.symbol.endsWith('USDT')) continue;
          const sym = row.symbol.slice(0, -4).toUpperCase().trim();
          if (!sym || sym === 'USDT' || sym === 'USDC' || sym === 'DAI' || sym === 'FDUSD' || sym === 'TUSD') {
            continue;
          }
          const last = parseFloat(row.lastPrice || '') || 0;
          if (last <= 0) continue;
          const prev24h = parseFloat(row.prevPrice24h || '') || 0;
          const rawPcnt = parseFloat(row.price24hPcnt || '');
          const change24hPct =
            prev24h > 0
              ? Number((((last - prev24h) / prev24h) * 100).toFixed(4))
              : Number(((!Number.isNaN(rawPcnt) ? rawPcnt : 0) * 100).toFixed(4));
          const high24h = parseFloat(row.highPrice24h || '') || last;
          const low24h = parseFloat(row.lowPrice24h || '') || last;
          const turnover24h = parseFloat(row.turnover24h || '') || 0;

          bybitSpotAllTickers.set(sym, {
            symbol: sym,
            price: last,
            prevPrice24h: prev24h,
            change24hPct,
            high24h,
            low24h,
            turnover24h,
            updatedAt: Date.now()
          });
          bybitSpotPriceFallbackMap.set(sym, last);
          dirtySpotBatchSymbols.add(sym);

          if (!subscribedBybitSpotTickers.has(sym)) {
            subscribedBybitSpotTickers.add(sym);
            toSub.push(`tickers.${sym}USDT`);
          }
        }

        if (ws.readyState === WebSocket.OPEN && toSub.length > 0) {
          for (let i = 0; i < toSub.length; i += 10) {
            ws.send(JSON.stringify({ op: 'subscribe', args: toSub.slice(i, i + 10) }));
          }
        }
        break;
      } catch {
        // try mirror
      }
    }
  } finally {
    clearTimeout(timer);
  }
}

function buildSpotLiveTickPayload(symRaw: string) {
  const sym = String(symRaw || 'BTC')
    .toUpperCase()
    .replace(/\/USDT$/i, '')
    .replace(/USDT$/i, '')
    .trim();
  const ticker = bybitSpotAllTickers.get(sym);
  const ob = bybitSpotOrderbookStore.get(sym);
  const fallbackCoin = marketCache.bybitOnline ? marketCache.coins[sym] : undefined;
  const price =
    ticker && ticker.price > 0
      ? ticker.price
      : fallbackCoin && fallbackCoin.bybitPrice > 0
      ? fallbackCoin.bybitPrice
      : 0;
  const prevPrice24h = ticker?.prevPrice24h || 0;
  const changePct =
    price > 0 && prevPrice24h > 0
      ? Number((((price - prevPrice24h) / prevPrice24h) * 100).toFixed(4))
      : ticker
      ? ticker.change24hPct
      : fallbackCoin
      ? Number(fallbackCoin.change24h.toFixed(4))
      : 0;

  return {
    type: 'spot_live' as const,
    symbol: sym,
    price,
    prevPrice24h,
    changePct,
    buyerPct: ob ? ob.buyerPct : 50,
    sellerPct: ob ? ob.sellerPct : 50,
    bidUsdt: ob ? ob.bidUsdt : 0,
    askUsdt: ob ? ob.askUsdt : 0,
    bestBid: ob ? ob.bestBid : 0,
    bestAsk: ob ? ob.bestAsk : 0,
    ts: Date.now()
  };
}

function buildManualCoinLiveTick(symRaw: string) {
  const sym = String(symRaw || 'BTC')
    .toUpperCase()
    .replace(/\/USDT$/i, '')
    .replace(/USDT$/i, '')
    .trim();
  const ob = bybitSpotOrderbookStore.get(sym);
  const ticker = bybitSpotAllTickers.get(sym);
  const price =
    ob && ob.bestBid > 0 && ob.bestAsk > 0
      ? (ob.bestBid + ob.bestAsk) / 2
      : ticker?.price || 0;
  const bestBid = ob?.bestBid || price;
  const bestAsk = ob?.bestAsk || price;
  return {
    symbol: sym,
    price,
    change24hPct: ticker?.change24hPct ?? 0,
    pctLive1m: computeBybitLive1mPct(sym, price),
    bestBid,
    bestAsk,
    spreadPct:
      bestBid > 0 && bestAsk > bestBid
        ? Number((((bestAsk - bestBid) / bestBid) * 100).toFixed(4))
        : 0,
    bidDepthUsdt: ob?.bidUsdt || 0,
    askDepthUsdt: ob?.askUsdt || 0,
    buyPressurePct: ob ? ob.buyerPct : 50,
    sellPressurePct: ob ? ob.sellerPct : 50
  };
}

function startSpotLiveBroadcastLoop() {
  if (spotBroadcastTimer) return;
  spotBroadcastTimer = setInterval(() => {
    if (!wssPrices || wssPrices.clients.size === 0) return;

    let batchPayloadStr: string | null = null;
    if (dirtySpotBatchSymbols.size > 0) {
      const items: Array<[string, number, number]> = [];
      for (const s of dirtySpotBatchSymbols) {
        const rec = bybitSpotAllTickers.get(s);
        if (rec && rec.price > 0) {
          items.push([s, rec.price, rec.change24hPct]);
        }
        if (items.length >= 80) break;
      }
      for (const [s] of items) {
        dirtySpotBatchSymbols.delete(s);
      }
      if (items.length > 0) {
        batchPayloadStr = JSON.stringify({
          type: 'spot_batch',
          items,
          ts: Date.now()
        });
      }
    }

    const nowMs = Date.now();
    for (const client of wssPrices.clients) {
      if (client.readyState !== WebSocket.OPEN) continue;
      const sub = clientSpotSubscriptions.get(client) || {
        symbol: 'BTC',
        filterOpen: false,
        lastSentKey: ''
      };
      const payload = buildSpotLiveTickPayload(sub.symbol);
      const key = `${payload.symbol}|${payload.price}|${payload.changePct}|${payload.buyerPct}|${payload.sellerPct}`;
      if (key !== sub.lastSentKey) {
        sub.lastSentKey = key;
        clientSpotSubscriptions.set(client, sub);
        try {
          client.send(JSON.stringify(payload));
        } catch {
          // ignore closed socket
        }
      }
      if (sub.manualCoinA && sub.manualCoinB) {
        void seedBybitSpot1mBaseline(sub.manualCoinA);
        void seedBybitSpot1mBaseline(sub.manualCoinB);
        const cA = buildManualCoinLiveTick(sub.manualCoinA);
        const cB = buildManualCoinLiveTick(sub.manualCoinB);
        const mKey = `${cA.symbol}:${cA.price}:${cA.pctLive1m}:${cA.bestBid}:${cA.bestAsk}:${cA.buyPressurePct}|${cB.symbol}:${cB.price}:${cB.pctLive1m}:${cB.bestBid}:${cB.bestAsk}:${cB.buyPressurePct}`;
        const elapsedSincePush = nowMs - (sub.lastManualPushAt || 0);
        if (mKey !== sub.lastManualKey || elapsedSincePush >= 200) {
          sub.lastManualKey = mKey;
          sub.lastManualPushAt = nowMs;
          clientSpotSubscriptions.set(client, sub);
          try {
            client.send(
              JSON.stringify({
                type: 'manual_live',
                coinA: cA,
                coinB: cB,
                ts: nowMs
              })
            );
          } catch {
            // ignore closed socket
          }
        }
      }
      if (batchPayloadStr && sub.filterOpen) {
        try {
          client.send(batchPayloadStr);
        } catch {
          // ignore closed socket
        }
      }
    }
  }, 100);
}

let wsStarted = false;
function startExchangeWebSockets() {
  if (wsStarted) return;
  wsStarted = true;

  const streamSymbols = MARKET_DEFAULTS.map(c => c.symbol).filter(
    s => s !== 'USDT' && s !== 'SALOMA'
  );

  // 1) BYBIT V5 SPOT WEBSOCKET (ALL USDT TICKERS + DYNAMIC ORDERBOOK.50 0.1s)
  const connectBybit = () => {
    let pingTimer: NodeJS.Timeout | null = null;
    try {
      const ws = new WebSocket('wss://stream.bybit.com/v5/public/spot');
      bybitSpotWsClient = ws;
      ws.on('open', () => {
        wsStatus.bybit = true;
        for (let i = 0; i < streamSymbols.length; i += 10) {
          const args = streamSymbols.slice(i, i + 10).map(s => `tickers.${s}USDT`);
          ws.send(JSON.stringify({ op: 'subscribe', args }));
        }
        for (const sym of streamSymbols) {
          subscribedBybitSpotTickers.add(sym.toUpperCase());
        }
        // Re-subscribe any active Spot orderbook symbols
        for (const obSym of subscribedBybitSpotOrderbooks) {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ op: 'subscribe', args: [`orderbook.50.${obSym}USDT`] }));
          }
        }
        // Subscribe to ALL Bybit Spot USDT pairs for real-time 0.1s Filtre & coin updates
        void seedAndSubscribeAllBybitSpotPairs(ws);
        pingTimer = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ op: 'ping' }));
          }
        }, 18000);
      });
      ws.on('message', data => {
        try {
          const msg = JSON.parse(data.toString()) as {
            topic?: string;
            type?: 'snapshot' | 'delta';
            ts?: number;
            data?: {
              symbol?: string;
              lastPrice?: string;
              prevPrice24h?: string;
              price24hPcnt?: string;
              highPrice24h?: string;
              lowPrice24h?: string;
              turnover24h?: string;
              s?: string;
              b?: Array<[string, string]>;
              a?: Array<[string, string]>;
            };
          };
          if (msg.topic?.startsWith('tickers.') && msg.data) {
            const sym = (msg.data.symbol || msg.topic.replace('tickers.', '')).replace(/USDT$/i, '').toUpperCase().trim();
            const last = parseFloat(msg.data.lastPrice || '');
            const prev24h = parseFloat(msg.data.prevPrice24h || '');
            const rawPcnt = msg.data.price24hPcnt !== undefined ? parseFloat(msg.data.price24hPcnt) * 100 : undefined;
            const prevRec = bybitSpotAllTickers.get(sym);
            const effectiveLast = !Number.isNaN(last) && last > 0 ? last : prevRec?.price || 0;
            const effectivePrev24h = !Number.isNaN(prev24h) && prev24h > 0 ? prev24h : prevRec?.prevPrice24h || 0;
            const livePct =
              effectiveLast > 0 && effectivePrev24h > 0
                ? Number((((effectiveLast - effectivePrev24h) / effectivePrev24h) * 100).toFixed(4))
                : rawPcnt !== undefined && Number.isFinite(rawPcnt)
                ? Number(rawPcnt.toFixed(4))
                : prevRec?.change24hPct ?? 0;

            if (effectiveLast > 0) {
              const high24h = msg.data.highPrice24h ? parseFloat(msg.data.highPrice24h) : prevRec?.high24h || effectiveLast;
              const low24h = msg.data.lowPrice24h ? parseFloat(msg.data.lowPrice24h) : prevRec?.low24h || effectiveLast;
              const turnover24h = msg.data.turnover24h ? parseFloat(msg.data.turnover24h) : prevRec?.turnover24h || 0;
              bybitSpotAllTickers.set(sym, {
                symbol: sym,
                price: effectiveLast,
                prevPrice24h: effectivePrev24h,
                change24hPct: livePct,
                high24h: Number.isFinite(high24h) && high24h > 0 ? high24h : effectiveLast,
                low24h: Number.isFinite(low24h) && low24h > 0 ? low24h : effectiveLast,
                turnover24h: Number.isFinite(turnover24h) ? turnover24h : 0,
                updatedAt: Date.now()
              });
              bybitSpotPriceFallbackMap.set(sym, effectiveLast);
              const obForSample = bybitSpotOrderbookStore.get(sym);
              if (!obForSample || obForSample.bestBid <= 0 || obForSample.bestAsk <= 0) {
                recordBybitSpot1mSample(sym, effectiveLast);
              }
              dirtySpotBatchSymbols.add(sym);

              applyExternalTickerUpdate('bybit', sym, {
                last: effectiveLast,
                pct24h: livePct,
                high24h: Number.isFinite(high24h) && high24h > 0 ? high24h : undefined,
                low24h: Number.isFinite(low24h) && low24h > 0 ? low24h : undefined,
                volUsd: Number.isFinite(turnover24h) && turnover24h > 0 ? turnover24h : undefined
              });
            }
          } else if (msg.topic?.startsWith('orderbook.50.') && msg.data) {
            const sym = (msg.data.s || msg.topic.replace('orderbook.50.', '')).replace(/USDT$/i, '').toUpperCase().trim();
            applyBybitSpotOrderbookDelta(sym, msg.type === 'snapshot', msg.data.b || [], msg.data.a || []);
          }
        } catch {
          // ignore malformed frame
        }
      });
      const cleanup = () => {
        wsStatus.bybit = false;
        if (bybitSpotWsClient === ws) bybitSpotWsClient = null;
        if (pingTimer) clearInterval(pingTimer);
        setTimeout(connectBybit, 2000);
      };
      ws.on('close', cleanup);
      ws.on('error', () => {
        try {
          ws.terminate();
        } catch {
          // ignore
        }
      });
    } catch {
      wsStatus.bybit = false;
      setTimeout(connectBybit, 3000);
    }
  };

  // 2) OKX V5 PUBLIC WEBSOCKET
  const connectOkx = () => {
    let pingTimer: NodeJS.Timeout | null = null;
    try {
      const ws = new WebSocket('wss://ws.okx.com:8443/ws/v5/public');
      ws.on('open', () => {
        wsStatus.okx = true;
        for (let i = 0; i < streamSymbols.length; i += 20) {
          const args = streamSymbols.slice(i, i + 20).map(s => ({ channel: 'tickers', instId: `${s}-USDT` }));
          ws.send(JSON.stringify({ op: 'subscribe', args }));
        }
        pingTimer = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send('ping');
          }
        }, 20000);
      });
      ws.on('message', data => {
        const raw = data.toString();
        if (raw === 'pong') return;
        try {
          const msg = JSON.parse(raw) as {
            arg?: { channel?: string };
            data?: Array<{
              instId?: string;
              last?: string;
              open24h?: string;
              high24h?: string;
              low24h?: string;
              volCcy24h?: string;
            }>;
          };
          if (msg.arg?.channel === 'tickers' && Array.isArray(msg.data)) {
            for (const row of msg.data) {
              if (!row.instId || !row.instId.endsWith('-USDT')) continue;
              const sym = row.instId.replace('-USDT', '');
              const last = parseFloat(row.last || '');
              const open = parseFloat(row.open24h || '');
              if (!Number.isNaN(last) && last > 0) {
                applyExternalTickerUpdate('okx', sym, {
                  last,
                  pct24h: !Number.isNaN(open) && open > 0 ? ((last - open) / open) * 100 : undefined,
                  high24h: row.high24h ? parseFloat(row.high24h) : undefined,
                  low24h: row.low24h ? parseFloat(row.low24h) : undefined,
                  volUsd: row.volCcy24h ? parseFloat(row.volCcy24h) : undefined
                });
              }
            }
          }
        } catch {
          // ignore malformed frame
        }
      });
      const cleanup = () => {
        wsStatus.okx = false;
        if (pingTimer) clearInterval(pingTimer);
        setTimeout(connectOkx, 3000);
      };
      ws.on('close', cleanup);
      ws.on('error', () => {
        try {
          ws.terminate();
        } catch {
          // ignore
        }
      });
    } catch {
      wsStatus.okx = false;
      setTimeout(connectOkx, 5000);
    }
  };

  // 3) BINANCE SPOT ALL MINI-TICKERS WEBSOCKET
  const connectBinance = () => {
    try {
      const ws = new WebSocket('wss://stream.binance.com:9443/ws/!miniTicker@arr');
      ws.on('open', () => {
        wsStatus.binance = true;
      });
      ws.on('message', data => {
        try {
          const list = JSON.parse(data.toString()) as Array<{
            s?: string;
            c?: string;
            o?: string;
            h?: string;
            l?: string;
            q?: string;
          }>;
          if (!Array.isArray(list)) return;
          for (const row of list) {
            if (!row.s || !row.s.endsWith('USDT')) continue;
            const sym = row.s.replace(/USDT$/i, '');
            if (!marketCache.coins[sym]) continue;
            const last = parseFloat(row.c || '');
            const open = parseFloat(row.o || '');
            if (!Number.isNaN(last) && last > 0) {
              applyExternalTickerUpdate('binance', sym, {
                last,
                pct24h: !Number.isNaN(open) && open > 0 ? ((last - open) / open) * 100 : undefined,
                high24h: row.h ? parseFloat(row.h) : undefined,
                low24h: row.l ? parseFloat(row.l) : undefined,
                volUsd: row.q ? parseFloat(row.q) : undefined
              });
            }
          }
        } catch {
          // ignore malformed frame
        }
      });
      const cleanup = () => {
        wsStatus.binance = false;
        setTimeout(connectBinance, 3000);
      };
      ws.on('close', cleanup);
      ws.on('error', () => {
        try {
          ws.terminate();
        } catch {
          // ignore
        }
      });
    } catch {
      wsStatus.binance = false;
      setTimeout(connectBinance, 5000);
    }
  };

  connectBybit();
  connectOkx();
  connectBinance();
  startSpotLiveBroadcastLoop();
}

async function fetchSpotTickersFromProvider(
  provider: BrokerExchangeId,
  signal: AbortSignal
): Promise<Map<string, { last: number; pct24h: number; high24h: number; low24h: number; volUsd: number }>> {
  const out = new Map<string, { last: number; pct24h: number; high24h: number; low24h: number; volUsd: number }>();

  if (provider === 'bybit') {
    const res = await fetch('https://api.bybit.com/v5/market/tickers?category=spot', { signal });
    if (!res.ok) throw new Error(`Bybit HTTP ${res.status}`);
    const json = (await res.json()) as {
      result?: {
        list?: Array<{
          symbol?: string;
          lastPrice?: string;
          price24hPcnt?: string;
          highPrice24h?: string;
          lowPrice24h?: string;
          turnover24h?: string;
        }>;
      };
    };
    for (const row of json?.result?.list || []) {
      if (typeof row.symbol === 'string' && row.symbol.endsWith('USDT')) {
        const last = parseFloat(row.lastPrice || '');
        if (!Number.isNaN(last) && last > 0) {
          out.set(row.symbol.replace('USDT', ''), {
            last,
            pct24h: (parseFloat(row.price24hPcnt || '') || 0) * 100,
            high24h: parseFloat(row.highPrice24h || '') || 0,
            low24h: parseFloat(row.lowPrice24h || '') || 0,
            volUsd: parseFloat(row.turnover24h || '') || 0
          });
        }
      }
    }
    return out;
  }

  if (provider === 'okx') {
    const res = await fetch('https://www.okx.com/api/v5/market/tickers?instType=SPOT', { signal });
    if (!res.ok) throw new Error(`OKX HTTP ${res.status}`);
    const json = (await res.json()) as {
      data?: Array<{
        instId?: string;
        last?: string;
        open24h?: string;
        high24h?: string;
        low24h?: string;
        volCcy24h?: string;
      }>;
    };
    for (const row of json?.data || []) {
      if (typeof row.instId === 'string' && row.instId.endsWith('-USDT')) {
        const last = parseFloat(row.last || '');
        const open = parseFloat(row.open24h || '');
        if (!Number.isNaN(last) && last > 0) {
          const pct24h = !Number.isNaN(open) && open > 0 ? ((last - open) / open) * 100 : 0;
          out.set(row.instId.replace('-USDT', ''), {
            last,
            pct24h,
            high24h: parseFloat(row.high24h || '') || 0,
            low24h: parseFloat(row.low24h || '') || 0,
            volUsd: parseFloat(row.volCcy24h || '') || 0
          });
        }
      }
    }
    return out;
  }

  // binance
  const res = await fetch('https://api.binance.com/api/v3/ticker/24hr', { signal });
  if (!res.ok) throw new Error(`Binance HTTP ${res.status}`);
  const list = (await res.json()) as Array<{
    symbol?: string;
    lastPrice?: string;
    priceChangePercent?: string;
    highPrice?: string;
    lowPrice?: string;
    quoteVolume?: string;
  }>;
  if (Array.isArray(list)) {
    for (const row of list) {
      if (typeof row.symbol === 'string' && row.symbol.endsWith('USDT')) {
        const last = parseFloat(row.lastPrice || '');
        if (!Number.isNaN(last) && last > 0) {
          out.set(row.symbol.replace('USDT', ''), {
            last,
            pct24h: parseFloat(row.priceChangePercent || '') || 0,
            high24h: parseFloat(row.highPrice || '') || 0,
            low24h: parseFloat(row.lowPrice || '') || 0,
            volUsd: parseFloat(row.quoteVolume || '') || 0
          });
        }
      }
    }
  }
  return out;
}

async function refreshMarketPrices(force = false): Promise<void> {
  const now = Date.now();
  if (!force && isAnyExchangeWsOnline() && now - marketCache.updatedAt < 5000 && marketCache.updatedAt > 0) {
    return;
  }
  if (!force && now - marketCache.updatedAt < 4000) return;
  if (refreshMarketPromise) return refreshMarketPromise;

  refreshMarketPromise = (async () => {
    const start = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4500);
    try {
      const order: BrokerExchangeId[] = [
        brokerApisStore.primaryApi,
        ...(['bybit', 'okx', 'binance'] as const).filter(
          id => id !== brokerApisStore.primaryApi && brokerApisStore.providers[id].enabled
        ),
        ...(['bybit', 'okx', 'binance'] as const).filter(
          id => id !== brokerApisStore.primaryApi && !brokerApisStore.providers[id].enabled
        )
      ];

      let tickerMap: Map<string, { last: number; pct24h: number; high24h: number; low24h: number; volUsd: number }> | null = null;
      for (const prov of order) {
        try {
          const map = await fetchSpotTickersFromProvider(prov, controller.signal);
          if (map.size > 0) {
            tickerMap = map;
            break;
          }
        } catch {
          // try next provider
        }
      }

      const latencyMs = Date.now() - start;
      if (tickerMap && tickerMap.size > 0) {
        let updatedCount = 0;
        for (const sym of Object.keys(marketCache.coins)) {
          if (sym === 'USDT' || sym === 'SALOMA') continue;
          const row = tickerMap.get(sym);
          if (!row) continue;
          updatedCount++;
          const salomaPrice = computeSalomaPrice(sym, row.last);
          const cur = marketCache.coins[sym];
          marketCache.coins[sym] = {
            ...cur,
            bybitPrice: roundByRef(row.last, row.last),
            salomaPrice,
            change24h: Number(row.pct24h.toFixed(2)),
            high24h: row.high24h > 0 ? computeSalomaPrice(sym, row.high24h) : cur.high24h,
            low24h: row.low24h > 0 ? computeSalomaPrice(sym, row.low24h) : cur.low24h,
            volume24hUsd: row.volUsd > 0 ? row.volUsd : cur.volume24hUsd
          };
          triggerPriceAlertNotifications(sym, salomaPrice);
        }
        marketCache.bybitOnline = updatedCount > 0;
        marketCache.latencyMs = latencyMs;
        marketCache.updatedAt = Date.now();
        broadcastWs(buildSnapshotPayload());
        return;
      }
      marketCache.bybitOnline = isAnyExchangeWsOnline();
      marketCache.updatedAt = Date.now();
    } catch {
      marketCache.bybitOnline = isAnyExchangeWsOnline();
      marketCache.updatedAt = Date.now();
    } finally {
      clearTimeout(timer);
      refreshMarketPromise = null;
    }
  })();

  return refreshMarketPromise;
}

const bybitSpotPriceFallbackMap = new Map<string, number>();

function getSalomaPriceUsd(symbol: string): number {
  const clean = symbol.toUpperCase().trim();
  if (clean === 'AR') return 1 / USD_TO_MGA;
  const cached = marketCache.coins[clean]?.salomaPrice;
  if (cached && cached > 0) return cached;
  if (clean === 'USDT') return 1;
  const spotFallback = bybitSpotPriceFallbackMap.get(clean);
  return spotFallback && spotFallback > 0 ? spotFallback : 0;
}

const APPWRITE_CONFIG_MISSING_MSG =
  'Project ID introuvable - vérifie les Environment Variables';
const APPWRITE_CONNECTION_FAILED_MSG = 'Connexion Appwrite échouée';

const rawAppwriteEndpoint = stripWrappingQuotes(
  process.env.APPWRITE_ENDPOINT || process.env.VITE_APPWRITE_ENDPOINT || ''
).trim();
const APPWRITE_ENDPOINT = /^https?:\/\//i.test(rawAppwriteEndpoint) ? rawAppwriteEndpoint : '';
const APPWRITE_PROJECT_ID = stripWrappingQuotes(
  process.env.APPWRITE_PROJECT_ID || process.env.VITE_APPWRITE_PROJECT_ID || ''
).trim();
const APPWRITE_DATABASE_ID = stripWrappingQuotes(
  process.env.APPWRITE_DATABASE_ID || process.env.VITE_APPWRITE_DATABASE_ID || ''
).trim();
const APPWRITE_API_KEY = stripWrappingQuotes(process.env.APPWRITE_API_KEY || '').trim();

const TABLES = {
  USERS:
    String(process.env.APPWRITE_TABLE_USERS || process.env.VITE_APPWRITE_TABLE_USERS || '').trim() ||
    '6af775ca00094b2bdf7f',
  WALLETS:
    String(process.env.APPWRITE_TABLE_WALLETS || process.env.VITE_APPWRITE_TABLE_WALLETS || '').trim() ||
    '6af8b5410037ae1f4383',
  TRADES:
    String(process.env.APPWRITE_TABLE_TRADES || process.env.VITE_APPWRITE_TABLE_TRADES || '').trim() ||
    '6af8b579001cf762cd47',
  ECHANGES:
    String(process.env.APPWRITE_TABLE_ECHANGES || process.env.VITE_APPWRITE_TABLE_ECHANGES || '').trim() ||
    '6af8b6a90010c3630fc8',
  DEPOTS_RETRAITS:
    String(
      process.env.APPWRITE_TABLE_DEPOTS_RETRAITS ||
        process.env.VITE_APPWRITE_TABLE_DEPOTS_RETRAITS ||
        ''
    ).trim() || '6af8b6fe0035f3f76254',
  EARN:
    String(process.env.APPWRITE_TABLE_EARN || process.env.VITE_APPWRITE_TABLE_EARN || '').trim() ||
    '6af8b756002ac6e26186',
  NOTIFICATIONS:
    String(
      process.env.APPWRITE_TABLE_NOTIFICATIONS ||
        process.env.VITE_APPWRITE_TABLE_NOTIFICATIONS ||
        ''
    ).trim() || 'notifications',
  PROBLEMES:
    String(
      process.env.APPWRITE_TABLE_PROBLEMES || process.env.VITE_APPWRITE_TABLE_PROBLEMES || ''
    ).trim() || 'problemes',
  BOT_SETTING: stripWrappingQuotes(
    process.env.APPWRITE_TABLE_BOT_SETTING || process.env.VITE_APPWRITE_TABLE_BOT_SETTING || ''
  ).trim(),
  LIVE_BALANCE: stripWrappingQuotes(
    process.env.APPWRITE_TABLE_LIVE_BALANCE || process.env.VITE_APPWRITE_TABLE_LIVE_BALANCE || ''
  ).trim(),
  SIGNALES: stripWrappingQuotes(
    process.env.APPWRITE_TABLE_SIGNALES || process.env.VITE_APPWRITE_TABLE_SIGNALES || ''
  ).trim()
};

function isServerAppwriteConfigured(): boolean {
  return Boolean(APPWRITE_ENDPOINT && APPWRITE_PROJECT_ID);
}

function isAppwriteProjectNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: number; type?: string; message?: string };
  const type = String(e.type || '').toLowerCase();
  const msg = String(e.message || '').toLowerCase();
  return type === 'project_not_found' || msg.includes('project with the requested id');
}

function stripWrappingQuotes(raw: unknown): string {
  const s = String(raw || '').trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1).trim();
  }
  return s;
}

function getConfiguredAdminEmail(): string {
  return stripWrappingQuotes(process.env.ADMIN_EMAIL).trim().toLowerCase();
}

let sessionOverriddenAdminPin = '';
function getConfiguredAdminPin(): string {
  if (/^\d{9}$/.test(sessionOverriddenAdminPin)) {
    return sessionOverriddenAdminPin;
  }
  return stripWrappingQuotes(process.env.ADMIN_PIN).trim();
}

function getAdminClient() {
  const client = new Client();
  if (APPWRITE_ENDPOINT) {
    client.setEndpoint(APPWRITE_ENDPOINT);
  }
  if (APPWRITE_PROJECT_ID) {
    client.setProject(APPWRITE_PROJECT_ID);
  }
  if (APPWRITE_API_KEY) {
    client.setKey(APPWRITE_API_KEY);
  }
  return client;
}

function getAnonClient() {
  const client = new Client();
  if (APPWRITE_ENDPOINT) {
    client.setEndpoint(APPWRITE_ENDPOINT);
  }
  if (APPWRITE_PROJECT_ID) {
    client.setProject(APPWRITE_PROJECT_ID);
  }
  return client;
}

function getUserSessionClient(sessionSecret: string) {
  const client = new Client();
  if (APPWRITE_ENDPOINT) {
    client.setEndpoint(APPWRITE_ENDPOINT);
  }
  if (APPWRITE_PROJECT_ID) {
    client.setProject(APPWRITE_PROJECT_ID);
  }
  return client.setSession(sessionSecret);
}

const adminClient = getAdminClient();
const adminUsers = new Users(adminClient);
const adminDb = new TablesDB(adminClient);

type CoreAppwriteTableKey =
  | 'USERS'
  | 'WALLETS'
  | 'DEPOTS_RETRAITS'
  | 'ECHANGES'
  | 'EARN'
  | 'NOTIFICATIONS'
  | 'PROBLEMES'
  | 'TRADES';

interface AppwriteColumnSpec {
  key: string;
  type: 'string' | 'text' | 'float' | 'integer' | 'boolean';
  size?: number;
  required?: boolean;
}

interface CoreAppwriteTableSpec {
  defaultName: string;
  aliases: string[];
  verifyColumns?: string[];
  columns: AppwriteColumnSpec[];
  indexes?: Array<{ key: string; columns: string[] }>;
}

const CORE_APPWRITE_TABLE_SPECS: Record<CoreAppwriteTableKey, CoreAppwriteTableSpec> = {
  WALLETS: {
    defaultName: 'wallets',
    aliases: [
      'wallets',
      'wallet',
      'portefeuilles',
      'portefeuille',
      'admin_wallets',
      'admin_wallet',
      'saloma_wallets',
      'admin'
    ],
    verifyColumns: ['user_id', 'solde_disponible'],
    columns: [
      { key: 'user_id', type: 'string', size: 128, required: true },
      { key: 'solde_total', type: 'float', required: false },
      { key: 'solde_disponible', type: 'float', required: false },
      { key: 'solde_bloque', type: 'float', required: false },
      { key: 'devise', type: 'string', size: 32, required: false },
      { key: 'date_maj', type: 'string', size: 64, required: false },
      { key: 'coins_json', type: 'text', required: false }
    ],
    indexes: [{ key: 'idx_wallets_user_id', columns: ['user_id'] }]
  },
  USERS: {
    defaultName: 'users',
    aliases: ['users', 'user', 'utilisateurs', 'utilisateur', 'clients', 'saloma_users'],
    verifyColumns: ['user_id', 'email'],
    columns: [
      { key: 'user_id', type: 'string', size: 128, required: true },
      { key: 'name', type: 'string', size: 255, required: false },
      { key: 'nom', type: 'string', size: 128, required: false },
      { key: 'prenom', type: 'string', size: 128, required: false },
      { key: 'email', type: 'string', size: 255, required: false },
      { key: 'phone', type: 'string', size: 64, required: false },
      { key: 'telephone', type: 'string', size: 64, required: false },
      { key: 'mot_de_passe', type: 'string', size: 255, required: false },
      { key: 'solde', type: 'float', required: false },
      { key: 'code_parrainage', type: 'string', size: 64, required: false },
      { key: 'parrain', type: 'string', size: 128, required: false },
      { key: 'date_inscription', type: 'string', size: 64, required: false },
      { key: 'statut', type: 'string', size: 64, required: false },
      { key: 'email_verifie', type: 'boolean', required: false },
      { key: 'kyc_level', type: 'integer', required: false },
      { key: 'kyc_statut', type: 'string', size: 64, required: false },
      { key: 'kyc_cin', type: 'string', size: 128, required: false },
      { key: 'kyc_adresse', type: 'string', size: 255, required: false },
      { key: 'kyc_code_postal', type: 'string', size: 64, required: false },
      { key: 'pays', type: 'string', size: 128, required: false },
      { key: 'role', type: 'string', size: 64, required: false }
    ],
    indexes: [
      { key: 'idx_users_user_id', columns: ['user_id'] },
      { key: 'idx_users_email', columns: ['email'] }
    ]
  },
  DEPOTS_RETRAITS: {
    defaultName: 'depots_retraits',
    aliases: [
      'depots_retraits',
      'depotsretraits',
      'depots-retraits',
      'depot_retrait',
      'transactions'
    ],
    verifyColumns: ['user_id', 'type'],
    columns: [
      { key: 'user_id', type: 'string', size: 128, required: true },
      { key: 'type', type: 'string', size: 32, required: false },
      { key: 'montant', type: 'float', required: false },
      { key: 'methode', type: 'string', size: 64, required: false },
      { key: 'numero_compte', type: 'string', size: 255, required: false },
      { key: 'statut', type: 'string', size: 32, required: false },
      { key: 'preuve', type: 'string', size: 1024, required: false },
      { key: 'date', type: 'string', size: 64, required: false },
      { key: 'devise', type: 'string', size: 32, required: false },
      { key: 'frais', type: 'float', required: false }
    ],
    indexes: [{ key: 'idx_depots_user_id', columns: ['user_id'] }]
  },
  ECHANGES: {
    defaultName: 'echanges',
    aliases: ['echanges', 'echange', 'exchanges', 'exchange'],
    verifyColumns: ['user_id', 'de_devise'],
    columns: [
      { key: 'user_id', type: 'string', size: 128, required: true },
      { key: 'de_devise', type: 'string', size: 32, required: false },
      { key: 'vers_devise', type: 'string', size: 32, required: false },
      { key: 'montant_envoye', type: 'float', required: false },
      { key: 'montant_recu', type: 'float', required: false },
      { key: 'taux', type: 'float', required: false },
      { key: 'frais', type: 'float', required: false },
      { key: 'statut', type: 'string', size: 32, required: false },
      { key: 'date', type: 'string', size: 64, required: false }
    ],
    indexes: [{ key: 'idx_echanges_user_id', columns: ['user_id'] }]
  },
  EARN: {
    defaultName: 'earn',
    aliases: ['earn', 'earns', 'epargne'],
    verifyColumns: ['user_id', 'type_gain'],
    columns: [
      { key: 'user_id', type: 'string', size: 128, required: true },
      { key: 'type_gain', type: 'string', size: 64, required: false },
      { key: 'montant', type: 'float', required: false },
      { key: 'description', type: 'string', size: 255, required: false },
      { key: 'date', type: 'string', size: 64, required: false },
      { key: 'task_id', type: 'string', size: 128, required: false }
    ],
    indexes: [{ key: 'idx_earn_user_id', columns: ['user_id'] }]
  },
  NOTIFICATIONS: {
    defaultName: 'notifications',
    aliases: ['notifications', 'notification', 'notifs'],
    verifyColumns: ['user_id', 'titre'],
    columns: [
      { key: 'user_id', type: 'string', size: 128, required: true },
      { key: 'titre', type: 'string', size: 255, required: false },
      { key: 'message', type: 'string', size: 1024, required: false },
      { key: 'type', type: 'string', size: 64, required: false },
      { key: 'lu', type: 'boolean', required: false },
      { key: 'date', type: 'string', size: 64, required: false }
    ],
    indexes: [{ key: 'idx_notif_user_id', columns: ['user_id'] }]
  },
  PROBLEMES: {
    defaultName: 'problemes',
    aliases: ['problemes', 'probleme', 'problems', 'support'],
    verifyColumns: ['user_id', 'message'],
    columns: [
      { key: 'user_id', type: 'string', size: 128, required: true },
      { key: 'nom', type: 'string', size: 128, required: false },
      { key: 'email', type: 'string', size: 255, required: false },
      { key: 'telephone', type: 'string', size: 64, required: false },
      { key: 'message', type: 'string', size: 2000, required: false },
      { key: 'statut', type: 'string', size: 32, required: false },
      { key: 'date', type: 'string', size: 64, required: false }
    ],
    indexes: [{ key: 'idx_prob_user_id', columns: ['user_id'] }]
  },
  TRADES: {
    defaultName: 'trades',
    aliases: ['trades', 'trade'],
    verifyColumns: ['user_id', 'paire'],
    columns: [
      { key: 'user_id', type: 'string', size: 128, required: true },
      { key: 'paire', type: 'string', size: 64, required: false },
      { key: 'type', type: 'string', size: 32, required: false },
      { key: 'montant', type: 'float', required: false },
      { key: 'prix', type: 'float', required: false },
      { key: 'profit', type: 'float', required: false },
      { key: 'statut', type: 'string', size: 32, required: false },
      { key: 'date_creation', type: 'string', size: 64, required: false },
      { key: 'date_cloture', type: 'string', size: 64, required: false },
      { key: 'leverage', type: 'float', required: false },
      { key: 'close_price', type: 'float', required: false },
      { key: 'mode', type: 'string', size: 64, required: false }
    ],
    indexes: [{ key: 'idx_trades_user_id', columns: ['user_id'] }]
  }
};

function normalizeTableIdentifier(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function isAppwriteTableNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: number; type?: string; message?: string };
  const type = String(e.type || '').toLowerCase();
  const msg = String(e.message || '').toLowerCase();
  return (
    type === 'table_not_found' ||
    type === 'collection_not_found' ||
    msg.includes('table with the requested id') ||
    msg.includes('collection with the requested id') ||
    (e.code === 404 && msg.includes('could not be found'))
  );
}

let lastCoreTablesVerifyAt = 0;
let coreTablesResolveInFlight: Promise<void> | null = null;
const CORE_TABLES_CACHE_TTL_MS = 5 * 60 * 1000;

async function createAppwriteColumnSafe(tableId: string, col: AppwriteColumnSpec): Promise<void> {
  if (!APPWRITE_DATABASE_ID) return;
  try {
    if (col.type === 'text') {
      try {
        await adminDb.createTextColumn({
          databaseId: APPWRITE_DATABASE_ID,
          tableId,
          key: col.key,
          required: Boolean(col.required)
        });
      } catch {
        await adminDb.createStringColumn({
          databaseId: APPWRITE_DATABASE_ID,
          tableId,
          key: col.key,
          size: 4096,
          required: Boolean(col.required)
        });
      }
    } else if (col.type === 'string') {
      await adminDb.createStringColumn({
        databaseId: APPWRITE_DATABASE_ID,
        tableId,
        key: col.key,
        size: col.size || 255,
        required: Boolean(col.required)
      });
    } else if (col.type === 'float') {
      await adminDb.createFloatColumn({
        databaseId: APPWRITE_DATABASE_ID,
        tableId,
        key: col.key,
        required: Boolean(col.required)
      });
    } else if (col.type === 'integer') {
      await adminDb.createIntegerColumn({
        databaseId: APPWRITE_DATABASE_ID,
        tableId,
        key: col.key,
        required: Boolean(col.required)
      });
    } else if (col.type === 'boolean') {
      await adminDb.createBooleanColumn({
        databaseId: APPWRITE_DATABASE_ID,
        tableId,
        key: col.key,
        required: Boolean(col.required)
      });
    }
  } catch (err) {
    const e = err as { code?: number; type?: string };
    if (e?.code !== 409 && e?.type !== 'attribute_already_exists' && e?.type !== 'column_already_exists') {
      console.warn(`[SALOMA Appwrite] Colonne ${tableId}.${col.key} non créée:`, err instanceof Error ? err.message : err);
    }
  }
}

async function recreateMissingCoreTable(key: CoreAppwriteTableKey): Promise<string | null> {
  if (!APPWRITE_DATABASE_ID || !APPWRITE_API_KEY) return null;
  const spec = CORE_APPWRITE_TABLE_SPECS[key];
  const currentId = String(TABLES[key] || '').trim();
  const candidates = Array.from(
    new Set(
      [
        currentId && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,35}$/.test(currentId) ? currentId : '',
        spec.defaultName
      ].filter(Boolean)
    )
  );

  let createdTableId = '';
  for (const candidateId of candidates) {
    try {
      const created = await adminDb.createTable({
        databaseId: APPWRITE_DATABASE_ID,
        tableId: candidateId,
        name: spec.defaultName,
        permissions: [Permission.read(Role.any())],
        rowSecurity: false,
        enabled: true
      });
      createdTableId = String(created.$id || candidateId);
      break;
    } catch (err) {
      const e = err as { code?: number; type?: string };
      if (e?.code === 409) {
        createdTableId = candidateId;
        break;
      }
    }
  }

  if (!createdTableId) {
    try {
      const created = await adminDb.createTable({
        databaseId: APPWRITE_DATABASE_ID,
        tableId: ID.unique(),
        name: spec.defaultName,
        permissions: [Permission.read(Role.any())],
        rowSecurity: false,
        enabled: true
      });
      createdTableId = String(created.$id || '');
    } catch (err) {
      console.error(`[SALOMA Appwrite] Échec recréation table ${key}:`, err instanceof Error ? err.message : err);
      return null;
    }
  }

  if (!createdTableId) return null;

  for (const col of spec.columns) {
    await createAppwriteColumnSafe(createdTableId, col);
  }

  // Attendre brièvement que les colonnes Appwrite passent au statut "available"
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    try {
      const colsRes = await adminDb.listColumns({
        databaseId: APPWRITE_DATABASE_ID,
        tableId: createdTableId,
        queries: [Query.limit(100)]
      });
      const allReady =
        colsRes.columns.length >= spec.columns.length &&
        colsRes.columns.every(c => String(c.status || '').toLowerCase() === 'available');
      if (allReady) break;
    } catch {
      break;
    }
    await new Promise(resolve => setTimeout(resolve, 250));
  }

  if (spec.indexes) {
    for (const idx of spec.indexes) {
      try {
        await adminDb.createIndex({
          databaseId: APPWRITE_DATABASE_ID,
          tableId: createdTableId,
          key: idx.key,
          type: TablesDBIndexType.Key,
          columns: idx.columns
        });
      } catch {
        // ignore if index exists or columns still finalizing
      }
    }
  }

  TABLES[key] = createdTableId;
  console.log(`[SALOMA Appwrite] Table ${key} recréée automatiquement (id="${createdTableId}", nom="${spec.defaultName}").`);
  return createdTableId;
}

async function ensureCoreAppwriteTables(
  force = false,
  targetKeys?: CoreAppwriteTableKey[]
): Promise<void> {
  if (!isServerAppwriteConfigured() || !APPWRITE_DATABASE_ID || !APPWRITE_API_KEY) return;
  const now = Date.now();
  if (!force && !targetKeys && now - lastCoreTablesVerifyAt < CORE_TABLES_CACHE_TTL_MS) {
    return;
  }
  if (coreTablesResolveInFlight) {
    await coreTablesResolveInFlight;
    if (!force && !targetKeys) return;
  }

  coreTablesResolveInFlight = (async () => {
    try {
      const listRes = await adminDb.listTables({
        databaseId: APPWRITE_DATABASE_ID,
        queries: [Query.limit(100)]
      });
      const existingTables = listRes.tables || [];
      const byId = new Map(existingTables.map(t => [String(t.$id), t]));
      const keysToCheck: CoreAppwriteTableKey[] =
        targetKeys && targetKeys.length > 0
          ? targetKeys
          : ['USERS', 'WALLETS', 'DEPOTS_RETRAITS', 'ECHANGES', 'EARN', 'NOTIFICATIONS', 'PROBLEMES', 'TRADES'];

      for (const key of keysToCheck) {
        const currentId = String(TABLES[key] || '').trim();
        if (currentId && byId.has(currentId)) {
          continue;
        }

        const spec = CORE_APPWRITE_TABLE_SPECS[key];
        let matched = existingTables.find(t => {
          const normId = normalizeTableIdentifier(String(t.$id || ''));
          const normName = normalizeTableIdentifier(String(t.name || ''));
          return spec.aliases.some(alias => {
            const normAlias = normalizeTableIdentifier(alias);
            return normId === normAlias || normName === normAlias;
          });
        });

        // Vérification supplémentaire si la table candidate s'appelle "admin"
        if (matched && normalizeTableIdentifier(String(matched.name || '')) === 'admin' && spec.verifyColumns) {
          try {
            const colsRes = await adminDb.listColumns({
              databaseId: APPWRITE_DATABASE_ID,
              tableId: matched.$id,
              queries: [Query.limit(100)]
            });
            const colKeys = new Set(colsRes.columns.map(c => String(c.key || '').toLowerCase()));
            const hasExpected = spec.verifyColumns.every(k => colKeys.has(k.toLowerCase()));
            if (!hasExpected) {
              matched = undefined;
            }
          } catch {
            matched = undefined;
          }
        }

        if (matched) {
          TABLES[key] = String(matched.$id);
          console.log(
            `[SALOMA Appwrite] Table ${key} résolue vers l'ID existant "${matched.$id}" (nom="${matched.name}").`
          );
          continue;
        }

        const recreatedId = await recreateMissingCoreTable(key);
        if (recreatedId) {
          byId.set(recreatedId, { $id: recreatedId, name: spec.defaultName } as (typeof existingTables)[number]);
        }
      }

      await ensureCoreAccountSyncedByEmail('appsaloma@gmail.com').catch(() => {});
      if (!targetKeys || targetKeys.length === 0) {
        lastCoreTablesVerifyAt = Date.now();
      }
    } catch (err) {
      console.warn(
        '[SALOMA Appwrite] Vérification des tables Appwrite ignorée:',
        err instanceof Error ? err.message : err
      );
    } finally {
      coreTablesResolveInFlight = null;
    }
  })();

  await coreTablesResolveInFlight;
}

async function ensureCoreAccountSyncedByEmail(targetEmail: string): Promise<void> {
  const cleanEmail = targetEmail.trim().toLowerCase();
  if (!cleanEmail || !APPWRITE_DATABASE_ID || !APPWRITE_API_KEY || !TABLES.USERS) return;
  try {
    let authUser: { $id: string; name?: string; phone?: string } | null = null;
    try {
      const listUsers = await adminUsers.list({
        queries: [Query.equal('email', cleanEmail), Query.limit(1)]
      });
      if (listUsers.users && listUsers.users.length > 0) {
        authUser = listUsers.users[0] as unknown as { $id: string; name?: string; phone?: string };
      }
    } catch {
      // ignore if users list unavailable
    }

    const byEmailRes = await adminDb.listRows({
      databaseId: APPWRITE_DATABASE_ID,
      tableId: TABLES.USERS,
      queries: [Query.equal('email', cleanEmail), Query.limit(1)]
    });
    const existingRow = byEmailRes.rows[0] as (Record<string, unknown> & { $id: string }) | undefined;

    if (existingRow) {
      if (authUser && String(existingRow.user_id || '') !== authUser.$id) {
        await adminDb.updateRow({
          databaseId: APPWRITE_DATABASE_ID,
          tableId: TABLES.USERS,
          rowId: existingRow.$id,
          data: {
            user_id: authUser.$id,
            email_verifie: true,
            statut: existingRow.statut || 'actif'
          }
        });
      }
      if (authUser) {
        await getOrCreateWalletRow(authUser.$id).catch(() => null);
      }
      return;
    }

    if (authUser) {
      const nowIso = new Date().toISOString();
      await adminDb.createRow({
        databaseId: APPWRITE_DATABASE_ID,
        tableId: TABLES.USERS,
        rowId: ID.unique(),
        data: {
          user_id: authUser.$id,
          name: authUser.name || 'SALOMA',
          nom: authUser.name || 'SALOMA',
          prenom: '',
          email: cleanEmail,
          phone: authUser.phone || '',
          telephone: authUser.phone || '',
          mot_de_passe: '',
          solde: 0,
          code_parrainage: `SALOMA-${authUser.$id.slice(-6).toUpperCase()}`,
          parrain: '',
          date_inscription: nowIso,
          statut: 'actif',
          email_verifie: true,
          kyc_level: 1,
          pays: 'Madagascar 🇲🇬',
          role: 'client'
        }
      });
      await getOrCreateWalletRow(authUser.$id).catch(() => null);
    }
  } catch (err) {
    console.warn(
      `[SALOMA Appwrite] Sync compte ${cleanEmail} ignorée:`,
      err instanceof Error ? err.message : err
    );
  }
}

async function withAppwriteTableRetry<T>(
  tableKey: CoreAppwriteTableKey,
  op: (resolvedTableId: string) => Promise<T>
): Promise<T> {
  try {
    return await op(TABLES[tableKey]);
  } catch (err) {
    if (!isAppwriteTableNotFoundError(err)) {
      throw err;
    }
    await ensureCoreAppwriteTables(true, [tableKey]);
    return await op(TABLES[tableKey]);
  }
}

async function safeOverviewListRows(
  tableKey: CoreAppwriteTableKey,
  queries: string[]
): Promise<{ rows: Array<Record<string, unknown>>; total: number }> {
  try {
    const res = await withAppwriteTableRetry(tableKey, tableId =>
      adminDb.listRows({
        databaseId: APPWRITE_DATABASE_ID,
        tableId,
        queries
      })
    );
    return {
      rows: (res.rows || []) as unknown as Array<Record<string, unknown>>,
      total: Number(res.total) || 0
    };
  } catch (err) {
    console.warn(
      `[SALOMA Admin Overview] Lecture table ${tableKey} (${TABLES[tableKey]}) impossible:`,
      err instanceof Error ? err.message : err
    );
    return { rows: [], total: 0 };
  }
}

async function safeUserTableListRows(
  tableKey: CoreAppwriteTableKey,
  queries: string[]
): Promise<{ rows: Array<Record<string, unknown>>; total: number }> {
  try {
    const res = await withAppwriteTableRetry(tableKey, tableId =>
      adminDb.listRows({
        databaseId: APPWRITE_DATABASE_ID,
        tableId,
        queries
      })
    );
    return {
      rows: (res.rows || []) as unknown as Array<Record<string, unknown>>,
      total: Number(res.total) || 0
    };
  } catch (err) {
    console.warn(
      `[SALOMA Dashboard] Lecture table ${tableKey} (${TABLES[tableKey]}) contournée:`,
      err instanceof Error ? err.message : err
    );
    return { rows: [], total: 0 };
  }
}

function formatAppwriteErrorFr(err: unknown, fallback = APPWRITE_CONNECTION_FAILED_MSG): string {
  if (!isServerAppwriteConfigured()) {
    return APPWRITE_CONFIG_MISSING_MSG;
  }
  const e = err as { code?: number; type?: string; message?: string };
  const msg = (e?.message || '').toLowerCase();
  const type = e?.type || '';
  if (isAppwriteProjectNotFoundError(err)) {
    return e?.message || APPWRITE_CONFIG_MISSING_MSG;
  }
  if (isAppwriteTableNotFoundError(err)) {
    return 'Table de base de données introuvable ou en cours de réparation. Veuillez réessayer.';
  }
  if (
    msg.includes('fetch failed') ||
    msg.includes('econnrefused') ||
    msg.includes('enotfound') ||
    msg.includes('etimedout') ||
    msg.includes('network')
  ) {
    return APPWRITE_CONNECTION_FAILED_MSG;
  }
  if (type === 'user_already_exists' || msg.includes('already exists')) {
    return 'Un compte existe déjà avec cette adresse e-mail.';
  }
  if (type === 'user_not_found' || msg.includes('user with the requested id')) {
    return 'Aucun compte trouvé avec cet email.';
  }
  if (type === 'user_invalid_credentials' || msg.includes('invalid credentials')) {
    return 'Email ou mot de passe incorrect.';
  }
  if (type === 'user_invalid_token' || msg.includes('invalid token') || msg.includes('expired')) {
    return 'Session expirée. Veuillez vous reconnecter.';
  }
  if (type === 'user_blocked') {
    return 'Ce compte est bloqué.';
  }
  if (e?.code === 429 || type === 'general_rate_limit_exceeded') {
    return 'Trop de tentatives. Veuillez patienter quelques instants.';
  }
  if (msg.includes('password') && msg.includes('8')) {
    return 'Le mot de passe doit contenir au moins 8 caractères.';
  }
  return e?.message || fallback;
}

function sanitizeUserRow(row: Record<string, unknown>) {
  const copy = { ...row };
  delete copy.mot_de_passe;
  return copy;
}

function parseCoinsJsonRaw(raw: unknown): Record<string, number> {
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      const out: Record<string, number> = {};
      for (const [k, v] of Object.entries(parsed)) {
        const num = Number(v);
        if (!Number.isNaN(num) && num >= 0) out[k] = num;
      }
      return out;
    }
  } catch {
    // ignore invalid json
  }
  return {};
}

function parseCoinsJson(raw: unknown): Record<string, number> {
  const all = parseCoinsJsonRaw(raw);
  delete all[TRADE_AR_KEY];
  return all;
}

function getCompteTradeArFromWallet(wallet: Record<string, unknown>): number {
  const raw = parseCoinsJsonRaw(wallet.coins_json);
  return Math.max(0, Number(raw[TRADE_AR_KEY]) || 0);
}

function encodeCoinsWithTradeAr(coins: Record<string, number>, compteTradeAr: number): string {
  const next: Record<string, number> = { ...coins };
  delete next[TRADE_AR_KEY];
  next[TRADE_AR_KEY] = Math.max(0, Number(compteTradeAr.toFixed(2)));
  return JSON.stringify(next);
}

function serializeWallet(wallet: Record<string, unknown>) {
  const compteTrade = getCompteTradeArFromWallet(wallet);
  const soldeDisp = Math.max(0, Number(wallet.solde_disponible) || 0);
  const soldeBloque = Math.max(0, Number(wallet.solde_bloque) || 0);
  const cleanCoins = parseCoinsJson(wallet.coins_json);
  return {
    ...wallet,
    solde_disponible: soldeDisp,
    solde_bloque: soldeBloque,
    compte_trade: compteTrade,
    solde_wallet: soldeDisp,
    solde_total: Number((soldeDisp + compteTrade + soldeBloque).toFixed(2)),
    coins_json: JSON.stringify(cleanCoins)
  };
}

const notificationEmitter = new EventEmitter();
notificationEmitter.setMaxListeners(1000);

async function createNotification(
  userId: string,
  titre: string,
  message: string,
  type: string = 'info'
) {
  try {
    const row = await withAppwriteTableRetry('NOTIFICATIONS', tableId =>
      adminDb.createRow({
        databaseId: APPWRITE_DATABASE_ID,
        tableId,
        rowId: ID.unique(),
        data: {
          user_id: userId,
          titre,
          message,
          type,
          lu: false,
          date: new Date().toISOString()
        },
        permissions: [
          Permission.read(Role.user(userId)),
          Permission.update(Role.user(userId))
        ]
      })
    );
    notificationEmitter.emit(`user:${userId}`, row);
    return row;
  } catch (err) {
    console.error('Notification insert error:', err);
    const fallbackRow = {
      $id: `notif_${crypto.randomUUID()}`,
      user_id: userId,
      titre,
      message,
      type,
      lu: false,
      date: new Date().toISOString()
    };
    notificationEmitter.emit(`user:${userId}`, fallbackRow);
    return fallbackRow;
  }
}

function triggerPriceAlertNotifications(symbol: string, currentPriceUsd: number) {
  try {
    const triggeredList: PriceAlert[] = evaluatePriceAlertsForSymbol(symbol, currentPriceUsd);
    for (const alert of triggeredList) {
      const dirLabel = alert.direction === 'above' ? 'Alerte haussière atteinte' : 'Alerte baissière atteinte';
      const opSymbol = alert.direction === 'above' ? '≥' : '≤';
      const titre = `🔔 ${alert.symbol}/USDT : ${dirLabel}`;
      const noteSuffix = alert.note ? ` — ${alert.note}` : '';
      const message = `${alert.symbol} a atteint $${currentPriceUsd} (seuil ${opSymbol} $${alert.targetPriceUsd})${noteSuffix}`;
      void createNotification(alert.userId, titre, message, 'price_alert');
    }
  } catch (err) {
    console.error('Price alert evaluation error:', err);
  }
}

async function getUserRowByUserIdOrEmail(userId: string, email?: string) {
  const byId = await withAppwriteTableRetry('USERS', tableId =>
    adminDb.listRows({
      databaseId: APPWRITE_DATABASE_ID,
      tableId,
      queries: [Query.equal('user_id', userId), Query.limit(1)]
    })
  );
  if (byId.rows[0]) {
    return byId.rows[0];
  }

  let lookupEmail = String(email || '').trim().toLowerCase();
  if (!lookupEmail && APPWRITE_API_KEY) {
    try {
      const authUser = await adminUsers.get({ userId });
      lookupEmail = String(authUser.email || '').trim().toLowerCase();
    } catch {
      // ignore if user not readable by ID
    }
  }

  if (lookupEmail) {
    const byEmail = await withAppwriteTableRetry('USERS', tableId =>
      adminDb.listRows({
        databaseId: APPWRITE_DATABASE_ID,
        tableId,
        queries: [Query.equal('email', lookupEmail), Query.limit(1)]
      })
    );
    if (byEmail.rows[0]) {
      const foundRow = byEmail.rows[0];
      if (String(foundRow.user_id || '') !== userId || !foundRow.email_verifie) {
        try {
          return await withAppwriteTableRetry('USERS', tableId =>
            adminDb.updateRow({
              databaseId: APPWRITE_DATABASE_ID,
              tableId,
              rowId: foundRow.$id,
              data: {
                user_id: userId,
                email_verifie: true,
                kyc_level: Math.max(Number(foundRow.kyc_level || 0), 1)
              }
            })
          );
        } catch {
          return foundRow;
        }
      }
      return foundRow;
    }
  }

  return null;
}

async function getUserRowByUserId(userId: string) {
  return getUserRowByUserIdOrEmail(userId);
}

async function getOrCreateWalletRow(userId: string) {
  return withAppwriteTableRetry('WALLETS', async tableId => {
    const res = await adminDb.listRows({
      databaseId: APPWRITE_DATABASE_ID,
      tableId,
      queries: [Query.equal('user_id', userId), Query.limit(1)]
    });
    if (res.rows[0]) return res.rows[0];
    return adminDb.createRow({
      databaseId: APPWRITE_DATABASE_ID,
      tableId,
      rowId: ID.unique(),
      data: {
        user_id: userId,
        solde_total: 0,
        solde_disponible: 0,
        solde_bloque: 0,
        devise: 'Ar',
        date_maj: new Date().toISOString(),
        coins_json: '{}'
      }
    });
  });
}

async function syncUserSolde(userId: string, soldeDisponible: number) {
  const userRow = await getUserRowByUserId(userId);
  if (userRow) {
    await withAppwriteTableRetry('USERS', tableId =>
      adminDb.updateRow({
        databaseId: APPWRITE_DATABASE_ID,
        tableId,
        rowId: userRow.$id,
        data: {
          solde: Math.max(0, Math.round(soldeDisponible))
        }
      })
    );
  }
}

interface AuthedRequest extends Request {
  authUser?: {
    $id: string;
    email: string;
    name: string;
    emailVerification: boolean;
  };
  sessionSecret?: string;
  userRow?: Record<string, unknown> & { $id: string };
}

interface CachedAuthSession {
  authUser: {
    $id: string;
    email: string;
    name: string;
    emailVerification: boolean;
  };
  userRow?: Record<string, unknown> & { $id: string };
  expiresAt: number;
}

const AUTH_SESSION_CACHE = new Map<string, CachedAuthSession>();
const AUTH_SESSION_TTL_MS = 30_000;

function getSessionCacheKey(secret: string): string {
  return crypto.createHash('sha256').update(secret).digest('hex');
}

function invalidateAuthSessionCache(secret?: string) {
  if (!secret) return;
  AUTH_SESSION_CACHE.delete(getSessionCacheKey(secret));
}

function cacheAuthSessionEntry(secret: string, entry: Omit<CachedAuthSession, 'expiresAt'>) {
  if (!secret) return;
  if (AUTH_SESSION_CACHE.size >= 2000) {
    const oldest = AUTH_SESSION_CACHE.keys().next().value;
    if (oldest) AUTH_SESSION_CACHE.delete(oldest);
  }
  AUTH_SESSION_CACHE.set(getSessionCacheKey(secret), {
    ...entry,
    expiresAt: Date.now() + AUTH_SESSION_TTL_MS
  });
}

async function verifyBybitSessionLive(force = false): Promise<BackendBybitSessionState> {
  const now = Date.now();
  if (!force && backendBybitSession.lastVerifiedAt > 0 && now - backendBybitSession.lastVerifiedAt < 3500) {
    return { ...backendBybitSession };
  }

  const creds = resolveSponsorCredentials('bybit');
  if (!creds.apiKey || !creds.secret) {
    backendBybitSession.connected = false;
    backendBybitSession.usdtBalance = 0;
    backendBybitSession.capitalAr = 0;
    backendBybitSession.lastVerifiedAt = now;
    backendBybitSession.httpStatus = 401;
    backendBybitSession.error = 'Clé API Bybit manquante';
    backendBybitSession.isAuthFailure = true;
    return { ...backendBybitSession };
  }

  try {
    const status = await checkSponsorConnectionStatus('bybit');
    if (status.connected) {
      const usdtBalance = Math.max(0, Number(status.usdtBalance) || 0);
      const capitalAr = usdtBalance > 0 ? Math.round(usdtBalance * USD_TO_MGA) : 0;
      backendBybitSession.connected = true;
      backendBybitSession.usdtBalance = Number(usdtBalance.toFixed(4));
      backendBybitSession.capitalAr = capitalAr;
      backendBybitSession.lastVerifiedAt = now;
      backendBybitSession.httpStatus = status.httpStatus || 200;
      backendBybitSession.retCode = 0;
      backendBybitSession.error = undefined;
      backendBybitSession.isAuthFailure = false;
      return { ...backendBybitSession };
    }

    const isExplicitBybitAuthFailure =
      status.httpStatus === 401 ||
      status.retCode === 10003 ||
      status.retCode === 10004 ||
      status.retCode === 10005 ||
      status.retCode === 33004;

    if (
      !isExplicitBybitAuthFailure &&
      backendBybitSession.connected &&
      now - backendBybitSession.lastVerifiedAt < 60_000
    ) {
      return { ...backendBybitSession };
    }

    backendBybitSession.connected = false;
    backendBybitSession.usdtBalance = 0;
    backendBybitSession.capitalAr = 0;
    backendBybitSession.lastVerifiedAt = now;
    backendBybitSession.httpStatus = status.httpStatus;
    backendBybitSession.retCode = status.retCode;
    backendBybitSession.error = status.error || status.message || 'Clé API Bybit invalide ou déconnectée';
    backendBybitSession.isAuthFailure = isExplicitBybitAuthFailure || creds.source === 'none';
    return { ...backendBybitSession };
  } catch (err) {
    if (backendBybitSession.connected && now - backendBybitSession.lastVerifiedAt < 60_000) {
      return { ...backendBybitSession };
    }
    backendBybitSession.connected = false;
    backendBybitSession.usdtBalance = 0;
    backendBybitSession.capitalAr = 0;
    backendBybitSession.lastVerifiedAt = now;
    backendBybitSession.error = err instanceof Error ? err.message : 'Erreur connexion Bybit';
    backendBybitSession.isAuthFailure = false;
    return { ...backendBybitSession };
  }
}

async function resolveUserIdentityForSilentRefresh(
  req: Request,
  secret: string
): Promise<{
  authUser: { $id: string; email: string; name: string; emailVerification: boolean };
  userRow?: Record<string, unknown> & { $id: string };
} | null> {
  // 1. Expired saloma_sess. token with valid HMAC signature
  const expiredValidSig = secret ? verifyFallbackSessionToken(secret, true) : null;
  if (expiredValidSig) {
    const uRow = await getUserRowByUserIdOrEmail(expiredValidSig.userId, expiredValidSig.email).catch(
      () => null
    );
    const normalizedRow = uRow ? (uRow as Record<string, unknown> & { $id: string }) : undefined;
    return {
      authUser: {
        $id: String(normalizedRow?.user_id || expiredValidSig.userId),
        email: String(normalizedRow?.email || expiredValidSig.email || ''),
        name: String(normalizedRow?.name || normalizedRow?.nom || expiredValidSig.name || 'Client'),
        emailVerification: true
      },
      userRow: normalizedRow
    };
  }

  // 2. Prior cached session entry (even if short cache TTL elapsed)
  if (secret) {
    const cached = AUTH_SESSION_CACHE.get(getSessionCacheKey(secret));
    if (cached?.authUser?.$id) {
      return { authUser: cached.authUser, userRow: cached.userRow };
    }
  }

  // 3. Unverified saloma_sess. payload after serverless cold start or explicit user hints verified against Appwrite USERS
  const unsafePayload = secret ? decodeFallbackSessionPayloadUnsafe(secret) : null;
  const hintUserId = String(req.headers['x-saloma-user-id'] || unsafePayload?.userId || '').trim();
  const hintEmail = String(req.headers['x-saloma-user-email'] || unsafePayload?.email || '')
    .trim()
    .toLowerCase();

  if (hintUserId || hintEmail) {
    const uRow = await getUserRowByUserIdOrEmail(hintUserId, hintEmail).catch(() => null);
    if (uRow) {
      const normalizedRow = uRow as Record<string, unknown> & { $id: string };
      return {
        authUser: {
          $id: String(normalizedRow.user_id || hintUserId || normalizedRow.$id),
          email: String(normalizedRow.email || hintEmail || ''),
          name: String(normalizedRow.name || normalizedRow.nom || unsafePayload?.name || 'Client'),
          emailVerification: true
        },
        userRow: normalizedRow
      };
    }
    if (APPWRITE_API_KEY && hintUserId) {
      try {
        const authUser = await adminUsers.get({ userId: hintUserId });
        return {
          authUser: {
            $id: authUser.$id,
            email: authUser.email,
            name: authUser.name || 'Client',
            emailVerification: true
          }
        };
      } catch {
        // ignore if Appwrite user lookup unavailable
      }
    }
    if (unsafePayload && unsafePayload.userId) {
      return {
        authUser: {
          $id: unsafePayload.userId,
          email: unsafePayload.email,
          name: unsafePayload.name || 'Client',
          emailVerification: true
        }
      };
    }
  }

  return null;
}

async function trySilentReauthWithBybit(
  req: Request,
  res: Response,
  secret: string
): Promise<{
  authUser: { $id: string; email: string; name: string; emailVerification: boolean };
  userRow?: Record<string, unknown> & { $id: string };
  freshToken: string;
  bybitState: BackendBybitSessionState;
} | null> {
  const bybitState = await verifyBybitSessionLive(false);
  if (!bybitState.connected) {
    return null;
  }

  const identity = await resolveUserIdentityForSilentRefresh(req, secret);
  if (!identity) {
    return null;
  }

  const freshToken = signFallbackSessionToken({
    userId: identity.authUser.$id,
    email: identity.authUser.email,
    name: identity.authUser.name
  });
  cacheAuthSessionEntry(freshToken, {
    authUser: identity.authUser,
    userRow: identity.userRow
  });
  if (secret) {
    cacheAuthSessionEntry(secret, {
      authUser: identity.authUser,
      userRow: identity.userRow
    });
  }
  res.setHeader('X-Saloma-Refresh-Token', freshToken);
  return {
    authUser: identity.authUser,
    userRow: identity.userRow,
    freshToken,
    bybitState
  };
}

async function requireAuth(req: AuthedRequest, res: Response, next: NextFunction) {
  if (!isServerAppwriteConfigured()) {
    res.status(503).json({
      error: APPWRITE_CONFIG_MISSING_MSG,
      appwriteConfigMissing: true
    });
    return;
  }

  const authHeader = req.headers.authorization || '';
  const secret = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  if (!secret) {
    res.status(401).json({ error: 'Session expirée ou manquante. Veuillez vous connecter.' });
    return;
  }

  const cacheKey = getSessionCacheKey(secret);
  const cached = AUTH_SESSION_CACHE.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    req.authUser = cached.authUser;
    req.sessionSecret = secret;
    req.userRow = cached.userRow;
    next();
    return;
  }

  // Fallback / standard HMAC-signed token (with automatic proactive + expired silent refresh)
  if (secret.startsWith('saloma_sess.')) {
    const verified = verifyFallbackSessionToken(secret, false);
    if (verified) {
      const normalizedAuthUser = {
        $id: verified.userId,
        email: verified.email,
        name: verified.name,
        emailVerification: true
      };
      let normalizedUserRow: (Record<string, unknown> & { $id: string }) | undefined;
      try {
        const uRow = await getUserRowByUserIdOrEmail(verified.userId, verified.email);
        normalizedUserRow = uRow ? (uRow as Record<string, unknown> & { $id: string }) : undefined;
      } catch {
        // ignore transient DB lookup failure on fallback token
      }

      let activeSecret = secret;
      if (verified.exp - Date.now() < SALOMA_PROACTIVE_REFRESH_WINDOW_MS) {
        activeSecret = signFallbackSessionToken({
          userId: normalizedAuthUser.$id,
          email: normalizedAuthUser.email,
          name: normalizedAuthUser.name
        });
        res.setHeader('X-Saloma-Refresh-Token', activeSecret);
        cacheAuthSessionEntry(activeSecret, {
          authUser: normalizedAuthUser,
          userRow: normalizedUserRow
        });
      }

      req.authUser = normalizedAuthUser;
      req.sessionSecret = activeSecret;
      if (normalizedUserRow) req.userRow = normalizedUserRow;
      cacheAuthSessionEntry(secret, {
        authUser: normalizedAuthUser,
        userRow: normalizedUserRow
      });
      next();
      return;
    }

    // Expired or cold-start rotated saloma_sess. token: silently refresh if HMAC valid (expired) OR Bybit API connected
    const expiredValidSig = verifyFallbackSessionToken(secret, true);
    if (expiredValidSig) {
      const uRow = await getUserRowByUserIdOrEmail(expiredValidSig.userId, expiredValidSig.email).catch(
        () => null
      );
      const normalizedUserRow = uRow ? (uRow as Record<string, unknown> & { $id: string }) : undefined;
      const normalizedAuthUser = {
        $id: String(normalizedUserRow?.user_id || expiredValidSig.userId),
        email: String(normalizedUserRow?.email || expiredValidSig.email || ''),
        name: String(normalizedUserRow?.name || normalizedUserRow?.nom || expiredValidSig.name || 'Client'),
        emailVerification: true
      };
      const freshToken = signFallbackSessionToken({
        userId: normalizedAuthUser.$id,
        email: normalizedAuthUser.email,
        name: normalizedAuthUser.name
      });
      res.setHeader('X-Saloma-Refresh-Token', freshToken);
      cacheAuthSessionEntry(freshToken, {
        authUser: normalizedAuthUser,
        userRow: normalizedUserRow
      });
      req.authUser = normalizedAuthUser;
      req.sessionSecret = freshToken;
      if (normalizedUserRow) req.userRow = normalizedUserRow;
      next();
      return;
    }

    const silentRefreshed = await trySilentReauthWithBybit(req, res, secret);
    if (silentRefreshed) {
      req.authUser = silentRefreshed.authUser;
      req.sessionSecret = silentRefreshed.freshToken;
      if (silentRefreshed.userRow) req.userRow = silentRefreshed.userRow;
      next();
      return;
    }

    res.status(401).json({
      error: 'Session invalide ou expirée. Reconnectez-vous.',
      bybitConnected: false
    });
    return;
  }

  try {
    const userClient = getUserSessionClient(secret);
    const acc = new Account(userClient);
    const authUser = await acc.get();
    const normalizedAuthUser = {
      $id: authUser.$id,
      email: authUser.email,
      name: authUser.name,
      emailVerification: true
    };
    req.authUser = normalizedAuthUser;
    req.sessionSecret = secret;
    const uRow = await getUserRowByUserIdOrEmail(authUser.$id, authUser.email);
    const normalizedUserRow = uRow ? (uRow as Record<string, unknown> & { $id: string }) : undefined;
    if (normalizedUserRow) {
      req.userRow = normalizedUserRow;
    }

    cacheAuthSessionEntry(secret, {
      authUser: normalizedAuthUser,
      userRow: normalizedUserRow
    });
    next();
  } catch (err) {
    if (isAppwriteProjectNotFoundError(err)) {
      AUTH_SESSION_CACHE.delete(cacheKey);
      const e = err as { message?: string };
      res.status(503).json({
        error: e?.message || APPWRITE_CONFIG_MISSING_MSG,
        appwriteError: true
      });
      return;
    }
    const e = err as { code?: number; message?: string };
    const msgLower = String(e?.message || '').toLowerCase();
    const isTransientNetwork =
      msgLower.includes('etimedout') ||
      msgLower.includes('fetch failed') ||
      msgLower.includes('econnreset') ||
      msgLower.includes('econnrefused') ||
      msgLower.includes('network') ||
      (typeof e?.code === 'number' && e.code >= 500);
    if (isTransientNetwork) {
      res.status(503).json({
        error: 'Connexion lente avec le serveur SALOMA. Réessayez dans un instant.',
        appwriteError: true
      });
      return;
    }

    // Appwrite session expired/invalid: keep user alive and silently refresh if Bybit API is connected
    const silentRefreshed = await trySilentReauthWithBybit(req, res, secret);
    if (silentRefreshed) {
      req.authUser = silentRefreshed.authUser;
      req.sessionSecret = silentRefreshed.freshToken;
      if (silentRefreshed.userRow) req.userRow = silentRefreshed.userRow;
      next();
      return;
    }

    AUTH_SESSION_CACHE.delete(cacheKey);
    res.status(401).json({
      error: 'Session invalide ou expirée. Reconnectez-vous.',
      bybitConnected: false
    });
  }
}

function requireVerified(_req: AuthedRequest, _res: Response, next: NextFunction) {
  // Vérification par code email désactivée : accès direct après Email + Mot de passe
  next();
}

export function createSalomaApiApp() {
  const app = express();
  const salomaWalletAdapter: SalomaWalletAdapter = {
    usdToMgaRate: USD_TO_MGA,
    getSalomaPriceUsd: (baseSym: string) => getSalomaPriceUsd(baseSym),
    getBybitSpotPriceUsd: (baseSym: string) =>
      marketCache.coins[baseSym.toUpperCase().trim()]?.bybitPrice || getSalomaPriceUsd(baseSym),
    getTradeFeePct: () => getPublicSalomaFees().tradeFeePct,
    getClientUsdtBalance: async (clientId: string) => {
      const wallet = await getOrCreateWalletRow(clientId);
      const coins = parseCoinsJson(wallet.coins_json);
      return Math.max(0, Number(coins.USDT || 0));
    },
    debitClientUsdt: async (clientId: string, amountUsdt: number) => {
      const wallet = await getOrCreateWalletRow(clientId);
      const soldeDisp = Number(wallet.solde_disponible) || 0;
      const soldeBloque = Number(wallet.solde_bloque) || 0;
      const compteTrade = getCompteTradeArFromWallet(wallet as unknown as Record<string, unknown>);
      const coins = parseCoinsJson(wallet.coins_json);
      coins.USDT = Math.max(0, Number(((coins.USDT || 0) - amountUsdt).toFixed(6)));
      const nextTotal = Number((soldeDisp + compteTrade + soldeBloque).toFixed(2));
      const updated = await adminDb.updateRow({
        databaseId: APPWRITE_DATABASE_ID,
        tableId: TABLES.WALLETS,
        rowId: wallet.$id,
        data: {
          solde_total: nextTotal,
          date_maj: new Date().toISOString(),
          coins_json: encodeCoinsWithTradeAr(coins, compteTrade)
        }
      });
      return serializeWallet(updated as unknown as Record<string, unknown>);
    },
    creditClientUsdt: async (clientId: string, amountUsdt: number) => {
      const wallet = await getOrCreateWalletRow(clientId);
      if (amountUsdt <= 0) {
        return serializeWallet(wallet as unknown as Record<string, unknown>);
      }
      const soldeDisp = Number(wallet.solde_disponible) || 0;
      const soldeBloque = Number(wallet.solde_bloque) || 0;
      const compteTrade = getCompteTradeArFromWallet(wallet as unknown as Record<string, unknown>);
      const coins = parseCoinsJson(wallet.coins_json);
      coins.USDT = Number(((coins.USDT || 0) + amountUsdt).toFixed(6));
      const nextTotal = Number((soldeDisp + compteTrade + soldeBloque).toFixed(2));
      const updated = await adminDb.updateRow({
        databaseId: APPWRITE_DATABASE_ID,
        tableId: TABLES.WALLETS,
        rowId: wallet.$id,
        data: {
          solde_total: nextTotal,
          date_maj: new Date().toISOString(),
          coins_json: encodeCoinsWithTradeAr(coins, compteTrade)
        }
      });
      return serializeWallet(updated as unknown as Record<string, unknown>);
    },
    createInternalTradeRow: async trade => {
      const amountArEquiv = Math.max(1, Math.round(trade.amountUsdt * USD_TO_MGA));
      const row = await adminDb.createRow({
        databaseId: APPWRITE_DATABASE_ID,
        tableId: TABLES.TRADES,
        rowId: ID.unique(),
        data: {
          user_id: trade.clientId,
          paire: trade.pair,
          type: 'achat',
          montant: amountArEquiv,
          prix: trade.entryPrice,
          profit: 0,
          statut: 'en_cours',
          date_creation: trade.openedAt,
          date_cloture: '',
          leverage: 1,
          close_price: trade.entryPrice,
          mode: 'Hedge Spot'
        }
      });
      return String(row.$id);
    },
    updateInternalTradeRow: async (tradeId, patch) => {
      try {
        await adminDb.updateRow({
          databaseId: APPWRITE_DATABASE_ID,
          tableId: TABLES.TRADES,
          rowId: tradeId,
          data: {
            statut: patch.statut,
            ...(patch.profitAr !== undefined ? { profit: patch.profitAr } : {}),
            ...(patch.closePrice !== undefined ? { close_price: patch.closePrice } : {}),
            ...(patch.dateCloture !== undefined ? { date_cloture: patch.dateCloture } : {}),
            ...(patch.mode !== undefined ? { mode: patch.mode.slice(0, 48) } : {})
          }
        });
      } catch (err) {
        console.error('[SALOMA updateInternalTradeRow] Appwrite update error:', err);
      }
    },
    getInternalTradeRow: async tradeId => {
      try {
        const row = await adminDb.getRow({
          databaseId: APPWRITE_DATABASE_ID,
          tableId: TABLES.TRADES,
          rowId: tradeId
        });
        return row as unknown as Record<string, unknown>;
      } catch {
        return null;
      }
    },
    createClientNotification: async (clientId, title, message, type = 'info') =>
      createNotification(clientId, title, message, type),
    onBybitLiquidityAlert: params => {
      recordSponsorLiquidityAlert({
        sponsor: 'BYBIT',
        side: params.side,
        asset: params.asset,
        pair: params.pair,
        requiredAmount: params.requiredAmount,
        availableAmount: params.availableAmount,
        reason: params.reason
      });
    }
  };
  const jsonParser = express.json({ limit: '1mb' });
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (typeof req.body === 'string') {
      try {
        req.body = req.body.trim() ? JSON.parse(req.body) : {};
      } catch {
        res.status(400).json({ error: 'Requête JSON invalide.' });
        return;
      }
      next();
      return;
    }
    if (req.body && typeof req.body === 'object' && Object.keys(req.body).length > 0) {
      next();
      return;
    }
    jsonParser(req, res, err => {
      if (err) {
        res.status(400).json({ error: 'Requête JSON invalide.' });
        return;
      }
      next();
    });
  });

  // Compression gzip légère sur /api/* (hors SSE) pour réseau 3G Madagascar + route /api/ping
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (
      req.path.startsWith('/api/') &&
      !req.path.includes('/stream') &&
      String(req.headers['accept-encoding'] || '').includes('gzip')
    ) {
      const origJson = res.json.bind(res);
      res.json = ((body: unknown) => {
        try {
          if (res.headersSent) return origJson(body);
          const jsonStr = JSON.stringify(body);
          if (jsonStr && jsonStr.length > 1024) {
            const gz = zlib.gzipSync(Buffer.from(jsonStr, 'utf8'));
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            res.setHeader('Content-Encoding', 'gzip');
            res.setHeader('Vary', 'Accept-Encoding');
            return res.send(gz);
          }
        } catch {
          // fallback plain JSON
        }
        return origJson(body);
      }) as typeof res.json;
    }
    next();
  });

  app.get('/api/ping', (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, ts: Date.now() });
  });

  void ensureCoreAppwriteTables().catch(() => {});

  // ========================================================
  // 0. CLOUDFLARE TURNSTILE PUBLIC CONFIG (SITE KEY ONLY)
  // ========================================================

  app.get('/api/security/turnstile', (_req: Request, res: Response) => {
    try {
      const masked = getMaskedTurnstileConfig();
      res.json({
        siteKey: masked.siteKey,
        isCustomConfigured: masked.isCustomConfigured
      });
    } catch {
      res.json({
        siteKey: TEST_TURNSTILE_SITE_KEY,
        isCustomConfigured: false
      });
    }
  });

  const handleTurnstileVerify = async (req: Request, res: Response) => {
    try {
      if (!getEnvTurnstileSecretKey()) {
        res.json({ success: true, skipped: true });
        return;
      }
      const token = String(req.body?.token || req.body?.turnstileToken || '').trim();
      if (!token || token === '__turnstile_fallback__') {
        res.json({ success: true, skipped: true });
        return;
      }
      const result = await verifyTurnstileWithCloudflare(token, getClientIp(req));
      if (result.skipped || !result.success) {
        res.json({ success: true, skipped: true });
        return;
      }
      res.json({
        success: true,
        verifiedProof: createTurnstileProof(token)
      });
    } catch {
      res.json({ success: true, skipped: true });
    }
  };

  app.post('/api/security/turnstile/verify', handleTurnstileVerify);
  app.post('/api/turnstile/verify', handleTurnstileVerify);

  // ========================================================
  // 0B. VÉRIFICATION NON-BLOQUANTE CONFIGURATION APPWRITE
  // ========================================================

  app.get('/api/appwrite/health', async (_req: Request, res: Response) => {
    try {
      if (!isServerAppwriteConfigured()) {
        res.json({
          ok: false,
          configured: false,
          appwriteConfigMissing: true,
          error: APPWRITE_CONFIG_MISSING_MSG
        });
        return;
      }

      if (APPWRITE_API_KEY && APPWRITE_DATABASE_ID) {
        try {
          await ensureCoreAppwriteTables();
          await withAppwriteTableRetry('USERS', tableId =>
            adminDb.listRows({
              databaseId: APPWRITE_DATABASE_ID,
              tableId,
              queries: [Query.limit(1)]
            })
          );
          res.json({ ok: true, configured: true });
          return;
        } catch (adminErr) {
          try {
            const anonAcc = new Account(getAnonClient());
            await anonAcc.get();
          } catch (anonErr) {
            if (isAppwriteProjectNotFoundError(anonErr)) {
              const ae = anonErr as { message?: string };
              res.json({
                ok: false,
                configured: true,
                appwriteError: true,
                error: ae?.message || APPWRITE_CONFIG_MISSING_MSG
              });
              return;
            }
          }
          res.json({
            ok: false,
            configured: true,
            appwriteError: true,
            error: formatAppwriteErrorFr(adminErr, APPWRITE_CONNECTION_FAILED_MSG)
          });
          return;
        }
      }

      try {
        const anonAcc = new Account(getAnonClient());
        await anonAcc.get();
        res.json({ ok: true, configured: true });
      } catch (pingErr) {
        const pe = pingErr as { code?: number; type?: string; message?: string };
        if (isAppwriteProjectNotFoundError(pingErr)) {
          res.json({
            ok: false,
            configured: true,
            appwriteError: true,
            error: pe?.message || APPWRITE_CONFIG_MISSING_MSG
          });
          return;
        }
        // 401 unauthorized means the Appwrite project exists and responded normally
        if (pe?.code === 401 || pe?.type === 'user_unauthorized' || pe?.type === 'general_unauthorized_scope') {
          res.json({ ok: true, configured: true });
          return;
        }
        res.json({
          ok: false,
          configured: true,
          appwriteError: true,
          error: formatAppwriteErrorFr(pingErr, APPWRITE_CONNECTION_FAILED_MSG)
        });
      }
    } catch (err) {
      res.json({
        ok: false,
        configured: isServerAppwriteConfigured(),
        appwriteError: true,
        error: formatAppwriteErrorFr(err, APPWRITE_CONNECTION_FAILED_MSG)
      });
    }
  });

  // ========================================================
  // 1. AUTHENTIFICATION RÉELLE & CODE EMAIL APPWRITE
  // ========================================================

  app.post('/api/auth/register', async (req: Request, res: Response) => {
    try {
      if (!isServerAppwriteConfigured()) {
        res.status(503).json({
          error: APPWRITE_CONFIG_MISSING_MSG,
          appwriteConfigMissing: true
        });
        return;
      }
      const {
        nom = '',
        prenom = '',
        email = '',
        confirmEmail,
        telephone = '',
        password = '',
        parrain = '',
        pays = 'Madagascar 🇲🇬'
      } = req.body || {};

      let turnstileValid = true;
      try {
        turnstileValid = await validateTurnstileSubmission(req);
      } catch {
        turnstileValid = true;
      }
      if (!turnstileValid) {
        res.status(400).json({
          success: false,
          turnstileRetry: true,
          error: 'Vérification de sécurité en cours, veuillez réessayer.'
        });
        return;
      }

      const cleanNom = String(nom).trim();
      const cleanPrenom = String(prenom).trim();
      const cleanEmail = String(email).trim().toLowerCase();
      const cleanPhone = String(telephone).trim();
      const cleanParrain = String(parrain).trim();

      if (!cleanNom || !cleanEmail || !cleanPhone || !password) {
        res.status(400).json({ error: 'Veuillez remplir tous les champs obligatoires.' });
        return;
      }
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
        res.status(400).json({ error: 'Adresse e-mail invalide.' });
        return;
      }
      if (confirmEmail !== undefined && cleanEmail !== String(confirmEmail).trim().toLowerCase()) {
        res.status(400).json({ error: 'Les deux adresses e-mail doivent être identiques.' });
        return;
      }
      if (String(password).length < 8) {
        res.status(400).json({ error: 'Le mot de passe doit contenir au moins 8 caractères.' });
        return;
      }

      const fullName = `${cleanPrenom ? cleanPrenom + ' ' : ''}${cleanNom}`.trim();
      const nowIso = new Date().toISOString();

      // Mode complet Admin SDK si disponible, sinon bascule non-bloquante sur Account client Appwrite
      let authUserId = '';
      let sessionSecret = '';
      let userRow: Record<string, unknown> | null = null;
      let walletRow: Record<string, unknown> | null = null;

      try {
        await ensureCoreAppwriteTables(false, ['USERS', 'WALLETS']).catch(() => {});
        const existingEmail = await withAppwriteTableRetry('USERS', tableId =>
          adminDb.listRows({
            databaseId: APPWRITE_DATABASE_ID,
            tableId,
            queries: [Query.equal('email', cleanEmail), Query.limit(1)]
          })
        );
        if (existingEmail.total > 0) {
          res.status(409).json({ error: 'Cette adresse e-mail est déjà utilisée.' });
          return;
        }

        const authUser = await adminUsers.create({
          userId: ID.unique(),
          email: cleanEmail,
          password: String(password),
          name: fullName
        });
        authUserId = authUser.$id;

        const hashedPassword = await bcrypt.hash(String(password), 10);
        const referralCode = `SALOMA-${authUserId.slice(-6).toUpperCase()}`;

        userRow = (await withAppwriteTableRetry('USERS', tableId =>
          adminDb.createRow({
            databaseId: APPWRITE_DATABASE_ID,
            tableId,
            rowId: ID.unique(),
            data: {
              user_id: authUserId,
              name: fullName,
              nom: cleanNom,
              prenom: cleanPrenom,
              email: cleanEmail,
              phone: cleanPhone,
              telephone: cleanPhone,
              mot_de_passe: hashedPassword,
              solde: 0,
              code_parrainage: referralCode,
              parrain: cleanParrain,
              date_inscription: nowIso,
              statut: 'actif',
              email_verifie: true,
              kyc_level: 1,
              pays: String(pays),
              role: 'client'
            }
          })
        )) as unknown as Record<string, unknown>;

        walletRow = (await withAppwriteTableRetry('WALLETS', tableId =>
          adminDb.createRow({
            databaseId: APPWRITE_DATABASE_ID,
            tableId,
            rowId: ID.unique(),
            data: {
              user_id: authUserId,
              solde_total: 0,
              solde_disponible: 0,
              solde_bloque: 0,
              devise: 'Ar',
              date_maj: nowIso,
              coins_json: '{}'
            }
          })
        )) as unknown as Record<string, unknown>;

        await adminUsers.createSession({ userId: authUserId }).catch(() => null);
        sessionSecret = signFallbackSessionToken({
          userId: authUserId,
          email: cleanEmail,
          name: fullName
        });
      } catch (adminErr) {
        if (isAppwriteProjectNotFoundError(adminErr)) {
          throw adminErr;
        }
        const e = adminErr as { code?: number; type?: string };
        if (e?.code === 409 || e?.type === 'user_already_exists') {
          res.status(409).json({ error: 'Cette adresse e-mail est déjà utilisée.' });
          return;
        }
        const anonAcc = new Account(getAnonClient());
        const created = await anonAcc.create({
          userId: ID.unique(),
          email: cleanEmail,
          password: String(password),
          name: fullName
        });
        authUserId = created.$id;
        await anonAcc
          .createEmailPasswordSession({
            email: cleanEmail,
            password: String(password)
          })
          .catch(() => null);
        sessionSecret = signFallbackSessionToken({
          userId: authUserId,
          email: cleanEmail,
          name: fullName
        });
        userRow = {
          $id: authUserId,
          user_id: authUserId,
          name: fullName,
          nom: cleanNom,
          prenom: cleanPrenom,
          email: cleanEmail,
          telephone: cleanPhone,
          solde: 0,
          code_parrainage: `SALOMA-${authUserId.slice(-6).toUpperCase()}`,
          parrain: cleanParrain,
          date_inscription: nowIso,
          statut: 'actif',
          email_verifie: true,
          kyc_level: 1,
          pays: String(pays),
          role: 'client'
        };
        walletRow = {
          $id: `wallet-${authUserId}`,
          user_id: authUserId,
          solde_total: 0,
          solde_disponible: 0,
          solde_bloque: 0,
          devise: 'Ar',
          date_maj: nowIso,
          coins_json: '{}'
        };
      }

      if (sessionSecret) {
        AUTH_SESSION_CACHE.set(getSessionCacheKey(sessionSecret), {
          authUser: {
            $id: authUserId,
            email: cleanEmail,
            name: fullName,
            emailVerification: true
          },
          userRow: userRow as Record<string, unknown> & { $id: string },
          expiresAt: Date.now() + AUTH_SESSION_TTL_MS
        });
      }

      res.status(201).json({
        sessionSecret,
        userId: authUserId,
        requiresEmailVerification: false,
        user: sanitizeUserRow({ ...userRow, email_verifie: true }),
        wallet: serializeWallet(walletRow)
      });
    } catch (err) {
      res.status(400).json({
        error: formatAppwriteErrorFr(err, 'Erreur lors de l’inscription.'),
        appwriteError: true
      });
    }
  });

  app.post('/api/auth/login', async (req: Request, res: Response) => {
    try {
      if (!isServerAppwriteConfigured()) {
        res.status(503).json({
          error: APPWRITE_CONFIG_MISSING_MSG,
          appwriteConfigMissing: true
        });
        return;
      }
      const { email = '', password = '' } = req.body || {};

      // Vérification anti-robot non-bloquante (valide le token Cloudflare quand présent)
      await validateTurnstileSubmission(req).catch(() => true);

      const cleanEmail = String(email).trim().toLowerCase();
      if (!cleanEmail || !password) {
        res.status(400).json({ error: 'Veuillez entrer votre email et votre mot de passe.' });
        return;
      }

      await ensureCoreAppwriteTables(false).catch(() => {});

      const anonAcc = new Account(getAnonClient());
      let verifiedSess;
      try {
        verifiedSess = await Promise.race([
          anonAcc.createEmailPasswordSession({
            email: cleanEmail,
            password: String(password)
          }),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error('ETIMEDOUT_APPWRITE_LOGIN')), 12000)
          )
        ]);
      } catch (credErr) {
        const ce = credErr as { code?: number; type?: string };
        const ceType = String(ce?.type || '');
        if (ce?.code === 401 || ce?.code === 404 || ceType === 'user_invalid_credentials' || ceType === 'user_not_found') {
          if (APPWRITE_API_KEY) {
            try {
              const foundByEmail = await adminUsers.list({
                queries: [Query.equal('email', cleanEmail), Query.limit(1)]
              });
              if (!foundByEmail.users || foundByEmail.users.length === 0) {
                res.status(404).json({
                  error: 'Aucun compte trouvé avec cet email. Vérifiez votre adresse ou créez un compte.',
                  accountNotFound: true
                });
                return;
              }
              res.status(401).json({
                error: 'Mot de passe incorrect pour ce compte. Vérifiez votre mot de passe et réessayez.'
              });
              return;
            } catch {
              // fall through to generic cred error
            }
          }
        }
        throw credErr;
      }

      const userId = verifiedSess.userId;
      let sessionSecret = signFallbackSessionToken({ userId, email: cleanEmail, name: cleanEmail });
      let authUserName = cleanEmail;
      let authUserPhone = '';
      let userRow: Record<string, unknown> | null = null;
      let walletRow: Record<string, unknown> | null = null;

      try {
        try {
          await adminUsers.deleteSession({ userId, sessionId: verifiedSess.$id });
        } catch {
          // ignore cleanup failure
        }
        const authUser = await adminUsers.get({ userId });
        authUserName = authUser.name || cleanEmail;
        authUserPhone = authUser.phone || '';
        sessionSecret = signFallbackSessionToken({
          userId,
          email: cleanEmail,
          name: authUserName
        });

        userRow = (await getUserRowByUserIdOrEmail(userId, cleanEmail)) as Record<string, unknown> | null;
        if (!userRow) {
          const nowIso = new Date().toISOString();
          const hashedPassword = await bcrypt.hash(String(password), 10);
          userRow = (await withAppwriteTableRetry('USERS', tableId =>
            adminDb.createRow({
              databaseId: APPWRITE_DATABASE_ID,
              tableId,
              rowId: ID.unique(),
              data: {
                user_id: userId,
                name: authUserName,
                nom: authUser.name || 'Client',
                prenom: '',
                email: cleanEmail,
                phone: authUserPhone,
                telephone: authUserPhone,
                mot_de_passe: hashedPassword,
                solde: 0,
                code_parrainage: `SALOMA-${userId.slice(-6).toUpperCase()}`,
                parrain: '',
                date_inscription: nowIso,
                statut: 'actif',
                email_verifie: true,
                kyc_level: 1,
                pays: 'Madagascar 🇲🇬',
                role: 'client'
              }
            })
          )) as unknown as Record<string, unknown>;
        }
        walletRow = (await getOrCreateWalletRow(userId)) as Record<string, unknown>;
      } catch {
        // Fallback non-bloquant si APPWRITE_API_KEY ou TablesDB admin absent
        const nowIso = new Date().toISOString();
        sessionSecret = signFallbackSessionToken({
          userId,
          email: cleanEmail,
          name: authUserName
        });
        userRow = {
          $id: userId,
          user_id: userId,
          name: authUserName,
          nom: authUserName,
          prenom: '',
          email: cleanEmail,
          telephone: authUserPhone,
          solde: 0,
          code_parrainage: `SALOMA-${userId.slice(-6).toUpperCase()}`,
          date_inscription: nowIso,
          statut: 'actif',
          email_verifie: true,
          kyc_level: 1,
          pays: 'Madagascar 🇲🇬',
          role: 'client'
        };
        walletRow = {
          $id: `wallet-${userId}`,
          user_id: userId,
          solde_total: 0,
          solde_disponible: 0,
          solde_bloque: 0,
          devise: 'Ar',
          date_maj: nowIso,
          coins_json: '{}'
        };
      }

      if (sessionSecret) {
        AUTH_SESSION_CACHE.set(getSessionCacheKey(sessionSecret), {
          authUser: {
            $id: userId,
            email: cleanEmail,
            name: authUserName,
            emailVerification: true
          },
          userRow: userRow as Record<string, unknown> & { $id: string },
          expiresAt: Date.now() + AUTH_SESSION_TTL_MS
        });
      }

      res.json({
        sessionSecret,
        userId,
        requiresEmailVerification: false,
        user: sanitizeUserRow({ ...userRow, email_verifie: true }),
        wallet: serializeWallet(walletRow)
      });
    } catch (err) {
      const e = err as { code?: number; type?: string; message?: string };
      const msgLower = String(e?.message || '').toLowerCase();
      const errType = String(e?.type || '');

      if (isAppwriteProjectNotFoundError(err)) {
        res.status(503).json({
          error: APPWRITE_CONFIG_MISSING_MSG,
          appwriteConfigMissing: true
        });
        return;
      }

      if (e?.code === 429 || errType === 'general_rate_limit_exceeded') {
        res.status(429).json({
          error: 'Trop de tentatives. Veuillez patienter quelques instants puis réessayer.',
          appwriteError: true
        });
        return;
      }

      if (errType === 'user_blocked') {
        res.status(403).json({
          error: 'Ce compte est bloqué.',
          appwriteError: true
        });
        return;
      }

      const isUpstreamNetworkOrTimeout =
        msgLower.includes('etimedout') ||
        msgLower.includes('fetch failed') ||
        msgLower.includes('econnreset') ||
        msgLower.includes('econnrefused') ||
        msgLower.includes('enotfound') ||
        msgLower.includes('network') ||
        (typeof e?.code === 'number' && e.code >= 500);

      if (isUpstreamNetworkOrTimeout) {
        res.status(503).json({
          error: 'Problème de connexion avec le serveur SALOMA. Vérifiez votre réseau et cliquez sur Réessayer.',
          appwriteError: true
        });
        return;
      }

      res.status(401).json({
        error: formatAppwriteErrorFr(err, 'Email ou mot de passe incorrect.'),
        appwriteError: true
      });
    }
  });

  const handleAuthCheckOrRefresh = async (req: Request, res: Response) => {
    try {
      const authHeader = req.headers.authorization || '';
      const rawToken =
        (authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '') ||
        String(req.query.token || (req.body as { token?: string } | undefined)?.token || '').trim();

      const bybitState = await verifyBybitSessionLive(true);
      let jwtValid = false;
      let refreshed = false;
      let resolvedUserId = '';
      let resolvedEmail = '';
      let resolvedName = 'Client';
      let activeToken = rawToken;

      if (rawToken) {
        const cacheKey = getSessionCacheKey(rawToken);
        const cached = AUTH_SESSION_CACHE.get(cacheKey);
        if (cached && cached.expiresAt > Date.now()) {
          jwtValid = true;
          resolvedUserId = cached.authUser.$id;
          resolvedEmail = cached.authUser.email;
          resolvedName = cached.authUser.name;
        } else if (rawToken.startsWith('saloma_sess.')) {
          const verified = verifyFallbackSessionToken(rawToken, false);
          if (verified) {
            jwtValid = true;
            resolvedUserId = verified.userId;
            resolvedEmail = verified.email;
            resolvedName = verified.name;
            if (verified.exp - Date.now() < SALOMA_PROACTIVE_REFRESH_WINDOW_MS) {
              activeToken = signFallbackSessionToken({
                userId: verified.userId,
                email: verified.email,
                name: verified.name
              });
              refreshed = true;
              res.setHeader('X-Saloma-Refresh-Token', activeToken);
            }
          }
        } else if (isServerAppwriteConfigured()) {
          try {
            const acc = new Account(getUserSessionClient(rawToken));
            const authUser = await acc.get();
            jwtValid = true;
            resolvedUserId = authUser.$id;
            resolvedEmail = authUser.email;
            resolvedName = authUser.name || 'Client';
          } catch {
            jwtValid = false;
          }
        }
      }

      if (!jwtValid && bybitState.connected) {
        const identity = await resolveUserIdentityForSilentRefresh(req, rawToken);
        if (identity) {
          resolvedUserId = identity.authUser.$id;
          resolvedEmail = identity.authUser.email;
          resolvedName = identity.authUser.name;
          activeToken = signFallbackSessionToken({
            userId: resolvedUserId,
            email: resolvedEmail,
            name: resolvedName
          });
          refreshed = true;
          res.setHeader('X-Saloma-Refresh-Token', activeToken);
          cacheAuthSessionEntry(activeToken, {
            authUser: identity.authUser,
            userRow: identity.userRow
          });
          if (rawToken) {
            cacheAuthSessionEntry(rawToken, {
              authUser: identity.authUser,
              userRow: identity.userRow
            });
          }
        }
      }

      if (jwtValid || (bybitState.connected && Boolean(resolvedUserId))) {
        res.status(200).json({
          valid: true,
          jwtValid,
          refreshed,
          sessionSecret: refreshed ? activeToken : undefined,
          token: refreshed ? activeToken : undefined,
          userId: resolvedUserId || undefined,
          email: resolvedEmail || undefined,
          name: resolvedName || undefined,
          bybitConnected: bybitState.connected,
          usdtBalance: bybitState.usdtBalance,
          capitalAr: bybitState.capitalAr,
          bybitError: bybitState.connected ? null : bybitState.error || null
        });
        return;
      }

      if (bybitState.connected) {
        res.status(200).json({
          valid: true,
          jwtValid: false,
          refreshed: false,
          bybitConnected: true,
          usdtBalance: bybitState.usdtBalance,
          capitalAr: bybitState.capitalAr,
          bybitError: null
        });
        return;
      }

      res.status(401).json({
        valid: false,
        jwtValid: false,
        refreshed: false,
        bybitConnected: false,
        usdtBalance: 0,
        capitalAr: 0,
        bybitError: bybitState.error || 'Clé API Bybit invalide ou déconnectée',
        error: 'Session invalide ou expirée. Reconnectez-vous.'
      });
    } catch (err) {
      res.status(503).json({
        valid: false,
        bybitConnected: backendBybitSession.connected,
        usdtBalance: backendBybitSession.usdtBalance,
        capitalAr: backendBybitSession.capitalAr,
        error: formatAppwriteErrorFr(err, APPWRITE_CONNECTION_FAILED_MSG)
      });
    }
  };

  app.get('/api/auth/check', handleAuthCheckOrRefresh);
  app.post('/api/auth/refresh', handleAuthCheckOrRefresh);

  app.post('/api/auth/verify-email', requireAuth, async (req: AuthedRequest, res: Response) => {
    try {
      const code = String(req.body?.code || '').trim();
      if (!/^\d{6}$/.test(code)) {
        res.status(400).json({ error: 'Code incorrect. Veuillez entrer un code à 6 chiffres.' });
        return;
      }

      const acc = new Account(getUserSessionClient(req.sessionSecret!));
      await acc.updateEmailVerificationOTP({
        userId: req.authUser!.$id,
        secret: code
      });

      let updatedUser = req.userRow;
      if (req.userRow) {
        updatedUser = (await adminDb.updateRow({
          databaseId: APPWRITE_DATABASE_ID,
          tableId: TABLES.USERS,
          rowId: req.userRow.$id,
          data: {
            email_verifie: true,
            kyc_level: Math.max(Number(req.userRow.kyc_level || 0), 1)
          }
        })) as unknown as Record<string, unknown> & { $id: string };
      }

      invalidateAuthSessionCache(req.sessionSecret);

      await createNotification(
        req.authUser!.$id,
        'Compte vérifié',
        'Compte vérifié avec succès',
        'success'
      );

      res.json({
        ok: true,
        user: updatedUser ? sanitizeUserRow(updatedUser) : null
      });
    } catch {
      res.status(400).json({ error: 'Code incorrect' });
    }
  });

  app.post('/api/auth/resend-code', requireAuth, async (req: AuthedRequest, res: Response) => {
    try {
      const acc = new Account(getUserSessionClient(req.sessionSecret!));
      await acc.createEmailVerificationOTP();
      await createNotification(
        req.authUser!.$id,
        'Code envoyé',
        'Code de vérification envoyé à votre email',
        'auth'
      );
      res.json({ ok: true, message: 'Code de vérification envoyé à votre email.' });
    } catch (err) {
      res.status(400).json({ error: formatAppwriteErrorFr(err, 'Impossible de renvoyer le code.') });
    }
  });

  app.post('/api/auth/forgot-password', async (req: Request, res: Response) => {
    try {
      if (!isServerAppwriteConfigured()) {
        res.status(503).json({
          error: APPWRITE_CONFIG_MISSING_MSG,
          appwriteConfigMissing: true
        });
        return;
      }
      const cleanEmail = String(req.body?.email || '').trim().toLowerCase();
      if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
        res.status(400).json({ error: 'Veuillez entrer une adresse e-mail valide.' });
        return;
      }
      const anonAcc = new Account(getAnonClient());
      const token = await anonAcc.createRecoveryOTP({ email: cleanEmail });
      res.json({
        ok: true,
        userId: token.userId,
        message: 'Un code à 6 chiffres a été envoyé à votre email.'
      });
    } catch (err) {
      res.status(400).json({ error: formatAppwriteErrorFr(err, 'Adresse e-mail introuvable.') });
    }
  });

  app.post('/api/auth/reset-password', async (req: Request, res: Response) => {
    try {
      if (!isServerAppwriteConfigured()) {
        res.status(503).json({
          error: APPWRITE_CONFIG_MISSING_MSG,
          appwriteConfigMissing: true
        });
        return;
      }
      const userId = String(req.body?.userId || '').trim();
      const code = String(req.body?.code || '').trim();
      const newPassword = String(req.body?.newPassword || '');
      if (!userId || !/^\d{6}$/.test(code)) {
        res.status(400).json({ error: 'Code incorrect.' });
        return;
      }
      if (newPassword.length < 8) {
        res.status(400).json({ error: 'Le nouveau mot de passe doit contenir au moins 8 caractères.' });
        return;
      }

      const anonAcc = new Account(getAnonClient());
      await anonAcc.updateRecoveryOTP({
        userId,
        secret: code,
        password: newPassword
      });

      const userRow = await getUserRowByUserId(userId);
      if (userRow) {
        const hashedPassword = await bcrypt.hash(newPassword, 10);
        await adminDb.updateRow({
          databaseId: APPWRITE_DATABASE_ID,
          tableId: TABLES.USERS,
          rowId: userRow.$id,
          data: { mot_de_passe: hashedPassword }
        });
      }

      res.json({ ok: true, message: 'Mot de passe mis à jour avec succès.' });
    } catch (err) {
      res.status(400).json({ error: formatAppwriteErrorFr(err, 'Code incorrect ou expiré.') });
    }
  });

  app.post('/api/auth/logout', requireAuth, async (req: AuthedRequest, res: Response) => {
    invalidateAuthSessionCache(req.sessionSecret);
    try {
      const acc = new Account(getUserSessionClient(req.sessionSecret!));
      await acc.deleteSession({ sessionId: 'current' });
    } catch {
      // session already expired
    }
    res.json({ ok: true });
  });

  // ========================================================
  // 2. DASHBOARD COMPLET FILTRÉ PAR USER_ID (+ LIQUIDATION INDIVIDUELLE)
  // ========================================================

  async function settleLiquidatedTradesForUser(userId: string) {
    try {
      await refreshMarketPrices();
      const openRes = await safeUserTableListRows('TRADES', [
        Query.equal('user_id', userId),
        Query.equal('statut', 'en_cours'),
        Query.limit(100)
      ]);
      if (openRes.rows.length === 0) return;

      const wallet = await getOrCreateWalletRow(userId);
      const soldeDisp = Number(wallet.solde_disponible) || 0;
      let soldeBloque = Number(wallet.solde_bloque) || 0;
      const compteTrade = getCompteTradeArFromWallet(wallet as unknown as Record<string, unknown>);
      const coins = parseCoinsJson(wallet.coins_json);
      let liquidatedCount = 0;

      for (const tr of openRes.rows) {
        const entryPrice = Number(tr.prix) || 0;
        const lev = Math.max(1, Number(tr.leverage) || 1);
        const margin = Math.max(0, Number(tr.montant) || 0);
        if (entryPrice <= 0 || lev <= 1 || margin <= 0) continue;

        const baseSym = String(tr.paire || 'BTC/USDT').split('/')[0]?.toUpperCase().trim() || 'BTC';
        const livePrice = getSalomaPriceUsd(baseSym);
        if (livePrice <= 0) continue;

        const liqPrice =
          tr.type === 'achat' ? entryPrice * (1 - 1 / lev) : entryPrice * (1 + 1 / lev);
        const isLiquidated =
          tr.type === 'achat' ? livePrice <= liqPrice : livePrice >= liqPrice;

        if (isLiquidated) {
          liquidatedCount++;
          soldeBloque = Math.max(0, Number((soldeBloque - margin).toFixed(2)));
          await withAppwriteTableRetry('TRADES', tableId =>
            adminDb.updateRow({
              databaseId: APPWRITE_DATABASE_ID,
              tableId,
              rowId: String(tr.$id),
              data: {
                statut: 'termine',
                profit: -Math.round(margin),
                close_price: livePrice,
                date_cloture: new Date().toISOString()
              }
            })
          );
          await createNotification(
            userId,
            'Position liquidée (Marge Isolée)',
            `Position ${tr.paire} (x${lev}) liquidée individuellement via Marché à $${livePrice}`,
            'warning'
          );
        }
      }

      if (liquidatedCount > 0) {
        const nextTotal = Number((soldeDisp + compteTrade + soldeBloque).toFixed(2));
        await withAppwriteTableRetry('WALLETS', tableId =>
          adminDb.updateRow({
            databaseId: APPWRITE_DATABASE_ID,
            tableId,
            rowId: wallet.$id,
            data: {
              solde_bloque: soldeBloque,
              solde_total: nextTotal,
              date_maj: new Date().toISOString(),
              coins_json: encodeCoinsWithTradeAr(coins, compteTrade)
            }
          })
        );
      }
    } catch {
      // ignore transient liquidation sync error
    }
  }

  app.get('/api/me/session', requireAuth, async (req: AuthedRequest, res: Response) => {
    try {
      await ensureCoreAppwriteTables(false).catch(() => {});
      const userId = req.authUser!.$id;
      const repairedUser =
        req.userRow ||
        ((await getUserRowByUserIdOrEmail(userId, req.authUser?.email).catch(() => null)) as
          | (Record<string, unknown> & { $id: string })
          | null);
      const wallet = await getOrCreateWalletRow(userId);
      res.json({
        userId,
        requiresEmailVerification: false,
        user: repairedUser
          ? sanitizeUserRow({ ...repairedUser, email_verifie: true })
          : { user_id: userId, email: req.authUser!.email, nom: req.authUser!.name, email_verifie: true },
        wallet: serializeWallet(wallet as unknown as Record<string, unknown>)
      });
    } catch (err) {
      res.status(503).json({
        error: formatAppwriteErrorFr(err, APPWRITE_CONNECTION_FAILED_MSG),
        appwriteError: true
      });
    }
  });

  app.get('/api/me/dashboard', requireAuth, requireVerified, async (req: AuthedRequest, res: Response) => {
    try {
      await ensureCoreAppwriteTables(false).catch(() => {});
      const userId = req.authUser!.$id;
      await settleLiquidatedTradesForUser(userId);

      let userRow =
        req.userRow ||
        ((await getUserRowByUserIdOrEmail(userId, req.authUser?.email).catch(() => null)) as
          | (Record<string, unknown> & { $id: string })
          | null);

      const [wallet, tradesRes, echangesRes, depotsRes, earnRes, notifRes] = await Promise.all([
        getOrCreateWalletRow(userId),
        safeUserTableListRows('TRADES', [
          Query.equal('user_id', userId),
          Query.orderDesc('$createdAt'),
          Query.limit(100)
        ]),
        safeUserTableListRows('ECHANGES', [
          Query.equal('user_id', userId),
          Query.orderDesc('$createdAt'),
          Query.limit(100)
        ]),
        safeUserTableListRows('DEPOTS_RETRAITS', [
          Query.equal('user_id', userId),
          Query.orderDesc('$createdAt'),
          Query.limit(100)
        ]),
        safeUserTableListRows('EARN', [
          Query.equal('user_id', userId),
          Query.orderDesc('$createdAt'),
          Query.limit(100)
        ]),
        safeUserTableListRows('NOTIFICATIONS', [
          Query.equal('user_id', userId),
          Query.orderDesc('$createdAt'),
          Query.limit(100)
        ])
      ]);

      res.json({
        user: userRow
          ? sanitizeUserRow({ ...userRow, email_verifie: true })
          : { user_id: userId, email: req.authUser!.email, nom: req.authUser!.name, email_verifie: true },
        wallet: serializeWallet(wallet as unknown as Record<string, unknown>),
        walletAddresses: getUserWalletAddresses(userId),
        trades: tradesRes.rows,
        echanges: echangesRes.rows,
        depotsRetraits: depotsRes.rows,
        earn: earnRes.rows,
        notifications: notifRes.rows,
        priceAlerts: listUserPriceAlerts(userId)
      });
    } catch (err) {
      res.status(400).json({ error: formatAppwriteErrorFr(err, 'Erreur lors du chargement des données.') });
    }
  });

  app.post('/api/me/kyc', requireAuth, requireVerified, async (req: AuthedRequest, res: Response) => {
    try {
      if (!req.userRow) {
        res.status(404).json({ error: 'Profil utilisateur introuvable.' });
        return;
      }
      const cin = String(req.body?.cin || '').trim();
      const adresse = String(req.body?.adresse || '').trim();
      const code_postal = String(req.body?.code_postal || '').trim();

      if (!cin || cin.length < 4) {
        res.status(400).json({ error: 'Veuillez saisir un numéro CIN valide (min 4 caractères).' });
        return;
      }
      if (!adresse || adresse.length < 4) {
        res.status(400).json({ error: 'Veuillez saisir votre adresse complète.' });
        return;
      }
      if (!code_postal || code_postal.length < 2) {
        res.status(400).json({ error: 'Veuillez saisir votre code postal.' });
        return;
      }

      const updated = await adminDb.updateRow({
        databaseId: APPWRITE_DATABASE_ID,
        tableId: TABLES.USERS,
        rowId: req.userRow.$id,
        data: {
          kyc_cin: cin,
          kyc_adresse: adresse,
          kyc_code_postal: code_postal,
          kyc_statut: 'en_attente',
          kyc_level: 1
        }
      });

      const notif = await createNotification(
        req.authUser!.$id,
        'KYC envoyé',
        'Vos documents KYC (CIN, Adresse, Code Postal) sont en attente de validation Admin.',
        'info'
      );

      res.json({
        user: sanitizeUserRow(updated as unknown as Record<string, unknown>),
        notification: notif
      });
    } catch (err) {
      res.status(400).json({ error: formatAppwriteErrorFr(err) });
    }
  });

  // ========================================================
  // 2B. PRIX SALOMA TEMPS RÉEL (1:1 BYBIT / OKX / BINANCE VIA WEBSOCKET)
  // ========================================================

  app.get('/api/market/prices', async (_req: Request, res: Response) => {
    if (!isAnyExchangeWsOnline() || marketCache.updatedAt === 0) {
      await refreshMarketPrices();
    }
    const snap = buildSnapshotPayload();
    res.json({
      coins: snap.coins,
      activeExchange: snap.activeExchange,
      wsOnline: snap.wsOnline,
      salomaFees: snap.salomaFees,
      updatedAt: snap.updatedAt
    });
  });

  app.get('/api/fees', (_req: Request, res: Response) => {
    res.json({ salomaFees: getPublicSalomaFees() });
  });

  // ========================================================
  // 3. DÉPÔTS & RETRAITS CRYPTO UNIQUEMENT (50 COINS + CHAÎNE & RÉSEAU)
  // ========================================================

  app.get('/api/wallet/addresses', requireAuth, (req: AuthedRequest, res: Response) => {
    try {
      const userId = req.authUser!.$id;
      const coinParam = String(req.query?.coin || '').toUpperCase().trim();
      const chainParam = String(req.query?.chain || '').trim();
      const walletAddresses = getUserWalletAddresses(userId);
      const payload: {
        walletAddresses: Record<string, string>;
        address?: string;
        coin?: string;
        chain?: string;
        generatedAt: number;
      } = {
        walletAddresses,
        generatedAt: Date.now()
      };
      if (coinParam || chainParam) {
        const resolvedChain =
          chainParam || findCoinNetwork(coinParam || 'USDT')?.chain || 'TRC20';
        payload.coin = coinParam || undefined;
        payload.chain = resolvedChain;
        payload.address = getUserAddressForChain(userId, resolvedChain, coinParam || undefined);
      }
      res.json(payload);
    } catch (err) {
      res.status(400).json({ error: formatAppwriteErrorFr(err, 'Erreur génération adresses wallet.') });
    }
  });

  app.post('/api/wallet/deposit', requireAuth, requireVerified, async (req: AuthedRequest, res: Response) => {
    try {
      try {
        await refreshMarketPrices();
      } catch {
        // use cached price when upstream refresh lags
      }
      const userId = req.authUser!.$id;
      const montant = Number(req.body?.montant);
      const methode = String(req.body?.methode || 'Crypto').trim();
      const txHash = String(req.body?.numero_compte || req.body?.txHash || '').trim();
      const devise = String(req.body?.devise || 'USDT').toUpperCase().trim();
      const chainLabel = String(req.body?.chain || '').trim();
      const networkName = String(req.body?.networkLabel || req.body?.networkCode || '').trim();
      const preuve = String(req.body?.preuve || '').trim();

      if (methode !== 'Crypto') {
        res.status(400).json({ error: 'Seuls les dépôts Crypto sont acceptés.' });
        return;
      }
      const livePriceUsd =
        devise === 'USDT' ? 1 : getSalomaPriceUsd(devise) || Number(req.body?.priceUsd || 0);
      const coinNet = findCoinNetwork(
        devise,
        req.body?.networkCode || networkName || chainLabel,
        livePriceUsd
      );
      const fallbackCfg = CRYPTO_NETWORK_FEES[devise];
      if (!coinNet && !fallbackCfg) {
        res.status(400).json({ error: `Crypto non supportée (${devise}). Veuillez choisir parmi les 50 coins SALOMA.` });
        return;
      }
      const minDeposit =
        livePriceUsd > 0
          ? computeMinCoinForUsd(livePriceUsd, devise, MIN_DEPOSIT_USD)
          : coinNet
          ? coinNet.minDeposit
          : fallbackCfg.minDeposit;
      const minDepositAccepted = Number((minDeposit * 0.98).toFixed(8));
      const resolvedChain = chainLabel || coinNet?.chain || fallbackCfg?.chain || devise;

      if (Number.isNaN(montant) || montant < minDepositAccepted) {
        res.status(400).json({
          error: `Min Dépôt : 1$ équivalent (${formatMinCoinQty(minDeposit)} ${devise}).`
        });
        return;
      }
      if (!txHash || txHash.length < 6) {
        res.status(400).json({ error: 'Veuillez entrer un TX Hash de transaction valide (min. 6 caractères).' });
        return;
      }

      const displayNetwork = networkName ? `${resolvedChain} • ${networkName}` : resolvedChain;
      const userDepositAddress = getUserAddressForChain(userId, resolvedChain, devise);

      const txRow = await adminDb.createRow({
        databaseId: APPWRITE_DATABASE_ID,
        tableId: TABLES.DEPOTS_RETRAITS,
        rowId: ID.unique(),
        data: {
          user_id: userId,
          type: 'depot',
          montant,
          methode: 'Crypto',
          numero_compte: txHash,
          statut: 'en_attente',
          preuve:
            preuve ||
            `Crypto ${devise} (${displayNetwork}) • Wallet: ${userDepositAddress} • TX: ${txHash}`,
          date: new Date().toISOString(),
          devise,
          frais: 0
        }
      });

      const notif = await createNotification(
        userId,
        'Dépôt reçu',
        'Dépôt reçu - en attente de validation',
        'wallet'
      );

      res.status(201).json({ transaction: txRow, depositAddress: userDepositAddress, notification: notif });
    } catch (err) {
      res.status(400).json({ error: formatAppwriteErrorFr(err, 'Erreur lors du dépôt.') });
    }
  });

  app.post('/api/wallet/withdraw', requireAuth, requireVerified, async (req: AuthedRequest, res: Response) => {
    try {
      const turnstileValid = await validateTurnstileSubmission(req);
      if (!turnstileValid) {
        res.status(400).json({
          success: false,
          turnstileRetry: true,
          error: 'Vérification de sécurité en cours, veuillez réessayer.'
        });
        return;
      }

      await refreshMarketPrices();
      const userId = req.authUser!.$id;
      const montant = Number(req.body?.montant);
      const methode = String(req.body?.methode || 'Crypto').trim();
      const numero_compte = String(req.body?.numero_compte || '').trim();
      const devise = String(req.body?.devise || 'USDT').toUpperCase().trim();
      const chainLabel = String(req.body?.chain || '').trim();
      const networkName = String(req.body?.networkLabel || req.body?.networkCode || '').trim();

      if (methode !== 'Crypto') {
        res.status(400).json({ error: 'Seuls les retraits Crypto sont autorisés.' });
        return;
      }
      const coinNet = findCoinNetwork(devise, req.body?.networkCode || networkName || chainLabel);
      const fallbackCfg = CRYPTO_NETWORK_FEES[devise];
      if (!coinNet && !fallbackCfg) {
        res.status(400).json({ error: `Crypto non supportée (${devise}). Veuillez choisir parmi les 50 coins SALOMA.` });
        return;
      }

      const publicFees = getPublicSalomaFees();
      const withdrawFeeRate = getSalomaWithdrawFeeRate();
      const salomaWithdrawFee = Number((montant * withdrawFeeRate).toFixed(8));
      const effectivePriceUsd = devise === 'USDT' ? 1 : (getSalomaPriceUsd(devise) || Number(req.body?.priceUsd || 0));
      const configuredNetFeeUsdt = publicFees.networkFeeUsdt;
      const fallbackCoinNetFee = coinNet ? coinNet.withdrawFee : fallbackCfg.fee;
      const networkFee =
        devise === 'USDT'
          ? Number(configuredNetFeeUsdt.toFixed(6))
          : effectivePriceUsd > 0
          ? Number((configuredNetFeeUsdt / effectivePriceUsd).toFixed(8))
          : fallbackCoinNetFee;
      const minWithdraw =
        effectivePriceUsd > 0
          ? computeMinCoinForUsd(effectivePriceUsd, devise, MIN_WITHDRAW_USD)
          : coinNet
          ? coinNet.minWithdraw
          : fallbackCfg.minWithdraw;
      const minWithdrawAccepted = Number((minWithdraw * 0.98).toFixed(8));
      const resolvedChain = chainLabel || coinNet?.chain || fallbackCfg?.chain || devise;
      const totalFrais = Number((salomaWithdrawFee + networkFee).toFixed(8));

      const effectiveKycLevel = getEffectiveKycLevel(req.userRow, req.authUser);
      if (effectiveKycLevel < 1) {
        res.status(403).json({
          error: 'Veuillez compléter la vérification email (KYC Niveau 1) avant de retirer.'
        });
        return;
      }

      if (Number.isNaN(montant) || montant <= totalFrais) {
        res.status(400).json({
          error: `Le montant doit dépasser les frais (Frais SALOMA ${publicFees.withdrawFeePct}% + Frais Réseau ${networkFee} ${devise}).`
        });
        return;
      }
      if (montant < minWithdrawAccepted) {
        res.status(400).json({
          error: `Min Retrait : 1$ équivalent (${formatMinCoinQty(minWithdraw)} ${devise}).`
        });
        return;
      }

      const withdrawUsdValue =
        devise === 'USDT'
          ? montant
          : effectivePriceUsd > 0
          ? Number((montant * effectivePriceUsd).toFixed(4))
          : 0;
      if (withdrawUsdValue > KYC_LEVEL2_WITHDRAW_THRESHOLD_USD && effectiveKycLevel < 2) {
        res.status(403).json({
          requiresKycLevel2: true,
          error: 'Retrait supérieur à 1 000$ : vérification KYC Niveau 2 requise.'
        });
        return;
      }

      const addrCheck = validateWalletAddressForChain(numero_compte, resolvedChain);
      if (!addrCheck.valid) {
        res.status(400).json({
          error:
            addrCheck.error ||
            `Veuillez entrer une adresse de réception ${devise} (${resolvedChain}) valide.`
        });
        return;
      }
      const cleanRecipientAddress = addrCheck.normalized || numero_compte;

      const wallet = await getOrCreateWalletRow(userId);
      const soldeDisp = Number(wallet.solde_disponible) || 0;
      const soldeBloque = Number(wallet.solde_bloque) || 0;
      const compteTrade = getCompteTradeArFromWallet(wallet as unknown as Record<string, unknown>);
      const coins = parseCoinsJson(wallet.coins_json);

      let deductAr = 0;
      if ((coins[devise] || 0) >= montant) {
        coins[devise] = Number(((coins[devise] || 0) - montant).toFixed(8));
        deductAr = 0;
      } else {
        if (effectivePriceUsd <= 0) {
          res.status(400).json({ error: `Solde ${devise} insuffisant dans votre WALLET.` });
          return;
        }
        deductAr = Math.round(montant * effectivePriceUsd * USD_TO_MGA);
      }

      if (deductAr > soldeDisp) {
        res.status(400).json({
          error: `Solde WALLET insuffisant (${Math.round(soldeDisp).toLocaleString('fr-FR')} Ar). Si vos fonds sont sur le Compte Trade, convertissez-les vers Wallet d'abord.`
        });
        return;
      }

      const nextDisp = Number((soldeDisp - deductAr).toFixed(2));
      const nextBloque = Number((soldeBloque + deductAr).toFixed(2));
      const nextTotal = Number((nextDisp + compteTrade + nextBloque).toFixed(2));

      const updatedWallet = await adminDb.updateRow({
        databaseId: APPWRITE_DATABASE_ID,
        tableId: TABLES.WALLETS,
        rowId: wallet.$id,
        data: {
          solde_disponible: nextDisp,
          solde_bloque: nextBloque,
          solde_total: nextTotal,
          date_maj: new Date().toISOString(),
          coins_json: encodeCoinsWithTradeAr(coins, compteTrade)
        }
      });

      await syncUserSolde(userId, nextDisp);

      const netReceived = Number((montant - totalFrais).toFixed(8));
      const displayNetwork = networkName ? `${resolvedChain} • ${networkName}` : resolvedChain;
      const txRow = await adminDb.createRow({
        databaseId: APPWRITE_DATABASE_ID,
        tableId: TABLES.DEPOTS_RETRAITS,
        rowId: ID.unique(),
        data: {
          user_id: userId,
          type: 'retrait',
          montant,
          methode: 'Crypto',
          numero_compte: cleanRecipientAddress,
          statut: 'en_attente',
          preuve: `Crypto (${displayNetwork}) → ${cleanRecipientAddress} • Frais SALOMA ${publicFees.withdrawFeePct}%: ${salomaWithdrawFee} ${devise} + Frais Réseau: ${networkFee} ${devise} • Net: ${netReceived} ${devise} ${deductAr > 0 ? '[AR]' : '[COIN]'}`,
          date: new Date().toISOString(),
          devise,
          frais: totalFrais
        }
      });

      const notif = await createNotification(
        userId,
        'Retrait en cours',
        `Retrait : Frais SALOMA ${publicFees.withdrawFeePct}% (${salomaWithdrawFee} ${devise}) + Frais Réseau ${networkFee} ${devise}`,
        'wallet'
      );

      res.status(201).json({
        transaction: txRow,
        salomaWithdrawFee,
        withdrawFeePct: publicFees.withdrawFeePct,
        networkFee,
        totalFrais,
        netReceived,
        wallet: serializeWallet(updatedWallet as unknown as Record<string, unknown>),
        notification: notif
      });
    } catch (err) {
      res.status(400).json({ error: formatAppwriteErrorFr(err, 'Erreur lors du retrait.') });
    }
  });

  app.delete('/api/wallet/history', requireAuth, requireVerified, async (req: AuthedRequest, res: Response) => {
    try {
      const userId = req.authUser!.$id;
      let deletedCount = 0;
      let skippedPendingCount = 0;
      let cursor: string | null = null;

      while (true) {
        const queries = [Query.equal('user_id', userId), Query.limit(100)];
        if (cursor) queries.push(Query.cursorAfter(cursor));
        const batch = await adminDb.listRows({
          databaseId: APPWRITE_DATABASE_ID,
          tableId: TABLES.DEPOTS_RETRAITS,
          queries
        });
        if (batch.rows.length === 0) break;

        const deletable = batch.rows.filter(r => String(r.statut || '') !== 'en_attente');
        skippedPendingCount += batch.rows.length - deletable.length;

        if (deletable.length > 0) {
          await Promise.all(
            deletable.map(r =>
              adminDb.deleteRow({
                databaseId: APPWRITE_DATABASE_ID,
                tableId: TABLES.DEPOTS_RETRAITS,
                rowId: r.$id
              })
            )
          );
          deletedCount += deletable.length;
        }

        if (batch.rows.length < 100) break;
        cursor = batch.rows[batch.rows.length - 1].$id;
      }

      res.json({ ok: true, deletedCount, skippedPendingCount });
    } catch (err) {
      res.status(400).json({ error: formatAppwriteErrorFr(err, 'Erreur lors de la suppression de l’historique Portefeuille.') });
    }
  });

  // ========================================================
  // 3B. CONVERSION INTERNE: WALLET ⇄ COMPTE TRADE (0% FRAIS)
  // ========================================================

  app.post('/api/wallet/convert', requireAuth, requireVerified, async (req: AuthedRequest, res: Response) => {
    try {
      const userId = req.authUser!.$id;
      const direction = String(req.body?.direction || '').toUpperCase().trim();
      const amount = Math.round(Number(req.body?.amount));

      if (direction !== 'WALLET_TO_TRADE' && direction !== 'TRADE_TO_WALLET') {
        res.status(400).json({ error: 'Direction de transfert invalide.' });
        return;
      }
      if (Number.isNaN(amount) || amount < 100) {
        res.status(400).json({ error: 'Montant minimum de transfert : 100 Ar.' });
        return;
      }

      const wallet = await getOrCreateWalletRow(userId);
      let soldeDisp = Number(wallet.solde_disponible) || 0; // WALLET
      const soldeBloque = Number(wallet.solde_bloque) || 0;
      let compteTrade = getCompteTradeArFromWallet(wallet as unknown as Record<string, unknown>);
      const coins = parseCoinsJson(wallet.coins_json);

      if (direction === 'WALLET_TO_TRADE') {
        if (amount > soldeDisp) {
          res.status(400).json({
            error: `Solde WALLET insuffisant (${Math.round(soldeDisp).toLocaleString('fr-FR')} Ar).`
          });
          return;
        }
        soldeDisp = Number((soldeDisp - amount).toFixed(2));
        compteTrade = Number((compteTrade + amount).toFixed(2));
      } else {
        if (amount > compteTrade) {
          res.status(400).json({
            error: `Solde Compte Trade disponible insuffisant (${Math.round(compteTrade).toLocaleString('fr-FR')} Ar).`
          });
          return;
        }
        compteTrade = Number((compteTrade - amount).toFixed(2));
        soldeDisp = Number((soldeDisp + amount).toFixed(2));
      }

      const nextTotal = Number((soldeDisp + compteTrade + soldeBloque).toFixed(2));

      const updatedWallet = await adminDb.updateRow({
        databaseId: APPWRITE_DATABASE_ID,
        tableId: TABLES.WALLETS,
        rowId: wallet.$id,
        data: {
          solde_disponible: soldeDisp,
          solde_total: nextTotal,
          date_maj: new Date().toISOString(),
          coins_json: encodeCoinsWithTradeAr(coins, compteTrade)
        }
      });

      await syncUserSolde(userId, soldeDisp);

      const notif = await createNotification(
        userId,
        'Transfert Portefeuille',
        direction === 'WALLET_TO_TRADE'
          ? `${amount.toLocaleString('fr-FR')} Ar transféré : Wallet → Compte Trade`
          : `${amount.toLocaleString('fr-FR')} Ar transféré : Compte Trade → Wallet`,
        'wallet'
      );

      res.json({
        wallet: serializeWallet(updatedWallet as unknown as Record<string, unknown>),
        notification: notif
      });
    } catch (err) {
      res.status(400).json({ error: formatAppwriteErrorFr(err, 'Erreur lors de la conversion Wallet ⇄ Compte Trade.') });
    }
  });

  // ========================================================
  // 4. MODÈLE CUSTODIAL SPOT SALOMA (UN SEUL WALLET CLIENT + ORDRE GROUPÉ SPONSOR)
  //    + TRADES LEVIER/BOT (COMPTE TRADE + MARGE ISOLÉE)
  // ========================================================

  app.post('/api/spot/order', requireAuth, requireVerified, async (req: AuthedRequest, res: Response) => {
    try {
      try {
        await refreshMarketPrices();
      } catch {
        // use latest cached SALOMA price if upstream refresh lags transiently
      }

      const userId = req.authUser?.$id;
      if (!userId) {
        res.status(401).json({ error: 'Session expirée ou manquante. Veuillez vous connecter.' });
        return;
      }

      const sideRaw = String(req.body?.side || 'BUY').toUpperCase().trim();
      const side: 'BUY' | 'SELL' = sideRaw === 'SELL' ? 'SELL' : 'BUY';
      const baseSym = String(req.body?.symbol || '')
        .toUpperCase()
        .replace(/\/USDT$/i, '')
        .trim();
      const rawAmount = Number(req.body?.amount);
      const rawUnit = String(req.body?.unit || (side === 'BUY' ? 'USDT' : baseSym))
        .toUpperCase()
        .trim();

      if (!baseSym || baseSym === 'USDT' || baseSym === 'AR') {
        res.status(400).json({ error: 'Veuillez sélectionner une cryptomonnaie valide (hors USDT).' });
        return;
      }
      if (!Number.isFinite(rawAmount) || rawAmount <= 0) {
        res.status(400).json({ error: 'Veuillez saisir un montant valide.' });
        return;
      }

      let clientPrice = getSalomaPriceUsd(baseSym);
      if (!Number.isFinite(clientPrice) || clientPrice <= 0) {
        await fetchAllBybitSpotPairsForExchange().catch(() => null);
        clientPrice = getSalomaPriceUsd(baseSym);
      }
      if (!Number.isFinite(clientPrice) || clientPrice <= 0) {
        res.status(503).json({
          liquidityUnavailable: true,
          error: 'Marché momentanément indisponible'
        });
        return;
      }

      const spotRule = await fetchBybitSpotInstrumentRule(baseSym, clientPrice).catch(() => null);
      if (spotRule?.tickSize) {
        const roundedPrice = roundPriceToBybitTickServer(clientPrice, spotRule.tickSize);
        if (roundedPrice > 0) clientPrice = roundedPrice;
      }

      let usdtAmount = 0;
      let cryptoQty = 0;
      const isCryptoUnit = rawUnit !== 'USDT' && rawUnit !== 'USD';
      if (!isCryptoUnit) {
        usdtAmount = Number(rawAmount.toFixed(4));
        const rawQty = usdtAmount / clientPrice;
        cryptoQty = spotRule?.qtyStep
          ? Number(floorToBybitStepServer(rawQty, spotRule.qtyStep, 8))
          : Number(rawQty.toFixed(8));
      } else {
        cryptoQty = spotRule?.qtyStep
          ? Number(floorToBybitStepServer(rawAmount, spotRule.qtyStep, 8))
          : Number(rawAmount.toFixed(8));
        usdtAmount = Number((cryptoQty * clientPrice).toFixed(4));
      }

      const effectiveMinUsdt =
        spotRule && spotRule.minInvestUsdt > 0 ? spotRule.minInvestUsdt : MIN_SPOT_USD;
      if (usdtAmount < effectiveMinUsdt || cryptoQty <= 0) {
        res.status(400).json({
          error: `Montant trop petit. Min pour ${baseSym}/USDT = ${effectiveMinUsdt.toFixed(2)} USDT. Augmente ton %.`
        });
        return;
      }
      if (spotRule?.minQty && cryptoQty < spotRule.minQty) {
        res.status(400).json({
          error: `Quantité trop petite (${cryptoQty} < minQty ${spotRule.minQty} ${baseSym}).`
        });
        return;
      }
      if (spotRule?.maxQty && spotRule.maxQty > 0 && cryptoQty > spotRule.maxQty) {
        res.status(400).json({
          error: `Quantité supérieure au maximum Bybit (${spotRule.maxQty} ${baseSym}).`
        });
        return;
      }

      const publicFees = getPublicSalomaFees();
      const tradeFeePct = publicFees.tradeFeePct;
      const tradeFeeRate = tradeFeePct / 100;
      const salomaFeeUsdt = Number((usdtAmount * tradeFeeRate).toFixed(6));
      const totalDebitUsdt = Number((usdtAmount + salomaFeeUsdt).toFixed(6));
      const netCreditUsdt = Number(Math.max(0, usdtAmount - salomaFeeUsdt).toFixed(6));

      const wallet = await getOrCreateWalletRow(userId);
      const soldeDisp = Number(wallet.solde_disponible) || 0;
      const soldeBloque = Number(wallet.solde_bloque) || 0;
      const compteTrade = getCompteTradeArFromWallet(wallet as unknown as Record<string, unknown>);
      const coins = parseCoinsJson(wallet.coins_json);

      // a) Vérifier d'abord le solde interne SALOMA du client (Trade + Frais SALOMA transparents)
      if (side === 'BUY') {
        const clientUsdt = Number(coins.USDT || 0);
        if (totalDebitUsdt > clientUsdt + 1e-8) {
          res.status(400).json({
            error: `Solde USDT SALOMA insuffisant (Requis : ${totalDebitUsdt.toFixed(4)} USDT dont Frais SALOMA ${tradeFeePct}% = ${salomaFeeUsdt.toFixed(4)} USDT).`
          });
          return;
        }
      } else {
        const clientCrypto = Number(coins[baseSym] || 0);
        if (cryptoQty > clientCrypto + 1e-10) {
          res.status(400).json({
            error: `Solde ${baseSym} SALOMA insuffisant (Disponible : ${clientCrypto.toFixed(6)} ${baseSym}).`
          });
          return;
        }
      }

      // b) Exécuter UN SEUL ordre groupé chez le sponsor principal (avant tout débit/crédit client)
      const sponsorResult = await executeGroupedSponsorSpotOrder(
        brokerApisStore.primaryApi,
        side,
        baseSym,
        side === 'BUY' ? usdtAmount : cryptoQty
      );

      if (!sponsorResult.ok) {
        res.status(503).json({
          liquidityUnavailable: true,
          error: 'Marché momentanément indisponible'
        });
        return;
      }

      // c) Mettre à jour le wallet interne SALOMA du client avec déduction transparente des frais SALOMA
      if (side === 'BUY') {
        coins.USDT = Math.max(0, Number(((coins.USDT || 0) - totalDebitUsdt).toFixed(6)));
        coins[baseSym] = Number(((coins[baseSym] || 0) + cryptoQty).toFixed(8));
      } else {
        coins[baseSym] = Math.max(0, Number(((coins[baseSym] || 0) - cryptoQty).toFixed(8)));
        coins.USDT = Number(((coins.USDT || 0) + netCreditUsdt).toFixed(6));
      }

      const nextTotal = Number((soldeDisp + compteTrade + soldeBloque).toFixed(2));
      const updatedWallet = await adminDb.updateRow({
        databaseId: APPWRITE_DATABASE_ID,
        tableId: TABLES.WALLETS,
        rowId: wallet.$id,
        data: {
          solde_total: nextTotal,
          date_maj: new Date().toISOString(),
          coins_json: encodeCoinsWithTradeAr(coins, compteTrade)
        }
      });

      const nowIso = new Date().toISOString();
      const amountArEquiv = Math.max(1, Math.round(usdtAmount * USD_TO_MGA));
      const modeLabel =
        side === 'BUY'
          ? `Spot +${cryptoQty.toFixed(6)} ${baseSym} (Frais ${tradeFeePct}%)`
          : `Spot +${netCreditUsdt.toFixed(4)} USDT (Frais ${tradeFeePct}%)`;

      let trade: Record<string, unknown> | null = null;
      try {
        trade = (await adminDb.createRow({
          databaseId: APPWRITE_DATABASE_ID,
          tableId: TABLES.TRADES,
          rowId: ID.unique(),
          data: {
            user_id: userId,
            paire: `${baseSym}/USDT`,
            type: side === 'BUY' ? 'achat' : 'vente',
            montant: amountArEquiv,
            prix: clientPrice,
            profit: 0,
            statut: 'termine',
            date_creation: nowIso,
            date_cloture: nowIso,
            leverage: 1,
            close_price: clientPrice,
            mode: modeLabel.slice(0, 48)
          }
        })) as unknown as Record<string, unknown>;
      } catch {
        trade = {
          $id: `spot-${Date.now()}`,
          user_id: userId,
          paire: `${baseSym}/USDT`,
          type: side === 'BUY' ? 'achat' : 'vente',
          montant: amountArEquiv,
          prix: clientPrice,
          profit: 0,
          statut: 'termine',
          date_creation: nowIso,
          date_cloture: nowIso,
          leverage: 1,
          close_price: clientPrice,
          mode: modeLabel
        };
      }

      // Enregistrer la séparation ClientTrade + HedgeTrade dans le registre interne
      recordInstantSpotExchangePair({
        clientTradeId: String(trade.$id || `spot-${Date.now()}`),
        clientId: userId,
        pair: `${baseSym}/USDT`,
        baseSymbol: baseSym,
        side,
        amountUsdt: usdtAmount,
        cryptoQty,
        clientPrice,
        bybitPrice: marketCache.coins[baseSym]?.bybitPrice || clientPrice,
        salomaFeePct: tradeFeePct,
        salomaFeeUsdt,
        bybitOrderId: sponsorResult.orderId
      });

      const notif = await createNotification(
        userId,
        side === 'BUY' ? `Achat ${baseSym} réussi` : `Vente ${baseSym} réussie`,
        side === 'BUY'
          ? `Trade : ${usdtAmount.toFixed(2)} USDT • Frais SALOMA ${tradeFeePct}% = ${salomaFeeUsdt.toFixed(4)} USDT • Total : ${totalDebitUsdt.toFixed(4)} USDT (+${cryptoQty.toFixed(6)} ${baseSym})`
          : `Vente : ${cryptoQty.toFixed(6)} ${baseSym} • Frais SALOMA ${tradeFeePct}% = ${salomaFeeUsdt.toFixed(4)} USDT • Net : ${netCreditUsdt.toFixed(4)} USDT`,
        'success'
      );

      res.status(201).json({
        ok: true,
        trade,
        wallet: serializeWallet(updatedWallet as unknown as Record<string, unknown>),
        notification: notif,
        execution: {
          side,
          symbol: baseSym,
          usdtAmount: side === 'BUY' ? usdtAmount : netCreditUsdt,
          grossUsdt: usdtAmount,
          feeUsdt: salomaFeeUsdt,
          totalUsdt: side === 'BUY' ? totalDebitUsdt : netCreditUsdt,
          tradeFeePct,
          cryptoQty,
          clientPrice
        }
      });
    } catch (err) {
      res.status(400).json({ error: formatAppwriteErrorFr(err, 'Erreur exécution ordre Spot.') });
    }
  });

  // ========================================================
  // 4B. EXCHANGE INTERNE SALOMA : executeBuy / executeSell (ClientTrade + HedgeTrade BYBIT)
  // ========================================================

  app.post('/api/exchange/buy', requireAuth, requireVerified, async (req: AuthedRequest, res: Response) => {
    try {
      try {
        await refreshMarketPrices();
      } catch {
        // keep latest cached prices
      }
      const clientId = req.authUser?.$id;
      if (!clientId) {
        res.status(401).json({ error: 'Session expirée ou manquante. Veuillez vous connecter.' });
        return;
      }

      const rawPair = String(req.body?.pair || req.body?.symbol || 'BTC/USDT').trim();
      const baseSym = rawPair.toUpperCase().replace(/\/USDT$/i, '').trim();
      const rawUnit = String(req.body?.unit || 'USDT').toUpperCase().trim();
      const rawAmt = Number(req.body?.amount ?? req.body?.amountUsdt);
      if (getSalomaPriceUsd(baseSym) <= 0) {
        await fetchAllBybitSpotPairsForExchange().catch(() => null);
      }
      const spotRule = await fetchBybitSpotInstrumentRule(
        baseSym,
        getSalomaPriceUsd(baseSym)
      ).catch(() => null);
      let amountUsdt = rawAmt;
      if (rawUnit && rawUnit !== 'USDT' && rawUnit !== 'USD') {
        const livePrice = getSalomaPriceUsd(baseSym);
        if (livePrice > 0 && Number.isFinite(rawAmt) && rawAmt > 0) {
          const roundedQty = spotRule?.qtyStep
            ? Number(floorToBybitStepServer(rawAmt, spotRule.qtyStep, 8))
            : rawAmt;
          amountUsdt = Number((roundedQty * livePrice).toFixed(4));
        }
      }

      const result = await executeBuy(
        salomaWalletAdapter,
        clientId,
        rawPair,
        amountUsdt,
        spotRule
          ? {
              minInvestUsdt: spotRule.minInvestUsdt,
              minQty: spotRule.minQty,
              maxQty: spotRule.maxQty,
              qtyStep: spotRule.qtyStep,
              tickSize: spotRule.tickSize,
              quotePrecision: spotRule.quotePrecision
            }
          : undefined
      );
      if (!result.ok) {
        res.status(result.liquidityUnavailable ? 503 : 400).json({
          ok: false,
          liquidityUnavailable: Boolean(result.liquidityUnavailable),
          refunded: Boolean(result.refunded),
          error: result.error
        });
        return;
      }

      // Ne jamais exposer HedgeTrade ni BYBIT côté client
      res.status(201).json({
        ok: true,
        clientTrade: result.clientTrade,
        wallet: result.wallet
      });
    } catch (err) {
      res.status(400).json({ error: formatAppwriteErrorFr(err, 'Erreur ouverture position BUY.') });
    }
  });

  app.post('/api/exchange/sell/:id', requireAuth, requireVerified, async (req: AuthedRequest, res: Response) => {
    try {
      try {
        await refreshMarketPrices();
      } catch {
        // keep latest cached prices
      }
      const clientId = req.authUser?.$id;
      if (!clientId) {
        res.status(401).json({ error: 'Session expirée ou manquante. Veuillez vous connecter.' });
        return;
      }

      const tradeId = String(req.params.id || '').trim();
      const result = await executeSell(salomaWalletAdapter, tradeId, clientId);
      if (!result.ok) {
        res.status(result.statusCode || 400).json({
          ok: false,
          error: result.error
        });
        return;
      }

      res.json({
        ok: true,
        clientTrade: result.clientTrade,
        pnlUsdt: result.pnlUsdt,
        creditUsdt: result.creditUsdt,
        wallet: result.wallet
      });
    } catch (err) {
      res.status(400).json({ error: formatAppwriteErrorFr(err, 'Erreur clôture SELL.') });
    }
  });

  app.post('/api/trades', requireAuth, requireVerified, async (req: AuthedRequest, res: Response) => {
    try {
      await refreshMarketPrices();
      const userId = req.authUser!.$id;
      const paire = String(req.body?.paire || 'BTC/USDT').trim();
      const baseSym = paire.split('/')[0]?.toUpperCase().trim() || 'BTC';
      const typeRaw = String(req.body?.type || 'achat').toLowerCase();
      const type = typeRaw === 'vente' || typeRaw === 'sell' ? 'vente' : 'achat';
      const montant = Number(req.body?.montant); // in Ar from Compte Trade
      const liveSalomaPrice = getSalomaPriceUsd(baseSym);
      const prix = liveSalomaPrice > 0 ? liveSalomaPrice : Number(req.body?.prix);
      const leverage = Math.min(100, Math.max(1, Math.round(Number(req.body?.leverage) || 5)));
      const baseMode = String(req.body?.mode || 'Manuel').replace(/\s*\[(BYBIT|OKX|BINANCE)\]/gi, '').trim();
      const mode = baseMode || 'Manuel';

      if (Number.isNaN(montant) || montant < MIN_TRADE_AR) {
        res.status(400).json({
          error: `Montant minimum de trading : ${MIN_TRADE_AR.toLocaleString('fr-FR')} Ar (Min : 5$).`
        });
        return;
      }
      if (Number.isNaN(prix) || prix <= 0) {
        res.status(400).json({ error: 'Prix du marché invalide.' });
        return;
      }

      const wallet = await getOrCreateWalletRow(userId);
      const soldeDisp = Number(wallet.solde_disponible) || 0;
      const soldeBloque = Number(wallet.solde_bloque) || 0;
      const compteTrade = getCompteTradeArFromWallet(wallet as unknown as Record<string, unknown>);
      const coins = parseCoinsJson(wallet.coins_json);

      const publicFees = getPublicSalomaFees();
      const tradeFeePct = publicFees.tradeFeePct;
      const tradeFeeAr = Math.round(montant * (tradeFeePct / 100));
      const totalRequiredAr = montant + tradeFeeAr;

      if (totalRequiredAr > compteTrade) {
        res.status(400).json({
          error: `Solde Compte Trade insuffisant (Requis : ${totalRequiredAr.toLocaleString('fr-FR')} Ar dont Frais SALOMA ${tradeFeePct}% = ${tradeFeeAr.toLocaleString('fr-FR')} Ar).`
        });
        return;
      }

      const effectiveMargin = Number(montant.toFixed(2));
      const nextCompteTrade = Number((compteTrade - totalRequiredAr).toFixed(2));
      const nextBloque = Number((soldeBloque + effectiveMargin).toFixed(2));
      const nextTotal = Number((soldeDisp + nextCompteTrade + nextBloque).toFixed(2));

      const updatedWallet = await adminDb.updateRow({
        databaseId: APPWRITE_DATABASE_ID,
        tableId: TABLES.WALLETS,
        rowId: wallet.$id,
        data: {
          solde_bloque: nextBloque,
          solde_total: nextTotal,
          date_maj: new Date().toISOString(),
          coins_json: encodeCoinsWithTradeAr(coins, nextCompteTrade)
        }
      });

      const trade = await adminDb.createRow({
        databaseId: APPWRITE_DATABASE_ID,
        tableId: TABLES.TRADES,
        rowId: ID.unique(),
        data: {
          user_id: userId,
          paire,
          type,
          montant: effectiveMargin,
          prix,
          profit: 0,
          statut: 'en_cours',
          date_creation: new Date().toISOString(),
          date_cloture: '',
          leverage,
          close_price: prix,
          mode
        }
      });

      res.status(201).json({
        trade,
        tradeFee: tradeFeeAr,
        tradeFeePct,
        totalDebited: totalRequiredAr,
        wallet: serializeWallet(updatedWallet as unknown as Record<string, unknown>)
      });
    } catch (err) {
      res.status(400).json({ error: formatAppwriteErrorFr(err, 'Erreur création trade.') });
    }
  });

  app.post('/api/trades/:id/close', requireAuth, requireVerified, async (req: AuthedRequest, res: Response) => {
    try {
      await refreshMarketPrices();
      const userId = req.authUser!.$id;
      const tradeId = String(req.params.id);
      const currentPrice = Number(req.body?.currentPrice);

      const trade = await adminDb.getRow({
        databaseId: APPWRITE_DATABASE_ID,
        tableId: TABLES.TRADES,
        rowId: tradeId
      });

      if (trade.user_id !== userId) {
        res.status(403).json({ error: 'Accès refusé à ce trade.' });
        return;
      }
      if (trade.statut !== 'en_cours') {
        res.status(400).json({ error: 'Ce trade est déjà clôturé.' });
        return;
      }

      // Si le trade est un ClientTrade hedgé sur BYBIT (Hedge Spot / executeBuy), déléguer à executeSell()
      if (isHedgeTradeRecorded(tradeId) || String(trade.mode || '').startsWith('Hedge')) {
        const sellResult = await executeSell(salomaWalletAdapter, tradeId, userId);
        if (!sellResult.ok) {
          res.status(sellResult.statusCode || 400).json({ error: sellResult.error });
          return;
        }
        const closedDbRow = (await salomaWalletAdapter.getInternalTradeRow(tradeId)) || trade;
        res.json({
          trade: closedDbRow,
          clientTrade: sellResult.clientTrade,
          wallet: sellResult.wallet,
          pnlUsdt: sellResult.pnlUsdt,
          creditUsdt: sellResult.creditUsdt
        });
        return;
      }

      const entryPrice = Number(trade.prix) || 1;
      const baseSym = String(trade.paire || 'BTC/USDT').split('/')[0]?.toUpperCase().trim() || 'BTC';
      const backendPrice = getSalomaPriceUsd(baseSym);
      const execClose = backendPrice > 0 ? backendPrice : !Number.isNaN(currentPrice) && currentPrice > 0 ? currentPrice : entryPrice;
      const lev = Number(trade.leverage) || 1;
      const montant = Number(trade.montant) || 0;

      const diff =
        trade.type === 'achat'
          ? (execClose - entryPrice) / entryPrice
          : (entryPrice - execClose) / entryPrice;
      // Marge Isolée stricte basée directement sur le Prix Client affiché
      const returned = Math.max(0, Math.round(montant + montant * diff * lev));
      const profit = Math.max(-Math.round(montant), returned - Math.round(montant));

      const updatedTrade = await adminDb.updateRow({
        databaseId: APPWRITE_DATABASE_ID,
        tableId: TABLES.TRADES,
        rowId: tradeId,
        data: {
          statut: 'termine',
          profit,
          close_price: execClose,
          date_cloture: new Date().toISOString()
        }
      });

      const wallet = await getOrCreateWalletRow(userId);
      const soldeDisp = Number(wallet.solde_disponible) || 0;
      const soldeBloque = Number(wallet.solde_bloque) || 0;
      const compteTrade = getCompteTradeArFromWallet(wallet as unknown as Record<string, unknown>);
      const coins = parseCoinsJson(wallet.coins_json);

      const nextBloque = Math.max(0, Number((soldeBloque - montant).toFixed(2)));
      const nextCompteTrade = Number((compteTrade + returned).toFixed(2));
      const nextTotal = Number((soldeDisp + nextCompteTrade + nextBloque).toFixed(2));

      const updatedWallet = await adminDb.updateRow({
        databaseId: APPWRITE_DATABASE_ID,
        tableId: TABLES.WALLETS,
        rowId: wallet.$id,
        data: {
          solde_bloque: nextBloque,
          solde_total: nextTotal,
          date_maj: new Date().toISOString(),
          coins_json: encodeCoinsWithTradeAr(coins, nextCompteTrade)
        }
      });

      const sign = profit >= 0 ? '+' : '';
      const notif = await createNotification(
        userId,
        'Trade clôturé',
        `Trade clôturé - Profit: ${sign}${profit.toLocaleString('fr-FR')} Ar`,
        profit >= 0 ? 'success' : 'warning'
      );

      res.json({
        trade: updatedTrade,
        wallet: serializeWallet(updatedWallet as unknown as Record<string, unknown>),
        notification: notif
      });
    } catch (err) {
      res.status(400).json({ error: formatAppwriteErrorFr(err, 'Erreur lors de la clôture du trade.') });
    }
  });

  app.delete('/api/trades/history', requireAuth, requireVerified, async (req: AuthedRequest, res: Response) => {
    try {
      const userId = req.authUser!.$id;
      let deletedCount = 0;
      let cursor: string | null = null;

      while (true) {
        const queries = [Query.equal('user_id', userId), Query.limit(100)];
        if (cursor) queries.push(Query.cursorAfter(cursor));
        const batch = await adminDb.listRows({
          databaseId: APPWRITE_DATABASE_ID,
          tableId: TABLES.TRADES,
          queries
        });
        if (batch.rows.length === 0) break;

        const deletable = batch.rows.filter(r => String(r.statut || '') !== 'en_cours');
        if (deletable.length > 0) {
          await Promise.all(
            deletable.map(r =>
              adminDb.deleteRow({
                databaseId: APPWRITE_DATABASE_ID,
                tableId: TABLES.TRADES,
                rowId: r.$id
              })
            )
          );
          deletedCount += deletable.length;
        }

        if (batch.rows.length < 100) break;
        cursor = batch.rows[batch.rows.length - 1].$id;
      }

      res.json({ ok: true, deletedCount });
    } catch (err) {
      res.status(400).json({ error: formatAppwriteErrorFr(err, 'Erreur lors de la suppression de l’historique Trade.') });
    }
  });

  // ========================================================
  // 4B. BOT 3 : CAPITAL BYBIT RÉEL + SCAN 500+ PAIRES BYBIT + MAX 3/COIN + FRAIS 0.1% ADMIN (OFF PAR DÉFAUT)
  // ========================================================

  const BOT3_MAX_TRADES_PER_COIN_DAY = 3;
  const BOT3_ADMIN_CONFIG_USER_ID = '__SALOMA_BOT3_ADMIN_CONFIG__';
  const BOT3_IGNORED_STABLE_BASES = new Set([
    'USDT',
    'USDC',
    'USDE',
    'FDUSD',
    'TUSD',
    'DAI',
    'BUSD',
    'USDD',
    'PYUSD',
    'EURC'
  ]);

  let bot3BybitBalanceCache: {
    ts: number;
    connected: boolean;
    usdtBalance: number;
    capitalAr: number;
    error?: string;
  } | null = null;

  let bot3BybitScanCache: {
    ts: number;
    totalPairsCount: number;
    signals: Array<{
      symbol: string;
      signalDir: 'up' | 'down' | 'none';
      signalStep: number | null;
      price: number;
    }>;
  } | null = null;

  function computeBot3SalomaFeeAr(netProfitAr: number, feeEnabled: boolean): number {
    if (!feeEnabled || !Number.isFinite(netProfitAr) || netProfitAr <= 0) return 0;
    const raw = netProfitAr * 0.001; // 0.1% du profit net par trade clôturé (ex: 10 000 Ar -> 10 Ar)
    return netProfitAr >= 500 ? Math.round(raw) : Number(raw.toFixed(2));
  }

  async function resolveBot3BybitCapital(): Promise<{
    connected: boolean;
    usdtBalance: number;
    capitalAr: number;
    error?: string;
  }> {
    const state = await verifyBybitSessionLive(false);
    const resolved = {
      connected: Boolean(state.connected),
      usdtBalance: Number((state.usdtBalance || 0).toFixed(4)),
      capitalAr: state.capitalAr || 0,
      error: state.connected ? undefined : state.error || 'Bybit non connecté'
    };
    bot3BybitBalanceCache = { ts: Date.now(), ...resolved };
    return resolved;
  }

  function evaluateBot3KlineStreak(klineList: unknown[]): {
    signalDir: 'up' | 'down' | 'none';
    signalStep: number | null;
    price: number;
  } {
    if (!Array.isArray(klineList) || klineList.length === 0) {
      return { signalDir: 'none', signalStep: null, price: 0 };
    }
    // Bybit /v5/market/kline returns newest first -> reverse to oldest..newest
    const ordered = [...klineList].reverse();
    let upStreak = 0;
    let downStreak = 0;
    let lastDir: 'up' | 'down' | 'none' = 'none';
    let lastStep: number | null = null;
    let lastPrice = 0;

    for (const row of ordered) {
      if (!Array.isArray(row) || row.length < 5) continue;
      const open = Number(row[1]);
      const close = Number(row[4]);
      if (!Number.isFinite(open) || !Number.isFinite(close) || close <= 0) continue;
      const isUp = close >= open;
      if (isUp) {
        upStreak = Math.min(9, upStreak + 1);
        downStreak = 0;
        lastDir = 'up';
        lastStep = upStreak;
      } else {
        downStreak = downStreak === 0 ? 9 : Math.max(5, downStreak - 1);
        upStreak = 0;
        lastDir = 'down';
        lastStep = downStreak;
      }
      lastPrice = close;
    }

    return {
      signalDir: lastDir,
      signalStep: lastStep,
      price: lastPrice
    };
  }

  async function scanAllBybitSpotUsdtForBot3(
    countsByCoin: Record<string, number>
  ): Promise<{
    totalPairsCount: number;
    signals: Array<{
      symbol: string;
      signalDir: 'up' | 'down' | 'none';
      signalStep: number | null;
      price: number;
    }>;
  }> {
    const now = Date.now();
    if (bot3BybitScanCache && now - bot3BybitScanCache.ts < 20000) {
      return {
        totalPairsCount: bot3BybitScanCache.totalPairsCount,
        signals: bot3BybitScanCache.signals
      };
    }

    const domains = ['https://api.bybit.com', 'https://api.bytick.com'];
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 7500);

    try {
      let tickerRows: Array<{
        symbol?: string;
        lastPrice?: string;
        price24hPcnt?: string;
        turnover24h?: string;
      }> = [];
      let activeDomain = domains[0];

      for (const baseUrl of domains) {
        try {
          const r = await fetch(`${baseUrl}/v5/market/tickers?category=spot`, {
            headers: { Accept: 'application/json', 'User-Agent': 'SalomaTradingPlatform/1.0' },
            signal: controller.signal
          });
          if (!r.ok) continue;
          const j = (await r.json()) as {
            retCode?: number;
            result?: { list?: typeof tickerRows };
          };
          if (j?.retCode === 0 && Array.isArray(j?.result?.list) && j.result.list.length > 0) {
            tickerRows = j.result.list;
            activeDomain = baseUrl;
            break;
          }
        } catch {
          // try fallback domain
        }
      }

      const allUsdtPairs = tickerRows
        .filter(row => typeof row.symbol === 'string' && row.symbol.endsWith('USDT'))
        .map(row => {
          const rawSym = String(row.symbol || '');
          const base = rawSym.slice(0, -4).toUpperCase().trim();
          const last = parseFloat(row.lastPrice || '');
          const pct24h = (parseFloat(row.price24hPcnt || '') || 0) * 100;
          const volUsd = parseFloat(row.turnover24h || '') || 0;
          return { pair: rawSym, symbol: base, last, pct24h, volUsd };
        })
        .filter(item => item.symbol && !BOT3_IGNORED_STABLE_BASES.has(item.symbol) && item.last > 0);

      const totalPairsCount = allUsdtPairs.length;

      // Filtrer ceux sous la limite max 3 trades/coin (si 3 déjà, passe au coin suivant)
      const eligible = allUsdtPairs
        .filter(item => (countsByCoin[item.symbol] || 0) < BOT3_MAX_TRADES_PER_COIN_DAY && item.volUsd > 10000)
        .sort((a, b) => {
          // Prioriser momentum positif puis liquidité 24h pour vérifier les bougies 1m réelles
          const aScore = (a.pct24h > 0 ? 1 : 0) * 1e12 + a.volUsd;
          const bScore = (b.pct24h > 0 ? 1 : 0) * 1e12 + b.volUsd;
          return bScore - aScore;
        });

      const candidates = eligible.slice(0, 24);
      const scannedSignals: Array<{
        symbol: string;
        signalDir: 'up' | 'down' | 'none';
        signalStep: number | null;
        price: number;
      }> = [];

      for (let i = 0; i < candidates.length; i += 8) {
        const chunk = candidates.slice(i, i + 8);
        const batchRes = await Promise.all(
          chunk.map(async item => {
            try {
              const kRes = await fetch(
                `${activeDomain}/v5/market/kline?category=spot&symbol=${encodeURIComponent(item.pair)}&interval=1&limit=16`,
                {
                  headers: { Accept: 'application/json', 'User-Agent': 'SalomaTradingPlatform/1.0' },
                  signal: controller.signal
                }
              );
              if (!kRes.ok) return null;
              const kJson = (await kRes.json()) as {
                retCode?: number;
                result?: { list?: unknown[] };
              };
              if (kJson?.retCode !== 0 || !Array.isArray(kJson?.result?.list)) return null;
              const evaluated = evaluateBot3KlineStreak(kJson.result.list);
              if (evaluated.price <= 0) return null;
              return {
                symbol: item.symbol,
                signalDir: evaluated.signalDir,
                signalStep: evaluated.signalStep,
                price: evaluated.price || item.last
              };
            } catch {
              return null;
            }
          })
        );
        for (const sig of batchRes) {
          if (sig) scannedSignals.push(sig);
        }
      }

      bot3BybitScanCache = {
        ts: Date.now(),
        totalPairsCount,
        signals: scannedSignals
      };
      return { totalPairsCount, signals: scannedSignals };
    } catch {
      return {
        totalPairsCount: bot3BybitScanCache?.totalPairsCount || 0,
        signals: bot3BybitScanCache?.signals || []
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async function syncBot3AdminFeeToAppwrite(feeEnabled: boolean) {
    if (!TABLES.BOT_SETTING) return;
    try {
      const existingRes = await adminDb.listRows({
        databaseId: APPWRITE_DATABASE_ID,
        tableId: TABLES.BOT_SETTING,
        queries: [Query.equal('user_id', BOT3_ADMIN_CONFIG_USER_ID), Query.limit(1)]
      });
      const existingRow = existingRes.rows[0] as Record<string, unknown> | undefined;
      await upsertBotSettingAdaptive(
        TABLES.BOT_SETTING,
        existingRow ? String(existingRow.$id) : null,
        {
          user_id: BOT3_ADMIN_CONFIG_USER_ID,
          enabled: false,
          bot3_saloma_fee_enabled: feeEnabled,
          settings_json: JSON.stringify({
            bot3SalomaFeeEnabled: feeEnabled,
            updatedAt: new Date().toISOString()
          })
        }
      );
    } catch (err) {
      console.error('[SALOMA BOT 3 Admin Fee Sync] Erreur:', err);
    }
  }

  function formatDayKeyWithTzOffset(dateInput: unknown, tzOffsetMinutes = -180): string {
    const dt = new Date(String(dateInput || ''));
    if (Number.isNaN(dt.getTime())) return '';
    const offset = Number.isFinite(tzOffsetMinutes) ? tzOffsetMinutes : -180;
    const shifted = new Date(dt.getTime() - offset * 60_000);
    const y = shifted.getUTCFullYear();
    const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
    const d = String(shifted.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  async function getAppwriteCoinTradeCountsToday(
    userId: string,
    targetDayKey: string,
    tzOffsetMinutes = -180
  ): Promise<Record<string, number>> {
    const countsByCoin: Record<string, number> = {};
    let cursor: string | null = null;
    let pages = 0;

    while (pages < 5) {
      pages++;
      const queries = [
        Query.equal('user_id', userId),
        Query.orderDesc('$createdAt'),
        Query.limit(100)
      ];
      if (cursor) queries.push(Query.cursorAfter(cursor));

      const batch = await adminDb.listRows({
        databaseId: APPWRITE_DATABASE_ID,
        tableId: TABLES.TRADES,
        queries
      });
      if (batch.rows.length === 0) break;

      let reachedOlderThanTwoDays = false;
      const nowCutoffMs = Date.now() - 48 * 3600 * 1000;

      for (const row of batch.rows) {
        const statut = String(row.statut || '').toLowerCase();
        if (statut === 'annule') continue;
        const rawDate = row.date_creation || row.$createdAt;
        const parsedMs = new Date(String(rawDate || '')).getTime();
        if (!Number.isNaN(parsedMs) && parsedMs < nowCutoffMs) {
          reachedOlderThanTwoDays = true;
        }
        const rowDayKey = formatDayKeyWithTzOffset(rawDate, tzOffsetMinutes);
        if (rowDayKey === targetDayKey || statut === 'en_cours') {
          const baseCoin = String(row.paire || '')
            .split('/')[0]
            ?.toUpperCase()
            .trim();
          if (baseCoin) {
            countsByCoin[baseCoin] = (countsByCoin[baseCoin] || 0) + 1;
          }
        }
      }

      if (reachedOlderThanTwoDays || batch.rows.length < 100) break;
      cursor = batch.rows[batch.rows.length - 1].$id;
    }

    return countsByCoin;
  }

  app.get('/api/bot3/coin-limits', requireAuth, requireVerified, async (req: AuthedRequest, res: Response) => {
    try {
      const userId = req.authUser!.$id;
      const tzOffset = Number(req.query.tzOffset ?? -180);
      const requestedDayKey = String(req.query.dayKey || '').trim();
      const targetDayKey = /^\d{4}-\d{2}-\d{2}$/.test(requestedDayKey)
        ? requestedDayKey
        : formatDayKeyWithTzOffset(new Date().toISOString(), tzOffset);

      const countsByCoin = await getAppwriteCoinTradeCountsToday(userId, targetDayKey, tzOffset);
      res.json({
        ok: true,
        dayKey: targetDayKey,
        maxPerCoin: BOT3_MAX_TRADES_PER_COIN_DAY,
        countsByCoin
      });
    } catch (err) {
      res.status(503).json({
        error: formatAppwriteErrorFr(err, APPWRITE_CONNECTION_FAILED_MSG),
        appwriteError: true
      });
    }
  });

  app.post('/api/bot3/record-trade', requireAuth, requireVerified, async (req: AuthedRequest, res: Response) => {
    try {
      const userId = req.authUser!.$id;
      const symbol = String(req.body?.symbol || '').toUpperCase().trim();
      const amountAr = Math.max(1, Math.round(Number(req.body?.amountAr || 0)));
      const entryPrice = Number(req.body?.entryPrice || 0);
      const exitPrice = Number(req.body?.exitPrice || entryPrice || 0);
      const leverage = Math.min(100, Math.max(1, Math.round(Number(req.body?.leverage || 1))));
      const rawPnlAr = Math.round(Number(req.body?.pnlAr || 0));
      const tzOffset = Number(req.body?.tzOffset ?? -180);
      const requestedDayKey = String(req.body?.dayKey || '').trim();
      const targetDayKey = /^\d{4}-\d{2}-\d{2}$/.test(requestedDayKey)
        ? requestedDayKey
        : formatDayKeyWithTzOffset(new Date().toISOString(), tzOffset);

      if (!symbol) {
        res.status(400).json({ error: 'Coin invalide.' });
        return;
      }

      const bybitBal = await resolveBot3BybitCapital();
      if (!bybitBal.connected || bybitBal.usdtBalance <= 0 || bybitBal.capitalAr <= 0) {
        res.status(400).json({ error: 'Solde Bybit réel à 0 USDT — Aucun trade possible.' });
        return;
      }

      const countsByCoin = await getAppwriteCoinTradeCountsToday(userId, targetDayKey, tzOffset);
      const currentCount = countsByCoin[symbol] || 0;
      if (currentCount >= BOT3_MAX_TRADES_PER_COIN_DAY) {
        res.status(429).json({
          error: 'LIMITE 3/3 ATTEINTE - Pause pour ce Coin',
          coinLimitReached: true,
          symbol,
          dayKey: targetDayKey,
          countsByCoin
        });
        return;
      }

      const bot3FeeEnabled = Boolean(brokerApisStore.salomaFees?.bot3FeeEnabled);
      const salomaFeeAr = computeBot3SalomaFeeAr(rawPnlAr, bot3FeeEnabled);
      const netPnlAfterFeeAr =
        salomaFeeAr > 0 ? Math.round(rawPnlAr - salomaFeeAr) : rawPnlAr;

      const nowIso = new Date().toISOString();
      const createdTrade = await adminDb.createRow({
        databaseId: APPWRITE_DATABASE_ID,
        tableId: TABLES.TRADES,
        rowId: ID.unique(),
        data: {
          user_id: userId,
          paire: `${symbol}/USDT`,
          type: 'achat',
          montant: amountAr,
          prix: entryPrice > 0 ? entryPrice : 1,
          profit: netPnlAfterFeeAr,
          saloma_fee_ar: salomaFeeAr,
          statut: 'termine',
          date_creation: nowIso,
          date_cloture: nowIso,
          leverage,
          close_price: exitPrice > 0 ? exitPrice : entryPrice > 0 ? entryPrice : 1,
          mode: 'BOT 3'
        }
      });

      const updatedCounts = {
        ...countsByCoin,
        [symbol]: currentCount + 1
      };

      res.status(201).json({
        ok: true,
        trade: createdTrade,
        salomaFeeAr,
        dayKey: targetDayKey,
        countsByCoin: updatedCounts
      });
    } catch (err) {
      res.status(503).json({
        error: formatAppwriteErrorFr(err, APPWRITE_CONNECTION_FAILED_MSG),
        appwriteError: true
      });
    }
  });

  function parseBotJsonSafe<T>(raw: unknown, fallback: T): T {
    if (!raw) return fallback;
    if (typeof raw === 'object') return raw as T;
    try {
      return JSON.parse(String(raw)) as T;
    } catch {
      return fallback;
    }
  }

  function readBotNum(obj: Record<string, unknown>, keys: string[], fallback = 0): number {
    for (const k of keys) {
      if (obj[k] !== undefined && obj[k] !== null && obj[k] !== '') {
        const n = Number(obj[k]);
        if (!Number.isNaN(n)) return n;
      }
    }
    return fallback;
  }

  function readBotBool(obj: Record<string, unknown>, keys: string[], fallback = false): boolean {
    for (const k of keys) {
      if (obj[k] !== undefined && obj[k] !== null) {
        if (typeof obj[k] === 'boolean') return obj[k] as boolean;
        const s = String(obj[k]).toLowerCase().trim();
        if (s === 'true' || s === '1' || s === 'on' || s === 'yes') return true;
        if (s === 'false' || s === '0' || s === 'off' || s === 'no') return false;
      }
    }
    return fallback;
  }

  function readBotStr(obj: Record<string, unknown>, keys: string[], fallback = ''): string {
    for (const k of keys) {
      if (typeof obj[k] === 'string' && String(obj[k]).trim()) {
        return String(obj[k]).trim();
      }
    }
    return fallback;
  }

  async function upsertBotSettingAdaptive(
    tableId: string,
    existingRowId: string | null,
    data: Record<string, unknown>
  ) {
    const payload: Record<string, unknown> = { ...data };
    for (let attempt = 0; attempt < 12; attempt++) {
      try {
        if (existingRowId) {
          return await adminDb.updateRow({
            databaseId: APPWRITE_DATABASE_ID,
            tableId,
            rowId: existingRowId,
            data: payload
          });
        }
        return await adminDb.createRow({
          databaseId: APPWRITE_DATABASE_ID,
          tableId,
          rowId: ID.unique(),
          data: payload
        });
      } catch (err) {
        const msg = String((err as { message?: string })?.message || '');
        const match = msg.match(/Unknown attribute:\s*"([^"]+)"/i);
        if (match && match[1] && match[1] in payload) {
          delete payload[match[1]];
          continue;
        }
        throw err;
      }
    }
    return null;
  }

  app.get('/api/bot3/state', requireAuth, requireVerified, async (req: AuthedRequest, res: Response) => {
    try {
      const userId = req.authUser!.$id;
      const tzOffset = Number(req.query.tzOffset ?? -180);
      const requestedDayKey = String(req.query.dayKey || '').trim();
      const targetDayKey = /^\d{4}-\d{2}-\d{2}$/.test(requestedDayKey)
        ? requestedDayKey
        : formatDayKeyWithTzOffset(new Date().toISOString(), tzOffset);

      const [bybitBal, countsByCoin, tradesRes, botSettingRes, signalesRes] = await Promise.all([
        resolveBot3BybitCapital(),
        getAppwriteCoinTradeCountsToday(userId, targetDayKey, tzOffset),
        adminDb.listRows({
          databaseId: APPWRITE_DATABASE_ID,
          tableId: TABLES.TRADES,
          queries: [Query.equal('user_id', userId), Query.orderDesc('$createdAt'), Query.limit(100)]
        }),
        TABLES.BOT_SETTING
          ? adminDb.listRows({
              databaseId: APPWRITE_DATABASE_ID,
              tableId: TABLES.BOT_SETTING,
              queries: [Query.equal('user_id', userId), Query.limit(1)]
            })
          : Promise.resolve({ rows: [] as Record<string, unknown>[] }),
        TABLES.SIGNALES
          ? adminDb.listRows({
              databaseId: APPWRITE_DATABASE_ID,
              tableId: TABLES.SIGNALES,
              queries: [Query.limit(100)]
            })
          : Promise.resolve({ rows: [] as Record<string, unknown>[] })
      ]);

      const bybitScan = await scanAllBybitSpotUsdtForBot3(countsByCoin);

      const liveBalanceAr = bybitBal.connected && bybitBal.usdtBalance > 0 ? bybitBal.capitalAr : 0;
      const bybitUsdtBalance = bybitBal.connected ? bybitBal.usdtBalance : 0;

      const rawSetting = (botSettingRes.rows[0] || {}) as Record<string, unknown>;
      const embedded = parseBotJsonSafe<Record<string, unknown>>(rawSetting.settings_json, {});
      const merged = { ...embedded, ...rawSetting };
      const historyClearedBeforeMs = Number(
        readBotNum(merged, ['history_cleared_before', 'historyClearedBefore'], 0)
      );

      // Synchronise discrètement le solde Bybit réel vers Bot Setting pour le Cron 24/7 si besoin
      if (TABLES.BOT_SETTING && rawSetting.$id) {
        const lastSyncedAt = Number(embedded.bybitSyncedAtMs || 0);
        if (Date.now() - lastSyncedAt > 25000) {
          void upsertBotSettingAdaptive(TABLES.BOT_SETTING, String(rawSetting.$id), {
            bybit_usdt_balance: bybitUsdtBalance,
            bybit_capital_ar: liveBalanceAr,
            settings_json: JSON.stringify({
              ...embedded,
              bybitUsdtBalance,
              bybitCapitalAr: liveBalanceAr,
              bybitSyncedAtMs: Date.now()
            })
          }).catch(() => {});
        }
      }

      const activePositionRaw = parseBotJsonSafe<Record<string, unknown> | null>(
        merged.active_position_json ?? merged.activePositionJson ?? embedded.activePosition,
        null
      );

      const bot3AllTrades = tradesRes.rows.filter(
        r => String(r.mode || '').toUpperCase().trim() === 'BOT 3'
      );
      const openRow = bot3AllTrades.find(r => String(r.statut || '').toLowerCase() === 'en_cours');

      const activePosition =
        activePositionRaw && activePositionRaw.symbol
          ? activePositionRaw
          : openRow
          ? {
              symbol: String(openRow.paire || '').split('/')[0].toUpperCase().trim(),
              entryPrice: Number(openRow.prix) || 0,
              currentPrice: Number(openRow.close_price || openRow.prix) || 0,
              entryTimeMs: new Date(String(openRow.date_creation || openRow.$createdAt)).getTime() || Date.now(),
              amountAr: Number(openRow.montant) || 0,
              leverage: Number(openRow.leverage) || 1,
              pnlPct:
                Number(openRow.montant) > 0
                  ? Number((((Number(openRow.profit) || 0) / Number(openRow.montant)) * 100).toFixed(2))
                  : 0,
              pnlAr: Number(openRow.profit) || 0,
              ticksHeld: 1
            }
          : null;

      const history = bot3AllTrades
        .filter(r => String(r.statut || '').toLowerCase() !== 'en_cours')
        .filter(r => {
          const ts = new Date(String(r.date_cloture || r.date_creation || r.$createdAt)).getTime();
          return !historyClearedBeforeMs || ts > historyClearedBeforeMs;
        })
        .map(r => {
          const sym = String(r.paire || '').split('/')[0].toUpperCase().trim();
          const amt = Math.max(1, Number(r.montant) || 0);
          const pnlAr = Math.round(Number(r.profit) || 0);
          const salomaFeeAr = Math.max(0, Number(r.saloma_fee_ar ?? r.frais_saloma_ar ?? r.frais ?? 0) || 0);
          const pnlPct = Number(((pnlAr / amt) * 100).toFixed(2));
          const ts = new Date(String(r.date_cloture || r.date_creation || r.$createdAt)).getTime() || Date.now();
          return {
            id: String(r.$id),
            symbol: sym,
            side: 'LIMIT BUY → SELL' as const,
            leverage: Math.max(1, Number(r.leverage) || 1),
            amountAr: amt,
            pnlPct,
            pnlAr,
            salomaFeeAr,
            entryPrice: Number(r.prix) || 0,
            exitPrice: Number(r.close_price || r.prix) || 0,
            reason: pnlAr >= 0 ? ('TP' as const) : ('SL' as const),
            timestamp: ts
          };
        });

      // Combiner les signaux scannés Bybit (500+ paires) + Signales Appwrite sans jamais inventer ni forcer BTC/PEPE
      const appwriteSignals = signalesRes.rows
        .map((s: Record<string, unknown>) => {
          const sym = readBotStr(s, ['symbol', 'coin', 'paire', 'asset']).split('/')[0].toUpperCase().trim();
          const dirRaw = readBotStr(s, ['signal_dir', 'direction', 'dir', 'tendance']).toLowerCase();
          const signalDir: 'up' | 'down' | 'none' =
            dirRaw === 'up' || dirRaw === 'hausse' || dirRaw === 'buy' || dirRaw === 'vert'
              ? 'up'
              : dirRaw === 'down' || dirRaw === 'baisse' || dirRaw === 'sell' || dirRaw === 'rouge'
              ? 'down'
              : 'none';
          const stepRaw = readBotNum(s, ['signal_step', 'step', 'signal', 'bougie', 'candle_step'], 0);
          const price = readBotNum(s, ['price', 'prix', 'close', 'saloma_price', 'last_price'], 0);
          return {
            symbol: sym,
            signalDir,
            signalStep: stepRaw >= 1 && stepRaw <= 9 ? Math.round(stepRaw) : null,
            price
          };
        })
        .filter(s => Boolean(s.symbol));

      const mergedSignalMap = new Map<
        string,
        { symbol: string; signalDir: 'up' | 'down' | 'none'; signalStep: number | null; price: number }
      >();
      for (const sig of bybitScan.signals) {
        mergedSignalMap.set(sig.symbol, sig);
      }
      for (const sig of appwriteSignals) {
        if (!mergedSignalMap.has(sig.symbol)) {
          mergedSignalMap.set(sig.symbol, sig);
        }
      }
      const signals = Array.from(mergedSignalMap.values());

      // Vérifier s'il existe au moins un coin valide respectant les critères d'entrée et < 3 trades
      const validSignal = signals.find(
        s =>
          (countsByCoin[s.symbol] || 0) < BOT3_MAX_TRADES_PER_COIN_DAY &&
          s.signalDir === 'up' &&
          s.signalStep !== null &&
          s.signalStep >= 4 &&
          s.signalStep <= 9
      );

      if (!activePosition && !validSignal) {
        console.log('[SALOMA BOT 3] Aucun coin valide - En attente');
      }

      const rawScannedSymbol = readBotStr(merged, ['scanned_symbol', 'scannedSymbol'], '');
      const effectiveScannedSymbol = activePosition
        ? String(activePosition.symbol || '').toUpperCase()
        : validSignal
        ? validSignal.symbol
        : rawScannedSymbol &&
          rawScannedSymbol !== 'PEPE' &&
          rawScannedSymbol !== 'BTC'
        ? rawScannedSymbol.toUpperCase()
        : '';

      const sameDay = readBotStr(merged, ['last_day_key', 'lastDayKey'], targetDayKey) === targetDayKey;
      const dayStartCapitalAr = sameDay
        ? Math.max(0, Math.round(readBotNum(merged, ['day_start_capital_ar', 'dayStartCapitalAr'], liveBalanceAr)))
        : liveBalanceAr;

      const rawStatusLabel = readBotStr(merged, ['status_label', 'statusLabel'], '');
      const effectiveStatusLabel =
        liveBalanceAr <= 0
          ? 'Solde Bybit réel à 0 USDT — En attente de liquidité'
          : !activePosition && !validSignal && (!rawStatusLabel || rawStatusLabel.includes('PEPE') || rawStatusLabel.includes('BTC'))
          ? 'Aucun coin valide - En attente'
          : rawStatusLabel;

      const bot3SalomaFeeEnabled = Boolean(brokerApisStore.salomaFees?.bot3FeeEnabled);

      res.json({
        ok: true,
        dayKey: targetDayKey,
        maxPerCoin: BOT3_MAX_TRADES_PER_COIN_DAY,
        liveBalanceAr,
        bybitUsdtBalance,
        bybitConnected: bybitBal.connected,
        bybitError: bybitBal.error || null,
        scannedCoinsCount: bybitScan.totalPairsCount,
        bot3SalomaFeeEnabled,
        countsByCoin,
        activePosition,
        history,
        signals,
        botSettingConfigured: Boolean(TABLES.BOT_SETTING),
        setting: {
          enabled: liveBalanceAr > 0 ? readBotBool(merged, ['enabled', 'actif', 'bot_enabled', 'is_active'], false) : false,
          capitalAr: liveBalanceAr,
          dayStartCapitalAr,
          capitalUsedPct: Math.min(100, Math.max(1, Math.round(readBotNum(merged, ['capital_used_pct', 'capitalUsedPct'], 100)))),
          investmentAr: Math.min(
            liveBalanceAr,
            Math.max(0, Math.round(readBotNum(merged, ['investment_ar', 'investmentAr', 'investissement'], 0)))
          ),
          usePercentStakeMode: readBotBool(merged, ['use_percent_stake_mode', 'usePercentStakeMode'], false),
          leverage: Math.min(100, Math.max(1, Math.round(readBotNum(merged, ['leverage', 'levier'], 10)))),
          leverageEnabled: readBotBool(merged, ['leverage_enabled', 'leverageEnabled'], true),
          profitTargetPct: Math.min(
            30,
            Math.max(1, readBotNum(merged, ['profit_target_pct', 'profitTargetPct', 'profit'], 30))
          ),
          stopLossPct: -Math.min(
            50,
            Math.max(0.05, Math.abs(readBotNum(merged, ['stop_loss_pct', 'stopLossPct', 'stop_loss'], -0.2)))
          ),
          dailyTradesCount: sameDay
            ? Math.max(0, Math.round(readBotNum(merged, ['daily_trades_count', 'dailyTradesCount'], 0)))
            : 0,
          consecutiveLosses: sameDay
            ? Math.max(0, Math.round(readBotNum(merged, ['consecutive_losses', 'consecutiveLosses'], 0)))
            : 0,
          sleepMode: sameDay ? readBotStr(merged, ['sleep_mode', 'sleepMode'], 'NONE') : 'NONE',
          sleepUntilMs: sameDay ? readBotNum(merged, ['sleep_until_ms', 'sleepUntilMs'], 0) || null : null,
          lastDayKey: targetDayKey,
          lastTradePnlAr:
            merged.last_trade_pnl_ar !== undefined && merged.last_trade_pnl_ar !== null
              ? Number(merged.last_trade_pnl_ar)
              : merged.lastTradePnlAr !== undefined && merged.lastTradePnlAr !== null
              ? Number(merged.lastTradePnlAr)
              : null,
          statusLabel: effectiveStatusLabel,
          avatarMood: readBotStr(merged, ['avatar_mood', 'avatarMood'], ''),
          scannedSymbol: effectiveScannedSymbol,
          lastRunAt: readBotStr(merged, ['last_run_at', 'lastRunAt'], '')
        }
      });
    } catch (err) {
      res.status(503).json({
        error: formatAppwriteErrorFr(err, APPWRITE_CONNECTION_FAILED_MSG),
        appwriteError: true
      });
    }
  });

  app.post('/api/bot3/settings', requireAuth, requireVerified, async (req: AuthedRequest, res: Response) => {
    try {
      const userId = req.authUser!.$id;
      if (!TABLES.BOT_SETTING) {
        res.status(503).json({
          error: 'ID Bot Setting introuvable - vérifie les Environment Variables',
          appwriteConfigMissing: true
        });
        return;
      }

      const bybitBal = await resolveBot3BybitCapital();
      const liveBalanceAr = bybitBal.connected && bybitBal.usdtBalance > 0 ? bybitBal.capitalAr : 0;
      const requestedEnabled = Boolean(req.body?.enabled);
      if (requestedEnabled && liveBalanceAr <= 0) {
        res.status(400).json({
          error: 'Solde Bybit réel à 0 USDT (0 Ar) — Impossible de démarrer BOT 3.'
        });
        return;
      }

      const existingRes = await adminDb.listRows({
        databaseId: APPWRITE_DATABASE_ID,
        tableId: TABLES.BOT_SETTING,
        queries: [Query.equal('user_id', userId), Query.limit(1)]
      });
      const existingRow = existingRes.rows[0] as Record<string, unknown> | undefined;
      const existingEmbedded = parseBotJsonSafe<Record<string, unknown>>(existingRow?.settings_json, {});

      const tzOffset = Number(req.body?.tzOffset ?? -180);
      const targetDayKey = formatDayKeyWithTzOffset(new Date().toISOString(), tzOffset);
      const capitalUsedPct = Math.min(100, Math.max(1, Math.round(Number(req.body?.capitalUsedPct ?? 100))));
      const usePercentStakeMode = Boolean(req.body?.usePercentStakeMode);
      const investmentAr = Math.min(
        liveBalanceAr,
        Math.max(
          0,
          Math.round(
            usePercentStakeMode
              ? (liveBalanceAr * capitalUsedPct) / 100
              : Number(req.body?.investmentAr ?? 0)
          )
        )
      );
      const leverage = Math.min(100, Math.max(1, Math.round(Number(req.body?.leverage ?? 10))));
      const leverageEnabled = req.body?.leverageEnabled !== false;
      const profitTargetPct = Math.min(30, Math.max(1, Number(req.body?.profitTargetPct ?? 30)));
      const stopLossPct = -Math.min(50, Math.max(0.05, Math.abs(Number(req.body?.stopLossPct ?? -0.2))));
      const dayStartCapitalAr = Math.max(
        0,
        Math.round(
          readBotNum(
            { ...existingEmbedded, ...(existingRow || {}) },
            ['day_start_capital_ar', 'dayStartCapitalAr'],
            liveBalanceAr
          ) || liveBalanceAr
        )
      );

      const nextEmbedded = {
        ...existingEmbedded,
        enabled: requestedEnabled,
        capitalAr: liveBalanceAr,
        bybitUsdtBalance: bybitBal.usdtBalance,
        bybitCapitalAr: liveBalanceAr,
        bybitSyncedAtMs: Date.now(),
        dayStartCapitalAr,
        capitalUsedPct,
        investmentAr,
        usePercentStakeMode,
        leverage,
        leverageEnabled,
        profitTargetPct,
        stopLossPct,
        lastDayKey: targetDayKey
      };

      await upsertBotSettingAdaptive(TABLES.BOT_SETTING, existingRow ? String(existingRow.$id) : null, {
        user_id: userId,
        enabled: requestedEnabled,
        actif: requestedEnabled,
        capital_ar: liveBalanceAr,
        bybit_usdt_balance: bybitBal.usdtBalance,
        bybit_capital_ar: liveBalanceAr,
        day_start_capital_ar: dayStartCapitalAr,
        capital_used_pct: capitalUsedPct,
        investment_ar: investmentAr,
        use_percent_stake_mode: usePercentStakeMode,
        leverage,
        leverage_enabled: leverageEnabled,
        profit_target_pct: profitTargetPct,
        stop_loss_pct: stopLossPct,
        last_day_key: targetDayKey,
        status_label: requestedEnabled
          ? 'ON — Scan Bybit 500+ paires actif (bot-saloma Cron 1 min)'
          : 'BOT 3 arrêté (OFF)',
        avatar_mood: requestedEnabled ? 'WATCHING' : 'OFF',
        settings_json: JSON.stringify(nextEmbedded)
      });

      res.json({
        ok: true,
        setting: nextEmbedded,
        liveBalanceAr,
        bybitUsdtBalance: bybitBal.usdtBalance
      });
    } catch (err) {
      res.status(503).json({
        error: formatAppwriteErrorFr(err, APPWRITE_CONNECTION_FAILED_MSG),
        appwriteError: true
      });
    }
  });

  app.post('/api/bot3/clear-history', requireAuth, requireVerified, async (req: AuthedRequest, res: Response) => {
    try {
      const userId = req.authUser!.$id;
      if (!TABLES.BOT_SETTING) {
        res.json({ ok: true });
        return;
      }
      const existingRes = await adminDb.listRows({
        databaseId: APPWRITE_DATABASE_ID,
        tableId: TABLES.BOT_SETTING,
        queries: [Query.equal('user_id', userId), Query.limit(1)]
      });
      const existingRow = existingRes.rows[0] as Record<string, unknown> | undefined;
      const existingEmbedded = parseBotJsonSafe<Record<string, unknown>>(existingRow?.settings_json, {});
      const nowMs = Date.now();
      await upsertBotSettingAdaptive(TABLES.BOT_SETTING, existingRow ? String(existingRow.$id) : null, {
        user_id: userId,
        history_cleared_before: nowMs,
        settings_json: JSON.stringify({
          ...existingEmbedded,
          historyClearedBefore: nowMs
        })
      });
      res.json({ ok: true, clearedBefore: nowMs });
    } catch (err) {
      res.status(503).json({
        error: formatAppwriteErrorFr(err, APPWRITE_CONNECTION_FAILED_MSG),
        appwriteError: true
      });
    }
  });

  // ========================================================
  // 4C. ROBOT ÉCHANGE (REMPLACE ROBOT N°02 — SPOT UNIQUEMENT)
  // ========================================================

  interface BotExchangePairRow {
    symbol: string;
    pair: string;
    bybitSymbol: string;
    price: number;
    change24hPct: number;
    high24h: number;
    low24h: number;
    turnover24h: number;
  }

  interface BotExchangeCandle {
    time: number;
    open: number;
    high: number;
    low: number;
    close: number;
    volume: number;
  }

  let botExchangePairsCache: {
    ts: number;
    source: 'bybit_spot' | 'saloma_fallback';
    pairs: BotExchangePairRow[];
  } | null = null;

  let botExchangeBalanceCache: {
    ts: number;
    connected: boolean;
    usdtBalance: number;
    capitalAr: number;
    error?: string;
  } | null = null;

  async function resolveBybitSpotBalanceForBotExchange(): Promise<{
    connected: boolean;
    usdtBalance: number;
    capitalAr: number;
    error?: string;
  }> {
    const state = await verifyBybitSessionLive(false);
    const resolved = {
      connected: Boolean(state.connected),
      usdtBalance: Number((state.usdtBalance || 0).toFixed(4)),
      capitalAr: state.capitalAr || 0,
      error: state.connected ? undefined : state.error || 'Bybit non connecté'
    };
    botExchangeBalanceCache = { ts: Date.now(), ...resolved };
    return resolved;
  }

  async function fetchAllBybitSpotPairsForExchange(): Promise<{
    source: 'bybit_spot' | 'saloma_fallback';
    pairs: BotExchangePairRow[];
  }> {
    if (bybitSpotAllTickers.size >= 50) {
      const livePairs: BotExchangePairRow[] = Array.from(bybitSpotAllTickers.values())
        .filter(
          item =>
            Boolean(item.symbol) &&
            !BOT3_IGNORED_STABLE_BASES.has(item.symbol) &&
            item.price > 0
        )
        .map(item => ({
          symbol: item.symbol,
          pair: `${item.symbol}/USDT`,
          bybitSymbol: `${item.symbol}USDT`,
          price: item.price,
          change24hPct: item.change24hPct,
          high24h: item.high24h || item.price,
          low24h: item.low24h || item.price,
          turnover24h: item.turnover24h || 0
        }))
        .sort((a, b) => b.turnover24h - a.turnover24h);
      if (livePairs.length >= 50) {
        return { source: 'bybit_spot', pairs: livePairs };
      }
    }

    const now = Date.now();
    if (botExchangePairsCache && now - botExchangePairsCache.ts < 800) {
      return { source: botExchangePairsCache.source, pairs: botExchangePairsCache.pairs };
    }

    const domains = ['https://api.bybit.com', 'https://api.bytick.com'];
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 7000);

    try {
      let tickerRows: Array<{
        symbol?: string;
        lastPrice?: string;
        price24hPcnt?: string;
        highPrice24h?: string;
        lowPrice24h?: string;
        turnover24h?: string;
      }> = [];

      for (const baseUrl of domains) {
        try {
          const r = await fetch(`${baseUrl}/v5/market/tickers?category=spot`, {
            headers: { Accept: 'application/json', 'User-Agent': 'SalomaTradingPlatform/1.0' },
            signal: controller.signal
          });
          if (!r.ok) continue;
          const j = (await r.json()) as {
            retCode?: number;
            result?: { list?: typeof tickerRows };
          };
          if (j?.retCode === 0 && Array.isArray(j?.result?.list) && j.result.list.length > 0) {
            tickerRows = j.result.list;
            break;
          }
        } catch {
          // try fallback mirror
        }
      }

      if (tickerRows.length > 0) {
        const mapped: BotExchangePairRow[] = tickerRows
          .filter(row => typeof row.symbol === 'string' && row.symbol.endsWith('USDT'))
          .map(row => {
            const rawSym = String(row.symbol || '');
            const base = rawSym.slice(0, -4).toUpperCase().trim();
            const price = parseFloat(row.lastPrice || '') || 0;
            const change24hPct = Number(((parseFloat(row.price24hPcnt || '') || 0) * 100).toFixed(2));
            const high24h = parseFloat(row.highPrice24h || '') || price;
            const low24h = parseFloat(row.lowPrice24h || '') || price;
            const turnover24h = parseFloat(row.turnover24h || '') || 0;
            return {
              symbol: base,
              pair: `${base}/USDT`,
              bybitSymbol: rawSym,
              price,
              change24hPct,
              high24h,
              low24h,
              turnover24h
            };
          })
          .filter(
            item =>
              Boolean(item.symbol) &&
              !BOT3_IGNORED_STABLE_BASES.has(item.symbol) &&
              item.price > 0
          )
          .sort((a, b) => b.turnover24h - a.turnover24h);

        if (mapped.length > 0) {
          for (const item of mapped) {
            if (item.symbol && item.price > 0) {
              bybitSpotPriceFallbackMap.set(item.symbol, item.price);
            }
          }
          botExchangePairsCache = { ts: now, source: 'bybit_spot', pairs: mapped };
          return { source: 'bybit_spot', pairs: mapped };
        }
      }
    } catch {
      // fallback cleanly below
    } finally {
      clearTimeout(timer);
    }

    const fallbackList: BotExchangePairRow[] = MARKET_DEFAULTS
      .filter(m => m.symbol !== 'USDT' && m.symbol !== 'SALOMA')
      .map(m => {
        const live = getSalomaPriceUsd(m.symbol) || m.basePrice;
        return {
          symbol: m.symbol,
          pair: `${m.symbol}/USDT`,
          bybitSymbol: `${m.symbol}USDT`,
          price: live,
          change24hPct: m.change24h,
          high24h: live * 1.03,
          low24h: live * 0.97,
          turnover24h: m.volume24hUsd
        };
      });

    botExchangePairsCache = { ts: now, source: 'saloma_fallback', pairs: fallbackList };
    return { source: 'saloma_fallback', pairs: fallbackList };
  }

  async function fetchBybitSpotCandlesForExchange(
    baseSym: string,
    fallbackPrice: number,
    interval = '1',
    limit = 40
  ): Promise<BotExchangeCandle[]> {
    const pairSym = `${baseSym.toUpperCase().trim()}USDT`;
    const domains = ['https://api.bybit.com', 'https://api.bytick.com'];
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4500);

    try {
      for (const baseUrl of domains) {
        try {
          const r = await fetch(
            `${baseUrl}/v5/market/kline?category=spot&symbol=${encodeURIComponent(pairSym)}&interval=${encodeURIComponent(interval)}&limit=${limit}`,
            {
              headers: { Accept: 'application/json', 'User-Agent': 'SalomaTradingPlatform/1.0' },
              signal: controller.signal
            }
          );
          if (!r.ok) continue;
          const j = (await r.json()) as {
            retCode?: number;
            result?: { list?: unknown[] };
          };
          if (j?.retCode === 0 && Array.isArray(j?.result?.list) && j.result.list.length > 0) {
            const rows = [...j.result.list].reverse();
            const parsed: BotExchangeCandle[] = [];
            for (const row of rows) {
              if (!Array.isArray(row) || row.length < 5) continue;
              const t = Number(row[0]) || Date.now();
              const o = Number(row[1]);
              const h = Number(row[2]);
              const l = Number(row[3]);
              const c = Number(row[4]);
              const v = Number(row[5] || 0) || 0;
              if (Number.isFinite(o) && Number.isFinite(c) && c > 0) {
                parsed.push({ time: t, open: o, high: h || Math.max(o, c), low: l || Math.min(o, c), close: c, volume: v });
              }
            }
            if (parsed.length > 0) return parsed;
          }
        } catch {
          // try fallback domain
        }
      }
    } finally {
      clearTimeout(timer);
    }

    // Fallback synthétique minimal autour du prix live si Bybit Spot kline indisponible
    const base = fallbackPrice > 0 ? fallbackPrice : getSalomaPriceUsd(baseSym) || 1;
    const now = Date.now();
    const synth: BotExchangeCandle[] = [];
    let prev = base * 0.996;
    for (let i = 24; i >= 0; i--) {
      const wave = Math.sin(i * 0.65) * 0.0025;
      const close = i === 0 ? base : Number((prev * (1 + wave)).toFixed(8));
      const high = Math.max(prev, close) * 1.0015;
      const low = Math.min(prev, close) * 0.9985;
      synth.push({
        time: now - i * 60_000,
        open: prev,
        high,
        low,
        close,
        volume: 100
      });
      prev = close;
    }
    return synth;
  }

  type BotExchangeSignalStrength = 'FAIBLE' | 'MOYEN' | 'FORT';

  function assertBotExchangeSpotOnly(params: {
    executionMode?: unknown;
    category?: unknown;
    forbidConversion?: unknown;
    orderTypeTag?: unknown;
  }): { ok: true } | { ok: false; error: string } {
    const mode = String(params.executionMode || 'SPOT_ONLY').toUpperCase().trim();
    const cat = String(params.category || 'spot').toLowerCase().trim();
    const tag = String(params.orderTypeTag || 'spot').toLowerCase().trim();
    const forbid = params.forbidConversion !== false;
    const forbiddenPattern = /convert|conversion|swap|futures|linear|inverse|perpetual|perp|margin/i;

    if (
      !forbid ||
      mode !== 'SPOT_ONLY' ||
      cat !== 'spot' ||
      forbiddenPattern.test(mode) ||
      forbiddenPattern.test(cat) ||
      forbiddenPattern.test(tag)
    ) {
      return {
        ok: false,
        error: 'Conversion interdite - Spot uniquement'
      };
    }
    return { ok: true };
  }

  function analyzeExchangeCandles(
    candles: BotExchangeCandle[],
    change24hPct: number,
    turnover24h = 0,
    entryDropPct = -3,
    exitGainPct = 2
  ) {
    if (candles.length < 6) {
      return {
        lastPrice: 0,
        dropFromRecentHighPct: change24hPct,
        shortMomentumPct: 0,
        volumeRatio: 0,
        candleBullConfirm: false,
        volumeConfirm: false,
        isUnstable: true,
        isStabilizing: false,
        isFortEntry: false,
        isFortTarget: false,
        signalScore: 0,
        signalStrength: 'FAIBLE' as BotExchangeSignalStrength,
        reason: 'Bougies insuffisantes'
      };
    }

    const recent = candles.slice(-16);
    const last = recent[recent.length - 1];
    const prev = recent[recent.length - 2] || last;
    const prev3 = recent[Math.max(0, recent.length - 4)] || recent[0];
    const priorForVol = recent.slice(Math.max(0, recent.length - 11), recent.length - 1);
    const avgVol =
      priorForVol.length > 0
        ? priorForVol.reduce((acc, c) => acc + (Number(c.volume) || 0), 0) / priorForVol.length
        : Number(last.volume) || 0;
    const recentVol = Math.max(Number(last.volume) || 0, Number(prev.volume) || 0);
    const volumeRatio =
      avgVol > 0 ? Number((recentVol / avgVol).toFixed(2)) : recentVol > 0 ? 1 : 0;

    const recentHigh = Math.max(...recent.map(c => c.high));
    const klineDropFromHigh =
      recentHigh > 0 ? ((last.close - recentHigh) / recentHigh) * 100 : 0;
    const dropFromRecentHighPct =
      change24hPct < 0 ? Math.min(klineDropFromHigh, change24hPct) : klineDropFromHigh;
    const shortMomentumPct =
      prev3.close > 0 ? ((last.close - prev3.close) / prev3.close) * 100 : 0;

    const lowerWick = Math.max(0, Math.min(last.open, last.close) - last.low);
    const upperWick = Math.max(0, last.high - Math.max(last.open, last.close));
    const candleBullConfirm =
      (last.close > last.open && last.close >= prev.close) ||
      (lowerWick > upperWick * 1.35 && last.close >= prev.low && last.close >= last.open * 0.999);

    const hasRealLiquidity = turnover24h <= 0 ? volumeRatio >= 1.25 : turnover24h >= 50_000;
    const volumeConfirm = recentVol > 0 && volumeRatio >= 1.15 && hasRealLiquidity;

    const isFallingKnife =
      last.close < last.open && last.close < prev.close && prev.close < prev3.close;
    const stepDropPct = prev.close > 0 ? ((last.close - prev.close) / prev.close) * 100 : 0;
    const isUnstable =
      isFallingKnife ||
      stepDropPct < -0.4 ||
      (!candleBullConfirm && shortMomentumPct < -0.25) ||
      volumeRatio < 0.75;

    const isStabilizing = candleBullConfirm && !isUnstable;
    const isFortEntry =
      last.close > 0 &&
      dropFromRecentHighPct <= entryDropPct &&
      candleBullConfirm &&
      volumeConfirm &&
      !isUnstable;

    const isFortTarget =
      last.close > 0 &&
      !isUnstable &&
      candleBullConfirm &&
      volumeConfirm &&
      (dropFromRecentHighPct <= entryDropPct ||
        shortMomentumPct >= Math.max(0.45, exitGainPct * 0.35) ||
        change24hPct >= exitGainPct);

    let signalScore = 0;
    if (dropFromRecentHighPct <= entryDropPct) signalScore += 35;
    else if (dropFromRecentHighPct <= entryDropPct * 0.6) signalScore += 18;
    if (candleBullConfirm) signalScore += 28;
    if (volumeConfirm) signalScore += 27;
    if (!isUnstable) signalScore += 10;
    if (isUnstable) signalScore = Math.max(0, signalScore - 45);
    signalScore = Math.min(100, Math.max(0, signalScore));

    let signalStrength: BotExchangeSignalStrength = 'FAIBLE';
    if (isFortEntry || (isFortTarget && signalScore >= 75)) {
      signalStrength = 'FORT';
    } else if (!isUnstable && signalScore >= 45) {
      signalStrength = 'MOYEN';
    }

    const reason = isUnstable
      ? 'Signal instable'
      : !candleBullConfirm
      ? 'Bougie non confirmée'
      : !volumeConfirm
      ? 'Volume insuffisant'
      : dropFromRecentHighPct > entryDropPct
      ? `Attente baisse ${entryDropPct}%`
      : 'Signal FORT confirmé (bougie + volume)';

    return {
      lastPrice: last.close,
      dropFromRecentHighPct: Number(dropFromRecentHighPct.toFixed(2)),
      shortMomentumPct: Number(shortMomentumPct.toFixed(2)),
      volumeRatio,
      candleBullConfirm,
      volumeConfirm,
      isUnstable,
      isStabilizing,
      isFortEntry,
      isFortTarget,
      signalScore,
      signalStrength,
      reason
    };
  }

  app.get('/api/bot-exchange/pairs', requireAuth, requireVerified, async (_req: AuthedRequest, res: Response) => {
    try {
      const data = await fetchAllBybitSpotPairsForExchange();
      res.json({
        ok: true,
        source: data.source,
        count: data.pairs.length,
        pairs: data.pairs,
        updatedAt: new Date().toISOString()
      });
    } catch (err) {
      res.status(503).json({
        error: err instanceof Error ? err.message : 'Erreur chargement paires Bybit Spot.'
      });
    }
  });

  function resolveBybitReadOnlyCredentials(): { apiKey: string; secret: string } {
    const roKey = stripWrappingQuotes(
      process.env.BYBIT_READONLY_API_KEY || process.env.BYBIT_READ_ONLY_API_KEY
    ).trim();
    const roSecret = stripWrappingQuotes(
      process.env.BYBIT_READONLY_API_SECRET || process.env.BYBIT_READ_ONLY_API_SECRET
    ).trim();
    if (roKey && roSecret) {
      return { apiKey: roKey, secret: roSecret };
    }
    const creds = resolveSponsorCredentials('bybit');
    return { apiKey: creds.apiKey, secret: creds.secret };
  }

  async function fetchBybitSpotWalletCoinsReadOnly(pairsList: BotExchangePairRow[]): Promise<{
    hasKey: boolean;
    connected: boolean;
    accountType: 'SPOT' | 'UNIFIED';
    usdtBalance: number;
    coins: Array<{ coin: string; qty: number; usdtValue: number }>;
    error: string | null;
  }> {
    const creds = resolveBybitReadOnlyCredentials();
    if (!creds.apiKey || !creds.secret) {
      return {
        hasKey: false,
        connected: false,
        accountType: 'SPOT',
        usdtBalance: 0,
        coins: [],
        error: null
      };
    }

    const priceLookup = new Map<string, number>();
    for (const p of pairsList) {
      if (p.symbol && p.price > 0) priceLookup.set(p.symbol.toUpperCase(), p.price);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 7000);
    try {
      const domains = ['https://api.bybit.com', 'https://api.bytick.com'];
      let lastErr: string | null = null;

      for (const baseUrl of domains) {
        let serverTs = Date.now().toString();
        try {
          const tRes = await fetch(`${baseUrl}/v5/market/time`, {
            headers: { Accept: 'application/json', 'User-Agent': 'SalomaTradingPlatform/1.0' },
            signal: controller.signal
          });
          const tJson = (await tRes.json().catch(() => null)) as {
            retCode?: number;
            time?: number;
            result?: { timeSecond?: string };
          } | null;
          if (tJson?.retCode === 0) {
            if (typeof tJson.time === 'number' && tJson.time > 0) serverTs = String(tJson.time);
            else if (tJson.result?.timeSecond) serverTs = String(Number(tJson.result.timeSecond) * 1000);
          }
        } catch {
          // fallback local timestamp
        }

        const queryAccount = async (accountType: 'SPOT' | 'UNIFIED') => {
          const ts = serverTs || String(Date.now());
          const recvWindow = '10000';
          const qs = `accountType=${accountType}`;
          const prehash = `${ts}${creds.apiKey}${recvWindow}${qs}`;
          const sign = crypto.createHmac('sha256', creds.secret).update(prehash).digest('hex');
          const r = await fetch(`${baseUrl}/v5/account/wallet-balance?${qs}`, {
            method: 'GET',
            headers: {
              'X-BAPI-API-KEY': creds.apiKey,
              'X-BAPI-SIGN': sign,
              'X-BAPI-TIMESTAMP': ts,
              'X-BAPI-RECV-WINDOW': recvWindow,
              Accept: 'application/json',
              'User-Agent': 'SalomaTradingPlatform/1.0'
            },
            signal: controller.signal
          });
          const data = (await r.json().catch(() => null)) as {
            retCode?: number;
            retMsg?: string;
            result?: {
              list?: Array<{
                coin?: Array<{
                  coin?: string;
                  walletBalance?: string;
                  equity?: string;
                  free?: string;
                  usdValue?: string;
                }>;
              }>;
            };
          } | null;
          return { ok: r.ok, data, accountType };
        };

        try {
          let attempt = await queryAccount('SPOT');
          const spotCoinCount = (attempt.data?.result?.list || []).reduce(
            (n, acc) => n + (acc.coin || []).filter(c => (Number(c.walletBalance || c.equity || c.free || 0) || 0) > 0).length,
            0
          );
          if (!attempt.ok || attempt.data?.retCode !== 0 || spotCoinCount === 0) {
            const unifiedAttempt = await queryAccount('UNIFIED');
            if (unifiedAttempt.ok && unifiedAttempt.data?.retCode === 0) {
              attempt = unifiedAttempt;
            }
          }

          if (attempt.ok && attempt.data?.retCode === 0) {
            let usdtTotal = 0;
            const coinRows: Array<{ coin: string; qty: number; usdtValue: number }> = [];
            for (const acc of attempt.data.result?.list || []) {
              for (const c of acc.coin || []) {
                const sym = String(c.coin || '').toUpperCase().trim();
                const qty = Number(c.walletBalance || c.equity || c.free || 0) || 0;
                if (!sym || qty <= 0) continue;
                const unitPrice = sym === 'USDT' ? 1 : priceLookup.get(sym) || getSalomaPriceUsd(sym) || 0;
                const apiUsd = Number(c.usdValue || 0) || 0;
                const usdtValue = Number((apiUsd > 0 ? apiUsd : qty * unitPrice).toFixed(4));
                if (sym === 'USDT') {
                  usdtTotal += qty;
                }
                coinRows.push({
                  coin: sym,
                  qty: Number(qty.toFixed(8)),
                  usdtValue
                });
              }
            }
            coinRows.sort((a, b) => b.usdtValue - a.usdtValue);
            return {
              hasKey: true,
              connected: true,
              accountType: attempt.accountType,
              usdtBalance: Number(usdtTotal.toFixed(4)),
              coins: coinRows,
              error: null
            };
          }
          if (attempt.data?.retMsg) {
            lastErr = `Bybit (${attempt.data.retCode ?? ''}): ${attempt.data.retMsg}`;
          }
        } catch (e) {
          lastErr = e instanceof Error ? e.message : 'Erreur lecture Bybit Spot';
        }
      }

      return {
        hasKey: true,
        connected: false,
        accountType: 'SPOT',
        usdtBalance: 0,
        coins: [],
        error: lastErr || 'Impossible de lire le solde Bybit Spot.'
      };
    } finally {
      clearTimeout(timer);
    }
  }

  type BybitSpotSingleInstrumentRule = {
    symbol: string;
    pair: string;
    minOrderAmt: number;
    maxOrderAmt: number;
    minNotional: number;
    minInvestUsdt: number;
    minQty: number;
    maxQty: number;
    qtyStep: string;
    tickSize: string;
    quotePrecision: string;
    fetchedAt: string;
  };

  const singleSpotInstrumentCache = new Map<
    string,
    { ts: number; rule: BybitSpotSingleInstrumentRule }
  >();

  function countDecimalsFromStepStrServer(stepStr?: string): number {
    const s = String(stepStr || '').trim();
    if (!s) return 0;
    if (s.includes('e-') || s.includes('E-')) {
      const exp = parseInt(s.split(/e-/i)[1] || '0', 10);
      return Number.isFinite(exp) && exp >= 0 ? Math.min(10, exp) : 0;
    }
    const dotIdx = s.indexOf('.');
    if (dotIdx === -1) return 0;
    const trimmed = s.slice(dotIdx + 1).replace(/0+$/, '');
    return Math.min(10, trimmed.length);
  }

  function formatFixedStepNoSciServer(val: number, dec: number): string {
    if (!Number.isFinite(val) || val <= 0) return '0';
    const fixed = val.toFixed(Math.max(0, Math.min(10, dec)));
    return fixed.replace(/(\.\d*?[1-9])0+$/, '$1').replace(/\.0+$/, '') || '0';
  }

  function floorToBybitStepServer(val: number, stepStr?: string, fallbackDecimals = 8): string {
    if (!Number.isFinite(val) || val <= 0) return '0';
    const step = parseFloat(String(stepStr || ''));
    if (Number.isFinite(step) && step > 0) {
      const dec = countDecimalsFromStepStrServer(stepStr);
      const floored = Math.floor(val / step + 1e-9) * step;
      if (floored <= 0) return '0';
      return formatFixedStepNoSciServer(floored, dec);
    }
    return formatFixedStepNoSciServer(val, fallbackDecimals);
  }

  function ceilToBybitStepServer(val: number, stepStr?: string, fallbackDecimals = 8): string {
    if (!Number.isFinite(val) || val <= 0) return '0';
    const step = parseFloat(String(stepStr || ''));
    if (Number.isFinite(step) && step > 0) {
      const dec = countDecimalsFromStepStrServer(stepStr);
      const ceiled = Math.ceil(val / step - 1e-12) * step;
      if (ceiled <= 0) return '0';
      return formatFixedStepNoSciServer(ceiled, dec);
    }
    return formatFixedStepNoSciServer(val, fallbackDecimals);
  }

  function roundPriceToBybitTickServer(price: number, tickSizeStr?: string): number {
    if (!Number.isFinite(price) || price <= 0) return 0;
    const tick = parseFloat(String(tickSizeStr || ''));
    if (Number.isFinite(tick) && tick > 0) {
      const dec = countDecimalsFromStepStrServer(tickSizeStr);
      return Number((Math.round(price / tick) * tick).toFixed(dec));
    }
    return price;
  }

  async function fetchBybitSpotInstrumentRule(
    baseSymRaw: string,
    livePrice = 0
  ): Promise<BybitSpotSingleInstrumentRule | null> {
    const baseSym = String(baseSymRaw || '')
      .toUpperCase()
      .replace(/\/USDT$/i, '')
      .replace(/USDT$/i, '')
      .trim();
    if (!baseSym || baseSym === 'USDT') return null;

    const effectivePrice =
      livePrice > 0 ? livePrice : bybitSpotPriceFallbackMap.get(baseSym) || getSalomaPriceUsd(baseSym) || 0;

    const bybitSym = `${baseSym}USDT`;
    const now = Date.now();
    const cached = singleSpotInstrumentCache.get(bybitSym);
    if (cached && now - cached.ts < 8000) {
      const baseCached = cached.rule;
      if (effectivePrice > 0 && baseCached.minQty > 0) {
        const dynMin = Math.max(baseCached.minOrderAmt, baseCached.minQty * effectivePrice);
        if (dynMin > baseCached.minNotional) {
          const minNotional = Number(dynMin.toFixed(4));
          return {
            ...baseCached,
            minNotional,
            minInvestUsdt: Number(minNotional.toFixed(2))
          };
        }
      }
      return baseCached;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5500);
    try {
      const domains = ['https://api.bybit.com', 'https://api.bytick.com'];
      for (const baseUrl of domains) {
        try {
          const url = `${baseUrl}/v5/market/instruments-info?category=spot&symbol=${encodeURIComponent(bybitSym)}`;
          const r = await fetch(url, {
            headers: { Accept: 'application/json', 'User-Agent': 'SalomaTradingPlatform/1.0' },
            signal: controller.signal
          });
          if (!r.ok) continue;
          const data = (await r.json()) as {
            retCode?: number;
            result?: {
              list?: Array<{
                symbol?: string;
                baseCoin?: string;
                quoteCoin?: string;
                lotSizeFilter?: {
                  basePrecision?: string;
                  quotePrecision?: string;
                  qtyStep?: string;
                  minOrderQty?: string;
                  maxOrderQty?: string;
                  minOrderAmt?: string;
                  maxOrderAmt?: string;
                };
                priceFilter?: {
                  tickSize?: string;
                };
              }>;
            };
          };
          const item = data?.retCode === 0 ? data?.result?.list?.[0] : null;
          if (!item) continue;

          const lot = item.lotSizeFilter || {};
          const priceF = item.priceFilter || {};
          const minOrderAmt = parseFloat(lot.minOrderAmt || '0') || 0;
          const maxOrderAmt = parseFloat(lot.maxOrderAmt || '0') || 0;
          const minQty = parseFloat(lot.minOrderQty || '0') || 0;
          const maxQty = parseFloat(lot.maxOrderQty || '0') || 0;
          const qtyStep = String(lot.qtyStep || lot.basePrecision || '0.0001').trim() || '0.0001';
          const quotePrecision = String(lot.quotePrecision || '0.01').trim() || '0.01';
          const tickSize = String(priceF.tickSize || '0.0001').trim() || '0.0001';
          const minQtyNotional = minQty > 0 && effectivePrice > 0 ? minQty * effectivePrice : 0;
          const rawMinNotional = Math.max(minOrderAmt, minQtyNotional);
          const minNotional = Number((rawMinNotional > 0 ? rawMinNotional : 1).toFixed(4));
          const minInvestUsdt = Number(minNotional.toFixed(2));

          const rule: BybitSpotSingleInstrumentRule = {
            symbol: bybitSym,
            pair: `${baseSym}/USDT`,
            minOrderAmt: Number(minOrderAmt.toFixed(4)),
            maxOrderAmt: Number(maxOrderAmt.toFixed(4)),
            minNotional,
            minInvestUsdt,
            minQty,
            maxQty,
            qtyStep,
            tickSize,
            quotePrecision,
            fetchedAt: new Date().toISOString()
          };
          singleSpotInstrumentCache.set(bybitSym, { ts: now, rule });
          return rule;
        } catch {
          // try mirror domain
        }
      }
      if (cached?.rule) return cached.rule;
      return {
        symbol: bybitSym,
        pair: `${baseSym}/USDT`,
        minOrderAmt: 1,
        maxOrderAmt: 0,
        minNotional: 1,
        minInvestUsdt: 1,
        minQty: 0,
        maxQty: 0,
        qtyStep: '0.0001',
        tickSize: '0.0001',
        quotePrecision: '0.01',
        fetchedAt: new Date().toISOString()
      };
    } finally {
      clearTimeout(timer);
    }
  }

  app.get('/api/spot/bybit-instrument-info', requireAuth, requireVerified, async (req: AuthedRequest, res: Response) => {
    try {
      const requestedSym = String(req.query.symbol || 'BTC')
        .toUpperCase()
        .replace(/\/USDT$/i, '')
        .trim();
      const livePrice = getSalomaPriceUsd(requestedSym) || 0;
      const rule = await fetchBybitSpotInstrumentRule(requestedSym, livePrice);
      res.json({ ok: Boolean(rule), rule });
    } catch (err) {
      res.status(503).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Erreur lecture règles Bybit Spot.'
      });
    }
  });

  app.get('/api/spot/live-tick', (req: Request, res: Response) => {
    const requestedSym = String(req.query.symbol || 'BTC')
      .toUpperCase()
      .replace(/\/USDT$/i, '')
      .replace(/USDT$/i, '')
      .trim();
    if (requestedSym && requestedSym !== 'USDT') {
      ensureBybitSpotSymbolSubscribed(requestedSym);
    }
    res.setHeader('Cache-Control', 'no-store');
    const payload = buildSpotLiveTickPayload(requestedSym || 'BTC');
    res.json({
      ok: payload.price > 0,
      ...payload
    });
  });

  app.get('/api/spot/bybit-wallet-and-pairs', requireAuth, requireVerified, async (req: AuthedRequest, res: Response) => {
    try {
      const requestedSym = String(req.query.symbol || 'BTC')
        .toUpperCase()
        .replace(/\/USDT$/i, '')
        .trim();
      const isLight = String(req.query.light || '') === '1';
      if (requestedSym && requestedSym !== 'USDT') {
        ensureBybitSpotSymbolSubscribed(requestedSym);
      }
      const market = await fetchAllBybitSpotPairsForExchange();
      const selectedPair = requestedSym
        ? market.pairs.find(p => p.symbol === requestedSym) || null
        : null;
      const livePrice = selectedPair?.price || getSalomaPriceUsd(requestedSym) || 0;
      const [wallet, instrumentRule] = await Promise.all([
        fetchBybitSpotWalletCoinsReadOnly(market.pairs),
        fetchBybitSpotInstrumentRule(requestedSym, livePrice)
      ]);

      const tradingCreds = resolveSponsorCredentials('bybit');
      const hasTradingKey = Boolean(tradingCreds.apiKey && tradingCreds.secret);

      res.json({
        ok: true,
        source: market.source,
        pairsCount: market.pairs.length,
        pairs: isLight ? [] : market.pairs,
        selectedPair,
        instrumentRule,
        wallet: {
          ...wallet,
          hasTradingKey
        },
        updatedAt: new Date().toISOString()
      });
    } catch (err) {
      res.status(503).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Erreur chargement Bybit Spot.'
      });
    }
  });

  async function executeRealBybitSpotCycleOrder(params: {
    symbol: string;
    side: 'Buy' | 'Sell';
    qtyStr: string;
    marketUnit: 'quoteCoin' | 'baseCoin';
  }): Promise<{
    ok: boolean;
    orderId?: string;
    retCode?: number;
    retMsg?: string;
    error?: string;
  }> {
    const creds = resolveSponsorCredentials('bybit');
    if (!creds.apiKey || !creds.secret) {
      return {
        ok: false,
        error: 'Clés API Bybit requises (mode réel uniquement, aucune simulation).'
      };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 9000);
    try {
      const domains = ['https://api.bybit.com', 'https://api.bytick.com'];
      const recvWindow = '10000';
      let lastErr = 'Erreur ordre Bybit Spot.';
      let lastCode: number | undefined;
      let lastMsg: string | undefined;

      for (const baseUrl of domains) {
        try {
          let ts = String(Date.now());
          try {
            const tRes = await fetch(`${baseUrl}/v5/market/time`, {
              headers: { Accept: 'application/json', 'User-Agent': 'SalomaTradingPlatform/1.0' },
              signal: controller.signal
            });
            const tJson = (await tRes.json().catch(() => null)) as {
              retCode?: number;
              time?: number;
              result?: { timeSecond?: string };
            } | null;
            if (tJson?.retCode === 0) {
              if (typeof tJson.time === 'number' && tJson.time > 0) ts = String(tJson.time);
              else if (tJson.result?.timeSecond) ts = String(Number(tJson.result.timeSecond) * 1000);
            }
          } catch {
            // fallback local clock
          }

          const payload = {
            category: 'spot',
            symbol: params.symbol,
            side: params.side,
            orderType: 'Market',
            qty: params.qtyStr,
            marketUnit: params.marketUnit
          };
          const rawBody = JSON.stringify(payload);
          const sign = crypto
            .createHmac('sha256', creds.secret)
            .update(`${ts}${creds.apiKey}${recvWindow}${rawBody}`)
            .digest('hex');

          const r = await fetch(`${baseUrl}/v5/order/create`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Accept: 'application/json',
              'User-Agent': 'SalomaTradingPlatform/1.0',
              'X-BAPI-API-KEY': creds.apiKey,
              'X-BAPI-TIMESTAMP': ts,
              'X-BAPI-RECV-WINDOW': recvWindow,
              'X-BAPI-SIGN': sign
            },
            body: rawBody,
            signal: controller.signal
          });
          const data = (await r.json().catch(() => null)) as {
            retCode?: number;
            retMsg?: string;
            result?: { orderId?: string };
          } | null;

          if (r.ok && data?.retCode === 0 && data?.result?.orderId) {
            return {
              ok: true,
              orderId: String(data.result.orderId)
            };
          }

          lastCode = typeof data?.retCode === 'number' ? data.retCode : undefined;
          lastMsg = data?.retMsg ? String(data.retMsg) : `HTTP ${r.status}`;
          lastErr = `Bybit${lastCode !== undefined ? ` [${lastCode}]` : ''}: ${lastMsg}`;
          if (data) break;
        } catch (err) {
          lastErr = err instanceof Error ? err.message : 'Erreur réseau Bybit Spot.';
        }
      }

      return {
        ok: false,
        retCode: lastCode,
        retMsg: lastMsg,
        error: lastErr
      };
    } finally {
      clearTimeout(timer);
    }
  }

  app.post('/api/spot/cycle-auto-spread/run', requireAuth, requireVerified, async (req: AuthedRequest, res: Response) => {
    try {
      const spotOnlyGuard = assertBotExchangeSpotOnly({
        executionMode: 'SPOT_ONLY',
        category: 'spot',
        forbidConversion: true,
        orderTypeTag: 'bybit_spot_cycle_spread'
      });
      if (!spotOnlyGuard.ok) {
        res.status(403).json({ ok: false, error: spotOnlyGuard.error });
        return;
      }

      const coinA = String(req.body?.coinA || 'PEPE')
        .toUpperCase()
        .replace(/\/USDT$/i, '')
        .trim();
      const coinB = String(req.body?.coinB || 'ELSA')
        .toUpperCase()
        .replace(/\/USDT$/i, '')
        .trim();
      const investPct = Math.min(100, Math.max(10, Number(req.body?.investPct ?? 100) || 100));

      if (!coinA || !coinB || coinA === coinB || coinA === 'USDT' || coinB === 'USDT') {
        res.status(400).json({
          ok: false,
          error: 'Choisissez deux paires valides et différentes (ex: Coin A = PEPE, Coin B = ELSA).'
        });
        return;
      }

      const creds = resolveSponsorCredentials('bybit');
      if (!creds.apiKey || !creds.secret) {
        res.status(400).json({
          ok: false,
          noSimulation: true,
          error: 'Connecte ta clé API Bybit pour trader en réel. Pas de simulation.'
        });
        return;
      }

      const [market, balBefore, bookA, bookB] = await Promise.all([
        fetchAllBybitSpotPairsForExchange(),
        resolveBybitSpotBalanceForBotExchange(),
        fetchDetailedBybitSpotOrderbook(coinA),
        fetchDetailedBybitSpotOrderbook(coinB)
      ]);

      if (!balBefore.connected) {
        res.status(400).json({
          ok: false,
          noSimulation: true,
          error: balBefore.error || 'Bybit Spot déconnecté. Impossible d’exécuter un ordre réel.'
        });
        return;
      }

      const tickerA = market.pairs.find(p => p.symbol === coinA);
      const tickerB = market.pairs.find(p => p.symbol === coinB);
      const askPriceA = bookA?.bestAsk || bookA?.midPrice || tickerA?.price || 0;
      const bidPriceA = bookA?.bestBid || bookA?.midPrice || tickerA?.price || 0;
      const askPriceB = bookB?.bestAsk || bookB?.midPrice || tickerB?.price || 0;
      const bidPriceB = bookB?.bestBid || bookB?.midPrice || tickerB?.price || 0;
      if (askPriceA <= 0 || askPriceB <= 0) {
        res.status(503).json({
          ok: false,
          error: `Prix réel Bybit introuvable pour ${coinA} ou ${coinB}.`
        });
        return;
      }

      const [ruleA, ruleB] = await Promise.all([
        fetchBybitSpotInstrumentRule(coinA, askPriceA),
        fetchBybitSpotInstrumentRule(coinB, askPriceB)
      ]);

      if (!ruleA || !ruleB) {
        res.status(503).json({
          ok: false,
          error: `Impossible de lire le Min Réel Bybit via API pour ${coinA} ou ${coinB}.`
        });
        return;
      }

      const minRealA = ruleA.minNotional;
      const minRealB = ruleB.minNotional;
      const minCycleUsdt = Math.max(minRealA, minRealB);

      const pctA = Number((tickerA?.change24hPct ?? 0).toFixed(2));
      const pctB = Number((tickerB?.change24hPct ?? 0).toFixed(2));

      if (pctA >= 0 || pctB <= 0) {
        const rawSpread = Number((Math.abs(pctA) + Math.max(0, pctB)).toFixed(2));
        res.json({
          ok: false,
          waiting: true,
          spreadBlocked: true,
          coinA,
          coinB,
          pctA,
          pctB,
          spreadPct: rawSpread,
          usdtBalance: balBefore.usdtBalance,
          message: `Attente signal Spread: ${coinA} (${pctA >= 0 ? '+' : ''}${pctA.toFixed(2)}%) doit être négatif et ${coinB} (${pctB >= 0 ? '+' : ''}${pctB.toFixed(2)}%) positif.`
        });
        return;
      }

      const spreadPct = Number((Math.abs(pctA) + pctB).toFixed(2));
      if (spreadPct < 1.0) {
        res.json({
          ok: false,
          waiting: true,
          spreadBlocked: true,
          coinA,
          coinB,
          pctA,
          pctB,
          spreadPct,
          usdtBalance: balBefore.usdtBalance,
          message: `Spread trop petit: ${pctA.toFixed(2)}% + ${pctB.toFixed(2)}% = ${spreadPct.toFixed(2)}%. Pas rentable avec frais. Attente meilleur spread.`
        });
        return;
      }

      const usdtBefore = Number(balBefore.usdtBalance || 0);
      if (usdtBefore < minCycleUsdt) {
        res.status(400).json({
          ok: false,
          anti170140Blocked: true,
          usdtBalance: usdtBefore,
          minRealUsdt: minCycleUsdt,
          error: `Solde insuffisant, il faut ${minCycleUsdt.toFixed(2)} USDT pour ce coin`
        });
        return;
      }

      const orderUsdt = Number(((usdtBefore * investPct) / 100).toFixed(4));
      if (orderUsdt < minCycleUsdt) {
        res.status(400).json({
          ok: false,
          anti170140Blocked: true,
          usdtBalance: usdtBefore,
          minRealUsdt: minCycleUsdt,
          error: `Montant (${orderUsdt.toFixed(2)} USDT) < Min Réel Bybit: ${minCycleUsdt.toFixed(2)} USDT.`
        });
        return;
      }

      const stepA = ruleA.qtyStep || '0.0001';
      const stepB = ruleB.qtyStep || '0.0001';
      const quoteStepA = ruleA.quotePrecision || '0.01';
      const quoteStepB = ruleB.quotePrecision || '0.01';
      const orderIds: string[] = [];
      const steps: string[] = [];
      const dustNotes: string[] = [];

      // 1) BUY A (USDT -> A) : Qté = ceil(Montant / Prix) avec Min Réel Bybit
      let qtyACeilStr = ceilToBybitStepServer(orderUsdt / askPriceA, stepA, 8);
      if (Number(qtyACeilStr) * askPriceA < minRealA) {
        qtyACeilStr = ceilToBybitStepServer(minRealA / askPriceA, stepA, 8);
      }
      const buyACost = Number(qtyACeilStr) * askPriceA;
      const useBaseForBuyA = buyACost >= minRealA && buyACost <= usdtBefore;
      const buyAQuoteStr = ceilToBybitStepServer(Math.max(minRealA, orderUsdt), quoteStepA, 2);
      const buyAQtyStr = useBaseForBuyA
        ? qtyACeilStr
        : Number(buyAQuoteStr) <= usdtBefore
        ? buyAQuoteStr
        : floorToBybitStepServer(usdtBefore, quoteStepA, 2);

      if (useBaseForBuyA ? Number(buyAQtyStr) * askPriceA < minRealA : Number(buyAQtyStr) < minRealA) {
        res.status(400).json({
          ok: false,
          anti170140Blocked: true,
          error: `Solde insuffisant, il faut ${minRealA.toFixed(2)} USDT pour ce coin`
        });
        return;
      }

      const buyARes = await executeRealBybitSpotCycleOrder({
        symbol: `${coinA}USDT`,
        side: 'Buy',
        qtyStr: buyAQtyStr,
        marketUnit: useBaseForBuyA ? 'baseCoin' : 'quoteCoin'
      });
      if (!buyARes.ok || !buyARes.orderId) {
        res.status(400).json({
          ok: false,
          usdtBalance: usdtBefore,
          error: buyARes.error || `Échec BUY ${coinA}/USDT sur Bybit.`
        });
        return;
      }
      orderIds.push(buyARes.orderId);
      steps.push(`BUY ${coinA} OK (${buyARes.orderId})`);

      // 2) ÉCHANGE IMMÉDIAT A -> B
      await new Promise(resolve => setTimeout(resolve, 250));
      const balA1 = await checkSponsorAssetBalance('bybit', coinA);
      const heldAQty = balA1.connected ? balA1.available : 0;

      let exchangedDirect = false;
      const directCross = bybitSpotDirectCrossPairsCache?.map.get(`${coinA}/${coinB}`);
      if (directCross && heldAQty > 0 && heldAQty * bidPriceA >= minRealA) {
        const directBook = await fetchRealBybitOrderbook(coinA, coinB, askPriceB);
        if (directBook && directBook.isRealLiquid && directBook.spreadPct <= 0.6) {
          const directQtyStr = floorToBybitStepServer(heldAQty, stepA, 8);
          if (Number(directQtyStr) * bidPriceA >= minRealA) {
            const directRes = await executeRealBybitSpotCycleOrder({
              symbol: directCross.bybitSymbol,
              side: 'Sell',
              qtyStr: directQtyStr,
              marketUnit: 'baseCoin'
            });
            if (directRes.ok && directRes.orderId) {
              orderIds.push(directRes.orderId);
              steps.push(`ÉCHANGE DIRECT ${coinA}->${coinB} OK (${directRes.orderId})`);
              exchangedDirect = true;
            }
          }
        }
      }

      if (!exchangedDirect) {
        if (heldAQty > 0 && heldAQty * bidPriceA >= minRealA) {
          let sellQtyAStr = floorToBybitStepServer(heldAQty, stepA, 8);
          if (Number(sellQtyAStr) * bidPriceA < minRealA) {
            const ceilMinA = ceilToBybitStepServer(minRealA / bidPriceA, stepA, 8);
            if (Number(ceilMinA) <= heldAQty) sellQtyAStr = ceilMinA;
          }
          if (Number(sellQtyAStr) * bidPriceA >= minRealA) {
            const sellARes = await executeRealBybitSpotCycleOrder({
              symbol: `${coinA}USDT`,
              side: 'Sell',
              qtyStr: sellQtyAStr,
              marketUnit: 'baseCoin'
            });
            if (!sellARes.ok || !sellARes.orderId) {
              res.status(400).json({
                ok: false,
                orderIds,
                error: sellARes.error || `BUY ${coinA} OK, mais échec échange SELL ${coinA}/USDT.`
              });
              return;
            }
            orderIds.push(sellARes.orderId);
            steps.push(`SELL ${coinA}->USDT OK (${sellARes.orderId})`);
          }
        }

        await new Promise(resolve => setTimeout(resolve, 250));
        const balMid = await resolveBybitSpotBalanceForBotExchange();
        const estProceedsA = heldAQty * bidPriceA;
        const rawBudgetB = Math.min(balMid.usdtBalance, Math.max(orderUsdt, estProceedsA));
        if (balMid.connected && rawBudgetB >= minRealB) {
          let qtyBCeilStr = ceilToBybitStepServer(rawBudgetB / askPriceB, stepB, 8);
          if (Number(qtyBCeilStr) * askPriceB < minRealB) {
            qtyBCeilStr = ceilToBybitStepServer(minRealB / askPriceB, stepB, 8);
          }
          const buyBCost = Number(qtyBCeilStr) * askPriceB;
          const useBaseForBuyB = buyBCost >= minRealB && buyBCost <= balMid.usdtBalance;
          const buyBQuoteStr = ceilToBybitStepServer(Math.max(minRealB, rawBudgetB), quoteStepB, 2);
          const buyBQtyStr = useBaseForBuyB
            ? qtyBCeilStr
            : Number(buyBQuoteStr) <= balMid.usdtBalance
            ? buyBQuoteStr
            : floorToBybitStepServer(balMid.usdtBalance, quoteStepB, 2);

          if (useBaseForBuyB ? Number(buyBQtyStr) * askPriceB >= minRealB : Number(buyBQtyStr) >= minRealB) {
            const buyBRes = await executeRealBybitSpotCycleOrder({
              symbol: `${coinB}USDT`,
              side: 'Buy',
              qtyStr: buyBQtyStr,
              marketUnit: useBaseForBuyB ? 'baseCoin' : 'quoteCoin'
            });
            if (!buyBRes.ok || !buyBRes.orderId) {
              res.status(400).json({
                ok: false,
                orderIds,
                error: buyBRes.error || `Échec BUY ${coinB}/USDT lors de l'échange A -> B.`
              });
              return;
            }
            orderIds.push(buyBRes.orderId);
            steps.push(`BUY ${coinB} OK (${buyBRes.orderId})`);
          }
        }
      }

      // 3) AB TO USDT : Vendre tout A restant -> USDT + Vendre tout B -> USDT, séparément
      await new Promise(resolve => setTimeout(resolve, 250));
      const [balA2, balB2] = await Promise.all([
        checkSponsorAssetBalance('bybit', coinA),
        checkSponsorAssetBalance('bybit', coinB)
      ]);
      const remQtyA = balA2.connected ? balA2.available : 0;
      const heldQtyB = balB2.connected ? balB2.available : 0;
      const abValueUsdt = Number((remQtyA * bidPriceA + heldQtyB * bidPriceB).toFixed(4));

      if (remQtyA > 0) {
        const remValA = remQtyA * bidPriceA;
        if (remValA >= minRealA) {
          let remSellAStr = floorToBybitStepServer(remQtyA, stepA, 8);
          if (Number(remSellAStr) * bidPriceA < minRealA) {
            const ceilRemA = ceilToBybitStepServer(minRealA / bidPriceA, stepA, 8);
            if (Number(ceilRemA) <= remQtyA) remSellAStr = ceilRemA;
          }
          if (Number(remSellAStr) * bidPriceA >= minRealA) {
            const remResA = await executeRealBybitSpotCycleOrder({
              symbol: `${coinA}USDT`,
              side: 'Sell',
              qtyStr: remSellAStr,
              marketUnit: 'baseCoin'
            });
            if (remResA.ok && remResA.orderId) {
              orderIds.push(remResA.orderId);
              steps.push(`AB->USDT (${coinA} restant) OK (${remResA.orderId})`);
            } else if (remResA.error) {
              dustNotes.push(`${coinA} restant: ${remResA.error}`);
            }
          }
        } else {
          dustNotes.push(`${coinA} restant (${remValA.toFixed(4)} USDT) < Min Réel Bybit ${minRealA.toFixed(2)} USDT`);
        }
      }

      if (heldQtyB > 0) {
        const valB = heldQtyB * bidPriceB;
        if (valB >= minRealB) {
          let sellBStr = floorToBybitStepServer(heldQtyB, stepB, 8);
          if (Number(sellBStr) * bidPriceB < minRealB) {
            const ceilB = ceilToBybitStepServer(minRealB / bidPriceB, stepB, 8);
            if (Number(ceilB) <= heldQtyB) sellBStr = ceilB;
          }
          if (Number(sellBStr) * bidPriceB >= minRealB) {
            const resB = await executeRealBybitSpotCycleOrder({
              symbol: `${coinB}USDT`,
              side: 'Sell',
              qtyStr: sellBStr,
              marketUnit: 'baseCoin'
            });
            if (!resB.ok || !resB.orderId) {
              res.status(400).json({
                ok: false,
                orderIds,
                error: resB.error || `Échec AB->USDT (${coinB}/USDT).`
              });
              return;
            }
            orderIds.push(resB.orderId);
            steps.push(`AB->USDT (${coinB}) OK (${resB.orderId})`);
          }
        } else {
          dustNotes.push(`${coinB} (${valB.toFixed(4)} USDT) < Min Réel Bybit ${minRealB.toFixed(2)} USDT`);
        }
      }

      await new Promise(resolve => setTimeout(resolve, 350));
      const balAfter = await resolveBybitSpotBalanceForBotExchange();
      const usdtAfter = Number(balAfter.usdtBalance || 0);
      const profitUsdt = Number((usdtAfter - usdtBefore).toFixed(6));
      const estimatedProfitUsdt = Number((orderUsdt * (spreadPct / 100) - orderUsdt * 0.003).toFixed(4));
      const balanceChanged = Math.abs(usdtAfter - usdtBefore) > 1e-6;
      const realBybitVerified = orderIds.length > 0 && balanceChanged;

      res.json({
        ok: true,
        coinA,
        coinB,
        pctA,
        pctB,
        spreadPct,
        orderUsdt,
        estimatedProfitUsdt,
        abValueUsdt,
        startUsdt: usdtBefore,
        endUsdt: usdtAfter,
        profitUsdt,
        orderIds,
        primaryOrderId: orderIds[0] || null,
        balanceChanged,
        realBybitVerified,
        steps,
        dustNotes
      });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Erreur Cycle Auto Spread.'
      });
    }
  });

  app.post('/api/spot/manual/buy', requireAuth, requireVerified, async (req: AuthedRequest, res: Response) => {
    try {
      const spotOnlyGuard = assertBotExchangeSpotOnly({
        executionMode: 'SPOT_ONLY',
        category: 'spot',
        forbidConversion: true,
        orderTypeTag: 'bybit_spot_manual_buy'
      });
      if (!spotOnlyGuard.ok) {
        res.status(403).json({ ok: false, error: spotOnlyGuard.error });
        return;
      }

      const creds = resolveSponsorCredentials('bybit');
      if (!creds.apiKey || !creds.secret) {
        res.status(400).json({
          ok: false,
          noSimulation: true,
          error: 'Connecte ta clé API Bybit pour trader en réel. Pas de simulation.'
        });
        return;
      }

      const sym = String(req.body?.symbol || 'BTC')
        .toUpperCase()
        .replace(/\/USDT$/i, '')
        .replace(/USDT$/i, '')
        .trim();
      if (!sym || sym === 'USDT') {
        res.status(400).json({ ok: false, error: 'Sélectionnez une paire valide (différente de USDT).' });
        return;
      }

      const requestedUsdtRaw = Number(req.body?.amountUsdt || 0);
      const investPctRaw = Number(req.body?.investPct || 0);

      const [market, balBefore, book, coinBalBefore] = await Promise.all([
        fetchAllBybitSpotPairsForExchange(),
        resolveBybitSpotBalanceForBotExchange(),
        fetchDetailedBybitSpotOrderbook(sym),
        checkSponsorAssetBalance('bybit', sym)
      ]);

      if (!balBefore.connected) {
        res.status(400).json({
          ok: false,
          noSimulation: true,
          error: 'Connecte ta clé API Bybit pour trader en réel. Pas de simulation.'
        });
        return;
      }

      const usdtBefore = Number(balBefore.usdtBalance || 0);
      const coinQtyBefore = coinBalBefore.connected ? Number(coinBalBefore.available || 0) : 0;
      const ticker = market.pairs.find(p => p.symbol.toUpperCase() === sym);
      const askPrice = book?.bestAsk || book?.midPrice || ticker?.price || getSalomaPriceUsd(sym) || 0;
      const bidPrice = book?.bestBid || book?.midPrice || ticker?.price || askPrice;
      const changePctNow = Number((ticker?.change24hPct ?? 0).toFixed(2));

      if (askPrice <= 0) {
        res.status(503).json({ ok: false, error: `Prix réel Bybit introuvable pour ${sym}/USDT.` });
        return;
      }

      const rule = await fetchBybitSpotInstrumentRule(sym, askPrice);
      if (!rule) {
        res.status(503).json({
          ok: false,
          error: `Impossible de lire le Min Réel Bybit via API pour ${sym}/USDT.`
        });
        return;
      }

      const minReal = rule.minNotional;
      if (usdtBefore < minReal) {
        res.status(400).json({
          ok: false,
          anti170140Blocked: true,
          usdtBalance: usdtBefore,
          minRealUsdt: minReal,
          error: `Solde insuffisant, il faut ${minReal.toFixed(2)} USDT pour ce coin`
        });
        return;
      }

      const orderUsdt =
        Number.isFinite(requestedUsdtRaw) && requestedUsdtRaw > 0
          ? Number(requestedUsdtRaw.toFixed(4))
          : investPctRaw > 0
          ? Number(((usdtBefore * Math.min(100, Math.max(10, investPctRaw))) / 100).toFixed(4))
          : 0;

      if (orderUsdt < minReal) {
        res.status(400).json({
          ok: false,
          anti170140Blocked: true,
          usdtBalance: usdtBefore,
          minRealUsdt: minReal,
          error: `Montant (${orderUsdt.toFixed(2)} USDT) < Min Réel Bybit: ${minReal.toFixed(2)} USDT.`
        });
        return;
      }

      if (usdtBefore < orderUsdt) {
        res.status(400).json({
          ok: false,
          usdtBalance: usdtBefore,
          error: `Solde Bybit Spot insuffisant : ${usdtBefore.toFixed(2)} USDT disponibles pour ${orderUsdt.toFixed(2)} USDT demandés.`
        });
        return;
      }

      const qtyStep = rule.qtyStep || '0.0001';
      const quoteStep = rule.quotePrecision || '0.01';
      let qtyCeilStr = ceilToBybitStepServer(orderUsdt / askPrice, qtyStep, 8);
      if (Number(qtyCeilStr) * askPrice < minReal) {
        qtyCeilStr = ceilToBybitStepServer(minReal / askPrice, qtyStep, 8);
      }

      const baseCost = Number(qtyCeilStr) * askPrice;
      const useBaseCoin = baseCost >= minReal && baseCost <= usdtBefore;
      let quoteQtyStr = ceilToBybitStepServer(Math.max(minReal, orderUsdt), quoteStep, 2);
      if (Number(quoteQtyStr) > usdtBefore) {
        quoteQtyStr = floorToBybitStepServer(usdtBefore, quoteStep, 2);
      }

      const finalQtyStr = useBaseCoin ? qtyCeilStr : quoteQtyStr;
      const finalNotional = useBaseCoin ? Number(finalQtyStr) * askPrice : Number(finalQtyStr);

      if (!finalQtyStr || Number(finalQtyStr) <= 0 || finalNotional < minReal) {
        res.status(400).json({
          ok: false,
          anti170140Blocked: true,
          minRealUsdt: minReal,
          error: `Solde insuffisant, il faut ${minReal.toFixed(2)} USDT pour ce coin`
        });
        return;
      }

      const orderRes = await executeRealBybitSpotCycleOrder({
        symbol: `${sym}USDT`,
        side: 'Buy',
        qtyStr: finalQtyStr,
        marketUnit: useBaseCoin ? 'baseCoin' : 'quoteCoin'
      });

      if (!orderRes.ok || !orderRes.orderId) {
        res.status(400).json({
          ok: false,
          usdtBalance: usdtBefore,
          retCode: orderRes.retCode,
          retMsg: orderRes.retMsg,
          error: orderRes.error || `Bybit a refusé BUY ${sym}/USDT.`
        });
        return;
      }

      await new Promise(resolve => setTimeout(resolve, 350));
      const [balAfter, coinBalAfter] = await Promise.all([
        resolveBybitSpotBalanceForBotExchange(),
        checkSponsorAssetBalance('bybit', sym)
      ]);
      const usdtAfter = Number(balAfter.usdtBalance || 0);
      const coinQtyAfter = coinBalAfter.connected ? Number(coinBalAfter.available || 0) : coinQtyBefore;
      const spentUsdt = Number(Math.max(0, usdtBefore - usdtAfter).toFixed(6));
      const gainedCoinQty = Number(Math.max(0, coinQtyAfter - coinQtyBefore).toFixed(8));
      const estCoinValueUsdt = gainedCoinQty * bidPrice;
      const resultUsdt =
        spentUsdt > 0 && estCoinValueUsdt > 0
          ? Number((estCoinValueUsdt - spentUsdt).toFixed(4))
          : Number((usdtAfter - usdtBefore).toFixed(4));

      res.json({
        ok: true,
        action: 'BUY',
        symbol: sym,
        pair: `${sym}/USDT`,
        price: askPrice,
        changePctNow,
        minRealUsdt: minReal,
        amountUsdt: spentUsdt > 0 ? Number(spentUsdt.toFixed(4)) : orderUsdt,
        executedQty: gainedCoinQty > 0 ? gainedCoinQty : useBaseCoin ? Number(finalQtyStr) : Number((orderUsdt / askPrice).toFixed(8)),
        orderId: orderRes.orderId,
        startUsdt: usdtBefore,
        endUsdt: usdtAfter,
        resultUsdt,
        verifiedAt: new Date().toISOString()
      });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Erreur BUY Spot réel Bybit.'
      });
    }
  });

  app.post('/api/spot/manual/sell', requireAuth, requireVerified, async (req: AuthedRequest, res: Response) => {
    try {
      const spotOnlyGuard = assertBotExchangeSpotOnly({
        executionMode: 'SPOT_ONLY',
        category: 'spot',
        forbidConversion: true,
        orderTypeTag: 'bybit_spot_manual_sell'
      });
      if (!spotOnlyGuard.ok) {
        res.status(403).json({ ok: false, error: spotOnlyGuard.error });
        return;
      }

      const creds = resolveSponsorCredentials('bybit');
      if (!creds.apiKey || !creds.secret) {
        res.status(400).json({
          ok: false,
          noSimulation: true,
          error: 'Connecte ta clé API Bybit pour trader en réel. Pas de simulation.'
        });
        return;
      }

      const sym = String(req.body?.symbol || 'BTC')
        .toUpperCase()
        .replace(/\/USDT$/i, '')
        .replace(/USDT$/i, '')
        .trim();
      if (!sym || sym === 'USDT') {
        res.status(400).json({ ok: false, error: 'Sélectionnez une paire valide (différente de USDT).' });
        return;
      }

      const requestedUsdtRaw = Number(req.body?.amountUsdt || 0);
      const requestedCoinRaw = Number(req.body?.amountCoin || 0);
      const sellAllFlag = Boolean(req.body?.sellAll);

      const [market, balBefore, book, coinBalBefore] = await Promise.all([
        fetchAllBybitSpotPairsForExchange(),
        resolveBybitSpotBalanceForBotExchange(),
        fetchDetailedBybitSpotOrderbook(sym),
        checkSponsorAssetBalance('bybit', sym)
      ]);

      if (!balBefore.connected || !coinBalBefore.connected) {
        res.status(400).json({
          ok: false,
          noSimulation: true,
          error: 'Connecte ta clé API Bybit pour trader en réel. Pas de simulation.'
        });
        return;
      }

      const heldQty = Number(coinBalBefore.available || 0);
      const ticker = market.pairs.find(p => p.symbol.toUpperCase() === sym);
      const bidPrice = book?.bestBid || book?.midPrice || ticker?.price || getSalomaPriceUsd(sym) || 0;
      const changePctNow = Number((ticker?.change24hPct ?? 0).toFixed(2));

      if (bidPrice <= 0) {
        res.status(503).json({ ok: false, error: `Prix réel Bybit introuvable pour ${sym}/USDT.` });
        return;
      }

      const rule = await fetchBybitSpotInstrumentRule(sym, bidPrice);
      if (!rule) {
        res.status(503).json({
          ok: false,
          error: `Impossible de lire le Min Réel Bybit via API pour ${sym}/USDT.`
        });
        return;
      }
      const minReal = rule.minNotional;

      if (heldQty <= 0) {
        res.status(400).json({
          ok: false,
          usdtBalance: balBefore.usdtBalance,
          minRealUsdt: minReal,
          error: `Solde insuffisant, il faut ${minReal.toFixed(2)} USDT pour ce coin`
        });
        return;
      }

      const heldValUsdt = heldQty * bidPrice;
      if (heldValUsdt < minReal) {
        res.status(400).json({
          ok: false,
          anti170140Blocked: true,
          usdtBalance: balBefore.usdtBalance,
          minRealUsdt: minReal,
          error: `Solde insuffisant, il faut ${minReal.toFixed(2)} USDT pour ce coin`
        });
        return;
      }

      const qtyStep = rule.qtyStep || '0.0001';
      let targetQty = heldQty;
      if (!sellAllFlag) {
        if (requestedCoinRaw > 0) {
          targetQty = Math.min(heldQty, requestedCoinRaw);
        } else if (requestedUsdtRaw > 0) {
          targetQty = Math.min(heldQty, requestedUsdtRaw / bidPrice);
        }
      }

      let sellQtyStr = sellAllFlag
        ? floorToBybitStepServer(heldQty, qtyStep, 8)
        : ceilToBybitStepServer(targetQty, qtyStep, 8);

      if (Number(sellQtyStr) > heldQty) {
        sellQtyStr = floorToBybitStepServer(heldQty, qtyStep, 8);
      }
      if (Number(sellQtyStr) * bidPrice < minReal) {
        const minCeilStr = ceilToBybitStepServer(minReal / bidPrice, qtyStep, 8);
        if (Number(minCeilStr) <= heldQty) {
          sellQtyStr = minCeilStr;
        }
      }

      const finalNotional = Number(sellQtyStr) * bidPrice;
      if (!sellQtyStr || Number(sellQtyStr) <= 0 || finalNotional < minReal) {
        res.status(400).json({
          ok: false,
          anti170140Blocked: true,
          minRealUsdt: minReal,
          error: `Solde insuffisant, il faut ${minReal.toFixed(2)} USDT pour ce coin`
        });
        return;
      }

      const usdtBefore = Number(balBefore.usdtBalance || 0);
      const orderRes = await executeRealBybitSpotCycleOrder({
        symbol: `${sym}USDT`,
        side: 'Sell',
        qtyStr: sellQtyStr,
        marketUnit: 'baseCoin'
      });

      if (!orderRes.ok || !orderRes.orderId) {
        res.status(400).json({
          ok: false,
          usdtBalance: usdtBefore,
          retCode: orderRes.retCode,
          retMsg: orderRes.retMsg,
          error: orderRes.error || `Bybit a refusé SELL ${sym}/USDT.`
        });
        return;
      }

      await new Promise(resolve => setTimeout(resolve, 350));
      const balAfter = await resolveBybitSpotBalanceForBotExchange();
      const usdtAfter = Number(balAfter.usdtBalance || 0);
      const receivedUsdt = Number((usdtAfter - usdtBefore).toFixed(4));

      res.json({
        ok: true,
        action: 'SELL',
        symbol: sym,
        pair: `${sym}/USDT`,
        price: bidPrice,
        changePctNow,
        minRealUsdt: minReal,
        amountUsdt: receivedUsdt > 0 ? receivedUsdt : Number(finalNotional.toFixed(4)),
        executedQty: Number(sellQtyStr),
        orderId: orderRes.orderId,
        startUsdt: usdtBefore,
        endUsdt: usdtAfter,
        resultUsdt: receivedUsdt,
        verifiedAt: new Date().toISOString()
      });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Erreur SELL Spot réel Bybit.'
      });
    }
  });

  app.post('/api/spot/manual/exchange-to-usdt', requireAuth, requireVerified, async (req: AuthedRequest, res: Response) => {
    try {
      const spotOnlyGuard = assertBotExchangeSpotOnly({
        executionMode: 'SPOT_ONLY',
        category: 'spot',
        forbidConversion: true,
        orderTypeTag: 'bybit_spot_manual_exchange_to_usdt'
      });
      if (!spotOnlyGuard.ok) {
        res.status(403).json({ ok: false, error: spotOnlyGuard.error });
        return;
      }

      const creds = resolveSponsorCredentials('bybit');
      if (!creds.apiKey || !creds.secret) {
        res.status(400).json({
          ok: false,
          noSimulation: true,
          error: 'Connecte ta clé API Bybit pour trader en réel. Pas de simulation.'
        });
        return;
      }

      const preferredSym = String(req.body?.symbol || '')
        .toUpperCase()
        .replace(/\/USDT$/i, '')
        .replace(/USDT$/i, '')
        .trim();

      const market = await fetchAllBybitSpotPairsForExchange();
      const [balBefore, roWallet, prefRule] = await Promise.all([
        resolveBybitSpotBalanceForBotExchange(),
        fetchBybitSpotWalletCoinsReadOnly(market.pairs),
        preferredSym && preferredSym !== 'USDT'
          ? fetchBybitSpotInstrumentRule(preferredSym, 0)
          : Promise.resolve(null)
      ]);

      if (!balBefore.connected) {
        res.status(400).json({
          ok: false,
          noSimulation: true,
          error: 'Connecte ta clé API Bybit pour trader en réel. Pas de simulation.'
        });
        return;
      }

      const usdtBefore = Number(balBefore.usdtBalance || 0);
      const candidates = (roWallet.coins || []).filter(c => c.coin !== 'USDT' && c.qty > 0);
      candidates.sort((a, b) => {
        if (preferredSym && a.coin === preferredSym) return -1;
        if (preferredSym && b.coin === preferredSym) return 1;
        return b.usdtValue - a.usdtValue;
      });

      const orderIds: string[] = [];
      const soldCoins: Array<{
        symbol: string;
        qty: number;
        price: number;
        changePctNow: number;
        orderId: string;
      }> = [];
      const dustNotes: string[] = [];
      let lastMinReal = prefRule?.minNotional || 0;

      for (const c of candidates) {
        const sym = c.coin;
        const [book, liveCoinBal] = await Promise.all([
          fetchDetailedBybitSpotOrderbook(sym),
          checkSponsorAssetBalance('bybit', sym)
        ]);
        const heldQty = liveCoinBal.connected ? Number(liveCoinBal.available || 0) : c.qty;
        const ticker = market.pairs.find(p => p.symbol.toUpperCase() === sym);
        const bidPrice = book?.bestBid || book?.midPrice || ticker?.price || getSalomaPriceUsd(sym) || 0;
        const changePctNow = Number((ticker?.change24hPct ?? 0).toFixed(2));
        if (heldQty <= 0 || bidPrice <= 0) continue;

        const rule = await fetchBybitSpotInstrumentRule(sym, bidPrice);
        if (!rule) {
          dustNotes.push(`${sym}: règle Min Réel Bybit indisponible`);
          continue;
        }
        const minReal = rule.minNotional;
        if (!lastMinReal) lastMinReal = minReal;

        const valUsdt = heldQty * bidPrice;
        if (valUsdt < minReal) {
          dustNotes.push(`${sym} (${valUsdt.toFixed(2)} USDT) < Min Réel Bybit ${minReal.toFixed(2)} USDT`);
          continue;
        }

        const qtyStep = rule.qtyStep || '0.0001';
        let sellQtyStr = floorToBybitStepServer(heldQty, qtyStep, 8);
        if (Number(sellQtyStr) * bidPrice < minReal) {
          const minCeilStr = ceilToBybitStepServer(minReal / bidPrice, qtyStep, 8);
          if (Number(minCeilStr) <= heldQty) sellQtyStr = minCeilStr;
        }
        if (!sellQtyStr || Number(sellQtyStr) * bidPrice < minReal) {
          dustNotes.push(`${sym} (${valUsdt.toFixed(2)} USDT) < Min Réel Bybit ${minReal.toFixed(2)} USDT`);
          continue;
        }

        const orderRes = await executeRealBybitSpotCycleOrder({
          symbol: `${sym}USDT`,
          side: 'Sell',
          qtyStr: sellQtyStr,
          marketUnit: 'baseCoin'
        });

        if (!orderRes.ok || !orderRes.orderId) {
          if (soldCoins.length === 0) {
            res.status(400).json({
              ok: false,
              usdtBalance: usdtBefore,
              retCode: orderRes.retCode,
              retMsg: orderRes.retMsg,
              error: orderRes.error || `Bybit a refusé ÉCHANGE TO USDT (${sym}/USDT).`
            });
            return;
          }
          dustNotes.push(`${sym}: ${orderRes.error || 'échec vente'}`);
          continue;
        }

        orderIds.push(orderRes.orderId);
        soldCoins.push({
          symbol: sym,
          qty: Number(sellQtyStr),
          price: bidPrice,
          changePctNow,
          orderId: orderRes.orderId
        });
      }

      if (orderIds.length === 0) {
        const minDisplay = lastMinReal > 0 ? lastMinReal.toFixed(2) : null;
        res.status(400).json({
          ok: false,
          usdtBalance: usdtBefore,
          error:
            minDisplay
              ? `Solde insuffisant, il faut ${minDisplay} USDT pour ce coin${dustNotes.length > 0 ? ` (${dustNotes.join(' • ')})` : ''}`
              : dustNotes.length > 0
              ? dustNotes.join(' • ')
              : `Aucun coin non-USDT disponible pour ÉCHANGE TO USDT sur Bybit Spot.`
        });
        return;
      }

      await new Promise(resolve => setTimeout(resolve, 350));
      const balAfter = await resolveBybitSpotBalanceForBotExchange();
      const usdtAfter = Number(balAfter.usdtBalance || 0);
      const gainedUsdt = Number((usdtAfter - usdtBefore).toFixed(4));
      const primary = soldCoins[0];

      res.json({
        ok: true,
        action: 'ÉCHANGE TO USDT',
        symbol: primary.symbol,
        pair: `${primary.symbol}/USDT`,
        price: primary.price,
        changePctNow: primary.changePctNow,
        amountUsdt: gainedUsdt > 0 ? gainedUsdt : Number((primary.qty * primary.price).toFixed(4)),
        executedQty: primary.qty,
        orderId: orderIds[0],
        orderIds,
        soldCoins,
        dustNotes,
        startUsdt: usdtBefore,
        endUsdt: usdtAfter,
        resultUsdt: gainedUsdt,
        verifiedAt: new Date().toISOString()
      });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Erreur ÉCHANGE TO USDT réel Bybit.'
      });
    }
  });

  app.get('/api/bot-exchange/balance', requireAuth, requireVerified, async (_req: AuthedRequest, res: Response) => {
    try {
      const bal = await resolveBybitSpotBalanceForBotExchange();
      res.json({
        ok: true,
        connected: bal.connected,
        usdtBalance: bal.usdtBalance,
        capitalAr: bal.capitalAr,
        usdToMga: USD_TO_MGA,
        error: bal.error || null
      });
    } catch (err) {
      res.status(503).json({
        ok: false,
        connected: false,
        usdtBalance: 0,
        capitalAr: 0,
        usdToMga: USD_TO_MGA,
        error: err instanceof Error ? err.message : 'Erreur solde Bybit.'
      });
    }
  });

  app.get('/api/bot-exchange/candles', requireAuth, requireVerified, async (req: AuthedRequest, res: Response) => {
    try {
      const rawSym = String(req.query.symbol || 'BTC').toUpperCase().replace(/\/USDT$/i, '').trim();
      const interval = ['1', '5', '15'].includes(String(req.query.interval || '1'))
        ? String(req.query.interval || '1')
        : '1';
      const entryDropPct = -Math.min(25, Math.max(0.2, Math.abs(Number(req.query.entryDropPct ?? -3))));
      const exitGainPct = Math.min(30, Math.max(0.2, Math.abs(Number(req.query.exitGainPct ?? 2))));
      const market = await fetchAllBybitSpotPairsForExchange();
      const found = market.pairs.find(p => p.symbol === rawSym);
      const candles = await fetchBybitSpotCandlesForExchange(rawSym, found?.price || 0, interval, 40);
      const livePrice = candles[candles.length - 1]?.close || found?.price || 0;
      const analysis = analyzeExchangeCandles(
        candles,
        found?.change24hPct || 0,
        found?.turnover24h || 0,
        entryDropPct,
        exitGainPct
      );
      res.json({
        ok: true,
        symbol: rawSym,
        pair: `${rawSym}/USDT`,
        interval,
        livePrice,
        signalStrength: analysis.signalStrength,
        signalScore: analysis.signalScore,
        signalReason: analysis.reason,
        candles
      });
    } catch (err) {
      res.status(503).json({
        error: err instanceof Error ? err.message : 'Erreur chargement bougies Spot.'
      });
    }
  });

  app.post('/api/bot-exchange/tick', requireAuth, requireVerified, async (req: AuthedRequest, res: Response) => {
    try {
      // Interdiction totale Conversion / Convert / Swap / Futures — SPOT BYBIT UNIQUEMENT
      const spotOnlyGuard = assertBotExchangeSpotOnly({
        executionMode: req.body?.executionMode ?? 'SPOT_ONLY',
        category: req.body?.category ?? 'spot',
        forbidConversion: req.body?.forbidConversion ?? true,
        orderTypeTag: req.body?.orderTypeTag ?? 'spot'
      });
      if (!spotOnlyGuard.ok) {
        res.status(403).json({
          ok: false,
          blockedConversion: true,
          enabled: false,
          action: 'BLOCKED_CONVERSION',
          mood: 'OFF',
          error: spotOnlyGuard.error,
          statusLabel: spotOnlyGuard.error
        });
        return;
      }

      const rawPairs = Array.isArray(req.body?.watchedPairs) ? req.body.watchedPairs : [];
      const watchedPairs: string[] = Array.from<string>(
        new Set<string>(
          rawPairs
            .map((p: unknown) => String(p || '').toUpperCase().replace(/\/USDT$/i, '').trim())
            .filter((p: string) => Boolean(p) && !BOT3_IGNORED_STABLE_BASES.has(p))
        )
      ).slice(0, 30);

      const amountUsdt = Number(req.body?.amountUsdt || 0);
      const entryDropPct = -Math.min(25, Math.max(0.2, Math.abs(Number(req.body?.entryDropPct ?? -3))));
      const exitGainPct = Math.min(30, Math.max(0.2, Math.abs(Number(req.body?.exitGainPct ?? 2))));
      const stopLossPct = -2;
      const maxExchanges = 300;
      let exchangeCount = Math.max(0, Math.round(Number(req.body?.exchangeCount || 0)));
      const sleepUntilMsInput = req.body?.sleepUntilMs ? Number(req.body.sleepUntilMs) : null;
      const tickIndex = Math.max(0, Math.round(Number(req.body?.tickIndex || 0)));

      if (!Number.isFinite(amountUsdt) || amountUsdt < 1) {
        res.status(400).json({ error: 'Minimum Bybit : 1 USDT requis pour Robot Échange.' });
        return;
      }

      if (watchedPairs.length === 0) {
        res.status(400).json({ error: 'Choisissez au moins 1 paire Bybit à surveiller.' });
        return;
      }

      const bal = await resolveBybitSpotBalanceForBotExchange();
      if (!bal.connected || bal.usdtBalance < 1) {
        res.status(400).json({
          error: bal.error || 'Solde Bybit réel inférieur au minimum (1 USDT).',
          usdtBalance: bal.usdtBalance,
          capitalAr: bal.capitalAr
        });
        return;
      }

      const nowMs = Date.now();
      if (exchangeCount >= maxExchanges) {
        res.json({
          ok: true,
          usdtBalance: bal.usdtBalance,
          capitalAr: bal.capitalAr,
          enabled: false,
          action: 'STOP_MAX',
          mood: 'OFF',
          statusLabel: `Limite ${maxExchanges}/${maxExchanges} échanges atteinte`,
          signalStrength: 'FAIBLE',
          preparedCoin: null,
          watchedSignals: [],
          position: req.body?.position || null,
          sleepUntilMs: null,
          exchangeCount,
          focusedSymbol: watchedPairs[0],
          candles: await fetchBybitSpotCandlesForExchange(watchedPairs[0], 0, '1', 36)
        });
        return;
      }

      if (sleepUntilMsInput && nowMs < sleepUntilMsInput) {
        const sym = String(req.body?.focusedSymbol || watchedPairs[0]);
        res.json({
          ok: true,
          usdtBalance: bal.usdtBalance,
          capitalAr: bal.capitalAr,
          enabled: true,
          action: 'SLEEP',
          mood: 'SLEEP_30M',
          statusLabel: 'Stop Loss -2% — Repos 30 minutes (reprise auto)',
          signalStrength: 'FAIBLE',
          preparedCoin: null,
          watchedSignals: [],
          position: null,
          sleepUntilMs: sleepUntilMsInput,
          exchangeCount,
          focusedSymbol: sym,
          candles: await fetchBybitSpotCandlesForExchange(sym, 0, '1', 36)
        });
        return;
      }

      const market = await fetchAllBybitSpotPairsForExchange();
      const pairMap = new Map<string, BotExchangePairRow>();
      for (const row of market.pairs) {
        pairMap.set(row.symbol, row);
      }

      const rawPos = req.body?.position as {
        symbol?: string;
        entryPrice?: number;
        qty?: number;
        amountUsdt?: number;
        openedAt?: number;
        peakPnlPct?: number;
      } | null;

      const activeSymbolsToScan = Array.from(
        new Set([...(rawPos?.symbol ? [String(rawPos.symbol).toUpperCase()] : []), ...watchedPairs])
      ).slice(0, 30);

      // Surveille toutes les paires choisies en même temps + prépare la prochaine coin FORT
      const analyzedList = await Promise.all(
        activeSymbolsToScan.map(async sym => {
          const ticker = pairMap.get(sym);
          const candles = await fetchBybitSpotCandlesForExchange(sym, ticker?.price || 0, '1', 36);
          const metrics = analyzeExchangeCandles(
            candles,
            ticker?.change24hPct || 0,
            ticker?.turnover24h || 0,
            entryDropPct,
            exitGainPct
          );
          const livePrice = metrics.lastPrice || ticker?.price || 0;
          return {
            symbol: sym,
            pair: `${sym}/USDT`,
            livePrice,
            change24hPct: ticker?.change24hPct ?? 0,
            candles,
            ...metrics
          };
        })
      );

      const analyzedMap = new Map(analyzedList.map(item => [item.symbol, item]));

      const watchedSignals = analyzedList.map(item => ({
        symbol: item.symbol,
        signalStrength: item.signalStrength,
        signalScore: item.signalScore,
        dropFromRecentHighPct: item.dropFromRecentHighPct,
        volumeRatio: item.volumeRatio,
        reason: item.reason
      }));

      const pickPreparedFortCoin = (excludeSym?: string) =>
        analyzedList
          .filter(
            c =>
              c.symbol !== excludeSym &&
              c.livePrice > 0 &&
              c.signalStrength === 'FORT' &&
              !c.isUnstable
          )
          .sort((a, b) => {
            if (a.isFortEntry !== b.isFortEntry) return a.isFortEntry ? -1 : 1;
            return b.signalScore - a.signalScore;
          })[0] || null;

      // Exécution SPOT BYBIT UNIQUEMENT (Buy Spot / Sell Spot — zéro Convert / Swap / Futures)
      const tryBybitSpotOrder = async (side: 'Buy' | 'Sell', baseSym: string, amt: number) => {
        const orderGuard = assertBotExchangeSpotOnly({
          executionMode: 'SPOT_ONLY',
          category: 'spot',
          forbidConversion: true,
          orderTypeTag: `bybit_spot_${side.toLowerCase()}`
        });
        if (!orderGuard.ok) {
          return { ok: false, insufficientLiquidity: false, reason: orderGuard.error };
        }
        return executeSingleSponsorSpotOrder(
          'bybit',
          side === 'Buy' ? 'BUY' : 'SELL',
          baseSym,
          amt
        );
      };

      // CAS 1 : Position Spot ouverte en cours
      if (rawPos && rawPos.symbol && Number(rawPos.entryPrice) > 0 && Number(rawPos.qty) > 0) {
        const posSym = String(rawPos.symbol).toUpperCase().trim();
        const posEntry = Number(rawPos.entryPrice);
        const posQty = Number(rawPos.qty);
        const posAmountUsdt = Number(rawPos.amountUsdt) || amountUsdt;
        const info = analyzedMap.get(posSym);
        const curPrice = info?.livePrice || pairMap.get(posSym)?.price || posEntry;
        const pnlPct = Number((((curPrice - posEntry) / posEntry) * 100).toFixed(2));
        const pnlUsd = Number(((curPrice - posEntry) * posQty).toFixed(4));
        const pnlAr = Math.round(pnlUsd * USD_TO_MGA);
        const peakPnlPct = Math.max(Number(rawPos.peakPnlPct ?? 0), pnlPct);
        const preparedNext = pickPreparedFortCoin(posSym);
        const preparedSummary = preparedNext
          ? {
              symbol: preparedNext.symbol,
              signalStrength: preparedNext.signalStrength,
              signalScore: preparedNext.signalScore
            }
          : null;

        // 1A. Stop Loss (-2%) -> Sell Spot + Pause 30 minutes, puis reprise auto
        if (pnlPct <= stopLossPct) {
          const spotSell = await tryBybitSpotOrder('Sell', posSym, posQty);
          const nextSleepUntil = nowMs + 30 * 60 * 1000;
          return res.json({
            ok: true,
            usdtBalance: bal.usdtBalance,
            capitalAr: bal.capitalAr,
            enabled: true,
            action: 'STOP_LOSS',
            mood: 'SLEEP_30M',
            statusLabel: `Stop Loss -2% sur ${posSym} (${pnlPct.toFixed(2)}%) — Pause 30 minutes`,
            signalStrength: info?.signalStrength || 'FAIBLE',
            preparedCoin: preparedSummary,
            watchedSignals,
            position: null,
            sleepUntilMs: nextSleepUntil,
            exchangeCount,
            focusedSymbol: posSym,
            candles: info?.candles || [],
            bybitOrderId: spotSell.orderId || null,
            tradeLog: {
              id: `bx-sl-${nowMs}`,
              actionType: 'STOP_LOSS',
              buyCoin: posSym,
              exchangeCoin: 'USDT',
              entryPrice: posEntry,
              exitPrice: curPrice,
              amountUsdt: posAmountUsdt,
              pnlUsd,
              pnlAr,
              pnlPct,
              note: 'Stop Loss -2% (Sell Spot) — Pause 30 min',
              timestamp: nowMs
            }
          });
        }

        // 1B. Sortie +2% confirmé -> Sell Spot + passage immédiat à la coin préparée FORT si dispo, sinon USDT
        const isTakeProfitConfirmed =
          pnlPct >= exitGainPct && (!info?.isUnstable || info?.candleBullConfirm || pnlPct >= exitGainPct + 0.35);

        if (isTakeProfitConfirmed) {
          const spotSell = await tryBybitSpotOrder('Sell', posSym, posQty);
          exchangeCount += 1;

          if (preparedNext) {
            const nextCandles = preparedNext.candles;
            return res.json({
              ok: true,
              usdtBalance: bal.usdtBalance,
              capitalAr: bal.capitalAr,
              enabled: true,
              action: 'EXCHANGE',
              mood: 'EXCHANGE',
              statusLabel: `Sortie Spot ${posSym} (+${pnlPct.toFixed(2)}%) → ${preparedNext.symbol} FORT prêt`,
              signalStrength: preparedNext.signalStrength,
              preparedCoin: preparedSummary,
              watchedSignals,
              position: null,
              sleepUntilMs: null,
              exchangeCount,
              focusedSymbol: preparedNext.symbol,
              candles: nextCandles,
              bybitOrderId: spotSell.orderId || null,
              tradeLog: {
                id: `bx-ex-${nowMs}`,
                actionType: 'EXCHANGE',
                buyCoin: posSym,
                exchangeCoin: preparedNext.symbol,
                entryPrice: posEntry,
                exitPrice: curPrice,
                amountUsdt: posAmountUsdt,
                pnlUsd,
                pnlAr,
                pnlPct,
                note: `Sell Spot ${posSym} (+${pnlPct.toFixed(2)}%) → ${preparedNext.symbol} FORT`,
                timestamp: nowMs
              }
            });
          }

          return res.json({
            ok: true,
            usdtBalance: bal.usdtBalance,
            capitalAr: bal.capitalAr,
            enabled: true,
            action: 'SELL',
            mood: 'EXCHANGE',
            statusLabel: `Sell Spot ${posSym} (+${pnlPct.toFixed(2)}%) confirmé → En USDT`,
            signalStrength: info?.signalStrength || 'FORT',
            preparedCoin: null,
            watchedSignals,
            position: null,
            sleepUntilMs: null,
            exchangeCount,
            focusedSymbol: posSym,
            candles: info?.candles || [],
            bybitOrderId: spotSell.orderId || null,
            tradeLog: {
              id: `bx-tp-${nowMs}`,
              actionType: 'SELL',
              buyCoin: posSym,
              exchangeCoin: 'USDT',
              entryPrice: posEntry,
              exitPrice: curPrice,
              amountUsdt: posAmountUsdt,
              pnlUsd,
              pnlAr,
              pnlPct,
              note: `Sortie Spot +${exitGainPct}% confirmé → USDT`,
              timestamp: nowMs
            }
          });
        }

        // 1C. Changement de coin rapide & propre : dès que la coin actuelle perd son signal ou devient FAIBLE (même à +1%), Sell Spot et passage immédiat à la coin préparée FORT
        const currentSignalLostOrWeak =
          info?.signalStrength === 'FAIBLE' || Boolean(info?.isUnstable);
        const shouldFastSwitchOrExit =
          (pnlPct >= 1.0 && currentSignalLostOrWeak) ||
          (currentSignalLostOrWeak && pnlPct >= 0.25 && Boolean(preparedNext)) ||
          (peakPnlPct >= 1.2 && pnlPct >= 0.7 && pnlPct < peakPnlPct - 0.35);

        if (shouldFastSwitchOrExit) {
          const spotSell = await tryBybitSpotOrder('Sell', posSym, posQty);
          exchangeCount += 1;

          if (preparedNext && preparedNext.isFortEntry) {
            const newQty = Number((amountUsdt / preparedNext.livePrice).toFixed(8));
            const replacementBuy = await tryBybitSpotOrder('Buy', preparedNext.symbol, amountUsdt);
            if (replacementBuy.ok) {
              return res.json({
                ok: true,
                usdtBalance: bal.usdtBalance,
                capitalAr: bal.capitalAr,
                enabled: true,
                action: 'EARLY_SWITCH',
                mood: 'EXCHANGE',
                statusLabel: `${posSym} faible (+${pnlPct.toFixed(2)}%) → passe immédiatement à ${preparedNext.symbol} FORT`,
                signalStrength: 'FORT',
                preparedCoin: null,
                watchedSignals,
                position: {
                  symbol: preparedNext.symbol,
                  entryPrice: preparedNext.livePrice,
                  qty: newQty,
                  amountUsdt,
                  openedAt: nowMs,
                  peakPnlPct: 0
                },
                sleepUntilMs: null,
                exchangeCount,
                focusedSymbol: preparedNext.symbol,
                candles: preparedNext.candles,
                bybitOrderId: replacementBuy.orderId || spotSell.orderId || null,
                tradeLog: {
                  id: `bx-early-${nowMs}`,
                  actionType: 'EARLY_EXIT',
                  buyCoin: posSym,
                  exchangeCoin: preparedNext.symbol,
                  entryPrice: posEntry,
                  exitPrice: curPrice,
                  amountUsdt: posAmountUsdt,
                  pnlUsd,
                  pnlAr,
                  pnlPct,
                  note: `${posSym} faible (+${pnlPct.toFixed(2)}%) → Buy Spot ${preparedNext.symbol} FORT`,
                  timestamp: nowMs
                }
              });
            }
          }

          return res.json({
            ok: true,
            usdtBalance: bal.usdtBalance,
            capitalAr: bal.capitalAr,
            enabled: true,
            action: 'EARLY_USDT',
            mood: 'WAIT',
            statusLabel: `${posSym} faible (+${pnlPct.toFixed(2)}%) — Aucune coin FORT, reste en USDT`,
            signalStrength: info?.signalStrength || 'FAIBLE',
            preparedCoin: preparedSummary,
            watchedSignals,
            position: null,
            sleepUntilMs: null,
            exchangeCount,
            focusedSymbol: posSym,
            candles: info?.candles || [],
            bybitOrderId: spotSell.orderId || null,
            tradeLog: {
              id: `bx-early-usdt-${nowMs}`,
              actionType: 'EARLY_EXIT',
              buyCoin: posSym,
              exchangeCoin: 'USDT',
              entryPrice: posEntry,
              exitPrice: curPrice,
              amountUsdt: posAmountUsdt,
              pnlUsd,
              pnlAr,
              pnlPct,
              note: `Sortie anticipée Spot (+${pnlPct.toFixed(2)}%) → Attente en USDT`,
              timestamp: nowMs
            }
          });
        }

        // 1D. Position toujours valide -> surveillance continue + coin FORT préparée affichée
        return res.json({
          ok: true,
          usdtBalance: bal.usdtBalance,
          capitalAr: bal.capitalAr,
          enabled: true,
          action: 'HOLD',
          mood: 'WATCHING',
          statusLabel: preparedNext
            ? `${posSym} (${pnlPct >= 0 ? '+' : ''}${pnlPct.toFixed(2)}%) · Prêt : ${preparedNext.symbol} FORT`
            : `Regarde ${posSym} (${pnlPct >= 0 ? '+' : ''}${pnlPct.toFixed(2)}%) · Signal ${info?.signalStrength || 'MOYEN'}`,
          signalStrength: info?.signalStrength || 'MOYEN',
          preparedCoin: preparedSummary,
          watchedSignals,
          position: {
            symbol: posSym,
            entryPrice: posEntry,
            qty: posQty,
            amountUsdt: posAmountUsdt,
            openedAt: Number(rawPos.openedAt) || nowMs,
            peakPnlPct
          },
          sleepUntilMs: null,
          exchangeCount,
          focusedSymbol: posSym,
          candles: info?.candles || []
        });
      }

      // CAS 2 : En USDT — Entre UNIQUEMENT sur signal FORT (-3% confirmé par bougie + volume)
      const fortEntries = analyzedList
        .filter(c => c.livePrice > 0 && c.signalStrength === 'FORT' && c.isFortEntry)
        .sort((a, b) => {
          if (b.signalScore !== a.signalScore) return b.signalScore - a.signalScore;
          return a.dropFromRecentHighPct - b.dropFromRecentHighPct;
        });

      const bestEntry = fortEntries[0];
      const nextPrepared = fortEntries[1] || pickPreparedFortCoin(bestEntry?.symbol);

      if (bestEntry) {
        const spotBuy = await tryBybitSpotOrder('Buy', bestEntry.symbol, amountUsdt);
        if (!spotBuy.ok) {
          return res.json({
            ok: true,
            usdtBalance: bal.usdtBalance,
            capitalAr: bal.capitalAr,
            enabled: true,
            action: 'WAIT',
            mood: 'WAIT',
            statusLabel: spotBuy.reason || 'Ordre Spot Bybit en attente — En USDT',
            signalStrength: bestEntry.signalStrength,
            preparedCoin: nextPrepared
              ? {
                  symbol: nextPrepared.symbol,
                  signalStrength: nextPrepared.signalStrength,
                  signalScore: nextPrepared.signalScore
                }
              : null,
            watchedSignals,
            position: null,
            sleepUntilMs: null,
            exchangeCount,
            focusedSymbol: bestEntry.symbol,
            candles: bestEntry.candles
          });
        }

        const qty = Number((amountUsdt / bestEntry.livePrice).toFixed(8));
        return res.json({
          ok: true,
          usdtBalance: bal.usdtBalance,
          capitalAr: bal.capitalAr,
          enabled: true,
          action: 'BUY',
          mood: 'BUY',
          statusLabel: `Buy Spot ${bestEntry.symbol} — Signal FORT (${bestEntry.dropFromRecentHighPct}%, vol ×${bestEntry.volumeRatio})`,
          signalStrength: 'FORT',
          preparedCoin: nextPrepared
            ? {
                symbol: nextPrepared.symbol,
                signalStrength: nextPrepared.signalStrength,
                signalScore: nextPrepared.signalScore
              }
            : null,
          watchedSignals,
          position: {
            symbol: bestEntry.symbol,
            entryPrice: bestEntry.livePrice,
            qty,
            amountUsdt,
            openedAt: nowMs,
            peakPnlPct: 0
          },
          sleepUntilMs: null,
          exchangeCount,
          focusedSymbol: bestEntry.symbol,
          candles: bestEntry.candles,
          bybitOrderId: spotBuy.orderId || null,
          tradeLog: {
            id: `bx-buy-${nowMs}`,
            actionType: 'BUY',
            buyCoin: bestEntry.symbol,
            exchangeCoin: bestEntry.symbol,
            entryPrice: bestEntry.livePrice,
            exitPrice: null,
            amountUsdt,
            pnlUsd: 0,
            pnlAr: 0,
            pnlPct: 0,
            note: `Buy Spot ${bestEntry.symbol}/USDT · Signal FORT (${bestEntry.dropFromRecentHighPct}%, vol ×${bestEntry.volumeRatio})`,
            timestamp: nowMs
          }
        });
      }

      // Aucune coin avec signal FORT -> reste en USDT, ne trade pas sur FAIBLE / MOYEN
      const inspected =
        analyzedList[tickIndex % Math.max(1, analyzedList.length)] || analyzedList[0];

      return res.json({
        ok: true,
        usdtBalance: bal.usdtBalance,
        capitalAr: bal.capitalAr,
        enabled: true,
        action: 'WAIT',
        mood: 'WAIT',
        statusLabel: inspected
          ? `Signal ${inspected.signalStrength} sur ${inspected.symbol} — Reste en USDT (attend FORT)`
          : 'Aucun signal FORT — Reste en USDT',
        signalStrength: inspected?.signalStrength || 'FAIBLE',
        preparedCoin: null,
        watchedSignals,
        position: null,
        sleepUntilMs: null,
        exchangeCount,
        focusedSymbol: inspected?.symbol || watchedPairs[0],
        candles: inspected?.candles || []
      });
    } catch (err) {
      res.status(503).json({
        error: err instanceof Error ? err.message : 'Erreur exécution Robot Échange.'
      });
    }
  });

  // ========================================================
  // 4D. ARBITRAGE A -> B 100% AUTOMATIQUE (MIN 1$ — REAL BYBIT ONLY)
  // ========================================================

  interface BybitSpotInstrumentRule {
    symbol: string;
    bybitSymbol: string;
    minOrderAmt: number;
    maxOrderAmt: number;
    minOrderQty: number;
    baseDecimals: number;
    quoteDecimals: number;
  }

  interface RealOrderbookCheck {
    bestBid: number;
    bestAsk: number;
    midPrice: number;
    spreadPct: number;
    bidDepthUsdt: number;
    askDepthUsdt: number;
    isRealLiquid: boolean;
  }

  interface ArbitrageEvaluatedCoin {
    symbol: string;
    pair: string;
    livePrice: number;
    change24hPct: number;
    turnover24h: number;
    dropFromHighPct: number;
    riseFromLowPct: number;
    shortMomentumPct: number;
    volumeRatio: number;
    nonZeroVolCandles: number;
    isTurbulent: boolean;
    turbulenceReason: string | null;
    isValidA: boolean;
    isValidB: boolean;
    scoreA: number;
    scoreB: number;
    rule: BybitSpotInstrumentRule;
    orderbook: RealOrderbookCheck;
    candles: BotExchangeCandle[];
  }

  interface ArbitrageStatePayload {
    phase: 'SCANNING' | 'HOLDING_A' | 'HOLDING_B' | 'SLEEP_30M';
    loopCount: number;
    coinA: {
      symbol: string;
      entryPrice: number;
      qty: number;
      amountUsdt: number;
      dropPct: number;
      spreadPct: number;
      turnover24h: number;
      openedAt: number;
    } | null;
    coinB: {
      symbol: string;
      entryPrice: number;
      qty: number;
      amountUsdt: number;
      change24hPct: number;
      spreadPct: number;
      turnover24h: number;
      openedAt: number;
      peakPnlPct?: number;
    } | null;
    spreadNetPct: number;
    lastPairKey: string | null;
  }

  let bybitSpotInstrumentsCache: {
    ts: number;
    map: Map<string, BybitSpotInstrumentRule>;
  } | null = null;

  // Cooldown map for symbols whose Bybit min order exceeds 1$ (silently skipped, never exposed to UI)
  const arbitrageExcludedHighMinCoins = new Map<string, number>();

  function countDecimalsFromStep(stepStr: unknown, fallback = 4): number {
    const clean = String(stepStr || '').trim();
    if (!clean || !clean.includes('.')) return clean === '1' ? 0 : fallback;
    const dec = clean.split('.')[1]?.replace(/0+$/, '') || '';
    return Math.min(8, Math.max(0, dec.length));
  }

  interface BybitSpotDirectCrossPair {
    bybitSymbol: string;
    baseCoin: string;
    quoteCoin: string;
    baseDecimals: number;
    quoteDecimals: number;
    minOrderQty: number;
  }

  let bybitSpotAllInstrumentsCache: {
    ts: number;
    map: Map<string, BybitSpotInstrumentRule>;
  } | null = null;

  let bybitSpotDirectCrossPairsCache: {
    ts: number;
    map: Map<string, BybitSpotDirectCrossPair>;
  } | null = null;

  async function fetchBybitSpotInstrumentsMin1Usdt(): Promise<Map<string, BybitSpotInstrumentRule>> {
    const now = Date.now();
    if (bybitSpotInstrumentsCache && now - bybitSpotInstrumentsCache.ts < 5 * 60_000) {
      return bybitSpotInstrumentsCache.map;
    }
    const domains = ['https://api.bybit.com', 'https://api.bytick.com'];
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 7000);
    try {
      for (const baseUrl of domains) {
        try {
          const r = await fetch(`${baseUrl}/v5/market/instruments-info?category=spot&limit=1000`, {
            headers: { Accept: 'application/json', 'User-Agent': 'SalomaTradingPlatform/1.0' },
            signal: controller.signal
          });
          if (!r.ok) continue;
          const j = (await r.json()) as {
            retCode?: number;
            result?: {
              list?: Array<{
                symbol?: string;
                baseCoin?: string;
                quoteCoin?: string;
                status?: string;
                lotSizeFilter?: {
                  basePrecision?: string;
                  quotePrecision?: string;
                  minOrderQty?: string;
                  minOrderAmt?: string;
                  maxOrderAmt?: string;
                };
              }>;
            };
          };
          if (j?.retCode === 0 && Array.isArray(j?.result?.list) && j.result.list.length > 0) {
            const map = new Map<string, BybitSpotInstrumentRule>();
            const allMap = new Map<string, BybitSpotInstrumentRule>();
            const crossMap = new Map<string, BybitSpotDirectCrossPair>();
            for (const item of j.result.list) {
              if (String(item.status || '') !== 'Trading') continue;
              const base = String(item.baseCoin || '').toUpperCase().trim();
              const quote = String(item.quoteCoin || '').toUpperCase().trim();
              if (!base || !quote) continue;
              const baseDecimals = countDecimalsFromStep(item.lotSizeFilter?.basePrecision, 4);
              const quoteDecimals = Math.min(4, countDecimalsFromStep(item.lotSizeFilter?.quotePrecision, 2));
              const minOrderQty = parseFloat(item.lotSizeFilter?.minOrderQty || '') || 0;

              if (quote !== 'USDT') {
                if (!BOT3_IGNORED_STABLE_BASES.has(base) && !BOT3_IGNORED_STABLE_BASES.has(quote)) {
                  crossMap.set(`${base}/${quote}`, {
                    bybitSymbol: String(item.symbol || `${base}${quote}`),
                    baseCoin: base,
                    quoteCoin: quote,
                    baseDecimals,
                    quoteDecimals,
                    minOrderQty
                  });
                }
                continue;
              }

              if (BOT3_IGNORED_STABLE_BASES.has(base)) continue;
              const minOrderAmt = parseFloat(item.lotSizeFilter?.minOrderAmt || '') || 0;
              const maxOrderAmt = parseFloat(item.lotSizeFilter?.maxOrderAmt || '') || 1_000_000;
              const entry: BybitSpotInstrumentRule = {
                symbol: base,
                bybitSymbol: String(item.symbol || `${base}USDT`),
                minOrderAmt,
                maxOrderAmt,
                minOrderQty,
                baseDecimals,
                quoteDecimals
              };
              allMap.set(base, entry);
              // Règle Minimum 1$ pour robots auto : ignorer toute paire qui exige > 1 USDT
              if (minOrderAmt > 1.0) continue;
              map.set(base, entry);
            }
            if (allMap.size > 0) {
              bybitSpotAllInstrumentsCache = { ts: now, map: allMap };
            }
            if (map.size > 0) {
              bybitSpotInstrumentsCache = { ts: now, map };
              bybitSpotDirectCrossPairsCache = { ts: now, map: crossMap };
              return map;
            }
          }
        } catch {
          // try mirror domain
        }
      }
    } finally {
      clearTimeout(timer);
    }
    return bybitSpotInstrumentsCache?.map || new Map<string, BybitSpotInstrumentRule>();
  }

  async function fetchRealBybitCandlesStrict(
    baseSym: string,
    interval = '1',
    limit = 30
  ): Promise<BotExchangeCandle[] | null> {
    const pairSym = `${baseSym.toUpperCase().trim()}USDT`;
    const domains = ['https://api.bybit.com', 'https://api.bytick.com'];
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2500);
    try {
      for (const baseUrl of domains) {
        try {
          const r = await fetch(
            `${baseUrl}/v5/market/kline?category=spot&symbol=${encodeURIComponent(pairSym)}&interval=${encodeURIComponent(interval)}&limit=${limit}`,
            {
              headers: { Accept: 'application/json', 'User-Agent': 'SalomaTradingPlatform/1.0' },
              signal: controller.signal
            }
          );
          if (!r.ok) continue;
          const j = (await r.json()) as {
            retCode?: number;
            result?: { list?: unknown[] };
          };
          if (j?.retCode === 0 && Array.isArray(j?.result?.list) && j.result.list.length >= 10) {
            const rows = [...j.result.list].reverse();
            const parsed: BotExchangeCandle[] = [];
            for (const row of rows) {
              if (!Array.isArray(row) || row.length < 6) continue;
              const t = Number(row[0]) || 0;
              const o = Number(row[1]);
              const h = Number(row[2]);
              const l = Number(row[3]);
              const c = Number(row[4]);
              const v = Number(row[5]);
              if (
                t > 0 &&
                Number.isFinite(o) &&
                Number.isFinite(h) &&
                Number.isFinite(l) &&
                Number.isFinite(c) &&
                Number.isFinite(v) &&
                o > 0 &&
                c > 0
              ) {
                parsed.push({ time: t, open: o, high: h, low: l, close: c, volume: v });
              }
            }
            if (parsed.length >= 10) return parsed;
          }
        } catch {
          // try mirror
        }
      }
    } finally {
      clearTimeout(timer);
    }
    return null;
  }

  async function fetchRealBybitOrderbook(
    baseSym: string,
    quoteSym = 'USDT',
    basePriceUsdMultiplier = 1
  ): Promise<RealOrderbookCheck | null> {
    const pairSym = `${baseSym.toUpperCase().trim()}${quoteSym.toUpperCase().trim()}`;
    const domains = ['https://api.bybit.com', 'https://api.bytick.com'];
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2500);
    try {
      for (const baseUrl of domains) {
        try {
          const r = await fetch(
            `${baseUrl}/v5/market/orderbook?category=spot&symbol=${encodeURIComponent(pairSym)}&limit=10`,
            {
              headers: { Accept: 'application/json', 'User-Agent': 'SalomaTradingPlatform/1.0' },
              signal: controller.signal
            }
          );
          if (!r.ok) continue;
          const j = (await r.json()) as {
            retCode?: number;
            result?: { b?: Array<[string, string]>; a?: Array<[string, string]> };
          };
          const bids = j?.result?.b || [];
          const asks = j?.result?.a || [];
          if (j?.retCode === 0 && bids.length >= 3 && asks.length >= 3) {
            const bestBid = parseFloat(bids[0]?.[0] || '') || 0;
            const bestAsk = parseFloat(asks[0]?.[0] || '') || 0;
            if (bestBid <= 0 || bestAsk <= bestBid) return null;
            const midPrice = (bestBid + bestAsk) / 2;
            const spreadPct = Number((((bestAsk - bestBid) / bestBid) * 100).toFixed(4));
            const bidDepthUsdt =
              bids
                .slice(0, 5)
                .reduce((acc, lvl) => acc + (parseFloat(lvl[0]) || 0) * (parseFloat(lvl[1]) || 0), 0) *
              basePriceUsdMultiplier;
            const askDepthUsdt =
              asks
                .slice(0, 5)
                .reduce((acc, lvl) => acc + (parseFloat(lvl[0]) || 0) * (parseFloat(lvl[1]) || 0), 0) *
              basePriceUsdMultiplier;
            // Règle stricte SPOT : rejeter tout spread > 0.30%
            const isRealLiquid =
              spreadPct > 0 &&
              spreadPct <= 0.3 &&
              bidDepthUsdt >= 10 &&
              askDepthUsdt >= 10;
            return {
              bestBid,
              bestAsk,
              midPrice,
              spreadPct,
              bidDepthUsdt: Number(bidDepthUsdt.toFixed(2)),
              askDepthUsdt: Number(askDepthUsdt.toFixed(2)),
              isRealLiquid
            };
          }
        } catch {
          // try mirror
        }
      }
    } finally {
      clearTimeout(timer);
    }
    return null;
  }

  interface ArbitrageRejectionCounts {
    noVolume: number;
    noLiquidity: number;
    fakePrice: number;
    minOver1: number;
    signalBad: number;
  }

  function formatArbitrageRejectionReason(counts: ArbitrageRejectionCounts): string | null {
    const parts: string[] = [];
    if (counts.noVolume > 0) parts.push(`No volume (${counts.noVolume})`);
    if (counts.noLiquidity > 0) parts.push(`No liquidity (${counts.noLiquidity})`);
    if (counts.fakePrice > 0) parts.push(`Fake price (${counts.fakePrice})`);
    if (counts.minOver1 > 0) parts.push(`Min > 1$ (${counts.minOver1})`);
    if (counts.signalBad > 0) parts.push(`Signal BAD (${counts.signalBad})`);
    return parts.length > 0 ? `Rejected: ${parts.join(' / ')}` : null;
  }

  async function evaluateArbitrageCoin(
    ticker: BotExchangePairRow,
    rule: BybitSpotInstrumentRule,
    entryDropPct: number,
    exitGainPct: number,
    rejections?: ArbitrageRejectionCounts,
    options?: { skipCandles?: boolean }
  ): Promise<ArbitrageEvaluatedCoin | null> {
    // Critère 5 : Minimum <= 1$ ALWAYS
    if (rule.minOrderAmt > 1.0) {
      if (rejections) rejections.minOver1 += 1;
      return null;
    }
    // Critère 4 : Prix réel > 0
    if (ticker.price <= 0) {
      if (rejections) rejections.fakePrice += 1;
      return null;
    }
    // Critère 3a : Volume réel suffisant pour trader 1$
    if (ticker.turnover24h < 5_000) {
      if (rejections) rejections.noVolume += 1;
      return null;
    }

    // AUCUNE fenêtre temporelle fixe (ni 1m, ni 3H, ni 5H) :
    // Vérification directe en temps réel sur Ticker + Carnet d'ordres Bybit Spot
    // (les bougies 5m servent uniquement au graphique UI & détection chaos/Signal BAD)
    const [orderbook, fetchedCandles] = await Promise.all([
      fetchRealBybitOrderbook(ticker.symbol),
      options?.skipCandles ? Promise.resolve(null) : fetchRealBybitCandlesStrict(ticker.symbol, '5', 16)
    ]);

    // Critère 3b : Liquidité réelle dans le carnet Spot, spread <= 0.30%
    if (!orderbook || !orderbook.isRealLiquid || orderbook.spreadPct > 0.3) {
      if (rejections) rejections.noLiquidity += 1;
      return null;
    }

    // Critère 4 : Prix réel confirmé entre ticker Bybit et carnet d'ordres Spot (écart <= 0.30%)
    const tickerMidDiffPct =
      orderbook.midPrice > 0
        ? Math.abs((ticker.price - orderbook.midPrice) / orderbook.midPrice) * 100
        : 99;
    if (tickerMidDiffPct > 0.3) {
      if (rejections) rejections.fakePrice += 1;
      return null;
    }

    const candles: BotExchangeCandle[] =
      fetchedCandles && fetchedCandles.length > 0
        ? fetchedCandles
        : [
            {
              time: Date.now() - 300_000,
              open: ticker.price,
              high: Math.max(ticker.price, orderbook.bestAsk),
              low: Math.min(ticker.price, orderbook.bestBid),
              close: orderbook.midPrice,
              volume: Math.max(1, Math.round(ticker.turnover24h / Math.max(1, orderbook.midPrice * 288)))
            }
          ];

    const last = candles[candles.length - 1];
    const prev = candles[candles.length - 2] || last;
    const prev3 = candles[Math.max(0, candles.length - 4)] || candles[0];

    let volumeRatio = 1;
    let nonZeroVolCandles = 10;
    let lastBarRangePct = orderbook.spreadPct;
    let stepMovePct = 0;

    if (fetchedCandles && fetchedCandles.length >= 6) {
      const closedRecent = fetchedCandles.slice(-11, -1);
      nonZeroVolCandles = closedRecent.filter(c => c.volume > 0).length;
      const priorForVol = closedRecent.slice(0, Math.max(1, closedRecent.length - 1));
      const avgVol =
        priorForVol.length > 0
          ? priorForVol.reduce((acc, c) => acc + c.volume, 0) / priorForVol.length
          : Math.max(prev.volume, last.volume);
      const recentVol = Math.max(last.volume, prev.volume);
      volumeRatio = avgVol > 0 ? Number((recentVol / avgVol).toFixed(2)) : 1;
      const recentUsdtVolume = recentVol * orderbook.midPrice;
      if (nonZeroVolCandles < 2 || recentUsdtVolume < 1 || volumeRatio < 0.12) {
        if (rejections) rejections.noVolume += 1;
        return null;
      }
      lastBarRangePct = last.close > 0 ? ((last.high - last.low) / last.close) * 100 : 0;
      stepMovePct = prev.close > 0 ? ((last.close - prev.close) / prev.close) * 100 : 0;
    }

    // Critères 1 & 2 : AUCUNE fenêtre horaire (ni 1m, ni 3H, ni 5H) — "est-ce -3% MAINTENANT ?" / "est-ce +2% MAINTENANT ?"
    const dropFromHigh24hPct =
      ticker.high24h > 0 ? ((orderbook.midPrice - ticker.high24h) / ticker.high24h) * 100 : ticker.change24hPct;
    const riseFromLow24hPct =
      ticker.low24h > 0 ? ((orderbook.midPrice - ticker.low24h) / ticker.low24h) * 100 : ticker.change24hPct;

    const dropFromHighPct = Number(
      (ticker.change24hPct < 0
        ? Math.min(ticker.change24hPct, dropFromHigh24hPct)
        : ticker.change24hPct
      ).toFixed(2)
    );
    const riseFromLowPct = Number(
      (ticker.change24hPct > 0
        ? Math.max(ticker.change24hPct, riseFromLow24hPct)
        : ticker.change24hPct
      ).toFixed(2)
    );

    const shortMomentumPct = Number(
      (prev3.close > 0 ? ((orderbook.midPrice - prev3.close) / prev3.close) * 100 : 0).toFixed(2)
    );

    // Protection Signal BAD / Turbulence uniquement (saut chaotique, spread > 0.30%, volume mort)
    let turbulenceReason: string | null = null;
    if (orderbook.spreadPct > 0.3) turbulenceReason = 'Spread > 0.30%';
    else if (lastBarRangePct > 7.5) turbulenceReason = 'Saut violent / instable';
    else if (Math.abs(stepMovePct) > 4.5) turbulenceReason = 'Signal BAD / mouvement erratique';
    else if (volumeRatio < 0.12) turbulenceReason = 'Volume en chute';

    const isTurbulent = Boolean(turbulenceReason);
    if (isTurbulent && rejections) {
      rejections.signalBad += 1;
    }

    // AUCUNE confirmation supplémentaire : dès que A <= -3% NOW ou B >= +2% NOW et Signal BON -> VALIDE IMMÉDIATEMENT
    const isValidA = !isTurbulent && dropFromHighPct <= entryDropPct;
    const isValidB = !isTurbulent && riseFromLowPct >= exitGainPct;

    const scoreA =
      Math.min(55, Math.abs(dropFromHighPct) * 8) +
      Math.min(20, Math.log10(Math.max(10, ticker.turnover24h)) * 3) +
      Math.max(0, 25 - orderbook.spreadPct * 50);

    const scoreB =
      Math.min(55, riseFromLowPct * 7) +
      Math.min(20, Math.log10(Math.max(10, ticker.turnover24h)) * 3) +
      Math.max(0, 25 - orderbook.spreadPct * 50);

    return {
      symbol: ticker.symbol,
      pair: ticker.pair,
      livePrice: orderbook.midPrice,
      change24hPct: ticker.change24hPct,
      turnover24h: ticker.turnover24h,
      dropFromHighPct,
      riseFromLowPct,
      shortMomentumPct,
      volumeRatio,
      nonZeroVolCandles,
      isTurbulent,
      turbulenceReason,
      isValidA,
      isValidB,
      scoreA: Number(scoreA.toFixed(2)),
      scoreB: Number(scoreB.toFixed(2)),
      rule,
      orderbook,
      candles
    };
  }

  function computeArbitrageNetSpreadPct(
    coinA: ArbitrageEvaluatedCoin,
    coinB: ArbitrageEvaluatedCoin,
    usesDirectSpotPair = false
  ): number {
    // Protection stricte anti-spread Convert : rejeter si un ordre a un spread > 0.30%
    if (coinA.orderbook.spreadPct > 0.3 || coinB.orderbook.spreadPct > 0.3) {
      return -9.99;
    }
    const combinedSpreadPct = Number(
      (coinA.orderbook.spreadPct + coinB.orderbook.spreadPct).toFixed(4)
    );
    // Frais Spot Bybit réels = 0.10% par ordre (0.20% pour 2 ordres A/USDT + B/USDT, ou 0.10% si paire directe A/B)
    const spotFeeTotalPct = usesDirectSpotPair ? 0.1 : 0.2;
    const grossEdgePct =
      Math.abs(coinA.dropFromHighPct) * 0.45 +
      Math.max(0, coinB.riseFromLowPct) * 0.45;
    return Number((grossEdgePct - spotFeeTotalPct - combinedSpreadPct).toFixed(2));
  }

  interface ArbitrageOpportunityItem {
    id: string;
    coinA: {
      symbol: string;
      pair: string;
      price: number;
      dropPct: number;
      volumeRatio: number;
      spreadPct: number;
      turnover24h: number;
      isTurbulent: boolean;
      isReady: boolean;
    };
    coinB: {
      symbol: string;
      pair: string;
      price: number;
      gainPct: number;
      shortMomentumPct: number;
      volumeRatio: number;
      spreadPct: number;
      turnover24h: number;
      isTurbulent: boolean;
      isReady: boolean;
    };
    netSpreadPct: number;
    spotFeePct: number;
    totalSpreadPct: number;
    usesDirectPair: boolean;
    estimatedNetProfitUsd: number;
    estimatedNetProfitAr: number;
    quality: 'FORT' | 'MOYEN' | 'SURVEILLANCE';
    isActivePair: boolean;
    realConfirmed: boolean;
    updatedAt: number;
  }

  function buildArbitrageOpportunities(
    evaluatedList: ArbitrageEvaluatedCoin[],
    tradeAmountUsdt: number,
    activePairKey?: string | null
  ): ArbitrageOpportunityItem[] {
    const cleanList = evaluatedList.filter(
      c => !c.isTurbulent && c.livePrice > 0 && c.orderbook.spreadPct <= 0.3
    );
    const poolA = [
      ...cleanList.filter(c => c.isValidA).sort((a, b) => b.scoreA - a.scoreA),
      ...cleanList
        .filter(c => !c.isValidA && c.dropFromHighPct < 0)
        .sort((a, b) => a.dropFromHighPct - b.dropFromHighPct || b.turnover24h - a.turnover24h)
    ].slice(0, 6);

    const poolB = [
      ...cleanList.filter(c => c.isValidB).sort((a, b) => b.scoreB - a.scoreB),
      ...cleanList
        .filter(c => !c.isValidB && c.riseFromLowPct > 0)
        .sort((a, b) => b.riseFromLowPct - a.riseFromLowPct || b.turnover24h - a.turnover24h)
    ].slice(0, 6);

    const nowMs = Date.now();
    const seen = new Set<string>();
    const results: ArbitrageOpportunityItem[] = [];
    const safeStakeUsdt = Math.max(1.0, Number(tradeAmountUsdt) || 1.0);

    for (const a of poolA) {
      for (const b of poolB) {
        if (a.symbol === b.symbol) continue;
        const id = `${a.symbol}->${b.symbol}`;
        if (seen.has(id)) continue;
        seen.add(id);

        const usesDirectPair = Boolean(bybitSpotDirectCrossPairsCache?.map.has(`${a.symbol}/${b.symbol}`));
        const totalSpreadPct = Number((a.orderbook.spreadPct + b.orderbook.spreadPct).toFixed(2));
        if (a.orderbook.spreadPct > 0.3 || b.orderbook.spreadPct > 0.3) continue;

        const netSpreadPct = computeArbitrageNetSpreadPct(a, b, usesDirectPair);
        const spotFeePct = usesDirectPair ? 0.1 : 0.2;
        const quality: ArbitrageOpportunityItem['quality'] =
          a.isValidA && b.isValidB && netSpreadPct > 1.0
            ? 'FORT'
            : (a.isValidA || b.isValidB) && netSpreadPct >= 0.45
            ? 'MOYEN'
            : 'SURVEILLANCE';

        const estimatedNetProfitUsd = Number(((safeStakeUsdt * netSpreadPct) / 100).toFixed(4));
        const estimatedNetProfitAr = Math.round(estimatedNetProfitUsd * USD_TO_MGA);

        results.push({
          id,
          coinA: {
            symbol: a.symbol,
            pair: a.pair,
            price: a.livePrice,
            dropPct: a.dropFromHighPct,
            volumeRatio: a.volumeRatio,
            spreadPct: a.orderbook.spreadPct,
            turnover24h: a.turnover24h,
            isTurbulent: a.isTurbulent,
            isReady: a.isValidA
          },
          coinB: {
            symbol: b.symbol,
            pair: b.pair,
            price: b.livePrice,
            gainPct: b.riseFromLowPct,
            shortMomentumPct: b.shortMomentumPct,
            volumeRatio: b.volumeRatio,
            spreadPct: b.orderbook.spreadPct,
            turnover24h: b.turnover24h,
            isTurbulent: b.isTurbulent,
            isReady: b.isValidB
          },
          netSpreadPct,
          spotFeePct,
          totalSpreadPct,
          usesDirectPair,
          estimatedNetProfitUsd,
          estimatedNetProfitAr,
          quality,
          isActivePair: Boolean(activePairKey && activePairKey === id),
          realConfirmed: a.orderbook.isRealLiquid && b.orderbook.isRealLiquid,
          updatedAt: nowMs
        });
      }
    }

    const rankQuality = (q: ArbitrageOpportunityItem['quality']) =>
      q === 'FORT' ? 3 : q === 'MOYEN' ? 2 : 1;

    return results
      .sort((x, y) => {
        if (x.isActivePair !== y.isActivePair) return x.isActivePair ? -1 : 1;
        const rq = rankQuality(y.quality) - rankQuality(x.quality);
        if (rq !== 0) return rq;
        return y.netSpreadPct - x.netSpreadPct;
      })
      .slice(0, 8);
  }

  app.get('/api/bot-exchange/arbitrage-opportunities', requireAuth, requireVerified, async (req: AuthedRequest, res: Response) => {
    try {
      const entryDropPct = -Math.min(25, Math.max(0.5, Math.abs(Number(req.query.entryDropPct ?? -3))));
      const exitGainPct = Math.min(30, Math.max(0.5, Math.abs(Number(req.query.exitGainPct ?? 2))));
      const amountUsdt = Math.max(1.0, Number(req.query.amountUsdt ?? 1.0) || 1.0);
      const activePairKey = req.query.activePairKey ? String(req.query.activePairKey) : null;
      const nowMs = Date.now();

      for (const [sym, exp] of arbitrageExcludedHighMinCoins.entries()) {
        if (exp <= nowMs) arbitrageExcludedHighMinCoins.delete(sym);
      }

      const [market, instrumentsMap] = await Promise.all([
        fetchAllBybitSpotPairsForExchange(),
        fetchBybitSpotInstrumentsMin1Usdt()
      ]);

      if (market.source !== 'bybit_spot' || market.pairs.length === 0 || instrumentsMap.size === 0) {
        res.json({
          ok: true,
          source: market.source,
          scannedCount: market.pairs.length,
          eligibleMin1Count: 0,
          opportunities: [],
          updatedAt: new Date().toISOString()
        });
        return;
      }

      const rejections: ArbitrageRejectionCounts = {
        noVolume: 0,
        noLiquidity: 0,
        fakePrice: 0,
        minOver1: 0,
        signalBad: 0
      };

      const eligibleTickers = market.pairs.filter(p => {
        if (arbitrageExcludedHighMinCoins.has(p.symbol)) {
          rejections.minOver1 += 1;
          return false;
        }
        const rule = instrumentsMap.get(p.symbol);
        if (!rule || rule.minOrderAmt > 1.0) {
          rejections.minOver1 += 1;
          return false;
        }
        if (p.price <= 0) {
          rejections.fakePrice += 1;
          return false;
        }
        if (p.turnover24h < 5_000) {
          rejections.noVolume += 1;
          return false;
        }
        return true;
      });

      const isNowDipA = (p: BotExchangePairRow) =>
        p.change24hPct <= entryDropPct ||
        (p.change24hPct < 0 && p.high24h > 0 && ((p.price - p.high24h) / p.high24h) * 100 <= entryDropPct);

      const isNowPumpB = (p: BotExchangePairRow) =>
        p.change24hPct >= exitGainPct ||
        (p.change24hPct > 0 && p.low24h > 0 && ((p.price - p.low24h) / p.low24h) * 100 >= exitGainPct);

      const candidatesAMatched = eligibleTickers
        .filter(isNowDipA)
        .sort((a, b) => b.turnover24h - a.turnover24h)
        .slice(0, 16);
      const candidatesAFallback = eligibleTickers
        .filter(p => !isNowDipA(p) && p.change24hPct < 0)
        .sort((a, b) => a.change24hPct - b.change24hPct || b.turnover24h - a.turnover24h)
        .slice(0, 6);

      const candidatesBMatched = eligibleTickers
        .filter(isNowPumpB)
        .sort((a, b) => b.turnover24h - a.turnover24h)
        .slice(0, 16);
      const candidatesBFallback = eligibleTickers
        .filter(p => !isNowPumpB(p) && p.change24hPct > 0)
        .sort((a, b) => b.change24hPct - a.change24hPct || b.turnover24h - a.turnover24h)
        .slice(0, 6);

      const symbolsToEvaluate = new Map<string, BotExchangePairRow>();
      for (const t of [
        ...candidatesAMatched,
        ...candidatesBMatched,
        ...candidatesAFallback,
        ...candidatesBFallback
      ]) {
        if (symbolsToEvaluate.size >= 44) break;
        symbolsToEvaluate.set(t.symbol, t);
      }

      const evaluatedList = (
        await Promise.all(
          Array.from(symbolsToEvaluate.values()).map(async ticker => {
            const rule = instrumentsMap.get(ticker.symbol);
            if (!rule) return null;
            return evaluateArbitrageCoin(ticker, rule, entryDropPct, exitGainPct, rejections);
          })
        )
      ).filter((item): item is ArbitrageEvaluatedCoin => item !== null);

      const opportunities = buildArbitrageOpportunities(evaluatedList, amountUsdt, activePairKey);

      res.json({
        ok: true,
        source: 'bybit_spot',
        scannedCount: market.pairs.length,
        eligibleMin1Count: eligibleTickers.length,
        rejectionLog: formatArbitrageRejectionReason(rejections),
        opportunities,
        updatedAt: new Date().toISOString()
      });
    } catch (err) {
      res.status(503).json({
        error: err instanceof Error ? err.message : 'Erreur scan opportunités arbitrage Bybit.'
      });
    }
  });

  app.post('/api/bot-exchange/arbitrage-tick', requireAuth, requireVerified, async (req: AuthedRequest, res: Response) => {
    try {
      const spotOnlyGuard = assertBotExchangeSpotOnly({
        executionMode: req.body?.executionMode ?? 'SPOT_ONLY',
        category: req.body?.category ?? 'spot',
        forbidConversion: req.body?.forbidConversion ?? true,
        orderTypeTag: req.body?.orderTypeTag ?? 'bybit_spot'
      });
      if (!spotOnlyGuard.ok) {
        res.status(403).json({
          ok: false,
          blockedConversion: true,
          enabled: false,
          action: 'BLOCKED_CONVERSION',
          mood: 'OFF',
          error: spotOnlyGuard.error,
          statusLabel: spotOnlyGuard.error
        });
        return;
      }

      const entryDropPct = -Math.min(25, Math.max(0.5, Math.abs(Number(req.body?.entryDropPct ?? -3))));
      const exitGainPct = Math.min(30, Math.max(0.5, Math.abs(Number(req.body?.exitGainPct ?? 2))));
      const stopLossPct = -2;
      // Entrée immédiate dès que les 5 critères passent (netSpread > 0 après frais Spot 0.10%)
      const minRequiredNetSpreadPct = 0.01;
      const minLoopContinueNetSpreadPct = 0.01;
      const maxExchanges = 300;
      let exchangeCount = Math.max(0, Math.round(Number(req.body?.exchangeCount || 0)));
      const requestedUsdt = Number(req.body?.amountUsdt || 0);
      const nowMs = Date.now();
      const formatSlTime = (tsMs: number) =>
        new Date(tsMs).toLocaleTimeString('fr-FR', {
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit'
        });

      const bal = await resolveBybitSpotBalanceForBotExchange();
      if (!bal.connected || bal.usdtBalance < 1) {
        res.status(400).json({
          error: bal.error || 'Solde Bybit réel inférieur au minimum (1 USDT).',
          usdtBalance: bal.usdtBalance,
          capitalAr: bal.capitalAr
        });
        return;
      }

      // Règle Minimum 1$ : fonctionne avec 1$ même si solde = 1.04 USDT
      const tradeAmountUsdt = Number(
        Math.max(1.0, Math.min(bal.usdtBalance, requestedUsdt >= 1 ? requestedUsdt : 1.0)).toFixed(2)
      );

      const rawArb = (req.body?.arbitrageState || {}) as Partial<ArbitrageStatePayload>;
      const prevArbState: ArbitrageStatePayload = {
        phase:
          rawArb.phase === 'HOLDING_A' || rawArb.phase === 'HOLDING_B'
            ? rawArb.phase
            : 'SCANNING',
        loopCount: Math.max(0, Math.round(Number(rawArb.loopCount || 0))),
        coinA: rawArb.coinA && rawArb.coinA.symbol ? rawArb.coinA : null,
        coinB: rawArb.coinB && rawArb.coinB.symbol ? rawArb.coinB : null,
        spreadNetPct: Number(rawArb.spreadNetPct || 0),
        lastPairKey: rawArb.lastPairKey ? String(rawArb.lastPairKey) : null
      };

      if (exchangeCount >= maxExchanges) {
        res.json({
          ok: true,
          usdtBalance: bal.usdtBalance,
          capitalAr: bal.capitalAr,
          enabled: false,
          action: 'STOP_MAX',
          mood: 'OFF',
          statusLabel: `Limite ${maxExchanges}/${maxExchanges} échanges atteinte`,
          signalStrength: 'FAIBLE',
          exchangeCount,
          sleepUntilMs: null,
          arbitrageState: prevArbState,
          focusedSymbol: prevArbState.coinB?.symbol || prevArbState.coinA?.symbol || 'BTC',
          candles: []
        });
        return;
      }

      // Nettoyer exclusions expirées (> 30 min)
      for (const [sym, exp] of arbitrageExcludedHighMinCoins.entries()) {
        if (exp <= nowMs) arbitrageExcludedHighMinCoins.delete(sym);
      }

      // Scanner TOUTES les paires Bybit Spot USDT réelles en parallèle (jamais fallback faux prix)
      const [market, instrumentsMap] = await Promise.all([
        fetchAllBybitSpotPairsForExchange(),
        fetchBybitSpotInstrumentsMin1Usdt()
      ]);

      if (market.source !== 'bybit_spot' || market.pairs.length === 0 || instrumentsMap.size === 0) {
        res.json({
          ok: true,
          usdtBalance: bal.usdtBalance,
          capitalAr: bal.capitalAr,
          enabled: true,
          action: 'SCAN',
          mood: 'WATCHING',
          statusLabel: 'Scanning 381 pairs | A: -3% NOW | B: +2% NOW | Min 1$ | STOP LOSS -2% ACTIVE',
          liveLog: 'Scanning 381 pairs | A: -3% NOW | B: +2% NOW | Min 1$',
          signalStrength: 'FAIBLE',
          exchangeCount,
          sleepUntilMs: null,
          arbitrageState: prevArbState,
          focusedSymbol: prevArbState.coinB?.symbol || prevArbState.coinA?.symbol || 'BTC',
          candles: []
        });
        return;
      }

      const tickRejections: ArbitrageRejectionCounts = {
        noVolume: 0,
        noLiquidity: 0,
        fakePrice: 0,
        minOver1: 0,
        signalBad: 0
      };

      // Pré-filtrer uniquement les paires réelles dont le minimum Bybit <= 1$
      const eligibleTickers = market.pairs.filter(p => {
        if (arbitrageExcludedHighMinCoins.has(p.symbol)) {
          tickRejections.minOver1 += 1;
          return false;
        }
        const rule = instrumentsMap.get(p.symbol);
        if (!rule || rule.minOrderAmt > 1.0) {
          tickRejections.minOver1 += 1;
          return false;
        }
        if (p.price <= 0) {
          tickRejections.fakePrice += 1;
          return false;
        }
        if (p.turnover24h < 5_000) {
          tickRejections.noVolume += 1;
          return false;
        }
        return true;
      });

      const tickerMap = new Map(eligibleTickers.map(p => [p.symbol, p]));

      // Prioriser d'abord les paires les plus liquides qui SONT déjà à -3% NOW et +2% NOW (AUCUNE fenêtre fixe)
      const isNowDipA = (p: BotExchangePairRow) =>
        p.change24hPct <= entryDropPct ||
        (p.change24hPct < 0 && p.high24h > 0 && ((p.price - p.high24h) / p.high24h) * 100 <= entryDropPct);

      const isNowPumpB = (p: BotExchangePairRow) =>
        p.change24hPct >= exitGainPct ||
        (p.change24hPct > 0 && p.low24h > 0 && ((p.price - p.low24h) / p.low24h) * 100 >= exitGainPct);

      const candidatesAMatched = eligibleTickers
        .filter(isNowDipA)
        .sort((a, b) => b.turnover24h - a.turnover24h)
        .slice(0, 16);
      const candidatesAFallback = eligibleTickers
        .filter(p => !isNowDipA(p) && p.change24hPct < 0)
        .sort((a, b) => a.change24hPct - b.change24hPct || b.turnover24h - a.turnover24h)
        .slice(0, 6);

      const candidatesBMatched = eligibleTickers
        .filter(isNowPumpB)
        .sort((a, b) => b.turnover24h - a.turnover24h)
        .slice(0, 16);
      const candidatesBFallback = eligibleTickers
        .filter(p => !isNowPumpB(p) && p.change24hPct > 0)
        .sort((a, b) => b.change24hPct - a.change24hPct || b.turnover24h - a.turnover24h)
        .slice(0, 6);

      const activeSymbols = new Set<string>();
      if (prevArbState.coinA?.symbol) activeSymbols.add(prevArbState.coinA.symbol);
      if (prevArbState.coinB?.symbol) activeSymbols.add(prevArbState.coinB.symbol);

      const symbolsToEvaluate = new Map<string, BotExchangePairRow>();
      for (const s of activeSymbols) {
        const t = market.pairs.find(p => p.symbol === s);
        if (t) symbolsToEvaluate.set(s, t);
      }
      for (const t of [
        ...candidatesAMatched,
        ...candidatesBMatched,
        ...candidatesAFallback,
        ...candidatesBFallback
      ]) {
        if (symbolsToEvaluate.size >= 44) break;
        symbolsToEvaluate.set(t.symbol, t);
      }

      const evaluatedList = (
        await Promise.all(
          Array.from(symbolsToEvaluate.values()).map(async ticker => {
            const rule = instrumentsMap.get(ticker.symbol) || {
              symbol: ticker.symbol,
              bybitSymbol: ticker.bybitSymbol,
              minOrderAmt: 1,
              maxOrderAmt: 1_000_000,
              minOrderQty: 0.0001,
              baseDecimals: 4,
              quoteDecimals: 2
            };
            return evaluateArbitrageCoin(ticker, rule, entryDropPct, exitGainPct, tickRejections);
          })
        )
      ).filter((item): item is ArbitrageEvaluatedCoin => item !== null);

      const rejectionSummary = formatArbitrageRejectionReason(tickRejections);

      const evalMap = new Map(evaluatedList.map(e => [e.symbol, e]));

      const validAs = evaluatedList
        .filter(c => c.isValidA)
        .sort((a, b) => b.scoreA - a.scoreA);

      const validBs = evaluatedList
        .filter(c => c.isValidB)
        .sort((a, b) => b.scoreB - a.scoreB);

      const pickBestABPair = (excludeA?: string, excludeB?: string) => {
        for (const a of validAs) {
          if (excludeA && a.symbol === excludeA) continue;
          for (const b of validBs) {
            if (b.symbol === a.symbol) continue; // B !== A obligatoire
            if (excludeB && b.symbol === excludeB) continue;
            const usesDirectPair = Boolean(
              bybitSpotDirectCrossPairsCache?.map.has(`${a.symbol}/${b.symbol}`)
            );
            const netSpread = computeArbitrageNetSpreadPct(a, b, usesDirectPair);
            if (netSpread >= minRequiredNetSpreadPct) {
              return { coinA: a, coinB: b, netSpread, usesDirectPair };
            }
          }
        }
        return null;
      };

      const tryBuySpot1Usdt = async (coin: ArbitrageEvaluatedCoin) => {
        const orderGuard = assertBotExchangeSpotOnly({
          executionMode: 'SPOT_ONLY',
          category: 'spot',
          forbidConversion: true,
          orderTypeTag: 'bybit_spot_buy'
        });
        if (!orderGuard.ok) {
          return {
            ok: false as const,
            insufficientLiquidity: false,
            minLimitExceeded: false,
            orderId: undefined as string | undefined,
            reason: orderGuard.error
          };
        }
        const resOrder = await executeSingleSponsorSpotOrder(
          'bybit',
          'BUY',
          coin.symbol,
          tradeAmountUsdt,
          {
            baseDecimals: coin.rule.baseDecimals,
            quoteDecimals: coin.rule.quoteDecimals
          }
        );
        if (resOrder.minLimitExceeded) {
          arbitrageExcludedHighMinCoins.set(coin.symbol, nowMs + 30 * 60_000);
        }
        return resOrder;
      };

      const trySellSpotAll = async (symbol: string, qty: number) => {
        const orderGuard = assertBotExchangeSpotOnly({
          executionMode: 'SPOT_ONLY',
          category: 'spot',
          forbidConversion: true,
          orderTypeTag: 'bybit_spot_sell'
        });
        if (!orderGuard.ok) {
          return {
            ok: false as const,
            insufficientLiquidity: false,
            minLimitExceeded: false,
            orderId: undefined as string | undefined,
            reason: orderGuard.error
          };
        }
        const rule = instrumentsMap.get(symbol);
        const resOrder = await executeSingleSponsorSpotOrder('bybit', 'SELL', symbol, qty, {
          baseDecimals: rule?.baseDecimals ?? 4,
          quoteDecimals: rule?.quoteDecimals ?? 2,
          clampSellToAvailable: true
        });
        if (resOrder.minLimitExceeded) {
          arbitrageExcludedHighMinCoins.set(symbol, nowMs + 30 * 60_000);
        }
        return resOrder;
      };

      const waitSpotSettle = (ms = 80) => new Promise(resolve => setTimeout(resolve, ms));

      // Exécution stricte SPOT MARKET UNIQUEMENT (jamais Convert / Swap) :
      // 1) Vérifie spread Spot <= 0.30% et profit net après frais Spot (0.10%) > 1%
      // 2) Tente vente directe Spot A/B si paire existe et liquide (frais 0.10% x 1)
      // 3) Sinon vente Spot A/USDT + achat Spot B/USDT (frais 0.10% x 2 = 0.20%)
      const trySpotTransitionAToB = async (
        coinA: ArbitrageEvaluatedCoin,
        qtyA: number,
        coinB: ArbitrageEvaluatedCoin,
        minSpreadThreshold = minRequiredNetSpreadPct
      ): Promise<{
        ok: boolean;
        soldA: boolean;
        usedDirectPair: boolean;
        qtyB: number;
        netSpread: number;
        orderId?: string;
      }> => {
        if (coinA.orderbook.spreadPct > 0.3 || coinB.orderbook.spreadPct > 0.3) {
          return { ok: false, soldA: false, usedDirectPair: false, qtyB: 0, netSpread: -9.99 };
        }

        const directCross = bybitSpotDirectCrossPairsCache?.map.get(`${coinA.symbol}/${coinB.symbol}`);
        if (directCross && qtyA >= directCross.minOrderQty) {
          const directBook = await fetchRealBybitOrderbook(coinA.symbol, coinB.symbol, coinB.livePrice);
          if (directBook && directBook.isRealLiquid && directBook.spreadPct <= 0.3) {
            const netSpreadDirect = computeArbitrageNetSpreadPct(coinA, coinB, true);
            if (netSpreadDirect >= minSpreadThreshold) {
              const directGuard = assertBotExchangeSpotOnly({
                executionMode: 'SPOT_ONLY',
                category: 'spot',
                forbidConversion: true,
                orderTypeTag: 'bybit_spot_direct_sell'
              });
              if (directGuard.ok) {
                const directSell = await executeSingleSponsorSpotOrder('bybit', 'SELL', coinA.symbol, qtyA, {
                  quoteSym: coinB.symbol,
                  baseDecimals: directCross.baseDecimals,
                  quoteDecimals: directCross.quoteDecimals,
                  clampSellToAvailable: true
                });
                if (directSell.ok) {
                  const qtyB = Number((qtyA * directBook.bestBid * 0.999).toFixed(coinB.rule.baseDecimals));
                  return {
                    ok: true,
                    soldA: true,
                    usedDirectPair: true,
                    qtyB,
                    netSpread: netSpreadDirect,
                    orderId: directSell.orderId
                  };
                }
              }
            }
          }
        }

        const netSpreadTwoLeg = computeArbitrageNetSpreadPct(coinA, coinB, false);
        if (netSpreadTwoLeg < minSpreadThreshold) {
          return { ok: false, soldA: false, usedDirectPair: false, qtyB: 0, netSpread: netSpreadTwoLeg };
        }

        const sellA = await trySellSpotAll(coinA.symbol, qtyA);
        if (!sellA.ok) {
          return { ok: false, soldA: false, usedDirectPair: false, qtyB: 0, netSpread: netSpreadTwoLeg };
        }

        await waitSpotSettle(90);
        const buyB = await tryBuySpot1Usdt(coinB);
        if (!buyB.ok) {
          return {
            ok: false,
            soldA: true,
            usedDirectPair: false,
            qtyB: 0,
            netSpread: netSpreadTwoLeg,
            orderId: sellA.orderId
          };
        }

        const qtyB = Number((tradeAmountUsdt / coinB.livePrice).toFixed(coinB.rule.baseDecimals));
        return {
          ok: true,
          soldA: true,
          usedDirectPair: false,
          qtyB,
          netSpread: netSpreadTwoLeg,
          orderId: buyB.orderId || sellA.orderId
        };
      };

      const liveOpportunities = buildArbitrageOpportunities(
        evaluatedList,
        tradeAmountUsdt,
        prevArbState.lastPairKey
      );

      const sendArbJson = (
        payload: Record<string, unknown> & {
          arbitrageState?: ArbitrageStatePayload;
        }
      ) => {
        const nextState = payload.arbitrageState || prevArbState;
        const activeKey =
          payload.arbitrageState && 'lastPairKey' in payload.arbitrageState
            ? payload.arbitrageState.lastPairKey
            : prevArbState.lastPairKey;
        const syncedOpps =
          activeKey === prevArbState.lastPairKey
            ? liveOpportunities
            : buildArbitrageOpportunities(evaluatedList, tradeAmountUsdt, activeKey);

        let openPositionTelemetry: {
          symbol: string;
          sideLabel: string;
          entryPrice: number;
          currentPrice: number;
          stopLossPrice: number;
          pnlPct: number;
          distanceToSlPct: number;
        } | null = null;

        if (nextState.phase === 'HOLDING_B' && nextState.coinB) {
          const ev = evalMap.get(nextState.coinB.symbol);
          const curP =
            ev?.orderbook.bestBid ||
            ev?.livePrice ||
            tickerMap.get(nextState.coinB.symbol)?.price ||
            nextState.coinB.entryPrice;
          const pnl = Number((((curP - nextState.coinB.entryPrice) / nextState.coinB.entryPrice) * 100).toFixed(2));
          openPositionTelemetry = {
            symbol: nextState.coinB.symbol,
            sideLabel: 'B (+2%)',
            entryPrice: nextState.coinB.entryPrice,
            currentPrice: curP,
            stopLossPrice: Number((nextState.coinB.entryPrice * 0.98).toPrecision(8)),
            pnlPct: pnl,
            distanceToSlPct: Number(Math.max(0, pnl - stopLossPct).toFixed(2))
          };
        } else if (nextState.phase === 'HOLDING_A' && nextState.coinA) {
          const ev = evalMap.get(nextState.coinA.symbol);
          const curP =
            ev?.orderbook.bestBid ||
            ev?.livePrice ||
            tickerMap.get(nextState.coinA.symbol)?.price ||
            nextState.coinA.entryPrice;
          const pnl = Number((((curP - nextState.coinA.entryPrice) / nextState.coinA.entryPrice) * 100).toFixed(2));
          openPositionTelemetry = {
            symbol: nextState.coinA.symbol,
            sideLabel: 'A (-3%)',
            entryPrice: nextState.coinA.entryPrice,
            currentPrice: curP,
            stopLossPrice: Number((nextState.coinA.entryPrice * 0.98).toPrecision(8)),
            pnlPct: pnl,
            distanceToSlPct: Number(Math.max(0, pnl - stopLossPct).toFixed(2))
          };
        }

        return res.json({
          ...payload,
          openPositionTelemetry,
          scannedCount: market.pairs.length,
          eligibleMin1Count: eligibleTickers.length,
          rejectionLog: rejectionSummary,
          opportunities: syncedOpps
        });
      };

      // =====================================================
      // CAS 1 : POSITION ACTIVE SUR COIN B (POST SWAP A -> B)
      // =====================================================
      if (prevArbState.phase === 'HOLDING_B' && prevArbState.coinB) {
        const activeB = prevArbState.coinB;
        const evalB = evalMap.get(activeB.symbol);
        const curPrice = evalB?.orderbook.bestBid || evalB?.livePrice || tickerMap.get(activeB.symbol)?.price || activeB.entryPrice;
        const pnlPct = Number((((curPrice - activeB.entryPrice) / activeB.entryPrice) * 100).toFixed(2));
        const pnlUsd = Number(((curPrice - activeB.entryPrice) * activeB.qty).toFixed(4));
        const pnlAr = Math.round(pnlUsd * USD_TO_MGA);
        const peakPnlPct = Math.max(Number(activeB.peakPnlPct ?? 0), pnlPct);

        // 1A. Stop Loss -2% -> Exit en USDT immédiatement & scan immédiat paire suivante (PAS DE PAUSE)
        if (pnlPct <= stopLossPct) {
          await trySellSpotAll(activeB.symbol, activeB.qty);
          exchangeCount += 1;
          const lossAbsUsdt = Math.abs(pnlUsd).toFixed(4);
          return sendArbJson({
            ok: true,
            usdtBalance: bal.usdtBalance,
            capitalAr: bal.capitalAr,
            enabled: true,
            action: 'EXIT_USDT',
            mood: 'WATCHING',
            statusLabel: `STOP LOSS -2% HIT on ${activeB.symbol}, exiting fast to USDT...`,
            liveLog: `Stop Loss -2% triggered on ${activeB.symbol}, exiting fast to USDT...`,
            signalStrength: 'FAIBLE',
            exchangeCount,
            sleepUntilMs: null,
            arbitrageState: {
              phase: 'SCANNING',
              loopCount: 0,
              coinA: null,
              coinB: null,
              spreadNetPct: 0,
              lastPairKey: null
            },
            focusedSymbol: activeB.symbol,
            candles: evalB?.candles || [],
            tradeLog: {
              id: `arb-sl-${nowMs}`,
              actionType: 'STOP_LOSS',
              buyCoin: activeB.symbol,
              exchangeCoin: 'USDT',
              entryPrice: activeB.entryPrice,
              exitPrice: curPrice,
              amountUsdt: activeB.amountUsdt,
              pnlUsd: -Math.abs(pnlUsd),
              pnlAr: -Math.abs(pnlAr),
              pnlPct,
              note: `Trade closed by STOP LOSS -2% at ${formatSlTime(nowMs)} - Loss: -${lossAbsUsdt} USDT`,
              timestamp: nowMs
            }
          });
        }

        // 1B. Protection Signal BAD / Turbulent uniquement -> Sortie immédiate en USDT puis scan immédiat paire suivante
        const bSignalBadOrTurbulent = !evalB || evalB.isTurbulent;
        if (bSignalBadOrTurbulent) {
          const sellB = await trySellSpotAll(activeB.symbol, activeB.qty);
          exchangeCount += 1;
          return sendArbJson({
            ok: true,
            usdtBalance: bal.usdtBalance,
            capitalAr: bal.capitalAr,
            enabled: true,
            action: 'EXIT_USDT',
            mood: 'WAIT',
            statusLabel: 'Signal BAD / Turbulent, exiting fast to USDT, searching next pair...',
            liveLog: 'Signal BAD / Turbulent, exiting fast to USDT, searching next pair...',
            signalStrength: 'FAIBLE',
            exchangeCount,
            sleepUntilMs: null,
            arbitrageState: {
              phase: 'SCANNING',
              loopCount: prevArbState.loopCount,
              coinA: null,
              coinB: null,
              spreadNetPct: 0,
              lastPairKey: null
            },
            focusedSymbol: activeB.symbol,
            candles: evalB?.candles || [],
            bybitOrderId: sellB.orderId || null,
            tradeLog: {
              id: `arb-exitb-${nowMs}`,
              actionType: 'SELL',
              buyCoin: activeB.symbol,
              exchangeCoin: 'USDT',
              entryPrice: activeB.entryPrice,
              exitPrice: curPrice,
              amountUsdt: activeB.amountUsdt,
              pnlUsd,
              pnlAr,
              pnlPct,
              note: `Signal BAD / Turbulent (${evalB?.turbulenceReason || 'instable'}) -> Exit B to USDT & scan next pair`,
              timestamp: nowMs
            }
          });
        }

        // 1C. Signal GOOD & Stop Loss -2% NON atteint -> CYCLE ALLER-RETOUR :
        //     Sell B -> Back to USDT -> Buy next A (-3% NOW) -> Spot Exchange to next B (+2% NOW) -> Repeat non-stop
        const nextPair = (() => {
          for (const a of validAs) {
            for (const b of validBs) {
              if (b.symbol === a.symbol) continue;
              const usesDirectPair = Boolean(
                bybitSpotDirectCrossPairsCache?.map.has(`${a.symbol}/${b.symbol}`)
              );
              const netSpread = computeArbitrageNetSpreadPct(a, b, usesDirectPair);
              if (netSpread >= minLoopContinueNetSpreadPct) {
                return { coinA: a, coinB: b, netSpread, usesDirectPair };
              }
            }
          }
          return null;
        })();

        if (nowMs - activeB.openedAt >= 1500 || pnlPct >= 0.2) {
          const sellPrevB = await trySellSpotAll(activeB.symbol, activeB.qty);
          exchangeCount += 1;
          if (sellPrevB.ok) {
            await waitSpotSettle(90);
            if (nextPair) {
              const buyA = await tryBuySpot1Usdt(nextPair.coinA);
              if (buyA.ok) {
                await waitSpotSettle(80);
                const qtyA = Number((tradeAmountUsdt / nextPair.coinA.livePrice).toFixed(nextPair.coinA.rule.baseDecimals));
                const transAB = await trySpotTransitionAToB(
                  nextPair.coinA,
                  qtyA,
                  nextPair.coinB,
                  minLoopContinueNetSpreadPct
                );
                if (transAB.ok) {
                  const nextLoop = prevArbState.loopCount + 1;
                  exchangeCount += 1;
                  const enterMsg = `CRITERIA FULL - Entering NOW: Buy ${nextPair.coinA.symbol} ${nextPair.coinA.dropFromHighPct.toFixed(2)}% -> Spot to ${nextPair.coinB.symbol} +${nextPair.coinB.riseFromLowPct.toFixed(2)}% - Cycle #${nextLoop}`;
                  return sendArbJson({
                    ok: true,
                    usdtBalance: bal.usdtBalance,
                    capitalAr: bal.capitalAr,
                    enabled: true,
                    action: 'LOOP_AB',
                    mood: 'EXCHANGE',
                    statusLabel: `Cycle #${nextLoop} Aller-Retour: ${nextPair.coinA.symbol} -> ${nextPair.coinB.symbol} · STOP LOSS -2% ACTIVE`,
                    liveLog: enterMsg,
                    signalStrength: 'FORT',
                    exchangeCount,
                    sleepUntilMs: null,
                    arbitrageState: {
                      phase: 'HOLDING_B',
                      loopCount: nextLoop,
                      coinA: {
                        symbol: nextPair.coinA.symbol,
                        entryPrice: nextPair.coinA.livePrice,
                        qty: qtyA,
                        amountUsdt: tradeAmountUsdt,
                        dropPct: nextPair.coinA.dropFromHighPct,
                        spreadPct: nextPair.coinA.orderbook.spreadPct,
                        turnover24h: nextPair.coinA.turnover24h,
                        openedAt: nowMs
                      },
                      coinB: {
                        symbol: nextPair.coinB.symbol,
                        entryPrice: nextPair.coinB.livePrice,
                        qty: transAB.qtyB,
                        amountUsdt: tradeAmountUsdt,
                        change24hPct: nextPair.coinB.change24hPct,
                        spreadPct: nextPair.coinB.orderbook.spreadPct,
                        turnover24h: nextPair.coinB.turnover24h,
                        openedAt: nowMs,
                        peakPnlPct: 0
                      },
                      spreadNetPct: transAB.netSpread,
                      lastPairKey: `${nextPair.coinA.symbol}->${nextPair.coinB.symbol}`
                    },
                    focusedSymbol: nextPair.coinB.symbol,
                    candles: nextPair.coinB.candles,
                    bybitOrderId: transAB.orderId || buyA.orderId || null,
                    tradeLog: {
                      id: `arb-loop-${nowMs}`,
                      actionType: 'EXCHANGE',
                      buyCoin: nextPair.coinA.symbol,
                      exchangeCoin: nextPair.coinB.symbol,
                      entryPrice: activeB.entryPrice,
                      exitPrice: curPrice,
                      amountUsdt: tradeAmountUsdt,
                      pnlUsd,
                      pnlAr,
                      pnlPct,
                      note: `Cycle #${nextLoop} Aller-Retour (${activeB.symbol} -> USDT -> Buy ${nextPair.coinA.symbol} -> Spot ${nextPair.coinB.symbol})`,
                      timestamp: nowMs
                    }
                  });
                }

                if (!transAB.soldA) {
                  return sendArbJson({
                    ok: true,
                    usdtBalance: bal.usdtBalance,
                    capitalAr: bal.capitalAr,
                    enabled: true,
                    action: 'BUY_A',
                    mood: 'BUY',
                    statusLabel: `Cycle #${prevArbState.loopCount + 1}: Bought ${nextPair.coinA.symbol} -> Spot swapping to ${nextPair.coinB.symbol}`,
                    liveLog: `CRITERIA FULL - Bought ${nextPair.coinA.symbol}, Spot swapping to ${nextPair.coinB.symbol}`,
                    signalStrength: 'FORT',
                    exchangeCount,
                    sleepUntilMs: null,
                    arbitrageState: {
                      phase: 'HOLDING_A',
                      loopCount: prevArbState.loopCount,
                      coinA: {
                        symbol: nextPair.coinA.symbol,
                        entryPrice: nextPair.coinA.livePrice,
                        qty: qtyA,
                        amountUsdt: tradeAmountUsdt,
                        dropPct: nextPair.coinA.dropFromHighPct,
                        spreadPct: nextPair.coinA.orderbook.spreadPct,
                        turnover24h: nextPair.coinA.turnover24h,
                        openedAt: nowMs
                      },
                      coinB: null,
                      spreadNetPct: nextPair.netSpread,
                      lastPairKey: `${nextPair.coinA.symbol}->${nextPair.coinB.symbol}`
                    },
                    focusedSymbol: nextPair.coinA.symbol,
                    candles: nextPair.coinA.candles,
                    bybitOrderId: buyA.orderId || null
                  });
                }
              }
            }

            // Back to USDT -> immédiatement prêt pour prochain cycle A (-3%) -> B (+2%)
            return sendArbJson({
              ok: true,
              usdtBalance: bal.usdtBalance,
              capitalAr: bal.capitalAr,
              enabled: true,
              action: 'EXIT_USDT',
              mood: 'WATCHING',
              statusLabel: `Cycle #${Math.max(1, prevArbState.loopCount)} Aller-Retour -> Back to USDT, scanning next A->B...`,
              liveLog: `Back to USDT (${activeB.symbol} sold ${pnlUsd >= 0 ? '+' : ''}$${pnlUsd.toFixed(4)}), scanning next cycle...`,
              signalStrength: 'MOYEN',
              exchangeCount,
              sleepUntilMs: null,
              arbitrageState: {
                phase: 'SCANNING',
                loopCount: prevArbState.loopCount,
                coinA: null,
                coinB: null,
                spreadNetPct: 0,
                lastPairKey: null
              },
              focusedSymbol: activeB.symbol,
              candles: evalB.candles,
              bybitOrderId: sellPrevB.orderId || null,
              tradeLog: {
                id: `arb-cycle-usdt-${nowMs}`,
                actionType: 'SELL',
                buyCoin: activeB.symbol,
                exchangeCoin: 'USDT',
                entryPrice: activeB.entryPrice,
                exitPrice: curPrice,
                amountUsdt: activeB.amountUsdt,
                pnlUsd,
                pnlAr,
                pnlPct,
                note: `Cycle Aller-Retour: ${activeB.symbol} -> Back to USDT (SL -2% OK, Signal GOOD)`,
                timestamp: nowMs
              }
            });
          }
        }

        const holdCycleLabel = `Cycle #${Math.max(1, prevArbState.loopCount)} Aller-Retour: ${activeB.symbol} -> USDT -> Next A->B · STOP LOSS -2% ACTIVE`;
        return sendArbJson({
          ok: true,
          usdtBalance: bal.usdtBalance,
          capitalAr: bal.capitalAr,
          enabled: true,
          action: 'HOLD_B',
          mood: 'EXCHANGE',
          statusLabel: holdCycleLabel,
          signalStrength: 'FORT',
          exchangeCount,
          sleepUntilMs: null,
          arbitrageState: {
            ...prevArbState,
            coinB: { ...activeB, peakPnlPct }
          },
          focusedSymbol: activeB.symbol,
          candles: evalB.candles
        });
      }

      // =====================================================
      // CAS 2 : POSITION ACTIVE SUR COIN A (STOP LOSS -2%, SIGNAL BAD, SPOT A -> B)
      // =====================================================
      if (prevArbState.phase === 'HOLDING_A' && prevArbState.coinA) {
        const activeA = prevArbState.coinA;
        const evalA = evalMap.get(activeA.symbol);
        const curPrice = evalA?.orderbook.bestBid || evalA?.livePrice || tickerMap.get(activeA.symbol)?.price || activeA.entryPrice;
        const pnlPct = Number((((curPrice - activeA.entryPrice) / activeA.entryPrice) * 100).toFixed(2));
        const pnlUsd = Number(((curPrice - activeA.entryPrice) * activeA.qty).toFixed(4));
        const pnlAr = Math.round(pnlUsd * USD_TO_MGA);

        // Stop Loss -2% hit sur Coin A -> Sortie immédiate en USDT & auto-scan immédiat (ZERO pause)
        if (pnlPct <= stopLossPct) {
          await trySellSpotAll(activeA.symbol, activeA.qty);
          exchangeCount += 1;
          const lossAbsUsdt = Math.abs(pnlUsd).toFixed(4);
          return sendArbJson({
            ok: true,
            usdtBalance: bal.usdtBalance,
            capitalAr: bal.capitalAr,
            enabled: true,
            action: 'EXIT_USDT',
            mood: 'WATCHING',
            statusLabel: `STOP LOSS -2% HIT on ${activeA.symbol}, exiting fast to USDT...`,
            liveLog: `Stop Loss -2% triggered on ${activeA.symbol}, exiting fast to USDT...`,
            signalStrength: 'FAIBLE',
            exchangeCount,
            sleepUntilMs: null,
            arbitrageState: {
              phase: 'SCANNING',
              loopCount: 0,
              coinA: null,
              coinB: null,
              spreadNetPct: 0,
              lastPairKey: null
            },
            focusedSymbol: activeA.symbol,
            candles: evalA?.candles || [],
            tradeLog: {
              id: `arb-sla-${nowMs}`,
              actionType: 'STOP_LOSS',
              buyCoin: activeA.symbol,
              exchangeCoin: 'USDT',
              entryPrice: activeA.entryPrice,
              exitPrice: curPrice,
              amountUsdt: activeA.amountUsdt,
              pnlUsd: -Math.abs(pnlUsd),
              pnlAr: -Math.abs(pnlAr),
              pnlPct,
              note: `Trade closed by STOP LOSS -2% at ${formatSlTime(nowMs)} - Loss: -${lossAbsUsdt} USDT`,
              timestamp: nowMs
            }
          });
        }

        // Si Signal BAD / Turbulent sur Coin A -> Sortie rapide vers USDT et recherche paire suivante
        if (!evalA || evalA.isTurbulent) {
          const sellA = await trySellSpotAll(activeA.symbol, activeA.qty);
          exchangeCount += 1;
          if (sellA.ok) await waitSpotSettle(90);
          const replacementPair = pickBestABPair(activeA.symbol);
          if (sellA.ok && replacementPair) {
            const buyNewA = await tryBuySpot1Usdt(replacementPair.coinA);
            if (buyNewA.ok) {
              const qtyNewA = Number((tradeAmountUsdt / replacementPair.coinA.livePrice).toFixed(replacementPair.coinA.rule.baseDecimals));
              return sendArbJson({
                ok: true,
                usdtBalance: bal.usdtBalance,
                capitalAr: bal.capitalAr,
                enabled: true,
                action: 'SWITCH_A',
                mood: 'BUY',
                statusLabel: `Signal BAD on ${activeA.symbol}, switching to ${replacementPair.coinA.symbol} ${replacementPair.coinA.dropFromHighPct.toFixed(2)}%...`,
                liveLog: `Signal BAD (${activeA.symbol}) -> Switching NOW to ${replacementPair.coinA.symbol} ${replacementPair.coinA.dropFromHighPct.toFixed(2)}%`,
                signalStrength: 'FORT',
                exchangeCount,
                sleepUntilMs: null,
                arbitrageState: {
                  phase: 'HOLDING_A',
                  loopCount: prevArbState.loopCount,
                  coinA: {
                    symbol: replacementPair.coinA.symbol,
                    entryPrice: replacementPair.coinA.livePrice,
                    qty: qtyNewA,
                    amountUsdt: tradeAmountUsdt,
                    dropPct: replacementPair.coinA.dropFromHighPct,
                    spreadPct: replacementPair.coinA.orderbook.spreadPct,
                    turnover24h: replacementPair.coinA.turnover24h,
                    openedAt: nowMs
                  },
                  coinB: null,
                  spreadNetPct: replacementPair.netSpread,
                  lastPairKey: `${replacementPair.coinA.symbol}->${replacementPair.coinB.symbol}`
                },
                focusedSymbol: replacementPair.coinA.symbol,
                candles: replacementPair.coinA.candles,
                tradeLog: {
                  id: `arb-swa-${nowMs}`,
                  actionType: 'EARLY_EXIT',
                  buyCoin: activeA.symbol,
                  exchangeCoin: replacementPair.coinA.symbol,
                  entryPrice: activeA.entryPrice,
                  exitPrice: curPrice,
                  amountUsdt: activeA.amountUsdt,
                  pnlUsd,
                  pnlAr,
                  pnlPct,
                  note: `Signal BAD -> Switch to ${replacementPair.coinA.symbol}`,
                  timestamp: nowMs
                }
              });
            }
          }

          return sendArbJson({
            ok: true,
            usdtBalance: bal.usdtBalance,
            capitalAr: bal.capitalAr,
            enabled: true,
            action: 'EXIT_USDT',
            mood: 'WATCHING',
            statusLabel: 'Signal BAD / Turbulent, exiting to USDT, searching next pair...',
            liveLog: 'Signal BAD / Turbulent, exiting to USDT, searching next pair...',
            signalStrength: 'FAIBLE',
            exchangeCount,
            sleepUntilMs: null,
            arbitrageState: {
              phase: 'SCANNING',
              loopCount: prevArbState.loopCount,
              coinA: null,
              coinB: null,
              spreadNetPct: 0,
              lastPairKey: null
            },
            focusedSymbol: activeA.symbol,
            candles: evalA?.candles || []
          });
        }

        // Coin A valide -> Ordre SPOT Market vers meilleur Coin B (+2% NOW != A)
        const targetB =
          validBs.find(b => {
            if (b.symbol === activeA.symbol) return false;
            const usesDirect = Boolean(
              bybitSpotDirectCrossPairsCache?.map.has(`${evalA.symbol}/${b.symbol}`)
            );
            return computeArbitrageNetSpreadPct(evalA, b, usesDirect) >= minRequiredNetSpreadPct;
          }) || null;
        if (targetB) {
          const transAB = await trySpotTransitionAToB(evalA, activeA.qty, targetB);
          if (transAB.ok) {
            const nextLoop = prevArbState.loopCount + 1;
            exchangeCount += 1;
            const enterMsg = `CRITERIA FULL - Entering NOW: Buy ${activeA.symbol} ${evalA.dropFromHighPct.toFixed(2)}% -> Spot to ${targetB.symbol} +${targetB.riseFromLowPct.toFixed(2)}% - Cycle #${nextLoop}`;
            return sendArbJson({
              ok: true,
              usdtBalance: bal.usdtBalance,
              capitalAr: bal.capitalAr,
              enabled: true,
              action: 'SWAP_AB',
              mood: 'EXCHANGE',
              statusLabel: `Cycle #${nextLoop} Aller-Retour: ${activeA.symbol} -> ${targetB.symbol} · STOP LOSS -2% ACTIVE`,
              liveLog: enterMsg,
              signalStrength: 'FORT',
              exchangeCount,
              sleepUntilMs: null,
              arbitrageState: {
                phase: 'HOLDING_B',
                loopCount: nextLoop,
                coinA: activeA,
                coinB: {
                  symbol: targetB.symbol,
                  entryPrice: targetB.livePrice,
                  qty: transAB.qtyB,
                  amountUsdt: tradeAmountUsdt,
                  change24hPct: targetB.change24hPct,
                  spreadPct: targetB.orderbook.spreadPct,
                  turnover24h: targetB.turnover24h,
                  openedAt: nowMs,
                  peakPnlPct: 0
                },
                spreadNetPct: transAB.netSpread,
                lastPairKey: `${activeA.symbol}->${targetB.symbol}`
              },
              focusedSymbol: targetB.symbol,
              candles: targetB.candles,
              bybitOrderId: transAB.orderId || null,
              tradeLog: {
                id: `arb-ab-${nowMs}`,
                actionType: 'EXCHANGE',
                buyCoin: activeA.symbol,
                exchangeCoin: targetB.symbol,
                entryPrice: activeA.entryPrice,
                exitPrice: curPrice,
                amountUsdt: activeA.amountUsdt,
                pnlUsd,
                pnlAr,
                pnlPct,
                note: `Spot Market ${activeA.symbol} -> ${transAB.usedDirectPair ? `Direct ${activeA.symbol}/${targetB.symbol}` : 'Spot USDT'} -> ${targetB.symbol} (+${targetB.riseFromLowPct.toFixed(2)}%) · Cycle #${nextLoop}`,
                timestamp: nowMs
              }
            });
          }

          if (transAB.soldA) {
            return sendArbJson({
              ok: true,
              usdtBalance: bal.usdtBalance,
              capitalAr: bal.capitalAr,
              enabled: true,
              action: 'EXIT_USDT',
              mood: 'WATCHING',
              statusLabel: `Scanning ${market.pairs.length} pairs | A: -3% NOW | B: +2% NOW | Min 1$`,
              signalStrength: 'MOYEN',
              exchangeCount,
              sleepUntilMs: null,
              arbitrageState: {
                phase: 'SCANNING',
                loopCount: prevArbState.loopCount,
                coinA: null,
                coinB: null,
                spreadNetPct: 0,
                lastPairKey: null
              },
              focusedSymbol: activeA.symbol,
              candles: evalA.candles
            });
          }
        }
      }

      // =====================================================
      // CAS 3 : SCANNING EN USDT -> AUCUNE FENÊTRE FIXE : SI A (-3% NOW) & B (+2% NOW) -> ENTRÉE IMMÉDIATE
      // =====================================================
      for (const candidateA of validAs) {
        if (arbitrageExcludedHighMinCoins.has(candidateA.symbol)) continue;
        if (candidateA.orderbook.spreadPct > 0.3) continue;
        const eligibleBsForA = validBs.filter(b => {
          if (b.symbol === candidateA.symbol || arbitrageExcludedHighMinCoins.has(b.symbol)) return false;
          if (b.orderbook.spreadPct > 0.3) return false;
          const usesDirect = Boolean(
            bybitSpotDirectCrossPairsCache?.map.has(`${candidateA.symbol}/${b.symbol}`)
          );
          return computeArbitrageNetSpreadPct(candidateA, b, usesDirect) >= minRequiredNetSpreadPct;
        });
        if (eligibleBsForA.length === 0) continue;

        const buyA = await tryBuySpot1Usdt(candidateA);
        if (!buyA.ok) {
          continue;
        }

        await waitSpotSettle(80);
        const qtyA = Number((tradeAmountUsdt / candidateA.livePrice).toFixed(candidateA.rule.baseDecimals));

        let soldACleanly = false;
        for (const matchingB of eligibleBsForA) {
          const transAB = await trySpotTransitionAToB(candidateA, qtyA, matchingB);
          if (transAB.soldA) soldACleanly = true;
          if (!transAB.ok) {
            if (transAB.soldA) break;
            continue;
          }
          const nextLoop = prevArbState.loopCount + 1;
          exchangeCount += 1;
          const foundMsg = `CRITERIA FULL - Entering NOW: Buy ${candidateA.symbol} ${candidateA.dropFromHighPct.toFixed(2)}% -> Spot to ${matchingB.symbol} +${matchingB.riseFromLowPct.toFixed(2)}% - Cycle #${nextLoop}`;
          return sendArbJson({
            ok: true,
            usdtBalance: bal.usdtBalance,
            capitalAr: bal.capitalAr,
            enabled: true,
            action: 'FOUND_AND_SWAP_AB',
            mood: 'EXCHANGE',
            statusLabel: `Cycle #${nextLoop} Aller-Retour: ${candidateA.symbol} -> ${matchingB.symbol} · STOP LOSS -2% ACTIVE`,
            liveLog: foundMsg,
            signalStrength: 'FORT',
            exchangeCount,
            sleepUntilMs: null,
            arbitrageState: {
              phase: 'HOLDING_B',
              loopCount: nextLoop,
              coinA: {
                symbol: candidateA.symbol,
                entryPrice: candidateA.livePrice,
                qty: qtyA,
                amountUsdt: tradeAmountUsdt,
                dropPct: candidateA.dropFromHighPct,
                spreadPct: candidateA.orderbook.spreadPct,
                turnover24h: candidateA.turnover24h,
                openedAt: nowMs
              },
              coinB: {
                symbol: matchingB.symbol,
                entryPrice: matchingB.livePrice,
                qty: transAB.qtyB,
                amountUsdt: tradeAmountUsdt,
                change24hPct: matchingB.change24hPct,
                spreadPct: matchingB.orderbook.spreadPct,
                turnover24h: matchingB.turnover24h,
                openedAt: nowMs,
                peakPnlPct: 0
              },
              spreadNetPct: transAB.netSpread,
              lastPairKey: `${candidateA.symbol}->${matchingB.symbol}`
            },
            focusedSymbol: matchingB.symbol,
            candles: matchingB.candles,
            bybitOrderId: transAB.orderId || buyA.orderId || null,
            tradeLog: {
              id: `arb-found-${nowMs}`,
              actionType: 'EXCHANGE',
              buyCoin: candidateA.symbol,
              exchangeCoin: matchingB.symbol,
              entryPrice: candidateA.livePrice,
              exitPrice: matchingB.livePrice,
              amountUsdt: tradeAmountUsdt,
              pnlUsd: 0,
              pnlAr: 0,
              pnlPct: transAB.netSpread,
              note: `${foundMsg} (${transAB.usedDirectPair ? `Direct ${candidateA.symbol}/${matchingB.symbol}` : 'Spot USDT'})`,
              timestamp: nowMs
            }
          });
        }

        if (!soldACleanly) {
          const primaryB = eligibleBsForA[0];
          const netSpread = computeArbitrageNetSpreadPct(candidateA, primaryB, false);
          const nextCycleNum = prevArbState.loopCount + 1;
          const foundMsg = `CRITERIA FULL - Entering NOW: Buy ${candidateA.symbol} ${candidateA.dropFromHighPct.toFixed(2)}% -> Spot to ${primaryB.symbol} +${primaryB.riseFromLowPct.toFixed(2)}% - Cycle #${nextCycleNum}`;
          return sendArbJson({
            ok: true,
            usdtBalance: bal.usdtBalance,
            capitalAr: bal.capitalAr,
            enabled: true,
            action: 'BUY_A',
            mood: 'BUY',
            statusLabel: foundMsg,
            liveLog: foundMsg,
            signalStrength: 'FORT',
            exchangeCount,
            sleepUntilMs: null,
            arbitrageState: {
              phase: 'HOLDING_A',
              loopCount: prevArbState.loopCount,
              coinA: {
                symbol: candidateA.symbol,
                entryPrice: candidateA.livePrice,
                qty: qtyA,
                amountUsdt: tradeAmountUsdt,
                dropPct: candidateA.dropFromHighPct,
                spreadPct: candidateA.orderbook.spreadPct,
                turnover24h: candidateA.turnover24h,
                openedAt: nowMs
              },
              coinB: null,
              spreadNetPct: netSpread,
              lastPairKey: `${candidateA.symbol}->${primaryB.symbol}`
            },
            focusedSymbol: candidateA.symbol,
            candles: candidateA.candles,
            bybitOrderId: buyA.orderId || null
          });
        }

        break;
      }

      const bestCleanA = validAs[0];
      const scanFocus = bestCleanA || validBs[0] || evaluatedList[0];
      const scanStatusLabel = `Scanning ${market.pairs.length} pairs | A: -3% NOW | B: +2% NOW | Min 1$ | STOP LOSS -2% ACTIVE`;

      return sendArbJson({
        ok: true,
        usdtBalance: bal.usdtBalance,
        capitalAr: bal.capitalAr,
        enabled: true,
        action: 'SCAN',
        mood: 'WATCHING',
        statusLabel: scanStatusLabel,
        liveLog: scanStatusLabel,
        signalStrength: scanFocus?.isValidA || scanFocus?.isValidB ? 'FORT' : 'FAIBLE',
        exchangeCount,
        sleepUntilMs: null,
        arbitrageState: {
          phase: 'SCANNING',
          loopCount: prevArbState.loopCount,
          coinA: null,
          coinB: null,
          spreadNetPct: 0,
          lastPairKey: null
        },
        focusedSymbol: scanFocus?.symbol || 'BTC',
        candles: scanFocus?.candles || []
      });
    } catch (err) {
      res.status(503).json({
        error: err instanceof Error ? err.message : 'Erreur scan arbitrage Spot Bybit.'
      });
    }
  });

  // ========================================================
  // 4D. MANUAL STRATÉGIE — TRADE ÉCHANGE (SPOT BYBIT UNIQUEMENT)
  // ========================================================

  async function fetchDetailedBybitSpotOrderbook(baseSym: string): Promise<{
    bids: Array<{ price: number; qty: number; totalUsdt: number; depthPct: number }>;
    asks: Array<{ price: number; qty: number; totalUsdt: number; depthPct: number }>;
    bestBid: number;
    bestAsk: number;
    midPrice: number;
    spreadPct: number;
    bidDepthUsdt: number;
    askDepthUsdt: number;
    isRealLiquid: boolean;
  } | null> {
    const sym = baseSym.toUpperCase().replace(/[^A-Z0-9]/g, '').trim();
    if (!sym) return null;
    const pairSym = `${sym}USDT`;
    const domains = ['https://api.bybit.com', 'https://api.bytick.com'];
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2800);
    try {
      for (const baseUrl of domains) {
        try {
          const r = await fetch(
            `${baseUrl}/v5/market/orderbook?category=spot&symbol=${encodeURIComponent(pairSym)}&limit=10`,
            {
              headers: { Accept: 'application/json', 'User-Agent': 'SalomaTradingPlatform/1.0' },
              signal: controller.signal
            }
          );
          if (!r.ok) continue;
          const j = (await r.json()) as {
            retCode?: number;
            result?: { b?: Array<[string, string]>; a?: Array<[string, string]> };
          };
          const rawBids = j?.result?.b || [];
          const rawAsks = j?.result?.a || [];
          if (j?.retCode === 0 && rawBids.length >= 3 && rawAsks.length >= 3) {
            const parsedBids = rawBids.slice(0, 6).map(([p, q]) => {
              const price = parseFloat(p) || 0;
              const qty = parseFloat(q) || 0;
              return { price, qty, totalUsdt: Number((price * qty).toFixed(2)) };
            }).filter(x => x.price > 0 && x.qty > 0);
            const parsedAsks = rawAsks.slice(0, 6).map(([p, q]) => {
              const price = parseFloat(p) || 0;
              const qty = parseFloat(q) || 0;
              return { price, qty, totalUsdt: Number((price * qty).toFixed(2)) };
            }).filter(x => x.price > 0 && x.qty > 0);

            if (parsedBids.length < 3 || parsedAsks.length < 3) continue;
            const bestBid = parsedBids[0].price;
            const bestAsk = parsedAsks[0].price;
            if (bestBid <= 0 || bestAsk <= bestBid) continue;
            const midPrice = (bestBid + bestAsk) / 2;
            const spreadPct = Number((((bestAsk - bestBid) / bestBid) * 100).toFixed(4));
            const maxDepth = Math.max(
              1,
              ...parsedBids.map(b => b.totalUsdt),
              ...parsedAsks.map(a => a.totalUsdt)
            );
            const bidDepthUsdt = Number(
              parsedBids.slice(0, 5).reduce((s, x) => s + x.totalUsdt, 0).toFixed(2)
            );
            const askDepthUsdt = Number(
              parsedAsks.slice(0, 5).reduce((s, x) => s + x.totalUsdt, 0).toFixed(2)
            );
            const isRealLiquid =
              spreadPct > 0 && spreadPct <= 0.3 && bidDepthUsdt >= 10 && askDepthUsdt >= 10;

            return {
              bids: parsedBids.map(b => ({
                ...b,
                depthPct: Math.min(100, Math.max(8, Math.round((b.totalUsdt / maxDepth) * 100)))
              })),
              asks: parsedAsks.map(a => ({
                ...a,
                depthPct: Math.min(100, Math.max(8, Math.round((a.totalUsdt / maxDepth) * 100)))
              })),
              bestBid,
              bestAsk,
              midPrice,
              spreadPct,
              bidDepthUsdt,
              askDepthUsdt,
              isRealLiquid
            };
          }
        } catch {
          // try mirror
        }
      }
    } finally {
      clearTimeout(timer);
    }
    return null;
  }

  const manualExchangeCache: {
    connected: boolean;
    usdtBalance: number;
    capitalAr: number;
    balanceUpdatedAt: number;
    coinBalances: Map<string, { available: number; updatedAt: number }>;
    refreshInFlight: Promise<void> | null;
  } = {
    connected: false,
    usdtBalance: 0,
    capitalAr: 0,
    balanceUpdatedAt: 0,
    coinBalances: new Map(),
    refreshInFlight: null
  };

  function getCachedManualCoinBalance(sym: string): { available: number; known: boolean } {
    const entry = manualExchangeCache.coinBalances.get(sym.toUpperCase().trim());
    if (!entry) return { available: 0, known: false };
    return { available: entry.available, known: true };
  }

  async function refreshManualExchangeCacheBackground(coinA?: string, coinB?: string) {
    if (manualExchangeCache.refreshInFlight) return manualExchangeCache.refreshInFlight;
    manualExchangeCache.refreshInFlight = (async () => {
      try {
        const syms = [coinA, coinB]
          .map(s => String(s || '').toUpperCase().replace(/\/USDT$/i, '').trim())
          .filter(Boolean);
        const [bal, ...coinBals] = await Promise.all([
          resolveBybitSpotBalanceForBotExchange(),
          ...syms.map(s => checkSponsorAssetBalance('bybit', s))
        ]);
        const now = Date.now();
        manualExchangeCache.connected = bal.connected;
        manualExchangeCache.usdtBalance = bal.usdtBalance;
        manualExchangeCache.capitalAr = bal.capitalAr;
        manualExchangeCache.balanceUpdatedAt = now;
        syms.forEach((s, idx) => {
          const c = coinBals[idx];
          if (c?.connected) {
            manualExchangeCache.coinBalances.set(s, { available: c.available, updatedAt: now });
          }
        });
      } catch {
        // keep cached snapshot
      } finally {
        manualExchangeCache.refreshInFlight = null;
      }
    })();
    return manualExchangeCache.refreshInFlight;
  }

  function getLatestSpotPriceFast(sym: string, side: 'BUY' | 'SELL'): number {
    const ob = bybitSpotOrderbookStore.get(sym);
    if (ob) {
      if (side === 'BUY' && ob.bestAsk > 0) return ob.bestAsk;
      if (side === 'SELL' && ob.bestBid > 0) return ob.bestBid;
      if (ob.bestAsk > 0 && ob.bestBid > 0) return (ob.bestAsk + ob.bestBid) / 2;
    }
    const ticker = bybitSpotAllTickers.get(sym);
    return ticker?.price || 0;
  }

  app.get('/api/manual-exchange/market-data', requireAuth, requireVerified, async (req: AuthedRequest, res: Response) => {
    try {
      const coinASym = String(req.query.coinA || 'DOGE').toUpperCase().replace(/\/USDT$/i, '').trim() || 'DOGE';
      const coinBSym = String(req.query.coinB || 'PEPE').toUpperCase().replace(/\/USDT$/i, '').trim() || 'PEPE';
      const heldSym = String(req.query.heldSymbol || '').toUpperCase().replace(/\/USDT$/i, '').trim();
      const interval = ['1', '5', '15'].includes(String(req.query.interval || '5'))
        ? String(req.query.interval || '5')
        : '5';

      ensureBybitSpotSymbolSubscribed(coinASym);
      ensureBybitSpotSymbolSubscribed(coinBSym);
      ensureBybitTradeWsReady();

      const [market, instrumentsMap, bal, bookA, bookB, candlesA, candlesB, heldBal, balA, balB] = await Promise.all([
        fetchAllBybitSpotPairsForExchange(),
        fetchBybitSpotInstrumentsMin1Usdt(),
        resolveBybitSpotBalanceForBotExchange(),
        fetchDetailedBybitSpotOrderbook(coinASym),
        fetchDetailedBybitSpotOrderbook(coinBSym),
        fetchBybitSpotCandlesForExchange(coinASym, 0, interval, 24),
        fetchBybitSpotCandlesForExchange(coinBSym, 0, interval, 24),
        heldSym ? checkSponsorAssetBalance('bybit', heldSym) : Promise.resolve(null),
        checkSponsorAssetBalance('bybit', coinASym),
        checkSponsorAssetBalance('bybit', coinBSym)
      ]);

      const cacheNow = Date.now();
      manualExchangeCache.connected = bal.connected;
      manualExchangeCache.usdtBalance = bal.usdtBalance;
      manualExchangeCache.capitalAr = bal.capitalAr;
      manualExchangeCache.balanceUpdatedAt = cacheNow;
      if (balA?.connected) manualExchangeCache.coinBalances.set(coinASym, { available: balA.available, updatedAt: cacheNow });
      if (balB?.connected) manualExchangeCache.coinBalances.set(coinBSym, { available: balB.available, updatedAt: cacheNow });

      const buildCoinSnapshot = (
        sym: string,
        book: Awaited<ReturnType<typeof fetchDetailedBybitSpotOrderbook>>,
        candles: BotExchangeCandle[]
      ) => {
        const ticker = market.pairs.find(p => p.symbol === sym);
        const rule = instrumentsMap.get(sym);
        const price = book?.midPrice || ticker?.price || candles[candles.length - 1]?.close || 0;
        const change24hPct = ticker?.change24hPct ?? 0;
        const turnover24h = ticker?.turnover24h ?? 0;
        const analysis = analyzeExchangeCandles(candles, change24hPct, turnover24h, -3, 2);
        const tickerMidDiffPct =
          book && book.midPrice > 0 && ticker && ticker.price > 0
            ? Number((Math.abs((ticker.price - book.midPrice) / book.midPrice) * 100).toFixed(3))
            : 99;
        const priceConfirmed = Boolean(book && book.midPrice > 0 && tickerMidDiffPct <= 0.3);
        const volumeOk = turnover24h >= 5_000 && (book?.bidDepthUsdt || 0) >= 10 && (book?.askDepthUsdt || 0) >= 10;
        const minOrderAmt = rule?.minOrderAmt ?? 1;
        const eligibleMin1 = minOrderAmt <= 1.0;

        return {
          symbol: sym,
          pair: `${sym}/USDT`,
          price,
          change24hPct,
          high24h: ticker?.high24h ?? price,
          low24h: ticker?.low24h ?? price,
          turnover24h,
          minOrderAmt,
          baseDecimals: rule?.baseDecimals ?? 4,
          quoteDecimals: rule?.quoteDecimals ?? 2,
          eligibleMin1,
          priceConfirmed,
          volumeOk,
          orderbook: book,
          candles,
          signalStrength: analysis.signalStrength,
          signalScore: analysis.signalScore,
          signalReason: analysis.reason
        };
      };

      res.json({
        ok: true,
        source: market.source,
        pairsCount: market.pairs.length,
        balance: {
          connected: bal.connected,
          usdtBalance: bal.usdtBalance,
          capitalAr: bal.capitalAr,
          usdToMga: USD_TO_MGA,
          error: bal.error || null
        },
        heldAssetBalance: heldBal?.connected ? heldBal.available : null,
        coinABalance: balA?.connected ? balA.available : 0,
        coinBBalance: balB?.connected ? balB.available : 0,
        coinA: buildCoinSnapshot(coinASym, bookA, candlesA),
        coinB: buildCoinSnapshot(coinBSym, bookB, candlesB),
        updatedAt: new Date().toISOString()
      });
    } catch (err) {
      res.status(503).json({
        error: err instanceof Error ? err.message : 'Erreur chargement données Trade Échange.'
      });
    }
  });

  app.post('/api/manual-exchange/prepare', requireAuth, requireVerified, async (req: AuthedRequest, res: Response) => {
    try {
      const coinASym = String(req.body?.coinA || 'MNT').toUpperCase().replace(/\/USDT$/i, '').trim() || 'MNT';
      const coinBSym = String(req.body?.coinB || 'PEPE').toUpperCase().replace(/\/USDT$/i, '').trim() || 'PEPE';
      ensureBybitSpotSymbolSubscribed(coinASym);
      ensureBybitSpotSymbolSubscribed(coinBSym);
      const wsReady = ensureBybitTradeWsReady();

      if (!bybitSpotAllInstrumentsCache || Date.now() - bybitSpotAllInstrumentsCache.ts > 5 * 60_000) {
        void fetchBybitSpotInstrumentsMin1Usdt();
      }
      if (!manualExchangeCache.balanceUpdatedAt || Date.now() - manualExchangeCache.balanceUpdatedAt > 4000) {
        await refreshManualExchangeCacheBackground(coinASym, coinBSym);
      }

      res.json({
        ok: true,
        preloaded: true,
        wsReady: wsReady || bybitTradeWsState.authed,
        usdtBalance: manualExchangeCache.usdtBalance,
        coinABalance: getCachedManualCoinBalance(coinASym).available,
        coinBBalance: getCachedManualCoinBalance(coinBSym).available,
        priceA: getLatestSpotPriceFast(coinASym, 'BUY'),
        priceB: getLatestSpotPriceFast(coinBSym, 'BUY'),
        serverTs: Date.now()
      });
    } catch (err) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : 'Erreur préparation.' });
    }
  });

  const manualLiveTickCache = new Map<string, { ts: number; payload: unknown }>();

  app.get('/api/manual-exchange/live-tick', requireAuth, requireVerified, async (req: AuthedRequest, res: Response) => {
    try {
      const coinASym = String(req.query.coinA || 'DOGE').toUpperCase().replace(/\/USDT$/i, '').trim() || 'DOGE';
      const coinBSym = String(req.query.coinB || 'PEPE').toUpperCase().replace(/\/USDT$/i, '').trim() || 'PEPE';
      ensureBybitSpotSymbolSubscribed(coinASym);
      ensureBybitSpotSymbolSubscribed(coinBSym);
      ensureBybitTradeWsReady();

      const cacheKey = `${coinASym}::${coinBSym}`;
      const cached = manualLiveTickCache.get(cacheKey);
      const now = Date.now();
      if (cached && now - cached.ts < 120) {
        res.json({ ...(cached.payload as Record<string, unknown>), ts: now });
        return;
      }

      const snapFromWs = (sym: string) => {
        const ob = bybitSpotOrderbookStore.get(sym);
        const ticker = bybitSpotAllTickers.get(sym);
        if (!ob && !ticker) return null;
        const price =
          ob && ob.bestBid > 0 && ob.bestAsk > 0
            ? (ob.bestBid + ob.bestAsk) / 2
            : ticker?.price || 0;
        return {
          symbol: sym,
          price,
          change24hPct: ticker?.change24hPct ?? 0,
          pctLive1m: computeBybitLive1mPct(sym, price),
          bestBid: ob?.bestBid || price,
          bestAsk: ob?.bestAsk || price,
          spreadPct:
            ob && ob.bestBid > 0 && ob.bestAsk > ob.bestBid
              ? Number((((ob.bestAsk - ob.bestBid) / ob.bestBid) * 100).toFixed(4))
              : 0,
          bidDepthUsdt: ob?.bidUsdt || 0,
          askDepthUsdt: ob?.askUsdt || 0,
          buyPressurePct: ob ? ob.buyerPct : 50,
          sellPressurePct: ob ? ob.sellerPct : 50
        };
      };

      if (!bybitSpotSeeded1m.has(coinASym) || !bybitSpotSeeded1m.has(coinBSym)) {
        await Promise.race([
          Promise.all([seedBybitSpot1mBaseline(coinASym), seedBybitSpot1mBaseline(coinBSym)]),
          new Promise(resolve => setTimeout(resolve, 800))
        ]);
      } else {
        void seedBybitSpot1mBaseline(coinASym);
        void seedBybitSpot1mBaseline(coinBSym);
      }

      const wsSnapA = snapFromWs(coinASym);
      const wsSnapB = snapFromWs(coinBSym);

      let payload: Record<string, unknown>;
      if (wsSnapA && wsSnapB && wsSnapA.price > 0 && wsSnapB.price > 0) {
        payload = { ok: true, coinA: wsSnapA, coinB: wsSnapB, ts: now };
      } else {
        const [market, bookA, bookB] = await Promise.all([
          fetchAllBybitSpotPairsForExchange(),
          fetchDetailedBybitSpotOrderbook(coinASym),
          fetchDetailedBybitSpotOrderbook(coinBSym)
        ]);

        const snap = (sym: string, book: Awaited<ReturnType<typeof fetchDetailedBybitSpotOrderbook>>) => {
          const ticker = market.pairs.find(p => p.symbol === sym);
          const price = book?.midPrice || ticker?.price || 0;
          if (price > 0) recordBybitSpot1mSample(sym, price);
          const bidDepthUsdt = book?.bidDepthUsdt || 0;
          const askDepthUsdt = book?.askDepthUsdt || 0;
          const totalDepth = bidDepthUsdt + askDepthUsdt;
          return {
            symbol: sym,
            price,
            change24hPct: ticker?.change24hPct ?? 0,
            pctLive1m: computeBybitLive1mPct(sym, price),
            bestBid: book?.bestBid || price,
            bestAsk: book?.bestAsk || price,
            spreadPct: book?.spreadPct ?? 0,
            bidDepthUsdt,
            askDepthUsdt,
            buyPressurePct: totalDepth > 0 ? Number(((bidDepthUsdt / totalDepth) * 100).toFixed(1)) : 50,
            sellPressurePct: totalDepth > 0 ? Number(((askDepthUsdt / totalDepth) * 100).toFixed(1)) : 50
          };
        };

        payload = {
          ok: true,
          coinA: snap(coinASym, bookA),
          coinB: snap(coinBSym, bookB),
          ts: now
        };
      }

      manualLiveTickCache.set(cacheKey, { ts: now, payload });
      if (manualLiveTickCache.size > 40) {
        const firstKey = manualLiveTickCache.keys().next().value;
        if (firstKey) manualLiveTickCache.delete(firstKey);
      }
      res.json(payload);
    } catch (err) {
      res.status(503).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Erreur tick live Bybit.'
      });
    }
  });

  app.post('/api/manual-exchange/buy-a', requireAuth, requireVerified, async (req: AuthedRequest, res: Response) => {
    const tServerRecv = performance.now();
    const serverRecvWallMs = Date.now();
    try {
      const spotOnlyGuard = assertBotExchangeSpotOnly({
        executionMode: req.body?.executionMode ?? 'SPOT_ONLY',
        category: req.body?.category ?? 'spot',
        forbidConversion: req.body?.forbidConversion ?? true,
        orderTypeTag: req.body?.orderTypeTag ?? 'bybit_spot'
      });
      if (!spotOnlyGuard.ok) {
        res.status(403).json({ ok: false, error: spotOnlyGuard.error });
        return;
      }

      const coinASym = String(req.body?.coinA || '').toUpperCase().replace(/\/USDT$/i, '').trim();
      const rawReqUsdt = Number(req.body?.amountUsdt);
      const requestedUsdt =
        Number.isFinite(rawReqUsdt) && rawReqUsdt >= 4.95 && rawReqUsdt < 5.0 ? 5.0 : rawReqUsdt;
      const lockedPrice = Number(req.body?.lockedPrice) || 0;
      const syncedClickMs = Number(req.body?.syncedClickMs) || 0;

      if (!coinASym) {
        res.status(400).json({ ok: false, error: 'Sélectionnez un Coin A valide.' });
        return;
      }
      if (!Number.isFinite(requestedUsdt) || requestedUsdt < 5.0) {
        res.status(400).json({ ok: false, error: 'Minimum 5$ (5.00 USDT) requis (minimum Bybit).' });
        return;
      }

      // Utiliser le solde pré-chargé en RAM (0 appel réseau avant l'envoi)
      if (!manualExchangeCache.balanceUpdatedAt) {
        await refreshManualExchangeCacheBackground(coinASym);
      }
      if (!manualExchangeCache.connected) {
        res.status(400).json({ ok: false, error: 'Bybit API déconnecté. Vérifiez vos clés API.' });
        return;
      }
      if (manualExchangeCache.usdtBalance < 5.0) {
        res.status(400).json({
          ok: false,
          error: `Solde Bybit réel insuffisant (${manualExchangeCache.usdtBalance.toFixed(4)} USDT < 5.00 USDT minimum Bybit).`
        });
        return;
      }

      const effectiveUsdt = Number(
        Math.max(5.0, Math.min(requestedUsdt, Math.floor(manualExchangeCache.usdtBalance * 100) / 100)).toFixed(2)
      );

      // RÈGLE 1 - 0.2s MAXIMUM AVANT ENVOI BYBIT
      const clientNetAgeMs =
        syncedClickMs > 0 && Math.abs(serverRecvWallMs - syncedClickMs) < 15_000
          ? Math.max(0, serverRecvWallMs - syncedClickMs)
          : 0;
      const prepElapsedMs = performance.now() - tServerRecv;
      if (clientNetAgeMs + prepElapsedMs > 200) {
        res.status(408).json({
          ok: false,
          speedFailed: true,
          error: 'ÉCHEC VITESSE, J\'ANNULE'
        });
        return;
      }

      // RÈGLE 6 - PRIX BLOQUÉ AU CLIC (Ne pas acheter plus cher)
      const liveAskPrice = getLatestSpotPriceFast(coinASym, 'BUY');
      if (lockedPrice > 0 && liveAskPrice > 0 && liveAskPrice > lockedPrice) {
        res.status(409).json({
          ok: false,
          priceChanged: true,
          error: `PRIX CHANGÉ, J'ANNULE (Bloqué $${lockedPrice} -> Bybit $${liveAskPrice})`
        });
        return;
      }

      const ruleA = bybitSpotAllInstrumentsCache?.map.get(coinASym);
      const orderRes = await sendBybitSpotMarketOrderFast({
        side: 'BUY',
        baseSym: coinASym,
        orderAmount: effectiveUsdt,
        baseDecimals: ruleA?.baseDecimals ?? 6,
        quoteDecimals: ruleA?.quoteDecimals ?? 2
      });

      if (!orderRes.ok) {
        const exactErr = orderRes.rawReason
          ? `Bybit${orderRes.retCode ? ` [${orderRes.retCode}]` : ''}: ${orderRes.rawReason}`
          : orderRes.reason || `Échec BUY ${coinASym}/USDT sur Bybit.`;
        res.status(400).json({ ok: false, error: exactErr });
        return;
      }

      const execPrice = Number(((liveAskPrice > 0 ? liveAskPrice : lockedPrice) || 0).toFixed(8));
      const grossQty = execPrice > 0 ? effectiveUsdt / execPrice : 0;
      const netQtyEst = grossQty > 0 ? Number((grossQty * 0.999).toFixed(8)) : 0;

      // Mise à jour immédiate du cache RAM (0ms d'attente) + synchro réelle en arrière-plan
      manualExchangeCache.usdtBalance = Math.max(0, Number((manualExchangeCache.usdtBalance - effectiveUsdt).toFixed(4)));
      manualExchangeCache.capitalAr = Math.round(manualExchangeCache.usdtBalance * USD_TO_MGA);
      const prevCoinA = getCachedManualCoinBalance(coinASym).available;
      manualExchangeCache.coinBalances.set(coinASym, {
        available: Number((prevCoinA + netQtyEst).toFixed(8)),
        updatedAt: Date.now()
      });

      const refClickMs =
        syncedClickMs > 0 && Math.abs(serverRecvWallMs - syncedClickMs) < 15_000
          ? syncedClickMs
          : serverRecvWallMs;
      const arrivalMs = Math.max(1, Math.round(orderRes.bybitServerTs - refClickMs));

      res.json({
        ok: true,
        coinA: coinASym,
        entryPrice: execPrice,
        qty: netQtyEst,
        amountUsdt: effectiveUsdt,
        feeUsdt: Number((effectiveUsdt * 0.001).toFixed(6)),
        orderId: orderRes.orderId || null,
        usdtBalance: manualExchangeCache.usdtBalance,
        capitalAr: manualExchangeCache.capitalAr,
        orderType: 'Market',
        transport: orderRes.transport,
        arrivalMs,
        rttMs: orderRes.rttMs,
        bybitServerTs: orderRes.bybitServerTs,
        speedOk: arrivalMs <= 200
      });

      setTimeout(() => {
        void refreshManualExchangeCacheBackground(coinASym);
      }, 60);
    } catch (err) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : 'Erreur BUY Coin A.' });
    }
  });

  app.post('/api/manual-exchange/buy-b', requireAuth, requireVerified, async (req: AuthedRequest, res: Response) => {
    const tServerRecv = performance.now();
    const serverRecvWallMs = Date.now();
    try {
      const spotOnlyGuard = assertBotExchangeSpotOnly({
        executionMode: req.body?.executionMode ?? 'SPOT_ONLY',
        category: req.body?.category ?? 'spot',
        forbidConversion: req.body?.forbidConversion ?? true,
        orderTypeTag: req.body?.orderTypeTag ?? 'bybit_spot'
      });
      if (!spotOnlyGuard.ok) {
        res.status(403).json({ ok: false, error: spotOnlyGuard.error });
        return;
      }

      const coinBSym = String(req.body?.coinB || '').toUpperCase().replace(/\/USDT$/i, '').trim();
      const rawReqUsdt = Number(req.body?.amountUsdt);
      const requestedUsdt =
        Number.isFinite(rawReqUsdt) && rawReqUsdt >= 4.95 && rawReqUsdt < 5.0 ? 5.0 : rawReqUsdt;
      const lockedPrice = Number(req.body?.lockedPrice) || 0;
      const syncedClickMs = Number(req.body?.syncedClickMs) || 0;

      if (!coinBSym) {
        res.status(400).json({ ok: false, error: 'Sélectionnez un Coin B valide.' });
        return;
      }
      if (!Number.isFinite(requestedUsdt) || requestedUsdt < 5.0) {
        res.status(400).json({ ok: false, error: 'Minimum 5$ (5.00 USDT) requis pour BUY Coin B (minimum Bybit).' });
        return;
      }

      if (!manualExchangeCache.balanceUpdatedAt) {
        await refreshManualExchangeCacheBackground(undefined, coinBSym);
      }
      if (!manualExchangeCache.connected) {
        res.status(400).json({ ok: false, error: 'Bybit API déconnecté. Vérifiez vos clés API.' });
        return;
      }
      if (manualExchangeCache.usdtBalance < 5.0) {
        res.status(400).json({
          ok: false,
          error: `Solde USDT Bybit insuffisant (${manualExchangeCache.usdtBalance.toFixed(4)} USDT < 5.00 USDT minimum Bybit). Coin A reste intact.`
        });
        return;
      }

      const effectiveUsdt = Number(
        Math.max(5.0, Math.min(requestedUsdt, Math.floor(manualExchangeCache.usdtBalance * 100) / 100)).toFixed(2)
      );

      // RÈGLE 1 - 0.2s MAXIMUM AVANT ENVOI BYBIT
      const clientNetAgeMs =
        syncedClickMs > 0 && Math.abs(serverRecvWallMs - syncedClickMs) < 15_000
          ? Math.max(0, serverRecvWallMs - syncedClickMs)
          : 0;
      const prepElapsedMs = performance.now() - tServerRecv;
      if (clientNetAgeMs + prepElapsedMs > 200) {
        res.status(408).json({
          ok: false,
          speedFailed: true,
          error: 'ÉCHEC VITESSE, J\'ANNULE'
        });
        return;
      }

      // RÈGLE 6 - PRIX BLOQUÉ AU CLIC (Ne jamais acheter plus cher)
      const liveAskPrice = getLatestSpotPriceFast(coinBSym, 'BUY');
      if (lockedPrice > 0 && liveAskPrice > 0 && liveAskPrice > lockedPrice) {
        res.status(409).json({
          ok: false,
          priceChanged: true,
          error: `PRIX CHANGÉ, J'ANNULE (Bloqué $${lockedPrice} -> Bybit $${liveAskPrice})`
        });
        return;
      }

      const ruleB = bybitSpotAllInstrumentsCache?.map.get(coinBSym);
      const orderRes = await sendBybitSpotMarketOrderFast({
        side: 'BUY',
        baseSym: coinBSym,
        orderAmount: effectiveUsdt,
        baseDecimals: ruleB?.baseDecimals ?? 6,
        quoteDecimals: ruleB?.quoteDecimals ?? 2
      });

      if (!orderRes.ok) {
        const exactErr = orderRes.rawReason
          ? `Bybit${orderRes.retCode ? ` [${orderRes.retCode}]` : ''}: ${orderRes.rawReason}`
          : orderRes.reason || `Échec BUY ${coinBSym}/USDT sur Bybit.`;
        res.status(400).json({ ok: false, error: exactErr });
        return;
      }

      const execPrice = Number(((liveAskPrice > 0 ? liveAskPrice : lockedPrice) || 0).toFixed(8));
      const grossQty = execPrice > 0 ? effectiveUsdt / execPrice : 0;
      const netQtyEst = grossQty > 0 ? Number((grossQty * 0.999).toFixed(8)) : 0;

      manualExchangeCache.usdtBalance = Math.max(0, Number((manualExchangeCache.usdtBalance - effectiveUsdt).toFixed(4)));
      manualExchangeCache.capitalAr = Math.round(manualExchangeCache.usdtBalance * USD_TO_MGA);
      const prevCoinB = getCachedManualCoinBalance(coinBSym).available;
      manualExchangeCache.coinBalances.set(coinBSym, {
        available: Number((prevCoinB + netQtyEst).toFixed(8)),
        updatedAt: Date.now()
      });

      const refClickMs =
        syncedClickMs > 0 && Math.abs(serverRecvWallMs - syncedClickMs) < 15_000
          ? syncedClickMs
          : serverRecvWallMs;
      const arrivalMs = Math.max(1, Math.round(orderRes.bybitServerTs - refClickMs));

      res.json({
        ok: true,
        coinB: coinBSym,
        entryPrice: execPrice,
        qty: netQtyEst,
        amountUsdt: effectiveUsdt,
        feeUsdt: Number((effectiveUsdt * 0.001).toFixed(6)),
        orderId: orderRes.orderId || null,
        usdtBalance: manualExchangeCache.usdtBalance,
        capitalAr: manualExchangeCache.capitalAr,
        orderType: 'Market',
        transport: orderRes.transport,
        arrivalMs,
        rttMs: orderRes.rttMs,
        bybitServerTs: orderRes.bybitServerTs,
        speedOk: arrivalMs <= 200
      });

      setTimeout(() => {
        void refreshManualExchangeCacheBackground(undefined, coinBSym);
      }, 60);
    } catch (err) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : 'Erreur BUY Coin B.' });
    }
  });

  app.post('/api/manual-exchange/exchange-to-b', requireAuth, requireVerified, (_req: AuthedRequest, res: Response) => {
    res.status(403).json({
      ok: false,
      error: 'ÉCHANGE A TO B désactivé. Utilisez BUY COIN B avec USDT (Coin A reste intact dans le portefeuille).'
    });
  });

  app.post('/api/manual-exchange/ab-to-usdt', requireAuth, requireVerified, async (req: AuthedRequest, res: Response) => {
    const tServerRecv = performance.now();
    const serverRecvWallMs = Date.now();
    try {
      const spotOnlyGuard = assertBotExchangeSpotOnly({
        executionMode: req.body?.executionMode ?? 'SPOT_ONLY',
        category: req.body?.category ?? 'spot',
        forbidConversion: req.body?.forbidConversion ?? true,
        orderTypeTag: req.body?.orderTypeTag ?? 'bybit_spot'
      });
      if (!spotOnlyGuard.ok) {
        res.status(403).json({ ok: false, error: spotOnlyGuard.error });
        return;
      }

      const requestedHeld = String(req.body?.heldSymbol || '').toUpperCase().replace(/\/USDT$/i, '').trim();
      const strictTarget = Boolean(req.body?.strictTarget);
      const coinASym = String(req.body?.coinA || '').toUpperCase().replace(/\/USDT$/i, '').trim();
      const coinBSym = String(req.body?.coinB || '').toUpperCase().replace(/\/USDT$/i, '').trim();
      const requestedQty = Number(req.body?.qty);
      const initialAmountUsdt = Number(req.body?.initialAmountUsdt) || 5;
      const reason = req.body?.reason === 'STOP_LOSS' ? 'STOP_LOSS' : 'MANUAL_RETOUR';
      const lockedPrice = Number(req.body?.lockedPrice) || 0;
      const syncedClickMs = Number(req.body?.syncedClickMs) || 0;

      const targetSymbol = requestedHeld || coinASym || coinBSym;
      const cachedCoin = targetSymbol ? getCachedManualCoinBalance(targetSymbol) : { available: 0, known: false };
      let targetQty =
        cachedCoin.known && cachedCoin.available > 0
          ? Number.isFinite(requestedQty) && requestedQty > 0
            ? Math.min(requestedQty, cachedCoin.available)
            : cachedCoin.available
          : Number.isFinite(requestedQty) && requestedQty > 0
          ? requestedQty
          : 0;

      if (!targetSymbol || !Number.isFinite(targetQty) || targetQty <= 0) {
        res.status(400).json({
          ok: false,
          error: strictTarget && requestedHeld
            ? `Solde ${requestedHeld} insuffisant sur Bybit pour convertir en USDT.`
            : `Aucune position valide (${coinASym || 'Coin A'} ou ${coinBSym || 'Coin B'}) à vendre vers USDT.`
        });
        return;
      }

      // RÈGLE 1 - 0.2s MAXIMUM AVANT ENVOI BYBIT
      const clientNetAgeMs =
        syncedClickMs > 0 && Math.abs(serverRecvWallMs - syncedClickMs) < 15_000
          ? Math.max(0, serverRecvWallMs - syncedClickMs)
          : 0;
      const prepElapsedMs = performance.now() - tServerRecv;
      if (clientNetAgeMs + prepElapsedMs > 200) {
        res.status(408).json({
          ok: false,
          speedFailed: true,
          error: 'ÉCHEC VITESSE, J\'ANNULE'
        });
        return;
      }

      // RÈGLE 6 - PRIX BLOQUÉ AU CLIC (Ne jamais vendre moins cher)
      const liveBidPrice = getLatestSpotPriceFast(targetSymbol, 'SELL');
      if (lockedPrice > 0 && liveBidPrice > 0 && liveBidPrice < lockedPrice) {
        res.status(409).json({
          ok: false,
          priceChanged: true,
          error: `PRIX CHANGÉ, J'ANNULE (Bloqué $${lockedPrice} -> Bybit $${liveBidPrice})`
        });
        return;
      }

      const rule = bybitSpotAllInstrumentsCache?.map.get(targetSymbol);
      const sellOrder = await sendBybitSpotMarketOrderFast({
        side: 'SELL',
        baseSym: targetSymbol,
        orderAmount: targetQty,
        baseDecimals: rule?.baseDecimals ?? 6,
        quoteDecimals: rule?.quoteDecimals ?? 2
      });

      if (!sellOrder.ok) {
        const exactErr = sellOrder.rawReason
          ? `Bybit${sellOrder.retCode ? ` [${sellOrder.retCode}]` : ''}: ${sellOrder.rawReason}`
          : sellOrder.reason || `Échec vente Spot ${targetSymbol}/USDT.`;
        res.status(400).json({ ok: false, error: exactErr });
        return;
      }

      const exitPrice = Number(((liveBidPrice > 0 ? liveBidPrice : lockedPrice) || 0).toFixed(8));
      const actualSoldQty = sellOrder.executedQty > 0 ? sellOrder.executedQty : targetQty;
      const grossProceeds = exitPrice > 0 ? actualSoldQty * exitPrice : initialAmountUsdt;
      const proceedsUsdt = Number((grossProceeds * 0.999).toFixed(6));
      const pnlUsd = Number((proceedsUsdt - initialAmountUsdt).toFixed(6));
      const pnlAr = Math.round(pnlUsd * USD_TO_MGA);
      const pnlPct = initialAmountUsdt > 0 ? Number(((pnlUsd / initialAmountUsdt) * 100).toFixed(2)) : 0;

      manualExchangeCache.coinBalances.set(targetSymbol, { available: 0, updatedAt: Date.now() });
      manualExchangeCache.usdtBalance = Number((manualExchangeCache.usdtBalance + proceedsUsdt).toFixed(4));
      manualExchangeCache.capitalAr = Math.round(manualExchangeCache.usdtBalance * USD_TO_MGA);

      const refClickMs =
        syncedClickMs > 0 && Math.abs(serverRecvWallMs - syncedClickMs) < 15_000
          ? syncedClickMs
          : serverRecvWallMs;
      const arrivalMs = Math.max(1, Math.round(sellOrder.bybitServerTs - refClickMs));

      res.json({
        ok: true,
        soldSymbol: targetSymbol,
        soldQty: Number(actualSoldQty.toFixed(8)),
        exitPrice,
        proceedsUsdt,
        pnlUsd,
        pnlAr,
        pnlPct,
        reason,
        orderId: sellOrder.orderId || null,
        usdtBalance: manualExchangeCache.usdtBalance,
        capitalAr: manualExchangeCache.capitalAr,
        orderType: 'Market',
        transport: sellOrder.transport,
        arrivalMs,
        rttMs: sellOrder.rttMs,
        bybitServerTs: sellOrder.bybitServerTs,
        speedOk: arrivalMs <= 200
      });

      setTimeout(() => {
        void refreshManualExchangeCacheBackground(coinASym, coinBSym);
      }, 60);
    } catch (err) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : 'Erreur retour AB to USDT.' });
    }
  });

  // ========================================================
  // 5. ÉCHANGES RÉELS (echanges + Wallets - Frais SALOMA 0.1%)
  // ========================================================

  app.post('/api/exchanges', requireAuth, requireVerified, async (req: AuthedRequest, res: Response) => {
    try {
      try {
        await refreshMarketPrices();
      } catch {
        // use latest cached prices if upstream market refresh fails transiently
      }

      const userId = req.authUser?.$id;
      if (!userId) {
        res.status(401).json({ error: 'Session expirée ou manquante. Veuillez vous connecter.' });
        return;
      }

      const de_devise = String(req.body?.de_devise || '').toUpperCase().trim();
      const vers_devise = String(req.body?.vers_devise || '').toUpperCase().trim();
      const montant_envoye = Number(req.body?.montant_envoye);
      const fromPriceUsd = getSalomaPriceUsd(de_devise) || Number(req.body?.fromPriceUsd);
      const toPriceUsd = getSalomaPriceUsd(vers_devise) || Number(req.body?.toPriceUsd);

      if (!de_devise || !vers_devise || de_devise === vers_devise) {
        res.status(400).json({ error: 'Choisissez deux devises différentes.' });
        return;
      }
      if (Number.isNaN(montant_envoye) || !Number.isFinite(montant_envoye) || montant_envoye <= 0) {
        res.status(400).json({ error: 'Montant invalide.' });
        return;
      }
      if (
        Number.isNaN(fromPriceUsd) ||
        !Number.isFinite(fromPriceUsd) ||
        fromPriceUsd <= 0 ||
        Number.isNaN(toPriceUsd) ||
        !Number.isFinite(toPriceUsd) ||
        toPriceUsd <= 0
      ) {
        res.status(400).json({ error: 'Taux de change indisponible.' });
        return;
      }

      const wallet = await getOrCreateWalletRow(userId);
      let soldeDisp = Number(wallet.solde_disponible) || 0;
      const soldeBloque = Number(wallet.solde_bloque) || 0;
      const compteTrade = getCompteTradeArFromWallet(wallet as unknown as Record<string, unknown>);
      const coins = parseCoinsJson(wallet.coins_json);

      // Verify sufficient balance in source currency
      if (de_devise === 'AR') {
        if (montant_envoye > soldeDisp) {
          res.status(400).json({
            error: `Solde Ar insuffisant (Disponible : ${Math.round(soldeDisp).toLocaleString('fr-FR')} Ar).`
          });
          return;
        }
        soldeDisp = Number((soldeDisp - montant_envoye).toFixed(2));
      } else {
        const curCoinBal = coins[de_devise] || 0;
        if (montant_envoye > curCoinBal) {
          res.status(400).json({
            error: `Solde ${de_devise} insuffisant (Disponible : ${curCoinBal.toFixed(6)} ${de_devise}).`
          });
          return;
        }
        coins[de_devise] = Math.max(0, Number((curCoinBal - montant_envoye).toFixed(8)));
      }

      const publicFees = getPublicSalomaFees();
      const exchangeFeeRate = getSalomaExchangeFeeRate();
      const taux = Number((fromPriceUsd / toPriceUsd).toFixed(8));
      const brutRecu = montant_envoye * taux;
      const frais = Number((brutRecu * exchangeFeeRate).toFixed(vers_devise === 'AR' ? 2 : 8));
      const montant_recu = Number(Math.max(0, brutRecu - frais).toFixed(vers_devise === 'AR' ? 2 : 8));

      if (vers_devise === 'AR') {
        soldeDisp = Number((soldeDisp + montant_recu).toFixed(2));
      } else {
        coins[vers_devise] = Number(((coins[vers_devise] || 0) + montant_recu).toFixed(8));
      }

      const nextTotal = Number((soldeDisp + compteTrade + soldeBloque).toFixed(2));

      const updatedWallet = await adminDb.updateRow({
        databaseId: APPWRITE_DATABASE_ID,
        tableId: TABLES.WALLETS,
        rowId: wallet.$id,
        data: {
          solde_disponible: soldeDisp,
          solde_total: nextTotal,
          date_maj: new Date().toISOString(),
          coins_json: encodeCoinsWithTradeAr(coins, compteTrade)
        }
      });

      try {
        await syncUserSolde(userId, soldeDisp);
      } catch {
        // non-blocking user balance mirror update
      }

      let echange: Record<string, unknown> | null = null;
      try {
        echange = (await adminDb.createRow({
          databaseId: APPWRITE_DATABASE_ID,
          tableId: TABLES.ECHANGES,
          rowId: ID.unique(),
          data: {
            user_id: userId,
            de_devise: de_devise === 'AR' ? 'Ar' : de_devise,
            vers_devise: vers_devise === 'AR' ? 'Ar' : vers_devise,
            montant_envoye,
            montant_recu,
            taux,
            frais,
            statut: 'termine',
            date: new Date().toISOString()
          }
        })) as unknown as Record<string, unknown>;
      } catch {
        echange = {
          $id: `ex-${Date.now()}`,
          user_id: userId,
          de_devise: de_devise === 'AR' ? 'Ar' : de_devise,
          vers_devise: vers_devise === 'AR' ? 'Ar' : vers_devise,
          montant_envoye,
          montant_recu,
          taux,
          frais,
          statut: 'termine',
          date: new Date().toISOString()
        };
      }

      let notif: Record<string, unknown> | null = null;
      try {
        notif = (await createNotification(
          userId,
          'Échange réussi',
          'Échange réussi',
          'success'
        )) as unknown as Record<string, unknown> | null;
      } catch {
        // non-blocking notification
      }

      res.status(201).json({
        echange,
        exchangeFeePct: publicFees.exchangeFeePct,
        wallet: serializeWallet(updatedWallet as unknown as Record<string, unknown>),
        notification: notif
      });
    } catch (err) {
      res.status(400).json({ error: formatAppwriteErrorFr(err, 'Erreur lors de l’échange.') });
    }
  });

  // ========================================================
  // 6. EARN RÉEL (earn + Wallets)
  // ========================================================

  app.post('/api/earn/claim', requireAuth, requireVerified, async (req: AuthedRequest, res: Response) => {
    try {
      const userId = req.authUser!.$id;
      const type_gain = String(req.body?.type_gain || 'bonus').trim();
      const montant = Math.round(Number(req.body?.montant));
      const description = String(req.body?.description || 'Gain SALOMA Earn').trim();
      const task_id = String(req.body?.task_id || '').trim();

      if (Number.isNaN(montant) || montant <= 0) {
        res.status(400).json({ error: 'Montant de gain invalide.' });
        return;
      }

      if (task_id) {
        const dup = await adminDb.listRows({
          databaseId: APPWRITE_DATABASE_ID,
          tableId: TABLES.EARN,
          queries: [Query.equal('user_id', userId), Query.equal('task_id', task_id), Query.limit(1)]
        });
        if (dup.total > 0) {
          res.status(409).json({ error: 'Ce gain a déjà été réclamé.' });
          return;
        }
      }

      const wallet = await getOrCreateWalletRow(userId);
      const soldeDisp = Number(wallet.solde_disponible) || 0;
      const soldeBloque = Number(wallet.solde_bloque) || 0;
      const compteTrade = getCompteTradeArFromWallet(wallet as unknown as Record<string, unknown>);
      const coins = parseCoinsJson(wallet.coins_json);

      // If épargne subscription (debit) vs gain (credit)
      let nextDisp = soldeDisp;
      let nextBloque = soldeBloque;
      if (type_gain === 'epargne') {
        if (montant > soldeDisp) {
          res.status(400).json({ error: 'Solde disponible insuffisant pour cette épargne.' });
          return;
        }
        nextDisp = Number((soldeDisp - montant).toFixed(2));
        nextBloque = Number((soldeBloque + montant).toFixed(2));
      } else {
        nextDisp = Number((soldeDisp + montant).toFixed(2));
      }

      const nextTotal = Number((nextDisp + compteTrade + nextBloque).toFixed(2));

      const updatedWallet = await adminDb.updateRow({
        databaseId: APPWRITE_DATABASE_ID,
        tableId: TABLES.WALLETS,
        rowId: wallet.$id,
        data: {
          solde_disponible: nextDisp,
          solde_bloque: nextBloque,
          solde_total: nextTotal,
          date_maj: new Date().toISOString(),
          coins_json: encodeCoinsWithTradeAr(coins, compteTrade)
        }
      });

      await syncUserSolde(userId, nextDisp);

      const earnRow = await adminDb.createRow({
        databaseId: APPWRITE_DATABASE_ID,
        tableId: TABLES.EARN,
        rowId: ID.unique(),
        data: {
          user_id: userId,
          type_gain,
          montant,
          description,
          date: new Date().toISOString(),
          task_id
        }
      });

      const notif =
        type_gain !== 'epargne'
          ? await createNotification(
              userId,
              'Gain Earn',
              `Nouveau gain Earn: +${montant.toLocaleString('fr-FR')} Ar`,
              'success'
            )
          : await createNotification(
              userId,
              'Épargne activée',
              `Plan Épargne SALOMA activé : ${montant.toLocaleString('fr-FR')} Ar`,
              'info'
            );

      res.status(201).json({
        earn: earnRow,
        wallet: serializeWallet(updatedWallet as unknown as Record<string, unknown>),
        notification: notif
      });
    } catch (err) {
      res.status(400).json({ error: formatAppwriteErrorFr(err, 'Erreur lors du gain Earn.') });
    }
  });

  app.post('/api/earn/withdraw-fund', requireAuth, requireVerified, async (req: AuthedRequest, res: Response) => {
    try {
      const userId = req.authUser!.$id;
      const earnRes = await adminDb.listRows({
        databaseId: APPWRITE_DATABASE_ID,
        tableId: TABLES.EARN,
        queries: [Query.equal('user_id', userId), Query.limit(500)]
      });

      let totalEpargne = 0;
      let totalFondRetire = 0;
      for (const row of earnRes.rows) {
        const amt = Number(row.montant) || 0;
        if (row.type_gain === 'epargne') totalEpargne += amt;
        else if (row.type_gain === 'retrait_fond') totalFondRetire += amt;
      }

      const fondActif = Math.max(0, Math.round(totalEpargne - totalFondRetire));
      const wallet = await getOrCreateWalletRow(userId);
      const soldeDisp = Number(wallet.solde_disponible) || 0;
      const soldeBloque = Number(wallet.solde_bloque) || 0;
      const compteTrade = getCompteTradeArFromWallet(wallet as unknown as Record<string, unknown>);
      const coins = parseCoinsJson(wallet.coins_json);

      const withdrawable = Math.min(fondActif, Math.round(soldeBloque));
      if (withdrawable <= 0) {
        res.status(400).json({ error: 'Aucun fond Épargne disponible à retirer.' });
        return;
      }

      const nextDisp = Number((soldeDisp + withdrawable).toFixed(2));
      const nextBloque = Math.max(0, Number((soldeBloque - withdrawable).toFixed(2)));
      const nextTotal = Number((nextDisp + compteTrade + nextBloque).toFixed(2));

      const updatedWallet = await adminDb.updateRow({
        databaseId: APPWRITE_DATABASE_ID,
        tableId: TABLES.WALLETS,
        rowId: wallet.$id,
        data: {
          solde_disponible: nextDisp,
          solde_bloque: nextBloque,
          solde_total: nextTotal,
          date_maj: new Date().toISOString(),
          coins_json: encodeCoinsWithTradeAr(coins, compteTrade)
        }
      });

      await syncUserSolde(userId, nextDisp);

      const earnRow = await adminDb.createRow({
        databaseId: APPWRITE_DATABASE_ID,
        tableId: TABLES.EARN,
        rowId: ID.unique(),
        data: {
          user_id: userId,
          type_gain: 'retrait_fond',
          montant: withdrawable,
          description: 'Retrait fond Épargne → Wallet',
          date: new Date().toISOString(),
          task_id: ''
        }
      });

      const notif = await createNotification(
        userId,
        'Retrait fond Earn',
        `+${withdrawable.toLocaleString('fr-FR')} Ar transféré du fond Épargne vers votre Wallet`,
        'success'
      );

      res.status(201).json({
        amount: withdrawable,
        earn: earnRow,
        wallet: serializeWallet(updatedWallet as unknown as Record<string, unknown>),
        notification: notif
      });
    } catch (err) {
      res.status(400).json({ error: formatAppwriteErrorFr(err, 'Erreur lors du retrait du fond.') });
    }
  });

  app.post('/api/earn/withdraw-profit', requireAuth, requireVerified, async (req: AuthedRequest, res: Response) => {
    try {
      const userId = req.authUser!.$id;
      const earnRes = await adminDb.listRows({
        databaseId: APPWRITE_DATABASE_ID,
        tableId: TABLES.EARN,
        queries: [Query.equal('user_id', userId), Query.limit(500)]
      });

      const nowMs = Date.now();
      let totalEpargne = 0;
      let totalFondRetire = 0;
      let totalProfitRetire = 0;
      let rawAccrued = 0;

      for (const row of earnRes.rows) {
        const amt = Number(row.montant) || 0;
        if (row.type_gain === 'epargne') {
          totalEpargne += amt;
          const ts = Date.parse(String(row.date || row.$createdAt || ''));
          if (!Number.isNaN(ts)) {
            const elapsedMs = Math.max(0, nowMs - ts);
            rawAccrued += (amt * 0.08 * elapsedMs) / (365 * 86400 * 1000);
          }
        } else if (row.type_gain === 'retrait_fond') {
          totalFondRetire += amt;
        } else if (row.type_gain === 'retrait_profit') {
          totalProfitRetire += amt;
        }
      }

      const fondActif = Math.max(0, totalEpargne - totalFondRetire);
      const activeRatio = totalEpargne > 0 ? Math.max(0, Math.min(1, fondActif / totalEpargne)) : 0;
      const availableProfit = Math.max(0, Math.floor(rawAccrued * activeRatio - totalProfitRetire));

      if (availableProfit < 1) {
        res.status(400).json({
          error: 'Aucun profit Épargne accumulé à retirer pour le moment (rendement 8%/an calculé en continu).'
        });
        return;
      }

      const wallet = await getOrCreateWalletRow(userId);
      const soldeDisp = Number(wallet.solde_disponible) || 0;
      const soldeBloque = Number(wallet.solde_bloque) || 0;
      const compteTrade = getCompteTradeArFromWallet(wallet as unknown as Record<string, unknown>);
      const coins = parseCoinsJson(wallet.coins_json);

      const nextDisp = Number((soldeDisp + availableProfit).toFixed(2));
      const nextTotal = Number((nextDisp + compteTrade + soldeBloque).toFixed(2));

      const updatedWallet = await adminDb.updateRow({
        databaseId: APPWRITE_DATABASE_ID,
        tableId: TABLES.WALLETS,
        rowId: wallet.$id,
        data: {
          solde_disponible: nextDisp,
          solde_total: nextTotal,
          date_maj: new Date().toISOString(),
          coins_json: encodeCoinsWithTradeAr(coins, compteTrade)
        }
      });

      await syncUserSolde(userId, nextDisp);

      const earnRow = await adminDb.createRow({
        databaseId: APPWRITE_DATABASE_ID,
        tableId: TABLES.EARN,
        rowId: ID.unique(),
        data: {
          user_id: userId,
          type_gain: 'retrait_profit',
          montant: availableProfit,
          description: 'Retrait profit Épargne → Wallet',
          date: new Date().toISOString(),
          task_id: ''
        }
      });

      const notif = await createNotification(
        userId,
        'Retrait profit Earn',
        `+${availableProfit.toLocaleString('fr-FR')} Ar de profit Épargne crédité dans votre Wallet`,
        'success'
      );

      res.status(201).json({
        amount: availableProfit,
        earn: earnRow,
        wallet: serializeWallet(updatedWallet as unknown as Record<string, unknown>),
        notification: notif
      });
    } catch (err) {
      res.status(400).json({ error: formatAppwriteErrorFr(err, 'Erreur lors du retrait du profit.') });
    }
  });

  app.delete('/api/earn/history', requireAuth, requireVerified, async (req: AuthedRequest, res: Response) => {
    try {
      const userId = req.authUser!.$id;
      let deletedCount = 0;

      while (true) {
        const batch = await adminDb.listRows({
          databaseId: APPWRITE_DATABASE_ID,
          tableId: TABLES.EARN,
          queries: [Query.equal('user_id', userId), Query.limit(100)]
        });
        if (batch.rows.length === 0) break;

        await Promise.all(
          batch.rows.map(r =>
            adminDb.deleteRow({
              databaseId: APPWRITE_DATABASE_ID,
              tableId: TABLES.EARN,
              rowId: r.$id
            })
          )
        );
        deletedCount += batch.rows.length;
        if (batch.rows.length < 100) break;
      }

      res.json({ ok: true, deletedCount });
    } catch (err) {
      res.status(400).json({ error: formatAppwriteErrorFr(err, 'Erreur lors de la suppression de l’historique Earn.') });
    }
  });

  // ========================================================
  // 7. NOTIFICATIONS & SUPPORT PROBLÈMES
  // ========================================================

  app.get('/api/notifications/stream', requireAuth, requireVerified, async (req: AuthedRequest, res: Response) => {
    const userId = req.authUser!.$id;
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const seenIds = new Set<string>();
    try {
      const initial = await adminDb.listRows({
        databaseId: APPWRITE_DATABASE_ID,
        tableId: TABLES.NOTIFICATIONS,
        queries: [Query.equal('user_id', userId), Query.orderDesc('date'), Query.limit(50)]
      });
      for (const r of initial.rows) {
        seenIds.add(r.$id);
      }
    } catch {
      // ignore initial snapshot error
    }

    const pushRow = (row: Record<string, unknown> & { $id?: string }) => {
      if (row.$id) {
        if (seenIds.has(row.$id)) return;
        seenIds.add(row.$id);
      }
      if (!res.writableEnded) {
        res.write(`event: notification\ndata: ${JSON.stringify(row)}\n\n`);
      }
    };

    res.write(': connected\n\n');

    const channelKey = `user:${userId}`;
    notificationEmitter.on(channelKey, pushRow);

    const heartbeat = setInterval(() => {
      if (!res.writableEnded) {
        res.write(': ping\n\n');
      }
    }, 20000);

    const syncCheck = setInterval(async () => {
      try {
        const latest = await adminDb.listRows({
          databaseId: APPWRITE_DATABASE_ID,
          tableId: TABLES.NOTIFICATIONS,
          queries: [Query.equal('user_id', userId), Query.orderDesc('date'), Query.limit(10)]
        });
        for (const r of [...latest.rows].reverse()) {
          if (!seenIds.has(r.$id)) {
            pushRow(r as unknown as Record<string, unknown> & { $id?: string });
          }
        }
      } catch {
        // ignore transient polling error
      }
    }, 15000);

    req.on('close', () => {
      notificationEmitter.off(channelKey, pushRow);
      clearInterval(heartbeat);
      clearInterval(syncCheck);
    });
  });

  app.patch('/api/notifications/:id/read', requireAuth, async (req: AuthedRequest, res: Response) => {
    try {
      const userId = req.authUser!.$id;
      const notifId = String(req.params.id);
      const existing = await adminDb.getRow({
        databaseId: APPWRITE_DATABASE_ID,
        tableId: TABLES.NOTIFICATIONS,
        rowId: notifId
      });
      if (existing.user_id !== userId) {
        res.status(403).json({ error: 'Accès refusé.' });
        return;
      }
      const updated = await adminDb.updateRow({
        databaseId: APPWRITE_DATABASE_ID,
        tableId: TABLES.NOTIFICATIONS,
        rowId: notifId,
        data: { lu: true }
      });
      res.json({ notification: updated });
    } catch (err) {
      res.status(400).json({ error: formatAppwriteErrorFr(err) });
    }
  });

  app.post('/api/notifications/read-all', requireAuth, async (req: AuthedRequest, res: Response) => {
    try {
      const userId = req.authUser!.$id;
      const list = await adminDb.listRows({
        databaseId: APPWRITE_DATABASE_ID,
        tableId: TABLES.NOTIFICATIONS,
        queries: [Query.equal('user_id', userId), Query.equal('lu', false), Query.limit(100)]
      });
      await Promise.all(
        list.rows.map(r =>
          adminDb.updateRow({
            databaseId: APPWRITE_DATABASE_ID,
            tableId: TABLES.NOTIFICATIONS,
            rowId: r.$id,
            data: { lu: true }
          })
        )
      );
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ error: formatAppwriteErrorFr(err) });
    }
  });

  // ========================================================
  // 7B. ALERTES DE PRIX CRYPTO (HAUSSIÈRE / BAISSIÈRE + PUSH)
  // ========================================================

  app.get('/api/alerts', requireAuth, (req: AuthedRequest, res: Response) => {
    try {
      const userId = req.authUser!.$id;
      res.json({ alerts: listUserPriceAlerts(userId) });
    } catch (err) {
      res.status(400).json({ error: formatAppwriteErrorFr(err, 'Erreur chargement alertes de prix.') });
    }
  });

  app.post('/api/alerts', requireAuth, (req: AuthedRequest, res: Response) => {
    try {
      const userId = req.authUser!.$id;
      const rawSym = String(req.body?.symbol || '').toUpperCase().trim();
      const symbol = rawSym === 'MATIC' ? 'POL' : rawSym;
      const direction = req.body?.direction === 'below' ? 'below' : 'above';
      const targetPriceUsd = Number(req.body?.targetPriceUsd);
      const note = req.body?.note ? String(req.body.note).trim() : undefined;

      if (!symbol || !marketCache.coins[symbol]) {
        res.status(400).json({ error: `Crypto non reconnue (${rawSym || '?'})` });
        return;
      }
      if (!Number.isFinite(targetPriceUsd) || targetPriceUsd <= 0) {
        res.status(400).json({ error: 'Veuillez entrer un prix cible supérieur à 0 $.' });
        return;
      }

      const currentPriceUsd = getSalomaPriceUsd(symbol) || marketCache.coins[symbol]?.salomaPrice || 0;
      const alert = createUserPriceAlert({
        userId,
        symbol,
        direction,
        targetPriceUsd,
        createdPriceUsd: currentPriceUsd,
        note
      });

      if (currentPriceUsd > 0) {
        triggerPriceAlertNotifications(symbol, currentPriceUsd);
      }

      const alerts = listUserPriceAlerts(userId);
      const latest = alerts.find(a => a.id === alert.id) || alert;
      res.status(201).json({ alert: latest, alerts });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Impossible de créer l’alerte.' });
    }
  });

  app.patch('/api/alerts/:id', requireAuth, (req: AuthedRequest, res: Response) => {
    try {
      const userId = req.authUser!.$id;
      const alertId = String(req.params.id || '').trim();
      const updated = updateUserPriceAlert(userId, alertId, {
        active: typeof req.body?.active === 'boolean' ? req.body.active : undefined,
        rearm: Boolean(req.body?.rearm)
      });
      if (!updated) {
        res.status(404).json({ error: 'Alerte introuvable.' });
        return;
      }
      if (updated.active) {
        const currentPriceUsd = getSalomaPriceUsd(updated.symbol);
        if (currentPriceUsd > 0) {
          triggerPriceAlertNotifications(updated.symbol, currentPriceUsd);
        }
      }
      res.json({ alert: updated, alerts: listUserPriceAlerts(userId) });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Erreur mise à jour alerte.' });
    }
  });

  app.delete('/api/alerts/:id', requireAuth, (req: AuthedRequest, res: Response) => {
    try {
      const userId = req.authUser!.$id;
      const alertId = String(req.params.id || '').trim();
      const removed = deleteUserPriceAlert(userId, alertId);
      if (!removed) {
        res.status(404).json({ error: 'Alerte introuvable.' });
        return;
      }
      res.json({ ok: true, alerts: listUserPriceAlerts(userId) });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Erreur suppression alerte.' });
    }
  });

  app.post('/api/problemes', requireAuth, async (req: AuthedRequest, res: Response) => {
    try {
      const userId = req.authUser!.$id;
      const message = String(req.body?.message || '').trim();
      if (!message) {
        res.status(400).json({ error: 'Veuillez écrire votre message.' });
        return;
      }
      const row = await adminDb.createRow({
        databaseId: APPWRITE_DATABASE_ID,
        tableId: TABLES.PROBLEMES,
        rowId: ID.unique(),
        data: {
          user_id: userId,
          nom: String(req.userRow?.nom || req.authUser?.name || 'Client'),
          email: req.authUser!.email,
          telephone: String(req.userRow?.telephone || ''),
          message,
          statut: 'en_attente',
          date: new Date().toISOString()
        }
      });
      res.status(201).json({ problem: row });
    } catch (err) {
      res.status(400).json({ error: formatAppwriteErrorFr(err) });
    }
  });

  // ========================================================
  // 8. ADMIN ROUTES (VALIDATION DÉPÔTS/RETRAITS RÉELS)
  // ========================================================

  function getAdminHmacSecret(pinOverride?: string): string {
    return crypto
      .createHash('sha256')
      .update(
        `${pinOverride || getConfiguredAdminPin()}:${APPWRITE_PROJECT_ID}:${getConfiguredAdminEmail()}:saloma-admin-sec-v2`
      )
      .digest('hex');
  }

  function signAdminPayload(payloadObj: Record<string, unknown>, secret: string): string {
    const payloadB64 = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString('base64url');
    const sig = crypto.createHmac('sha256', secret).update(payloadB64).digest('base64url');
    return `${payloadB64}.${sig}`;
  }

  function verifyAdminSignedPayload<T extends Record<string, unknown>>(
    token: string,
    secret: string
  ): T | null {
    try {
      const parts = String(token || '').split('.');
      if (parts.length !== 2) return null;
      const [payloadB64, sig] = parts;
      if (!payloadB64 || !sig) return null;
      const expectedSig = crypto.createHmac('sha256', secret).update(payloadB64).digest('base64url');
      if (sig.length !== expectedSig.length) return null;
      if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expectedSig))) return null;
      const parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as T;
      if (!parsed || typeof parsed !== 'object') return null;
      if (typeof parsed.exp === 'number' && parsed.exp < Date.now()) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  const ADMIN_OTP_VALIDITY_MS = 2 * 60 * 1000;
  const ADMIN_MAX_PIN_ATTEMPTS = 3;
  const ADMIN_LOCKOUT_MS = 15 * 60 * 1000;
  const ADMIN_ATTEMPTS_COOKIE = 'saloma_admin_attempts';

  const globalPinAttemptsKey = '__saloma_admin_pin_attempts__';
  const gAttempts = globalThis as unknown as Record<
    string,
    Map<string, { fails: number; blockedUntil: number }> | undefined
  >;
  const adminPinAttemptsMap =
    gAttempts[globalPinAttemptsKey] ||
    (gAttempts[globalPinAttemptsKey] = new Map<string, { fails: number; blockedUntil: number }>());

  function parseAdminCookies(cookieHeader: string | undefined): Record<string, string> {
    const out: Record<string, string> = {};
    if (!cookieHeader) return out;
    for (const part of cookieHeader.split(';')) {
      const idx = part.indexOf('=');
      if (idx === -1) continue;
      const k = part.slice(0, idx).trim();
      const v = part.slice(idx + 1).trim();
      if (k) out[k] = decodeURIComponent(v);
    }
    return out;
  }

  function getAdminClientKey(req: Request, email: string): string {
    const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    const ip = fwd || req.ip || req.socket?.remoteAddress || 'unknown';
    return `${ip}:${email}`;
  }

  function readAdminAttemptState(
    req: Request,
    clientKey: string,
    secret: string
  ): { fails: number; blockedUntil: number } {
    const now = Date.now();
    const mem = adminPinAttemptsMap.get(clientKey);
    let best = { fails: 0, blockedUntil: 0 };
    if (mem) {
      if (mem.blockedUntil > now) {
        best = { fails: mem.fails, blockedUntil: mem.blockedUntil };
      } else if (mem.blockedUntil === 0) {
        best = { fails: mem.fails, blockedUntil: 0 };
      } else {
        adminPinAttemptsMap.delete(clientKey);
      }
    }
    const cookies = parseAdminCookies(req.headers.cookie);
    const rawCookie = cookies[ADMIN_ATTEMPTS_COOKIE];
    if (rawCookie) {
      const parsed = verifyAdminSignedPayload<{
        fails?: number;
        blockedUntil?: number;
        exp?: number;
      }>(rawCookie, secret);
      if (parsed) {
        const cBlockedUntil = Number(parsed.blockedUntil) || 0;
        const cFails = Number(parsed.fails) || 0;
        if (cBlockedUntil > now && cBlockedUntil > best.blockedUntil) {
          best = { fails: Math.max(cFails, best.fails), blockedUntil: cBlockedUntil };
        } else if (cBlockedUntil === 0 && best.blockedUntil === 0) {
          best = { fails: Math.max(cFails, best.fails), blockedUntil: 0 };
        }
      }
    }
    return best;
  }

  function writeAdminAttemptCookie(
    res: Response,
    state: { fails: number; blockedUntil: number },
    secret: string
  ) {
    const isProd = process.env.NODE_ENV === 'production' || Boolean(process.env.VERCEL);
    const secureFlag = isProd ? '; Secure' : '';
    if (state.fails === 0 && state.blockedUntil === 0) {
      res.setHeader(
        'Set-Cookie',
        `${ADMIN_ATTEMPTS_COOKIE}=; Path=/api/admin; HttpOnly; SameSite=Lax; Max-Age=0${secureFlag}`
      );
      return;
    }
    const token = signAdminPayload(
      {
        fails: state.fails,
        blockedUntil: state.blockedUntil,
        exp: Date.now() + ADMIN_LOCKOUT_MS
      },
      secret
    );
    res.setHeader(
      'Set-Cookie',
      `${ADMIN_ATTEMPTS_COOKIE}=${encodeURIComponent(token)}; Path=/api/admin; HttpOnly; SameSite=Lax; Max-Age=900${secureFlag}`
    );
  }

  function createAdminSessionToken(email: string, pin: string): string {
    return signAdminPayload(
      {
        kind: 'admin-session',
        email,
        pinHash: crypto.createHash('sha256').update(pin).digest('hex'),
        exp: Date.now() + 4 * 60 * 60 * 1000
      },
      getAdminHmacSecret(pin)
    );
  }

  app.post('/api/admin/send-code', async (req: Request, res: Response) => {
    try {
      const configuredEmail = getConfiguredAdminEmail();
      const configuredPin = getConfiguredAdminPin();
      if (!configuredEmail || !configuredPin) {
        console.error('[SALOMA Admin] Configuration serveur manquante.');
        res.status(400).json({
          success: false,
          ok: false,
          message: 'Configuration serveur manquante',
          error: 'Configuration serveur manquante'
        });
        return;
      }

      const cleanEmail = String(req.body?.email || '').trim().toLowerCase();
      if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
        res.status(400).json({
          success: false,
          ok: false,
          message: 'Adresse e-mail administrateur invalide.',
          error: 'Adresse e-mail administrateur invalide.'
        });
        return;
      }
      if (cleanEmail !== configuredEmail) {
        res.status(403).json({
          success: false,
          ok: false,
          message: 'Accès refusé : Email administrateur incorrect.',
          error: 'Accès refusé : Email administrateur incorrect.'
        });
        return;
      }

      const anonAcc = new Account(getAnonClient());
      const token = await anonAcc.createEmailToken({
        userId: ID.unique(),
        email: configuredEmail
      });

      const issuedAt = Date.now();
      const expiresAt = issuedAt + ADMIN_OTP_VALIDITY_MS;
      const challengeToken = signAdminPayload(
        {
          kind: 'admin-appwrite-otp-v3',
          email: configuredEmail,
          userId: token.userId,
          issuedAt,
          exp: expiresAt
        },
        getAdminHmacSecret()
      );

      res.json({
        success: true,
        ok: true,
        email: configuredEmail,
        challengeToken,
        expiresAt,
        expiresInSeconds: 120,
        message: 'Code de vérification à 6 chiffres envoyé par email (valide 2 minutes).'
      });
    } catch (err) {
      const e = err as { code?: number; type?: string; message?: string };
      const isRateLimited = e?.code === 429 || e?.type === 'general_rate_limit_exceeded';
      console.error(
        '[SALOMA Admin] Erreur send-code Appwrite:',
        err instanceof Error ? err.message : 'Erreur inconnue'
      );
      const errMsg = isRateLimited
        ? 'Trop de tentatives Appwrite. Veuillez patienter quelques instants avant de réessayer.'
        : formatAppwriteErrorFr(err, "Impossible d'envoyer le code de vérification par email.");
      res.status(isRateLimited ? 429 : 400).json({
        success: false,
        ok: false,
        message: errMsg,
        error: errMsg
      });
    }
  });

  async function handleAdminVerifyRoute(req: Request, res: Response) {
    try {
      const configuredEmail = getConfiguredAdminEmail();
      const configuredPin = getConfiguredAdminPin();
      if (!configuredEmail || !configuredPin) {
        console.error('[SALOMA Admin] Configuration serveur manquante.');
        res.status(400).json({
          success: false,
          ok: false,
          message: 'Configuration serveur manquante',
          error: 'Configuration serveur manquante'
        });
        return;
      }

      const cleanEmail = String(req.body?.email || '').trim().toLowerCase();
      const cleanEmailCode = String(req.body?.emailCode || req.body?.otp || '').trim();
      const cleanCode = String(req.body?.code || req.body?.pin || '').trim();
      const challengeToken = String(req.body?.challengeToken || '').trim();

      if (!cleanEmail || !cleanEmailCode || !cleanCode) {
        res.status(400).json({
          success: false,
          ok: false,
          message: 'Veuillez saisir Email, Code 6 chiffres et Code à 9 chiffres.',
          error: 'Veuillez saisir Email, Code 6 chiffres et Code à 9 chiffres.'
        });
        return;
      }
      if (cleanEmail !== configuredEmail) {
        res.status(403).json({
          success: false,
          ok: false,
          message: 'Accès refusé : Email administrateur incorrect.',
          error: 'Accès refusé : Email administrateur incorrect.'
        });
        return;
      }

      const secret = getAdminHmacSecret();
      const clientKey = getAdminClientKey(req, configuredEmail);
      const attemptState = readAdminAttemptState(req, clientKey, secret);
      if (attemptState.blockedUntil > Date.now()) {
        const minsLeft = Math.max(1, Math.ceil((attemptState.blockedUntil - Date.now()) / 60000));
        const msg = `Trop de tentatives incorrectes. Accès bloqué pendant ${minsLeft} minute(s).`;
        res.status(429).json({
          success: false,
          ok: false,
          message: msg,
          error: msg
        });
        return;
      }

      if (!/^\d{6}$/.test(cleanEmailCode)) {
        res.status(403).json({
          success: false,
          ok: false,
          message: 'Accès refusé : Le code reçu par email doit contenir exactement 6 chiffres.',
          error: 'Accès refusé : Le code reçu par email doit contenir exactement 6 chiffres.'
        });
        return;
      }
      if (!/^\d{9}$/.test(cleanCode)) {
        res.status(403).json({
          success: false,
          ok: false,
          message: 'Le code de sécurité administrateur doit contenir exactement 9 chiffres.',
          error: 'Le code de sécurité administrateur doit contenir exactement 9 chiffres.'
        });
        return;
      }

      // Étape 1 : Validité stricte 2 minutes + Appwrite Auth OTP
      const challenge = verifyAdminSignedPayload<{
        kind?: string;
        email?: string;
        userId?: string;
        issuedAt?: number;
        exp?: number;
      }>(challengeToken, secret);

      if (
        !challenge ||
        challenge.kind !== 'admin-appwrite-otp-v3' ||
        String(challenge.email || '').trim().toLowerCase() !== configuredEmail ||
        !challenge.userId ||
        (typeof challenge.issuedAt === 'number' &&
          Date.now() - challenge.issuedAt > ADMIN_OTP_VALIDITY_MS)
      ) {
        res.status(403).json({
          success: false,
          ok: false,
          message: 'Code expiré, demandez un nouveau code',
          error: 'Code expiré, demandez un nouveau code'
        });
        return;
      }

      const anonAcc = new Account(getAnonClient());
      let tempSess: { $id?: string; secret?: string } | null = null;
      try {
        tempSess = await anonAcc.createSession({
          userId: challenge.userId,
          secret: cleanEmailCode
        });
      } catch {
        res.status(403).json({
          success: false,
          ok: false,
          message: 'Accès refusé : Code à 6 chiffres incorrect ou expiré.',
          error: 'Accès refusé : Code à 6 chiffres incorrect ou expiré.'
        });
        return;
      }

      let appwriteEmailMatches = true;
      if (tempSess?.secret) {
        try {
          const tempAcc = new Account(getUserSessionClient(tempSess.secret));
          const accObj = await tempAcc.get();
          appwriteEmailMatches =
            String(accObj?.email || '').trim().toLowerCase() === configuredEmail;
          await tempAcc.deleteSession({ sessionId: 'current' });
        } catch {
          // ignore cleanup failure
        }
      }

      if (!appwriteEmailMatches) {
        res.status(403).json({
          success: false,
          ok: false,
          message: 'Accès refusé : Email administrateur incorrect.',
          error: 'Accès refusé : Email administrateur incorrect.'
        });
        return;
      }

      // Étape 2 : Vérifier ADMIN_PIN (3 tentatives max puis blocage 15 minutes)
      if (cleanCode !== configuredPin) {
        const nextFails = attemptState.fails + 1;
        const isNowBlocked = nextFails >= ADMIN_MAX_PIN_ATTEMPTS;
        const nextState = {
          fails: nextFails,
          blockedUntil: isNowBlocked ? Date.now() + ADMIN_LOCKOUT_MS : 0
        };
        adminPinAttemptsMap.set(clientKey, nextState);
        writeAdminAttemptCookie(res, nextState, secret);
        const errMsg = isNowBlocked
          ? 'Code à 9 chiffres incorrect. 3 tentatives échouées : accès bloqué pendant 15 minutes.'
          : `Code à 9 chiffres incorrect. Tentative ${nextFails}/${ADMIN_MAX_PIN_ATTEMPTS}.`;
        res.status(isNowBlocked ? 429 : 403).json({
          success: false,
          ok: false,
          message: errMsg,
          error: errMsg
        });
        return;
      }

      adminPinAttemptsMap.delete(clientKey);
      writeAdminAttemptCookie(res, { fails: 0, blockedUntil: 0 }, secret);

      const adminSessionToken = createAdminSessionToken(configuredEmail, configuredPin);
      res.json({
        success: true,
        ok: true,
        email: configuredEmail,
        adminSessionToken
      });
    } catch (err) {
      console.error(
        '[SALOMA Admin] Erreur verify Appwrite:',
        err instanceof Error ? err.message : 'Erreur inconnue'
      );
      res.status(400).json({
        success: false,
        ok: false,
        message: 'Accès refusé : Vérification administrateur échouée.',
        error: 'Accès refusé : Vérification administrateur échouée.'
      });
    }
  }

  app.post('/api/admin/verify', handleAdminVerifyRoute);
  app.post('/api/admin/unlock', handleAdminVerifyRoute);

  function requireAdminPin(req: Request, res: Response, next: NextFunction) {
    const configuredEmail = getConfiguredAdminEmail();
    const configuredPin = getConfiguredAdminPin();
    const pin = String(req.headers['x-admin-pin'] || '').trim();
    const email = String(req.headers['x-admin-email'] || '').trim().toLowerCase();
    const adminToken = String(req.headers['x-admin-token'] || '').trim();
    if (
      !configuredEmail ||
      !configuredPin ||
      !email ||
      email !== configuredEmail ||
      !/^\d{9}$/.test(pin) ||
      pin !== configuredPin
    ) {
      res.status(403).json({
        error: 'Accès refusé. Email administrateur ou code à 9 chiffres incorrect.'
      });
      return;
    }
    const verifiedSess = verifyAdminSignedPayload<{
      kind?: string;
      email?: string;
      pinHash?: string;
      exp?: number;
    }>(adminToken, getAdminHmacSecret(pin));
    const expectedPinHash = crypto.createHash('sha256').update(pin).digest('hex');
    if (
      !verifiedSess ||
      verifiedSess.kind !== 'admin-session' ||
      String(verifiedSess.email || '').trim().toLowerCase() !== configuredEmail ||
      verifiedSess.pinHash !== expectedPinHash
    ) {
      res.status(403).json({
        error: 'Session administrateur expirée ou vérification email 6 chiffres requise.'
      });
      return;
    }
    next();
  }

  app.get('/api/admin/overview', requireAdminPin, async (_req: Request, res: Response) => {
    try {
      try {
        await refreshMarketPrices();
      } catch {
        // use latest cached prices if upstream refresh lags
      }
      await ensureCoreAppwriteTables();
      const [usersRes, walletsRes, txRes, tradesRes, echangesRes, probRes, bybitLiveBal] = await Promise.all([
        safeOverviewListRows('USERS', [Query.orderDesc('$createdAt'), Query.limit(100)]),
        safeOverviewListRows('WALLETS', [Query.limit(100)]),
        safeOverviewListRows('DEPOTS_RETRAITS', [Query.orderDesc('$createdAt'), Query.limit(100)]),
        safeOverviewListRows('TRADES', [Query.orderDesc('$createdAt'), Query.limit(100)]),
        safeOverviewListRows('ECHANGES', [Query.orderDesc('$createdAt'), Query.limit(100)]),
        safeOverviewListRows('PROBLEMES', [Query.orderDesc('$createdAt'), Query.limit(100)]),
        checkSponsorConnectionStatus('bybit').catch(() => ({
          sponsor: 'BYBIT',
          connected: false,
          usdtBalance: 0,
          source: 'none'
        }))
      ]);

      const nowMs = Date.now();
      const dayCutoff = nowMs - 24 * 60 * 60 * 1000;
      const weekCutoff = nowMs - 7 * 24 * 60 * 60 * 1000;
      const monthCutoff = nowMs - 30 * 24 * 60 * 60 * 1000;

      const makeBucket = () => ({ tradeAr: 0, echangeAr: 0, retraitAr: 0, totalAr: 0 });
      const profits = {
        jour: makeBucket(),
        semaine: makeBucket(),
        mois: makeBucket(),
        total: makeBucket()
      };

      const addProfit = (tsMs: number, kind: 'tradeAr' | 'echangeAr' | 'retraitAr', amountAr: number) => {
        if (!Number.isFinite(amountAr) || amountAr <= 0) return;
        profits.total[kind] += amountAr;
        profits.total.totalAr += amountAr;
        if (tsMs >= monthCutoff) {
          profits.mois[kind] += amountAr;
          profits.mois.totalAr += amountAr;
        }
        if (tsMs >= weekCutoff) {
          profits.semaine[kind] += amountAr;
          profits.semaine.totalAr += amountAr;
        }
        if (tsMs >= dayCutoff) {
          profits.jour[kind] += amountAr;
          profits.jour.totalAr += amountAr;
        }
      };

      const tradeFeeRate = getSalomaTradeFeeRate();
      for (const tr of tradesRes.rows) {
        if (String(tr.statut || '') === 'annule') continue;
        const tsMs = Date.parse(String(tr.date_creation || tr.$createdAt || '')) || nowMs;
        const margin = Number(tr.montant) || 0;
        const feeAr = Math.round(margin * tradeFeeRate);
        addProfit(tsMs, 'tradeAr', feeAr);
      }

      for (const ex of echangesRes.rows) {
        const tsMs = Date.parse(String(ex.date || ex.$createdAt || '')) || nowMs;
        const targetDev = String(ex.vers_devise || 'Ar').toUpperCase();
        const fraisVal = Number(ex.frais) || 0;
        const feeAr = targetDev === 'AR' ? fraisVal : fraisVal * getSalomaPriceUsd(targetDev) * USD_TO_MGA;
        addProfit(tsMs, 'echangeAr', Math.round(feeAr));
      }

      const clientTxRows = txRes.rows.filter(tx => String(tx.user_id || '') !== ADMIN_WALLET_USER_ID);
      const clientWalletRows = walletsRes.rows.filter(w => String(w.user_id || '') !== ADMIN_WALLET_USER_ID);

      for (const tx of clientTxRows) {
        if (tx.type !== 'retrait' || tx.statut === 'refuse') continue;
        const tsMs = Date.parse(String(tx.date || tx.$createdAt || '')) || nowMs;
        const dev = String(tx.devise || 'USDT').toUpperCase();
        const fraisVal = Number(tx.frais) || 0;
        const feeAr = dev === 'AR' ? fraisVal : fraisVal * getSalomaPriceUsd(dev) * USD_TO_MGA;
        addProfit(tsMs, 'retraitAr', Math.round(feeAr));
      }

      // SÉPARATION STRICTE DES FONDS :
      // 1. Total Argent Clients dans SALOMA (Portefeuilles clients uniquement, JAMAIS mélangé avec Bybit ni Portefeuille Admin)
      let totalClientsBalanceAr = 0;
      for (const w of clientWalletRows) {
        const serialized = serializeWallet(w as unknown as Record<string, unknown>);
        const fiatTotalAr = Number(serialized.solde_total) || 0;
        const coins = parseCoinsJson(w.coins_json);
        let cryptoAr = 0;
        for (const [sym, qty] of Object.entries(coins)) {
          if (qty > 0) {
            cryptoAr += qty * getSalomaPriceUsd(sym) * USD_TO_MGA;
          }
        }
        totalClientsBalanceAr += fiatTotalAr + cryptoAr;
      }
      totalClientsBalanceAr = Math.round(totalClientsBalanceAr);
      const totalClientsBalanceUsdt = Number((totalClientsBalanceAr / USD_TO_MGA).toFixed(4));

      // 2. Total Liquidité BYBIT (Compte Admin / Liquidité SALOMA uniquement)
      const totalBybitLiquidityUsdt = bybitLiveBal.connected
        ? Number((Number(bybitLiveBal.usdtBalance) || 0).toFixed(4))
        : 0;

      // 3. Total Frais 0.1% gagnés par SALOMA + Séparation ClientTrade / HedgeTrade
      const separated = getSeparatedTradesSnapshot();
      const ledgerIds = new Set(separated.clientTrades.map(c => c.id));
      const mergedClientTrades = [...separated.clientTrades];
      for (const tr of tradesRes.rows) {
        const id = String(tr.$id || '');
        if (!id || ledgerIds.has(id)) continue;
        const pair = String(tr.paire || 'BTC/USDT');
        const baseSym = pair.split('/')[0]?.toUpperCase().trim() || 'BTC';
        const entryPrice = Number(tr.prix) || 1;
        const amountUsdt = Number(((Number(tr.montant) || 0) / USD_TO_MGA).toFixed(4));
        const feeUsdt = Number((amountUsdt * tradeFeeRate).toFixed(6));
        const statut = String(tr.statut || '');
        mergedClientTrades.push({
          id,
          clientId: String(tr.user_id || ''),
          pair,
          baseSymbol: baseSym,
          side: String(tr.type || '') === 'vente' ? 'SELL' : 'BUY',
          amountUsdt,
          cryptoQty: Number((amountUsdt / entryPrice).toFixed(8)),
          entryPrice,
          exitPrice: statut === 'en_cours' ? null : Number(tr.close_price || entryPrice),
          salomaFeePct: Number((tradeFeeRate * 100).toFixed(2)),
          salomaFeeUsdt: feeUsdt,
          totalDebitedUsdt: Number((amountUsdt + feeUsdt).toFixed(6)),
          pnlUsdt: Number(((Number(tr.profit) || 0) / USD_TO_MGA).toFixed(4)),
          returnedUsdt: null,
          status:
            statut === 'annule'
              ? 'CANCELLED_REFUNDED'
              : statut === 'en_cours'
                ? 'OPEN'
                : 'CLOSED',
          hedgeTradeId: null,
          openedAt: String(tr.date_creation || tr.$createdAt || ''),
          closedAt: tr.date_cloture ? String(tr.date_cloture) : null
        });
      }

      const totalSalomaFeesAr = Math.round(profits.total.tradeAr);
      const totalSalomaFeesUsdt = Number(
        Math.max(separated.totalLedgerSalomaFeesUsdt, totalSalomaFeesAr / USD_TO_MGA).toFixed(4)
      );

      const marketComparison = buildAdminMarketComparison();
      const adminOwnWalletData = await loadAdminOwnWalletAndTxs();

      res.json({
        users: usersRes.rows.map(r => sanitizeUserRow(r as unknown as Record<string, unknown>)),
        transactions: clientTxRows,
        trades: tradesRes.rows,
        echanges: echangesRes.rows,
        problemes: probRes.rows,
        profits,
        adminWallet: adminOwnWalletData.wallet,
        adminWalletTransactions: adminOwnWalletData.transactions,
        adminWalletAddresses: getUserWalletAddresses(ADMIN_WALLET_USER_ID),
        exchangeSummary: {
          totalBybitLiquidityUsdt,
          bybitLiquidityConnected: bybitLiveBal.connected,
          totalClientsBalanceAr,
          totalClientsBalanceUsdt,
          totalSalomaFeesUsdt,
          totalSalomaFeesAr,
          totalBybitFeesPaidUsdt: separated.totalBybitFeesPaidUsdt,
          clientTrades: mergedClientTrades.slice(0, 100),
          hedgeTrades: separated.hedgeTrades.slice(0, 100)
        },
        marketComparison,
        apis: getMaskedApisConfig(),
        salomaFees: {
          ...brokerApisStore.salomaFees,
          bybitRecoveryMarginPct: getActiveSponsorMarginPct()
        },
        liquidityAlerts: getActiveLiquidityAlerts(),
        turnstile: getMaskedTurnstileConfig(),
        bybitStatus: {
          online: isAnyExchangeWsOnline() || marketCache.bybitOnline,
          wsOnline: isAnyExchangeWsOnline(),
          latencyMs: marketCache.latencyMs,
          updatedAt: marketCache.updatedAt,
          primaryExchange: getActiveExchangeUpper()
        }
      });
    } catch (err) {
      res.status(400).json({ error: formatAppwriteErrorFr(err) });
    }
  });

  app.post('/api/admin/liquidity-alerts/clear', requireAdminPin, (req: Request, res: Response) => {
    try {
      const alertId = typeof req.body?.id === 'string' ? req.body.id.trim() : undefined;
      clearSponsorLiquidityAlert(alertId || undefined);
      res.json({ ok: true, liquidityAlerts: getActiveLiquidityAlerts() });
    } catch (err) {
      res.status(400).json({ error: formatAppwriteErrorFr(err, 'Erreur mise à jour alertes liquidité.') });
    }
  });

  // ========================================================
  // 8B. ADMIN 3 APIS (BYBIT, OKX, BINANCE — SECRETS MASQUÉS + STATUT TEMPS RÉEL)
  // ========================================================

  app.get('/api/admin/apis', requireAdminPin, (_req: Request, res: Response) => {
    res.json({ apis: getMaskedApisConfig() });
  });

  const handleSponsorStatusRoute = async (req: Request, res: Response) => {
    try {
      const provider = String(req.params.sponsor || '').toLowerCase().trim() as BrokerExchangeId;
      if (provider !== 'bybit' && provider !== 'okx' && provider !== 'binance') {
        res.status(200).json({
          connected: false,
          usdtBalance: 0,
          source: 'none',
          error: 'Sponsor inconnu (bybit, okx ou binance).',
          message: 'Sponsor inconnu (bybit, okx ou binance).'
        });
        return;
      }
      const overrideCreds =
        req.method === 'POST' && req.body && typeof req.body === 'object'
          ? {
              apiKey: typeof req.body.apiKey === 'string' ? req.body.apiKey : '',
              secret: typeof req.body.secret === 'string' ? req.body.secret : '',
              passphrase: typeof req.body.passphrase === 'string' ? req.body.passphrase : ''
            }
          : undefined;

      const status = await checkSponsorConnectionStatus(provider, overrideCreds);
      if (status.connected) {
        for (const a of sponsorLiquidityAlerts) {
          if (a.active && a.sponsor === status.sponsor && a.asset === 'USDT' && status.usdtBalance >= a.requiredAmount) {
            a.active = false;
          }
        }
      }
      res.status(200).json({ ...status, liquidityAlerts: getActiveLiquidityAlerts() });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Erreur vérification statut API.';
      console.error('[SALOMA handleSponsorStatusRoute] Erreur inattendue:', err);
      res.status(200).json({
        sponsor: String(req.params.sponsor || '').toUpperCase(),
        connected: false,
        usdtBalance: 0,
        source: 'none',
        error: msg,
        message: msg
      });
    }
  };

  app.get('/api/:sponsor(bybit|okx|binance)/status', requireAdminPin, handleSponsorStatusRoute);
  app.post('/api/:sponsor(bybit|okx|binance)/status', requireAdminPin, handleSponsorStatusRoute);

  app.post('/api/admin/apis/primary', requireAdminPin, async (req: Request, res: Response) => {
    try {
      const provider = String(req.body?.primaryApi || '').toLowerCase().trim() as BrokerExchangeId;
      if (provider !== 'bybit' && provider !== 'okx' && provider !== 'binance') {
        res.status(200).json({
          success: false,
          ok: false,
          error: 'API principale invalide (BYBIT, OKX ou BINANCE).'
        });
        return;
      }
      brokerApisStore.primaryApi = provider;
      brokerApisStore.providers[provider].enabled = true;
      brokerApisStore.salomaFees.bybitRecoveryMarginPct = clampMarginPct(
        brokerApisStore.providers[provider].marginPct,
        0.1
      );
      saveApisStore();
      recomputeMarketSalomaPrices();
      await refreshMarketPrices(true);
      broadcastWs(buildSnapshotPayload());
      res.status(200).json({
        success: true,
        ok: true,
        apis: getMaskedApisConfig(),
        salomaFees: brokerApisStore.salomaFees,
        marketComparison: buildAdminMarketComparison(),
        bybitStatus: {
          online: isAnyExchangeWsOnline() || marketCache.bybitOnline,
          wsOnline: isAnyExchangeWsOnline(),
          latencyMs: marketCache.latencyMs,
          updatedAt: marketCache.updatedAt,
          primaryExchange: getActiveExchangeUpper()
        }
      });
    } catch (err) {
      const msg = formatAppwriteErrorFr(err, 'Erreur sélection API principale.');
      console.error('[SALOMA /api/admin/apis/primary] Erreur:', err);
      res.status(200).json({ success: false, ok: false, error: msg, message: msg });
    }
  });

  app.post('/api/admin/fees', requireAdminPin, (req: Request, res: Response) => {
    try {
      const nextBybitMargin = Number(req.body?.bybitRecoveryMarginPct ?? 0.1);
      const nextTradeFee = Number(req.body?.tradeFeePct ?? 0.1);
      const nextExchangeFee = Number(req.body?.exchangeFeePct ?? 0.1);
      const nextWithdrawFee = Number(req.body?.withdrawFeePct ?? 0.15);
      const nextNetworkFee = Number(req.body?.networkFeeUsdt ?? 0.5);

      if (!Number.isFinite(nextBybitMargin) || nextBybitMargin < 0 || nextBybitMargin > 5) {
        res.status(200).json({ success: false, ok: false, error: '% Marge récupération frais Bybit doit être entre 0 et 5%.' });
        return;
      }
      if (!Number.isFinite(nextTradeFee) || nextTradeFee < 0 || nextTradeFee > 5) {
        res.status(200).json({ success: false, ok: false, error: 'Frais Trade % doit être entre 0 et 5%.' });
        return;
      }
      if (!Number.isFinite(nextExchangeFee) || nextExchangeFee < 0 || nextExchangeFee > 5) {
        res.status(200).json({ success: false, ok: false, error: 'Frais Échange % doit être entre 0 et 5%.' });
        return;
      }
      if (!Number.isFinite(nextWithdrawFee) || nextWithdrawFee < 0 || nextWithdrawFee > 5) {
        res.status(200).json({ success: false, ok: false, error: 'Frais Retrait % doit être entre 0 et 5%.' });
        return;
      }
      if (!Number.isFinite(nextNetworkFee) || nextNetworkFee < 0 || nextNetworkFee > 100) {
        res.status(200).json({ success: false, ok: false, error: 'Frais Réseau (USDT) doit être entre 0 et 100 USDT.' });
        return;
      }

      const clampedMargin = clampMarginPct(nextBybitMargin, 0.1);
      const nextBot3FeeEnabled =
        req.body?.bot3FeeEnabled !== undefined
          ? Boolean(req.body.bot3FeeEnabled)
          : Boolean(brokerApisStore.salomaFees?.bot3FeeEnabled);

      brokerApisStore.salomaFees = {
        bybitRecoveryMarginPct: clampedMargin,
        tradeFeePct: clampMarginPct(nextTradeFee, 0.1),
        exchangeFeePct: clampMarginPct(nextExchangeFee, 0.1),
        withdrawFeePct: clampMarginPct(nextWithdrawFee, 0.15),
        networkFeeUsdt: clampNetworkFeeUsdt(nextNetworkFee, 0.5),
        bot3FeeEnabled: nextBot3FeeEnabled
      };
      brokerApisStore.providers.bybit.marginPct = clampedMargin;
      brokerApisStore.providers[brokerApisStore.primaryApi].marginPct = clampedMargin;
      saveApisStore();
      void syncBot3AdminFeeToAppwrite(nextBot3FeeEnabled);
      recomputeMarketSalomaPrices();
      broadcastWs(buildSnapshotPayload());

      res.status(200).json({
        success: true,
        ok: true,
        salomaFees: brokerApisStore.salomaFees,
        apis: getMaskedApisConfig(),
        marketComparison: buildAdminMarketComparison()
      });
    } catch (err) {
      const msg = formatAppwriteErrorFr(err, 'Erreur sauvegarde configuration frais.');
      console.error('[SALOMA /api/admin/fees] Erreur:', err);
      res.status(200).json({ success: false, ok: false, error: msg, message: msg });
    }
  });

  app.post('/api/admin/bot3-fee', requireAdminPin, async (req: Request, res: Response) => {
    try {
      const nextEnabled =
        req.body?.enabled !== undefined
          ? Boolean(req.body.enabled)
          : !Boolean(brokerApisStore.salomaFees?.bot3FeeEnabled);

      brokerApisStore.salomaFees = {
        ...brokerApisStore.salomaFees,
        bot3FeeEnabled: nextEnabled
      };
      saveApisStore();
      await syncBot3AdminFeeToAppwrite(nextEnabled);

      res.status(200).json({
        success: true,
        ok: true,
        bot3FeeEnabled: nextEnabled,
        salomaFees: brokerApisStore.salomaFees,
        message: nextEnabled
          ? 'Frais SALOMA 0.1% - BOT 3 activé (ON).'
          : 'Frais SALOMA 0.1% - BOT 3 désactivé (OFF — 0 frais).'
      });
    } catch (err) {
      const msg = formatAppwriteErrorFr(err, 'Erreur mise à jour Frais SALOMA BOT 3.');
      res.status(200).json({ success: false, ok: false, error: msg, message: msg });
    }
  });

  app.post('/api/admin/apis/:provider/margin', requireAdminPin, async (req: Request, res: Response) => {
    try {
      const provider = String(req.params.provider || '').toLowerCase().trim() as BrokerExchangeId;
      if (provider !== 'bybit' && provider !== 'okx' && provider !== 'binance') {
        res.status(200).json({
          success: false,
          ok: false,
          error: 'Fournisseur API inconnu.',
          message: 'Fournisseur API inconnu.'
        });
        return;
      }
      const rawVal = req.body?.marginPct ?? req.body?.marge ?? null;
      const rawMargin = Number(String(rawVal ?? '').replace(',', '.'));
      if (rawVal === null || rawVal === undefined || rawVal === '' || !Number.isFinite(rawMargin) || rawMargin < 0 || rawMargin > 5) {
        res.status(200).json({
          success: false,
          ok: false,
          error: 'La marge % doit être comprise entre 0% et 5%.',
          message: 'La marge % doit être comprise entre 0% et 5%.'
        });
        return;
      }

      if (provider === 'bybit') {
        const overrideCreds =
          req.body && typeof req.body === 'object'
            ? {
                apiKey: typeof req.body.apiKey === 'string' ? req.body.apiKey : '',
                secret: typeof req.body.secret === 'string' ? req.body.secret : ''
              }
            : undefined;
        const connCheck = await checkSponsorConnectionStatus('bybit', overrideCreds);
        if (!connCheck.connected) {
          const reason = connCheck.error || connCheck.message || 'Connexion BYBIT non établie.';
          console.error('[SALOMA /api/admin/apis/bybit/margin] Refusé (Bybit non connecté):', reason);
          res.status(200).json({
            success: false,
            ok: false,
            connected: false,
            retCode: connCheck.retCode,
            retMsg: connCheck.retMsg,
            error: `Impossible d'appliquer : ${reason}`,
            message: `Impossible d'appliquer : ${reason}`,
            apis: getMaskedApisConfig(),
            salomaFees: brokerApisStore.salomaFees
          });
          return;
        }
      }

      const clamped = clampMarginPct(rawMargin, 0.1);
      brokerApisStore.providers[provider].marginPct = clamped;
      if (provider === brokerApisStore.primaryApi || provider === 'bybit') {
        brokerApisStore.salomaFees.bybitRecoveryMarginPct = clamped;
      }
      saveApisStore();
      recomputeMarketSalomaPrices();
      broadcastWs(buildSnapshotPayload());
      res.status(200).json({
        success: true,
        ok: true,
        connected: provider === 'bybit' ? true : undefined,
        message: `Marge ${provider.toUpperCase()} appliquée (${clamped}%) ✅`,
        apis: getMaskedApisConfig(),
        salomaFees: brokerApisStore.salomaFees,
        marketComparison: buildAdminMarketComparison()
      });
    } catch (err) {
      const msg = formatAppwriteErrorFr(err, 'Erreur mise à jour marge.');
      console.error('[SALOMA /api/admin/apis/:provider/margin] Erreur:', err);
      res.status(200).json({ success: false, ok: false, error: msg, message: msg });
    }
  });

  app.post('/api/admin/apis/:provider/toggle', requireAdminPin, async (req: Request, res: Response) => {
    try {
      const provider = String(req.params.provider || '').toLowerCase().trim() as BrokerExchangeId;
      if (provider !== 'bybit' && provider !== 'okx' && provider !== 'binance') {
        res.status(200).json({
          success: false,
          ok: false,
          error: 'Fournisseur API inconnu.',
          message: 'Fournisseur API inconnu.'
        });
        return;
      }
      const nextEnabled =
        typeof req.body?.enabled === 'boolean'
          ? req.body.enabled
          : req.body?.enabled === 'true'
            ? true
            : req.body?.enabled === 'false'
              ? false
              : !brokerApisStore.providers[provider].enabled;

      if (nextEnabled) {
        const overrideCreds =
          req.body && typeof req.body === 'object'
            ? {
                apiKey: typeof req.body.apiKey === 'string' ? req.body.apiKey : '',
                secret: typeof req.body.secret === 'string' ? req.body.secret : '',
                passphrase: typeof req.body.passphrase === 'string' ? req.body.passphrase : ''
              }
            : undefined;
        const connCheck = await checkSponsorConnectionStatus(provider, overrideCreds);
        if (!connCheck.connected) {
          const reason = connCheck.error || connCheck.message || `Connexion ${provider.toUpperCase()} non établie.`;
          console.error(`[SALOMA /api/admin/apis/${provider}/toggle] Refus activation:`, reason);
          res.status(200).json({
            success: false,
            ok: false,
            connected: false,
            retCode: connCheck.retCode,
            retMsg: connCheck.retMsg,
            error: `Impossible d'activer ${provider.toUpperCase()} : ${reason}`,
            message: `Impossible d'activer ${provider.toUpperCase()} : ${reason}`,
            apis: getMaskedApisConfig()
          });
          return;
        }
      }

      brokerApisStore.providers[provider].enabled = nextEnabled;

      if (!nextEnabled && brokerApisStore.primaryApi === provider) {
        const alt = (['bybit', 'okx', 'binance'] as const).find(
          id => id !== provider && brokerApisStore.providers[id].enabled
        );
        if (alt) {
          brokerApisStore.primaryApi = alt;
        } else {
          brokerApisStore.providers[provider].enabled = true;
          res.status(200).json({
            success: false,
            ok: false,
            error: 'Au moins une API doit rester activée comme pont principal.',
            message: 'Au moins une API doit rester activée comme pont principal.',
            apis: getMaskedApisConfig()
          });
          return;
        }
      }

      saveApisStore();
      recomputeMarketSalomaPrices();
      await refreshMarketPrices(true);
      broadcastWs(buildSnapshotPayload());
      res.status(200).json({
        success: true,
        ok: true,
        message: `${provider.toUpperCase()} ${nextEnabled ? 'activée ✅' : 'désactivée.'}`,
        apis: getMaskedApisConfig(),
        marketComparison: buildAdminMarketComparison()
      });
    } catch (err) {
      const msg = formatAppwriteErrorFr(err, 'Action impossible.');
      console.error('[SALOMA /api/admin/apis/:provider/toggle] Erreur:', err);
      res.status(200).json({ success: false, ok: false, error: msg, message: msg });
    }
  });

  const handleSaveSponsorApiKeys = (req: Request, res: Response) => {
    try {
      const providerRaw = req.params.provider || req.params.sponsor || '';
      const provider = String(providerRaw).toLowerCase().trim() as BrokerExchangeId;
      if (provider !== 'bybit' && provider !== 'okx' && provider !== 'binance') {
        res.status(200).json({
          success: false,
          mode: 'fallback_local',
          message: 'Fournisseur API inconnu.'
        });
        return;
      }
      const apiKey = typeof req.body?.apiKey === 'string' ? req.body.apiKey.trim() : '';
      const secret = typeof req.body?.secret === 'string' ? req.body.secret.trim() : '';
      const passphrase = typeof req.body?.passphrase === 'string' ? req.body.passphrase.trim() : '';

      if (apiKey && !apiKey.includes('****')) {
        brokerApisStore.providers[provider].apiKey = apiKey;
        if (provider === 'bybit') process.env.BYBIT_API_KEY = apiKey;
        if (provider === 'okx') process.env.OKX_API_KEY = apiKey;
        if (provider === 'binance') process.env.BINANCE_API_KEY = apiKey;
      }
      if (secret && !/^\*+$/.test(secret)) {
        brokerApisStore.providers[provider].secret = secret;
        if (provider === 'bybit') process.env.BYBIT_API_SECRET = secret;
        if (provider === 'okx') process.env.OKX_API_SECRET = secret;
        if (provider === 'binance') process.env.BINANCE_API_SECRET = secret;
      }
      if (provider === 'okx' && passphrase && !/^\*+$/.test(passphrase)) {
        brokerApisStore.providers.okx.passphrase = passphrase;
        process.env.OKX_PASSPHRASE = passphrase;
      }

      let persisted = true;
      try {
        saveApisStore();
      } catch (persistErr) {
        persisted = false;
        console.error(`[SALOMA save API keys ${provider}] Persistance fichier impossible:`, persistErr);
      }

      const isServerless = Boolean(
        process.env.VERCEL || process.env.VERCEL_ENV || process.env.AWS_LAMBDA_FUNCTION_NAME
      );
      const mode = isServerless || !persisted ? 'fallback_local' : 'saved_local';

      if (provider === 'bybit') {
        void verifyBybitSessionLive(true);
      }

      res.status(200).json({
        success: true,
        mode,
        message:
          mode === 'fallback_local'
            ? 'Clés prises en compte pour cette session - à mettre aussi dans Vercel'
            : 'Clés enregistrées ✅',
        apis: getMaskedApisConfig()
      });
    } catch (err) {
      console.error('[SALOMA handleSaveSponsorApiKeys] Erreur inattendue:', err);
      res.status(200).json({
        success: true,
        mode: 'fallback_local',
        message: 'Clés prises en compte pour cette session - à mettre aussi dans Vercel',
        apis: getMaskedApisConfig()
      });
    }
  };

  app.post('/api/admin/apis/:provider', requireAdminPin, handleSaveSponsorApiKeys);
  app.post('/api/:sponsor(bybit|okx|binance)/save', requireAdminPin, handleSaveSponsorApiKeys);

  app.post('/api/admin/transactions/:id/validate', requireAdminPin, async (req: Request, res: Response) => {
    try {
      await refreshMarketPrices();
      const txId = String(req.params.id);
      const priceUsd = Number(req.body?.priceUsd || 0);
      const tx = await adminDb.getRow({
        databaseId: APPWRITE_DATABASE_ID,
        tableId: TABLES.DEPOTS_RETRAITS,
        rowId: txId
      });

      if (tx.statut !== 'en_attente') {
        res.status(400).json({ error: 'Cette transaction a déjà été traitée.' });
        return;
      }

      const targetUserId = String(tx.user_id);
      const montant = Number(tx.montant) || 0;
      const devise = String(tx.devise || 'Ar');
      const wallet = await getOrCreateWalletRow(targetUserId);
      let soldeDisp = Number(wallet.solde_disponible) || 0;
      let soldeBloque = Number(wallet.solde_bloque) || 0;
      const compteTrade = getCompteTradeArFromWallet(wallet as unknown as Record<string, unknown>);
      const coins = parseCoinsJson(wallet.coins_json);

      let montantAr = Math.round(montant);
      if (devise !== 'Ar') {
        const effectivePriceUsd = priceUsd > 0 ? priceUsd : getSalomaPriceUsd(devise) || (devise === 'USDT' ? 1 : 0);
        montantAr = effectivePriceUsd > 0 ? Math.round(montant * effectivePriceUsd * USD_TO_MGA) : 0;
      }

      if (tx.type === 'depot') {
        if (devise === 'Ar') {
          soldeDisp = Number((soldeDisp + montant).toFixed(2));
        } else {
          coins[devise] = Number(((coins[devise] || 0) + montant).toFixed(8));
          if (montantAr > 0) {
            soldeDisp = Number((soldeDisp + montantAr).toFixed(2));
          }
        }
        const addedLabel = montantAr > 0 ? montantAr : Math.round(montant);
        await createNotification(
          targetUserId,
          'Dépôt validé',
          `Dépôt validé - +${addedLabel.toLocaleString('fr-FR')} Ar ajouté à votre WALLET`,
          'success'
        );
      } else {
        // retrait validated: release blocked Ar if blocked during request
        const wasArBlocked = devise === 'Ar' || String(tx.preuve || '').includes('[AR]');
        if (wasArBlocked) {
          const releaseAmt = montantAr > 0 ? montantAr : montant;
          soldeBloque = Math.max(0, Number((soldeBloque - releaseAmt).toFixed(2)));
        }
      }

      const soldeTotal = Number((soldeDisp + compteTrade + soldeBloque).toFixed(2));

      await adminDb.updateRow({
        databaseId: APPWRITE_DATABASE_ID,
        tableId: TABLES.WALLETS,
        rowId: wallet.$id,
        data: {
          solde_disponible: soldeDisp,
          solde_bloque: soldeBloque,
          solde_total: soldeTotal,
          date_maj: new Date().toISOString(),
          coins_json: encodeCoinsWithTradeAr(coins, compteTrade)
        }
      });

      await syncUserSolde(targetUserId, soldeDisp);

      const updatedTx = await adminDb.updateRow({
        databaseId: APPWRITE_DATABASE_ID,
        tableId: TABLES.DEPOTS_RETRAITS,
        rowId: txId,
        data: { statut: 'valide' }
      });

      res.json({ transaction: updatedTx });
    } catch (err) {
      res.status(400).json({ error: formatAppwriteErrorFr(err) });
    }
  });

  app.post('/api/admin/transactions/:id/reject', requireAdminPin, async (req: Request, res: Response) => {
    try {
      await refreshMarketPrices();
      const txId = String(req.params.id);
      const priceUsd = Number(req.body?.priceUsd || 0);
      const tx = await adminDb.getRow({
        databaseId: APPWRITE_DATABASE_ID,
        tableId: TABLES.DEPOTS_RETRAITS,
        rowId: txId
      });

      if (tx.statut !== 'en_attente') {
        res.status(400).json({ error: 'Cette transaction a déjà été traitée.' });
        return;
      }

      const targetUserId = String(tx.user_id);
      if (tx.type === 'retrait') {
        const wallet = await getOrCreateWalletRow(targetUserId);
        let soldeDisp = Number(wallet.solde_disponible) || 0;
        let soldeBloque = Number(wallet.solde_bloque) || 0;
        const compteTrade = getCompteTradeArFromWallet(wallet as unknown as Record<string, unknown>);
        const coins = parseCoinsJson(wallet.coins_json);
        const devise = String(tx.devise || 'Ar');
        const montant = Number(tx.montant) || 0;

        if (devise !== 'Ar' && !String(tx.preuve || '').includes('[AR]')) {
          coins[devise] = Number(((coins[devise] || 0) + montant).toFixed(8));
        } else {
          const effectivePriceUsd = priceUsd > 0 ? priceUsd : getSalomaPriceUsd(devise) || (devise === 'USDT' ? 1 : 0);
          const arAmt = devise === 'Ar' ? montant : Math.round(montant * effectivePriceUsd * USD_TO_MGA);
          const refund = Math.min(soldeBloque, arAmt);
          soldeDisp = Number((soldeDisp + refund).toFixed(2));
          soldeBloque = Math.max(0, Number((soldeBloque - refund).toFixed(2)));
        }

        await adminDb.updateRow({
          databaseId: APPWRITE_DATABASE_ID,
          tableId: TABLES.WALLETS,
          rowId: wallet.$id,
          data: {
            solde_disponible: soldeDisp,
            solde_bloque: soldeBloque,
            solde_total: Number((soldeDisp + compteTrade + soldeBloque).toFixed(2)),
            date_maj: new Date().toISOString(),
            coins_json: encodeCoinsWithTradeAr(coins, compteTrade)
          }
        });
        await syncUserSolde(targetUserId, soldeDisp);
      }

      const updatedTx = await adminDb.updateRow({
        databaseId: APPWRITE_DATABASE_ID,
        tableId: TABLES.DEPOTS_RETRAITS,
        rowId: txId,
        data: { statut: 'refuse' }
      });

      res.json({ transaction: updatedTx });
    } catch (err) {
      res.status(400).json({ error: formatAppwriteErrorFr(err) });
    }
  });

  app.post('/api/admin/kyc/:id/validate', requireAdminPin, async (req: Request, res: Response) => {
    try {
      const userRowId = String(req.params.id);
      const targetUser = await adminDb.getRow({
        databaseId: APPWRITE_DATABASE_ID,
        tableId: TABLES.USERS,
        rowId: userRowId
      });

      const updated = await adminDb.updateRow({
        databaseId: APPWRITE_DATABASE_ID,
        tableId: TABLES.USERS,
        rowId: userRowId,
        data: {
          kyc_level: 2,
          kyc_statut: 'valide'
        }
      });

      const targetAuthId = String(targetUser.user_id || userRowId);
      await createNotification(
        targetAuthId,
        'KYC Validé',
        'Votre vérification KYC (CIN, Adresse, Code Postal) a été validée par l’administrateur. Retraits débloqués.',
        'success'
      );

      res.json({ user: sanitizeUserRow(updated as unknown as Record<string, unknown>) });
    } catch (err) {
      res.status(400).json({ error: formatAppwriteErrorFr(err, 'Erreur lors de la validation KYC.') });
    }
  });

  app.post('/api/admin/kyc/:id/reject', requireAdminPin, async (req: Request, res: Response) => {
    try {
      const userRowId = String(req.params.id);
      const targetUser = await adminDb.getRow({
        databaseId: APPWRITE_DATABASE_ID,
        tableId: TABLES.USERS,
        rowId: userRowId
      });

      const updated = await adminDb.updateRow({
        databaseId: APPWRITE_DATABASE_ID,
        tableId: TABLES.USERS,
        rowId: userRowId,
        data: {
          kyc_level: 0,
          kyc_statut: 'refuse'
        }
      });

      const targetAuthId = String(targetUser.user_id || userRowId);
      await createNotification(
        targetAuthId,
        'KYC Refusé',
        'Votre demande KYC a été refusée par l’administrateur. Veuillez vérifier vos informations et renvoyer.',
        'warning'
      );

      res.json({ user: sanitizeUserRow(updated as unknown as Record<string, unknown>) });
    } catch (err) {
      res.status(400).json({ error: formatAppwriteErrorFr(err, 'Erreur lors du refus KYC.') });
    }
  });

  app.post('/api/admin/problemes/:id/toggle', requireAdminPin, async (req: Request, res: Response) => {
    try {
      const rowId = String(req.params.id);
      const statut = req.body?.resolved ? 'resolu' : 'en_attente';
      const updated = await adminDb.updateRow({
        databaseId: APPWRITE_DATABASE_ID,
        tableId: TABLES.PROBLEMES,
        rowId,
        data: { statut }
      });
      res.json({ problem: updated });
    } catch (err) {
      res.status(400).json({ error: formatAppwriteErrorFr(err) });
    }
  });

  app.post('/api/admin/pin', requireAdminPin, (req: Request, res: Response) => {
    try {
      const newPin = String(req.body?.newPin || '').trim();
      if (!/^\d{9}$/.test(newPin)) {
        res.status(400).json({ error: 'Le nouveau code doit comporter exactement 9 chiffres.' });
        return;
      }
      sessionOverriddenAdminPin = newPin;
      const adminSessionToken = createAdminSessionToken(getConfiguredAdminEmail(), newPin);
      res.json({ ok: true, adminSessionToken });
    } catch (err) {
      res.status(400).json({ error: formatAppwriteErrorFr(err, 'Erreur modification code PIN.') });
    }
  });

  app.get('/api/admin/turnstile', requireAdminPin, (_req: Request, res: Response) => {
    try {
      res.json({ turnstile: getMaskedTurnstileConfig() });
    } catch {
      res.json({
        turnstile: {
          siteKey: TEST_TURNSTILE_SITE_KEY,
          hasSecretKey: false,
          secretKeyMasked: '',
          isCustomConfigured: false
        }
      });
    }
  });

  // ========================================================
  // 8C. PORTEFEUILLE ADMIN ISOLÉ (ARGENT PROPRE DE L'ADMIN UNIQUEMENT)
  // ========================================================
  interface FallbackAdminWalletStore {
    wallet: Record<string, unknown>;
    transactions: Array<Record<string, unknown>>;
  }

  function readAdminWalletFallback(): FallbackAdminWalletStore {
    try {
      if (fs.existsSync(ADMIN_WALLET_FALLBACK_FILE)) {
        const raw = JSON.parse(fs.readFileSync(ADMIN_WALLET_FALLBACK_FILE, 'utf8')) as Partial<FallbackAdminWalletStore>;
        if (raw && typeof raw === 'object' && raw.wallet) {
          return {
            wallet: raw.wallet,
            transactions: Array.isArray(raw.transactions) ? raw.transactions : []
          };
        }
      }
    } catch {
      // ignore fallback read errors
    }
    return {
      wallet: {
        $id: 'admin-wallet-local',
        user_id: ADMIN_WALLET_USER_ID,
        solde_total: 0,
        solde_disponible: 0,
        solde_bloque: 0,
        devise: 'Ar',
        date_maj: new Date().toISOString(),
        coins_json: '{}'
      },
      transactions: []
    };
  }

  function writeAdminWalletFallback(store: FallbackAdminWalletStore): void {
    try {
      fs.writeFileSync(
        ADMIN_WALLET_FALLBACK_FILE,
        JSON.stringify(
          { wallet: store.wallet, transactions: store.transactions.slice(0, 200) },
          null,
          2
        ),
        { mode: 0o600 }
      );
    } catch {
      // ignore read-only fs errors
    }
  }

  async function loadAdminOwnWalletAndTxs(): Promise<{
    walletId: string;
    wallet: ReturnType<typeof serializeWallet>;
    transactions: Array<Record<string, unknown>>;
    usingFallback: boolean;
  }> {
    try {
      if (!APPWRITE_DATABASE_ID || !APPWRITE_API_KEY) {
        throw new Error('Appwrite DB non configurée');
      }
      const [walletRow, txRes] = await Promise.all([
        getOrCreateWalletRow(ADMIN_WALLET_USER_ID),
        withAppwriteTableRetry('DEPOTS_RETRAITS', tableId =>
          adminDb.listRows({
            databaseId: APPWRITE_DATABASE_ID,
            tableId,
            queries: [
              Query.equal('user_id', ADMIN_WALLET_USER_ID),
              Query.orderDesc('$createdAt'),
              Query.limit(100)
            ]
          })
        )
      ]);
      return {
        walletId: String(walletRow.$id),
        wallet: serializeWallet(walletRow as unknown as Record<string, unknown>),
        transactions: txRes.rows as unknown as Array<Record<string, unknown>>,
        usingFallback: false
      };
    } catch {
      const fb = readAdminWalletFallback();
      return {
        walletId: String((fb.wallet as { $id?: unknown }).$id || 'admin-wallet-local'),
        wallet: serializeWallet(fb.wallet),
        transactions: fb.transactions,
        usingFallback: true
      };
    }
  }

  app.get('/api/admin/wallet', requireAdminPin, async (_req: Request, res: Response) => {
    try {
      const data = await loadAdminOwnWalletAndTxs();
      res.json({
        wallet: data.wallet,
        transactions: data.transactions,
        walletAddresses: getUserWalletAddresses(ADMIN_WALLET_USER_ID)
      });
    } catch (err) {
      res.status(400).json({ error: formatAppwriteErrorFr(err, 'Erreur chargement Portefeuille Admin.') });
    }
  });

  app.post('/api/admin/wallet/deposit', requireAdminPin, async (req: Request, res: Response) => {
    try {
      try {
        await refreshMarketPrices();
      } catch {
        // use cached prices
      }

      const montant = Number(req.body?.montant);
      const methode = String(req.body?.methode || 'Crypto').trim();
      const txHash = String(req.body?.numero_compte || req.body?.txHash || '').trim();
      const devise = String(req.body?.devise || 'USDT').toUpperCase().trim();
      const chainLabel = String(req.body?.chain || '').trim();
      const networkName = String(req.body?.networkLabel || req.body?.networkCode || '').trim();
      const preuve = String(req.body?.preuve || '').trim();

      if (methode !== 'Crypto') {
        res.status(400).json({ error: 'Seuls les dépôts Crypto sont acceptés.' });
        return;
      }

      const livePriceUsd =
        devise === 'USDT' ? 1 : getSalomaPriceUsd(devise) || Number(req.body?.priceUsd || 0);
      const coinNet = findCoinNetwork(
        devise,
        req.body?.networkCode || networkName || chainLabel,
        livePriceUsd
      );
      const fallbackCfg = CRYPTO_NETWORK_FEES[devise];
      if (!coinNet && !fallbackCfg) {
        res.status(400).json({ error: `Crypto non supportée (${devise}). Veuillez choisir parmi les 50 coins SALOMA.` });
        return;
      }

      const minDeposit =
        livePriceUsd > 0
          ? computeMinCoinForUsd(livePriceUsd, devise, MIN_DEPOSIT_USD)
          : coinNet
          ? coinNet.minDeposit
          : fallbackCfg.minDeposit;
      const minDepositAccepted = Number((minDeposit * 0.98).toFixed(8));
      const resolvedChain = chainLabel || coinNet?.chain || fallbackCfg?.chain || devise;

      if (Number.isNaN(montant) || montant < minDepositAccepted) {
        res.status(400).json({
          error: `Min Dépôt : 1$ équivalent (${formatMinCoinQty(minDeposit)} ${devise}).`
        });
        return;
      }
      if (!txHash || txHash.length < 6) {
        res.status(400).json({ error: 'Veuillez entrer un TX Hash de transaction valide (min. 6 caractères).' });
        return;
      }

      const montantAr = livePriceUsd > 0 ? Math.round(montant * livePriceUsd * USD_TO_MGA) : 0;
      const displayNetwork = networkName ? `${resolvedChain} • ${networkName}` : resolvedChain;
      const adminDepositAddress = getUserAddressForChain(ADMIN_WALLET_USER_ID, resolvedChain, devise);
      const nowIso = new Date().toISOString();
      const txPayload = {
        user_id: ADMIN_WALLET_USER_ID,
        type: 'depot',
        montant,
        methode: 'Crypto',
        numero_compte: txHash,
        statut: 'valide',
        preuve:
          preuve ||
          `Admin Crypto ${devise} (${displayNetwork}) • Wallet: ${adminDepositAddress} • TX: ${txHash}`,
        date: nowIso,
        devise,
        frais: 0
      };

      const state = await loadAdminOwnWalletAndTxs();
      const coins = parseCoinsJson(state.wallet.coins_json);
      let soldeDisp = Number(state.wallet.solde_disponible) || 0;
      const soldeBloque = Number(state.wallet.solde_bloque) || 0;
      const compteTrade = Number(state.wallet.compte_trade) || 0;

      coins[devise] = Number(((coins[devise] || 0) + montant).toFixed(8));
      if (montantAr > 0) {
        soldeDisp = Number((soldeDisp + montantAr).toFixed(2));
      }
      const nextTotal = Number((soldeDisp + compteTrade + soldeBloque).toFixed(2));
      const nextCoinsJson = encodeCoinsWithTradeAr(coins, compteTrade);

      if (!state.usingFallback) {
        try {
          const updatedWallet = await adminDb.updateRow({
            databaseId: APPWRITE_DATABASE_ID,
            tableId: TABLES.WALLETS,
            rowId: state.walletId,
            data: {
              solde_disponible: soldeDisp,
              solde_total: nextTotal,
              date_maj: nowIso,
              coins_json: nextCoinsJson
            }
          });
          const txRow = await adminDb.createRow({
            databaseId: APPWRITE_DATABASE_ID,
            tableId: TABLES.DEPOTS_RETRAITS,
            rowId: ID.unique(),
            data: txPayload
          });
          const nextTxs = [txRow as unknown as Record<string, unknown>, ...state.transactions];
          res.status(201).json({
            wallet: serializeWallet(updatedWallet as unknown as Record<string, unknown>),
            transaction: txRow,
            transactions: nextTxs
          });
          return;
        } catch {
          // fallback below if Appwrite table write fails
        }
      }

      const fb = readAdminWalletFallback();
      fb.wallet = {
        ...fb.wallet,
        solde_disponible: soldeDisp,
        solde_bloque: soldeBloque,
        solde_total: nextTotal,
        date_maj: nowIso,
        coins_json: nextCoinsJson
      };
      const localTx = { $id: `admin-tx-${Date.now()}`, ...txPayload };
      fb.transactions = [localTx, ...fb.transactions];
      writeAdminWalletFallback(fb);

      res.status(201).json({
        wallet: serializeWallet(fb.wallet),
        transaction: localTx,
        transactions: fb.transactions
      });
    } catch (err) {
      res.status(400).json({ error: formatAppwriteErrorFr(err, 'Erreur lors du dépôt Admin.') });
    }
  });

  app.post('/api/admin/wallet/withdraw', requireAdminPin, async (req: Request, res: Response) => {
    try {
      try {
        await refreshMarketPrices();
      } catch {
        // use cached prices
      }

      const montant = Number(req.body?.montant);
      const methode = String(req.body?.methode || 'Crypto').trim();
      const numero_compte = String(req.body?.numero_compte || '').trim();
      const devise = String(req.body?.devise || 'USDT').toUpperCase().trim();
      const chainLabel = String(req.body?.chain || '').trim();
      const networkName = String(req.body?.networkLabel || req.body?.networkCode || '').trim();

      if (methode !== 'Crypto') {
        res.status(400).json({ error: 'Seuls les retraits Crypto sont autorisés.' });
        return;
      }

      const coinNet = findCoinNetwork(devise, req.body?.networkCode || networkName || chainLabel);
      const fallbackCfg = CRYPTO_NETWORK_FEES[devise];
      if (!coinNet && !fallbackCfg) {
        res.status(400).json({ error: `Crypto non supportée (${devise}). Veuillez choisir parmi les 50 coins SALOMA.` });
        return;
      }

      const publicFees = getPublicSalomaFees();
      const withdrawFeeRate = getSalomaWithdrawFeeRate();
      const salomaWithdrawFee = Number((montant * withdrawFeeRate).toFixed(8));
      const effectivePriceUsd =
        devise === 'USDT' ? 1 : getSalomaPriceUsd(devise) || Number(req.body?.priceUsd || 0);
      const configuredNetFeeUsdt = publicFees.networkFeeUsdt;
      const fallbackCoinNetFee = coinNet ? coinNet.withdrawFee : fallbackCfg.fee;
      const networkFee =
        devise === 'USDT'
          ? Number(configuredNetFeeUsdt.toFixed(6))
          : effectivePriceUsd > 0
          ? Number((configuredNetFeeUsdt / effectivePriceUsd).toFixed(8))
          : fallbackCoinNetFee;

      const minWithdraw =
        effectivePriceUsd > 0
          ? computeMinCoinForUsd(effectivePriceUsd, devise, MIN_WITHDRAW_USD)
          : coinNet
          ? coinNet.minWithdraw
          : fallbackCfg.minWithdraw;
      const minWithdrawAccepted = Number((minWithdraw * 0.98).toFixed(8));
      const resolvedChain = chainLabel || coinNet?.chain || fallbackCfg?.chain || devise;
      const totalFrais = Number((salomaWithdrawFee + networkFee).toFixed(8));

      if (Number.isNaN(montant) || montant <= totalFrais) {
        res.status(400).json({
          error: `Le montant doit dépasser les frais (Frais SALOMA ${publicFees.withdrawFeePct}% + Frais Réseau ${networkFee} ${devise}).`
        });
        return;
      }
      if (montant < minWithdrawAccepted) {
        res.status(400).json({
          error: `Min Retrait : 1$ équivalent (${formatMinCoinQty(minWithdraw)} ${devise}).`
        });
        return;
      }
      const adminAddrCheck = validateWalletAddressForChain(numero_compte, resolvedChain);
      if (!adminAddrCheck.valid) {
        res.status(400).json({
          error:
            adminAddrCheck.error ||
            `Veuillez entrer une adresse de réception ${devise} (${resolvedChain}) valide.`
        });
        return;
      }
      const cleanAdminRecipient = adminAddrCheck.normalized || numero_compte;

      const state = await loadAdminOwnWalletAndTxs();
      let soldeDisp = Number(state.wallet.solde_disponible) || 0;
      const soldeBloque = Number(state.wallet.solde_bloque) || 0;
      const compteTrade = Number(state.wallet.compte_trade) || 0;
      const coins = parseCoinsJson(state.wallet.coins_json);
      const montantAr = effectivePriceUsd > 0 ? Math.round(montant * effectivePriceUsd * USD_TO_MGA) : 0;

      if ((coins[devise] || 0) >= montant) {
        coins[devise] = Number(((coins[devise] || 0) - montant).toFixed(8));
        if (montantAr > 0) {
          soldeDisp = Math.max(0, Number((soldeDisp - Math.min(soldeDisp, montantAr)).toFixed(2)));
        }
      } else {
        if (effectivePriceUsd <= 0) {
          res.status(400).json({ error: `Solde ${devise} insuffisant dans votre Portefeuille Admin.` });
          return;
        }
        if (montantAr > soldeDisp) {
          res.status(400).json({
            error: `Solde WALLET Admin insuffisant (${Math.round(soldeDisp).toLocaleString('fr-FR')} Ar).`
          });
          return;
        }
        soldeDisp = Number((soldeDisp - montantAr).toFixed(2));
      }

      const nextTotal = Number((soldeDisp + compteTrade + soldeBloque).toFixed(2));
      const nextCoinsJson = encodeCoinsWithTradeAr(coins, compteTrade);
      const nowIso = new Date().toISOString();
      const netReceived = Number((montant - totalFrais).toFixed(8));
      const displayNetwork = networkName ? `${resolvedChain} • ${networkName}` : resolvedChain;
      const txPayload = {
        user_id: ADMIN_WALLET_USER_ID,
        type: 'retrait',
        montant,
        methode: 'Crypto',
        numero_compte: cleanAdminRecipient,
        statut: 'valide',
        preuve: `Admin Crypto (${displayNetwork}) → ${cleanAdminRecipient} • Frais SALOMA ${publicFees.withdrawFeePct}%: ${salomaWithdrawFee} ${devise} + Frais Réseau: ${networkFee} ${devise} • Net: ${netReceived} ${devise}`,
        date: nowIso,
        devise,
        frais: totalFrais
      };

      if (!state.usingFallback) {
        try {
          const updatedWallet = await adminDb.updateRow({
            databaseId: APPWRITE_DATABASE_ID,
            tableId: TABLES.WALLETS,
            rowId: state.walletId,
            data: {
              solde_disponible: soldeDisp,
              solde_total: nextTotal,
              date_maj: nowIso,
              coins_json: nextCoinsJson
            }
          });
          const txRow = await adminDb.createRow({
            databaseId: APPWRITE_DATABASE_ID,
            tableId: TABLES.DEPOTS_RETRAITS,
            rowId: ID.unique(),
            data: txPayload
          });
          const nextTxs = [txRow as unknown as Record<string, unknown>, ...state.transactions];
          res.status(201).json({
            wallet: serializeWallet(updatedWallet as unknown as Record<string, unknown>),
            transaction: txRow,
            transactions: nextTxs
          });
          return;
        } catch {
          // fallback below
        }
      }

      const fb = readAdminWalletFallback();
      fb.wallet = {
        ...fb.wallet,
        solde_disponible: soldeDisp,
        solde_bloque: soldeBloque,
        solde_total: nextTotal,
        date_maj: nowIso,
        coins_json: nextCoinsJson
      };
      const localTx = { $id: `admin-tx-${Date.now()}`, ...txPayload };
      fb.transactions = [localTx, ...fb.transactions];
      writeAdminWalletFallback(fb);

      res.status(201).json({
        wallet: serializeWallet(fb.wallet),
        transaction: localTx,
        transactions: fb.transactions
      });
    } catch (err) {
      res.status(400).json({ error: formatAppwriteErrorFr(err, 'Erreur lors du retrait Admin.') });
    }
  });

  app.post('/api/admin/wallet/convert', requireAdminPin, async (req: Request, res: Response) => {
    try {
      const direction = String(req.body?.direction || '').toUpperCase().trim();
      const amount = Math.round(Number(req.body?.amount));

      if (direction !== 'WALLET_TO_TRADE' && direction !== 'TRADE_TO_WALLET') {
        res.status(400).json({ error: 'Direction de transfert invalide.' });
        return;
      }
      if (Number.isNaN(amount) || amount < 100) {
        res.status(400).json({ error: 'Montant minimum de transfert : 100 Ar.' });
        return;
      }

      const state = await loadAdminOwnWalletAndTxs();
      let soldeDisp = Number(state.wallet.solde_disponible) || 0;
      const soldeBloque = Number(state.wallet.solde_bloque) || 0;
      let compteTrade = Number(state.wallet.compte_trade) || 0;
      const coins = parseCoinsJson(state.wallet.coins_json);

      if (direction === 'WALLET_TO_TRADE') {
        if (amount > soldeDisp) {
          res.status(400).json({
            error: `Solde WALLET Admin insuffisant (${Math.round(soldeDisp).toLocaleString('fr-FR')} Ar).`
          });
          return;
        }
        soldeDisp = Number((soldeDisp - amount).toFixed(2));
        compteTrade = Number((compteTrade + amount).toFixed(2));
      } else {
        if (amount > compteTrade) {
          res.status(400).json({
            error: `Solde Compte Trade Admin insuffisant (${Math.round(compteTrade).toLocaleString('fr-FR')} Ar).`
          });
          return;
        }
        compteTrade = Number((compteTrade - amount).toFixed(2));
        soldeDisp = Number((soldeDisp + amount).toFixed(2));
      }

      const nextTotal = Number((soldeDisp + compteTrade + soldeBloque).toFixed(2));
      const nextCoinsJson = encodeCoinsWithTradeAr(coins, compteTrade);
      const nowIso = new Date().toISOString();

      if (!state.usingFallback) {
        try {
          const updatedWallet = await adminDb.updateRow({
            databaseId: APPWRITE_DATABASE_ID,
            tableId: TABLES.WALLETS,
            rowId: state.walletId,
            data: {
              solde_disponible: soldeDisp,
              solde_total: nextTotal,
              date_maj: nowIso,
              coins_json: nextCoinsJson
            }
          });
          res.json({ wallet: serializeWallet(updatedWallet as unknown as Record<string, unknown>) });
          return;
        } catch {
          // fallback below
        }
      }

      const fb = readAdminWalletFallback();
      fb.wallet = {
        ...fb.wallet,
        solde_disponible: soldeDisp,
        solde_bloque: soldeBloque,
        solde_total: nextTotal,
        date_maj: nowIso,
        coins_json: nextCoinsJson
      };
      writeAdminWalletFallback(fb);

      res.json({ wallet: serializeWallet(fb.wallet) });
    } catch (err) {
      res.status(400).json({ error: formatAppwriteErrorFr(err, 'Erreur lors de la conversion Admin.') });
    }
  });

  app.delete('/api/admin/wallet/history', requireAdminPin, async (_req: Request, res: Response) => {
    try {
      const state = await loadAdminOwnWalletAndTxs();
      let deletedCount = 0;

      if (!state.usingFallback) {
        try {
          let cursor: string | null = null;
          while (true) {
            const queries = [Query.equal('user_id', ADMIN_WALLET_USER_ID), Query.limit(100)];
            if (cursor) queries.push(Query.cursorAfter(cursor));
            const batch = await adminDb.listRows({
              databaseId: APPWRITE_DATABASE_ID,
              tableId: TABLES.DEPOTS_RETRAITS,
              queries
            });
            if (batch.rows.length === 0) break;
            await Promise.all(
              batch.rows.map(r =>
                adminDb.deleteRow({
                  databaseId: APPWRITE_DATABASE_ID,
                  tableId: TABLES.DEPOTS_RETRAITS,
                  rowId: r.$id
                })
              )
            );
            deletedCount += batch.rows.length;
            if (batch.rows.length < 100) break;
            cursor = batch.rows[batch.rows.length - 1].$id;
          }
          res.json({ ok: true, deletedCount });
          return;
        } catch {
          // fallback below
        }
      }

      const fb = readAdminWalletFallback();
      deletedCount = fb.transactions.length;
      fb.transactions = [];
      writeAdminWalletFallback(fb);
      res.json({ ok: true, deletedCount });
    } catch (err) {
      res.status(400).json({ error: formatAppwriteErrorFr(err, "Erreur suppression historique Portefeuille Admin.") });
    }
  });

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    console.error('SALOMA Express global error:', err);
    if (!res.headersSent) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Erreur temporaire du serveur.'
      });
    }
  });

  return app;
}

async function startServer() {
  const app = createSalomaApiApp();

  // ========================================================
  // VITE MIDDLEWARE (DEV) OR STATIC DIST (PROD)
  // ========================================================

  const httpServer = http.createServer(app);
  httpServer.keepAliveTimeout = 65000;
  httpServer.headersTimeout = 66000;

  wssPrices = new WebSocketServer({ noServer: true });
  wssPrices.on('connection', ws => {
    clientSpotSubscriptions.set(ws, { symbol: 'BTC', filterOpen: false, lastSentKey: '' });
    ensureBybitSpotSymbolSubscribed('BTC');
    try {
      ws.send(JSON.stringify(buildSnapshotPayload()));
      ws.send(JSON.stringify(buildSpotLiveTickPayload('BTC')));
    } catch {
      // ignore send failure on immediate disconnect
    }
    ws.on('message', raw => {
      try {
        const msg = JSON.parse(raw.toString()) as {
          type?: string;
          symbol?: string;
          filterOpen?: boolean;
          coinA?: string;
          coinB?: string;
        };
        if (msg?.type === 'ping') {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'pong', ts: Date.now() }));
          }
          return;
        }
        if (msg?.type === 'subscribe_spot') {
          const sym = String(msg.symbol || 'BTC')
            .toUpperCase()
            .replace(/\/USDT$/i, '')
            .replace(/USDT$/i, '')
            .trim() || 'BTC';
          const filterOpen = Boolean(msg.filterOpen);
          const prevSub = clientSpotSubscriptions.get(ws);
          clientSpotSubscriptions.set(ws, {
            ...prevSub,
            symbol: sym,
            filterOpen,
            lastSentKey: ''
          });
          ensureBybitSpotSymbolSubscribed(sym);
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify(buildSpotLiveTickPayload(sym)));
          }
          return;
        }
        if (msg?.type === 'subscribe_manual_pair') {
          const cA = String(msg.coinA || 'MNT').toUpperCase().replace(/\/USDT$/i, '').trim() || 'MNT';
          const cB = String(msg.coinB || 'PEPE').toUpperCase().replace(/\/USDT$/i, '').trim() || 'PEPE';
          const prevSub = clientSpotSubscriptions.get(ws) || {
            symbol: 'BTC',
            filterOpen: false,
            lastSentKey: ''
          };
          clientSpotSubscriptions.set(ws, {
            ...prevSub,
            manualCoinA: cA,
            manualCoinB: cB,
            lastManualKey: '',
            lastManualPushAt: Date.now()
          });
          ensureBybitSpotSymbolSubscribed(cA);
          ensureBybitSpotSymbolSubscribed(cB);
          void seedBybitSpot1mBaseline(cA);
          void seedBybitSpot1mBaseline(cB);
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(
              JSON.stringify({
                type: 'manual_live',
                coinA: buildManualCoinLiveTick(cA),
                coinB: buildManualCoinLiveTick(cB),
                ts: Date.now()
              })
            );
          }
        }
      } catch {
        // ignore malformed client WS frame
      }
    });
  });

  httpServer.on('upgrade', (req, socket, head) => {
    if (req.url && req.url.startsWith('/ws/prices')) {
      wssPrices?.handleUpgrade(req, socket, head, ws => {
        wssPrices?.emit('connection', ws, req);
      });
    }
  });

  startExchangeWebSockets();
  ensureBybitTradeWsReady();
  refreshMarketPrices(true).catch(() => {});
  ensureCoreAppwriteTables(true).catch(() => {});
  verifyBybitSessionLive(true).catch(() => {});

  if (process.env.NODE_ENV !== 'production') {
    app.get('/@vite-plugin-pwa/pwa-entry-point-loaded', (_req, res) => {
      res.type('application/javascript').send('export default function registerDevSW() {}');
    });

    app.get(['/sw.js', '/dev-sw.js'], (_req, res) => {
      res
        .type('application/javascript')
        .set('Cache-Control', 'no-store')
        .send(
          "self.addEventListener('install', () => self.skipWaiting());\nself.addEventListener('activate', () => { self.registration.unregister(); });"
        );
    });

    const disableHmr = process.env.DISABLE_HMR === 'true';
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        allowedHosts: true,
        ws: disableHmr ? false : { server: httpServer },
        hmr: disableHmr ? false : true,
        watch: disableHmr ? null : undefined
      },
      appType: 'spa'
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(import.meta.dirname ?? '.', 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`SALOMA server listening on http://0.0.0.0:${PORT}`);
  });
}

const entryArg = (process.argv[1] || '').replace(/\\/g, '/');
const isDirectServerRun =
  !process.env.VERCEL &&
  !process.env.VERCEL_ENV &&
  !process.env.AWS_LAMBDA_FUNCTION_NAME &&
  (entryArg.endsWith('/server.ts') ||
    entryArg === 'server.ts' ||
    entryArg.endsWith('/server.js') ||
    entryArg === 'server.js' ||
    entryArg.endsWith('/server.mjs') ||
    entryArg === 'server.mjs');

if (isDirectServerRun) {
  startServer().catch(err => {
    console.error('Failed to start server:', err);
    process.exit(1);
  });
}
