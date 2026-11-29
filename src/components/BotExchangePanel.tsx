import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Check,
  History,
  Play,
  RefreshCw,
  Search,
  Square,
  Trash2,
  TrendingDown,
  TrendingUp
} from 'lucide-react';
import type { useBotExchangeEngine } from '../hooks/useBotExchangeEngine.ts';
import { BotExchangeAvatarScene } from './BotExchangeAvatarScene.tsx';

type BotExchangeEngineReturn = ReturnType<typeof useBotExchangeEngine>;

interface BotExchangePanelProps {
  engine: BotExchangeEngineReturn;
  formatCoinPrice: (price: number) => string;
}

const QUICK_PERCENTS = [10, 20, 30, 50, 100] as const;

export const BotExchangePanel: React.FC<BotExchangePanelProps> = ({
  engine,
  formatCoinPrice
}) => {
  const {
    pairs,
    pairsLoading,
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
    maxExchanges,
    totalProfitUsd,
    totalProfitAr,
    totalLossUsd,
    totalLossAr,
    position,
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
    openPositionTelemetry,
    liveLogs,
    refreshMarket
  } = engine;

  const [viewMode, setViewMode] = useState<'main' | 'history'>('main');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [entryDraft, setEntryDraft] = useState<string>(String(entryDropPct));
  const [exitDraft, setExitDraft] = useState<string>(String(exitGainPct));

  useEffect(() => {
    setEntryDraft(String(entryDropPct));
  }, [entryDropPct]);

  useEffect(() => {
    setExitDraft(String(exitGainPct));
  }, [exitGainPct]);

  const filteredPairs = useMemo(() => {
    const q = searchQuery.trim().toUpperCase();
    if (!q) return pairs;
    return pairs.filter(
      p => p.symbol.includes(q) || p.pair.includes(q)
    );
  }, [pairs, searchQuery]);

  const focusedTicker = useMemo(
    () => pairs.find(p => p.symbol === focusedSymbol),
    [pairs, focusedSymbol]
  );

  const liveFocusedPrice =
    candles[candles.length - 1]?.close ?? focusedTicker?.price ?? position?.entryPrice ?? 0;

  const candleLow = candles.length
    ? Math.min(...candles.map(c => c.low))
    : Math.max(1e-12, liveFocusedPrice * 0.985);
  const candleHigh = candles.length
    ? Math.max(...candles.map(c => c.high))
    : Math.max(1e-12, liveFocusedPrice * 1.015);
  const candleRange = Math.max(
    candleHigh - candleLow,
    Math.max(1e-12, liveFocusedPrice * 0.002)
  );

  const canStart = arbitrageMode
    ? bybitConnected && bybitUsdtBalance >= 1 && exchangeCount < maxExchanges
    : bybitConnected &&
      bybitUsdtBalance >= 1 &&
      numericAmountUsdt >= 1 &&
      numericAmountUsdt <= bybitUsdtBalance + 1e-6 &&
      watchedPairs.length > 0 &&
      exchangeCount < maxExchanges;

  if (viewMode === 'history') {
    return (
      <div className="space-y-3 text-xs">
        <div className="flex items-center justify-between gap-2 pb-2 border-b border-[#8B5CF6]/35">
          <button
            type="button"
            onClick={() => setViewMode('main')}
            className="min-h-[44px] px-3.5 py-2 rounded-xl bg-[#23154D] border border-[#8B5CF6]/50 text-white font-black text-xs flex items-center gap-1.5"
          >
            <ArrowLeft className="w-4 h-4" />
            <span>Retour</span>
          </button>
          <span className="font-black text-sm text-white truncate">
            Historique Robot Échange ({history.length})
          </span>
          <button
            type="button"
            onClick={clearHistory}
            disabled={history.length === 0}
            className="min-h-[44px] px-3.5 py-2 rounded-xl bg-rose-600/85 hover:bg-rose-600 text-white font-black text-xs flex items-center gap-1.5 disabled:opacity-40"
          >
            <Trash2 className="w-4 h-4" />
            <span>Effacer</span>
          </button>
        </div>

        <div className="grid grid-cols-3 gap-2">
          <div className="p-2.5 rounded-xl bg-[#150D2E] border border-[#8B5CF6]/35">
            <span className="text-[10px] text-purple-300 block">Échanges faits</span>
            <span className="font-mono-num font-black text-white text-xs">
              {exchangeCount} / {maxExchanges}
            </span>
          </div>
          <div className="p-2.5 rounded-xl bg-[#150D2E] border border-emerald-500/35">
            <span className="text-[10px] text-purple-300 block">Profit</span>
            <span className="font-mono-num font-black text-emerald-400 text-xs block">
              +${totalProfitUsd.toFixed(2)}
            </span>
            <span className="font-mono-num text-[10px] text-emerald-300">
              +{totalProfitAr.toLocaleString('fr-FR')} Ar
            </span>
          </div>
          <div className="p-2.5 rounded-xl bg-[#150D2E] border border-rose-500/35">
            <span className="text-[10px] text-purple-300 block">Perte</span>
            <span className="font-mono-num font-black text-rose-400 text-xs block">
              -${totalLossUsd.toFixed(2)}
            </span>
            <span className="font-mono-num text-[10px] text-rose-300">
              -{totalLossAr.toLocaleString('fr-FR')} Ar
            </span>
          </div>
        </div>

        {history.length === 0 ? (
          <div className="p-6 rounded-2xl bg-[#150D2E] border border-purple-500/25 text-center text-purple-300">
            Aucun échange enregistré pour le moment.
          </div>
        ) : (
          <div className="space-y-2 max-h-[420px] overflow-y-auto pr-0.5">
            {history.map(item => {
              const isGain = item.pnlUsd >= 0;
              const isStopLoss = item.actionType === 'STOP_LOSS';
              const dt = new Date(item.timestamp);
              return (
                <div
                  key={item.id}
                  className={`p-3 rounded-xl space-y-1.5 border ${
                    isStopLoss
                      ? 'bg-rose-950/40 border-rose-500/70'
                      : 'bg-[#150D2E] border-[#8B5CF6]/35'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 min-w-0">
                      {isStopLoss && (
                        <span className="px-1.5 py-0.5 rounded bg-rose-600 text-white font-black text-[9px] shrink-0">
                          STOP LOSS -2%
                        </span>
                      )}
                      <span className="font-black text-white text-xs truncate">
                        {item.actionType === 'BUY'
                          ? `BUY ${item.buyCoin}`
                          : `${item.buyCoin} → ${item.exchangeCoin}`}
                      </span>
                    </div>
                    <span className="text-[10px] font-mono-num text-purple-300 shrink-0">
                      {dt.toLocaleDateString('fr-FR')} ·{' '}
                      {dt.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
                    </span>
                  </div>
                  <div className="flex items-center justify-between text-[11px] font-mono-num text-purple-200">
                    <span>
                      Entrée : ${formatCoinPrice(item.entryPrice)}
                      {item.exitPrice ? ` · Sortie : $${formatCoinPrice(item.exitPrice)}` : ''}
                    </span>
                    <span className={`font-black ${isGain ? 'text-emerald-400' : 'text-rose-400'}`}>
                      {item.actionType === 'BUY'
                        ? `${item.amountUsdt.toFixed(2)} USDT`
                        : `${isGain ? '+' : ''}$${item.pnlUsd.toFixed(4)} (${isGain ? '+' : ''}${item.pnlAr.toLocaleString('fr-FR')} Ar)`}
                    </span>
                  </div>
                  <div className={`text-[10px] ${isStopLoss ? 'text-rose-200 font-bold' : 'text-purple-300/85'}`}>
                    {item.note}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-3.5 text-xs">
      {/* HEADER */}
      <div className="flex items-center justify-between gap-2 pb-1 border-b border-[#8B5CF6]/35">
        <div className="min-w-0">
          <span className="font-black text-sm text-white block truncate">
            2. ROBOT ÉCHANGE (Spot Bybit)
          </span>
          <span className="text-[10px] text-purple-300 block truncate">
            {arbitrageMode
              ? 'Arbitrage A→B 100% Auto · Min 1$ · Prix & Carnet Bybit réels'
              : 'Spot uniquement (Conversion interdite) · Signal FORT requis · Stop Loss -2%'}
          </span>
        </div>
        <button
          type="button"
          onClick={() => setViewMode('history')}
          className="min-h-[40px] px-3 py-1.5 rounded-xl bg-[#23154D] border border-[#8B5CF6]/55 text-white font-black text-[11px] flex items-center gap-1.5 shrink-0"
        >
          <History className="w-3.5 h-3.5 text-emerald-400" />
          <span>Historique ({history.length})</span>
        </button>
      </div>

      {/* ALWAYS VISIBLE STOP LOSS -2% BADGE */}
      <div className="px-3 py-2 rounded-xl bg-rose-600/20 border-2 border-rose-500 flex items-center justify-between gap-2 shadow-[0_0_12px_rgba(244,63,94,0.22)]">
        <div className="flex items-center gap-2 min-w-0">
          <span className="w-2.5 h-2.5 rounded-sm bg-rose-500 animate-pulse shrink-0" />
          <span className="font-mono-num font-black text-xs text-rose-100 tracking-wide truncate">
            STOP LOSS: -2% | ACTIVE
          </span>
        </div>
        <span className="font-mono-num text-[10px] font-bold text-rose-200 shrink-0">
          SORTIE USDT IMMÉDIATE
        </span>
      </div>

      {/* MODE SELECTOR : ARBITRAGE AUTO A->B vs SPOT ÉCHANGE PAIRES */}
      <div className="grid grid-cols-2 gap-1.5 p-1 rounded-xl bg-[#100926] border border-[#8B5CF6]/40">
        <button
          type="button"
          disabled={enabled}
          onClick={() => setArbitrageMode(true)}
          className={`min-h-[38px] px-2.5 py-1.5 rounded-lg font-black text-[11px] transition disabled:opacity-70 ${
            arbitrageMode
              ? 'bg-gradient-to-r from-emerald-600 to-[#7C3AED] text-white shadow'
              : 'text-purple-300 hover:text-white'
          }`}
        >
          Arbitrage Auto A→B (Min 1$)
        </button>
        <button
          type="button"
          disabled={enabled}
          onClick={() => setArbitrageMode(false)}
          className={`min-h-[38px] px-2.5 py-1.5 rounded-lg font-black text-[11px] transition disabled:opacity-70 ${
            !arbitrageMode
              ? 'bg-[#7C3AED] text-white shadow'
              : 'text-purple-300 hover:text-white'
          }`}
        >
          Spot Échange (Paires)
        </button>
      </div>

      {/* ARBITRAGE A -> B LIVE SUMMARY CARD */}
      {arbitrageMode && (
        <div className="p-3 rounded-2xl bg-[#150D2E] border border-emerald-500/40 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <span className="font-black text-[11px] text-emerald-300">
              ARBITRAGE A (-3%) → B (+2%) · AUTO SCAN 100%
            </span>
            <span className="font-mono-num font-black text-[11px] px-2 py-0.5 rounded-md bg-emerald-500/20 border border-emerald-400/50 text-emerald-300">
              Loop #{arbitrageState.loopCount}
            </span>
          </div>
          <div className="grid grid-cols-3 gap-1.5 text-[10px]">
            <div className="p-2 rounded-xl bg-[#100926] border border-purple-500/30">
              <span className="text-purple-300 block">Coin A (-3%)</span>
              <span className="font-mono-num font-black text-white text-xs">
                {arbitrageState.coinA ? `${arbitrageState.coinA.symbol}` : 'Auto scan'}
              </span>
            </div>
            <div className="p-2 rounded-xl bg-[#100926] border border-purple-500/30">
              <span className="text-purple-300 block">Coin B (+2%)</span>
              <span className="font-mono-num font-black text-emerald-300 text-xs">
                {arbitrageState.coinB ? `${arbitrageState.coinB.symbol}` : 'Auto scan'}
              </span>
            </div>
            <div className="p-2 rounded-xl bg-[#100926] border border-purple-500/30">
              <span className="text-purple-300 block">Profit net Spot</span>
              <span className="font-mono-num font-black text-amber-300 text-xs">
                {arbitrageState.spreadNetPct > 0
                  ? `+${arbitrageState.spreadNetPct.toFixed(2)}%`
                  : '> 1.00%'}
              </span>
            </div>
          </div>
          <div className="px-2.5 py-1.5 rounded-xl bg-emerald-500/15 border border-emerald-400/50 text-[10px] font-black text-emerald-200 flex items-center justify-between gap-2">
            <span>Using SPOT, not Convert - Fee 0.10%, Spread 0.05%</span>
            <span className="font-mono-num text-[9px] text-emerald-300 shrink-0">Max 0.30%</span>
          </div>
          <p className="text-[10px] text-purple-200/90">
            Scan rapide 2-3s · Ordres SPOT Market &lt;1s · Rejette spread &gt; 0.30% · Boucle continue si profit net ≥ 0.50%.
          </p>

          {/* LIVE ARBITRAGE LOGS */}
          {liveLogs.length > 0 && (
            <div className="p-2 rounded-xl bg-[#0B061B] border border-purple-500/30 space-y-1 max-h-28 overflow-y-auto">
              <div className="text-[9px] font-black uppercase tracking-wider text-purple-300">
                Journal en direct
              </div>
              {liveLogs.slice(0, 8).map(log => (
                <div
                  key={log.id}
                  className={`text-[10px] font-mono-num leading-snug flex items-start justify-between gap-2 ${
                    log.level === 'sl'
                      ? 'text-rose-300 font-black'
                      : log.level === 'warn'
                      ? 'text-amber-300'
                      : log.level === 'success'
                      ? 'text-emerald-300 font-bold'
                      : 'text-purple-200'
                  }`}
                >
                  <span className="truncate">{log.message}</span>
                  <span className="text-[9px] text-purple-400 shrink-0">
                    {new Date(log.timestamp).toLocaleTimeString('fr-FR', {
                      hour: '2-digit',
                      minute: '2-digit',
                      second: '2-digit'
                    })}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* 1. SOLDE BYBIT RÉEL + INVESTISSEMENT SYNCHRONISÉ */}
      <div className="p-3.5 rounded-2xl bg-[#150D2E] border-2 border-[#8B5CF6]/55 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div>
            <span className="text-[11px] font-bold text-purple-300 block">
              Solde Bybit Réel
            </span>
            <span className="font-mono-num font-black text-lg text-white">
              {bybitCapitalAr.toLocaleString('fr-FR')} Ar
            </span>
            <span
              className={`font-mono-num text-[11px] font-bold block ${
                bybitConnected ? 'text-emerald-300' : 'text-rose-400'
              }`}
            >
              {bybitConnected
                ? `Bybit: Connecté - ${bybitUsdtBalance.toFixed(2)} USDT`
                : `Bybit: Déconnecté${bybitError ? ` · ${bybitError}` : ''}`}
            </span>
          </div>
          <button
            type="button"
            onClick={() => void refreshMarket()}
            className="min-h-[44px] min-w-[44px] px-3 rounded-xl bg-[#23154D] border border-[#8B5CF6]/45 text-purple-200 hover:text-white flex items-center justify-center"
            title="Actualiser solde et prix Bybit"
          >
            <RefreshCw className="w-4 h-4" />
          </button>
        </div>

        {/* CHOIX RAPIDE % */}
        <div className="space-y-1.5">
          <div className="flex items-center justify-between text-[11px]">
            <span className="font-bold text-purple-300">Choix rapide (% du solde)</span>
            <span className="font-mono-num font-black text-emerald-300">
              {syncedPercent}% utilisé
            </span>
          </div>
          <div className="grid grid-cols-5 gap-1.5">
            {QUICK_PERCENTS.map(pct => {
              const active = activePercentPreset === pct;
              return (
                <button
                  key={pct}
                  type="button"
                  onClick={() => applyPercentPreset(pct)}
                  className={`min-h-[44px] rounded-xl border font-mono-num font-black text-xs transition ${
                    active
                      ? 'bg-[#7C3AED] border-emerald-400 text-white shadow-[0_0_10px_rgba(16,185,129,0.25)]'
                      : 'bg-[#100926] border-purple-500/35 text-purple-200 hover:border-[#8B5CF6]'
                  }`}
                >
                  {pct}%
                </button>
              );
            })}
          </div>
        </div>

        {/* MONTANT MANUEL SYNCHRONISÉ DANS LES DEUX SENS */}
        <div className="space-y-1">
          <div className="flex items-center justify-between text-[11px]">
            <label htmlFor="bot-exchange-amount-ar" className="font-bold text-purple-300">
              Montant à utiliser (Ar) · Min Bybit : 1 USDT
            </label>
            <span className="font-mono-num text-[11px] font-bold text-emerald-300">
              ≈ {numericAmountUsdt.toFixed(2)} USDT
            </span>
          </div>
          <input
            id="bot-exchange-amount-ar"
            type="text"
            inputMode="numeric"
            value={amountArInput}
            onChange={e => setAmountManualAr(e.target.value)}
            placeholder="Ex: 4000"
            className="w-full min-h-[44px] px-3.5 py-2.5 rounded-xl bg-[#100926] border-2 border-[#8B5CF6]/45 text-white font-mono-num font-black text-sm focus:outline-none focus:border-emerald-400"
          />
          {!arbitrageMode && numericAmountUsdt < 1 && (
            <p className="text-[11px] font-bold text-amber-300 pt-0.5">
              Minimum Bybit : 1 USDT requis pour démarrer ({Math.ceil(4750).toLocaleString('fr-FR')} Ar).
            </p>
          )}
          {arbitrageMode && (
            <p className="text-[11px] font-bold text-emerald-300 pt-0.5">
              Minimum 1$ automatique : fonctionne dès 1.00 USDT (ex: 1.04 USDT → trade 1.00 USDT).
            </p>
          )}
        </div>
      </div>

      {/* 2. AU-DESSUS DE LA BOUGIE : COMPTEUR 300 MAX + PROFIT USD/AR + PERTE + PARAMÈTRES ÉDITABLES */}
      <div className="p-3.5 rounded-2xl bg-[#150D2E] border border-[#8B5CF6]/50 space-y-3">
        <div className="grid grid-cols-3 gap-2">
          <div className="p-2 rounded-xl bg-[#100926] border border-purple-500/30">
            <span className="text-[10px] text-purple-300 block">Échanges</span>
            <span className="font-mono-num font-black text-white text-sm">
              {exchangeCount} / {maxExchanges}
            </span>
          </div>
          <div className="p-2 rounded-xl bg-[#100926] border border-emerald-500/35">
            <span className="text-[10px] text-purple-300 block">Profit</span>
            <span className="font-mono-num font-black text-emerald-400 text-xs block">
              +${totalProfitUsd.toFixed(2)}
            </span>
            <span className="font-mono-num text-[10px] text-emerald-300">
              +{totalProfitAr.toLocaleString('fr-FR')} Ar
            </span>
          </div>
          <div className="p-2 rounded-xl bg-[#100926] border border-rose-500/35">
            <span className="text-[10px] text-purple-300 block">Perte</span>
            <span className="font-mono-num font-black text-rose-400 text-xs block">
              -${totalLossUsd.toFixed(2)}
            </span>
            <span className="font-mono-num text-[10px] text-rose-300">
              -{totalLossAr.toLocaleString('fr-FR')} Ar
            </span>
          </div>
        </div>

        {/* PARAMÈTRES DIRECTEMENT AU-DESSUS DE LA BOUGIE */}
        <div className="grid grid-cols-2 gap-2">
          <div>
            <label
              htmlFor="bot-exchange-entry-pct"
              className="text-[10px] font-bold text-purple-300 block mb-1"
            >
              Entrée Buy (% baisse)
            </label>
            <div className="flex items-center rounded-xl bg-[#100926] border border-[#8B5CF6]/45 px-2.5">
              <input
                id="bot-exchange-entry-pct"
                type="number"
                step="0.5"
                value={entryDraft}
                onChange={e => {
                  const val = e.target.value;
                  setEntryDraft(val);
                  const n = Number(val);
                  if (Number.isFinite(n) && n !== 0) {
                    setEntryDropPct(-Math.min(25, Math.max(0.2, Math.abs(n))));
                  }
                }}
                className="w-full min-h-[40px] bg-transparent text-white font-mono-num font-black text-xs focus:outline-none"
              />
              <span className="text-purple-300 font-bold text-xs">%</span>
            </div>
          </div>

          <div>
            <label
              htmlFor="bot-exchange-exit-pct"
              className="text-[10px] font-bold text-purple-300 block mb-1"
            >
              Échange / Sortie (% gain)
            </label>
            <div className="flex items-center rounded-xl bg-[#100926] border border-[#8B5CF6]/45 px-2.5">
              <input
                id="bot-exchange-exit-pct"
                type="number"
                step="0.5"
                value={exitDraft}
                onChange={e => {
                  const val = e.target.value;
                  setExitDraft(val);
                  const n = Number(val);
                  if (Number.isFinite(n) && n > 0) {
                    setExitGainPct(Math.min(30, Math.max(0.2, Math.abs(n))));
                  }
                }}
                className="w-full min-h-[40px] bg-transparent text-emerald-300 font-mono-num font-black text-xs focus:outline-none"
              />
              <span className="text-emerald-300 font-bold text-xs">%</span>
            </div>
          </div>
        </div>

        {/* BOUGIE EN DIRECT + FORCE DU SIGNAL */}
        <div className="p-2.5 rounded-xl bg-[#100926] border border-purple-500/30 space-y-2">
          <div className="flex items-center justify-between gap-2 text-[11px]">
            <span className="font-black text-white truncate">
              Bougie Spot · {focusedSymbol}/USDT
            </span>
            <div className="flex items-center gap-1.5 shrink-0">
              <span
                className={`px-2 py-0.5 rounded-md font-black text-[10px] border ${
                  signalStrength === 'FORT'
                    ? 'bg-emerald-500/20 border-emerald-400 text-emerald-300'
                    : signalStrength === 'MOYEN'
                    ? 'bg-amber-500/20 border-amber-400 text-amber-300'
                    : 'bg-rose-500/20 border-rose-400 text-rose-300'
                }`}
              >
                Signal : {signalStrength}
              </span>
              <span className="font-mono-num font-black text-emerald-300">
                ${formatCoinPrice(liveFocusedPrice)}
              </span>
            </div>
          </div>

          <div className="flex items-center justify-between text-[10px] text-purple-300 px-0.5 gap-2">
            <span className="truncate">
              {!arbitrageMode ? (
                <strong className="text-emerald-300">
                  Using SPOT, not Convert - Fee 0.10%, Spread 0.05%
                </strong>
              ) : (
                <>
                  Mode : <strong className="text-emerald-300">SPOT BYBIT</strong> ·{' '}
                  <span className="text-rose-300">Conversion interdite</span>
                </>
              )}
            </span>
            <span className="shrink-0">
              {preparedCoin ? (
                <strong className="text-emerald-300">
                  Prêt : {preparedCoin.symbol} ({preparedCoin.signalStrength})
                </strong>
              ) : (
                'Trade sur FORT uniquement'
              )}
            </span>
          </div>

          <div className="w-full h-36 bg-[#0B061B] rounded-lg border border-purple-500/20 p-1.5">
            {candles.length === 0 ? (
              <div className="w-full h-full flex items-center justify-center text-[11px] text-purple-300">
                Chargement des bougies Bybit Spot...
              </div>
            ) : (
              <svg viewBox="0 0 320 110" className="w-full h-full">
                {position && position.symbol === focusedSymbol && (
                  <line
                    x1="0"
                    x2="320"
                    y1={Math.max(
                      4,
                      Math.min(
                        106,
                        102 - ((position.entryPrice - candleLow) / candleRange) * 94
                      )
                    )}
                    y2={Math.max(
                      4,
                      Math.min(
                        106,
                        102 - ((position.entryPrice - candleLow) / candleRange) * 94
                      )
                    )}
                    stroke="#FBBF24"
                    strokeDasharray="3 3"
                    strokeWidth="1"
                  />
                )}
                {candles.slice(-32).map((c, idx, arr) => {
                  const slotW = 310 / Math.max(1, arr.length);
                  const xCenter = 5 + idx * slotW + slotW / 2;
                  const bodyW = Math.max(3, slotW * 0.62);
                  const isUp = c.close >= c.open;
                  const color = isUp ? '#10B981' : '#F43F5E';
                  const yHigh = 102 - ((c.high - candleLow) / candleRange) * 94;
                  const yLow = 102 - ((c.low - candleLow) / candleRange) * 94;
                  const yOpen = 102 - ((c.open - candleLow) / candleRange) * 94;
                  const yClose = 102 - ((c.close - candleLow) / candleRange) * 94;
                  const bodyTop = Math.min(yOpen, yClose);
                  const bodyH = Math.max(2, Math.abs(yOpen - yClose));
                  return (
                    <g key={c.time + '-' + idx}>
                      <line
                        x1={xCenter}
                        x2={xCenter}
                        y1={yHigh}
                        y2={yLow}
                        stroke={color}
                        strokeWidth="1.2"
                      />
                      <rect
                        x={xCenter - bodyW / 2}
                        y={bodyTop}
                        width={bodyW}
                        height={bodyH}
                        rx="1"
                        fill={color}
                      />
                    </g>
                  );
                })}
              </svg>
            )}
          </div>

          {openPositionTelemetry && (
            <div className="p-2.5 rounded-xl bg-[#150D2E] border border-rose-500/45 space-y-2">
              <div className="flex items-center justify-between gap-2 text-[10px] font-mono-num">
                <span className="font-black text-white">
                  Trade ouvert : {openPositionTelemetry.symbol}/USDT ({openPositionTelemetry.sideLabel})
                </span>
                <span
                  className={`font-black ${
                    openPositionTelemetry.pnlPct >= 0 ? 'text-emerald-300' : 'text-rose-300'
                  }`}
                >
                  {openPositionTelemetry.pnlPct >= 0 ? '+' : ''}
                  {openPositionTelemetry.pnlPct.toFixed(2)}%
                </span>
              </div>
              <div className="text-[10px] font-mono-num text-purple-100 leading-relaxed break-words">
                Entry: ${formatCoinPrice(openPositionTelemetry.entryPrice)} | Current: $
                {formatCoinPrice(openPositionTelemetry.currentPrice)} | Stop Loss: -2% at price $
                {formatCoinPrice(openPositionTelemetry.stopLossPrice)} | Distance to SL:{' '}
                <strong
                  className={
                    openPositionTelemetry.distanceToSlPct <= 0.6
                      ? 'text-rose-400'
                      : 'text-emerald-300'
                  }
                >
                  {openPositionTelemetry.distanceToSlPct.toFixed(2)}%
                </strong>
              </div>
              {/* Progress bar: Green to Red showing how close price is to -2% Stop Loss */}
              <div className="space-y-1">
                <div className="relative h-2.5 w-full rounded bg-gradient-to-r from-emerald-500 via-amber-400 to-rose-600 overflow-hidden">
                  <div
                    className="absolute top-0 bottom-0 w-1.5 bg-white shadow-[0_0_6px_#ffffff] rounded-sm -translate-x-1/2 transition-all duration-300"
                    style={{
                      left: `${Math.min(
                        98,
                        Math.max(2, ((2 - openPositionTelemetry.pnlPct) / 4) * 100)
                      )}%`
                    }}
                  />
                </div>
                <div className="flex items-center justify-between text-[9px] font-mono-num">
                  <span className="text-emerald-300">+2.0% SAFE</span>
                  <span className="text-amber-300">0.0%</span>
                  <span className="text-rose-400 font-black">-2.0% STOP LOSS</span>
                </div>
              </div>
            </div>
          )}

          {position && !openPositionTelemetry && (
            <div className="flex items-center justify-between text-[10px] font-mono-num text-amber-300 px-1">
              <span>Position active : {position.symbol}/USDT @ ${formatCoinPrice(position.entryPrice)}</span>
              <span>{position.amountUsdt.toFixed(2)} USDT</span>
            </div>
          )}
        </div>

        {/* 3. ANIMATION SOUS LA BOUGIE */}
        <BotExchangeAvatarScene
          mood={mood}
          activeSymbol={position?.symbol || focusedSymbol}
          statusLabel={statusLabel}
          countdownText={countdownText}
        />

        {startError && (
          <div className="p-2.5 rounded-xl bg-rose-500/20 border border-rose-500/45 text-rose-200 text-[11px] font-bold">
            {startError}
          </div>
        )}

        {/* BOUTON DÉMARRER / ARRÊTER */}
        <button
          type="button"
          onClick={enabled ? stopRobot : startRobot}
          disabled={!enabled && !canStart}
          className={`w-full min-h-[48px] py-3 rounded-xl font-black text-xs shadow flex items-center justify-center gap-2 transition active:scale-[0.98] ${
            enabled
              ? 'bg-rose-600 hover:bg-rose-500 text-white'
              : 'bg-gradient-to-r from-emerald-600 to-[#7C3AED] text-white disabled:opacity-45 disabled:cursor-not-allowed'
          }`}
        >
          {enabled ? <Square className="w-4 h-4" /> : <Play className="w-4 h-4" />}
          <span>
            {enabled
              ? arbitrageMode
                ? 'ARRÊTER ARBITRAGE A→B'
                : 'ARRÊTER ROBOT ÉCHANGE'
              : arbitrageMode
              ? 'DÉMARRER ARBITRAGE A→B (AUTO)'
              : 'DÉMARRER ROBOT ÉCHANGE'}
          </span>
        </button>
      </div>

      {/* SECTION OPPORTUNITÉS EN COURS (TEMPS RÉEL A: -3% -> B: +2% & PROFIT NET APRÈS FRAIS) */}
      {arbitrageMode && (
        <div className="p-3.5 rounded-2xl bg-[#150D2E] border-2 border-emerald-500/45 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <span className="w-2 h-2 rounded-sm bg-emerald-400 animate-pulse shrink-0" />
                <span className="font-black text-white text-xs tracking-wide uppercase truncate">
                  Opportunités en cours
                </span>
              </div>
              <span className="text-[10px] text-purple-300 block mt-0.5">
                {eligibleMin1Count > 0
                  ? `${eligibleMin1Count} paires éligibles (Min 1$) sur ${scannedPairsCount} paires Bybit`
                  : 'Scan Bybit Spot réel (Ticker + Carnet + Volume)'}
              </span>
            </div>
            <div className="text-right shrink-0">
              <span className="font-mono-num font-black text-[10px] text-emerald-300 block">
                {arbitrageOpportunities.filter(o => o.quality === 'FORT').length} PRÊT(S)
              </span>
              {opportunitiesUpdatedAt && (
                <span className="font-mono-num text-[9px] text-purple-300/80 block">
                  {new Date(opportunitiesUpdatedAt).toLocaleTimeString('fr-FR', {
                    hour: '2-digit',
                    minute: '2-digit',
                    second: '2-digit'
                  })}
                </span>
              )}
            </div>
          </div>

          {opportunitiesLoading && arbitrageOpportunities.length === 0 ? (
            <div className="p-4 rounded-xl bg-[#100926] border border-purple-500/30 text-center text-[11px] text-purple-200">
              Scan temps réel des opportunités A ({entryDropPct}%) → B (+{exitGainPct}%)...
            </div>
          ) : arbitrageOpportunities.length === 0 ? (
            <div className="p-4 rounded-xl bg-[#100926] border border-purple-500/30 text-center text-[11px] text-purple-200 space-y-1">
              <span className="font-bold text-white block">
                Aucune paire confirmée pour le moment
              </span>
              <span className="text-[10px] text-purple-300 block">
                Le robot surveille en continu les baisses A ≤ {entryDropPct}% et hausses B ≥ +{exitGainPct}% (Min 1$).
              </span>
            </div>
          ) : (
            <div className="space-y-2.5">
              {arbitrageOpportunities.map(opp => {
                const targetDropAbs = Math.max(0.5, Math.abs(entryDropPct));
                const targetGainAbs = Math.max(0.5, Math.abs(exitGainPct));
                const progressA = Math.min(
                  100,
                  Math.max(8, Math.round((Math.abs(Math.min(0, opp.coinA.dropPct)) / targetDropAbs) * 100))
                );
                const progressB = Math.min(
                  100,
                  Math.max(8, Math.round((Math.max(0, opp.coinB.gainPct) / targetGainAbs) * 100))
                );
                const isProfitPositive = opp.netSpreadPct > 0;
                const cardBorder = opp.isActivePair
                  ? 'border-emerald-400 bg-[#1B1040] shadow-[0_0_16px_rgba(16,185,129,0.2)]'
                  : opp.quality === 'FORT'
                  ? 'border-emerald-500/60 bg-[#100926]'
                  : opp.quality === 'MOYEN'
                  ? 'border-amber-400/50 bg-[#100926]'
                  : 'border-purple-500/30 bg-[#100926]';

                const statusBadgeStyle = opp.isActivePair
                  ? 'bg-emerald-500 text-slate-950 border-emerald-300'
                  : opp.quality === 'FORT'
                  ? 'bg-emerald-500/20 text-emerald-300 border-emerald-400/60'
                  : opp.quality === 'MOYEN'
                  ? 'bg-amber-500/20 text-amber-300 border-amber-400/60'
                  : 'bg-purple-500/20 text-purple-200 border-purple-400/40';

                const statusBadgeText = opp.isActivePair
                  ? 'EN COURS'
                  : opp.quality === 'FORT'
                  ? 'SIGNAL FORT'
                  : opp.quality === 'MOYEN'
                  ? 'APPROCHE'
                  : 'VEILLE';

                return (
                  <button
                    key={opp.id}
                    type="button"
                    onClick={() => setFocusedSymbol(opp.coinB.symbol)}
                    className={`w-full text-left p-3 rounded-xl border transition hover:border-emerald-400/80 space-y-2.5 ${cardBorder}`}
                  >
                    {/* Top row: Pair header + status badge + net profit */}
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span className={`px-1.5 py-0.5 rounded text-[9px] font-black border shrink-0 ${statusBadgeStyle}`}>
                          {statusBadgeText}
                        </span>
                        <span className="font-mono-num font-black text-white text-xs truncate">
                          {opp.coinA.symbol} → {opp.coinB.symbol}
                        </span>
                      </div>
                      <div className="text-right shrink-0">
                        <span
                          className={`font-mono-num font-black text-xs block ${
                            isProfitPositive ? 'text-emerald-400' : 'text-rose-400'
                          }`}
                        >
                          {isProfitPositive ? '+' : ''}
                          {opp.netSpreadPct.toFixed(2)}% net
                        </span>
                      </div>
                    </div>

                    {/* Middle row: Coin A (-3%) -> Coin B (+2%) visual progress bars */}
                    <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-2">
                      {/* Coin A */}
                      <div className="p-2 rounded-lg bg-[#160D33] border border-rose-500/30 space-y-1">
                        <div className="flex items-center justify-between gap-1">
                          <span className="flex items-center gap-1 font-black text-[11px] text-white">
                            <TrendingDown className="w-3 h-3 text-rose-400 shrink-0" />
                            <span>A: {opp.coinA.symbol}</span>
                          </span>
                          <span
                            className={`font-mono-num font-black text-[11px] ${
                              opp.coinA.isReady ? 'text-emerald-300' : 'text-rose-300'
                            }`}
                          >
                            {opp.coinA.dropPct.toFixed(2)}%
                          </span>
                        </div>
                        <div className="h-1.5 w-full rounded bg-[#0B061B] overflow-hidden">
                          <div
                            className={`h-full transition-all ${
                              opp.coinA.isReady ? 'bg-emerald-400' : 'bg-rose-400'
                            }`}
                            style={{ width: `${progressA}%` }}
                          />
                        </div>
                        <div className="flex items-center justify-between text-[9px] font-mono-num text-purple-300">
                          <span>Cible {entryDropPct}%</span>
                          <span>${formatCoinPrice(opp.coinA.price)}</span>
                        </div>
                      </div>

                      {/* Arrow connector */}
                      <div className="flex flex-col items-center justify-center gap-0.5 px-0.5">
                        <ArrowRight
                          className={`w-4 h-4 ${
                            opp.quality === 'FORT' || opp.isActivePair
                              ? 'text-emerald-400'
                              : 'text-purple-300'
                          }`}
                        />
                        <span className="text-[8px] font-mono-num font-black text-emerald-300">
                          {opp.usesDirectPair ? 'SPOT A/B' : 'SPOT'}
                        </span>
                      </div>

                      {/* Coin B */}
                      <div className="p-2 rounded-lg bg-[#160D33] border border-emerald-500/30 space-y-1">
                        <div className="flex items-center justify-between gap-1">
                          <span className="flex items-center gap-1 font-black text-[11px] text-white">
                            <TrendingUp className="w-3 h-3 text-emerald-400 shrink-0" />
                            <span>B: {opp.coinB.symbol}</span>
                          </span>
                          <span
                            className={`font-mono-num font-black text-[11px] ${
                              opp.coinB.isReady ? 'text-emerald-300' : 'text-amber-300'
                            }`}
                          >
                            +{opp.coinB.gainPct.toFixed(2)}%
                          </span>
                        </div>
                        <div className="h-1.5 w-full rounded bg-[#0B061B] overflow-hidden">
                          <div
                            className={`h-full transition-all ${
                              opp.coinB.isReady ? 'bg-emerald-400' : 'bg-amber-400'
                            }`}
                            style={{ width: `${progressB}%` }}
                          />
                        </div>
                        <div className="flex items-center justify-between text-[9px] font-mono-num text-purple-300">
                          <span>Cible +{exitGainPct}%</span>
                          <span>${formatCoinPrice(opp.coinB.price)}</span>
                        </div>
                      </div>
                    </div>

                    {/* Footer row: Profit net estimé après frais Spot + Spread réel */}
                    <div className="flex items-center justify-between gap-2 pt-1 border-t border-purple-500/20 text-[10px]">
                      <span className="text-purple-300 truncate">
                        {opp.usesDirectPair ? 'Spot Direct A/B (0.10%)' : 'Spot 0.10%×2'} · Spread{' '}
                        {(opp.totalSpreadPct ?? opp.coinA.spreadPct + opp.coinB.spreadPct).toFixed(2)}%
                      </span>
                      <span className="font-mono-num font-black text-emerald-300 shrink-0">
                        Profit estimé : {opp.estimatedNetProfitUsd >= 0 ? '+' : ''}$
                        {opp.estimatedNetProfitUsd.toFixed(3)} ({opp.estimatedNetProfitAr >= 0 ? '+' : ''}
                        {opp.estimatedNetProfitAr.toLocaleString('fr-FR')} Ar)
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* 4. RECHERCHE + LISTE DE TOUTES LES PAIRES BYBIT (MULTI-SÉLECTION) */}
      <div className="p-3.5 rounded-2xl bg-[#150D2E] border border-[#8B5CF6]/45 space-y-2.5">
        <div className="flex items-center justify-between">
          <span className="font-black text-white text-xs">
            Paires Bybit Spot ({pairs.length}) · Surveillées : {watchedPairs.length}
          </span>
          <span className="text-[10px] text-purple-300">Choix multiple</span>
        </div>

        {/* BARRE DE RECHERCHE */}
        <div className="relative">
          <Search className="w-4 h-4 text-purple-300 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={searchQuery}
            onChange={e => setSearchQuery(e.target.value)}
            placeholder="Rechercher une coin / paire (PEPE, DOGE, SOL...)"
            className="w-full min-h-[44px] pl-9 pr-3 py-2 rounded-xl bg-[#100926] border border-[#8B5CF6]/45 text-white text-xs focus:outline-none focus:border-emerald-400"
          />
        </div>

        {/* PAIRES ACTUELLEMENT SURVEILLÉES */}
        {watchedPairs.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {watchedPairs.map(sym => {
              const sig = watchedSignals.find(w => w.symbol === sym)?.signalStrength;
              return (
                <div
                  key={sym}
                  className={`min-h-[36px] rounded-lg border text-[11px] font-black flex items-center transition ${
                    focusedSymbol === sym
                      ? 'bg-[#7C3AED] border-emerald-400 text-white'
                      : 'bg-[#1D1240] border-purple-500/40 text-purple-200'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => setFocusedSymbol(sym)}
                    className="px-2.5 py-1 text-left flex items-center gap-1"
                  >
                    <span>{sym}/USDT</span>
                    {sig && (
                      <span
                        className={`text-[9px] font-black px-1 rounded ${
                          sig === 'FORT'
                            ? 'bg-emerald-500/25 text-emerald-300'
                            : sig === 'MOYEN'
                            ? 'bg-amber-500/25 text-amber-300'
                            : 'bg-rose-500/25 text-rose-300'
                        }`}
                      >
                        {sig}
                      </span>
                    )}
                  </button>
                  <button
                    type="button"
                    aria-label={`Retirer ${sym}`}
                    onClick={() => toggleWatchedPair(sym)}
                    className="pr-2 pl-1 py-1 text-purple-200 hover:text-rose-300 font-bold"
                  >
                    ×
                  </button>
                </div>
              );
            })}
          </div>
        )}

        {/* LISTE SCROLLABLE DES PAIRES BYBIT EN DIRECT */}
        <div className="max-h-60 overflow-y-auto divide-y divide-purple-500/15 rounded-xl bg-[#100926] border border-purple-500/25">
          {pairsLoading && filteredPairs.length === 0 ? (
            <div className="p-4 text-center text-purple-300 text-xs">
              Chargement des paires Bybit en direct...
            </div>
          ) : filteredPairs.length === 0 ? (
            <div className="p-4 text-center text-purple-300 text-xs">
              Aucune paire trouvée pour « {searchQuery} ».
            </div>
          ) : (
            filteredPairs.slice(0, 120).map(item => {
              const selected = watchedPairs.includes(item.symbol);
              const isPos = item.change24hPct >= 0;
              return (
                <button
                  key={item.symbol}
                  type="button"
                  onClick={() => {
                    toggleWatchedPair(item.symbol);
                    setFocusedSymbol(item.symbol);
                  }}
                  className={`w-full min-h-[52px] px-3 py-2 flex items-center justify-between gap-2 text-left transition ${
                    selected ? 'bg-[#251552]/70' : 'hover:bg-[#190F38]'
                  }`}
                >
                  <div className="min-w-0">
                    <span className="font-black text-white text-xs block truncate">
                      {item.pair}
                    </span>
                    <span className="font-mono-num text-[11px] text-purple-200">
                      ${formatCoinPrice(item.price)}
                    </span>
                  </div>
                  <div className="flex items-center gap-2.5 shrink-0">
                    <span
                      className={`font-mono-num font-bold text-[11px] ${
                        isPos ? 'text-emerald-400' : 'text-rose-400'
                      }`}
                    >
                      {isPos ? '+' : ''}
                      {item.change24hPct.toFixed(2)}%
                    </span>
                    <span
                      className={`w-6 h-6 rounded-lg border flex items-center justify-center ${
                        selected
                          ? 'bg-emerald-500/25 border-emerald-400 text-emerald-300'
                          : 'bg-[#150D2E] border-purple-500/40 text-purple-400'
                      }`}
                    >
                      {selected ? <Check className="w-3.5 h-3.5" /> : '+'}
                    </span>
                  </div>
                </button>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
};
