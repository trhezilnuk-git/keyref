// Calls the local weather service with WEATHER_API_KEY. Prints the answer, never the key.
const base = process.env.WEATHER_URL ?? "http://127.0.0.1:8787";
const key = process.env.WEATHER_API_KEY ?? "";
const city = process.argv[2] ?? "Seoul";
if (key === "") {
  console.error("weather: WEATHER_API_KEY is empty. Start this with: keyref run -- bun app.ts");
  process.exit(1);
}
const res = await fetch(`${base}/weather?city=${encodeURIComponent(city)}`, { headers: { "x-api-key": key } }).catch(() => null);
if (res === null) {
  console.error(`weather: cannot reach ${base}. Start the service first: bun service.ts`);
  process.exit(1);
}
const body = (await res.json()) as { city?: string; summary?: string; tempC?: number; error?: string };
if (!res.ok) {
  console.error(`weather: ${body.error ?? res.status}`);
  process.exit(1);
}
console.log(`${body.city}: ${body.summary}, ${body.tempC} C`);
