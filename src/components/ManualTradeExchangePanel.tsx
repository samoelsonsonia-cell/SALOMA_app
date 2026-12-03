import React, { useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  BookOpen,
  CheckCircle2,
  History,
  Repeat,
  Search,
  ShieldAlert,
  Trash2,
  TrendingDown,
  TrendingUp,
  X
} from 'lucide-react';
import type { BotExchangeCandleItem, BotExchangePairItem } from '../hooks/useBotExchangeEngine.ts';
import type {
  ManualExchangeCoinSnapshot,
  useManualTradeExchange
} from '../hooks/useManualTradeExchange.ts';

interface ManualTradeExchangePanelProps {
  engine: ReturnType<typeof useManualTradeExchange>;
  formatCoinPrice: (price: number) => string;
  onReturnToSpot?: () => void;
}

function formatPrice6(price: number): string {
  if (!Number.isFinite(price) || price <= 0) return '0.000000';
  if (price < 0.0001) return price.toFixed(8);
  return price.toFixed(6);
}

function formatPctLive(pct: number): string {
  if (!Number.isFinite(pct) || pct === 0) return '0.00';
  if (Math.abs(pct) < 0.01) return pct.toFixed(3);
  return pct.toFixed(2);
}

function formatQty8(qty: number): string {
  if (!Number.isFinite(qty) || qty <= 0) return '0.00000000';
  return qty.toFixed(8);
}

function renderSignalBadge(signal: 'FORT' | 'MOYEN' | 'FAIBLE') {
  if (signal === 'FORT') {
    return (
      <span className="px-2 py-0.5 rounded-md bg-emerald-500/20 border border-emerald-400/60 text-emerald-300 text-[10px] font-black">
        Signal: FORT
      </span>
    );
  }
  if (signal === 'MOYEN') {
    return (
      <span className="px-2 py-0.5 rounded-md bg-amber-500/20 border border-amber-400/60 text-amber-300 text-[10px] font-black">
        Signal: MOYEN
      </span>
    );
  }
  return (
    <span className="px-2 py-0.5 rounded-md bg-rose-500/20 border border-rose-400/60 text-rose-300 text-[10px] font-black">
      Signal: FAIBLE
    </span>
  );
}

function renderMiniCandles(candles: BotExchangeCandleItem[], currentPrice: number) {
  const list = candles.slice(-24);
  if (list.length === 0) {
    return (
      <div className="h-24 flex items-center justify-center text-[10px] text-purple-300/70">
        Chargement bougies Bybit Spot...
      </div>
    );
  }
  const minVal = Math.min(...list.map(c => c.low), currentPrice || Infinity);
  const maxVal = Math.max(...list.map(c => c.high), currentPrice || 0);
  const pad = Math.max((maxVal - minVal) * 0.12, minVal * 0.001 || 1e-8);
  const lo = minVal - pad;
  const hi = maxVal + pad;
  const span = Math.max(hi - lo, 1e-12);
  const scaleY = (v: number) => 92 - ((v - lo) / span) * 84;
  const stepX = 240 / Math.max(1, list.length);

  return (
    <svg className="w-full h-24" viewBox="0 0 244 100" preserveAspectRatio="none">
      {list.map((c, idx) => {
        const x = 2 + idx * stepX;
        const w = Math.max(3, stepX - 2.5);
        const yTop = Math.min(scaleY(c.open), scaleY(c.close));
        const yH = Math.max(2, Math.abs(scaleY(c.close) - scaleY(c.open)));
        const isUp = c.close >= c.open;
        const color = isUp ? '#10B981' : '#EF4444';
        return (
          <g key={`${c.time}-${idx}`}>
            <line
              x1={x + w / 2}
              y1={scaleY(c.high)}
              x2={x + w / 2}
              y2={scaleY(c.low)}
              stroke={color}
              strokeWidth="1.2"
            />
            <rect x={x} y={yTop} width={w} height={yH} fill={color} rx="0.8" />
          </g>
        );
      })}
    </svg>
  );
}

function PressureBar({ buyPct, sellPct }: { buyPct: number; sellPct: number }) {
  const safeBuy = Math.min(100, Math.max(0, buyPct));
  const safeSell = Math.min(100, Math.max(0, sellPct));
  return (
    <div className="space-y-0.5 pt-0.5">
      <div className="h-2 w-full rounded-full overflow-hidden bg-[#0D0720] border border-purple-500/30 flex">
        <div
          className="h-full bg-emerald-500"
          style={{ width: `${safeBuy}%` }}
        />
        <div
          className="h-full bg-rose-500"
          style={{ width: `${safeSell}%` }}
        />
      </div>
      <div className="flex items-center justify-between text-[8px] font-mono-num font-bold">
        <span className="text-emerald-400">Acheteurs {safeBuy.toFixed(0)}%</span>
        <span className="text-rose-400">Vendeurs {safeSell.toFixed(0)}%</span>
      </div>
    </div>
  );
}

