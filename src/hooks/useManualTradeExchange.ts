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
  amountUsdt: number;
  pnlUsd: number;
  pnlAr: number;
  pnlPct: number;
  note: string;
}

interface PersistedManualExchangeState {
  coinA: string;
  coinB: string;
  investPct: number;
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

function formatDateTimeFr(ts: number): { dateStr: string; timeStr: string } {
  const d = new Date(ts);
  return {
    dateStr: d.toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit', year: 'numeric' }),
    timeStr: d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
  };
}

function loadPersistedManualExchange(storageKey: string): PersistedManualExchangeState {
  const fallback: PersistedManualExchangeState = {
    coinA: 'DOGE',
    coinB: 'PEPE',
    investPct: 100,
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
      coinA: typeof p.coinA === 'string' && p.coinA ? p.coinA.toUpperCase() : 'DOGE',
      coinB: typeof p.coinB === 'string' && p.coinB ? p.coinB.toUpperCase() : 'PEPE',
      investPct: Math.min(100, Math.max(10, Number(p.investPct) || 100)),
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

  const [bybitConnected, setBybitConnected] = useState(false);
  const [bybitUsdtBalance, setBybitUsdtBalance] = useState(0);
  const [bybitCapitalAr, setBybitCapitalAr] = useState(0);
  const [capitalUsdt, setCapitalUsdt] = useState<number | null>(initial.capitalUsdt);

  const [cyclePhase, setCyclePhase] = useState<ManualExchangeCyclePhase>(initial.cyclePhase);
  const [holding, setHolding] = useState<ManualExchangeHolding | null>(initial.holding);
  const [heldAssetBalance, setHeldAssetBalance] = useState<number | null>(null);

  const [exchangeCount, setExchangeCount] = useState<number>(initial.exchangeCount);
  const [totalProfitUsd, setTotalProfitUsd] = useState<number>(initial.totalProfitUsd);
  const [totalProfitAr, setTotalProfitAr] = useState<number>(initial.totalProfitAr);
  const [totalLossUsd, setTotalLossUsd] = useState<number>(initial.totalLossUsd);
  const [totalLossAr, setTotalLossAr] = useState<number>(initial.totalLossAr);
  const [stopLossTriggeredAt, setStopLossTriggeredAt] = useState<number | null>(initial.stopLossTriggeredAt);

  const [history, setHistory] = useState<ManualExchangeHistoryEntry[]>(initial.history);

  const [coinASnapshot, setCoinASnapshot] = useState<ManualExchangeCoinSnapshot | null>(null);
  const [coinBSnapshot, setCoinBSnapshot] = useState<ManualExchangeCoinSnapshot | null>(null);
  const [marketLoading, setMarketLoading] = useState(false);
  const [submittingAction, setSubmittingAction] = useState<'BUY_A' | 'EXCHANGE_B' | 'AB_TO_USDT' | 'STOP_LOSS' | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const slGuardBusyRef = useRef(false);

  // Sync persisted state when userId changes
  useEffect(() => {
    const reloaded = loadPersistedManualExchange(storageKey);
    setCoinA(reloaded.coinA);
    setCoinB(reloaded.coinB);
    setInvestPct(reloaded.investPct);
    setInvestPctInput(String(reloaded.investPct));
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

  // Save to localStorage
  useEffect(() => {
    try {
      const payload: PersistedManualExchangeState = {
        coinA,
        coinB,
        investPct,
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
      if (res?.coinA) setCoinASnapshot(res.coinA);
      if (res?.coinB) setCoinBSnapshot(res.coinB);
    } catch {
      // keep latest market snapshot silently
    } finally {
      setMarketLoading(false);
    }
  }, [sessionToken, shouldPoll, coinA, coinB, candleInterval, holding?.symbol]);

  // Initial + periodic refresh when Manual Trade Échange is active or a cycle is open
  useEffect(() => {
    if (!shouldPoll || !sessionToken) return;
    void loadAllSpotPairs();
    void loadMarketData();
    const marketTimer = setInterval(() => {
      void loadMarketData();
    }, 2500);
    const pairsTimer = setInterval(() => {
      void loadAllSpotPairs();
    }, 15000);
    return () => {
      clearInterval(marketTimer);
      clearInterval(pairsTimer);
    };
  }, [shouldPoll, sessionToken, loadAllSpotPairs, loadMarketData]);

  // Capital = Capital + Profit, bounded by real Bybit USDT available balance
  const effectiveCapitalUsdt = useMemo(() => {
    if (bybitUsdtBalance <= 0) return 0;
    if (capitalUsdt === null || capitalUsdt <= 0) return bybitUsdtBalance;
    return Number(Math.min(bybitUsdtBalance, Math.max(capitalUsdt, bybitUsdtBalance)).toFixed(4));
  }, [bybitUsdtBalance, capitalUsdt]);

  const investUsdt = useMemo(() => {
    const raw = Number(((effectiveCapitalUsdt * investPct) / 100).toFixed(2));
    return raw;
  }, [effectiveCapitalUsdt, investPct]);

  const updateInvestPct = useCallback((rawValue: string | number) => {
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

  // Live PnL of currently held coin (Coin A or Coin B) for Stop Loss -2% watch
  const liveHoldingMetrics = useMemo(() => {
    if (cyclePhase === 'USDT' || !holding) return null;
    const snap =
      coinASnapshot?.symbol === holding.symbol
        ? coinASnapshot
        : coinBSnapshot?.symbol === holding.symbol
        ? coinBSnapshot
        : null;
    const tickerRow = pairs.find(p => p.symbol === holding.symbol);
    const livePrice = snap?.orderbook?.bestBid || snap?.price || tickerRow?.price || holding.entryPriceB || holding.entryPriceA;
    const entryPrice =
      cyclePhase === 'HOLDING_B' ? holding.entryPriceB || holding.entryPriceA : holding.entryPriceA;
    const legPnlPct = entryPrice > 0 ? Number((((livePrice - entryPrice) / entryPrice) * 100).toFixed(2)) : 0;
    const estimatedValueUsdt = Number((holding.qty * livePrice * 0.999).toFixed(4));
    const totalPnlUsd = Number((estimatedValueUsdt - holding.initialAmountUsdt).toFixed(4));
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
      stopLossPrice: Number((entryPrice * 0.98).toPrecision(8))
    };
  }, [cyclePhase, holding, coinASnapshot, coinBSnapshot, pairs]);

  // 1) BUY Coin A (Cycle Aller étape 1 : uniquement quand le solde est en USDT)
  const executeBuyCoinA = useCallback(async () => {
    if (!sessionToken || submittingAction) return;
    setActionError(null);
    if (cyclePhase !== 'USDT') {
      const msg = 'Terminez d’abord le Cycle Retour (AB to USDT) avant un nouvel achat.';
      setActionError(msg);
      onNotify?.(msg);
      return;
    }
    if (stopLossTriggeredAt) {
      setStopLossTriggeredAt(null);
    }
    if (!coinA) {
      setActionError('Choisissez Coin A.');
      return;
    }
    if (coinA === coinB) {
      const msg = 'Coin A et Coin B doivent être différents.';
      setActionError(msg);
      onNotify?.(msg);
      return;
    }
    if (!bybitConnected || bybitUsdtBalance < MIN_SPOT_USDT) {
      const msg = 'Solde Bybit réel insuffisant (minimum 1 USDT requis).';
      setActionError(msg);
      onNotify?.(msg);
      return;
    }
    if (investUsdt < MIN_SPOT_USDT) {
      const msg = `Investissement (${investUsdt.toFixed(2)} USDT) inférieur au minimum 1$ Spot.`;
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
        timeoutMs: 12000,
        body: {
          coinA,
          amountUsdt: investUsdt,
          executionMode: 'SPOT_ONLY',
          category: 'spot',
          forbidConversion: true,
          orderTypeTag: 'bybit_spot'
        }
      });

      if (!res?.ok) {
        const msg = res?.error || `Échec BUY ${coinA}`;
        setActionError(msg);
        onNotify?.(msg);
        return;
      }

      const now = Date.now();
      const { dateStr, timeStr } = formatDateTimeFr(now);
      setHolding({
        symbol: res.coinA,
        coinA: res.coinA,
        coinB,
        entryPriceA: res.entryPrice,
        entryPriceB: null,
        qty: res.qty,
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
          priceA: res.entryPrice,
          priceB: coinBSnapshot?.price || 0,
          amountUsdt: res.amountUsdt,
          pnlUsd: 0,
          pnlAr: 0,
          pnlPct: 0,
          note: `Cycle Aller (1/2) · BUY ${res.coinA} Spot @ $${res.entryPrice}`
        },
        ...prev
      ]);
      const msg = `✓ BUY ${res.coinA} exécuté (${res.amountUsdt.toFixed(2)} USDT) — Cliquez sur ÉCHANGE to ${coinB}`;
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
    investUsdt,
    coinBSnapshot?.price,
    loadMarketData,
    onNotify
  ]);

  // 2) ÉCHANGE to Coin B (Cycle Aller étape 2 : Coin A -> Coin B sur Spot uniquement)
  const executeExchangeToB = useCallback(async () => {
    if (!sessionToken || submittingAction || cyclePhase !== 'HOLDING_A' || !holding) return;
    setActionError(null);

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
          // A a déjà été vendu en USDT mais B a échoué -> remettre cycle en USDT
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
      setHolding({
        ...holding,
        symbol: res.coinB,
        coinB: res.coinB,
        entryPriceB: res.entryPriceB,
        qty: res.qtyB,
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
          priceA: res.sellPriceA || holding.entryPriceA,
          priceB: res.entryPriceB,
          amountUsdt: res.amountUsdt,
          pnlUsd: 0,
          pnlAr: 0,
          pnlPct: 0,
          note: `Cycle Aller (2/2) · ${res.coinA} → ${res.coinB} (${res.usedDirectPair ? 'Spot Direct A/B' : 'Spot A/USDT→B/USDT'})`
        },
        ...prev
      ]);
      const msg = `✓ Échange ${res.coinA} → ${res.coinB} exécuté ! Utilisez AB to USDT pour le Cycle Retour.`;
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
  }, [sessionToken, submittingAction, cyclePhase, holding, coinB, loadMarketData, onNotify]);

  // 3) AB to USDT (Cycle Retour obligatoire ou Stop Loss -2% automatique)
  const executeAbToUsdt = useCallback(
    async (reason: 'MANUAL_RETOUR' | 'STOP_LOSS' = 'MANUAL_RETOUR') => {
      if (!sessionToken || !holding || cyclePhase === 'USDT') return;
      if (reason === 'STOP_LOSS' && slGuardBusyRef.current) return;
      if (submittingAction && reason !== 'STOP_LOSS') return;

      if (reason === 'STOP_LOSS') slGuardBusyRef.current = true;
      setActionError(null);
      setSubmittingAction(reason === 'STOP_LOSS' ? 'STOP_LOSS' : 'AB_TO_USDT');
      try {
        const res = await apiRequest<{
          ok: boolean;
          soldSymbol: string;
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
          timeoutMs: 12000,
          body: {
            heldSymbol: holding.symbol,
            qty: holding.qty,
            initialAmountUsdt: holding.initialAmountUsdt,
            coinA: holding.coinA,
            coinB: holding.coinB,
            reason,
            executionMode: 'SPOT_ONLY',
            category: 'spot',
            forbidConversion: true,
            orderTypeTag: 'bybit_spot'
          }
        });

        if (!res?.ok) {
          const msg = res?.error || `Échec retour ${holding.symbol} → USDT`;
          setActionError(msg);
          onNotify?.(msg);
          return;
        }

        const now = Date.now();
        const { dateStr, timeStr } = formatDateTimeFr(now);
        const priceAVal = holding.entryPriceA;
        const priceBVal = holding.symbol === holding.coinB ? res.exitPrice : holding.entryPriceB || 0;

        setExchangeCount(c => c + 1);
        if (res.pnlUsd >= 0) {
          setTotalProfitUsd(p => Number((p + res.pnlUsd).toFixed(4)));
          setTotalProfitAr(p => Math.round(p + res.pnlAr));
        } else {
          setTotalLossUsd(l => Number((l + Math.abs(res.pnlUsd)).toFixed(4)));
          setTotalLossAr(l => Math.round(l + Math.abs(res.pnlAr)));
        }

        // Capital = Capital + Profit (réutilisé ensemble au cycle suivant)
        setCapitalUsdt(prev => {
          const base = prev && prev > 0 ? prev : holding.initialAmountUsdt;
          const compounded = Number(Math.max(0, base + res.pnlUsd).toFixed(4));
          return res.usdtBalance > 0 ? Number(Math.min(res.usdtBalance, compounded).toFixed(4)) || res.usdtBalance : compounded;
        });

        setBybitUsdtBalance(res.usdtBalance);
        setBybitCapitalAr(res.capitalAr);
        setCyclePhase('USDT');
        setHolding(null);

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
            coinA: holding.coinA,
            coinB: holding.coinB,
            priceA: priceAVal,
            priceB: priceBVal,
            amountUsdt: holding.initialAmountUsdt,
            pnlUsd: res.pnlUsd,
            pnlAr: res.pnlAr,
            pnlPct: res.pnlPct,
            note:
              reason === 'STOP_LOSS'
                ? `STOP LOSS -2% AUTO · ${holding.symbol} clôturé en USDT`
                : `Cycle Retour · ${holding.symbol} → USDT (Capital + Profit réinvesti)`
          },
          ...prev
        ]);

        const msg =
          reason === 'STOP_LOSS'
            ? `STOP LOSS -2% ACTIVE : ${holding.symbol} clôturé en USDT (${res.pnlPct.toFixed(2)}%)`
            : `✓ Cycle Retour terminé (${res.soldSymbol} → USDT : ${res.pnlUsd >= 0 ? '+' : ''}${res.pnlUsd.toFixed(3)} USDT / ${res.pnlPct >= 0 ? '+' : ''}${res.pnlPct.toFixed(2)}%)`;
        setStatusMessage(msg);
        onNotify?.(msg);
        void loadMarketData();
      } catch (err) {
        const msg = err instanceof Error ? err.message : `Erreur retour ${holding.symbol} → USDT`;
        setActionError(msg);
        onNotify?.(msg);
      } finally {
        setSubmittingAction(null);
        if (reason === 'STOP_LOSS') slGuardBusyRef.current = false;
      }
    },
    [sessionToken, holding, cyclePhase, submittingAction, loadMarketData, onNotify]
  );

  // Stop Loss automatique -2% (actif même en mode Manuel)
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
    updateInvestPct,
    finalizeInvestPctInput,
    bybitConnected,
    bybitUsdtBalance,
    bybitCapitalAr,
    effectiveCapitalUsdt,
    investUsdt,
    cyclePhase,
    holding,
    heldAssetBalance,
    liveHoldingMetrics,
    coinASnapshot,
    coinBSnapshot,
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
