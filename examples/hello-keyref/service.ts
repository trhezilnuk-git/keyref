// A tiny local "weather" service. It answers only when the x-api-key header matches its key.
// The key is random, made the first time the service runs and kept in a file outside your project (mode 0600).
// It is never printed. Starting the service again reuses the file, so the key you put into keyref keeps working.
// Delete the file to get a new key.
const home = process.env.HOME ?? process.env.USERPROFILE ?? ".";
const file = process.env.HELLO_KEY_FILE ?? `${home}/.hello-keyref/weather.key`;
const saved = Bun.file(file);
let key = (await saved.exists()) ? (await saved.text()).trim() : "";
if (key === "") {
  key = Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString("base64url");
  process.umask(0o077); // the file (and its folder) can be read by you only
  await Bun.write(file, `${key}\n`);
}
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: Number(process.env.HELLO_PORT ?? 8787),
  fetch(req) {
    const url = new URL(req.url);
    if (url.pathname !== "/weather") return new Response("not found\n", { status: 404 });
    if ((req.headers.get("x-api-key") ?? "") !== key) return Response.json({ error: "bad api key" }, { status: 401 });
    return Response.json({ city: url.searchParams.get("city") ?? "Seoul", summary: "clear", tempC: 18 });
  },
});
if (process.env.HELLO_PORT_FILE) await Bun.write(process.env.HELLO_PORT_FILE, `${server.port}\n`);
console.log(`hello-weather listening on 127.0.0.1:${server.port} (key file: ${file})`);
