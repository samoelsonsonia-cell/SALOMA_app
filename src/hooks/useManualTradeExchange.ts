import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';
import { apiRequest } from '../lib/appwrite.ts';
import { subscribeManualPairLiveStream } from '../services/priceAggregator.ts';
import type { BotExchangeCandleItem, BotExchangePairItem, BotExchangeSignalStrength } from './useBotExchangeEngine.ts';

const USD_TO_MGA = 4750;
const MIN_SPOT_USDT = 5.0;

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
  pctLive1m: number;
  bestBid: number;
  bestAsk: number;
  spreadPct: number;
  bidDepthUsdt: number;
  askDepthUsdt: number;
  buyPressurePct: number;
  sellPressurePct: number;
}

export type ManualExchangeCyclePhase = 'USDT' | 'HOLDING_A' | 'HOLDING_B' | 'HOLDING_AB';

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
  step: 'ALLER_BUY_A' | 'ALLER_BUY_B' | 'ALLER_A_TO_B' | 'RETOUR_USDT' | 'STOP_LOSS';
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
  clickTimeStr?: string;
  actionLabel?: string;
  clickPrice?: number;
  livePctAtClick?: number;
  clickStatus?: 'EN_COURS' | 'OK' | 'ECHEC';
  statusText?: string;
}

interface PersistedManualExchangeState {
  coinA: string;
  coinB: string;
  investPct: number;
  exactFiveDollarMode: boolean;
  holdingA: ManualExchangeHolding | null;
  holdingB: ManualExchangeHolding | null;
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
  return price < 0.0001 ? Number(price.toFixed(8)) : Number(price.toFixed(6));
}

function formatPriceSmart(price: number): string {
  if (!Number.isFinite(price) || price <= 0) return '0.000000';
  return price < 0.0001 ? price.toFixed(8) : price.toFixed(6);
}

function formatDateTimeFr(ts: number): { dateStr: string; timeStr: string } {
  const d = new Date(ts);
  return {
    dateStr: d.toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit', year: 'numeric' }),
    timeStr: d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
  };
}

function formatClockWithCentis(ts: number): string {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  const cs = String(Math.floor(d.getMilliseconds() / 10)).padStart(2, '0');
  return `${hh}:${mm}:${ss}.${cs}`;
}

