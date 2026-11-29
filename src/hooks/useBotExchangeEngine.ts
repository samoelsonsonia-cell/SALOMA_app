import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { apiRequest, checkSalomaAuthAndBybit } from '../lib/appwrite.ts';
import type { BotExchangeAvatarMood } from '../components/BotExchangeAvatarScene.tsx';

const USD_TO_MGA = 4750;

export interface BotExchangePairItem {
  symbol: string;
  pair: string;
  bybitSymbol: string;
  price: number;
  change24hPct: number;
  high24h: number;
  low24h: number;
  turnover24h: number;
}

export interface BotExchangeCandleItem {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface BotExchangePosition {
  symbol: string;
  entryPrice: number;
  qty: number;
  amountUsdt: number;
  openedAt: number;
  peakPnlPct?: number;
}

export type BotExchangeSignalStrength = 'FAIBLE' | 'MOYEN' | 'FORT';

export interface BotExchangePreparedCoin {
  symbol: string;
  signalStrength: BotExchangeSignalStrength;
  signalScore: number;
}

export interface BotExchangeWatchedSignal {
  symbol: string;
  signalStrength: BotExchangeSignalStrength;
  signalScore: number;
  dropFromRecentHighPct: number;
  volumeRatio: number;
  reason: string;
}

export interface BotExchangeHistoryEntry {
  id: string;
  actionType: 'BUY' | 'EXCHANGE' | 'SELL' | 'EARLY_EXIT' | 'STOP_LOSS';
  buyCoin: string;
  exchangeCoin: string;
  entryPrice: number;
  exitPrice: number | null;
  amountUsdt: number;
  pnlUsd: number;
  pnlAr: number;
  pnlPct: number;
  note: string;
  timestamp: number;
}

export interface BotExchangeArbitrageState {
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

export interface BotExchangeArbitrageOpportunity {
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
  spotFeePct?: number;
  totalSpreadPct?: number;
  usesDirectPair?: boolean;
  estimatedNetProfitUsd: number;
  estimatedNetProfitAr: number;
  quality: 'FORT' | 'MOYEN' | 'SURVEILLANCE';
  isActivePair: boolean;
  realConfirmed: boolean;
  updatedAt: number;
}

export interface BotExchangeOpenPositionTelemetry {
  symbol: string;
  sideLabel: string;
  entryPrice: number;
  currentPrice: number;
  stopLossPrice: number;
  pnlPct: number;
  distanceToSlPct: number;
}

export interface BotExchangeLiveLogItem {
  id: string;
  message: string;
  level: 'info' | 'success' | 'warn' | 'sl';
  timestamp: number;
}

const DEFAULT_ARBITRAGE_STATE: BotExchangeArbitrageState = {
  phase: 'SCANNING',
  loopCount: 0,
  coinA: null,
  coinB: null,
  spreadNetPct: 0,
  lastPairKey: null
};

interface PersistedBotExchangeData {
  arbitrageMode: boolean;
  arbitrageState: BotExchangeArbitrageState;
  watchedPairs: string[];
  amountArInput: string;
  entryDropPct: number;
  exitGainPct: number;
  exchangeCount: number;
  totalProfitUsd: number;
  totalProfitAr: number;
  totalLossUsd: number;
  totalLossAr: number;
  position: BotExchangePosition | null;
  sleepUntilMs: number | null;
  history: BotExchangeHistoryEntry[];
}

const DEFAULT_WATCHED = ['PEPE', 'DOGE', 'SOL', 'BTC'];
const MAX_EXCHANGES = 300;
const MIN_BYBIT_USDT = 1;

function loadPersistedState(storageKey: string): PersistedBotExchangeData {
  const fallback: PersistedBotExchangeData = {
    arbitrageMode: true,
    arbitrageState: DEFAULT_ARBITRAGE_STATE,
    watchedPairs: DEFAULT_WATCHED,
    amountArInput: '4750',
    entryDropPct: -3,
    exitGainPct: 2,
    exchangeCount: 0,
    totalProfitUsd: 0,
    totalProfitAr: 0,
    totalLossUsd: 0,
    totalLossAr: 0,
    position: null,
    sleepUntilMs: null,
    history: []
  };
  if (typeof window === 'undefined') return fallback;
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<PersistedBotExchangeData>;
    return {
      arbitrageMode: typeof parsed.arbitrageMode === 'boolean' ? parsed.arbitrageMode : true,
      arbitrageState:
        parsed.arbitrageState && typeof parsed.arbitrageState === 'object'
          ? {
              phase: parsed.arbitrageState.phase || 'SCANNING',
              loopCount: Math.max(0, Number(parsed.arbitrageState.loopCount) || 0),
              coinA: parsed.arbitrageState.coinA || null,
              coinB: parsed.arbitrageState.coinB || null,
              spreadNetPct: Number(parsed.arbitrageState.spreadNetPct) || 0,
              lastPairKey: parsed.arbitrageState.lastPairKey || null
            }
          : DEFAULT_ARBITRAGE_STATE,
      watchedPairs:
        Array.isArray(parsed.watchedPairs) && parsed.watchedPairs.length > 0
          ? parsed.watchedPairs.map(s => String(s).toUpperCase().trim()).filter(Boolean)
          : DEFAULT_WATCHED,
      amountArInput: typeof parsed.amountArInput === 'string' ? parsed.amountArInput : '4750',
      entryDropPct: Number.isFinite(Number(parsed.entryDropPct)) ? Number(parsed.entryDropPct) : -3,
      exitGainPct: Number.isFinite(Number(parsed.exitGainPct)) ? Number(parsed.exitGainPct) : 2,
      exchangeCount: Math.max(0, Number(parsed.exchangeCount) || 0),
      totalProfitUsd: Math.max(0, Number(parsed.totalProfitUsd) || 0),
      totalProfitAr: Math.max(0, Number(parsed.totalProfitAr) || 0),
      totalLossUsd: Math.max(0, Number(parsed.totalLossUsd) || 0),
      totalLossAr: Math.max(0, Number(parsed.totalLossAr) || 0),
      position: parsed.position && parsed.position.symbol ? parsed.position : null,
      sleepUntilMs: parsed.sleepUntilMs ? Number(parsed.sleepUntilMs) : null,
      history: Array.isArray(parsed.history) ? parsed.history : []
    };
  } catch {
    return fallback;
  }
}

export function useBotExchangeEngine(params: {
  sessionToken: string | null;
  userId: string | null;
  onNotify?: (msg: string) => void;
}) {
  const { sessionToken, userId, onNotify } = params;
  const storageKey = useMemo(
    () => `saloma_bot_exchange_v1_${userId || 'anon'}`,
    [userId]
  );

  const initial = useMemo(() => loadPersistedState(storageKey), [storageKey]);

  const [pairs, setPairs] = useState<BotExchangePairItem[]>([]);
  const [pairsLoading, setPairsLoading] = useState<boolean>(false);
  const [pairsSource, setPairsSource] = useState<'bybit_spot' | 'saloma_fallback'>('bybit_spot');

  const [bybitConnected, setBybitConnected] = useState<boolean>(false);
  const [bybitUsdtBalance, setBybitUsdtBalance] = useState<number>(0);
  const [bybitCapitalAr, setBybitCapitalAr] = useState<number>(0);
  const [bybitError, setBybitError] = useState<string | null>(null);

  const [arbitrageMode, setArbitrageMode] = useState<boolean>(initial.arbitrageMode);
  const [arbitrageState, setArbitrageState] = useState<BotExchangeArbitrageState>(initial.arbitrageState);
  const [arbitrageOpportunities, setArbitrageOpportunities] = useState<BotExchangeArbitrageOpportunity[]>([]);
  const [opportunitiesLoading, setOpportunitiesLoading] = useState<boolean>(false);
  const [opportunitiesUpdatedAt, setOpportunitiesUpdatedAt] = useState<number | null>(null);
  const [scannedPairsCount, setScannedPairsCount] = useState<number>(0);
  const [eligibleMin1Count, setEligibleMin1Count] = useState<number>(0);
  const [watchedPairs, setWatchedPairs] = useState<string[]>(initial.watchedPairs);
  const [amountArInput, setAmountArInput] = useState<string>(initial.amountArInput);
  const [entryDropPct, setEntryDropPct] = useState<number>(initial.entryDropPct);
  const [exitGainPct, setExitGainPct] = useState<number>(initial.exitGainPct);

  const [enabled, setEnabled] = useState<boolean>(false);
  const [exchangeCount, setExchangeCount] = useState<number>(initial.exchangeCount);
  const [totalProfitUsd, setTotalProfitUsd] = useState<number>(initial.totalProfitUsd);
  const [totalProfitAr, setTotalProfitAr] = useState<number>(initial.totalProfitAr);
  const [totalLossUsd, setTotalLossUsd] = useState<number>(initial.totalLossUsd);
  const [totalLossAr, setTotalLossAr] = useState<number>(initial.totalLossAr);
  const [position, setPosition] = useState<BotExchangePosition | null>(initial.position);
  const [sleepUntilMs, setSleepUntilMs] = useState<number | null>(initial.sleepUntilMs);
  const [history, setHistory] = useState<BotExchangeHistoryEntry[]>(initial.history);

  const [focusedSymbol, setFocusedSymbol] = useState<string>(
    initial.arbitrageState?.coinB?.symbol ||
      initial.arbitrageState?.coinA?.symbol ||
      initial.position?.symbol ||
      initial.watchedPairs[0] ||
      'PEPE'
  );
  const [candles, setCandles] = useState<BotExchangeCandleItem[]>([]);
  const [mood, setMood] = useState<BotExchangeAvatarMood>('OFF');
  const [signalStrength, setSignalStrength] = useState<BotExchangeSignalStrength>('FAIBLE');
  const [preparedCoin, setPreparedCoin] = useState<BotExchangePreparedCoin | null>(null);
  const [watchedSignals, setWatchedSignals] = useState<BotExchangeWatchedSignal[]>([]);
  const [statusLabel, setStatusLabel] = useState<string>(
    initial.arbitrageMode
      ? 'Arbitrage A→B prêt · 100% Automatique · Min 1$'
      : 'Robot Échange prêt (Spot Bybit uniquement · Signal FORT requis)'
  );
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [startError, setStartError] = useState<string | null>(null);
  const [openPositionTelemetry, setOpenPositionTelemetry] =
    useState<BotExchangeOpenPositionTelemetry | null>(null);
  const [liveLogs, setLiveLogs] = useState<BotExchangeLiveLogItem[]>([]);

  const tickIndexRef = useRef<number>(0);
  const tickBusyRef = useRef<boolean>(false);
  const oppsBusyRef = useRef<boolean>(false);

  const appendLiveLog = useCallback(
    (message: string, level: BotExchangeLiveLogItem['level'] = 'info') => {
      const clean = String(message || '').trim();
      if (!clean) return;
      setLiveLogs(prev => {
        if (prev[0]?.message === clean) return prev;
        const entry: BotExchangeLiveLogItem = {
          id: `log-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          message: clean,
          level,
          timestamp: Date.now()
        };
        return [entry, ...prev].slice(0, 25);
      });
    },
    []
  );

  // Sync from storage if user changes
  useEffect(() => {
    const loaded = loadPersistedState(storageKey);
    setArbitrageMode(loaded.arbitrageMode);
    setArbitrageState(loaded.arbitrageState);
    setWatchedPairs(loaded.watchedPairs);
    setAmountArInput(loaded.amountArInput);
    setEntryDropPct(loaded.entryDropPct);
    setExitGainPct(loaded.exitGainPct);
    setExchangeCount(loaded.exchangeCount);
    setTotalProfitUsd(loaded.totalProfitUsd);
    setTotalProfitAr(loaded.totalProfitAr);
    setTotalLossUsd(loaded.totalLossUsd);
    setTotalLossAr(loaded.totalLossAr);
    setPosition(loaded.position);
    setSleepUntilMs(loaded.sleepUntilMs);
    setHistory(loaded.history);
  }, [storageKey]);

  // Persist continuously — history is NEVER auto-deleted unless user clicks Effacer
  useEffect(() => {
    if (typeof window === 'undefined') return;
    try {
      const payload: PersistedBotExchangeData = {
        arbitrageMode,
        arbitrageState,
        watchedPairs,
        amountArInput,
        entryDropPct,
        exitGainPct,
        exchangeCount,
        totalProfitUsd,
        totalProfitAr,
        totalLossUsd,
        totalLossAr,
        position,
        sleepUntilMs,
        history
      };
      localStorage.setItem(storageKey, JSON.stringify(payload));
    } catch {
      // ignore storage quota errors
    }
  }, [
    storageKey,
    arbitrageMode,
    arbitrageState,
    watchedPairs,
    amountArInput,
    entryDropPct,
    exitGainPct,
    exchangeCount,
    totalProfitUsd,
    totalProfitAr,
    totalLossUsd,
    totalLossAr,
    position,
    sleepUntilMs,
    history
  ]);

  // Countdown clock every 1s when sleeping 30 min
  useEffect(() => {
    if (!sleepUntilMs) return;
    const t = setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => clearInterval(t);
  }, [sleepUntilMs]);

  const countdownText = useMemo(() => {
    if (!sleepUntilMs || sleepUntilMs <= nowMs) return null;
    const remSec = Math.max(0, Math.ceil((sleepUntilMs - nowMs) / 1000));
    const min = Math.floor(remSec / 60);
    const sec = remSec % 60;
    return `${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
  }, [sleepUntilMs, nowMs]);

  const fetchBalanceAndPairs = useCallback(async () => {
    if (!sessionToken) return;
    setPairsLoading(prev => (pairs.length === 0 ? true : prev));
    try {
      const [authCheck, balRes, pairsRes] = await Promise.all([
        checkSalomaAuthAndBybit(sessionToken).catch(() => null),
        apiRequest<{
          ok: boolean;
          connected: boolean;
          usdtBalance: number;
          capitalAr: number;
          error?: string | null;
        }>('/api/bot-exchange/balance', { token: sessionToken, timeoutMs: 8000 }).catch(() => null),
        apiRequest<{
          ok: boolean;
          source: 'bybit_spot' | 'saloma_fallback';
          pairs: BotExchangePairItem[];
        }>('/api/bot-exchange/pairs', { token: sessionToken, timeoutMs: 9000 }).catch(() => null)
      ]);

      if (balRes) {
        setBybitConnected(Boolean(balRes.connected));
        setBybitUsdtBalance(Number(balRes.usdtBalance) || 0);
        setBybitCapitalAr(Number(balRes.capitalAr) || 0);
        setBybitError(balRes.error || null);
      } else if (authCheck) {
        setBybitConnected(Boolean(authCheck.bybitConnected));
        setBybitUsdtBalance(Number(authCheck.usdtBalance) || 0);
        setBybitCapitalAr(Number(authCheck.capitalAr) || 0);
        setBybitError(authCheck.bybitConnected ? null : authCheck.bybitError || null);
      }
      if (pairsRes && Array.isArray(pairsRes.pairs)) {
        setPairs(pairsRes.pairs);
        setPairsSource(pairsRes.source || 'bybit_spot');
      }
    } finally {
      setPairsLoading(false);
    }
  }, [sessionToken, pairs.length]);

  useEffect(() => {
    if (!sessionToken) return;
    void fetchBalanceAndPairs();
    const timer = setInterval(() => {
      void fetchBalanceAndPairs();
    }, 6000);
    return () => clearInterval(timer);
  }, [sessionToken, fetchBalanceAndPairs]);

  // Fetch candles for focusedSymbol when idle
  const fetchCandlesForSymbol = useCallback(
    async (sym: string) => {
      if (!sessionToken || !sym) return;
      try {
        const res = await apiRequest<{
          ok: boolean;
          signalStrength?: BotExchangeSignalStrength;
          candles: BotExchangeCandleItem[];
        }>(
          `/api/bot-exchange/candles?symbol=${encodeURIComponent(sym)}&interval=1&entryDropPct=${encodeURIComponent(
            String(entryDropPct)
          )}&exitGainPct=${encodeURIComponent(String(exitGainPct))}`,
          {
            token: sessionToken,
            timeoutMs: 7000
          }
        );
        if (res?.candles && Array.isArray(res.candles)) {
          setCandles(res.candles);
        }
        if (res?.signalStrength) {
          setSignalStrength(res.signalStrength);
        }
      } catch {
        // ignore transient candle fetch error
      }
    },
    [sessionToken, entryDropPct, exitGainPct]
  );

  useEffect(() => {
    if (!sessionToken || enabled || !focusedSymbol) return;
    void fetchCandlesForSymbol(focusedSymbol);
  }, [sessionToken, enabled, focusedSymbol, fetchCandlesForSymbol]);

  // Numeric & percentage bi-directional sync
  const numericAmountAr = useMemo(() => {
    const clean = Number(String(amountArInput).replace(',', '.').replace(/[^0-9.]/g, ''));
    return Number.isFinite(clean) && clean > 0 ? Math.round(clean) : 0;
  }, [amountArInput]);

  const numericAmountUsdt = useMemo(
    () => Number((numericAmountAr / USD_TO_MGA).toFixed(4)),
    [numericAmountAr]
  );

  const fetchArbitrageOpportunities = useCallback(async () => {
    if (!sessionToken || !arbitrageMode || oppsBusyRef.current) return;
    oppsBusyRef.current = true;
    setOpportunitiesLoading(prev => (arbitrageOpportunities.length === 0 ? true : prev));
    try {
      const stake = Math.max(1, numericAmountUsdt >= 1 ? numericAmountUsdt : 1);
      const res = await apiRequest<{
        ok: boolean;
        scannedCount?: number;
        eligibleMin1Count?: number;
        opportunities?: BotExchangeArbitrageOpportunity[];
      }>(
        `/api/bot-exchange/arbitrage-opportunities?entryDropPct=${encodeURIComponent(
          String(entryDropPct)
        )}&exitGainPct=${encodeURIComponent(String(exitGainPct))}&amountUsdt=${encodeURIComponent(
          String(stake)
        )}${
          arbitrageState.lastPairKey
            ? `&activePairKey=${encodeURIComponent(arbitrageState.lastPairKey)}`
            : ''
        }`,
        { token: sessionToken, timeoutMs: 12000 }
      );
      if (Array.isArray(res?.opportunities)) {
        setArbitrageOpportunities(res.opportunities);
        setOpportunitiesUpdatedAt(Date.now());
      }
      if (typeof res?.scannedCount === 'number') setScannedPairsCount(res.scannedCount);
      if (typeof res?.eligibleMin1Count === 'number') setEligibleMin1Count(res.eligibleMin1Count);
    } catch {
      // ignore transient opportunities poll errors
    } finally {
      oppsBusyRef.current = false;
      setOpportunitiesLoading(false);
    }
  }, [
    sessionToken,
    arbitrageMode,
    arbitrageOpportunities.length,
    numericAmountUsdt,
    entryDropPct,
    exitGainPct,
    arbitrageState.lastPairKey
  ]);

  useEffect(() => {
    if (!sessionToken || !arbitrageMode || enabled) return;
    void fetchArbitrageOpportunities();
    const timer = setInterval(() => {
      void fetchArbitrageOpportunities();
    }, 3000);
    return () => clearInterval(timer);
  }, [sessionToken, arbitrageMode, enabled, fetchArbitrageOpportunities]);

  const syncedPercent = useMemo(() => {
    if (bybitCapitalAr <= 0 || numericAmountAr <= 0) return 0;
    return Number(Math.min(100, (numericAmountAr / bybitCapitalAr) * 100).toFixed(1));
  }, [bybitCapitalAr, numericAmountAr]);

  const activePercentPreset = useMemo(() => {
    if (bybitCapitalAr <= 0 || numericAmountAr <= 0) return null;
    const presets = [10, 20, 30, 50, 100];
    for (const p of presets) {
      const targetAr = Math.round((bybitCapitalAr * p) / 100);
      if (Math.abs(numericAmountAr - targetAr) <= Math.max(5, targetAr * 0.015)) {
        return p;
      }
    }
    return null;
  }, [bybitCapitalAr, numericAmountAr]);

  const applyPercentPreset = useCallback(
    (pct: number) => {
      const clamped = Math.min(100, Math.max(10, pct));
      const nextAr = bybitCapitalAr > 0 ? Math.round((bybitCapitalAr * clamped) / 100) : 0;
      setAmountArInput(String(nextAr));
      setStartError(null);
    },
    [bybitCapitalAr]
  );

  const setAmountManualAr = useCallback((raw: string) => {
    const filtered = raw.replace(/[^0-9]/g, '');
    setAmountArInput(filtered === '' ? '' : String(Number(filtered)));
    setStartError(null);
  }, []);

  const toggleWatchedPair = useCallback(
    (sym: string) => {
      const clean = sym.toUpperCase().trim();
      if (!clean) return;
      setWatchedPairs(prev => {
        if (prev.includes(clean)) {
          if (prev.length <= 1) {
            onNotify?.('Gardez au moins 1 paire surveillée.');
            return prev;
          }
          return prev.filter(p => p !== clean);
        }
        setFocusedSymbol(clean);
        return [...prev, clean];
      });
    },
    [onNotify]
  );

  const runTick = useCallback(async () => {
    if (!sessionToken || !enabled || tickBusyRef.current) return;
    tickBusyRef.current = true;
    try {
      tickIndexRef.current += 1;
      const executionMode = 'SPOT_ONLY';
      const category = 'spot';
      const forbidConversion = true;

      if (arbitrageMode) {
        const arbAmountUsdt = Math.max(
          MIN_BYBIT_USDT,
          Math.min(
            bybitUsdtBalance >= MIN_BYBIT_USDT ? bybitUsdtBalance : MIN_BYBIT_USDT,
            numericAmountUsdt >= MIN_BYBIT_USDT ? numericAmountUsdt : MIN_BYBIT_USDT
          )
        );
        const res = await apiRequest<{
          ok: boolean;
          blockedConversion?: boolean;
          error?: string;
          usdtBalance: number;
          capitalAr: number;
          enabled: boolean;
          action: string;
          mood: BotExchangeAvatarMood;
          signalStrength?: BotExchangeSignalStrength;
          statusLabel: string;
          arbitrageState: BotExchangeArbitrageState;
          sleepUntilMs: number | null;
          exchangeCount: number;
          focusedSymbol: string;
          candles: BotExchangeCandleItem[];
          scannedCount?: number;
          eligibleMin1Count?: number;
          opportunities?: BotExchangeArbitrageOpportunity[];
          openPositionTelemetry?: BotExchangeOpenPositionTelemetry | null;
          liveLog?: string;
          tradeLog?: BotExchangeHistoryEntry;
        }>('/api/bot-exchange/arbitrage-tick', {
          method: 'POST',
          token: sessionToken,
          timeoutMs: 12000,
          body: {
            executionMode,
            category,
            forbidConversion,
            orderTypeTag: 'bybit_spot',
            amountUsdt: arbAmountUsdt,
            entryDropPct,
            exitGainPct,
            exchangeCount,
            sleepUntilMs: null,
            arbitrageState
          }
        });

        if (res.blockedConversion || res.action === 'BLOCKED_CONVERSION') {
          setEnabled(false);
          setMood('OFF');
          const msg = res.error || 'Conversion interdite - Spot uniquement';
          setStatusLabel(msg);
          setStartError(msg);
          appendLiveLog(msg, 'warn');
          return;
        }

        if (typeof res.usdtBalance === 'number') setBybitUsdtBalance(res.usdtBalance);
        if (typeof res.capitalAr === 'number') setBybitCapitalAr(res.capitalAr);
        if (!res.enabled) setEnabled(false);
        setMood(res.mood || 'WATCHING');
        if (res.signalStrength) setSignalStrength(res.signalStrength);
        if (Array.isArray(res.opportunities)) {
          setArbitrageOpportunities(res.opportunities);
          setOpportunitiesUpdatedAt(Date.now());
        }
        if (typeof res.scannedCount === 'number') setScannedPairsCount(res.scannedCount);
        if (typeof res.eligibleMin1Count === 'number') setEligibleMin1Count(res.eligibleMin1Count);
        if ('openPositionTelemetry' in res) {
          setOpenPositionTelemetry(res.openPositionTelemetry ?? null);
        }
        if (res.arbitrageState) {
          setArbitrageState(res.arbitrageState);
          const activeCoin = res.arbitrageState.coinB || res.arbitrageState.coinA;
          setPosition(
            activeCoin
              ? {
                  symbol: activeCoin.symbol,
                  entryPrice: activeCoin.entryPrice,
                  qty: activeCoin.qty,
                  amountUsdt: activeCoin.amountUsdt,
                  openedAt: activeCoin.openedAt
                }
              : null
          );
        }
        const nextStatus =
          res.statusLabel || 'Scanning arbitrage FAST... Min 1$ | Stop Loss -2% ACTIVE';
        setStatusLabel(nextStatus);
        const logText = res.liveLog || nextStatus;
        const logLevel: BotExchangeLiveLogItem['level'] =
          /stop loss/i.test(logText)
            ? 'sl'
            : /turbulent|bad signal|exit/i.test(logText)
            ? 'warn'
            : /found|loop|profit secured/i.test(logText)
            ? 'success'
            : 'info';
        appendLiveLog(logText, logLevel);

        setSleepUntilMs(null);
        if (typeof res.exchangeCount === 'number') setExchangeCount(res.exchangeCount);
        if (res.focusedSymbol) setFocusedSymbol(res.focusedSymbol);
        if (Array.isArray(res.candles) && res.candles.length > 0) {
          setCandles(res.candles);
        }

        if (res.tradeLog) {
          const log = res.tradeLog;
          setHistory(prev => [log, ...prev]);
          if (log.pnlUsd > 0) {
            setTotalProfitUsd(p => Number((p + log.pnlUsd).toFixed(4)));
            setTotalProfitAr(p => Math.round(p + log.pnlAr));
          } else if (log.pnlUsd < 0) {
            setTotalLossUsd(l => Number((l + Math.abs(log.pnlUsd)).toFixed(4)));
            setTotalLossAr(l => Math.round(l + Math.abs(log.pnlAr)));
          }
        }
        return;
      }

      const res = await apiRequest<{
        ok: boolean;
        blockedConversion?: boolean;
        error?: string;
        usdtBalance: number;
        capitalAr: number;
        enabled: boolean;
        action: string;
        mood: BotExchangeAvatarMood;
        signalStrength?: BotExchangeSignalStrength;
        preparedCoin?: BotExchangePreparedCoin | null;
        watchedSignals?: BotExchangeWatchedSignal[];
        statusLabel: string;
        position: BotExchangePosition | null;
        sleepUntilMs: number | null;
        exchangeCount: number;
        focusedSymbol: string;
        candles: BotExchangeCandleItem[];
        tradeLog?: BotExchangeHistoryEntry;
      }>('/api/bot-exchange/tick', {
        method: 'POST',
        token: sessionToken,
        timeoutMs: 12000,
        body: {
          executionMode,
          category,
          forbidConversion,
          orderTypeTag: 'bybit_spot',
          watchedPairs,
          amountUsdt: numericAmountUsdt,
          entryDropPct,
          exitGainPct,
          exchangeCount,
          position,
          sleepUntilMs,
          focusedSymbol,
          tickIndex: tickIndexRef.current
        }
      });

      if (res.blockedConversion || res.action === 'BLOCKED_CONVERSION') {
        setEnabled(false);
        setMood('OFF');
        const msg = res.error || 'Conversion interdite - Spot uniquement';
        setStatusLabel(msg);
        setStartError(msg);
        return;
      }

      if (typeof res.usdtBalance === 'number') setBybitUsdtBalance(res.usdtBalance);
      if (typeof res.capitalAr === 'number') setBybitCapitalAr(res.capitalAr);
      if (!res.enabled) setEnabled(false);
      setMood(res.mood || 'WATCHING');
      if (res.signalStrength) setSignalStrength(res.signalStrength);
      setPreparedCoin(res.preparedCoin ?? null);
      if (Array.isArray(res.watchedSignals)) setWatchedSignals(res.watchedSignals);
      setStatusLabel(res.statusLabel || 'Analyse en cours...');
      setPosition(res.position || null);
      setSleepUntilMs(res.sleepUntilMs || null);
      if (typeof res.exchangeCount === 'number') setExchangeCount(res.exchangeCount);
      if (res.focusedSymbol) setFocusedSymbol(res.focusedSymbol);
      if (Array.isArray(res.candles) && res.candles.length > 0) {
        setCandles(res.candles);
      }

      if (res.tradeLog) {
        const log = res.tradeLog;
        setHistory(prev => [log, ...prev]);
        if (log.pnlUsd > 0) {
          setTotalProfitUsd(p => Number((p + log.pnlUsd).toFixed(4)));
          setTotalProfitAr(p => Math.round(p + log.pnlAr));
        } else if (log.pnlUsd < 0) {
          setTotalLossUsd(l => Number((l + Math.abs(log.pnlUsd)).toFixed(4)));
          setTotalLossAr(l => Math.round(l + Math.abs(log.pnlAr)));
        }
      }
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : 'Erreur Robot Échange';
      // Ne jamais afficher "Order value exceeded lower limit" dans l'UI
      const msg = /lower limit|order value exceeded/i.test(rawMsg)
        ? 'Scanning arbitrage... Min 1$'
        : rawMsg;
      setStatusLabel(msg);
      if (
        msg.includes('Minimum Bybit') ||
        msg.includes('inférieur') ||
        msg.includes('Conversion interdite')
      ) {
        setEnabled(false);
        setMood('OFF');
        setStartError(msg);
      }
    } finally {
      tickBusyRef.current = false;
    }
  }, [
    sessionToken,
    enabled,
    arbitrageMode,
    arbitrageState,
    bybitUsdtBalance,
    watchedPairs,
    numericAmountUsdt,
    entryDropPct,
    exitGainPct,
    exchangeCount,
    position,
    sleepUntilMs,
    focusedSymbol,
    appendLiveLog
  ]);

  useEffect(() => {
    if (!enabled) return;
    void runTick();
    const interval = setInterval(() => {
      void runTick();
    }, arbitrageMode ? 2500 : 4500);
    return () => clearInterval(interval);
  }, [enabled, arbitrageMode, runTick]);

  // Live fallback Stop Loss -2% telemetry computed continuously from live ticker prices
  const computedOpenPositionTelemetry = useMemo<BotExchangeOpenPositionTelemetry | null>(() => {
    if (openPositionTelemetry) return openPositionTelemetry;
    const activeCoin = arbitrageMode
      ? arbitrageState.coinB || arbitrageState.coinA
      : position;
    if (!activeCoin || activeCoin.entryPrice <= 0) return null;
    const liveTicker = pairs.find(p => p.symbol === activeCoin.symbol);
    const curPrice = liveTicker?.price || activeCoin.entryPrice;
    const pnlPct = Number((((curPrice - activeCoin.entryPrice) / activeCoin.entryPrice) * 100).toFixed(2));
    return {
      symbol: activeCoin.symbol,
      sideLabel: arbitrageMode
        ? arbitrageState.coinB?.symbol === activeCoin.symbol
          ? 'B (+2%)'
          : 'A (-3%)'
        : 'SPOT',
      entryPrice: activeCoin.entryPrice,
      currentPrice: curPrice,
      stopLossPrice: Number((activeCoin.entryPrice * 0.98).toPrecision(8)),
      pnlPct,
      distanceToSlPct: Number(Math.max(0, pnlPct - -2).toFixed(2))
    };
  }, [openPositionTelemetry, arbitrageMode, arbitrageState, position, pairs]);

  const startRobot = useCallback(() => {
    setStartError(null);
    if (!bybitConnected || bybitUsdtBalance < MIN_BYBIT_USDT) {
      const msg = 'Solde Bybit réel insuffisant : minimum 1 USDT requis pour démarrer.';
      setStartError(msg);
      onNotify?.(msg);
      return;
    }
    if (exchangeCount >= MAX_EXCHANGES) {
      const msg = 'Limite 300/300 échanges atteinte.';
      setStartError(msg);
      onNotify?.(msg);
      return;
    }

    if (arbitrageMode) {
      // Zéro action humaine : force automatiquement minimum 1$ si le champ était inférieur à 1 USDT
      if (numericAmountUsdt < MIN_BYBIT_USDT) {
        setAmountArInput(String(Math.round(MIN_BYBIT_USDT * USD_TO_MGA)));
      }
      setSleepUntilMs(null);
      setEnabled(true);
      setMood('WATCHING');
      const startMsg = 'Scanning arbitrage FAST... Min 1$ | Stop Loss -2% ACTIVE';
      setStatusLabel(startMsg);
      appendLiveLog(startMsg, 'info');
      onNotify?.('Arbitrage FAST A→B démarré (Min 1$ · Stop Loss -2%)');
      return;
    }

    if (numericAmountUsdt < MIN_BYBIT_USDT) {
      const msg = `Montant trop faible (${numericAmountUsdt.toFixed(2)} USDT). Minimum Bybit : 1 USDT.`;
      setStartError(msg);
      onNotify?.(msg);
      return;
    }
    if (numericAmountUsdt > bybitUsdtBalance + 1e-6) {
      const msg = `Montant supérieur au solde Bybit réel (${bybitUsdtBalance.toFixed(2)} USDT).`;
      setStartError(msg);
      onNotify?.(msg);
      return;
    }
    if (watchedPairs.length === 0) {
      const msg = 'Sélectionnez au moins 1 paire Bybit à surveiller.';
      setStartError(msg);
      onNotify?.(msg);
      return;
    }
    setEnabled(true);
    setMood('WATCHING');
    setStatusLabel(`Regarde ${watchedPairs[0]}...`);
    onNotify?.('Robot Échange démarré (Spot uniquement)');
  }, [
    arbitrageMode,
    bybitConnected,
    bybitUsdtBalance,
    numericAmountUsdt,
    watchedPairs,
    exchangeCount,
    onNotify
  ]);

  const stopRobot = useCallback(() => {
    setEnabled(false);
    setMood('OFF');
    setStatusLabel(arbitrageMode ? 'Arbitrage A→B arrêté' : 'Robot Échange arrêté');
    onNotify?.(arbitrageMode ? 'Arbitrage A→B arrêté' : 'Robot Échange arrêté');
  }, [arbitrageMode, onNotify]);

  const clearHistory = useCallback(() => {
    setHistory([]);
    setExchangeCount(0);
    setTotalProfitUsd(0);
    setTotalProfitAr(0);
    setTotalLossUsd(0);
    setTotalLossAr(0);
    setArbitrageState(DEFAULT_ARBITRAGE_STATE);
    onNotify?.('Historique Robot Échange effacé');
  }, [onNotify]);

  return {
    pairs,
    pairsLoading,
    pairsSource,
    bybitConnected,
    bybitUsdtBalance,
    bybitCapitalAr,
    bybitError,
    arbitrageMode,
    setArbitrageMode,
    arbitrageState,
    arbitrageOpportunities,
    opportunitiesLoading,
    opportunitiesUpdatedAt,
    scannedPairsCount,
    eligibleMin1Count,
    watchedPairs,
    toggleWatchedPair,
    amountArInput,
    numericAmountAr,
    numericAmountUsdt,
    syncedPercent,
    activePercentPreset,
    applyPercentPreset,
    setAmountManualAr,
    entryDropPct,
    setEntryDropPct,
    exitGainPct,
    setExitGainPct,
    enabled,
    startRobot,
    stopRobot,
    startError,
    exchangeCount,
    maxExchanges: MAX_EXCHANGES,
    totalProfitUsd,
    totalProfitAr,
    totalLossUsd,
    totalLossAr,
    position,
    sleepUntilMs,
    countdownText,
    focusedSymbol,
    setFocusedSymbol,
    candles,
    mood,
    signalStrength,
    preparedCoin,
    watchedSignals,
    statusLabel,
    history,
    clearHistory,
    openPositionTelemetry: computedOpenPositionTelemetry,
    liveLogs,
    refreshMarket: () => {
      void fetchBalanceAndPairs();
      void fetchArbitrageOpportunities();
    }
  };
}
