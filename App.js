// Crypto signals (Expo / React Native, Android + iOS)
// Strategy: Trend-Aligned VWAP Reclaim + Order-Flow Volume Gate + Derivatives Filter + ATR Plan
// Educational tool only: signals are not financial advice.
import * as Notifications from 'expo-notifications';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  FlatList,
  Image,
  Linking,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';

Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldShowAlert: true,
    shouldPlaySound: true,
    shouldSetBadge: false,
  }),
});

const COINS = ['BTCUSDT', 'ETHUSDT'];
const FRAMES = ['15m', '1h', '4h', '1d'];
const FEEDS = [
  ['CoinDesk', 'https://www.coindesk.com/arc/outboundfeeds/rss/'],
  ['Cointelegraph', 'https://cointelegraph.com/rss'],
];

const FRAME_CONFIG = {
  '15m': { candles: 2500, horizon: 8, warmup: 60, vwapWin: 32 },
  '1h':  { candles: 1800, horizon: 6, warmup: 60, vwapWin: 24 },
  '4h':  { candles: 1000, horizon: 5, warmup: 60, vwapWin: 18 },
  '1d':  { candles: 900,  horizon: 3, warmup: 60, vwapWin: 14 },
};

const clamp = (x, min, max) => Math.max(min, Math.min(max, x));

function calcEmaSeries(values, period) {
  const k = 2 / (period + 1);
  const out = new Array(values.length);
  out[0] = values[0];
  for (let i = 1; i < values.length; i++) {
    out[i] = values[i] * k + out[i - 1] * (1 - k);
  }
  return out;
}

function calcAtrSeries(highs, lows, closes, period = 14) {
  const n = closes.length;
  const tr = new Array(n);
  tr[0] = highs[0] - lows[0];
  for (let i = 1; i < n; i++) {
    tr[i] = Math.max(
      highs[i] - lows[i],
      Math.abs(highs[i] - closes[i - 1]),
      Math.abs(lows[i] - closes[i - 1])
    );
  }
  return calcEmaSeries(tr, period);
}

function precomputeSeries(rows, vwapWin) {
  const n = rows.length;
  const opens = new Array(n);
  const highs = new Array(n);
  const lows = new Array(n);
  const closes = new Array(n);
  const volumes = new Array(n);
  const buyVolumes = new Array(n);
  const sellVolumes = new Array(n);
  const takerRatio = new Array(n);

  for (let i = 0; i < n; i++) {
    const r = rows[i];
    opens[i] = Number(r[1]);
    highs[i] = Number(r[2]);
    lows[i] = Number(r[3]);
    closes[i] = Number(r[4]);
    volumes[i] = Number(r[5]);
    const takerBuy = Number(r[9]);
    buyVolumes[i] = takerBuy;
    sellVolumes[i] = Math.max(0, volumes[i] - takerBuy);
    takerRatio[i] = volumes[i] > 0 ? takerBuy / volumes[i] : 0.5;
  }

  const ema21 = calcEmaSeries(closes, 21);
  const ema50 = calcEmaSeries(closes, 50);
  const atr14 = calcAtrSeries(highs, lows, closes, 14);

  const vwap = new Array(n);
  const avgVol20 = new Array(n).fill(1);

  for (let i = 0; i < n; i++) {
    const start = Math.max(0, i - vwapWin + 1);
    let pvSum = 0;
    let vSum = 0;
    for (let j = start; j <= i; j++) {
      const typical = (highs[j] + lows[j] + closes[j]) / 3;
      pvSum += typical * volumes[j];
      vSum += volumes[j];
    }
    vwap[i] = vSum > 0 ? pvSum / vSum : closes[i];

    if (i >= 20) {
      let volSum = 0;
      for (let j = i - 20; j < i; j++) volSum += volumes[j];
      avgVol20[i] = volSum / 20 || 1;
    }
  }

  return {
    opens,
    highs,
    lows,
    closes,
    volumes,
    buyVolumes,
    sellVolumes,
    takerRatio,
    ema21,
    ema50,
    atr14,
    vwap,
    avgVol20,
  };
}

