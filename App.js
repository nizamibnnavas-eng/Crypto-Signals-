// Crypto signals starter (Expo / React Native, Android + iOS)
// Educational tool: signals are not financial advice.
import { useEffect, useState } from 'react';
import { FlatList, Linking, Pressable, StyleSheet, Text, View } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';

const COINS = ['BTCUSDT', 'ETHUSDT'];
const FRAMES = ['15m', '1h', '4h', '1d'];
const FEEDS = [
  ['CoinDesk', 'https://www.coindesk.com/arc/outboundfeeds/rss/'],
  ['Cointelegraph', 'https://cointelegraph.com/rss'],
];

const avg = a => a.reduce((s, x) => s + x, 0) / a.length;
const ema = (v, n) => {
  const k = 2 / (n + 1);
  return v.reduce((out, x, i) => (out.push(i ? x * k + out[i - 1] * (1 - k) : x), out), []);
};
const rsi = (v, n = 14) => {
  let up = 0, down = 0;
  for (let i = 1; i < v.length; i++) {
    const d = v[i] - v[i - 1];
    const w = i <= n ? i : n; // Wilder smoothing
    up += (Math.max(d, 0) - up) / w;
    down += (Math.max(-d, 0) - down) / w;
  }
  return up + down ? (100 * up) / (up + down) : 50;
};

// Each indicator votes +1 (buy), -1 (sell) or 0 (neutral).
function analyse(c) {
  const price = c.at(-1);
  const fast = ema(c, 12), slow = ema(c, 26);
  const macd = fast.map((x, i) => x - slow[i]);
  const hist = macd.at(-1) - ema(macd, 9).at(-1);
  const last20 = c.slice(-20), mid = avg(last20);
  const sd = Math.sqrt(avg(last20.map(x => (x - mid) ** 2)));
  const r = rsi(c);
  const votes = [
    ['Trend (EMA 50 vs 200)', Math.sign(ema(c, 50).at(-1) - ema(c, 200).at(-1))],
    ['Price vs EMA 20', Math.sign(price - ema(c, 20).at(-1))],
    ['MACD', Math.sign(hist)],
    ['RSI ' + r.toFixed(0), r < 30 ? 1 : r > 70 ? -1 : 0],
    ['Bollinger Bands', price < mid - 2 * sd ? 1 : price > mid + 2 * sd ? -1 : 0],
    ['10-candle momentum', Math.sign(price - c.at(-11))],
  ];
  const score = votes.reduce((s, v) => s + v[1], 0);
  const label = score >= 4 ? 'Strong buy' : score >= 2 ? 'Buy'
    : score <= -4 ? 'Strong sell' : score <= -2 ? 'Sell' : 'Wait';
  return { price, votes, score, label };
}

// Buy on "Strong buy", sell on "Strong sell", 0.1% fee on each side.
function backtest(c) {
  let cash = 1, units = 0, buys = 0;
  for (let i = 300; i < c.length; i++) {
    const { score } = analyse(c.slice(0, i + 1));
    if (score >= 4 && !units) { units = (cash * 0.999) / c[i]; cash = 0; buys++; }
    else if (score <= -4 && units) { cash = units * c[i] * 0.999; units = 0; }
  }
  return {
    buys,
    strategy: ((cash + units * c.at(-1) - 1) * 100).toFixed(1),
    hold: ((c.at(-1) / c[300] - 1) * 100).toFixed(1),
  };
}

const colour = n => (n > 0 ? '#0a7d55' : n < 0 ? '#c0362c' : '#667085');

function Chips({ items, value, onPick }) {
  return (
    <View style={s.row}>
      {items.map(i => (
        <Pressable key={i} onPress={() => onPick(i)} style={[s.chip, i === value && s.chipOn]}>
          <Text style={i === value && s.chipText}>{i.replace('USDT', '')}</Text>
        </Pressable>
      ))}
    </View>
  );
}