function loadPersistedManualExchange(storageKey: string): PersistedManualExchangeState {
  const fallback: PersistedManualExchangeState = {
    coinA: 'MNT',
    coinB: 'PEPE',
    investPct: 100,
    exactFiveDollarMode: true,
    holdingA: null,
    holdingB: null,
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
    const p = JSON.parse(raw) as Partial<PersistedManualExchangeState> & {
      holding?: ManualExchangeHolding | null;
      exactOneDollarMode?: boolean;
      cyclePhase?: string;
    };
    const legacyHolding = p.holding && p.holding.symbol ? p.holding : null;
    const loadedA =
      p.holdingA && p.holdingA.symbol
        ? p.holdingA
        : legacyHolding && legacyHolding.symbol === (p.coinA || 'MNT').toUpperCase()
        ? legacyHolding
        : null;
    const loadedB =
      p.holdingB && p.holdingB.symbol
        ? p.holdingB
        : legacyHolding && legacyHolding.symbol === (p.coinB || 'PEPE').toUpperCase()
        ? legacyHolding
        : null;
    return {
      coinA: typeof p.coinA === 'string' && p.coinA ? p.coinA.toUpperCase() : 'MNT',
      coinB: typeof p.coinB === 'string' && p.coinB ? p.coinB.toUpperCase() : 'PEPE',
      investPct: Math.min(100, Math.max(10, Number(p.investPct) || 100)),
      exactFiveDollarMode:
        typeof p.exactFiveDollarMode === 'boolean' ? p.exactFiveDollarMode : true,
      holdingA: loadedA,
      holdingB: loadedB,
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
    () => `saloma_manual_trade_exchange_v2_${userId || 'anon'}`,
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
  const [exactFiveDollarMode, setExactFiveDollarMode] = useState<boolean>(initial.exactFiveDollarMode);

  const [bybitConnected, setBybitConnected] = useState(false);
  const [bybitUsdtBalance, setBybitUsdtBalance] = useState(0);
  const [bybitCapitalAr, setBybitCapitalAr] = useState(0);
  const [capitalUsdt, setCapitalUsdt] = useState<number | null>(initial.capitalUsdt);

  const [holdingA, setHoldingA] = useState<ManualExchangeHolding | null>(initial.holdingA);
  const [holdingB, setHoldingB] = useState<ManualExchangeHolding | null>(initial.holdingB);
  const [coinABalance, setCoinABalance] = useState<number>(0);
  const [coinBBalance, setCoinBBalance] = useState<number>(0);
  const [pendingAbChoice, setPendingAbChoice] = useState<boolean>(false);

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
  const [lastTickAtA, setLastTickAtA] = useState<number>(0);
  const [lastTickAtB, setLastTickAtB] = useState<number>(0);
  const [lastPriceChangeAtA, setLastPriceChangeAtA] = useState<number>(0);
  const [lastPriceChangeAtB, setLastPriceChangeAtB] = useState<number>(0);
  const [nowFreshnessMs, setNowFreshnessMs] = useState<number>(() => Date.now());

  const [marketLoading, setMarketLoading] = useState(false);
  const [submittingAction, setSubmittingAction] = useState<'BUY_A' | 'BUY_B' | 'AB_TO_USDT' | 'STOP_LOSS' | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [preparedReady, setPreparedReady] = useState<boolean>(false);
  const [lastSpeedProof, setLastSpeedProof] = useState<string | null>(null);
  const [speedStopped, setSpeedStopped] = useState<boolean>(false);

  const priceRingARef = useRef<Array<{ ts: number; price: number }>>([]);
  const priceRingBRef = useRef<Array<{ ts: number; price: number }>>([]);
  const ref60sPriceARef = useRef<number>(0);
  const ref60sPriceBRef = useRef<number>(0);
  const prevTickPriceARef = useRef<number>(0);
  const prevTickPriceBRef = useRef<number>(0);
  const momentumBiasARef = useRef<number>(0);
  const momentumBiasBRef = useRef<number>(0);
  const liveTickInFlightRef = useRef<boolean>(false);
  const streamStartAtARef = useRef<number>(Date.now());
  const streamStartAtBRef = useRef<number>(Date.now());
  const serverClockOffsetRef = useRef<number | null>(null);
  const bestSyncRttRef = useRef<number>(Infinity);
  const bestSyncAtRef = useRef<number>(0);

  useEffect(() => {
    const reloaded = loadPersistedManualExchange(storageKey);
    setCoinA(reloaded.coinA);
    setCoinB(reloaded.coinB);
    setInvestPct(reloaded.investPct);
    setInvestPctInput(String(reloaded.investPct));
    setExactFiveDollarMode(reloaded.exactFiveDollarMode);
    setHoldingA(reloaded.holdingA);
    setHoldingB(reloaded.holdingB);
    setCapitalUsdt(reloaded.capitalUsdt);
    setExchangeCount(reloaded.exchangeCount);
    setTotalProfitUsd(reloaded.totalProfitUsd);
    setTotalProfitAr(reloaded.totalProfitAr);
    setTotalLossUsd(reloaded.totalLossUsd);
    setTotalLossAr(reloaded.totalLossAr);
    setStopLossTriggeredAt(reloaded.stopLossTriggeredAt);
    setHistory(reloaded.history);
    setPendingAbChoice(false);
  }, [storageKey]);

  useEffect(() => {
    try {
      const payload: PersistedManualExchangeState = {
        coinA,
        coinB,
        investPct,
        exactFiveDollarMode,
        holdingA,
        holdingB,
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
    exactFiveDollarMode,
    holdingA,
    holdingB,
    capitalUsdt,
    exchangeCount,
    totalProfitUsd,
    totalProfitAr,
    totalLossUsd,
    totalLossAr,
    stopLossTriggeredAt,
    history
  ]);

  useEffect(() => {
    priceRingARef.current = [];
    ref60sPriceARef.current = 0;
    prevTickPriceARef.current = 0;
    momentumBiasARef.current = 0;
    setLiveTickA(null);
    setLastTickAtA(0);
    setLastPriceChangeAtA(0);
    streamStartAtARef.current = Date.now();
    setPendingAbChoice(false);
  }, [coinA]);

  useEffect(() => {
    priceRingBRef.current = [];
    ref60sPriceBRef.current = 0;
    prevTickPriceBRef.current = 0;
    momentumBiasBRef.current = 0;
    setLiveTickB(null);
    setLastTickAtB(0);
    setLastPriceChangeAtB(0);
    streamStartAtBRef.current = Date.now();
    setPendingAbChoice(false);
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

  const shouldPoll = active || Boolean(holdingA) || Boolean(holdingB);

  const loadMarketData = useCallback(async () => {
    if (!sessionToken || !shouldPoll) return;
    setMarketLoading(true);
    try {
      const qs = new URLSearchParams({
        coinA,
        coinB,
        interval: candleInterval
      });
      const res = await apiRequest<{
        ok: boolean;
        balance: {
          connected: boolean;
          usdtBalance: number;
          capitalAr: number;
          error: string | null;
        };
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
      if (typeof res?.coinABalance === 'number') {
        setCoinABalance(res.coinABalance);
      }
      if (typeof res?.coinBBalance === 'number') {
        setCoinBBalance(res.coinBBalance);
      }
      const snapNow = Date.now();
      if (res?.coinA) {
        setCoinASnapshot(res.coinA);
        if (res.coinA.price > 0) {
          setLastTickAtA(snapNow);
          if (prevTickPriceARef.current > 0 && Math.abs(res.coinA.price - prevTickPriceARef.current) >= 1e-12) {
            setLastPriceChangeAtA(snapNow);
          }
        }
      }
      if (res?.coinB) {
        setCoinBSnapshot(res.coinB);
        if (res.coinB.price > 0) {
          setLastTickAtB(snapNow);
          if (prevTickPriceBRef.current > 0 && Math.abs(res.coinB.price - prevTickPriceBRef.current) >= 1e-12) {
            setLastPriceChangeAtB(snapNow);
          }
        }
      }
    } catch {
      // keep latest snapshot
    } finally {
      setMarketLoading(false);
    }
  }, [sessionToken, shouldPoll, coinA, coinB, candleInterval]);

  const prepareFastExecution = useCallback(async () => {
    if (!sessionToken || !shouldPoll) return;
    try {
      const t0 = performance.now();
      const wall0 = Date.now();
      const res = await apiRequest<{
        ok: boolean;
        preloaded: boolean;
        wsReady: boolean;
        usdtBalance: number;
        coinABalance: number;
        coinBBalance: number;
        serverTs: number;
      }>('/api/manual-exchange/prepare', {
        method: 'POST',
        token: sessionToken,
        timeoutMs: 5000,
        body: { coinA, coinB }
      });
      const wall1 = Date.now();
      const rtt = performance.now() - t0;
      if (res?.ok) {
        setPreparedReady(Boolean(res.preloaded));
        if (res.serverTs && (rtt < bestSyncRttRef.current || wall1 - bestSyncAtRef.current > 30_000)) {
          bestSyncRttRef.current = rtt;
          bestSyncAtRef.current = wall1;
          serverClockOffsetRef.current = res.serverTs - (wall0 + wall1) / 2;
        }
      }
    } catch {
      // keep existing state
    }
  }, [sessionToken, shouldPoll, coinA, coinB]);

  const computeFallback1mPct = useCallback(
    (ring: Array<{ ts: number; price: number }>, currentPrice: number, now: number): number => {
      if (!Number.isFinite(currentPrice) || currentPrice <= 0) return 0;
      const last = ring[ring.length - 1];
      if (!last || now - last.ts >= 80 || last.price !== currentPrice) {
        ring.push({ ts: now, price: currentPrice });
      }
      while (ring.length > 0 && now - ring[0].ts > 75_000) {
        ring.shift();
      }
      const targetTs = now - 60_000;
      let refSample = ring[0];
      let bestDiff = Infinity;
      for (let i = 0; i < ring.length; i++) {
        const diff = Math.abs(ring[i].ts - targetTs);
        if (diff <= bestDiff) {
          bestDiff = diff;
          refSample = ring[i];
        }
      }
      if (refSample && refSample.price > 0 && Math.abs(currentPrice - refSample.price) < 1e-12) {
        for (let i = 0; i < ring.length; i++) {
          if (Math.abs(currentPrice - ring[i].price) >= 1e-12) {
            refSample = ring[i];
            break;
          }
        }
      }
      if (!refSample || refSample.price <= 0) return 0;
      return Number((((currentPrice - refSample.price) / refSample.price) * 100).toFixed(4));
    },
    []
  );

  const computeLiveTickBars = useCallback(
    (
      prevPriceRef: MutableRefObject<number>,
      momentumRef: MutableRefObject<number>,
      newPrice: number,
      pctLive1m: number,
      obBuyPct: number
    ): { buyPressurePct: number; sellPressurePct: number; priceChanged: boolean } => {
      const prev = prevPriceRef.current;
      let priceChanged = false;
      if (prev > 0 && newPrice > 0 && Math.abs(newPrice - prev) >= 1e-12) {
        priceChanged = true;
        if (newPrice > prev) {
          const stepPct = ((newPrice - prev) / prev) * 100;
          momentumRef.current = Math.min(
            45,
            Math.max(10, momentumRef.current * 0.6 + Math.min(35, 12 + stepPct * 450))
          );
        } else {
          const stepPct = ((prev - newPrice) / prev) * 100;
          momentumRef.current = Math.max(
            -45,
            Math.min(-10, momentumRef.current * 0.6 - Math.min(35, 12 + stepPct * 450))
          );
        }
      } else {
        const targetBias = Math.max(-22, Math.min(22, pctLive1m * 35));
        momentumRef.current = momentumRef.current * 0.88 + targetBias * 0.12;
      }
      if (newPrice > 0) {
        prevPriceRef.current = newPrice;
      }
      const safeOb = Number.isFinite(obBuyPct) ? obBuyPct : 50;
      const rawBuy = 50 + momentumRef.current + (safeOb - 50) * 0.3;
      const buyPressurePct = Number(Math.max(5, Math.min(95, rawBuy)).toFixed(1));
      const sellPressurePct = Number((100 - buyPressurePct).toFixed(1));
      return { buyPressurePct, sellPressurePct, priceChanged };
    },
    []
  );

  const applyIncomingLivePair = useCallback(
    (
      tickA: ManualLiveCoinTick | undefined,
      tickB: ManualLiveCoinTick | undefined,
      serverTs?: number
    ) => {
      const now = Date.now();
      if (tickA && tickA.symbol === coinA && tickA.price > 0) {
        const local1m = computeFallback1mPct(priceRingARef.current, tickA.price, now);
        if (typeof tickA.pctLive1m === 'number' && Number.isFinite(tickA.pctLive1m) && Math.abs(tickA.pctLive1m) > 1e-7) {
          ref60sPriceARef.current = tickA.price / (1 + tickA.pctLive1m / 100);
        }
        const pctLive1m =
          typeof tickA.pctLive1m === 'number' && Number.isFinite(tickA.pctLive1m) && Math.abs(tickA.pctLive1m) > 1e-7
            ? Number(tickA.pctLive1m.toFixed(4))
            : ref60sPriceARef.current > 0
            ? Number((((tickA.price - ref60sPriceARef.current) / ref60sPriceARef.current) * 100).toFixed(4))
            : local1m;
        const barsA = computeLiveTickBars(
          prevTickPriceARef,
          momentumBiasARef,
          tickA.price,
          pctLive1m,
          tickA.buyPressurePct
        );
        setLiveTickA({
          ...tickA,
          pctLive1m,
          buyPressurePct: barsA.buyPressurePct,
          sellPressurePct: barsA.sellPressurePct
        });
        setLastTickAtA(now);
        if (barsA.priceChanged) {
          setLastPriceChangeAtA(now);
        }
      }
      if (tickB && tickB.symbol === coinB && tickB.price > 0) {
        const local1m = computeFallback1mPct(priceRingBRef.current, tickB.price, now);
        if (typeof tickB.pctLive1m === 'number' && Number.isFinite(tickB.pctLive1m) && Math.abs(tickB.pctLive1m) > 1e-7) {
          ref60sPriceBRef.current = tickB.price / (1 + tickB.pctLive1m / 100);
        }
        const pctLive1m =
          typeof tickB.pctLive1m === 'number' && Number.isFinite(tickB.pctLive1m) && Math.abs(tickB.pctLive1m) > 1e-7
            ? Number(tickB.pctLive1m.toFixed(4))
            : ref60sPriceBRef.current > 0
            ? Number((((tickB.price - ref60sPriceBRef.current) / ref60sPriceBRef.current) * 100).toFixed(4))
            : local1m;
        const barsB = computeLiveTickBars(
          prevTickPriceBRef,
          momentumBiasBRef,
          tickB.price,
          pctLive1m,
          tickB.buyPressurePct
        );
        setLiveTickB({
          ...tickB,
          pctLive1m,
          buyPressurePct: barsB.buyPressurePct,
          sellPressurePct: barsB.sellPressurePct
        });
        setLastTickAtB(now);
        if (barsB.priceChanged) {
          setLastPriceChangeAtB(now);
        }
      }
      if (serverTs && now - bestSyncAtRef.current > 30_000) {
        bestSyncAtRef.current = now;
        serverClockOffsetRef.current = serverTs - now;
      }
    },
    [coinA, coinB, computeFallback1mPct, computeLiveTickBars]
  );

  const loadLiveTick1s = useCallback(async () => {
    if (!sessionToken || !shouldPoll || liveTickInFlightRef.current) return;
    liveTickInFlightRef.current = true;
    try {
      const t0 = performance.now();
      const wall0 = Date.now();
      const qs = new URLSearchParams({ coinA, coinB });
      const res = await apiRequest<{
        ok: boolean;
        coinA: ManualLiveCoinTick;
        coinB: ManualLiveCoinTick;
        ts: number;
      }>(`/api/manual-exchange/live-tick?${qs.toString()}`, {
        token: sessionToken,
        timeoutMs: 2500
      });
      const wall1 = Date.now();
      const rtt = performance.now() - t0;
      if (!res?.ok) return;

      if (res.ts && (rtt < bestSyncRttRef.current || wall1 - bestSyncAtRef.current > 30_000)) {
        bestSyncRttRef.current = rtt;
        bestSyncAtRef.current = wall1;
        serverClockOffsetRef.current = res.ts - (wall0 + wall1) / 2;
      }

      applyIncomingLivePair(res.coinA, res.coinB, res.ts);
    } catch {
      // keep previous tick
    } finally {
      liveTickInFlightRef.current = false;
    }
  }, [sessionToken, shouldPoll, coinA, coinB, applyIncomingLivePair]);

  useEffect(() => {
    if (!shouldPoll || !sessionToken) return;
    void prepareFastExecution();
    void loadAllSpotPairs();
    void loadMarketData();
    void loadLiveTick1s();

    const unsubManualWs = subscribeManualPairLiveStream(coinA, coinB, payload => {
      applyIncomingLivePair(payload.coinA, payload.coinB, payload.ts);
    });

    const freshnessTimer = setInterval(() => {
      setNowFreshnessMs(Date.now());
    }, 100);
    const tickTimer = setInterval(() => {
      void loadLiveTick1s();
    }, 250);
    const marketTimer = setInterval(() => {
      void loadMarketData();
    }, 3000);
    const prepareTimer = setInterval(() => {
      void prepareFastExecution();
    }, 4000);
    const pairsTimer = setInterval(() => {
      void loadAllSpotPairs();
    }, 5000);

    return () => {
      unsubManualWs();
      clearInterval(freshnessTimer);
      clearInterval(tickTimer);
      clearInterval(marketTimer);
      clearInterval(prepareTimer);
      clearInterval(pairsTimer);
    };
  }, [
    shouldPoll,
    sessionToken,
    coinA,
    coinB,
    prepareFastExecution,
    loadAllSpotPairs,
    loadMarketData,
    loadLiveTick1s,
    applyIncomingLivePair
  ]);

  const effectiveCapitalUsdt = useMemo(() => {
    if (bybitUsdtBalance <= 0) return 0;
    return Number(bybitUsdtBalance.toFixed(4));
  }, [bybitUsdtBalance]);

  // RÈGLE ARBITRAGE VONJIMAIKA : Minimum 5$ Bybit (ex: total 5.48$ -> utilise 5.00$)
  const investUsdt = useMemo(() => {
    if (exactFiveDollarMode && effectiveCapitalUsdt >= MIN_SPOT_USDT) {
      return 5.0;
    }
    const raw = Number(((effectiveCapitalUsdt * investPct) / 100).toFixed(2));
    return raw;
  }, [effectiveCapitalUsdt, investPct, exactFiveDollarMode]);

  const updateInvestPct = useCallback((rawValue: string | number) => {
    setExactFiveDollarMode(false);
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

  const selectMinFiveDollar = useCallback(() => {
    setExactFiveDollarMode(true);
    if (effectiveCapitalUsdt >= MIN_SPOT_USDT) {
      const pct = Math.min(100, Math.max(10, Math.round((MIN_SPOT_USDT / effectiveCapitalUsdt) * 100)));
      setInvestPct(pct);
      setInvestPctInput(String(pct));
    } else {
      setInvestPct(100);
      setInvestPctInput('100');
    }
  }, [effectiveCapitalUsdt]);

  const priceAEst = liveTickA?.bestBid || coinASnapshot?.orderbook?.bestBid || liveTickA?.price || coinASnapshot?.price || 0;
  const priceBEst = liveTickB?.bestBid || coinBSnapshot?.orderbook?.bestBid || liveTickB?.price || coinBSnapshot?.price || 0;

  const validHoldingA = holdingA && holdingA.coinA === coinA ? holdingA : null;
  const validHoldingB = holdingB && holdingB.coinB === coinB ? holdingB : null;

  const hasCoinA = useMemo(() => {
    const valA = coinABalance > 0 && priceAEst > 0 ? coinABalance * priceAEst : 0;
    if (coinABalance > 0 && (valA >= 0.1 || validHoldingA !== null || priceAEst <= 0)) return true;
    return !bybitConnected && Boolean(validHoldingA);
  }, [coinABalance, priceAEst, validHoldingA, bybitConnected]);

  const hasCoinB = useMemo(() => {
    const valB = coinBBalance > 0 && priceBEst > 0 ? coinBBalance * priceBEst : 0;
    if (coinBBalance > 0 && (valB >= 0.1 || validHoldingB !== null || priceBEst <= 0)) return true;
    return !bybitConnected && Boolean(validHoldingB);
  }, [coinBBalance, priceBEst, validHoldingB, bybitConnected]);

  const cyclePhase: ManualExchangeCyclePhase = useMemo(() => {
    if (hasCoinA && hasCoinB) return 'HOLDING_AB';
    if (hasCoinB) return 'HOLDING_B';
    if (hasCoinA) return 'HOLDING_A';
    return 'USDT';
  }, [hasCoinA, hasCoinB]);

  const holding = validHoldingB || validHoldingA || null;
  const heldAssetBalance =
    hasCoinB && !hasCoinA ? coinBBalance : hasCoinA && !hasCoinB ? coinABalance : null;

  const detectedRealHeld = useMemo(() => {
    if (hasCoinA && hasCoinB) {
      return {
        symbol: `${coinA} & ${coinB}`,
        qty: coinABalance,
        price: priceAEst,
        estUsdt: Number((coinABalance * priceAEst + coinBBalance * priceBEst).toFixed(6)),
        leg: 'AB' as const
      };
    }
    if (hasCoinB) {
      return {
        symbol: coinB,
        qty: coinBBalance > 0 ? coinBBalance : validHoldingB?.qty || 0,
        price: priceBEst,
        estUsdt: Number(((coinBBalance > 0 ? coinBBalance : validHoldingB?.qty || 0) * priceBEst).toFixed(6)),
        leg: 'B' as const
      };
    }
    if (hasCoinA) {
      return {
        symbol: coinA,
        qty: coinABalance > 0 ? coinABalance : validHoldingA?.qty || 0,
        price: priceAEst,
        estUsdt: Number(((coinABalance > 0 ? coinABalance : validHoldingA?.qty || 0) * priceAEst).toFixed(6)),
        leg: 'A' as const
      };
    }
    return null;
  }, [hasCoinA, hasCoinB, coinA, coinB, coinABalance, coinBBalance, priceAEst, priceBEst, validHoldingA, validHoldingB]);

  const liveHoldingMetrics = useMemo(() => {
    const targetHolding = validHoldingB || validHoldingA;
    if (!targetHolding) return null;
    const isB = targetHolding.symbol === coinB;
    const livePrice = isB ? priceBEst : priceAEst;
    const entryPrice = isB
      ? targetHolding.entryPriceB || targetHolding.entryPriceA
      : targetHolding.entryPriceA;
    const legPnlPct =
      entryPrice > 0 && livePrice > 0
        ? Number((((livePrice - entryPrice) / entryPrice) * 100).toFixed(2))
        : 0;
    const qtyVal = isB
      ? coinBBalance > 0
        ? coinBBalance
        : targetHolding.qty
      : coinABalance > 0
      ? coinABalance
      : targetHolding.qty;
    const estimatedValueUsdt = Number((qtyVal * livePrice * 0.999).toFixed(6));
    const totalPnlUsd = Number((estimatedValueUsdt - targetHolding.initialAmountUsdt).toFixed(6));
    const totalPnlPct =
      targetHolding.initialAmountUsdt > 0
        ? Number(((totalPnlUsd / targetHolding.initialAmountUsdt) * 100).toFixed(2))
        : legPnlPct;

    return {
      symbol: targetHolding.symbol,
      livePrice,
      entryPrice,
      legPnlPct,
      estimatedValueUsdt,
      totalPnlUsd,
      totalPnlPct,
      stopLossPrice: roundPriceSmart(entryPrice * 0.98)
    };
  }, [validHoldingA, validHoldingB, coinB, priceAEst, priceBEst, coinABalance, coinBBalance]);

  const lockedAskA = liveTickA?.bestAsk || coinASnapshot?.orderbook?.bestAsk || liveTickA?.price || coinASnapshot?.price || 0;
  const lockedAskB = liveTickB?.bestAsk || coinBSnapshot?.orderbook?.bestAsk || liveTickB?.price || coinBSnapshot?.price || 0;
  const lockedBidActive = hasCoinB && !hasCoinA
    ? liveTickB?.bestBid || coinBSnapshot?.orderbook?.bestBid || liveTickB?.price || coinBSnapshot?.price || 0
    : liveTickA?.bestBid || coinASnapshot?.orderbook?.bestBid || liveTickA?.price || coinASnapshot?.price || 0;

  const isPriceStaleA = useMemo(() => {
    if (lastPriceChangeAtA > 0 && nowFreshnessMs - lastPriceChangeAtA < 2000) return false;
    const lastFreshAtA = Math.max(lastTickAtA, lastPriceChangeAtA);
    return lastFreshAtA > 0
      ? nowFreshnessMs - lastFreshAtA > 500
      : nowFreshnessMs - streamStartAtARef.current > 1200;
  }, [lastPriceChangeAtA, lastTickAtA, nowFreshnessMs]);

  const isPriceStaleB = useMemo(() => {
    if (lastPriceChangeAtB > 0 && nowFreshnessMs - lastPriceChangeAtB < 2000) return false;
    const lastFreshAtB = Math.max(lastTickAtB, lastPriceChangeAtB);
    return lastFreshAtB > 0
      ? nowFreshnessMs - lastFreshAtB > 500
      : nowFreshnessMs - streamStartAtBRef.current > 1200;
  }, [lastPriceChangeAtB, lastTickAtB, nowFreshnessMs]);

  const recordImmediateClickHistory = useCallback((entry: ManualExchangeHistoryEntry) => {
    setHistory(prev => [entry, ...prev].slice(0, 120));
  }, []);

  const updateClickHistoryEntry = useCallback(
    (id: string, patch: Partial<ManualExchangeHistoryEntry>) => {
      setHistory(prev => prev.map(item => (item.id === id ? { ...item, ...patch } : item)));
    },
    []
  );

  const formatFailReason = useCallback((rawMsg: string): string => {
    if (/prix vieux|stale/i.test(rawMsg)) return 'ÉCHEC - Prix vieux';
    if (/ÉCHEC VITESSE|TROP LENT|\+0\.2s|0\.2s|timeout/i.test(rawMsg)) return 'ÉCHEC - +0.2s';
    return `ÉCHEC - ${rawMsg}`;
  }, []);

  // 1) BUY Coin A — MODE FORCE 0.2s MARKET (PRÉ-CHARGÉ AVANT CLIC, PRIX BLOQUÉ)
  const executeBuyCoinA = useCallback(async () => {
    const clickPerf = performance.now();
    const clickWallMs = Date.now();
    if (submittingAction) return;

    const clickTimeExact = formatClockWithCentis(clickWallMs);
    const { dateStr, timeStr } = formatDateTimeFr(clickWallMs);
    const lockedPrice = lockedAskA;
    const livePctAtClick = liveTickA?.pctLive1m ?? 0;
    const estAmt = exactFiveDollarMode
      ? 5.0
      : investUsdt >= 4.95 && bybitUsdtBalance >= 5.0
      ? Math.max(5.0, investUsdt)
      : investUsdt;
    const estQty = lockedPrice > 0 ? Number((estAmt / lockedPrice).toFixed(8)) : 0;
    const clickEntryId = `m-buya-${clickWallMs}-${Math.random().toString(36).slice(2, 6)}`;

    // CHAQUE CLIC = 1 LIGNE DANS L'HISTORIQUE IMMÉDIATEMENT
    recordImmediateClickHistory({
      id: clickEntryId,
      timestamp: clickWallMs,
      dateStr,
      timeStr,
      clickTimeStr: clickTimeExact,
      actionLabel: `BUY ${coinA}`,
      clickPrice: roundPriceSmart(lockedPrice),
      livePctAtClick,
      clickStatus: 'EN_COURS',
      statusText: 'ENVOI...',
      step: 'ALLER_BUY_A',
      coinA,
      coinB,
      priceA: roundPriceSmart(lockedPrice),
      priceB: roundPriceSmart(liveTickB?.price || coinBSnapshot?.price || 0),
      qty: estQty,
      amountUsdt: Number(estAmt.toFixed(4)),
      usdtSpent: Number(estAmt.toFixed(4)),
      pnlUsd: 0,
      pnlAr: 0,
      pnlPct: 0,
      note: `Heure exacte : ${clickTimeExact} | BUY ${coinA} | Prix ${formatPriceSmart(lockedPrice)} | Qté ${estQty}`
    });

    setActionError(null);
    setStatusMessage(null);
    setLastSpeedProof(null);
    setSpeedStopped(false);
    setPendingAbChoice(false);

    if (!sessionToken || !coinA || coinA === coinB || !bybitConnected || bybitUsdtBalance < MIN_SPOT_USDT) {
      const msg = !sessionToken
        ? 'Session expirée.'
        : !bybitConnected
        ? 'Bybit API déconnecté.'
        : bybitUsdtBalance < MIN_SPOT_USDT
        ? `Solde insuffisant (${bybitUsdtBalance.toFixed(2)} < 5.00 USDT).`
        : 'Paire invalide.';
      const failText = formatFailReason(msg);
      updateClickHistoryEntry(clickEntryId, {
        clickStatus: 'ECHEC',
        statusText: failText,
        note: `${failText} · BUY ${coinA}`
      });
      setActionError(msg);
      return;
    }

    if (isPriceStaleA || lockedPrice <= 0) {
      const failText = 'ÉCHEC - Prix vieux';
      updateClickHistoryEntry(clickEntryId, {
        clickStatus: 'ECHEC',
        statusText: failText,
        note: `${failText} · BUY ${coinA}`
      });
      setActionError('PRIX VIEUX - NE CLIQUE PAS');
      return;
    }

    if (estAmt < MIN_SPOT_USDT) {
      const msg = 'Min 5.00 USDT requis.';
      const failText = formatFailReason(msg);
      updateClickHistoryEntry(clickEntryId, {
        clickStatus: 'ECHEC',
        statusText: failText,
        note: `${failText} · BUY ${coinA}`
      });
      setActionError(msg);
      return;
    }

    if (performance.now() - clickPerf > 200) {
      const err = 'ÉCHEC VITESSE, J\'ANNULE';
      updateClickHistoryEntry(clickEntryId, {
        clickStatus: 'ECHEC',
        statusText: 'ÉCHEC - +0.2s',
        note: `ÉCHEC - +0.2s · BUY ${coinA}`
      });
      setActionError(err);
      setLastSpeedProof(err);
      setSpeedStopped(true);
      return;
    }

    const syncedClickMs =
      serverClockOffsetRef.current !== null
        ? Math.round(clickWallMs + serverClockOffsetRef.current)
        : 0;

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
        arrivalMs?: number;
        speedOk?: boolean;
        error?: string;
      }>('/api/manual-exchange/buy-a', {
        method: 'POST',
        token: sessionToken,
        timeoutMs: 6000,
        body: {
          coinA,
          amountUsdt: Number(estAmt.toFixed(2)),
          lockedPrice,
          syncedClickMs,
          executionMode: 'SPOT_ONLY',
          category: 'spot',
          forbidConversion: true,
          orderTypeTag: 'bybit_spot'
        }
      });

      if (!res?.ok) {
        const msg = res?.error || 'ÉCHEC VITESSE, J\'ANNULE';
        const failText = formatFailReason(msg);
        updateClickHistoryEntry(clickEntryId, {
          clickStatus: 'ECHEC',
          statusText: failText,
          note: `${failText} · BUY ${coinA} @ $${formatPriceSmart(lockedPrice)}`
        });
        setActionError(msg);
        setLastSpeedProof(msg);
        if (/ÉCHEC VITESSE|TROP LENT/i.test(msg)) setSpeedStopped(true);
        return;
      }

      const arrivalMs = Math.max(1, Number(res.arrivalMs) || Math.round(performance.now() - clickPerf));
      const clickStr = formatClockWithCentis(clickWallMs);
      const bybitStr = formatClockWithCentis(clickWallMs + arrivalMs);
      const secStr = (arrivalMs / 1000).toFixed(2);
      const speedOk = arrivalMs <= 200;
      const proof = speedOk
        ? `CLIC ${clickStr} -> BYBIT ${bybitStr} = ${secStr}s - OK`
        : `CLIC ${clickStr} -> BYBIT ${bybitStr} = ${secStr}s - TROP LENT, JE M'ARRÊTE`;

      const now = Date.now();
      const exactPriceA = roundPriceSmart(res.entryPrice || lockedPrice);
      const exactQty8 = Number(
        (res.qty > 0 ? res.qty : exactPriceA > 0 ? res.amountUsdt / exactPriceA : 0).toFixed(8)
      );

      setHoldingA({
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
      setCoinABalance(prev => Number((prev + exactQty8).toFixed(8)));
      setBybitUsdtBalance(res.usdtBalance);
      setBybitCapitalAr(res.capitalAr);

      updateClickHistoryEntry(clickEntryId, {
        clickStatus: speedOk ? 'OK' : 'ECHEC',
        statusText: speedOk ? 'OK' : 'ÉCHEC - +0.2s',
        clickPrice: exactPriceA,
        priceA: exactPriceA,
        qty: exactQty8,
        amountUsdt: res.amountUsdt,
        usdtSpent: res.amountUsdt,
        note: `${proof} · MARKET BUY ${res.coinA} @ $${formatPriceSmart(exactPriceA)}`
      });

      setLastSpeedProof(proof);
      if (!speedOk) {
        setSpeedStopped(true);
        setActionError(proof);
      } else {
        setStatusMessage(proof);
      }
      onNotify?.(proof);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'ÉCHEC VITESSE, J\'ANNULE';
      const failText = formatFailReason(msg);
      updateClickHistoryEntry(clickEntryId, {
        clickStatus: 'ECHEC',
        statusText: failText,
        note: `${failText} · BUY ${coinA}`
      });
      setActionError(msg);
      setLastSpeedProof(msg);
      if (/ÉCHEC VITESSE|TROP LENT/i.test(msg)) setSpeedStopped(true);
    } finally {
      setSubmittingAction(null);
    }
  }, [
    sessionToken,
    submittingAction,
    coinA,
    coinB,
    bybitConnected,
    bybitUsdtBalance,
    exactFiveDollarMode,
    investUsdt,
    lockedAskA,
    liveTickA,
    liveTickB,
    coinBSnapshot,
    isPriceStaleA,
    recordImmediateClickHistory,
    updateClickHistoryEntry,
    formatFailReason,
    onNotify
  ]);

  // 2) BUY Coin B — MODE FORCE 0.2s MARKET (USDT ONLY, Coin A intact)
  const executeBuyCoinB = useCallback(async () => {
    const clickPerf = performance.now();
    const clickWallMs = Date.now();
    if (submittingAction) return;

    const clickTimeExact = formatClockWithCentis(clickWallMs);
    const { dateStr, timeStr } = formatDateTimeFr(clickWallMs);
    const lockedPrice = lockedAskB;
    const livePctAtClick = liveTickB?.pctLive1m ?? 0;
    const estAmt = exactFiveDollarMode
      ? 5.0
      : investUsdt >= 4.95 && bybitUsdtBalance >= 5.0
      ? Math.max(5.0, investUsdt)
      : investUsdt;
    const estQty = lockedPrice > 0 ? Number((estAmt / lockedPrice).toFixed(8)) : 0;
    const clickEntryId = `m-buyb-${clickWallMs}-${Math.random().toString(36).slice(2, 6)}`;

    // CHAQUE CLIC = 1 LIGNE DANS L'HISTORIQUE IMMÉDIATEMENT
    recordImmediateClickHistory({
      id: clickEntryId,
      timestamp: clickWallMs,
      dateStr,
      timeStr,
      clickTimeStr: clickTimeExact,
      actionLabel: `BUY ${coinB}`,
      clickPrice: roundPriceSmart(lockedPrice),
      livePctAtClick,
      clickStatus: 'EN_COURS',
      statusText: 'ENVOI...',
      step: 'ALLER_BUY_B',
      coinA,
      coinB,
      priceA: roundPriceSmart(liveTickA?.price || coinASnapshot?.price || 0),
      priceB: roundPriceSmart(lockedPrice),
      qty: estQty,
      amountUsdt: Number(estAmt.toFixed(4)),
      usdtSpent: Number(estAmt.toFixed(4)),
      pnlUsd: 0,
      pnlAr: 0,
      pnlPct: 0,
      note: `Heure exacte : ${clickTimeExact} | BUY ${coinB} | Prix ${formatPriceSmart(lockedPrice)} | Qté ${estQty}`
    });

    setActionError(null);
    setStatusMessage(null);
    setLastSpeedProof(null);
    setSpeedStopped(false);
    setPendingAbChoice(false);

    if (!sessionToken || !coinB || coinB === coinA || !bybitConnected || bybitUsdtBalance < MIN_SPOT_USDT) {
      const msg = !sessionToken
        ? 'Session expirée.'
        : !bybitConnected
        ? 'Bybit API déconnecté.'
        : bybitUsdtBalance < MIN_SPOT_USDT
        ? `Solde USDT insuffisant (${bybitUsdtBalance.toFixed(2)} < 5.00 USDT).`
        : 'Paire invalide.';
      const failText = formatFailReason(msg);
      updateClickHistoryEntry(clickEntryId, {
        clickStatus: 'ECHEC',
        statusText: failText,
        note: `${failText} · BUY ${coinB}`
      });
      setActionError(msg);
      return;
    }

    if (isPriceStaleB || lockedPrice <= 0) {
      const failText = 'ÉCHEC - Prix vieux';
      updateClickHistoryEntry(clickEntryId, {
        clickStatus: 'ECHEC',
        statusText: failText,
        note: `${failText} · BUY ${coinB}`
      });
      setActionError('PRIX VIEUX - NE CLIQUE PAS');
      return;
    }

    if (estAmt < MIN_SPOT_USDT) {
      const msg = 'Min 5.00 USDT requis.';
      const failText = formatFailReason(msg);
      updateClickHistoryEntry(clickEntryId, {
        clickStatus: 'ECHEC',
        statusText: failText,
        note: `${failText} · BUY ${coinB}`
      });
      setActionError(msg);
      return;
    }

    if (performance.now() - clickPerf > 200) {
      const err = 'ÉCHEC VITESSE, J\'ANNULE';
      updateClickHistoryEntry(clickEntryId, {
        clickStatus: 'ECHEC',
        statusText: 'ÉCHEC - +0.2s',
        note: `ÉCHEC - +0.2s · BUY ${coinB}`
      });
      setActionError(err);
      setLastSpeedProof(err);
      setSpeedStopped(true);
      return;
    }

    const syncedClickMs =
      serverClockOffsetRef.current !== null
        ? Math.round(clickWallMs + serverClockOffsetRef.current)
        : 0;

    setSubmittingAction('BUY_B');
    try {
      const res = await apiRequest<{
        ok: boolean;
        coinB: string;
        entryPrice: number;
        qty: number;
        amountUsdt: number;
        feeUsdt: number;
        usdtBalance: number;
        capitalAr: number;
        arrivalMs?: number;
        speedOk?: boolean;
        error?: string;
      }>('/api/manual-exchange/buy-b', {
        method: 'POST',
        token: sessionToken,
        timeoutMs: 6000,
        body: {
          coinB,
          amountUsdt: Number(estAmt.toFixed(2)),
          lockedPrice,
          syncedClickMs,
          executionMode: 'SPOT_ONLY',
          category: 'spot',
          forbidConversion: true,
          orderTypeTag: 'bybit_spot'
        }
      });

      if (!res?.ok) {
        const msg = res?.error || 'ÉCHEC VITESSE, J\'ANNULE';
        const failText = formatFailReason(msg);
        updateClickHistoryEntry(clickEntryId, {
          clickStatus: 'ECHEC',
          statusText: failText,
          note: `${failText} · BUY ${coinB} @ $${formatPriceSmart(lockedPrice)}`
        });
        setActionError(msg);
        setLastSpeedProof(msg);
        if (/ÉCHEC VITESSE|TROP LENT/i.test(msg)) setSpeedStopped(true);
        return;
      }

      const arrivalMs = Math.max(1, Number(res.arrivalMs) || Math.round(performance.now() - clickPerf));
      const clickStr = formatClockWithCentis(clickWallMs);
      const bybitStr = formatClockWithCentis(clickWallMs + arrivalMs);
      const secStr = (arrivalMs / 1000).toFixed(2);
      const speedOk = arrivalMs <= 200;
      const proof = speedOk
        ? `CLIC ${clickStr} -> BYBIT ${bybitStr} = ${secStr}s - OK`
        : `CLIC ${clickStr} -> BYBIT ${bybitStr} = ${secStr}s - TROP LENT, JE M'ARRÊTE`;

      const now = Date.now();
      const exactPriceB = roundPriceSmart(res.entryPrice || lockedPrice);
      const exactQty8 = Number(
        (res.qty > 0 ? res.qty : exactPriceB > 0 ? res.amountUsdt / exactPriceB : 0).toFixed(8)
      );

      setHoldingB({
        symbol: res.coinB,
        coinA,
        coinB: res.coinB,
        entryPriceA: roundPriceSmart(liveTickA?.price || coinASnapshot?.price || 0),
        entryPriceB: exactPriceB,
        qty: exactQty8,
        initialAmountUsdt: res.amountUsdt,
        currentAmountUsdt: res.amountUsdt,
        openedAt: now
      });
      setCoinBBalance(prev => Number((prev + exactQty8).toFixed(8)));
      setBybitUsdtBalance(res.usdtBalance);
      setBybitCapitalAr(res.capitalAr);

      updateClickHistoryEntry(clickEntryId, {
        clickStatus: speedOk ? 'OK' : 'ECHEC',
        statusText: speedOk ? 'OK' : 'ÉCHEC - +0.2s',
        clickPrice: exactPriceB,
        priceB: exactPriceB,
        qty: exactQty8,
        amountUsdt: res.amountUsdt,
        usdtSpent: res.amountUsdt,
        note: `${proof} · MARKET BUY ${res.coinB} @ $${formatPriceSmart(exactPriceB)}`
      });

      setLastSpeedProof(proof);
      if (!speedOk) {
        setSpeedStopped(true);
        setActionError(proof);
      } else {
        setStatusMessage(proof);
      }
      onNotify?.(proof);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'ÉCHEC VITESSE, J\'ANNULE';
      const failText = formatFailReason(msg);
      updateClickHistoryEntry(clickEntryId, {
        clickStatus: 'ECHEC',
        statusText: failText,
        note: `${failText} · BUY ${coinB}`
      });
      setActionError(msg);
      setLastSpeedProof(msg);
      if (/ÉCHEC VITESSE|TROP LENT/i.test(msg)) setSpeedStopped(true);
    } finally {
      setSubmittingAction(null);
    }
  }, [
    sessionToken,
    submittingAction,
    coinA,
    coinB,
    bybitConnected,
    bybitUsdtBalance,
    exactFiveDollarMode,
    investUsdt,
    lockedAskB,
    liveTickA,
    liveTickB,
    coinASnapshot,
    isPriceStaleB,
    recordImmediateClickHistory,
    updateClickHistoryEntry,
    formatFailReason,
    onNotify
  ]);

  // 3) AB to USDT — MODE FORCE 0.2s MARKET (1 CLIC = 1 ORDRE = 0.2s, PRIX BLOQUÉ)
  const executeAbToUsdt = useCallback(
    async (_reason: 'MANUAL_RETOUR' | 'STOP_LOSS' = 'MANUAL_RETOUR', explicitLeg?: 'A' | 'B') => {
      const clickPerf = performance.now();
      const clickWallMs = Date.now();
      if (submittingAction) return;

      const clickTimeExact = formatClockWithCentis(clickWallMs);
      const { dateStr, timeStr } = formatDateTimeFr(clickWallMs);
      let chosenLeg: 'A' | 'B' | null = explicitLeg || null;
      if (!chosenLeg) {
        if (hasCoinA && !hasCoinB) chosenLeg = 'A';
        else if (hasCoinB && !hasCoinA) chosenLeg = 'B';
      }

      const preLeg = chosenLeg || (hasCoinB ? 'B' : 'A');
      const prePrice = preLeg === 'B' ? priceBEst : priceAEst;
      const preQty =
        preLeg === 'B'
          ? coinBBalance > 0
            ? coinBBalance
            : holdingB?.qty || 0
          : coinABalance > 0
          ? coinABalance
          : holdingA?.qty || 0;
      const prePct = preLeg === 'B' ? liveTickB?.pctLive1m ?? 0 : liveTickA?.pctLive1m ?? 0;
      const clickEntryId = `m-ret-${clickWallMs}-${Math.random().toString(36).slice(2, 6)}`;

      // CHAQUE CLIC = 1 LIGNE DANS L'HISTORIQUE IMMÉDIATEMENT
      recordImmediateClickHistory({
        id: clickEntryId,
        timestamp: clickWallMs,
        dateStr,
        timeStr,
        clickTimeStr: clickTimeExact,
        actionLabel: 'AB TO USDT',
        clickPrice: roundPriceSmart(prePrice),
        livePctAtClick: prePct,
        clickStatus: 'EN_COURS',
        statusText: hasCoinA && hasCoinB && !explicitLeg ? 'CHOIX A/B' : 'ENVOI...',
        step: 'RETOUR_USDT',
        coinA,
        coinB,
        priceA: roundPriceSmart(priceAEst),
        priceB: roundPriceSmart(priceBEst),
        qty: Number(preQty.toFixed(8)),
        amountUsdt: Number((preQty * prePrice).toFixed(4)),
        usdtSpent: Number((preQty * prePrice).toFixed(4)),
        usdtReceived: 0,
        pnlUsd: 0,
        pnlAr: 0,
        pnlPct: 0,
        note: `Heure exacte : ${clickTimeExact} | AB TO USDT | Prix ${formatPriceSmart(prePrice)}`
      });

      setActionError(null);
      setStatusMessage(null);
      setLastSpeedProof(null);
      setSpeedStopped(false);

      if (!chosenLeg) {
        if (hasCoinA && hasCoinB) {
          setPendingAbChoice(true);
          setStatusMessage(`CONVERTIR ${coinA} OU ${coinB} ?`);
          updateClickHistoryEntry(clickEntryId, {
            clickStatus: 'ECHEC',
            statusText: `CHOIX ${coinA} OU ${coinB}`,
            note: `Attente choix : CONVERTIR ${coinA} OU ${coinB} ?`
          });
          return;
        }
      }

      if (!sessionToken || !chosenLeg) {
        const msg = !sessionToken ? 'Session expirée.' : 'Aucun coin détenu.';
        const failText = formatFailReason(msg);
        updateClickHistoryEntry(clickEntryId, {
          clickStatus: 'ECHEC',
          statusText: failText,
          note: `${failText} · AB TO USDT`
        });
        setActionError(msg);
        return;
      }

      const sellTarget =
        chosenLeg === 'A'
          ? {
              symbol: coinA,
              qty: coinABalance > 0 ? coinABalance : holdingA?.qty || 0,
              initialAmountUsdt:
                holdingA?.initialAmountUsdt ||
                (coinABalance > 0 && priceAEst > 0 ? Number((coinABalance * priceAEst).toFixed(4)) : 5),
              coinA,
              coinB,
              entryPriceA: holdingA?.entryPriceA || priceAEst,
              entryPriceB: holdingB?.entryPriceB || priceBEst || null,
              lockedPrice: priceAEst
            }
          : {
              symbol: coinB,
              qty: coinBBalance > 0 ? coinBBalance : holdingB?.qty || 0,
              initialAmountUsdt:
                holdingB?.initialAmountUsdt ||
                (coinBBalance > 0 && priceBEst > 0 ? Number((coinBBalance * priceBEst).toFixed(4)) : 5),
              coinA,
              coinB,
              entryPriceA: holdingA?.entryPriceA || priceAEst || 0,
              entryPriceB: holdingB?.entryPriceB || priceBEst || null,
              lockedPrice: priceBEst
            };

      if (!sellTarget || sellTarget.qty <= 0) {
        setPendingAbChoice(false);
        const msg = `Solde ${sellTarget.symbol} insuffisant.`;
        const failText = formatFailReason(msg);
        updateClickHistoryEntry(clickEntryId, {
          clickStatus: 'ECHEC',
          statusText: failText,
          note: `${failText} · AB TO USDT`
        });
        setActionError(msg);
        return;
      }

      const staleLeg = chosenLeg === 'B' ? isPriceStaleB : isPriceStaleA;
      if (staleLeg || sellTarget.lockedPrice <= 0) {
        setPendingAbChoice(false);
        updateClickHistoryEntry(clickEntryId, {
          clickStatus: 'ECHEC',
          statusText: 'ÉCHEC - Prix vieux',
          note: `ÉCHEC - Prix vieux · AB TO USDT (${sellTarget.symbol})`
        });
        setActionError('PRIX VIEUX - NE CLIQUE PAS');
        return;
      }

      if (performance.now() - clickPerf > 200) {
        const err = 'ÉCHEC VITESSE, J\'ANNULE';
        updateClickHistoryEntry(clickEntryId, {
          clickStatus: 'ECHEC',
          statusText: 'ÉCHEC - +0.2s',
          note: `ÉCHEC - +0.2s · AB TO USDT (${sellTarget.symbol})`
        });
        setActionError(err);
        setLastSpeedProof(err);
        setSpeedStopped(true);
        return;
      }

      const syncedClickMs =
        serverClockOffsetRef.current !== null
          ? Math.round(clickWallMs + serverClockOffsetRef.current)
          : 0;

      setPendingAbChoice(false);
      setSubmittingAction('AB_TO_USDT');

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
          arrivalMs?: number;
          speedOk?: boolean;
          error?: string;
        }>('/api/manual-exchange/ab-to-usdt', {
          method: 'POST',
          token: sessionToken,
          timeoutMs: 6000,
          body: {
            heldSymbol: sellTarget.symbol,
            strictTarget: true,
            qty: sellTarget.qty,
            initialAmountUsdt: sellTarget.initialAmountUsdt,
            coinA: sellTarget.coinA,
            coinB: sellTarget.coinB,
            lockedPrice: sellTarget.lockedPrice,
            syncedClickMs,
            reason: 'MANUAL_RETOUR',
            executionMode: 'SPOT_ONLY',
            category: 'spot',
            forbidConversion: true,
            orderTypeTag: 'bybit_spot'
          }
        });

        if (!res?.ok) {
          const msg = res?.error || 'ÉCHEC VITESSE, J\'ANNULE';
          const failText = formatFailReason(msg);
          updateClickHistoryEntry(clickEntryId, {
            clickStatus: 'ECHEC',
            statusText: failText,
            note: `${failText} · AB TO USDT (${sellTarget.symbol})`
          });
          setActionError(msg);
          setLastSpeedProof(msg);
          if (/ÉCHEC VITESSE|TROP LENT/i.test(msg)) setSpeedStopped(true);
          return;
        }

        const arrivalMs = Math.max(1, Number(res.arrivalMs) || Math.round(performance.now() - clickPerf));
        const clickStr = formatClockWithCentis(clickWallMs);
        const bybitStr = formatClockWithCentis(clickWallMs + arrivalMs);
        const secStr = (arrivalMs / 1000).toFixed(2);
        const speedOk = arrivalMs <= 200;
        const proof = speedOk
          ? `CLIC ${clickStr} -> BYBIT ${bybitStr} = ${secStr}s - OK`
          : `CLIC ${clickStr} -> BYBIT ${bybitStr} = ${secStr}s - TROP LENT, JE M'ARRÊTE`;

        const actualSoldSymbol = res.soldSymbol || sellTarget.symbol;
        const actualSoldQty = Number((res.soldQty && res.soldQty > 0 ? res.soldQty : sellTarget.qty).toFixed(8));
        const priceAVal = roundPriceSmart(
          chosenLeg === 'A' ? res.exitPrice : sellTarget.entryPriceA
        );
        const priceBVal = roundPriceSmart(
          chosenLeg === 'B' ? res.exitPrice : sellTarget.entryPriceB || 0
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

        setCapitalUsdt(res.usdtBalance);
        setBybitUsdtBalance(res.usdtBalance);
        setBybitCapitalAr(res.capitalAr);

        if (chosenLeg === 'A') {
          setHoldingA(null);
          setCoinABalance(0);
        } else {
          setHoldingB(null);
          setCoinBBalance(0);
        }

        updateClickHistoryEntry(clickEntryId, {
          clickStatus: speedOk ? 'OK' : 'ECHEC',
          statusText: speedOk ? 'OK' : 'ÉCHEC - +0.2s',
          clickPrice: roundPriceSmart(res.exitPrice || sellTarget.lockedPrice),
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
          note: `${proof} · MARKET ${actualSoldSymbol} → USDT (${usdtReceived.toFixed(4)} USDT)`
        });

        setLastSpeedProof(proof);
        if (!speedOk) {
          setSpeedStopped(true);
          setActionError(proof);
        } else {
          setStatusMessage(proof);
        }
        onNotify?.(proof);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'ÉCHEC VITESSE, J\'ANNULE';
        const failText = formatFailReason(msg);
        updateClickHistoryEntry(clickEntryId, {
          clickStatus: 'ECHEC',
          statusText: failText,
          note: `${failText} · AB TO USDT (${sellTarget.symbol})`
        });
        setActionError(msg);
        setLastSpeedProof(msg);
        if (/ÉCHEC VITESSE|TROP LENT/i.test(msg)) setSpeedStopped(true);
      } finally {
        setSubmittingAction(null);
      }
    },
    [
      sessionToken,
      submittingAction,
      hasCoinA,
      hasCoinB,
      coinA,
      coinB,
      coinABalance,
      coinBBalance,
      holdingA,
      holdingB,
      priceAEst,
      priceBEst,
      liveTickA,
      liveTickB,
      isPriceStaleA,
      isPriceStaleB,
      recordImmediateClickHistory,
      updateClickHistoryEntry,
      formatFailReason,
      onNotify
    ]
  );

  // MANUEL = AUCUNE EXÉCUTION AUTOMATIQUE (pas d'auto BUY, pas d'auto SELL/Stop-Loss)

  const cancelPendingAbChoice = useCallback(() => {
    setPendingAbChoice(false);
    setStatusMessage(null);
  }, []);

  const clearHistory = useCallback(() => {
    setHistory([]);
  }, []);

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
    exactOneDollarMode: exactFiveDollarMode,
    exactFiveDollarMode,
    updateInvestPct,
    finalizeInvestPctInput,
    selectMinOneDollar: selectMinFiveDollar,
    selectMinFiveDollar,
    bybitConnected,
    bybitUsdtBalance,
    bybitCapitalAr,
    effectiveCapitalUsdt,
    investUsdt,
    cyclePhase,
    holding,
    holdingA,
    holdingB,
    hasCoinA,
    hasCoinB,
    pendingAbChoice,
    cancelPendingAbChoice,
    heldAssetBalance,
    coinABalance,
    coinBBalance,
    detectedRealHeld,
    liveHoldingMetrics,
    coinASnapshot,
    coinBSnapshot,
    liveTickA,
    liveTickB,
    pctLive1mA: liveTickA?.pctLive1m ?? 0,
    pctLive1mB: liveTickB?.pctLive1m ?? 0,
    isPriceStaleA,
    isPriceStaleB,
    marketLoading,
    preparedReady,
    lockedAskA,
    lockedAskB,
    lockedBidActive,
    lastSpeedProof,
    speedStopped,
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
    executeBuyCoinB,
    executeAbToUsdt,
    clearHistory,
    dismissStopLossBlock,
    refreshMarketData: loadMarketData,
    usdToMga: USD_TO_MGA
  };
}
