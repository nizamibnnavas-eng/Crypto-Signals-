// Crypto signals (Expo / React Native, Android + iOS)
// Educational tool: signals are not financial advice.
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Image,
  Linking,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';

const COINS = ['BTCUSDT', 'ETHUSDT'];
const FRAMES = ['15m', '1h', '4h', '1d'];
const FEEDS = [
  ['CoinDesk', 'https://www.coindesk.com/arc/outboundfeeds/rss/'],
  ['Cointelegraph', 'https://cointelegraph.com/rss'],
];

const FRAME_CONFIG = {
  '15m': { candles: 2500, horizon: 8, warmup: 60 },
  '1h':  { candles: 1800, horizon: 6, warmup: 60 },
  '4h':  { candles: 1000, horizon: 5, warmup: 60 },
  '1d':  { candles: 900,  horizon: 3, warmup: 60 },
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

function calcRsiSeries(values, period = 14) {
  const out = new Array(values.length).fill(50);
  let up = 0;
  let down = 0;
  for (let i = 1; i < values.length; i++) {
    const d = values[i] - values[i - 1];
    const w = i <= period ? i : period;
    up += (Math.max(d, 0) - up) / w;
    down += (Math.max(-d, 0) - down) / w;
    out[i] = up + down ? (100 * up) / (up + down) : 50;
  }
  return out;
}

function precomputeIndicators(closes, volumes) {
  const n = closes.length;
  const ema9 = calcEmaSeries(closes, 9);
  const ema21 = calcEmaSeries(closes, 21);
  const ema12 = calcEmaSeries(closes, 12);
  const ema26 = calcEmaSeries(closes, 26);

  const macd = new Array(n);
  for (let i = 0; i < n; i++) macd[i] = ema12[i] - ema26[i];
  const sigLine = calcEmaSeries(macd, 9);
  const hist = new Array(n);
  for (let i = 0; i < n; i++) hist[i] = macd[i] - sigLine[i];

  const rsiArr = calcRsiSeries(closes, 14);

  const sma20 = new Array(n).fill(0);
  const sd20 = new Array(n).fill(1);
  const avgVol20 = new Array(n).fill(1);

  for (let i = 19; i < n; i++) {
    let sum = 0;
    for (let j = i - 19; j <= i; j++) sum += closes[j];
    const mean = sum / 20;
    sma20[i] = mean;

    let sqSum = 0;
    for (let j = i - 19; j <= i; j++) sqSum += (closes[j] - mean) ** 2;
    sd20[i] = Math.sqrt(sqSum / 20) || 1;

    if (i >= 20) {
      let vSum = 0;
      for (let j = i - 20; j < i; j++) vSum += volumes[j];
      avgVol20[i] = vSum / 20 || 1;
    }
  }

  return { closes, volumes, ema9, ema21, hist, rsiArr, sma20, sd20, avgVol20 };
}

function evaluateAt(i, ind) {
  const price = ind.closes[i];
  const zScore = (price - ind.sma20[i]) / ind.sd20[i];
  const r = ind.rsiArr[i];
  const mom5 = (price - ind.closes[i - 5]) / ind.closes[i - 5];
  const volRatio = clamp(ind.volumes[i] / ind.avgVol20[i], 0.5, 2.0);
  const prevHist = i > 0 ? ind.hist[i - 1] : ind.hist[i];

  const sTrend = clamp(((ind.ema9[i] - ind.ema21[i]) / ind.ema21[i]) * 120, -1, 1);
  const sMacd = clamp(
    ((ind.hist[i] - prevHist) / (price * 0.0015)) * 0.6 + Math.sign(ind.hist[i]) * 0.4,
    -1,
    1
  );
  const sRsi = clamp((50 - r) / 25, -1, 1);
  const sBoll = clamp(-zScore / 2.2, -1, 1);
  const sMom = clamp(mom5 * 45 * (volRatio > 1.1 ? 1.2 : 0.85), -1, 1);

  const raw =
    sTrend * 0.25 +
    sMacd * 0.25 +
    sRsi * 0.20 +
    sBoll * 0.15 +
    sMom * 0.15;

  const strength = clamp(Math.round(Math.abs(raw) * 12), 1, 10);

  let action = 'HOLD / WAIT';
  let direction = 0;
  if (raw >= 0.15) {
    action = strength >= 7 ? 'STRONG BUY' : 'BUY';
    direction = 1;
  } else if (raw <= -0.15) {
    action = strength >= 7 ? 'STRONG SELL' : 'SELL';
    direction = -1;
  }

  return {
    price,
    raw,
    strength,
    action,
    direction,
    factors: [
      { name: 'Short Trend (EMA 9/21)', score: sTrend },
      { name: 'MACD Momentum', score: sMacd },
      { name: `RSI (${r.toFixed(0)})`, score: sRsi },
      { name: 'Bollinger Position', score: sBoll },
      { name: `5-Candle Vol Flow (${volRatio.toFixed(1)}x)`, score: sMom },
    ],
  };
}

// Backtests strictly on closed candles (up to length - 2)
function computeProbability(ind, currentDir, currentStrength, config) {
  const { horizon, warmup } = config;
  const closedEnd = ind.closes.length - 1;
  if (currentDir === 0) {
    return { probability: null, samples: 0, horizon, totalCandles: closedEnd };
  }

  const fee = 0.002;
  const matches = [];

  for (let i = warmup; i < closedEnd - horizon; i++) {
    const past = evaluateAt(i, ind);
    if (past.direction === currentDir) {
      const entry = ind.closes[i];
      const exit = ind.closes[i + horizon];
      const netReturn =
        currentDir === 1
          ? (exit - entry) / entry - fee
          : (entry - exit) / entry - fee;
      matches.push({ strength: past.strength, win: netReturn > 0 });
    }
  }

  const similar = matches.filter(m => m.strength >= Math.max(4, currentStrength - 1));
  const pool = similar.length >= 12 ? similar : matches;

  if (!pool.length) {
    return { probability: 50, samples: 0, horizon, totalCandles: closedEnd };
  }

  const wins = pool.filter(m => m.win).length;
  return {
    probability: Math.round((wins / pool.length) * 100),
    samples: pool.length,
    horizon,
    totalCandles: closedEnd,
  };
}

// Keeps the currently open live candle as the final element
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

const colour = n => (n > 0.15 ? '#0a7d55' : n < -0.15 ? '#c0362c' : '#667085');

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
        <Text style={s.meterLabel}>Signal Strength</Text>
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
                $
                {livePrice !== null
                  ? livePrice.toLocaleString(undefined, {
                      minimumFractionDigits: 2,
                      maximumFractionDigits: 2,
                    })
                  : '---'}
              </Text>
            </View>
            <Pressable onPress={handleClose} style={s.closeBtn}>
              <Text style={s.closeBtnText}>Close</Text>
            </Pressable>
          </View>

          <Chips items={FRAMES} value={chartFrame} onPick={handleFramePick} />

          {latest && (
            <View style={s.ohlcRow}>
              <Text style={s.ohlcText}>O: ${latest.open.toLocaleString()}</Text>
              <Text style={s.ohlcText}>H: ${latest.high.toLocaleString()}</Text>
              <Text style={s.ohlcText}>L: ${latest.low.toLocaleString()}</Text>
              <Text style={s.ohlcText}>C: ${latest.close.toLocaleString()}</Text>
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
            <Text style={s.muted}>Range Low: ${minPrice.toLocaleString()}</Text>
            <Text style={s.muted}>Range High: ${maxPrice.toLocaleString()}</Text>
          </View>
        </View>
      </View>
    </Modal>
  );
}

function Signals() {
  const [coin, setCoin] = useState(COINS[0]);
  const [frame, setFrame] = useState('1h');
  const [data, setData] = useState(null);
  const [ticker, setTicker] = useState(null);
  const [updatedAt, setUpdatedAt] = useState('');
  const [error, setError] = useState('');
  const [chartOpen, setChartOpen] = useState(false);

  // 1. Fast 3-second real-time spot price & 24h change feed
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

  // 2. Candle & signal evaluation (refreshes every 10s + on manual tap)
  const loadSignals = useCallback(async (isMounted = () => true) => {
    const cfg = FRAME_CONFIG[frame];
    try {
      const rows = await fetchCandlesWithLive(coin, frame, cfg.candles);
      const closes = rows.map(k => Number(k[4]));
      const volumes = rows.map(k => Number(k[5]));

      if (isMounted()) {
        const ind = precomputeIndicators(closes, volumes);
        const current = evaluateAt(closes.length - 1, ind);
        const stats = computeProbability(ind, current.direction, current.strength, cfg);
        setData({ ...current, ...stats });
        setUpdatedAt(new Date().toLocaleTimeString());
        setError('');
      }
    } catch {
      if (isMounted()) {
        setError('Prices could not load. Check your connection.');
      }
    }
  }, [coin, frame]);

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

  return (
    <ScrollView style={s.page} contentContainerStyle={s.pageContent}>
      <Chips items={COINS} value={coin} onPick={setCoin} />
      <Chips items={FRAMES} value={frame} onPick={setFrame} />

      <View style={s.liveBar}>
        <View style={s.liveBadge}>
          <View style={s.liveDot} />
          <Text style={s.liveText}>LIVE MARKET {updatedAt ? `• ${updatedAt}` : ''}</Text>
        </View>
        <Pressable onPress={() => loadSignals()} style={s.refreshBtn}>
          <Text style={s.refreshText}>↻ Refresh</Text>
        </Pressable>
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
              <Text style={s.livePrice}>
                ${livePrice.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
              </Text>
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

      {!data ? (
        <Text style={s.status}>
          {error || `Fetching ${FRAME_CONFIG[frame].candles} live candles…`}
        </Text>
      ) : (
        <>
          <View style={s.card}>
            <Text style={[s.signal, { color: colour(data.raw) }]}>{data.action}</Text>

            <StrengthMeter strength={data.strength} direction={data.direction} />

            <View style={s.probBox}>
              <Text style={s.probLabel}>Historical Success Probability</Text>
              <Text style={s.probValue}>
                {data.probability !== null ? `${data.probability}%` : 'N/A (Wait)'}
              </Text>
              <Text style={s.probSub}>
                {data.probability !== null
                  ? `Tested across ${data.totalCandles.toLocaleString()} closed ${frame} candles (${data.samples} matching setups, ${data.horizon}-candle window, net of 0.2% fee)`
                  : 'Market momentum is mixed; wait for a clearer setup.'}
              </Text>
            </View>
          </View>

          <Text style={s.sectionTitle}>Live Indicator Breakdown ({frame})</Text>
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
            Educational tool only. Past win rates do not guarantee future results.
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
    paddingHorizontal: 4,
  },
  liveBadge: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  liveDot: { width: 8, height: 8, borderRadius: 4, backgroundColor: '#16a34a' },
  liveText: { fontSize: 11, fontWeight: '700', color: '#15803d', letterSpacing: 0.4 },
  refreshBtn: { paddingVertical: 4, paddingHorizontal: 10, borderRadius: 6, backgroundColor: '#e2e8f0' },
  refreshText: { fontSize: 12, fontWeight: '600', color: '#1e293b' },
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
  signal: { fontSize: 32, fontWeight: '800' },
  meterWrap: { marginTop: 14 },
  meterHeader: { flexDirection: 'row', justifyContent: 'space-between', marginBottom: 6 },
  meterLabel: { fontSize: 13, fontWeight: '600', color: '#334155' },
  meterValue: { fontSize: 14, fontWeight: '700' },
  meterBar: { flexDirection: 'row', gap: 4 },
  meterSeg: { flex: 1, height: 8, borderRadius: 4 },
  probBox: {
    marginTop: 16,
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
  factorName: { color: '#1e293b', fontSize: 14 },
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
