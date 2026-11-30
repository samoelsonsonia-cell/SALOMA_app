import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { apiRequest } from '../lib/appwrite.ts';
import type { BotExchangeCandleItem, BotExchangePairItem, BotExchangeSignalStrength } from './useBotExchangeEngine.ts';

const USD_TO_MGA = 4750;
const MIN_SPOT_USDT = 1.0;
const STOP_LOSS_PCT = -2.0;

export interface ManualExchangeOrderbookLevel {
  price: number;
  qty: number;
  totalUsdt: number;
  depthPct: number;
}

export interface ManualExchangeOrderbook {
  bids: ManualExchangeOrderbookLevel[];
  asks: ManualExchangeOrderbookLevel[];
  bestBid: number;
  bestAsk: number;
  midPrice: number;
  spreadPct: number;
  bidDepthUsdt: number;
  askDepthUsdt: number;
  isRealLiquid: boolean;
}

export interface ManualExchangeCoinSnapshot {
  symbol: string;
  pair: string;
  price: number;
  change24hPct: number;
  high24h: number;
  low24h: number;
  turnover24h: number;
  minOrderAmt: number;
  baseDecimals: number;
  quoteDecimals: number;
  eligibleMin1: boolean;
  priceConfirmed: boolean;
  volumeOk: boolean;
  orderbook: ManualExchangeOrderbook | null;
  candles: BotExchangeCandleItem[];
  signalStrength: BotExchangeSignalStrength;
  signalScore: number;
  signalReason: string;
}

export interface ManualLiveCoinTick {
  symbol: string;
  price: number;
  change24hPct: number;
  bestBid: number;
  bestAsk: number;
  spreadPct: number;
  bidDepthUsdt: number;
  askDepthUsdt: number;
  buyPressurePct: number;
  sellPressurePct: number;
  pctAnkehitriny10s: number;
}

export type ManualExchangeCyclePhase = 'USDT' | 'HOLDING_A' | 'HOLDING_B';

export interface ManualExchangeHolding {
  symbol: string;
  coinA: string;
  coinB: string;
  entryPriceA: number;
  entryPriceB: number | null;
  qty: number;
  initialAmountUsdt: number;
  currentAmountUsdt: number;
  openedAt: number;
}

export interface ManualExchangeHistoryEntry {
  id: string;
  timestamp: number;
  dateStr: string;
  timeStr: string;
  step: 'ALLER_BUY_A' | 'ALLER_A_TO_B' | 'RETOUR_USDT' | 'STOP_LOSS';
  coinA: string;
  coinB: string;
  priceA: number;
  priceB: number;
  qty: number;
  amountUsdt: number;
  usdtSpent?: number;
  usdtReceived?: number;
  resultLabel?: 'Nahazo USDT Nitombo' | 'Nahazo USDT Nihena' | 'Nahazo USDT Mitovy';
  pnlUsd: number;
  pnlAr: number;
  pnlPct: number;
  note: string;
}

interface PersistedManualExchangeState {
  coinA: string;
  coinB: string;
  investPct: number;
  exactOneDollarMode: boolean;
  cyclePhase: ManualExchangeCyclePhase;
  holding: ManualExchangeHolding | null;
  capitalUsdt: number | null;
  exchangeCount: number;
  totalProfitUsd: number;
  totalProfitAr: number;
  totalLossUsd: number;
  totalLossAr: number;
  stopLossTriggeredAt: number | null;
  history: ManualExchangeHistoryEntry[];
}

function roundPriceSmart(price: number): number {
  if (!Number.isFinite(price) || price <= 0) return 0;
  return price < 0.01 ? Number(price.toFixed(8)) : Number(price.toFixed(6));
}

function formatPriceSmart(price: number): string {
  if (!Number.isFinite(price) || price <= 0) return '0.000000';
  return price < 0.01 ? price.toFixed(8) : price.toFixed(6);
}

function formatDateTimeFr(ts: number): { dateStr: string; timeStr: string } {
  const d = new Date(ts);
  return {
    dateStr: d.toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit', year: 'numeric' }),
    timeStr: d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
  };
}

function loadPersistedManualExchange(storageKey: string): PersistedManualExchangeState {
  const fallback: PersistedManualExchangeState = {
    coinA: 'MNT',
    coinB: 'PEPE',
    investPct: 100,
    exactOneDollarMode: false,
    cyclePhase: 'USDT',
    holding: null,
    capitalUsdt: null,
    exchangeCount: 0,
    totalProfitUsd: 0,
    totalProfitAr: 0,
    totalLossUsd: 0,
    totalLossAr: 0,
    stopLossTriggeredAt: null,
    history: []
  };
  if (typeof window === 'undefined') return fallback;
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw) return fallback;
    const p = JSON.parse(raw) as Partial<PersistedManualExchangeState>;
    return {
      coinA: typeof p.coinA === 'string' && p.coinA ? p.coinA.toUpperCase() : 'MNT',
      coinB: typeof p.coinB === 'string' && p.coinB ? p.coinB.toUpperCase() : 'PEPE',
      investPct: Math.min(100, Math.max(10, Number(p.investPct) || 100)),
      exactOneDollarMode: Boolean(p.exactOneDollarMode),
      cyclePhase: p.cyclePhase === 'HOLDING_A' || p.cyclePhase === 'HOLDING_B' ? p.cyclePhase : 'USDT',
      holding: p.holding && p.holding.symbol ? p.holding : null,
      capitalUsdt: typeof p.capitalUsdt === 'number' && Number.isFinite(p.capitalUsdt) ? p.capitalUsdt : null,
      exchangeCount: Math.max(0, Number(p.exchangeCount) || 0),
      totalProfitUsd: Math.max(0, Number(p.totalProfitUsd) || 0),
      totalProfitAr: Math.max(0, Number(p.totalProfitAr) || 0),
      totalLossUsd: Math.max(0, Number(p.totalLossUsd) || 0),
      totalLossAr: Math.max(0, Number(p.totalLossAr) || 0),
      stopLossTriggeredAt: typeof p.stopLossTriggeredAt === 'number' ? p.stopLossTriggeredAt : null,
      history: Array.isArray(p.history) ? p.history : []
    };
  } catch {
    return fallback;
  }
}

