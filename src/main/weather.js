// Weather from Open-Meteo (free, no key). Only the coordinates of the city the person chose are sent.
const CACHE_MS = 30 * 60 * 1000;

// WMO weather codes -> text + icon
const CODES = [
  [[0], 'Céu limpo', 'sun'],
  [[1], 'Quase sem nuvens', 'sun'],
  [[2], 'Parcialmente nublado', 'part'],
  [[3], 'Nublado', 'cloud'],
  [[45, 48], 'Neblina', 'fog'],
  [[51, 53, 55, 56, 57], 'Garoa', 'rain'],
  [[61, 63, 66, 80, 81], 'Chuva', 'rain'],
  [[65, 67, 82], 'Chuva forte', 'rain'],
  [[71, 73, 75, 77, 85, 86], 'Neve', 'snow'],
  [[95, 96, 99], 'Temporal', 'storm']
];
function describeCode(code) {
  const hit = CODES.find(([codes]) => codes.includes(Number(code)));
  return hit ? { text: hit[1], icon: hit[2] } : { text: '', icon: 'cloud' };
}

async function getJson(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(12000) });
  if (!res.ok) throw new Error(`Clima indisponível agora (${res.status}).`);
  return res.json();
}

async function searchCity(name) {
  const q = String(name || '').trim().slice(0, 80);
  if (q.length < 2) return [];
  const data = await getJson(
    `https://geocoding-api.open-meteo.com/v1/search?count=6&language=pt&format=json&name=${encodeURIComponent(q)}`
  );
  return (data.results || []).map((r) => ({
    name: r.name,
    region: [r.admin1, r.country].filter(Boolean).join(', '),
    lat: r.latitude,
    lon: r.longitude
  }));
}

function parseForecast(data, city) {
  const now = data.current || {};
  const hourly = data.hourly || {};
  const daily = data.daily || {};
  const start = Math.max(0, (hourly.time || []).findIndex((t) => t > String(now.time || '')));
  const hours = (hourly.time || []).slice(start, start + 6).map((t, i) => ({
    time: t.slice(11, 16),
    temp: Math.round(hourly.temperature_2m[start + i]),
    rain: hourly.precipitation_probability?.[start + i] ?? null,
    icon: describeCode(hourly.weather_code[start + i]).icon
  }));
  const days = (daily.time || []).slice(0, 5).map((d, i) => ({
    date: d,
    min: Math.round(daily.temperature_2m_min[i]),
    max: Math.round(daily.temperature_2m_max[i]),
    rain: daily.precipitation_probability_max?.[i] ?? null,
    icon: describeCode(daily.weather_code[i]).icon
  }));
  return { city: city.name, temp: Math.round(now.temperature_2m), feels: Math.round(now.apparent_temperature), ...describeCode(now.weather_code), hours, days };
}

let cache = null;
async function getWeather(city) {
  if (!city || !Number.isFinite(city.lat) || !Number.isFinite(city.lon)) return null;
  const key = `${city.lat},${city.lon}`;
  if (cache && cache.key === key && Date.now() - cache.at < CACHE_MS) return cache.data;
  try {
    const raw = await getJson(
      `https://api.open-meteo.com/v1/forecast?latitude=${city.lat}&longitude=${city.lon}` +
        '&current=temperature_2m,apparent_temperature,weather_code' +
        '&hourly=temperature_2m,weather_code,precipitation_probability' +
        '&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max' +
        '&timezone=auto&forecast_days=5'
    );
    cache = { key, at: Date.now(), data: parseForecast(raw, city) };
    return cache.data;
  } catch (err) {
    // Offline: keep showing the last forecast for this city for a few hours
    if (cache && cache.key === key && Date.now() - cache.at < 6 * 3600 * 1000) return cache.data;
    return { city: city.name, error: err.name === 'TimeoutError' || err instanceof TypeError ? 'Sem internet para ver o clima.' : err.message };
  }
}

module.exports = { searchCity, getWeather, parseForecast, describeCode };