function Signals() {
  const [coin, setCoin] = useState(COINS[0]);
  const [frame, setFrame] = useState('1h');
  const [data, setData] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let live = true;
    setData(null);
    setError('');
    const load = async () => {
      try {
        const res = await fetch(`https://data-api.binance.vision/api/v3/klines?symbol=${coin}&interval=${frame}&limit=1000`);
        if (!res.ok) throw new Error();
        const rows = await res.json();
        // Drop the unfinished candle so signals don't flicker.
        const closes = rows.slice(0, -1).map(k => Number(k[4]));
        if (live) { setData({ ...analyse(closes), test: backtest(closes) }); setError(''); }
      } catch {
        if (live) { setData(null); setError('Prices could not load. Check your connection.'); }
      }
    };
    load();
    const timer = setInterval(load, 30000);
    return () => { live = false; clearInterval(timer); };
  }, [coin, frame]);

  return (
    <View style={s.page}>
      <Chips items={COINS} value={coin} onPick={setCoin} />
      <Chips items={FRAMES} value={frame} onPick={setFrame} />
      {!data ? <Text>{error || 'Loading…'}</Text> : (
        <>
          <Text style={[s.signal, { color: colour(data.score) }]}>{data.label}</Text>
          <Text style={s.muted}>Last closed price {data.price} USDT, score {data.score} of 6</Text>
          {data.votes.map(([name, v]) => (
            <View key={name} style={s.line}>
              <Text>{name}</Text>
              <Text style={{ color: colour(v) }}>{v > 0 ? 'Buy' : v < 0 ? 'Sell' : 'Neutral'}</Text>
            </View>
          ))}
          <Text style={s.muted}>
            Past test over 699 candles: signals {data.test.strategy}%, just holding {data.test.hold}%, buys {data.test.buys}
          </Text>
          <Text style={s.muted}>Not financial advice. Signals can be wrong.</Text>
        </>
      )}
    </View>
  );
}

const tag = (xml, name) =>
  (xml.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`))?.[1] || '')
    .replace(/<!\[CDATA\[|\]\]>/g, '').replace(/&amp;/g, '&').trim();

function News({ expertsOnly }) {
  const [items, setItems] = useState(null);

  useEffect(() => {
    const load = async () => {
      const results = await Promise.allSettled(FEEDS.map(async ([source, url]) => {
        const xml = await (await fetch(url)).text();
        return xml.split('<item>').slice(1).map(x => ({
          source, title: tag(x, 'title'), link: tag(x, 'link'), date: new Date(tag(x, 'pubDate')),
        }));
      }));
      setItems(results.flatMap(r => r.value || []).sort((a, b) => b.date - a.date));
    };
    load();
    const timer = setInterval(load, 120000);
    return () => clearInterval(timer);
  }, []);

  const shown = expertsOnly
    ? items?.filter(i => /analy|predict|forecast|outlook|strategist|says/i.test(i.title))
    : items;

  return (
    <FlatList
      style={s.page}
      data={shown || []}
      keyExtractor={(i, n) => i.link + n}
      ListEmptyComponent={<Text>{items ? 'No stories found.' : 'Loading…'}</Text>}
      renderItem={({ item }) => (
        <Pressable style={s.story} onPress={() => Linking.openURL(item.link)}>
          <Text style={s.title}>{item.title}</Text>
          <Text style={s.muted}>{item.source}, {item.date.toLocaleString()}</Text>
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
        {tab === 'Signals' ? <Signals /> : <News key={tab} expertsOnly={tab === 'Expert views'} />}
        <Chips items={['Signals', 'News', 'Expert views']} value={tab} onPick={setTab} />
      </SafeAreaView>
    </SafeAreaProvider>
  );
}

const s = StyleSheet.create({
  app: { flex: 1, backgroundColor: '#fff' },
  page: { flex: 1, padding: 16 },
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, padding: 4, justifyContent: 'center' },
  chip: { paddingVertical: 10, paddingHorizontal: 14, borderRadius: 8, backgroundColor: '#eef1f5' },
  chipOn: { backgroundColor: '#17365d' },
  chipText: { color: '#fff' },
  signal: { fontSize: 44, fontWeight: '700', marginTop: 20 },
  muted: { color: '#667085', marginVertical: 6 },
  line: { flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 12, borderBottomWidth: 1, borderColor: '#eef1f5' },
  story: { paddingVertical: 12, borderBottomWidth: 1, borderColor: '#eef1f5' },
  title: { fontSize: 16, color: '#101828' },
});

