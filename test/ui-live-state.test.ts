// The real page, left open: what it says about the backups follows what is true now (D185), and every link into the guide
// follows the picked system. The answers of the server are made up; the clock of the page is moved on instead of waiting.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { CHROME, openAppPage, type AppPage } from "./helpers/app-page";
import { ko } from "./helpers/ui-text";

setDefaultTimeout(60_000);
const minutesAgo = (n: number): string => new Date(Date.now() - n * 60_000).toISOString();
const FOLDER = {
  dir: "/Volumes/KEYS/keyref-backup", cloud: false, cloudPlace: false, sameDisk: false, there: "file", diskChecked: true, changed: false, late: false,
  lastOkAt: minutesAgo(60), lastFile: "a.krbak", lastBytes: 84_000, lastTriedAt: minutesAgo(60), lastError: null, pendingSince: null,
};
const backup = (over: object = {}) => ({ folder: { ...FOLDER, ...over }, places: [], restorePending: false, recovered: null });
const OFF = { mode: "off" };
const ON = { mode: "on", repo: "octo-fake/vault-fake", account: "octo-fake", reason: null, checkedAt: minutesAgo(1), inherited: false };
const SENT = { status: "synced", lastSyncedAt: minutesAgo(0), lastSeenRemote: "a".repeat(40), problem: null };
const CHIP = `document.getElementById("sync").innerText.trim()`;
const MARK = (id: string): string => `[...document.querySelectorAll("#settings-${id} .badge")].map((n) => n.textContent).join()`;
const BAND = `[...document.querySelectorAll("#backup-band [data-alert]")].map((n) => n.dataset.alert).join()`;
const LINKS = `[...document.querySelectorAll('a[href^="/guide"]:not([hidden])')].map((a) => a.getAttribute("href"))`;

describe.skipIf(!existsSync(CHROME))("the page that stays open, in Chrome", () => {
  let page: AppPage;
  beforeAll(async () => {
    page = await openAppPage({ replies: { "GET /web/remote": OFF, "GET /web/backup": backup(), "GET /web/sync": SENT } });
    await page.size(1440, 900);
  });
  afterAll(() => page?.close());
  const later = (minutes: number): Promise<void> => page.js(`(() => { const now = Date.now.bind(Date); Date.now = () => now() + ${minutes * 60_000}; })()`);

  test("a folder that is deleted: the mark, the band and the chip change at the next look, without a click", async () => {
    await page.go("#/settings/backup");
    await page.waitFor(`${MARK("backup")} === ${JSON.stringify(ko("mark.done"))}`, "done first");
    expect([await page.js(CHIP), await page.js(BAND)]).toEqual([ko("chip.files"), ""]);
    await page.answer({ "GET /web/backup": backup({ there: "no-folder", lastBytes: null }) });
    await later(1);
    await page.waitFor(`${MARK("backup")} === ${JSON.stringify(ko("mark.one"))}`, "no longer done");
    expect([await page.js(CHIP), await page.js(BAND)]).toEqual([ko("chip.off"), "gone"]);
    expect(await page.js<string>(`document.getElementById("detail").innerText`)).toContain(ko("choice.why.files.no-folder"));
  });
  test("GitHub: an upload that is long ago is no longer done, though no answer changed", async () => {
    await page.answer({ "GET /web/remote": ON, "GET /web/backup": { ...backup(), folder: null }, "GET /web/sync": { ...SENT, lastSyncedAt: new Date(Date.now() + 60_000).toISOString() } });
    await later(1);
    await page.go("#/settings/github");
    await page.waitFor(`${MARK("github")} === ${JSON.stringify(ko("mark.done"))}`, "GitHub done");
    await later(0); // reads are fresh: only the age of the upload moves
    await page.js(`(() => { const now = Date.now.bind(Date), parse = Date.parse.bind(Date); Date.parse = (text) => parse(text) - 20 * 60_000; })()`);
    await page.waitFor(`${MARK("github")} === ${JSON.stringify(ko("mark.one"))}`, "no longer done");
    expect(await page.js(CHIP)).toBe(ko("chip.old"));
  });
  test("an app that does not answer any more: nothing is said to be done", async () => {
    await page.go("#/settings/backup");
    await page.answer({ "GET /web/remote": OFF, "GET /web/backup": backup() });
    await later(1);
    await page.waitFor(`${MARK("backup")} === ${JSON.stringify(ko("mark.done"))}`, "done first");
    await page.answer({ "GET /web/secrets": { __status: 500, error: { code: "internal", message: "" } } });
    await later(2);
    await page.waitFor(`${MARK("backup")} === ${JSON.stringify(ko("mark.one"))}`, "not known");
    await page.js(`(() => { delete window.__replies["GET /web/secrets"]; })()`);
    await page.waitFor(`${MARK("backup")} === ${JSON.stringify(ko("mark.done"))}`, "it answers again");
  });
  test("one pick of Mac or Windows changes every link into the guide on the screen, and back", async () => {
    const pick = async (where: string, least: number): Promise<void> => {
      await page.waitFor(`${LINKS}.length >= ${least} && document.querySelector('.os-guide [data-os="mac"]')`, `links on ${where}`);
      for (const os of ["windows", "mac"]) {
        await page.js(`document.querySelector('.os-guide [data-os="${os}"]').click()`);
        expect([where, os, (await page.js<string[]>(LINKS)).filter((href) => !href.includes(`os=${os}`))]).toEqual([where, os, []]);
      }
    };
    await page.go("#/projects");
    await pick("projects", 3);
    await page.go("#/help/connect");
    await pick("help, the right column", 2);
    await page.js(`document.getElementById("lock").click()`);
    await page.waitFor(`document.getElementById("tabs").hidden`, "locked");
    await page.js(`document.getElementById("help").click()`);
    await pick("help over the unlock screen, with the link to the whole guide", 3);
  });
});