function evaluateAt(i, ind, htfBias = null, deriv = null) {
  const price = ind.closes[i];
  const prevPrice = i > 0 ? ind.closes[i - 1] : price;
  const v = ind.vwap[i];
  const prevV = i > 0 ? ind.vwap[i - 1] : v;
  const atr = ind.atr14[i] || price * 0.005;

  // 1. Trend Structure (4H bias when live, or local 50-EMA alignment during historical backtest)
  const localTrend = clamp(((price - ind.ema50[i]) / ind.ema50[i]) * 45, -1, 1);
  const sTrend = htfBias !== null ? htfBias : localTrend;

  // 2. Rolling VWAP Position & Reclaim Trigger
  const vwapDist = (price - v) / atr;
  const reclaimedUp = prevPrice <= prevV && price > v;
  const reclaimedDown = prevPrice >= prevV && price < v;
  let sVwap = clamp(vwapDist * 0.45, -1, 1);
  if (reclaimedUp) sVwap = clamp(sVwap + 0.55, -1, 1);
  if (reclaimedDown) sVwap = clamp(sVwap - 0.55, -1, 1);

  // 3. Order Flow & Relative Volume Comparison
  // Combine current bar + previous bar for smoother order-flow comparison on live ticking candles
  const prevVol = i > 0 ? ind.volumes[i - 1] : ind.volumes[i];
  const prevBuy = i > 0 ? ind.buyVolumes[i - 1] : ind.buyVolumes[i];
  const blendedVol = ind.volumes[i] * 0.65 + prevVol * 0.35;
  const volRatio = clamp(blendedVol / ind.avgVol20[i], 0.2, 3.0);

  const twoBarTotal = ind.volumes[i] + prevVol;
  const twoBarBuyRatio =
    twoBarTotal > 0 ? (ind.buyVolumes[i] + prevBuy) / twoBarTotal : ind.takerRatio[i];
  const takerDelta = (twoBarBuyRatio - 0.5) * 2; // -1 to +1

  // Volume multiplier penalizes quiet volume (< 0.85x) and boosts high participation (>= 1.15x)
  const volWeight = volRatio >= 1.25 ? 1.35 : volRatio >= 1.0 ? 1.05 : 0.6;
  const sFlow = clamp(takerDelta * 2.5 * volWeight, -1, 1);

  // 4. Derivatives Crowd Filter
  let sDeriv = 0;
  let derivLabel = 'Derivatives (Neutral)';
  if (deriv && deriv.fundingRate !== null) {
    const frPct = deriv.fundingRate * 100;
    if (frPct > 0.025) {
      sDeriv = clamp(-(frPct - 0.015) * 18, -1, 0);
      derivLabel = `Funding Crowded Long (${frPct.toFixed(3)}%)`;
    } else if (frPct < -0.015) {
      sDeriv = clamp((-frPct - 0.01) * 22, 0, 1);
      derivLabel = `Funding Squeeze Setup (${frPct.toFixed(3)}%)`;
    } else {
      sDeriv = sTrend >= 0 ? 0.25 : -0.25;
      derivLabel = `Funding Healthy (${frPct.toFixed(3)}%)`;
    }
  }

  const raw =
    deriv && deriv.fundingRate !== null
      ? sTrend * 0.32 + sVwap * 0.28 + sFlow * 0.25 + sDeriv * 0.15
      : sTrend * 0.36 + sVwap * 0.32 + sFlow * 0.32;

  // Dampen overall signal strength if relative volume is below average
  const volDampener = volRatio < 0.85 ? 0.72 : 1.0;
  const strength = clamp(Math.round(Math.abs(raw) * 12 * volDampener), 1, 10);

  // Order-Flow Volume Gate: STRONG signals require >= 1.0x volume AND directional taker agreement
  const hasVolumeConfirmation = volRatio >= 1.0;
  const buyFlowAligned = twoBarBuyRatio >= 0.51;
  const sellFlowAligned = twoBarBuyRatio <= 0.49;

  let action = 'HOLD / WAIT';
  let direction = 0;
  if (raw >= 0.16 && sTrend > -0.25) {
    if (strength >= 7 && hasVolumeConfirmation && buyFlowAligned) {
      action = 'STRONG BUY';
    } else {
      action = 'BUY';
    }
    direction = 1;
  } else if (raw <= -0.16 && sTrend < 0.25) {
    if (strength >= 7 && hasVolumeConfirmation && sellFlowAligned) {
      action = 'STRONG SELL';
    } else {
      action = 'SELL';
    }
    direction = -1;
  }

  const stopDist = atr * 1.5;
  const plan =
    direction !== 0
      ? {
          entry: price,
          stopLoss: direction === 1 ? price - stopDist : price + stopDist,
          tp1: direction === 1 ? price + stopDist * 1.5 : price - stopDist * 1.5,
          tp2: direction === 1 ? price + stopDist * 3.0 : price - stopDist * 3.0,
          atr,
        }
      : null;

  const netDeltaCoins = ind.buyVolumes[i] - ind.sellVolumes[i];
  const orderFlow = {
    volRatio,
    buyPct: Math.round(twoBarBuyRatio * 100),
    sellPct: 100 - Math.round(twoBarBuyRatio * 100),
    currentVol: ind.volumes[i],
    avgVol: ind.avgVol20[i],
    netDeltaUsd: netDeltaCoins * price,
    confirmed: hasVolumeConfirmation,
  };

  const factors = [
    { name: '4H Trend Structure (50 EMA)', score: sTrend },
    {
      name: reclaimedUp
        ? 'VWAP Reclaim (Bullish)'
        : reclaimedDown
        ? 'VWAP Rejection (Bearish)'
        : 'Rolling VWAP Position',
      score: sVwap,
    },
    {
      name: `Order Flow (${orderFlow.buyPct}% Buy • ${volRatio.toFixed(2)}x Vol)`,
      score: sFlow,
    },
  ];

  if (deriv && deriv.fundingRate !== null) {
    factors.push({ name: derivLabel, score: sDeriv });
  }

  return {
    price,
    raw,
    strength,
    action,
    direction,
    atr,
    plan,
    orderFlow,
    factors,
  };
}

// Backtests strictly on closed candles, comparing setups under matching volume conditions
function computeProbability(ind, currentDir, currentStrength, currentVolRatio, config) {
  const { horizon, warmup } = config;
  const closedEnd = ind.closes.length - 1;
  if (currentDir === 0) {
    return { probability: null, samples: 0, horizon, totalCandles: closedEnd, volMatched: false };
  }

  const fee = 0.002;
  const isHighVol = currentVolRatio >= 1.0;
  const matches = [];

  for (let i = warmup; i < closedEnd - horizon; i++) {
    const past = evaluateAt(i, ind, null, null);
    if (past.direction === currentDir) {
      const entry = ind.closes[i];
      const exit = ind.closes[i + horizon];
      const netReturn =
        currentDir === 1
          ? (exit - entry) / entry - fee
          : (entry - exit) / entry - fee;
      matches.push({
        strength: past.strength,
        highVol: past.orderFlow.volRatio >= 1.0,
        win: netReturn > 0,
      });
    }
  }

  // Compare against historical setups with similar volume & strength first
  const volAndStrengthPool = matches.filter(
    m => m.highVol === isHighVol && m.strength >= Math.max(4, currentStrength - 1)
  );
  const volOnlyPool = matches.filter(m => m.highVol === isHighVol);
  const pool =
    volAndStrengthPool.length >= 12
      ? volAndStrengthPool
      : volOnlyPool.length >= 12
      ? volOnlyPool
      : matches;

  if (!pool.length) {
    return { probability: 50, samples: 0, horizon, totalCandles: closedEnd, volMatched: false };
  }

  const wins = pool.filter(m => m.win).length;
  return {
    probability: Math.round((wins / pool.length) * 100),
    samples: pool.length,
    horizon,
    totalCandles: closedEnd,
    volMatched: volOnlyPool.length >= 12,
  };
}

async function fetchCandlesWithLive(symbol, interval, totalNeeded) {
  let all = [];
  let endTime;

  while (all.length < totalNeeded + 1) {
    const batchSize = Math.min(1000, totalNeeded + 1 - all.length);
    const url =
      `https://data-api.binance.vision/api/v3/klines?symbol=${symbol}&interval=${interval}&limit=${batchSize}` +
      (endTime ? `&endTime=${endTime}` : '');

    const res = await fetch(url);
    if (!res.ok) throw new Error('Network error');
    const rows = await res.json();
    if (!rows.length) break;

    all = [...rows, ...all];
    endTime = rows[0][0] - 1;
  }

  return all;
}

async function fetch4HTrendBias(symbol) {
  try {
    const res = await fetch(
      `https://data-api.binance.vision/api/v3/klines?symbol=${symbol}&interval=4h&limit=80`
    );
    if (!res.ok) return null;
    const rows = await res.json();
    if (!rows.length) return null;
    const closes = rows.map(r => Number(r[4]));
    const ema50 = calcEmaSeries(closes, 50);
    const last = closes.length - 1;
    const dist = (closes[last] - ema50[last]) / ema50[last];
    const slope = (ema50[last] - ema50[last - 3]) / ema50[last - 3];
    return clamp(dist * 35 + slope * 80, -1, 1);
  } catch {
    return null;
  }
}

async function fetchDerivativesData(symbol) {
  try {
    const [frRes, oiRes] = await Promise.all([
      fetch(`https://fapi.binance.com/fapi/v1/fundingRate?symbol=${symbol}&limit=1`),
      fetch(`https://fapi.binance.com/fapi/v1/openInterest?symbol=${symbol}`),
    ]);
    let fundingRate = null;
    let openInterest = null;
    if (frRes.ok) {
      const frJson = await frRes.json();
      if (Array.isArray(frJson) && frJson.length) {
        fundingRate = Number(frJson[0].fundingRate);
      }
    }
    if (oiRes.ok) {
      const oiJson = await oiRes.json();
      if (oiJson?.openInterest) {
        openInterest = Number(oiJson.openInterest);
      }
    }
    return { fundingRate, openInterest };
  } catch {
    return { fundingRate: null, openInterest: null };
  }
}