export function useManualTradeExchange(params: {
  sessionToken: string | null;
  userId: string | null;
  active: boolean;
  onNotify?: (msg: string) => void;
}) {
  const { sessionToken, userId, active, onNotify } = params;
  const storageKey = useMemo(
    () => `saloma_manual_trade_exchange_v1_${userId || 'anon'}`,
    [userId]
  );

  const initial = useMemo(() => loadPersistedManualExchange(storageKey), [storageKey]);

  const [pairs, setPairs] = useState<BotExchangePairItem[]>([]);
  const [pairsLoading, setPairsLoading] = useState(false);

  const [coinA, setCoinA] = useState<string>(initial.coinA);
  const [coinB, setCoinB] = useState<string>(initial.coinB);
  const [candleInterval, setCandleInterval] = useState<'1' | '5' | '15'>('5');

  const [investPct, setInvestPct] = useState<number>(initial.investPct);
  const [investPctInput, setInvestPctInput] = useState<string>(String(initial.investPct));
  const [exactOneDollarMode, setExactOneDollarMode] = useState<boolean>(initial.exactOneDollarMode);

  const [bybitConnected, setBybitConnected] = useState(false);
  const [bybitUsdtBalance, setBybitUsdtBalance] = useState(0);
  const [bybitCapitalAr, setBybitCapitalAr] = useState(0);
  const [capitalUsdt, setCapitalUsdt] = useState<number | null>(initial.capitalUsdt);

  const [cyclePhase, setCyclePhase] = useState<ManualExchangeCyclePhase>(initial.cyclePhase);
  const [holding, setHolding] = useState<ManualExchangeHolding | null>(initial.holding);
  const [heldAssetBalance, setHeldAssetBalance] = useState<number | null>(null);
  const [coinABalance, setCoinABalance] = useState<number>(0);
  const [coinBBalance, setCoinBBalance] = useState<number>(0);

  const [exchangeCount, setExchangeCount] = useState<number>(initial.exchangeCount);
  const [totalProfitUsd, setTotalProfitUsd] = useState<number>(initial.totalProfitUsd);
  const [totalProfitAr, setTotalProfitAr] = useState<number>(initial.totalProfitAr);
  const [totalLossUsd, setTotalLossUsd] = useState<number>(initial.totalLossUsd);
  const [totalLossAr, setTotalLossAr] = useState<number>(initial.totalLossAr);
  const [stopLossTriggeredAt, setStopLossTriggeredAt] = useState<number | null>(initial.stopLossTriggeredAt);

  const [history, setHistory] = useState<ManualExchangeHistoryEntry[]>(initial.history);

  const [coinASnapshot, setCoinASnapshot] = useState<ManualExchangeCoinSnapshot | null>(null);
  const [coinBSnapshot, setCoinBSnapshot] = useState<ManualExchangeCoinSnapshot | null>(null);
  const [liveTickA, setLiveTickA] = useState<ManualLiveCoinTick | null>(null);
  const [liveTickB, setLiveTickB] = useState<ManualLiveCoinTick | null>(null);

  const [marketLoading, setMarketLoading] = useState(false);
  const [submittingAction, setSubmittingAction] = useState<'BUY_A' | 'EXCHANGE_B' | 'AB_TO_USDT' | 'STOP_LOSS' | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const slGuardBusyRef = useRef(false);
  const priceRingARef = useRef<Array<{ ts: number; price: number }>>([]);
  const priceRingBRef = useRef<Array<{ ts: number; price: number }>>([]);

  useEffect(() => {
    const reloaded = loadPersistedManualExchange(storageKey);
    setCoinA(reloaded.coinA);
    setCoinB(reloaded.coinB);
    setInvestPct(reloaded.investPct);
    setInvestPctInput(String(reloaded.investPct));
    setExactOneDollarMode(reloaded.exactOneDollarMode);
    setCyclePhase(reloaded.cyclePhase);
    setHolding(reloaded.holding);
    setCapitalUsdt(reloaded.capitalUsdt);
    setExchangeCount(reloaded.exchangeCount);
    setTotalProfitUsd(reloaded.totalProfitUsd);
    setTotalProfitAr(reloaded.totalProfitAr);
    setTotalLossUsd(reloaded.totalLossUsd);
    setTotalLossAr(reloaded.totalLossAr);
    setStopLossTriggeredAt(reloaded.stopLossTriggeredAt);
    setHistory(reloaded.history);
  }, [storageKey]);

  useEffect(() => {
    try {
      const payload: PersistedManualExchangeState = {
        coinA,
        coinB,
        investPct,
        exactOneDollarMode,
        cyclePhase,
        holding,
        capitalUsdt,
        exchangeCount,
        totalProfitUsd,
        totalProfitAr,
        totalLossUsd,
        totalLossAr,
        stopLossTriggeredAt,
        history: history.slice(0, 120)
      };
      localStorage.setItem(storageKey, JSON.stringify(payload));
    } catch {
      // ignore quota error
    }
  }, [
    storageKey,
    coinA,
    coinB,
    investPct,
    exactOneDollarMode,
    cyclePhase,
    holding,
    capitalUsdt,
    exchangeCount,
    totalProfitUsd,
    totalProfitAr,
    totalLossUsd,
    totalLossAr,
    stopLossTriggeredAt,
    history
  ]);

  // Reset rolling 10s price buffer when user changes Coin A or Coin B
  useEffect(() => {
    priceRingARef.current = [];
    setLiveTickA(null);
  }, [coinA]);

  useEffect(() => {
    priceRingBRef.current = [];
    setLiveTickB(null);
  }, [coinB]);

  const loadAllSpotPairs = useCallback(async () => {
    if (!sessionToken) return;
    setPairsLoading(true);
    try {
      const res = await apiRequest<{ ok: boolean; pairs: BotExchangePairItem[] }>(
        '/api/bot-exchange/pairs',
        { token: sessionToken, timeoutMs: 8000 }
      );
      if (Array.isArray(res?.pairs) && res.pairs.length > 0) {
        setPairs(res.pairs);
      }
    } catch {
      // keep existing pairs
    } finally {
      setPairsLoading(false);
    }
  }, [sessionToken]);

  const shouldPoll = active || cyclePhase !== 'USDT';

  const loadMarketData = useCallback(async () => {
    if (!sessionToken || !shouldPoll) return;
    setMarketLoading(true);
    try {
      const qs = new URLSearchParams({
        coinA,
        coinB,
        interval: candleInterval,
        ...(holding?.symbol ? { heldSymbol: holding.symbol } : {})
      });
      const res = await apiRequest<{
        ok: boolean;
        balance: {
          connected: boolean;
          usdtBalance: number;
          capitalAr: number;
          error: string | null;
        };
        heldAssetBalance: number | null;
        coinABalance?: number;
        coinBBalance?: number;
        coinA: ManualExchangeCoinSnapshot;
        coinB: ManualExchangeCoinSnapshot;
      }>(`/api/manual-exchange/market-data?${qs.toString()}`, {
        token: sessionToken,
        timeoutMs: 9000
      });

      if (res?.balance) {
        setBybitConnected(Boolean(res.balance.connected));
        setBybitUsdtBalance(Number(res.balance.usdtBalance || 0));
        setBybitCapitalAr(Math.round(res.balance.capitalAr || 0));
        setCapitalUsdt(prev => {
          if (prev === null || prev <= 0) return Number(res.balance.usdtBalance || 0);
          return Number(Math.min(res.balance.usdtBalance, prev).toFixed(4)) || Number(res.balance.usdtBalance || 0);
        });
      }
      if (typeof res?.heldAssetBalance === 'number') {
        setHeldAssetBalance(res.heldAssetBalance);
      }
      if (typeof res?.coinABalance === 'number') {
        setCoinABalance(res.coinABalance);
      }
      if (typeof res?.coinBBalance === 'number') {
        setCoinBBalance(res.coinBBalance);
      }
      if (res?.coinA) setCoinASnapshot(res.coinA);
      if (res?.coinB) setCoinBSnapshot(res.coinB);
    } catch {
      // keep latest snapshot
    } finally {
      setMarketLoading(false);
    }
  }, [sessionToken, shouldPoll, coinA, coinB, candleInterval, holding?.symbol]);

  // 1-second live tick polling for % Ankehitriny SALOMA vs USDT (10s window) + Green/Red Bid/Ask Pressure Bar
  const loadLiveTick1s = useCallback(async () => {
    if (!sessionToken || !shouldPoll) return;
    try {
      const qs = new URLSearchParams({ coinA, coinB });
      const res = await apiRequest<{
        ok: boolean;
        coinA: Omit<ManualLiveCoinTick, 'pctAnkehitriny10s'>;
        coinB: Omit<ManualLiveCoinTick, 'pctAnkehitriny10s'>;
        ts: number;
      }>(`/api/manual-exchange/live-tick?${qs.toString()}`, {
        token: sessionToken,
        timeoutMs: 4000
      });
      if (!res?.ok) return;

      const now = Date.now();
      const compute10sPct = (
        ring: Array<{ ts: number; price: number }>,
        currentPrice: number
      ): number => {
        if (!Number.isFinite(currentPrice) || currentPrice <= 0) return 0;
        ring.push({ ts: now, price: currentPrice });
        while (ring.length > 0 && now - ring[0].ts > 25_000) {
          ring.shift();
        }
        // Prix 10s ago vs USDT (ou le plus ancien disponible si < 10s depuis sélection)
        let refSample = ring[0];
        for (let i = ring.length - 1; i >= 0; i--) {
          if (now - ring[i].ts >= 9_500) {
            refSample = ring[i];
            break;
          }
        }
        if (!refSample || refSample.price <= 0) return 0;
        return Number((((currentPrice - refSample.price) / refSample.price) * 100).toFixed(4));
      };

      if (res.coinA && res.coinA.symbol === coinA) {
        const pct10sA = compute10sPct(priceRingARef.current, res.coinA.price);
        setLiveTickA({ ...res.coinA, pctAnkehitriny10s: pct10sA });
      }
      if (res.coinB && res.coinB.symbol === coinB) {
        const pct10sB = compute10sPct(priceRingBRef.current, res.coinB.price);
        setLiveTickB({ ...res.coinB, pctAnkehitriny10s: pct10sB });
      }
    } catch {
      // keep previous 1s tick
    }
  }, [sessionToken, shouldPoll, coinA, coinB]);

  useEffect(() => {
    if (!shouldPoll || !sessionToken) return;
    void loadAllSpotPairs();
    void loadMarketData();
    void loadLiveTick1s();

    const tick1sTimer = setInterval(() => {
      void loadLiveTick1s();
    }, 1000);
    const marketTimer = setInterval(() => {
      void loadMarketData();
    }, 3000);
    const pairsTimer = setInterval(() => {
      void loadAllSpotPairs();
    }, 15000);

    return () => {
      clearInterval(tick1sTimer);
      clearInterval(marketTimer);
      clearInterval(pairsTimer);
    };
  }, [shouldPoll, sessionToken, loadAllSpotPairs, loadMarketData, loadLiveTick1s]);

  const effectiveCapitalUsdt = useMemo(() => {
    if (bybitUsdtBalance <= 0) return 0;
    if (capitalUsdt === null || capitalUsdt <= 0) return bybitUsdtBalance;
    return Number(Math.min(bybitUsdtBalance, Math.max(capitalUsdt, bybitUsdtBalance)).toFixed(4));
  }, [bybitUsdtBalance, capitalUsdt]);

  const investUsdt = useMemo(() => {
    if (exactOneDollarMode && effectiveCapitalUsdt >= MIN_SPOT_USDT) {
      return 1.0;
    }
    const raw = Number(((effectiveCapitalUsdt * investPct) / 100).toFixed(2));
    if (effectiveCapitalUsdt >= MIN_SPOT_USDT && raw < MIN_SPOT_USDT) {
      return raw;
    }
    return raw;
  }, [effectiveCapitalUsdt, investPct, exactOneDollarMode]);

  const updateInvestPct = useCallback((rawValue: string | number) => {
    setExactOneDollarMode(false);
    if (typeof rawValue === 'number') {
      const clamped = Math.min(100, Math.max(10, Math.round(rawValue)));
      setInvestPct(clamped);
      setInvestPctInput(String(clamped));
      return;
    }
    const cleaned = rawValue.replace(/[^0-9]/g, '');
    setInvestPctInput(cleaned);
    const parsed = parseInt(cleaned, 10);
    if (Number.isFinite(parsed) && parsed >= 10 && parsed <= 100) {
      setInvestPct(parsed);
    }
  }, []);

  const finalizeInvestPctInput = useCallback(() => {
    const parsed = parseInt(investPctInput, 10);
    const clamped = Number.isFinite(parsed) ? Math.min(100, Math.max(10, parsed)) : 100;
    setInvestPct(clamped);
    setInvestPctInput(String(clamped));
  }, [investPctInput]);

  const selectMinOneDollar = useCallback(() => {
    setExactOneDollarMode(true);
    if (effectiveCapitalUsdt >= 1.0) {
      const pct = Math.min(100, Math.max(10, Math.round((1.0 / effectiveCapitalUsdt) * 100)));
      setInvestPct(pct);
      setInvestPctInput(String(pct));
    } else {
      setInvestPct(100);
      setInvestPctInput('100');
    }
  }, [effectiveCapitalUsdt]);

  const liveHoldingMetrics = useMemo(() => {
    if (cyclePhase === 'USDT' || !holding) return null;
    const snap =
      coinASnapshot?.symbol === holding.symbol
        ? coinASnapshot
        : coinBSnapshot?.symbol === holding.symbol
        ? coinBSnapshot
        : null;
    const liveT =
      liveTickA?.symbol === holding.symbol
        ? liveTickA
        : liveTickB?.symbol === holding.symbol
        ? liveTickB
        : null;
    const tickerRow = pairs.find(p => p.symbol === holding.symbol);
    const livePrice =
      liveT?.bestBid ||
      snap?.orderbook?.bestBid ||
      liveT?.price ||
      snap?.price ||
      tickerRow?.price ||
      holding.entryPriceB ||
      holding.entryPriceA;
    const entryPrice =
      cyclePhase === 'HOLDING_B' ? holding.entryPriceB || holding.entryPriceA : holding.entryPriceA;
    const legPnlPct = entryPrice > 0 ? Number((((livePrice - entryPrice) / entryPrice) * 100).toFixed(2)) : 0;
    const estimatedValueUsdt = Number((holding.qty * livePrice * 0.999).toFixed(6));
    const totalPnlUsd = Number((estimatedValueUsdt - holding.initialAmountUsdt).toFixed(6));
    const totalPnlPct =
      holding.initialAmountUsdt > 0
        ? Number(((totalPnlUsd / holding.initialAmountUsdt) * 100).toFixed(2))
        : legPnlPct;

    return {
      symbol: holding.symbol,
      livePrice,
      entryPrice,
      legPnlPct,
      estimatedValueUsdt,
      totalPnlUsd,
      totalPnlPct,
      stopLossPrice: roundPriceSmart(entryPrice * 0.98)
    };
  }, [cyclePhase, holding, coinASnapshot, coinBSnapshot, liveTickA, liveTickB, pairs]);

  const detectedRealHeld = useMemo(() => {
    if (holding) return null;
    const priceAVal =
      liveTickA?.bestBid || coinASnapshot?.orderbook?.bestBid || liveTickA?.price || coinASnapshot?.price || 0;
    const priceBVal =
      liveTickB?.bestBid || coinBSnapshot?.orderbook?.bestBid || liveTickB?.price || coinBSnapshot?.price || 0;
    const valA = coinABalance > 0 && priceAVal > 0 ? coinABalance * priceAVal : 0;
    const valB = coinBBalance > 0 && priceBVal > 0 ? coinBBalance * priceBVal : 0;

    // Priorité à Coin B (Cycle Retour B -> USDT) puis Coin A (Cycle Aller A -> USDT) si solde réel détenu sur Bybit
    if (coinBBalance > 0 && (valB >= 0.5 || valB >= valA)) {
      return {
        symbol: coinB,
        qty: coinBBalance,
        price: priceBVal,
        estUsdt: Number(valB.toFixed(6)),
        leg: 'B' as const
      };
    }
    if (coinABalance > 0 && valA > 0) {
      return {
        symbol: coinA,
        qty: coinABalance,
        price: priceAVal,
        estUsdt: Number(valA.toFixed(6)),
        leg: 'A' as const
      };
    }
    return null;
  }, [holding, coinA, coinB, coinABalance, coinBBalance, liveTickA, liveTickB, coinASnapshot, coinBSnapshot]);

  // 1) BUY Coin A (enregistre TOUJOURS dans Historique avec 8 décimales quantité & 6 décimales prix)
  const executeBuyCoinA = useCallback(async () => {
    if (!sessionToken || submittingAction) return;
    setActionError(null);
    setStatusMessage(null);

    if (cyclePhase !== 'USDT') {
      const msg = 'Terminez d’abord AB to USDT avant de faire un nouvel achat.';
      setActionError(msg);
      onNotify?.(msg);
      return;
    }
    if (stopLossTriggeredAt) {
      setStopLossTriggeredAt(null);
    }
    if (!coinA) {
      const msg = 'Sélectionnez Coin A.';
      setActionError(msg);
      onNotify?.(msg);
      return;
    }
    if (coinA === coinB) {
      const msg = 'Coin A et Coin B doivent être différents.';
      setActionError(msg);
      onNotify?.(msg);
      return;
    }
    if (!bybitConnected) {
      const msg = 'Bybit API déconnecté : vérifiez la connexion Bybit dans Portefeuille / API.';
      setActionError(msg);
      onNotify?.(msg);
      return;
    }
    if (bybitUsdtBalance < MIN_SPOT_USDT) {
      const msg = `Solde Bybit réel insuffisant (${bybitUsdtBalance.toFixed(4)} USDT < 1.00 USDT minimum).`;
      setActionError(msg);
      onNotify?.(msg);
      return;
    }

    const orderAmountUsdt = exactOneDollarMode
      ? 1.0
      : investUsdt >= 0.99 && bybitUsdtBalance >= 1.0
      ? Math.max(1.0, investUsdt)
      : investUsdt;

    if (orderAmountUsdt < MIN_SPOT_USDT) {
      const msg = `Investissement (${orderAmountUsdt.toFixed(2)} USDT) inférieur au minimum 1$ MINI. Cliquez sur "1$ MINI" ou augmentez le %.`;
      setActionError(msg);
      onNotify?.(msg);
      return;
    }

    setSubmittingAction('BUY_A');
    try {
      const res = await apiRequest<{
        ok: boolean;
        coinA: string;
        entryPrice: number;
        qty: number;
        amountUsdt: number;
        feeUsdt: number;
        usdtBalance: number;
        capitalAr: number;
        error?: string;
      }>('/api/manual-exchange/buy-a', {
        method: 'POST',
        token: sessionToken,
        timeoutMs: 14000,
        body: {
          coinA,
          amountUsdt: Number(orderAmountUsdt.toFixed(2)),
          executionMode: 'SPOT_ONLY',
          category: 'spot',
          forbidConversion: true,
          orderTypeTag: 'bybit_spot'
        }
      });

      if (!res?.ok) {
        const msg = res?.error || `Échec BUY ${coinA}/USDT sur Bybit Spot.`;
        setActionError(msg);
        onNotify?.(msg);
        return;
      }

      const now = Date.now();
      const { dateStr, timeStr } = formatDateTimeFr(now);
      const exactPriceA = roundPriceSmart(res.entryPrice || liveTickA?.bestAsk || coinASnapshot?.price || 0);
      const exactQty8 = Number(
        (res.qty > 0 ? res.qty : exactPriceA > 0 ? res.amountUsdt / exactPriceA : 0).toFixed(8)
      );

      setHolding({
        symbol: res.coinA,
        coinA: res.coinA,
        coinB,
        entryPriceA: exactPriceA,
        entryPriceB: null,
        qty: exactQty8,
        initialAmountUsdt: res.amountUsdt,
        currentAmountUsdt: res.amountUsdt,
        openedAt: now
      });
      setCyclePhase('HOLDING_A');
      setBybitUsdtBalance(res.usdtBalance);
      setBybitCapitalAr(res.capitalAr);

      setHistory(prev => [
        {
          id: `m-buy-${now}`,
          timestamp: now,
          dateStr,
          timeStr,
          step: 'ALLER_BUY_A',
          coinA: res.coinA,
          coinB,
          priceA: exactPriceA,
          priceB: roundPriceSmart(liveTickB?.price || coinBSnapshot?.price || 0),
          qty: exactQty8,
          amountUsdt: res.amountUsdt,
          usdtSpent: res.amountUsdt,
          pnlUsd: 0,
          pnlAr: 0,
          pnlPct: 0,
          note: `BUY ${res.coinA} : ${exactQty8.toFixed(8)} ${res.coinA} @ $${formatPriceSmart(exactPriceA)} (${res.amountUsdt.toFixed(2)} USDT)`
        },
        ...prev
      ]);

      const msg = `✓ BUY ${res.coinA} enregistré : ${exactQty8.toFixed(8)} ${res.coinA} @ $${formatPriceSmart(exactPriceA)} (${res.amountUsdt.toFixed(2)} USDT)`;
      setStatusMessage(msg);
      onNotify?.(msg);
      void loadMarketData();
    } catch (err) {
      const msg = err instanceof Error ? err.message : `Erreur BUY ${coinA}`;
      setActionError(msg);
      onNotify?.(msg);
    } finally {
      setSubmittingAction(null);
    }
  }, [
    sessionToken,
    submittingAction,
    cyclePhase,
    stopLossTriggeredAt,
    coinA,
    coinB,
    bybitConnected,
    bybitUsdtBalance,
    exactOneDollarMode,
    investUsdt,
    liveTickA,
    liveTickB,
    coinASnapshot,
    coinBSnapshot,
    loadMarketData,
    onNotify
  ]);

  // 2) ÉCHANGE A to B (Spot uniquement)
  const executeExchangeToB = useCallback(async () => {
    if (!sessionToken || submittingAction) return;
    setActionError(null);
    setStatusMessage(null);

    if (cyclePhase !== 'HOLDING_A' || !holding) {
      const msg = `Achetez d’abord ${coinA} (BUY ${coinA}) avant d’échanger vers ${coinB}.`;
      setActionError(msg);
      onNotify?.(msg);
      return;
    }
    if (!coinB || coinB === holding.coinA) {
      const msg = 'Coin B doit être différent de Coin A.';
      setActionError(msg);
      onNotify?.(msg);
      return;
    }

    setSubmittingAction('EXCHANGE_B');
    try {
      const res = await apiRequest<{
        ok: boolean;
        coinA: string;
        coinB: string;
        usedDirectPair: boolean;
        sellPriceA: number;
        entryPriceB: number;
        qtyB: number;
        amountUsdt: number;
        usdtBalance: number;
        capitalAr: number;
        soldAOnly?: boolean;
        error?: string;
      }>('/api/manual-exchange/exchange-to-b', {
        method: 'POST',
        token: sessionToken,
        timeoutMs: 14000,
        body: {
          coinA: holding.coinA,
          coinB,
          qtyA: holding.qty,
          amountUsdt: holding.currentAmountUsdt,
          executionMode: 'SPOT_ONLY',
          category: 'spot',
          forbidConversion: true,
          orderTypeTag: 'bybit_spot'
        }
      });

      if (!res?.ok) {
        if (res?.soldAOnly) {
          setCyclePhase('USDT');
          setHolding(null);
          if (typeof res.usdtBalance === 'number') setBybitUsdtBalance(res.usdtBalance);
          if (typeof res.capitalAr === 'number') setBybitCapitalAr(res.capitalAr);
        }
        const msg = res?.error || `Échec échange ${holding.coinA} → ${coinB}`;
        setActionError(msg);
        onNotify?.(msg);
        return;
      }

      const now = Date.now();
      const { dateStr, timeStr } = formatDateTimeFr(now);
      const exactPriceA = roundPriceSmart(res.sellPriceA || holding.entryPriceA);
      const exactPriceB = roundPriceSmart(res.entryPriceB || 0);
      const exactQtyB8 = Number(
        (res.qtyB > 0 ? res.qtyB : exactPriceB > 0 ? res.amountUsdt / exactPriceB : 0).toFixed(8)
      );

      setHolding({
        ...holding,
        symbol: res.coinB,
        coinB: res.coinB,
        entryPriceB: exactPriceB,
        qty: exactQtyB8,
        currentAmountUsdt: res.amountUsdt
      });
      setCyclePhase('HOLDING_B');
      setBybitUsdtBalance(res.usdtBalance);
      setBybitCapitalAr(res.capitalAr);

      setHistory(prev => [
        {
          id: `m-ex-${now}`,
          timestamp: now,
          dateStr,
          timeStr,
          step: 'ALLER_A_TO_B',
          coinA: res.coinA,
          coinB: res.coinB,
          priceA: exactPriceA,
          priceB: exactPriceB,
          qty: exactQtyB8,
          amountUsdt: res.amountUsdt,
          usdtSpent: holding.initialAmountUsdt,
          pnlUsd: 0,
          pnlAr: 0,
          pnlPct: 0,
          note: `Échange ${res.coinA} → ${res.coinB} : ${exactQtyB8.toFixed(8)} ${res.coinB} (${res.usedDirectPair ? 'Spot Direct' : 'Spot A→USDT→B'})`
        },
        ...prev
      ]);

      const msg = `✓ Échange ${res.coinA} → ${res.coinB} enregistré (${exactQtyB8.toFixed(8)} ${res.coinB})`;
      setStatusMessage(msg);
      onNotify?.(msg);
      void loadMarketData();
    } catch (err) {
      const msg = err instanceof Error ? err.message : `Erreur échange ${holding.coinA} → ${coinB}`;
      setActionError(msg);
      onNotify?.(msg);
    } finally {
      setSubmittingAction(null);
    }
  }, [sessionToken, submittingAction, cyclePhase, holding, coinA, coinB, loadMarketData, onNotify]);

  // 3) AB to USDT (vend la coin actuellement détenue Coin A OU Coin B vers USDT, avec "Nahazo USDT Nitombo" / "Nihena")
  const executeAbToUsdt = useCallback(
    async (reason: 'MANUAL_RETOUR' | 'STOP_LOSS' = 'MANUAL_RETOUR') => {
      if (!sessionToken) return;

      const sellTarget = holding
        ? {
            symbol: holding.symbol,
            qty: heldAssetBalance && heldAssetBalance > 0 ? Math.min(holding.qty, heldAssetBalance) : holding.qty,
            initialAmountUsdt: holding.initialAmountUsdt,
            coinA: holding.coinA,
            coinB: holding.coinB,
            entryPriceA: holding.entryPriceA,
            entryPriceB: holding.entryPriceB
          }
        : detectedRealHeld
        ? {
            symbol: detectedRealHeld.symbol,
            qty: detectedRealHeld.qty,
            initialAmountUsdt: detectedRealHeld.estUsdt > 0 ? detectedRealHeld.estUsdt : 1,
            coinA,
            coinB,
            entryPriceA: detectedRealHeld.leg === 'A' ? detectedRealHeld.price : 0,
            entryPriceB: detectedRealHeld.leg === 'B' ? detectedRealHeld.price : null
          }
        : null;

      if (!sellTarget || sellTarget.qty <= 0) {
        if (reason !== 'STOP_LOSS') {
          const msg = `Aucune position ouverte (${coinA} ou ${coinB}) à vendre en USDT.`;
          setActionError(msg);
          onNotify?.(msg);
        }
        return;
      }
      if (reason === 'STOP_LOSS' && slGuardBusyRef.current) return;
      if (submittingAction && reason !== 'STOP_LOSS') return;

      if (reason === 'STOP_LOSS') slGuardBusyRef.current = true;
      setActionError(null);
      setStatusMessage(null);
      setSubmittingAction(reason === 'STOP_LOSS' ? 'STOP_LOSS' : 'AB_TO_USDT');

      try {
        const res = await apiRequest<{
          ok: boolean;
          soldSymbol: string;
          soldQty?: number;
          exitPrice: number;
          proceedsUsdt: number;
          pnlUsd: number;
          pnlAr: number;
          pnlPct: number;
          reason: 'MANUAL_RETOUR' | 'STOP_LOSS';
          usdtBalance: number;
          capitalAr: number;
          error?: string;
        }>('/api/manual-exchange/ab-to-usdt', {
          method: 'POST',
          token: sessionToken,
          timeoutMs: 14000,
          body: {
            heldSymbol: sellTarget.symbol,
            qty: sellTarget.qty,
            initialAmountUsdt: sellTarget.initialAmountUsdt,
            coinA: sellTarget.coinA,
            coinB: sellTarget.coinB,
            reason,
            executionMode: 'SPOT_ONLY',
            category: 'spot',
            forbidConversion: true,
            orderTypeTag: 'bybit_spot'
          }
        });

        if (!res?.ok) {
          const msg = res?.error || `Échec vente ${sellTarget.symbol} → USDT`;
          setActionError(msg);
          onNotify?.(msg);
          return;
        }

        const now = Date.now();
        const { dateStr, timeStr } = formatDateTimeFr(now);
        const actualSoldSymbol = res.soldSymbol || sellTarget.symbol;
        const actualSoldQty = Number((res.soldQty && res.soldQty > 0 ? res.soldQty : sellTarget.qty).toFixed(8));
        const priceAVal = roundPriceSmart(
          actualSoldSymbol === sellTarget.coinA ? res.exitPrice : sellTarget.entryPriceA
        );
        const priceBVal = roundPriceSmart(
          actualSoldSymbol === sellTarget.coinB ? res.exitPrice : sellTarget.entryPriceB || 0
        );

        const usdtSpent = sellTarget.initialAmountUsdt;
        const usdtReceived = Number((res.proceedsUsdt || 0).toFixed(6));
        const resultLabel: ManualExchangeHistoryEntry['resultLabel'] =
          usdtReceived > usdtSpent
            ? 'Nahazo USDT Nitombo'
            : usdtReceived < usdtSpent
            ? 'Nahazo USDT Nihena'
            : 'Nahazo USDT Mitovy';

        setExchangeCount(c => c + 1);
        if (res.pnlUsd >= 0) {
          setTotalProfitUsd(p => Number((p + res.pnlUsd).toFixed(6)));
          setTotalProfitAr(p => Math.round(p + res.pnlAr));
        } else {
          setTotalLossUsd(l => Number((l + Math.abs(res.pnlUsd)).toFixed(6)));
          setTotalLossAr(l => Math.round(l + Math.abs(res.pnlAr)));
        }

        // Capital = Capital + Profit
        setCapitalUsdt(prev => {
          const base = prev && prev > 0 ? prev : usdtSpent;
          const compounded = Number(Math.max(0, base + res.pnlUsd).toFixed(4));
          return res.usdtBalance > 0
            ? Number(Math.min(res.usdtBalance, compounded).toFixed(4)) || res.usdtBalance
            : compounded;
        });

        setBybitUsdtBalance(res.usdtBalance);
        setBybitCapitalAr(res.capitalAr);
        setCyclePhase('USDT');
        setHolding(null);
        setHeldAssetBalance(null);

        if (reason === 'STOP_LOSS') {
          setStopLossTriggeredAt(now);
        } else {
          setStopLossTriggeredAt(null);
        }

        setHistory(prev => [
          {
            id: `m-ret-${now}`,
            timestamp: now,
            dateStr,
            timeStr,
            step: reason === 'STOP_LOSS' ? 'STOP_LOSS' : 'RETOUR_USDT',
            coinA: sellTarget.coinA,
            coinB: sellTarget.coinB,
            priceA: priceAVal,
            priceB: priceBVal,
            qty: actualSoldQty,
            amountUsdt: usdtReceived,
            usdtSpent,
            usdtReceived,
            resultLabel,
            pnlUsd: res.pnlUsd,
            pnlAr: res.pnlAr,
            pnlPct: res.pnlPct,
            note:
              reason === 'STOP_LOSS'
                ? `STOP LOSS -2% AUTO (${actualSoldSymbol} → USDT) · ${resultLabel} (${usdtReceived.toFixed(4)} / ${usdtSpent.toFixed(2)} USDT)`
                : `AB to USDT (${actualSoldSymbol} → USDT) · ${resultLabel} (${usdtReceived.toFixed(4)} / ${usdtSpent.toFixed(2)} USDT)`
          },
          ...prev
        ]);

        const msg =
          reason === 'STOP_LOSS'
            ? `STOP LOSS -2% ACTIVE : ${actualSoldSymbol} → USDT (${resultLabel})`
            : `✓ AB to USDT (${actualSoldSymbol} → USDT) : ${resultLabel} (${usdtReceived.toFixed(4)} USDT)`;
        setStatusMessage(msg);
        onNotify?.(msg);
        void loadMarketData();
      } catch (err) {
        const msg = err instanceof Error ? err.message : `Erreur AB to USDT (${sellTarget.symbol})`;
        setActionError(msg);
        onNotify?.(msg);
      } finally {
        setSubmittingAction(null);
        if (reason === 'STOP_LOSS') slGuardBusyRef.current = false;
      }
    },
    [
      sessionToken,
      holding,
      heldAssetBalance,
      detectedRealHeld,
      coinA,
      coinB,
      submittingAction,
      loadMarketData,
      onNotify
    ]
  );

  // Stop Loss automatique -2%
  useEffect(() => {
    if (!shouldPoll || !liveHoldingMetrics || cyclePhase === 'USDT' || submittingAction) return;
    if (liveHoldingMetrics.legPnlPct <= STOP_LOSS_PCT || liveHoldingMetrics.totalPnlPct <= STOP_LOSS_PCT) {
      void executeAbToUsdt('STOP_LOSS');
    }
  }, [shouldPoll, liveHoldingMetrics, cyclePhase, submittingAction, executeAbToUsdt]);

  const clearHistory = useCallback(() => {
    setHistory([]);
    onNotify?.('Historique Trade Échange effacé.');
  }, [onNotify]);

  const dismissStopLossBlock = useCallback(() => {
    setStopLossTriggeredAt(null);
    setActionError(null);
  }, []);

  return {
    pairs,
    pairsLoading,
    coinA,
    setCoinA,
    coinB,
    setCoinB,
    candleInterval,
    setCandleInterval,
    investPct,
    investPctInput,
    exactOneDollarMode,
    updateInvestPct,
    finalizeInvestPctInput,
    selectMinOneDollar,
    bybitConnected,
    bybitUsdtBalance,
    bybitCapitalAr,
    effectiveCapitalUsdt,
    investUsdt,
    cyclePhase,
    holding,
    heldAssetBalance,
    coinABalance,
    coinBBalance,
    detectedRealHeld,
    liveHoldingMetrics,
    coinASnapshot,
    coinBSnapshot,
    liveTickA,
    liveTickB,
    marketLoading,
    submittingAction,
    actionError,
    statusMessage,
    exchangeCount,
    totalProfitUsd,
    totalProfitAr,
    totalLossUsd,
    totalLossAr,
    stopLossTriggeredAt,
    history,
    executeBuyCoinA,
    executeExchangeToB,
    executeAbToUsdt,
    clearHistory,
    dismissStopLossBlock,
    refreshMarketData: loadMarketData,
    usdToMga: USD_TO_MGA
  };
}
