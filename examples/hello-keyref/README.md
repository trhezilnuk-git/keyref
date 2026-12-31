# hello-keyref
A local example you can follow after the first install. It needs no real API key, no account and no cost.
- `service.ts` is a tiny weather service on this computer (`bun service.ts`, port 8787, or `HELLO_PORT`). The first time it runs it makes a random API key and saves it in `~/.hello-keyref/weather.key` (only you can read it, outside any project). It never prints the key. Starting it again reuses the file, so the key you put into keyref keeps working.
- `app.ts` calls the service with `WEATHER_API_KEY` and prints only the weather. Start it with `keyref run -- bun app.ts` after the key is in keyref.
- To put the key into keyref without printing it, copy the file to the clipboard (Mac `pbcopy < ~/.hello-keyref/weather.key`, Windows PowerShell `Get-Content $HOME\.hello-keyref\weather.key | Set-Clipboard`), paste it into `Add key` on the keyref screen, then clear the clipboard.
## Follow the example (예시로 따라 하기)

Finish the install and the first setup first. The commands are for Mac Terminal, from the keyref folder. The outputs are real ones.

1. Start the service. Keep this terminal open.
   ```
   cp -R examples/hello-keyref ~/hello-keyref
   cd ~/hello-keyref
   bun service.ts
   ```
   Port in use: `HELLO_PORT=8788 bun service.ts`, and in step 5 give the app `WEATHER_URL=http://127.0.0.1:8788`.
2. Put the key into keyref. In another terminal run `pbcopy < ~/.hello-keyref/weather.key`. On the keyref screen press **Add key**: Service `weather`, Name `demo`, Description `local weather example`, Name the app reads `WEATHER_API_KEY`, and paste into Key value. After you save, clear the clipboard with `pbcopy < /dev/null`.
3. Connect the folder. Approve it on the screen; the last two lines come after that.
   ```
   $ cd ~/hello-keyref
   $ git init
   $ keyref init --add-gitignore
   keyref: approve this connection in the browser: http://127.0.0.1:47653/#/approve/3bfd0e68-4c00-4ea0-ad46-7ddf33012202
   keyref init: hello-keyref (~/hello-keyref)
   changed: .gitignore, .env, .mcp.json, .claude/settings.json, AGENTS.md
   ```
4. Start your AI in this folder and say: "Find the weather key registered in keyref and add it to .env.refs so the app in this folder can use it when it runs. Do not print the value, not even to me." Approve the request on the screen, then tell the AI. It gets this answer, never the value:
   ```
   {"status":"granted","envName":"WEATHER_API_KEY","command":"keyref run --ref \"WEATHER_API_KEY=keyref://weather/demo?mcp=keyref\" -- <명령>","envRefsLine":"WEATHER_API_KEY=\"keyref://weather/demo?mcp=keyref\"","envRefsFile":"added"}
   ```
   No `.env.refs` in the folder: tell the AI "Call vault_use again with addToProject: true".
5. Run the app. The second command prints the value on purpose, to show the mask.
   ```
   $ keyref run -- bun app.ts
   Seoul: clear, 18 C
   $ keyref run -- bun -e "console.log(process.env.WEATHER_API_KEY)"
   ***
   ```
   Exit code 3 means the key is not approved yet: approve it and run the same command again.
6. Look at **Log** on the screen: who used which key and when, with no value.
7. Clean up. Stop the service with Ctrl+C. On the screen delete `weather/demo` and remove the access of `hello-keyref`. Then `rm -r ~/.hello-keyref ~/hello-keyref`.

On Windows PowerShell, from the keyref folder: `Copy-Item -Recurse examples\hello-keyref $HOME\hello-keyref`, and at the end `Remove-Item -Recurse $HOME\.hello-keyref, $HOME\hello-keyref`.

## With your own service

The same steps work for a service you already have. Register that service's key on the keyref screen (so the value is copied nowhere an AI can read), then point `.env.refs` at `keyref://<service>/<name>?mcp=keyref` and start your app with `keyref run --`.