function evaluateHeldPosition(pos, currentPrice, signalData) {
  if (!pos || !currentPrice) return null;
  const isLong = pos.side === 'LONG';
  const entry = pos.entry;
  const atr = signalData?.atr || entry * 0.006;
  const defaultStopDist = atr * 1.5;

  const stopPrice = pos.stopLoss
    ? pos.stopLoss
    : isLong
    ? entry - defaultStopDist
    : entry + defaultStopDist;

  const targetPrice = pos.takeProfit
    ? pos.takeProfit
    : isLong
    ? entry + defaultStopDist * 2.5
    : entry - defaultStopDist * 2.5;

  const pnlDiff = isLong ? currentPrice - entry : entry - currentPrice;
  const pnlPct = (pnlDiff / entry) * 100;
  const riskUnit = Math.abs(entry - stopPrice) || defaultStopDist;
  const rMultiple = pnlDiff / riskUnit;

  const hitStop = isLong ? currentPrice <= stopPrice : currentPrice >= stopPrice;
  const hitFullTarget = isLong ? currentPrice >= targetPrice : currentPrice <= targetPrice;
  const strongReversal =
    (isLong && signalData?.action === 'STRONG SELL') ||
    (!isLong && signalData?.action === 'STRONG BUY');
  const mildReversal =
    (isLong && signalData?.direction === -1) ||
    (!isLong && signalData?.direction === 1);

  let advice = 'HOLD POSITION';
  let badgeBg = '#e0f2fe';
  let badgeColor = '#0369a1';
  let reason = `Trade is within normal range (${rMultiple >= 0 ? '+' : ''}${rMultiple.toFixed(2)}R). Trail stop at $${fmtPrice(stopPrice)}.`;

  if (hitStop) {
    advice = 'STOP LOSS HIT — EXIT NOW';
    badgeBg = '#fee2e2';
    badgeColor = '#c0362c';
    reason = `Price breached your stop level ($${fmtPrice(stopPrice)}). Cut the loss to protect capital.`;
  } else if (hitFullTarget || rMultiple >= 2.5) {
    advice = 'TAKE FULL PROFIT';
    badgeBg = '#dcfce7';
    badgeColor = '#0a7d55';
    reason = `Target reached (+${rMultiple.toFixed(2)}R / +${pnlPct.toFixed(2)}%). Close position to lock in gains.`;
  } else if (strongReversal) {
    advice = 'EXIT POSITION (REVERSAL)';
    badgeBg = '#fee2e2';
    badgeColor = '#c0362c';
    reason = `High-volume market structure flipped to ${signalData.action}. Exit early before stop-loss is hit.`;
  } else if (rMultiple >= 1.3) {
    advice = 'TAKE PARTIAL PROFIT (50%)';
    badgeBg = '#dcfce7';
    badgeColor = '#0a7d55';
    reason = `Up +${rMultiple.toFixed(2)}R (+${pnlPct.toFixed(2)}%). Book half now and move Stop-Loss to Entry ($${fmtPrice(entry)}).`;
  } else if (mildReversal && pnlPct > 0.2) {
    advice = 'LOCK IN SMALL PROFIT / TIGHTEN SL';
    badgeBg = '#fef3c7';
    badgeColor = '#b45309';
    reason = `Order flow is turning against your ${pos.side}. Move Stop-Loss to breakeven ($${fmtPrice(entry)}).`;
  }

  return {
    pnlDiff,
    pnlPct,
    rMultiple,
    stopPrice,
    targetPrice,
    advice,
    badgeBg,
    badgeColor,
    reason,
  };
}

const colour = n => (n > 0.15 ? '#0a7d55' : n < -0.15 ? '#c0362c' : '#667085');

const fmtPrice = n =>
  n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const fmtCompactUsd = n => {
  const abs = Math.abs(n);
  const sign = n >= 0 ? '+' : '-';
  if (abs >= 1e6) return `${sign}$${(abs / 1e6).toFixed(2)}M`;
  if (abs >= 1e3) return `${sign}$${(abs / 1e3).toFixed(1)}K`;
  return `${sign}$${abs.toFixed(0)}`;
};

function Chips({ items, value, onPick }) {
  return (
    <View style={s.row}>
      {items.map(i => (
        <Pressable key={i} onPress={() => onPick(i)} style={[s.chip, i === value && s.chipOn]}>
          <Text style={i === value ? s.chipText : s.chipTextOff}>{i.replace('USDT', '')}</Text>
        </Pressable>
      ))}
    </View>
  );
}

function StrengthMeter({ strength, direction }) {
  const activeColor = direction > 0 ? '#0a7d55' : direction < 0 ? '#c0362c' : '#667085';
  return (
    <View style={s.meterWrap}>
      <View style={s.meterHeader}>
        <Text style={s.meterLabel}>Setup Quality</Text>
        <Text style={[s.meterValue, { color: activeColor }]}>{strength} / 10</Text>
      </View>
      <View style={s.meterBar}>
        {Array.from({ length: 10 }, (_, idx) => (
          <View
            key={idx}
            style={[
              s.meterSeg,
              { backgroundColor: idx < strength ? activeColor : '#e2e8f0' },
            ]}
          />
        ))}
      </View>
    </View>
  );
}

