// Carried items 1 and 2: below 768 px the setup, unlock and initial key check screens show, and pressing the open menu item again
// leaves the menu. In a real page: a fake DOM has no width. Also: a real press on the new screens, no width too narrow for them.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { CHROME, openAppPage, type AppPage } from "./helpers/app-page";

setDefaultTimeout(60_000);
const SHOWN = `["tabs", "main", "detail"].filter((id) => document.getElementById(id).getClientRects().length > 0)`;
const HAS_TEXT = `document.getElementById("main").innerText.trim().length > 40`;
const WIDER = `document.documentElement.scrollWidth - document.documentElement.clientWidth`;
let page: AppPage | null = null;
afterEach(async () => {
  await page?.close();
  page = null;
});

describe.skipIf(!existsSync(CHROME))("a narrow window", () => {
  test("390: the first setup shows, its key can be made, and nothing is wider than the window", async () => {
    page = await openAppPage({ state: "setup" });
    await page.size(390, 700);
    expect([await page.js(SHOWN), await page.js(HAS_TEXT), await page.js(WIDER)]).toEqual([["main"], true, 0]);
    await page.js(`document.querySelector("#main .btn.primary[aria-disabled]") === null && [...document.querySelectorAll("#main .btn.primary")].find((b) => b.getClientRects().length).click()`);
    await page.waitFor(`document.querySelector(".initial-key")`, "the initial key");
    expect([await page.js(SHOWN), await page.js(WIDER)]).toEqual([["main"], 0]);
  });
  test("390: the unlock screen shows, first and after a lock with an item open", async () => {
    page = await openAppPage({ state: "locked" });
    await page.size(390, 700);
    expect([await page.js(SHOWN), await page.js(HAS_TEXT)]).toEqual([["main"], true]);
    await page.close();
    page = await openAppPage();
    await page.size(390, 700);
    await page.go("#/settings/password");
    expect(await page.js(SHOWN)).toEqual(["detail"]);
    await page.js(`document.getElementById("lock").click()`);
    await page.waitFor(`document.getElementById("tabs").hidden`, "locked");
    expect([await page.js(SHOWN), await page.js(HAS_TEXT)]).toEqual([["main"], true]);
  });
  test("390 and 1440: the initial key check shows", async () => {
    page = await openAppPage();
    for (const width of [390, 1440]) {
      await page.size(width, 700);
      await page.go("#/keys");
      await page.go("#/keycheck");
      expect([width, await page.js<string[]>(SHOWN), await page.js(HAS_TEXT)]).toEqual([width, ["main"], true]);
    }
  });
  test("390: Menu, then the menu item that is already open, shows its list again", async () => {
    page = await openAppPage();
    await page.size(390, 700);
    await page.go("#/settings");
    await page.press(`document.querySelector("#main .menu-back")`);
    expect(await page.js(SHOWN)).toEqual(["tabs"]);
    await page.press(`document.querySelector('#tabs a[href="#/settings"]')`);
    expect(await page.js(SHOWN)).toEqual(["main"]);
  });
  test("390: List stays above a part of the settings that draws itself again", async () => {
    const folder = { dir: "/Volumes/KEYS/keyref-backup", lastFile: "a.krbak", lastBytes: 1000, lastOkAt: null, lastError: null, pendingSince: null, kept: 5 };
    const state = { folder, places: [], restorePending: false, recovered: null };
    const cut = { ...state, restorePending: true };
    const list = `document.querySelector("#detail a.back")?.getClientRects().length ?? 0`;
    page = await openAppPage({ replies: { "GET /web/backup": cut, "POST /web/restore/recover": { result: "undone" }, "GET /web/restore/files": { items: [] }, "POST /web/backup/now": { file: "b.krbak" } } });
    await page.size(390, 700);
    for (const [part, button] of [["restore", "alert-recover"], ["backup", "backup-now"]] as const) {
      await page.go(`#/settings/${part}`);
      expect([part, await page.js(list)]).toEqual([part, 1]);
      await page.js(`document.querySelector("#detail h2").dataset.old = "1"`);
      await page.answer({ "GET /web/backup": { ...state, folder: { ...folder, lastFile: `${part}.krbak` } } });
      await page.js(`document.querySelector('[data-fk="${button}"]').click()`);
      await page.waitFor(`!document.querySelector("#detail h2").dataset.old`, `${part} drawn again`);
      expect([part, await page.js(list)]).toEqual([part, 1]);
    }
  });
});