export const ManualTradeExchangePanel: React.FC<ManualTradeExchangePanelProps> = ({
  engine,
  onReturnToSpot
}) => {
  const {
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
    exactFiveDollarMode,
    updateInvestPct,
    finalizeInvestPctInput,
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
    coinABalance,
    coinBBalance,
    detectedRealHeld,
    liveHoldingMetrics,
    coinASnapshot,
    coinBSnapshot,
    liveTickA,
    liveTickB,
    pctLive1mA,
    pctLive1mB,
    isPriceStaleA,
    isPriceStaleB,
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
    usdToMga
  } = engine;

  const [searchA, setSearchA] = useState('');
  const [searchB, setSearchB] = useState('');
  const [filterBOpen, setFilterBOpen] = useState(false);

  const tradeFrameRef = useRef<HTMLDivElement | null>(null);

  const filteredPairsA = useMemo(() => {
    const q = searchA.trim().toUpperCase();
    if (!q) return [];
    return pairs.filter(p => p.symbol.includes(q) || p.pair.includes(q)).slice(0, 40);
  }, [pairs, searchA]);

  // FILTRE CHOIX COIN B : toujours Coin B vs USDT, trié du plus bas au plus haut (-24%, -13%, -5%, +3%)
  const filteredPairsB = useMemo(() => {
    const q = searchB.trim().toUpperCase();
    const sorted = [...pairs]
      .filter(p => p.symbol !== coinA && p.symbol !== 'USDT')
      .sort((a, b) => a.change24hPct - b.change24hPct);
    if (!q) {
      return filterBOpen ? sorted : [];
    }
    return sorted.filter(p => p.symbol.includes(q) || p.pair.includes(q));
  }, [pairs, searchB, filterBOpen, coinA]);

  const tickerA = useMemo(() => pairs.find(p => p.symbol === coinA), [pairs, coinA]);
  const tickerB = useMemo(() => pairs.find(p => p.symbol === coinB), [pairs, coinB]);

  const priceA = liveTickA?.price || coinASnapshot?.price || tickerA?.price || 0;
  const pctTantaraA = liveTickA?.change24hPct ?? coinASnapshot?.change24hPct ?? tickerA?.change24hPct ?? 0;
  const buyPressureA =
    liveTickA?.buyPressurePct ??
    (coinASnapshot?.orderbook
      ? (coinASnapshot.orderbook.bidDepthUsdt /
          Math.max(1e-6, coinASnapshot.orderbook.bidDepthUsdt + coinASnapshot.orderbook.askDepthUsdt)) *
        100
      : 50);
  const sellPressureA = 100 - buyPressureA;

  const priceB = liveTickB?.price || coinBSnapshot?.price || tickerB?.price || 0;
  const pctTantaraB = liveTickB?.change24hPct ?? coinBSnapshot?.change24hPct ?? tickerB?.change24hPct ?? 0;
  const buyPressureB =
    liveTickB?.buyPressurePct ??
    (coinBSnapshot?.orderbook
      ? (coinBSnapshot.orderbook.bidDepthUsdt /
          Math.max(1e-6, coinBSnapshot.orderbook.bidDepthUsdt + coinBSnapshot.orderbook.askDepthUsdt)) *
        100
      : 50);
  const sellPressureB = 100 - buyPressureB;

  const estCoinAQty = priceA > 0 ? investUsdt / priceA : 0;
  const estCoinBQty = priceB > 0 ? investUsdt / priceB : 0;
  const estUsdtValueActive =
    hasCoinA && !hasCoinB
      ? Number(((coinABalance > 0 ? coinABalance : holdingA?.qty || 0) * priceA * 0.999).toFixed(4))
      : hasCoinB && !hasCoinA
      ? Number(((coinBBalance > 0 ? coinBBalance : holdingB?.qty || 0) * priceB * 0.999).toFixed(4))
      : detectedRealHeld
      ? Number((detectedRealHeld.estUsdt * 0.999).toFixed(4))
      : 0;
  const activeAbSym = hasCoinB && !hasCoinA ? coinB : coinA;
  const activeAbPrice = hasCoinB && !hasCoinA ? priceB : priceA;
  const activeAbPctLive1m = hasCoinB && !hasCoinA ? pctLive1mB : pctLive1mA;
  const activeAbIsStale = hasCoinB && !hasCoinA ? isPriceStaleB : isPriceStaleA;
  const activeAbBuyPressure = hasCoinB && !hasCoinA ? buyPressureB : buyPressureA;
  const activeAbSellPressure = hasCoinB && !hasCoinA ? sellPressureB : sellPressureA;

  // Manuel : BUY Coin A et BUY Coin B achètent avec USDT sans jamais bloquer ni convertir seul
  const buyADisabled = Boolean(submittingAction);
  const buyBDisabled = Boolean(submittingAction);
  const abToUsdtDisabled = Boolean(submittingAction) || (!hasCoinA && !hasCoinB);

  const renderCompactPairSelector = (
    title: string,
    selectedSym: string,
    priceVal: number,
    pctTantara: number,
    pctLive1m: number,
    isStale: boolean,
    onSelect: (sym: string) => void,
    searchVal: string,
    onSearchChange: (v: string) => void,
    matches: BotExchangePairItem[],
    accentBorder: string,
    otherSym: string,
    isCoinBFilter?: boolean
  ) => {
    const isSearching = searchVal.trim().length > 0;
    const showDropdownList = isCoinBFilter ? filterBOpen || isSearching : isSearching;
    const isUp = pctTantara >= 0;

    return (
      <div className={`p-2.5 rounded-xl bg-[#150D2E] border ${accentBorder} space-y-2 min-w-0 relative`}>
        <div className="flex items-center justify-between gap-1">
          <span className="text-[10px] font-black text-purple-200 truncate">{title}</span>
          {isCoinBFilter ? (
            <button
              type="button"
              onClick={() => setFilterBOpen(prev => !prev)}
              className={`px-1.5 py-0.5 rounded text-[9px] font-mono-num font-black border transition ${
                filterBOpen
                  ? 'bg-[#7C3AED] border-purple-300 text-white'
                  : 'bg-[#0D0720] border-emerald-400/50 text-emerald-300 hover:bg-emerald-500/20'
              }`}
            >
              {filterBOpen ? 'Fermer Filtre' : 'FILTRE % vs USDT'}
            </button>
          ) : (
            <span className="text-[9px] font-mono-num text-purple-300">
              {pairs.length || 381} Spot
            </span>
          )}
        </div>

        {/* Barre de recherche */}
        <div className="relative">
          <Search className="w-3.5 h-3.5 text-purple-300 absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            value={searchVal}
            onFocus={() => {
              if (isCoinBFilter) setFilterBOpen(true);
            }}
            onChange={e => onSearchChange(e.target.value)}
            placeholder={isCoinBFilter ? 'Filtre Coin B vs USDT...' : `Recherche ${title}...`}
            className="w-full pl-7 pr-6 py-1.5 rounded-lg bg-[#0D0720] border border-purple-500/40 text-white text-[11px] font-bold placeholder:text-purple-400/60 focus:outline-none focus:border-emerald-400"
          />
          {(isSearching || (isCoinBFilter && filterBOpen)) && (
            <button
              type="button"
              onClick={() => {
                onSearchChange('');
                if (isCoinBFilter) setFilterBOpen(false);
              }}
              aria-label="Fermer recherche"
              className="absolute right-1.5 top-1/2 -translate-y-1/2 text-purple-300 hover:text-white"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>

        {showDropdownList ? (
          <div className="max-h-44 overflow-y-auto space-y-1 rounded-lg bg-[#0D0720] p-1 border border-purple-500/40">
            {isCoinBFilter && (
              <div className="px-1.5 py-0.5 text-[9px] font-mono-num text-purple-300 border-b border-purple-500/25">
                Trié du plus bas au plus haut (% vs USDT)
              </div>
            )}
            {pairsLoading && matches.length === 0 ? (
              <div className="text-[10px] text-purple-300 text-center py-2">Chargement...</div>
            ) : matches.length === 0 ? (
              <div className="text-[10px] text-purple-400 text-center py-2">Aucune paire trouvée</div>
            ) : (
              matches.map(p => {
                const isSameAsOther = p.symbol === otherSym;
                const up = p.change24hPct >= 0;
                return (
                  <button
                    key={p.symbol}
                    type="button"
                    disabled={isSameAsOther}
                    onClick={() => {
                      onSelect(p.symbol);
                      onSearchChange('');
                      if (isCoinBFilter) setFilterBOpen(false);
                    }}
                    className={`w-full px-2 py-1.5 rounded-md text-left flex items-center justify-between gap-1 text-[10px] transition ${
                      isSameAsOther
                        ? 'opacity-40 cursor-not-allowed bg-[#150D2E]'
                        : 'bg-[#150D2E] hover:bg-[#7C3AED]/40 text-white border border-purple-500/20'
                    }`}
                  >
                    <span className="font-mono-num font-black truncate">
                      {isCoinBFilter ? (
                        <>
                          {p.symbol}{' '}
                          <span className={up ? 'text-emerald-300' : 'text-rose-300'}>
                            {up ? '+' : ''}
                            {p.change24hPct.toFixed(2)}%
                          </span>{' '}
                          vs USDT
                        </>
                      ) : (
                        `${p.symbol}/USDT`
                      )}
                    </span>
                    <span className="font-mono-num flex items-center gap-1 shrink-0">
                      <span className="text-purple-200">${formatPrice6(p.price)}</span>
                      {!isCoinBFilter && (
                        <span className={up ? 'text-emerald-300 font-bold' : 'text-rose-300 font-bold'}>
                          {up ? '+' : ''}
                          {p.change24hPct.toFixed(2)}%
                        </span>
                      )}
                    </span>
                  </button>
                );
              })
            )}
          </div>
        ) : (
          /* UNIQUEMENT la paire choisie affichée vs USDT (jamais Coin B vs Coin A) */
          <div className="p-2 rounded-lg bg-[#0D0720] border border-purple-500/35 space-y-0.5">
            <div className="flex items-center justify-between gap-1">
              <span className="font-mono-num font-black text-xs text-white truncate">
                {selectedSym} vs USDT
              </span>
              <span
                className={`font-mono-num font-black text-[10px] ${
                  isUp ? 'text-emerald-400' : 'text-rose-400'
                }`}
              >
                {isUp ? '+' : ''}
                {pctTantara.toFixed(2)}% vs USDT
              </span>
            </div>
            <div className="flex items-center justify-between gap-1 text-[10px] font-mono-num">
              <span className="text-purple-300">Direct Bybit</span>
              <span className="text-emerald-300 font-bold">${formatPrice6(priceVal)}</span>
            </div>
            {renderLive1mRow(selectedSym, priceVal, pctLive1m, isStale)}
          </div>
        )}
      </div>
    );
  };

  const renderOrderbookCard = (
    title: string,
    snap: ManualExchangeCoinSnapshot | null,
    fallbackSym: string,
    liveBid?: number,
    liveAsk?: number
  ) => {
    const book = snap?.orderbook || null;
    const sym = snap?.symbol || fallbackSym;
    const isOk = Boolean(book && book.isRealLiquid && snap?.volumeOk && snap?.priceConfirmed);
    const topBid = liveBid && liveBid > 0 ? liveBid : book?.bestBid || 0;
    const topAsk = liveAsk && liveAsk > 0 ? liveAsk : book?.bestAsk || 0;

    return (
      <div className="p-2.5 rounded-xl bg-[#150D2E] border border-purple-500/35 space-y-2 min-w-0">
        <div className="flex items-center justify-between gap-1">
          <span className="font-black text-[11px] text-white truncate">
            {title}: {sym}/USDT
          </span>
          <span
            className={`px-1.5 py-0.5 rounded text-[9px] font-mono-num font-black shrink-0 ${
              isOk
                ? 'bg-emerald-500/20 border border-emerald-400/50 text-emerald-300'
                : 'bg-amber-500/20 border border-amber-400/50 text-amber-300'
            }`}
          >
            {book ? `Spread ${book.spreadPct.toFixed(2)}%` : 'Bybit Live'}
          </span>
        </div>

        {(topBid > 0 || topAsk > 0) && (
          <div className="flex items-center justify-between text-[9px] font-mono-num px-1.5 py-1 rounded bg-[#0D0720] border border-purple-500/25">
            <span className="text-emerald-300 font-bold">Bid ${formatPrice6(topBid)}</span>
            <span className="text-rose-300 font-bold">Ask ${formatPrice6(topAsk)}</span>
          </div>
        )}

        <div className="flex items-center justify-between text-[9px] font-mono-num px-1.5 py-1 rounded bg-[#100926] border border-purple-500/20">
          <span className={snap?.volumeOk ? 'text-emerald-300 font-bold' : 'text-rose-300 font-bold'}>
            Vol: ${snap ? Math.round(snap.turnover24h).toLocaleString('fr-FR') : '—'}
          </span>
          <span className={book?.isRealLiquid ? 'text-emerald-300 font-bold' : 'text-amber-300 font-bold'}>
            {book?.isRealLiquid ? 'Liquidité OK' : 'Vérif. livre'}
          </span>
        </div>

        {!book ? (
          <div className="py-4 text-center text-[10px] text-purple-300/70">
            Chargement carnet d&apos;ordres Bybit...
          </div>
        ) : (
          <div className="grid grid-cols-2 gap-1.5 text-[9px] font-mono-num">
            <div className="space-y-0.5">
              <div className="flex justify-between text-emerald-400 font-bold pb-0.5 border-b border-purple-500/20">
                <span>Bid</span>
                <span>Qté</span>
              </div>
              {book.bids.slice(0, 5).map((b, i) => (
                <div key={i} className="relative flex justify-between px-1 py-0.5 rounded overflow-hidden">
                  <div
                    className="absolute left-0 top-0 bottom-0 bg-emerald-500/15"
                    style={{ width: `${b.depthPct}%` }}
                  />
                  <span className="text-emerald-300 font-bold z-10">${formatPrice6(b.price)}</span>
                  <span className="text-purple-100 z-10">
                    {b.qty < 1 ? b.qty.toFixed(6) : b.qty.toFixed(2)}
                  </span>
                </div>
              ))}
            </div>
            <div className="space-y-0.5">
              <div className="flex justify-between text-rose-400 font-bold pb-0.5 border-b border-purple-500/20">
                <span>Ask</span>
                <span>Qté</span>
              </div>
              {book.asks.slice(0, 5).map((a, i) => (
                <div key={i} className="relative flex justify-between px-1 py-0.5 rounded overflow-hidden">
                  <div
                    className="absolute right-0 top-0 bottom-0 bg-rose-500/15"
                    style={{ width: `${a.depthPct}%` }}
                  />
                  <span className="text-rose-300 font-bold z-10">${formatPrice6(a.price)}</span>
                  <span className="text-purple-100 z-10">
                    {a.qty < 1 ? a.qty.toFixed(6) : a.qty.toFixed(2)}
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    );
  };

  const renderLive1mRow = (sym: string, price: number, pct: number, isStale: boolean) => {
    const isPos = pct >= 0;
    return (
      <div className="space-y-0.5">
        <div
          className={`text-[9px] font-mono-num font-black leading-tight truncate ${
            isPos ? 'text-emerald-300' : 'text-rose-300'
          }`}
        >
          {sym} {formatPrice6(price)} {pct > 0 ? '+' : ''}
          {formatPctLive(pct)}% vs USDT - LIVE
        </div>
        {isStale && (
          <div className="px-1.5 py-0.5 rounded bg-rose-600/35 border border-rose-500 text-rose-100 text-[9px] font-mono-num font-black text-center leading-tight">
            PRIX VIEUX - NE CLIQUE PAS
          </div>
        )}
      </div>
    );
  };

  const MARQUEE_TEXT =
    '1 CLIC = 1 ORDRE = 0.2s | MARKET ONLY | PRIX BLOQUÉ AU CLIC | SI +0.2s = J\'ANNULE | ';

  return (
    <div className="space-y-3">
      {/* BADGE STRATÉGIE MANUELLE ÉCHANGE + MINIMUM BYBIT 5$ */}
      <div className="px-3 py-2 rounded-xl bg-emerald-600/20 border-2 border-emerald-400/70 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <span className="w-2.5 h-2.5 rounded-sm bg-emerald-400 shrink-0" />
          <span className="font-mono-num font-black text-xs text-emerald-100 tracking-wide truncate">
            STRATÉGIE MANUELLE ÉCHANGE
          </span>
        </div>
        <span className="font-mono-num text-[10px] font-bold text-amber-200 shrink-0">
          SPOT ONLY · 5$ MINI BYBIT
        </span>
      </div>

      {/* 1. TOP - COIN SELECTION (COIN A & FILTRE COIN B % VS USDT) */}
      <div className="p-3 rounded-2xl bg-[#1D1240] border-2 border-[#8B5CF6]/55 space-y-2">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-black text-white">
            1. Sélection Coin A &amp; Filtre Coin B (% vs USDT)
          </span>
          <span className="text-[10px] font-mono-num font-bold text-emerald-300">
            {coinA} · {coinB} vs USDT
          </span>
        </div>
        <div className="grid grid-cols-2 gap-2">
          {renderCompactPairSelector(
            'Coin A',
            coinA,
            priceA,
            pctTantaraA,
            pctLive1mA,
            isPriceStaleA,
            setCoinA,
            searchA,
            setSearchA,
            filteredPairsA,
            'border-rose-400/45',
            coinB,
            false
          )}
          {renderCompactPairSelector(
            'Coin B',
            coinB,
            priceB,
            pctTantaraB,
            pctLive1mB,
            isPriceStaleB,
            setCoinB,
            searchB,
            setSearchB,
            filteredPairsB,
            'border-emerald-400/45',
            coinA,
            true
          )}
        </div>
      </div>

      {/* 2. SOLDE BYBIT RÉEL (USDT + ARIARY MGA + COINS DÉTENUS) */}
      <div className="p-3.5 rounded-2xl bg-[#1D1240] border-2 border-[#8B5CF6]/55 space-y-2">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-black text-white">2. Solde Bybit réel</span>
          <span
            className={`text-[10px] font-mono-num font-black px-2 py-0.5 rounded-md border ${
              bybitConnected
                ? 'bg-emerald-500/20 border-emerald-400/50 text-emerald-300'
                : 'bg-rose-500/20 border-rose-400/50 text-rose-300'
            }`}
          >
            {bybitConnected ? 'Bybit: Connecté' : 'Bybit: Déconnecté'}
          </span>
        </div>
        <div className="grid grid-cols-2 gap-2">
          <div className="p-2.5 rounded-xl bg-[#150D2E] border border-emerald-500/40">
            <span className="text-[10px] text-purple-300 block">Solde USDT</span>
            <span className="font-mono-num font-black text-base text-emerald-400 block">
              {bybitUsdtBalance.toFixed(4)} USDT
            </span>
          </div>
          <div className="p-2.5 rounded-xl bg-[#150D2E] border border-purple-500/40">
            <span className="text-[10px] text-purple-300 block">Solde Ariary (MGA)</span>
            <span className="font-mono-num font-black text-base text-white block">
              {bybitCapitalAr.toLocaleString('fr-FR')} Ar
            </span>
          </div>
        </div>
        <div className="grid grid-cols-2 gap-2 text-[10px] font-mono-num">
          <div className="px-2 py-1.5 rounded-xl bg-[#150D2E] border border-purple-500/25 flex items-center justify-between">
            <span className="text-purple-300">Coin A ({coinA})</span>
            <span className="text-amber-300 font-bold">
              {formatQty8(coinABalance > 0 ? coinABalance : holdingA?.qty || 0)}
            </span>
          </div>
          <div className="px-2 py-1.5 rounded-xl bg-[#150D2E] border border-purple-500/25 flex items-center justify-between">
            <span className="text-purple-300">Coin B ({coinB})</span>
            <span className="text-emerald-300 font-bold">
              {formatQty8(coinBBalance > 0 ? coinBBalance : holdingB?.qty || 0)}
            </span>
          </div>
        </div>
        <div className="flex items-center justify-between text-[10px] font-mono-num px-2 py-1.5 rounded-xl bg-[#150D2E] border border-purple-500/25">
          <span className="text-purple-200">
            État :{' '}
            <strong className="text-emerald-300">
              {cyclePhase === 'HOLDING_AB'
                ? `Tu as ${coinA} ET ${coinB} — AB to USDT demandera A ou B`
                : cyclePhase === 'HOLDING_A'
                ? `Tu as ${coinA} — Tu veux BUY ${coinB} ou AB to USDT (${coinA} → USDT) ?`
                : cyclePhase === 'HOLDING_B'
                ? `Tu as ${coinB} — AB to USDT (${coinB} → USDT)`
                : `En USDT (Prêt BUY ${coinA} ou BUY ${coinB})`}
            </strong>
          </span>
        </div>
      </div>

      {/* 3. INVESTISSEMENT (5$ MINI BYBIT + SLIDER + INPUT MANUEL 10% À 100%) */}
      <div className="p-3.5 rounded-2xl bg-[#1D1240] border-2 border-[#8B5CF6]/55 space-y-2.5">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <span className="text-xs font-black text-white">3. Investissement (5$ MINI · 10%-100%)</span>
          <button
            type="button"
            onClick={selectMinFiveDollar}
            className={`px-2 py-0.5 rounded-lg text-[10px] font-mono-num font-black border transition ${
              exactFiveDollarMode
                ? 'bg-emerald-500 text-slate-950 border-emerald-300'
                : 'bg-[#150D2E] border-emerald-400/50 text-emerald-300 hover:bg-emerald-500/20'
            }`}
          >
            5$ MINI
          </button>
        </div>

        <div className="flex items-center gap-2.5">
          <input
            type="range"
            min={10}
            max={100}
            step={1}
            value={investPct}
            onChange={e => updateInvestPct(Number(e.target.value))}
            aria-label="Pourcentage d'investissement"
            className="flex-1 accent-emerald-400 cursor-pointer"
          />
          <div className="flex items-center gap-1 shrink-0">
            <input
              type="text"
              inputMode="numeric"
              value={investPctInput}
              onChange={e => updateInvestPct(e.target.value)}
              onBlur={finalizeInvestPctInput}
              aria-label="Saisie manuelle pourcentage"
              className="w-14 px-2 py-1.5 rounded-xl bg-[#150D2E] border border-emerald-400/60 text-white font-mono-num font-black text-xs text-center focus:outline-none"
            />
            <span className="text-xs font-black text-purple-200">%</span>
          </div>
        </div>

        <div className="p-2.5 rounded-xl bg-[#150D2E] border border-emerald-500/40 space-y-0.5">
          <div className="flex items-center justify-between gap-2">
            <span className="font-mono-num font-black text-xs text-emerald-300">
              Investissement: {exactFiveDollarMode && effectiveCapitalUsdt >= 5 ? '5$ MINI' : `${investPct}%`} = {investUsdt.toFixed(2)} USDT
            </span>
            <span className="font-mono-num text-[10px] text-purple-200 shrink-0">
              ≈ {Math.round(investUsdt * usdToMga).toLocaleString('fr-FR')} Ar
            </span>
          </div>
          <div className="flex items-center justify-between text-[10px] font-mono-num text-purple-300">
            <span>Capital actif : {effectiveCapitalUsdt.toFixed(2)} USDT (Min Bybit: 5.00$)</span>
            <span>
              ≈ {formatQty8(estCoinAQty)} {coinA}
            </span>
          </div>
        </div>
      </div>

      {/* 4. BOUGIE + SIGNAL (COIN A & COIN B) */}
      <div className="p-3.5 rounded-2xl bg-[#1D1240] border-2 border-[#8B5CF6]/55 space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-black text-white">4. Bougie Live &amp; Signal</span>
          <div className="flex gap-1 text-[10px] font-mono-num font-bold">
            {(['1', '5', '15'] as const).map(tf => (
              <button
                key={tf}
                type="button"
                onClick={() => setCandleInterval(tf)}
                className={`px-2 py-0.5 rounded-lg border transition ${
                  candleInterval === tf
                    ? 'bg-[#7C3AED] border-purple-300 text-white'
                    : 'bg-[#150D2E] border-purple-500/30 text-purple-300'
                }`}
              >
                {tf}m
              </button>
            ))}
          </div>
        </div>

        <div className="grid grid-cols-2 gap-2">
          <div className="p-2 rounded-xl bg-[#150D2E] border border-rose-500/35 space-y-1.5">
            <div className="flex items-center justify-between gap-1 flex-wrap">
              <span className="font-black text-[11px] text-white">{coinA}/USDT</span>
              {renderSignalBadge(coinASnapshot?.signalStrength || 'FAIBLE')}
            </div>
            <div className="bg-[#0D0720] rounded-lg p-1 border border-purple-500/20">
              {renderMiniCandles(coinASnapshot?.candles || [], priceA)}
            </div>
            <div className="flex items-center justify-between text-[9px] font-mono-num text-purple-200">
              <span>${formatPrice6(priceA)}</span>
              <span className={pctTantaraA >= 0 ? 'text-emerald-300 font-bold' : 'text-rose-300 font-bold'}>
                {pctTantaraA >= 0 ? '+' : ''}
                {pctTantaraA.toFixed(2)}%
              </span>
            </div>
            {renderLive1mRow(coinA, priceA, pctLive1mA, isPriceStaleA)}
          </div>

          <div className="p-2 rounded-xl bg-[#150D2E] border border-emerald-500/35 space-y-1.5">
            <div className="flex items-center justify-between gap-1 flex-wrap">
              <span className="font-black text-[11px] text-white">{coinB}/USDT</span>
              {renderSignalBadge(coinBSnapshot?.signalStrength || 'FAIBLE')}
            </div>
            <div className="bg-[#0D0720] rounded-lg p-1 border border-purple-500/20">
              {renderMiniCandles(coinBSnapshot?.candles || [], priceB)}
            </div>
            <div className="flex items-center justify-between text-[9px] font-mono-num text-purple-200">
              <span>${formatPrice6(priceB)}</span>
              <span className={pctTantaraB >= 0 ? 'text-emerald-300 font-bold' : 'text-rose-300 font-bold'}>
                {pctTantaraB >= 0 ? '+' : ''}
                {pctTantaraB.toFixed(2)}%
              </span>
            </div>
            {renderLive1mRow(coinB, priceB, pctLive1mB, isPriceStaleB)}
          </div>
        </div>
      </div>

      {/* 5. MIDDLE - 3 COLONNES GAUCHE -> DROITE DANS UN SEUL CADRE AU CENTRE :
          [BUY Coin A] | [AB to USDT] | [BUY Coin B] (Zéro auto, 100% Manuel) */}
      <div
        ref={tradeFrameRef}
        className="p-3.5 rounded-2xl bg-[#1D1240] border-2 border-emerald-400/60 shadow-[0_0_20px_rgba(16,185,129,0.18)] space-y-3"
      >
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-2 min-w-0 flex-wrap">
            <span className="text-xs font-black text-white flex items-center gap-1.5">
              <Repeat className="w-4 h-4 text-emerald-400" />
              5. Stratégie Manuelle Échange (MARKET · 0.2s MAX)
            </span>
            <span
              className={`text-[10px] font-mono-num font-black ${
                preparedReady ? 'text-emerald-300' : 'text-amber-300'
              }`}
            >
              {preparedReady ? 'PRÉ-CHARGÉ · PRIX BLOQUÉ' : 'CHARGEMENT MARKET...'}
            </span>
          </div>
          {/* BANDE DÉFILANTE EN HAUT À DROITE - OBLIGATOIRE (sans cacher BUY Coin B) */}
          <div
            className={`h-5 max-w-full sm:max-w-[330px] ml-auto overflow-hidden rounded-md border px-1.5 flex items-center shrink-0 ${
              isPriceStaleB
                ? 'bg-rose-950/70 border-rose-500 text-rose-200'
                : 'bg-[#0D0720] border-emerald-400/55 text-emerald-200'
            }`}
          >
            <div className="saloma-marquee-track text-[9px] font-mono-num font-bold leading-none">
              <span className="pr-3">{MARQUEE_TEXT}</span>
              <span className="pr-3" aria-hidden="true">{MARQUEE_TEXT}</span>
            </div>
          </div>
        </div>

        {/* RÈGLE ARBITRAGE VONJIMAIKA : Toujours demander avant tout */}
        <div className="p-2.5 rounded-xl bg-amber-500/15 border border-amber-400/60 text-amber-200 text-[11px] font-mono-num font-black flex items-center justify-between gap-2 flex-wrap">
          <span>
            {hasCoinA
              ? `Tu as ${coinA}, tu veux BUY ${coinB} ?`
              : `Tu as ${bybitUsdtBalance.toFixed(2)} USDT (Min 5$) — Choisis BUY ${coinA} ou BUY ${coinB}.`}
          </span>
          <span className={`text-[10px] ${pctTantaraB >= 0 ? 'text-emerald-300' : 'text-rose-300'}`}>
            {coinB} {pctTantaraB >= 0 ? '+' : ''}
            {pctTantaraB.toFixed(2)}% vs USDT
          </span>
        </div>

        {/* SI L'UTILISATEUR A COIN A ET COIN B ET CLIQUE AB TO USDT : DEMANDER "CONVERTIR A OU B ?" */}
        {pendingAbChoice && (
          <div className="p-3 rounded-xl bg-[#150D2E] border-2 border-amber-400 space-y-2">
            <div className="text-xs font-black text-amber-300 text-center">
              CONVERTIR A OU B ? (Un seul coin vers USDT)
            </div>
            <div className="grid grid-cols-3 gap-1.5">
              <button
                type="button"
                disabled={Boolean(submittingAction)}
                onClick={() => void executeAbToUsdt('MANUAL_RETOUR', 'A')}
                className="py-2 px-2 rounded-xl bg-amber-500 text-slate-950 font-black text-[11px] active:scale-95"
              >
                {coinA} → USDT
              </button>
              <button
                type="button"
                disabled={Boolean(submittingAction)}
                onClick={() => void executeAbToUsdt('MANUAL_RETOUR', 'B')}
                className="py-2 px-2 rounded-xl bg-emerald-500 text-slate-950 font-black text-[11px] active:scale-95"
              >
                {coinB} → USDT
              </button>
              <button
                type="button"
                onClick={cancelPendingAbChoice}
                className="py-2 px-2 rounded-xl bg-[#23154D] border border-purple-400/50 text-purple-100 font-bold text-[11px]"
              >
                Annuler
              </button>
            </div>
          </div>
        )}

        {stopLossTriggeredAt && (
          <div className="p-2.5 rounded-xl bg-rose-600/25 border-2 border-rose-500 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <ShieldAlert className="w-4 h-4 text-rose-300 shrink-0" />
              <span className="text-[11px] font-black text-rose-100">
                Alerte -2% : clique AB to USDT manuellement si tu veux vendre.
              </span>
            </div>
            <button
              type="button"
              onClick={dismissStopLossBlock}
              className="px-2.5 py-1 rounded-lg bg-rose-500 text-white text-[10px] font-black shrink-0"
            >
              OK
            </button>
          </div>
        )}

        {liveHoldingMetrics && holding && (
          <div className="p-2.5 rounded-xl bg-[#150D2E] border border-emerald-400/50 space-y-1 text-[10px] font-mono-num">
            <div className="flex items-center justify-between gap-2">
              <span className="font-black text-emerald-300">
                Position : {formatQty8(holding.qty)} {holding.symbol}
              </span>
              <span
                className={`font-black ${
                  liveHoldingMetrics.totalPnlPct >= 0 ? 'text-emerald-300' : 'text-rose-300'
                }`}
              >
                {liveHoldingMetrics.totalPnlPct >= 0 ? '+' : ''}
                {liveHoldingMetrics.totalPnlPct.toFixed(2)}% ({liveHoldingMetrics.totalPnlUsd >= 0 ? '+' : ''}
                {liveHoldingMetrics.totalPnlUsd.toFixed(4)} USDT)
              </span>
            </div>
            <div className="flex items-center justify-between text-purple-200">
              <span>Entrée: ${formatPrice6(liveHoldingMetrics.entryPrice)}</span>
              <span>Live: ${formatPrice6(liveHoldingMetrics.livePrice)}</span>
              <span className="text-amber-300 font-bold">
                Manuel: Pas de vente auto
              </span>
            </div>
          </div>
        )}

        {(lastSpeedProof || actionError || statusMessage) && (
          <div
            className={`p-2.5 rounded-xl text-[11px] font-mono-num font-black flex items-center gap-2 ${
              speedStopped || actionError
                ? 'bg-rose-500/20 border border-rose-400/70 text-rose-100'
                : 'bg-emerald-500/20 border border-emerald-400/60 text-emerald-200'
            }`}
          >
            {speedStopped || actionError ? (
              <AlertTriangle className="w-4 h-4 text-rose-300 shrink-0" />
            ) : (
              <CheckCircle2 className="w-4 h-4 text-emerald-300 shrink-0" />
            )}
            <span>{actionError || lastSpeedProof || statusMessage}</span>
          </div>
        )}

        {/* 3 COLONNES GAUCHE -> DROITE : [BUY Coin A] | [AB to USDT] | [BUY Coin B] (MARKET 0.2s · 0 CONFIRMATION) */}
        <div className="grid grid-cols-3 gap-2 items-end">
          {/* COLONNE 1 (GAUCHE) : BUY Coin A (MARKET, PRIX BLOQUÉ) */}
          <div className="space-y-1.5">
            <div className="p-2 rounded-xl bg-[#150D2E] border border-purple-500/35 space-y-1">
              <div className="flex items-center justify-between gap-1 text-[9px] font-mono-num">
                <span className="text-purple-300 truncate">Prix {coinA}</span>
                <span className="font-black text-white">${formatPrice6(lockedAskA || priceA)}</span>
              </div>
              <div className="flex items-center justify-between gap-1 text-[9px] font-mono-num">
                <span className="text-purple-300 truncate">24h vs USDT</span>
                <span className={`font-black ${pctTantaraA >= 0 ? 'text-emerald-300' : 'text-rose-300'}`}>
                  {pctTantaraA >= 0 ? '+' : ''}
                  {pctTantaraA.toFixed(2)}%
                </span>
              </div>
              {renderLive1mRow(coinA, priceA, pctLive1mA, isPriceStaleA)}
              <PressureBar buyPct={buyPressureA} sellPct={sellPressureA} />
            </div>
            <button
              type="button"
              disabled={buyADisabled}
              onClick={() => void executeBuyCoinA()}
              className="w-full min-h-[54px] py-2 px-1 rounded-xl bg-gradient-to-br from-emerald-600 to-emerald-500 text-white font-black text-[11px] shadow flex flex-col items-center justify-center gap-0.5 active:scale-95 transition disabled:opacity-35 disabled:cursor-not-allowed"
            >
              <TrendingUp className="w-3.5 h-3.5" />
              <span className="leading-tight text-center">BUY {coinA}</span>
              <span className="text-[8px] font-mono-num opacity-90">
                MARKET · ${formatPrice6(lockedAskA || priceA)}
              </span>
            </button>
          </div>

          {/* COLONNE 2 (MILIEU) : AB to USDT (MARKET, 0.2s MAX, PRIX BLOQUÉ) */}
          <div className="space-y-1.5">
            <div className="p-2 rounded-xl bg-[#150D2E] border border-purple-500/35 space-y-1">
              <div className="flex items-center justify-between gap-1 text-[9px] font-mono-num">
                <span className="text-purple-300 truncate">USDT est.</span>
                <span className="font-black text-amber-300">{estUsdtValueActive.toFixed(4)}$</span>
              </div>
              <div className="flex items-center justify-between gap-1 text-[9px] font-mono-num">
                <span className="text-purple-300 truncate">Convertir</span>
                <span className="font-bold text-purple-100 truncate">
                  {hasCoinA && hasCoinB
                    ? `${coinA} ou ${coinB} ?`
                    : hasCoinB
                    ? `${coinB} → USDT`
                    : hasCoinA
                    ? `${coinA} → USDT`
                    : 'A / B → USDT'}
                </span>
              </div>
              {renderLive1mRow(activeAbSym, activeAbPrice, activeAbPctLive1m, activeAbIsStale)}
              <PressureBar buyPct={activeAbBuyPressure} sellPct={activeAbSellPressure} />
            </div>
            <button
              type="button"
              disabled={abToUsdtDisabled}
              onClick={() => void executeAbToUsdt('MANUAL_RETOUR')}
              className="w-full min-h-[54px] py-2 px-1 rounded-xl bg-gradient-to-br from-amber-500 to-orange-500 text-slate-950 font-black text-[11px] shadow flex flex-col items-center justify-center gap-0.5 active:scale-95 transition disabled:opacity-35 disabled:cursor-not-allowed"
            >
              <ArrowDown className="w-3.5 h-3.5" />
              <span className="leading-tight text-center">AB to USDT</span>
              <span className="text-[8px] font-mono-num opacity-85">
                MARKET · ${formatPrice6(lockedBidActive)}
              </span>
            </button>
          </div>

          {/* COLONNE 3 (DROITE) : BUY COIN B (MARKET, PRIX BLOQUÉ, USDT ONLY) */}
          <div className="space-y-1.5">
            {/* Petit rappel défilant juste au-dessus / en face du bouton BUY Coin B lié au LIVE 0.1s */}
            <div
              className={`h-4 overflow-hidden rounded border px-1 flex items-center ${
                isPriceStaleB
                  ? 'bg-rose-950/80 border-rose-500 text-rose-200'
                  : 'bg-[#0D0720] border-emerald-400/50 text-emerald-200'
              }`}
            >
              <div className="saloma-marquee-track text-[8px] font-mono-num font-bold leading-none">
                <span className="pr-3">{MARQUEE_TEXT}</span>
                <span className="pr-3" aria-hidden="true">{MARQUEE_TEXT}</span>
              </div>
            </div>
            <div className="p-2 rounded-xl bg-[#150D2E] border border-purple-500/35 space-y-1">
              <div className="flex items-center justify-between gap-1 text-[9px] font-mono-num">
                <span className="text-purple-300 truncate">Prix {coinB}</span>
                <span className="font-black text-white">${formatPrice6(lockedAskB || priceB)}</span>
              </div>
              <div className="flex items-center justify-between gap-1 text-[9px] font-mono-num">
                <span className="text-purple-300 truncate">24h vs USDT</span>
                <span className={`font-black ${pctTantaraB >= 0 ? 'text-emerald-300' : 'text-rose-300'}`}>
                  {pctTantaraB >= 0 ? '+' : ''}
                  {pctTantaraB.toFixed(2)}%
                </span>
              </div>
              {renderLive1mRow(coinB, priceB, pctLive1mB, isPriceStaleB)}
              <PressureBar buyPct={buyPressureB} sellPct={sellPressureB} />
            </div>
            <button
              type="button"
              disabled={buyBDisabled}
              onClick={() => void executeBuyCoinB()}
              className="w-full min-h-[54px] py-2 px-1 rounded-xl bg-gradient-to-br from-[#7C3AED] to-indigo-600 text-white font-black text-[11px] shadow flex flex-col items-center justify-center gap-0.5 active:scale-95 transition disabled:opacity-35 disabled:cursor-not-allowed"
            >
              <ArrowRight className="w-3.5 h-3.5" />
              <span className="leading-tight text-center">BUY {coinB}</span>
              <span className="text-[8px] font-mono-num opacity-90">
                MARKET · ${formatPrice6(lockedAskB || priceB)}
              </span>
            </button>
          </div>
        </div>

        {/* Stats dans le même cadre */}
        <div className="grid grid-cols-3 gap-2 pt-2 border-t border-purple-500/30 text-center">
          <div className="p-2 rounded-xl bg-[#150D2E] border border-purple-500/30">
            <span className="text-[9px] text-purple-300 block">Nombre Échanges</span>
            <span className="font-mono-num font-black text-xs text-white">
              {exchangeCount}
            </span>
          </div>
          <div className="p-2 rounded-xl bg-[#150D2E] border border-emerald-500/35">
            <span className="text-[9px] text-purple-300 block">Profit total</span>
            <span className="font-mono-num font-black text-xs text-emerald-400 block">
              +{totalProfitUsd.toFixed(4)} $
            </span>
            <span className="font-mono-num text-[9px] text-emerald-300/80">
              +{totalProfitAr.toLocaleString('fr-FR')} Ar
            </span>
          </div>
          <div className="p-2 rounded-xl bg-[#150D2E] border border-rose-500/35">
            <span className="text-[9px] text-purple-300 block">Perte totale</span>
            <span className="font-mono-num font-black text-xs text-rose-400 block">
              -{totalLossUsd.toFixed(4)} $
            </span>
            <span className="font-mono-num text-[9px] text-rose-300/80">
              -{totalLossAr.toLocaleString('fr-FR')} Ar
            </span>
          </div>
        </div>
      </div>

      {/* 6. CARNET D'ORDRES LIVE (COIN A & COIN B — PRIX RÉEL, VOLUME + LIQUIDITÉ) */}
      <div className="p-3.5 rounded-2xl bg-[#1D1240] border-2 border-[#8B5CF6]/55 space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-black text-white flex items-center gap-1.5">
            <BookOpen className="w-3.5 h-3.5 text-[#8B5CF6]" />
            6. Carnet d&apos;Ordres Live (Prix réel Bybit Spot)
          </span>
          <span className="text-[10px] font-mono-num text-emerald-300 font-bold">
            Volume &amp; Liquidité réels
          </span>
        </div>
        <div className="grid grid-cols-2 gap-2">
          {renderOrderbookCard('Coin A', coinASnapshot, coinA, liveTickA?.bestBid, liveTickA?.bestAsk)}
          {renderOrderbookCard('Coin B', coinBSnapshot, coinB, liveTickB?.bestBid, liveTickB?.bestAsk)}
        </div>
      </div>

      {/* 7. HISTORIQUE EN DÉTAILS + BOUTONS [Effacer] [Retour] */}
      <div className="p-3.5 rounded-2xl bg-[#1D1240] border-2 border-[#8B5CF6]/55 space-y-2.5">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <span className="text-xs font-black text-white flex items-center gap-1.5">
            <History className="w-3.5 h-3.5 text-emerald-400" />
            7. Historique Échange ({history.length})
          </span>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={history.length === 0}
              onClick={clearHistory}
              className="px-2.5 py-1 rounded-lg bg-rose-500/20 hover:bg-rose-500/30 border border-rose-500/50 text-rose-200 text-[10px] font-black inline-flex items-center gap-1 disabled:opacity-40"
            >
              <Trash2 className="w-3 h-3" />
              <span>Effacer</span>
            </button>
            <button
              type="button"
              onClick={() => {
                if (onReturnToSpot) {
                  onReturnToSpot();
                } else {
                  tradeFrameRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
                }
              }}
              className="px-2.5 py-1 rounded-lg bg-[#23154D] hover:bg-[#2f1d66] border border-[#8B5CF6]/60 text-white text-[10px] font-black inline-flex items-center gap-1"
            >
              <ArrowLeft className="w-3 h-3" />
              <span>Retour</span>
            </button>
          </div>
        </div>

        {history.length === 0 ? (
          <div className="py-4 text-center text-xs text-purple-300/70">
            Aucun échange manuel effectué pour le moment.
          </div>
        ) : (
          <div className="space-y-2 max-h-72 overflow-y-auto pr-0.5">
            {history.map(item => {
              const isSl = item.step === 'STOP_LOSS';
              const isRetour = item.step === 'RETOUR_USDT' || isSl;
              const isFailed = item.clickStatus === 'ECHEC';
              const isPending = item.clickStatus === 'EN_COURS';
              const isGained = item.resultLabel === 'Nahazo USDT Nitombo' || item.pnlUsd > 0;
              const isLost = item.resultLabel === 'Nahazo USDT Nihena' || item.pnlUsd < 0;

              const actionLabel =
                item.actionLabel ||
                (isSl
                  ? 'STOP LOSS -2%'
                  : item.step === 'RETOUR_USDT'
                  ? 'AB TO USDT'
                  : item.step === 'ALLER_BUY_B'
                  ? `BUY ${item.coinB}`
                  : item.step === 'ALLER_A_TO_B'
                  ? 'ÉCHANGE A TO B'
                  : `BUY ${item.coinA}`);
              const clickTime = item.clickTimeStr || item.timeStr;
              const displayPrice =
                item.clickPrice && item.clickPrice > 0
                  ? item.clickPrice
                  : item.step === 'ALLER_BUY_B'
                  ? item.priceB || item.priceA
                  : item.step === 'RETOUR_USDT' || isSl
                  ? (item.priceB > 0 ? item.priceB : item.priceA)
                  : item.priceA || item.priceB;
              const livePct = item.livePctAtClick ?? 0;
              const livePctStr = `${livePct > 0 ? '+' : ''}${formatPctLive(livePct)}%`;
              const summaryLine = isRetour
                ? `Heure exacte : ${clickTime} | ${actionLabel} | Prix ${formatPrice6(displayPrice)} | % ${livePctStr}`
                : `Heure exacte : ${clickTime} | ${actionLabel} | Prix ${formatPrice6(displayPrice)} | Qté ${formatQty8(item.qty)} | % ${livePctStr}`;

              return (
                <div
                  key={item.id}
                  className={`p-2.5 rounded-xl bg-[#150D2E] border text-[10px] space-y-1.5 ${
                    isFailed || isSl
                      ? 'border-rose-500/70'
                      : isPending
                      ? 'border-amber-400/70'
                      : isRetour
                      ? 'border-emerald-500/40'
                      : 'border-purple-500/30'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <span className="font-mono-num font-black text-[10px] text-white leading-snug">
                      {summaryLine}
                    </span>
                    <span
                      className={`px-1.5 py-0.5 rounded font-black text-[9px] shrink-0 ${
                        isFailed || isSl
                          ? 'bg-rose-500/25 text-rose-200 border border-rose-400/60'
                          : isPending
                          ? 'bg-amber-500/20 text-amber-200 border border-amber-400/50'
                          : 'bg-emerald-500/20 text-emerald-200 border border-emerald-400/50'
                      }`}
                    >
                      {item.statusText || (isSl ? 'STOP LOSS -2%' : 'OK')}
                    </span>
                  </div>

                  <div className="flex items-center justify-between gap-2 text-[9px] font-mono-num text-purple-300">
                    <span>
                      {item.dateStr} · {clickTime}
                    </span>
                    <span>{actionLabel}</span>
                  </div>

                  <div className="grid grid-cols-2 gap-1.5 font-mono-num">
                    <div className="text-white font-bold">
                      Coin A: <span className="text-rose-300">{item.coinA}</span> · Prix A:{' '}
                      <span>${formatPrice6(item.priceA)}</span>
                    </div>
                    <div className="text-white font-bold text-right">
                      Coin B: <span className="text-emerald-300">{item.coinB}</span> · Prix B:{' '}
                      <span>{item.priceB > 0 ? `$${formatPrice6(item.priceB)}` : '—'}</span>
                    </div>
                  </div>

                  <div className="flex items-center justify-between gap-2 text-[10px] font-mono-num text-purple-200">
                    <span>
                      Qté: <strong className="text-white">{formatQty8(item.qty)}</strong>
                    </span>
                    <span>
                      Montant: <strong className="text-white">{item.amountUsdt.toFixed(4)} USDT</strong>
                    </span>
                  </div>

                  <div className="flex items-center justify-between gap-2 pt-1 border-t border-purple-500/20 font-mono-num">
                    {isRetour && !isFailed && !isPending ? (
                      <>
                        <span
                          className={`font-black ${
                            isGained
                              ? 'text-emerald-400'
                              : isLost
                              ? 'text-rose-400'
                              : 'text-amber-300'
                          }`}
                        >
                          {item.resultLabel || (isGained ? 'Nahazo USDT Nitombo' : 'Nahazo USDT Nihena')}
                        </span>
                        <span className={`font-black ${item.pnlUsd >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                          {item.pnlUsd >= 0 ? '+' : ''}
                          {item.pnlUsd.toFixed(4)} $ ({item.pnlPct >= 0 ? '+' : ''}
                          {item.pnlPct.toFixed(2)}%)
                        </span>
                      </>
                    ) : (
                      <span
                        className={`flex items-center gap-1 ${
                          isFailed ? 'text-rose-300 font-bold' : 'text-purple-200'
                        }`}
                      >
                        {item.step === 'ALLER_BUY_A' ? (
                          <TrendingUp className="w-3 h-3 text-emerald-400 shrink-0" />
                        ) : (
                          <TrendingDown className="w-3 h-3 text-purple-300 shrink-0" />
                        )}
                        <span>{item.note}</span>
                      </span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};