function CandlestickModal({ visible, coin, initialFrame, onClose }) {
  const [chartFrame, setChartFrame] = useState(initialFrame);
  const [candles, setCandles] = useState([]);
  const [livePrice, setLivePrice] = useState(null);
  const [loading, setLoading] = useState(false);
  const wsRef = useRef(null);

  const stopStream = useCallback(() => {
    if (wsRef.current) {
      wsRef.current.close();
      wsRef.current = null;
    }
  }, []);

  const startStream = useCallback(
    async (symbol, interval) => {
      stopStream();
      setLoading(true);
      let active = true;

      try {
        const res = await fetch(
          `https://data-api.binance.vision/api/v3/klines?symbol=${symbol}&interval=${interval}&limit=36`
        );
        const rows = await res.json();
        if (active && Array.isArray(rows)) {
          const parsed = rows.map(k => ({
            time: k[0],
            open: Number(k[1]),
            high: Number(k[2]),
            low: Number(k[3]),
            close: Number(k[4]),
          }));
          setCandles(parsed);
          if (parsed.length) {
            setLivePrice(parsed[parsed.length - 1].close);
          }
        }
      } catch {
        // Keep previous state on transient network drop
      } finally {
        if (active) setLoading(false);
      }

      const ws = new WebSocket(
        `wss://stream.binance.com:9443/ws/${symbol.toLowerCase()}@kline_${interval}`
      );
      wsRef.current = ws;

      ws.onmessage = event => {
        try {
          const msg = JSON.parse(event.data);
          if (!msg.k) return;
          const k = msg.k;
          const next = {
            time: k.t,
            open: Number(k.o),
            high: Number(k.h),
            low: Number(k.l),
            close: Number(k.c),
          };
          setLivePrice(next.close);
          setCandles(prev => {
            if (!prev.length) return [next];
            const last = prev[prev.length - 1];
            if (last.time === next.time) {
              return [...prev.slice(0, -1), next];
            }
            return [...prev.slice(1), next];
          });
        } catch {
          // Ignore malformed frames
        }
      };

      return () => {
        active = false;
      };
    },
    [stopStream]
  );

  useEffect(() => {
    if (visible) {
      setChartFrame(initialFrame);
      startStream(coin, initialFrame);
    } else {
      stopStream();
    }
    return () => stopStream();
  }, [visible, coin, initialFrame, startStream, stopStream]);

  const handleFramePick = tf => {
    setChartFrame(tf);
    startStream(coin, tf);
  };

  const handleClose = () => {
    stopStream();
    onClose();
  };

  const highs = candles.map(c => c.high);
  const lows = candles.map(c => c.low);
  const maxPrice = highs.length ? Math.max(...highs) : 1;
  const minPrice = lows.length ? Math.min(...lows) : 0;
  const range = maxPrice - minPrice || 1;
  const chartHeight = 230;
  const latest = candles[candles.length - 1];

  const liveLineBottom =
    livePrice !== null
      ? clamp(((livePrice - minPrice) / range) * chartHeight, 0, chartHeight)
      : null;

  return (
    <Modal visible={visible} animationType="slide" transparent onRequestClose={handleClose}>
      <View style={s.modalBackdrop}>
        <View style={s.modalSheet}>
          <View style={s.modalHeader}>
            <View>
              <View style={s.liveBadge}>
                <View style={s.liveDot} />
                <Text style={s.liveText}>
                  REAL-TIME CHART • {coin.replace('USDT', ' / USDT')}
                </Text>
              </View>
              <Text style={s.modalPrice}>
                ${livePrice !== null ? fmtPrice(livePrice) : '---'}
              </Text>
            </View>
            <Pressable onPress={handleClose} style={s.closeBtn}>
              <Text style={s.closeBtnText}>Close</Text>
            </Pressable>
          </View>

          <Chips items={FRAMES} value={chartFrame} onPick={handleFramePick} />

          {latest && (
            <View style={s.ohlcRow}>
              <Text style={s.ohlcText}>O: ${fmtPrice(latest.open)}</Text>
              <Text style={s.ohlcText}>H: ${fmtPrice(latest.high)}</Text>
              <Text style={s.ohlcText}>L: ${fmtPrice(latest.low)}</Text>
              <Text style={s.ohlcText}>C: ${fmtPrice(latest.close)}</Text>
            </View>
          )}

          <View style={[s.chartBox, { height: chartHeight + 24 }]}>
            {loading && !candles.length ? (
              <ActivityIndicator size="large" color="#17365d" />
            ) : (
              <View style={[s.chartInner, { height: chartHeight }]}>
                {liveLineBottom !== null && (
                  <View style={[s.liveLine, { bottom: liveLineBottom }]} />
                )}

                {candles.map((c, idx) => {
                  const isUp = c.close >= c.open;
                  const barColor = isUp ? '#0a7d55' : '#c0362c';

                  const wickBottom = ((c.low - minPrice) / range) * chartHeight;
                  const wickHeight = Math.max(((c.high - c.low) / range) * chartHeight, 2);

                  const bodyLow = Math.min(c.open, c.close);
                  const bodyHigh = Math.max(c.open, c.close);
                  const bodyBottom = ((bodyLow - minPrice) / range) * chartHeight;
                  const bodyHeight = Math.max(((bodyHigh - bodyLow) / range) * chartHeight, 3);

                  return (
                    <View key={c.time || idx} style={[s.candleCol, { height: chartHeight }]}>
                      <View
                        style={[
                          s.wick,
                          {
                            bottom: wickBottom,
                            height: wickHeight,
                            backgroundColor: barColor,
                          },
                        ]}
                      />
                      <View
                        style={[
                          s.body,
                          {
                            bottom: bodyBottom,
                            height: bodyHeight,
                            backgroundColor: barColor,
                          },
                        ]}
                      />
                    </View>
                  );
                })}
              </View>
            )}
          </View>

          <View style={s.rangeRow}>
            <Text style={s.muted}>Range Low: ${fmtPrice(minPrice)}</Text>
            <Text style={s.muted}>Range High: ${fmtPrice(maxPrice)}</Text>
          </View>
        </View>
      </View>
    </Modal>
  );
}

function Signals() {
  const [coin, setCoin] = useState(COINS[0]);
  const [frame, setFrame] = useState('15m');
  const [data, setData] = useState(null);
  const [ticker, setTicker] = useState(null);
  const [updatedAt, setUpdatedAt] = useState('');
  const [error, setError] = useState('');
  const [chartOpen, setChartOpen] = useState(false);

  const [alertsEnabled, setAlertsEnabled] = useState(false);
  const lastAlertKeyRef = useRef('');

  const [positions, setPositions] = useState({});
  const [posFormOpen, setPosFormOpen] = useState(false);
  const [posSide, setPosSide] = useState('LONG');
  const [entryInput, setEntryInput] = useState('');
  const [stopInput, setStopInput] = useState('');
  const [targetInput, setTargetInput] = useState('');

  useEffect(() => {
    if (Platform.OS === 'android') {
      Notifications.setNotificationChannelAsync('strong-signals', {
        name: 'Strong Buy & Sell Alerts',
        importance: Notifications.AndroidImportance.HIGH,
        sound: 'default',
        vibrationPattern: [0, 250, 250, 250],
        lightColor: '#17365d',
      }).catch(() => {});
    }
  }, []);

  const toggleAlerts = async () => {
    if (alertsEnabled) {
      setAlertsEnabled(false);
      lastAlertKeyRef.current = '';
      return;
    }

    const { status: existing } = await Notifications.getPermissionsAsync();
    let finalStatus = existing;
    if (existing !== 'granted') {
      const { status } = await Notifications.requestPermissionsAsync();
      finalStatus = status;
    }

    if (finalStatus !== 'granted') {
      Alert.alert(
        'Permission Required',
        'Enable notifications for Crypto Signals in your phone Settings to receive Strong Buy/Sell alerts.'
      );
      return;
    }

    setAlertsEnabled(true);
    await Notifications.scheduleNotificationAsync({
      content: {
        title: 'Strong Signal Alerts Enabled',
        body: 'You will be notified with sound when a high-volume STRONG BUY or STRONG SELL triggers.',
        sound: 'default',
      },
      trigger: null,
    });
  };

  useEffect(() => {
    let live = true;
    setTicker(null);

    const pollTicker = async () => {
      try {
        const res = await fetch(
          `https://data-api.binance.vision/api/v3/ticker/24hr?symbol=${coin}`
        );
        if (!res.ok) return;
        const json = await res.json();
        if (live) {
          setTicker({
            price: Number(json.lastPrice),
            changePct: Number(json.priceChangePercent),
          });
          setUpdatedAt(new Date().toLocaleTimeString());
        }
      } catch {
        // Ignore transient ticker drops
      }
    };

    pollTicker();
    const fastTimer = setInterval(pollTicker, 3000);
    return () => {
      live = false;
      clearInterval(fastTimer);
    };
  }, [coin]);

  const loadSignals = useCallback(async (isMounted = () => true) => {
    const cfg = FRAME_CONFIG[frame];
    try {
      const [rows, htfBias, deriv] = await Promise.all([
        fetchCandlesWithLive(coin, frame, cfg.candles),
        fetch4HTrendBias(coin),
        fetchDerivativesData(coin),
      ]);

      if (isMounted()) {
        const ind = precomputeSeries(rows, cfg.vwapWin);
        const current = evaluateAt(ind.closes.length - 1, ind, htfBias, deriv);
        const stats = computeProbability(
          ind,
          current.direction,
          current.strength,
          current.orderFlow.volRatio,
          cfg
        );
        const nextData = { ...current, ...stats, deriv };
        setData(nextData);
        setUpdatedAt(new Date().toLocaleTimeString());
        setError('');

        if (
          alertsEnabled &&
          (nextData.action === 'STRONG BUY' || nextData.action === 'STRONG SELL')
        ) {
          const alertKey = `${coin}-${frame}-${nextData.action}`;
          if (lastAlertKeyRef.current !== alertKey) {
            lastAlertKeyRef.current = alertKey;
            const pairName = coin.replace('USDT', '/USDT');
            Notifications.scheduleNotificationAsync({
              content: {
                title: `${nextData.action} • ${pairName} (${frame})`,
                body: `Price: $${fmtPrice(nextData.price)} | Vol: ${nextData.orderFlow.volRatio.toFixed(
                  2
                )}x | TP1: $${fmtPrice(nextData.plan.tp1)}`,
                sound: 'default',
              },
              trigger: null,
            }).catch(() => {});
          }
        } else if (nextData.direction === 0) {
          lastAlertKeyRef.current = '';
        }
      }
    } catch {
      if (isMounted()) {
        setError('Prices could not load. Check your connection.');
      }
    }
  }, [coin, frame, alertsEnabled]);

  useEffect(() => {
    let live = true;
    setData(null);
    setError('');
    loadSignals(() => live);
    const timer = setInterval(() => loadSignals(() => live), 10000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [loadSignals]);

  const livePrice = ticker?.price ?? data?.price;
  const changePct = ticker?.changePct;
  const activePos = positions[coin] || null;
  const posAdvice = evaluateHeldPosition(activePos, livePrice, data);

  const openPositionEditor = () => {
    if (activePos) {
      setPosSide(activePos.side);
      setEntryInput(String(activePos.entry));
      setStopInput(activePos.stopLoss ? String(activePos.stopLoss) : '');
      setTargetInput(activePos.takeProfit ? String(activePos.takeProfit) : '');
    } else {
      setPosSide(data?.direction === -1 ? 'SHORT' : 'LONG');
      setEntryInput(livePrice ? livePrice.toFixed(2) : '');
      setStopInput('');
      setTargetInput('');
    }
    setPosFormOpen(true);
  };

  const savePosition = () => {
    const entryNum = parseFloat(entryInput);
    if (!entryNum || entryNum <= 0) {
      Alert.alert('Invalid Entry Price', 'Enter the price at which you opened your trade.');
      return;
    }
    const stopNum = parseFloat(stopInput);
    const targetNum = parseFloat(targetInput);
    setPositions(prev => ({
      ...prev,
      [coin]: {
        side: posSide,
        entry: entryNum,
        stopLoss: stopNum > 0 ? stopNum : null,
        takeProfit: targetNum > 0 ? targetNum : null,
      },
    }));
    setPosFormOpen(false);
  };

  const closeTrackedPosition = () => {
    setPositions(prev => {
      const copy = { ...prev };
      delete copy[coin];
      return copy;
    });
    setPosFormOpen(false);
  };

  return (
    <ScrollView style={s.page} contentContainerStyle={s.pageContent}>
      <Chips items={COINS} value={coin} onPick={setCoin} />
      <Chips items={FRAMES} value={frame} onPick={setFrame} />

      <View style={s.liveBar}>
        <View style={s.liveBadge}>
          <View style={s.liveDot} />
          <Text style={s.liveText}>LIVE {updatedAt ? `• ${updatedAt}` : ''}</Text>
        </View>
        <View style={{ flexDirection: 'row', gap: 6 }}>
          <Pressable
            onPress={toggleAlerts}
            style={[
              s.alertBtn,
              { backgroundColor: alertsEnabled ? '#dcfce7' : '#e2e8f0' },
            ]}
          >
            <Text
              style={[
                s.alertBtnText,
                { color: alertsEnabled ? '#0a7d55' : '#334155' },
              ]}
            >
              {alertsEnabled ? '🔔 Alerts ON' : '🔕 Alerts OFF'}
            </Text>
          </Pressable>
          <Pressable onPress={() => loadSignals()} style={s.refreshBtn}>
            <Text style={s.refreshText}>↻</Text>
          </Pressable>
        </View>
      </View>

      {livePrice !== undefined && (
        <Pressable
          onPress={() => setChartOpen(true)}
          style={({ pressed }) => [
            s.card,
            { paddingVertical: 12, opacity: pressed ? 0.85 : 1 },
          ]}
        >
          <View style={s.priceRow}>
            <View>
              <Text style={s.priceLabel}>
                {coin.replace('USDT', ' / USDT')} Live Price • Tap for Chart ↗
              </Text>
              <Text style={s.livePrice}>${fmtPrice(livePrice)}</Text>
            </View>
            {changePct !== undefined && (
              <View
                style={[
                  s.changePill,
                  { backgroundColor: changePct >= 0 ? '#dcfce7' : '#fee2e2' },
                ]}
              >
                <Text
                  style={[
                    s.changeText,
                    { color: changePct >= 0 ? '#0a7d55' : '#c0362c' },
                  ]}
                >
                  {changePct >= 0 ? '+' : ''}
                  {changePct.toFixed(2)}% (24h)
                </Text>
              </View>
            )}
          </View>
        </Pressable>
      )}

      {/* Active Held Position Advisor Card */}
      <View style={[s.card, { paddingVertical: 12 }]}>
        <View style={s.posHeader}>
          <Text style={s.posTitle}>My {coin.replace('USDT', '')} Position</Text>
          <Pressable onPress={openPositionEditor} style={s.posActionBtn}>
            <Text style={s.posActionText}>
              {activePos ? 'Edit / Close' : '+ Track Position'}
            </Text>
          </Pressable>
        </View>

        {posFormOpen ? (
          <View style={{ marginTop: 10 }}>
            <View style={{ flexDirection: 'row', gap: 8, marginBottom: 8 }}>
              {['LONG', 'SHORT'].map(side => (
                <Pressable
                  key={side}
                  onPress={() => setPosSide(side)}
                  style={[
                    s.sideBtn,
                    posSide === side && {
                      backgroundColor: side === 'LONG' ? '#0a7d55' : '#c0362c',
                    },
                  ]}
                >
                  <Text
                    style={{
                      fontWeight: '700',
                      color: posSide === side ? '#fff' : '#334155',
                    }}
                  >
                    {side === 'LONG' ? 'LONG (BUY)' : 'SHORT (SELL)'}
                  </Text>
                </Pressable>
              ))}
            </View>

            <TextInput
              value={entryInput}
              onChangeText={setEntryInput}
              placeholder="Entry Price (required, e.g. 50120)"
              placeholderTextColor="#94a3b8"
              keyboardType="decimal-pad"
              style={s.input}
            />
            <View style={{ flexDirection: 'row', gap: 8, marginTop: 8 }}>
              <TextInput
                value={stopInput}
                onChangeText={setStopInput}
                placeholder="Stop-Loss (optional)"
                placeholderTextColor="#94a3b8"
                keyboardType="decimal-pad"
                style={[s.input, { flex: 1 }]}
              />
              <TextInput
                value={targetInput}
                onChangeText={setTargetInput}
                placeholder="Take-Profit (optional)"
                placeholderTextColor="#94a3b8"
                keyboardType="decimal-pad"
                style={[s.input, { flex: 1 }]}
              />
            </View>

            <View style={{ flexDirection: 'row', gap: 8, marginTop: 10 }}>
              <Pressable onPress={savePosition} style={s.savePosBtn}>
                <Text style={{ color: '#fff', fontWeight: '700' }}>Save Position</Text>
              </Pressable>
              {activePos && (
                <Pressable onPress={closeTrackedPosition} style={s.clearPosBtn}>
                  <Text style={{ color: '#c0362c', fontWeight: '700' }}>Remove</Text>
                </Pressable>
              )}
              <Pressable onPress={() => setPosFormOpen(false)} style={s.cancelPosBtn}>
                <Text style={{ color: '#475569', fontWeight: '600' }}>Cancel</Text>
              </Pressable>
            </View>
          </View>
        ) : activePos && posAdvice ? (
          <View style={{ marginTop: 8 }}>
            <View style={s.posMetaRow}>
              <Text style={s.posMetaText}>
                {activePos.side} @ ${fmtPrice(activePos.entry)}
              </Text>
              <Text
                style={{
                  fontWeight: '800',
                  fontSize: 13,
                  color: posAdvice.pnlDiff >= 0 ? '#0a7d55' : '#c0362c',
                }}
              >
                {posAdvice.pnlDiff >= 0 ? '+' : ''}
                {posAdvice.pnlPct.toFixed(2)}% ({posAdvice.rMultiple >= 0 ? '+' : ''}
                {posAdvice.rMultiple.toFixed(2)}R)
              </Text>
            </View>

            <View style={[s.adviceBanner, { backgroundColor: posAdvice.badgeBg }]}>
              <Text style={[s.adviceTitle, { color: posAdvice.badgeColor }]}>
                {posAdvice.advice}
              </Text>
              <Text style={s.adviceReason}>{posAdvice.reason}</Text>
            </View>
          </View>
        ) : (
          <Text style={s.posHint}>
            Tap "+ Track Position" if you are currently in a trade to get live Take-Profit, Stop-Loss, or Exit alerts.
          </Text>
        )}
      </View>

      {!data ? (
        <Text style={s.status}>
          {error || `Analyzing 4H trend, VWAP & order flow (${FRAME_CONFIG[frame].candles} candles)…`}
        </Text>
      ) : (
        <>
          <View style={s.card}>
            <View style={s.signalTopRow}>
              <Text style={[s.signal, { color: colour(data.raw) }]}>{data.action}</Text>
              <View
                style={[
                  s.volBadge,
                  { backgroundColor: data.orderFlow.confirmed ? '#dcfce7' : '#fef3c7' },
                ]}
              >
                <Text
                  style={[
                    s.volBadgeText,
                    { color: data.orderFlow.confirmed ? '#0a7d55' : '#b45309' },
                  ]}
                >
                  {data.orderFlow.confirmed
                    ? `✓ Vol ${data.orderFlow.volRatio.toFixed(2)}x`
                    : `⚠ Low Vol ${data.orderFlow.volRatio.toFixed(2)}x`}
                </Text>
              </View>
            </View>

            <StrengthMeter strength={data.strength} direction={data.direction} />

            {/* Live Order-Flow Volume Comparison Box */}
            <View style={s.flowBox}>
              <View style={s.flowHeader}>
                <Text style={s.flowTitle}>Order-Flow Volume Comparison</Text>
                <Text
                  style={[
                    s.flowDelta,
                    { color: data.orderFlow.netDeltaUsd >= 0 ? '#0a7d55' : '#c0362c' },
                  ]}
                >
                  Delta {fmtCompactUsd(data.orderFlow.netDeltaUsd)}
                </Text>
              </View>

              <View style={s.flowBarTrack}>
                <View
                  style={[
                    s.flowBarBuy,
                    { flex: Math.max(data.orderFlow.buyPct, 5) },
                  ]}
                />
                <View
                  style={[
                    s.flowBarSell,
                    { flex: Math.max(data.orderFlow.sellPct, 5) },
                  ]}
                />
              </View>

              <View style={s.flowLabelsRow}>
                <Text style={s.flowBuyLabel}>
                  Taker Buy: {data.orderFlow.buyPct}%
                </Text>
                <Text style={s.flowVolRatio}>
                  {data.orderFlow.volRatio.toFixed(2)}x Avg Vol
                </Text>
                <Text style={s.flowSellLabel}>
                  Taker Sell: {data.orderFlow.sellPct}%
                </Text>
              </View>
            </View>

            {data.plan && (
              <View style={s.planBox}>
                <Text style={s.planTitle}>ATR Risk-Managed Trade Plan (1.5x ATR Stop)</Text>
                <View style={s.planGrid}>
                  <View style={s.planCell}>
                    <Text style={s.planCellLabel}>ENTRY</Text>
                    <Text style={s.planCellVal}>${fmtPrice(data.plan.entry)}</Text>
                  </View>
                  <View style={s.planCell}>
                    <Text style={s.planCellLabel}>STOP-LOSS</Text>
                    <Text style={[s.planCellVal, { color: '#c0362c' }]}>
                      ${fmtPrice(data.plan.stopLoss)}
                    </Text>
                  </View>
                  <View style={s.planCell}>
                    <Text style={s.planCellLabel}>TP 1 (1.5R)</Text>
                    <Text style={[s.planCellVal, { color: '#0a7d55' }]}>
                      ${fmtPrice(data.plan.tp1)}
                    </Text>
                  </View>
                  <View style={s.planCell}>
                    <Text style={s.planCellLabel}>TP 2 (3.0R)</Text>
                    <Text style={[s.planCellVal, { color: '#0a7d55' }]}>
                      ${fmtPrice(data.plan.tp2)}
                    </Text>
                  </View>
                </View>
              </View>
            )}

            <View style={s.probBox}>
              <Text style={s.probLabel}>
                {data.volMatched ? 'Volume-Matched Setup Win Rate' : 'Historical Setup Win Rate'}
              </Text>
              <Text style={s.probValue}>
                {data.probability !== null ? `${data.probability}%` : 'N/A (Wait)'}
              </Text>
              <Text style={s.probSub}>
                {data.probability !== null
                  ? `Tested across ${data.totalCandles.toLocaleString()} closed ${frame} candles (${data.samples} matching setups, ${data.horizon}-candle window, net of 0.2% fee)`
                  : '4H trend, VWAP reclaim, and order flow are not aligned yet.'}
              </Text>
            </View>
          </View>

          <Text style={s.sectionTitle}>Strategy Pillar Breakdown ({frame})</Text>
          {data.factors.map(f => (
            <View key={f.name} style={s.line}>
              <Text style={s.factorName}>{f.name}</Text>
              <Text style={{ color: colour(f.score), fontWeight: '600' }}>
                {f.score > 0.15 ? 'Bullish' : f.score < -0.15 ? 'Bearish' : 'Neutral'} (
                {Math.round(Math.abs(f.score) * 10)}/10)
              </Text>
            </View>
          ))}

          <Text style={s.disclaimer}>
            Educational tool only. Risk max 1% per trade; past win rates do not guarantee future results.
          </Text>
        </>
      )}

      <CandlestickModal
        visible={chartOpen}
        coin={coin}
        initialFrame={frame}
        onClose={() => setChartOpen(false)}
      />
    </ScrollView>
  );
}

const tag = (xml, name) =>
  (xml.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`))?.[1] || '')
    .replace(/<!\[CDATA\[|\]\]>/g, '')
    .replace(/&amp;/g, '&')
    .trim();

function News({ expertsOnly }) {
  const [items, setItems] = useState(null);

  useEffect(() => {
    let live = true;
    const load = async () => {
      const results = await Promise.allSettled(
        FEEDS.map(async ([source, url]) => {
          const xml = await (await fetch(url)).text();
          return xml.split('<item>').slice(1).map(x => {
            const parsed = Date.parse(tag(x, 'pubDate'));
            return {
              source,
              title: tag(x, 'title'),
              link: tag(x, 'link'),
              ts: Number.isNaN(parsed) ? 0 : parsed,
            };
          });
        })
      );
      if (live) {
        setItems(results.flatMap(r => r.value || []).sort((a, b) => b.ts - a.ts));
      }
    };
    load();
    const timer = setInterval(load, 120000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, []);

  const shown = expertsOnly
    ? items?.filter(i => /analy|predict|forecast|outlook|strategist|says/i.test(i.title))
    : items;

  return (
    <FlatList
      style={s.page}
      data={shown || []}
      keyExtractor={(i, n) => i.link + n}
      ListEmptyComponent={<Text style={s.status}>{items ? 'No stories found.' : 'Loading…'}</Text>}
      renderItem={({ item }) => (
        <Pressable style={s.story} onPress={() => Linking.openURL(item.link)}>
          <Text style={s.title}>{item.title}</Text>
          <Text style={s.muted}>
            {item.source}
            {item.ts ? ` • ${new Date(item.ts).toLocaleString()}` : ''}
          </Text>
        </Pressable>
      )}
    />
  );
}

export default function App() {
  const [tab, setTab] = useState('Signals');
  return (
    <SafeAreaProvider>
      <SafeAreaView style={s.app}>
        <View style={s.header}>
          <Image source={require('./logo.png')} style={s.logo} />
          <Text style={s.appName}>Crypto Signals</Text>
        </View>
        {tab === 'Signals' ? <Signals /> : <News key={tab} expertsOnly={tab === 'Expert views'} />}
        <Chips items={['Signals', 'News', 'Expert views']} value={tab} onPick={setTab} />
      </SafeAreaView>
    </SafeAreaProvider>
  );
}

const s = StyleSheet.create({
  app: { flex: 1, backgroundColor: '#f8fafc' },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderColor: '#e2e8f0',
    backgroundColor: '#fff',
  },
  logo: { width: 28, height: 28, borderRadius: 6 },
  appName: { fontSize: 17, fontWeight: '700', color: '#17365d' },
  page: { flex: 1, paddingHorizontal: 16 },
  pageContent: { paddingTop: 8, paddingBottom: 24 },
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, paddingVertical: 6, justifyContent: 'center' },
  chip: { paddingVertical: 8, paddingHorizontal: 14, borderRadius: 8, backgroundColor: '#e2e8f0' },
  chipOn: { backgroundColor: '#17365d' },
  chipText: { color: '#fff', fontWeight: '600' },
  chipTextOff: { color: '#1e293b' },
  liveBar: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginTop: 6,
    paddingHorizontal: 2,
  },
  liveBadge: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  liveDot: { width: 8, height: 8, borderRadius: 4, backgroundColor: '#16a34a' },
  liveText: { fontSize: 11, fontWeight: '700', color: '#15803d', letterSpacing: 0.4 },
  alertBtn: { paddingVertical: 4, paddingHorizontal: 10, borderRadius: 6 },
  alertBtnText: { fontSize: 12, fontWeight: '700' },
  refreshBtn: { paddingVertical: 4, paddingHorizontal: 10, borderRadius: 6, backgroundColor: '#e2e8f0' },
  refreshText: { fontSize: 12, fontWeight: '700', color: '#1e293b' },
  status: { textAlign: 'center', marginTop: 40, color: '#64748b' },
  card: {
    backgroundColor: '#fff',
    borderRadius: 14,
    padding: 16,
    marginTop: 10,
    borderWidth: 1,
    borderColor: '#e2e8f0',
  },
  priceRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  priceLabel: { fontSize: 12, fontWeight: '600', color: '#64748b' },
  livePrice: { fontSize: 22, fontWeight: '800', color: '#0f172a', marginTop: 2 },
  changePill: { paddingVertical: 4, paddingHorizontal: 10, borderRadius: 8 },
  changeText: { fontSize: 13, fontWeight: '700' },
  posHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  posTitle: { fontSize: 13, fontWeight: '700', color: '#1e293b' },
  posActionBtn: {
    backgroundColor: '#f1f5f9',
    paddingVertical: 4,
    paddingHorizontal: 10,
    borderRadius: 6,
  },
  posActionText: { fontSize: 12, fontWeight: '700', color: '#17365d' },
  posHint: { fontSize: 12, color: '#64748b', marginTop: 6 },
  sideBtn: {
    flex: 1,
    paddingVertical: 8,
    borderRadius: 8,
    backgroundColor: '#e2e8f0',
    alignItems: 'center',
  },
  input: {
    borderWidth: 1,
    borderColor: '#cbd5e1',
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: 13,
    color: '#0f172a',
    backgroundColor: '#f8fafc',
  },
  savePosBtn: {
    flex: 2,
    backgroundColor: '#17365d',
    paddingVertical: 9,
    borderRadius: 8,
    alignItems: 'center',
  },
  clearPosBtn: {
    flex: 1,
    backgroundColor: '#fee2e2',
    paddingVertical: 9,
    borderRadius: 8,
    alignItems: 'center',
  },
  cancelPosBtn: {
    flex: 1,
    backgroundColor: '#e2e8f0',
    paddingVertical: 9,
    borderRadius: 8,
    alignItems: 'center',
  },
  posMetaRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 8,
  },
  posMetaText: { fontSize: 12, fontWeight: '700', color: '#334155' },
  adviceBanner: {
    padding: 10,
    borderRadius: 10,
  },
  adviceTitle: { fontSize: 14, fontWeight: '800' },
  adviceReason: { fontSize: 12, color: '#334155', marginTop: 2 },
  signalTopRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 8,
  },
  signal: { fontSize: 30, fontWeight: '800' },
  volBadge: {
    paddingVertical: 4,
    paddingHorizontal: 8,
    borderRadius: 8,
  },
  volBadgeText: { fontSize: 11, fontWeight: '700' },
  meterWrap: { marginTop: 14 },
  meterHeader: { flexDirection: 'row', justifyContent: 'space-between', marginBottom: 6 },
  meterLabel: { fontSize: 13, fontWeight: '600', color: '#334155' },
  meterValue: { fontSize: 14, fontWeight: '700' },
  meterBar: { flexDirection: 'row', gap: 4 },
  meterSeg: { flex: 1, height: 8, borderRadius: 4 },
  flowBox: {
    marginTop: 14,
    padding: 12,
    borderRadius: 10,
    backgroundColor: '#f8fafc',
    borderWidth: 1,
    borderColor: '#e2e8f0',
  },
  flowHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 8,
  },
  flowTitle: {
    fontSize: 11,
    fontWeight: '700',
    color: '#475569',
    textTransform: 'uppercase',
  },
  flowDelta: { fontSize: 12, fontWeight: '800' },
  flowBarTrack: {
    flexDirection: 'row',
    height: 10,
    borderRadius: 5,
    overflow: 'hidden',
    gap: 2,
  },
  flowBarBuy: {
    backgroundColor: '#0a7d55',
    borderTopLeftRadius: 5,
    borderBottomLeftRadius: 5,
  },
  flowBarSell: {
    backgroundColor: '#c0362c',
    borderTopRightRadius: 5,
    borderBottomRightRadius: 5,
  },
  flowLabelsRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginTop: 6,
  },
  flowBuyLabel: { fontSize: 11, fontWeight: '700', color: '#0a7d55' },
  flowVolRatio: { fontSize: 11, fontWeight: '700', color: '#334155' },
  flowSellLabel: { fontSize: 11, fontWeight: '700', color: '#c0362c' },
  planBox: {
    marginTop: 12,
    padding: 12,
    borderRadius: 10,
    backgroundColor: '#f8fafc',
    borderWidth: 1,
    borderColor: '#e2e8f0',
  },
  planTitle: {
    fontSize: 11,
    fontWeight: '700',
    color: '#475569',
    textTransform: 'uppercase',
    marginBottom: 8,
  },
  planGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  planCell: {
    width: '48%',
    backgroundColor: '#fff',
    padding: 8,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: '#e2e8f0',
  },
  planCellLabel: { fontSize: 10, fontWeight: '700', color: '#64748b' },
  planCellVal: { fontSize: 14, fontWeight: '800', color: '#0f172a', marginTop: 2 },
  probBox: {
    marginTop: 12,
    padding: 12,
    borderRadius: 10,
    backgroundColor: '#f1f5f9',
  },
  probLabel: { fontSize: 12, fontWeight: '600', color: '#475569', textTransform: 'uppercase' },
  probValue: { fontSize: 24, fontWeight: '800', color: '#0f172a', marginVertical: 2 },
  probSub: { fontSize: 12, color: '#64748b' },
  sectionTitle: { fontSize: 14, fontWeight: '700', color: '#334155', marginTop: 18, marginBottom: 4 },
  line: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingVertical: 12,
    borderBottomWidth: 1,
    borderColor: '#e2e8f0',
  },
  factorName: { color: '#1e293b', fontSize: 13, flex: 1, paddingRight: 8 },
  story: { paddingVertical: 12, borderBottomWidth: 1, borderColor: '#e2e8f0' },
  title: { fontSize: 15, fontWeight: '500', color: '#0f172a' },
  muted: { color: '#64748b', fontSize: 12, marginTop: 4 },
  disclaimer: { color: '#64748b', fontSize: 12, marginTop: 16, textAlign: 'center' },
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(15, 23, 42, 0.6)',
    justifyContent: 'flex-end',
  },
  modalSheet: {
    backgroundColor: '#fff',
    borderTopLeftRadius: 22,
    borderTopRightRadius: 22,
    padding: 18,
    paddingBottom: 28,
  },
  modalHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 8,
  },
  modalPrice: { fontSize: 24, fontWeight: '800', color: '#0f172a', marginTop: 2 },
  closeBtn: {
    backgroundColor: '#e2e8f0',
    paddingVertical: 8,
    paddingHorizontal: 14,
    borderRadius: 8,
  },
  closeBtnText: { fontSize: 13, fontWeight: '700', color: '#1e293b' },
  ohlcRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    backgroundColor: '#f1f5f9',
    borderRadius: 8,
    paddingVertical: 6,
    paddingHorizontal: 10,
    marginTop: 4,
    marginBottom: 10,
  },
  ohlcText: { fontSize: 11, fontWeight: '600', color: '#334155' },
  chartBox: {
    backgroundColor: '#f8fafc',
    borderRadius: 14,
    borderWidth: 1,
    borderColor: '#e2e8f0',
    padding: 12,
    justifyContent: 'center',
  },
  chartInner: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    justifyContent: 'space-between',
  },
  liveLine: {
    position: 'absolute',
    left: 0,
    right: 0,
    borderBottomWidth: 1,
    borderStyle: 'dashed',
    borderColor: '#17365d',
    zIndex: 1,
  },
  candleCol: {
    flex: 1,
    alignItems: 'center',
    zIndex: 2,
  },
  wick: {
    position: 'absolute',
    width: 1.5,
  },
  body: {
    position: 'absolute',
    width: 5.5,
    borderRadius: 1,
  },
  rangeRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginTop: 6,
  },
});
