// S08-6: three leftovers, measured in the real page at 1440 and 390 wide. The record shows new entries while it is open and keeps
// the place and the chosen entry; help on a narrow screen goes back to its topics; a press on a row at the edge does not move the list.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { fakeValue, registerProject } from "./helpers/core-fixture";
import { ko } from "./helpers/ui-text";
import { CHROME, openAppPage, type AppPage } from "./helpers/app-page";

setDefaultTimeout(60_000);
const SIZES = [["1440", 1440, 700], ["390", 390, 700]] as const;
const REF = "keyref://mail/token?mcp=keyref";
const TOP = `document.getElementById("main").scrollTop`;
const ROWS = `document.querySelectorAll('#main [role="option"]').length`;
const CHOSEN = `document.querySelector('#main [role="option"][aria-selected="true"]')`;
const SHOWN = `["tabs", "main", "detail"].filter((id) => document.getElementById(id).getClientRects().length > 0)`;
const OPEN_TOPIC = (id: string): string => `document.querySelector("#detail details#help-${id}")?.open === true`;
type Place = { id: string; y: number };
// Scroll offsets are whole pixels and rows are not, so the same place can read one pixel off.
const samePlace = (now: Place, was: Place): void => {
  expect(now.id).toBe(was.id);
  expect(Math.abs(now.y - was.y)).toBeLessThanOrEqual(1);
};
// The row under the top edge of the list: its id and where it is on the screen.
const FIRST_IN_VIEW = `(() => { const top = document.getElementById("main").getBoundingClientRect().top;
  const row = [...document.querySelectorAll('#main [role="option"]')].find((r) => r.getBoundingClientRect().bottom > top);
  return { id: row.id, y: row.getBoundingClientRect().top }; })()`;

describe.skipIf(!existsSync(CHROME))("the leftovers of the screen, in Chrome", () => {
  let page: AppPage;
  let use: () => Promise<void>;
  beforeAll(async () => {
    page = await openAppPage();
    const { core } = page;
    const { project } = await registerProject(core, "site", "/tmp/kr-site");
    await core.store(project, { service: "mail", name: "token", value: fakeValue(), description: "made up", envName: null, source: "file" });
    use = async () => {
      await core.resolve(project, { refs: [{ envName: "TOKEN", ref: REF }] });
      await Bun.sleep(2); // each entry its own millisecond, as separate uses have
    };
    for (let i = 0; i < 40; i++) await use();
  });
  afterAll(() => page?.close());

  const openRecord = async (width: number, height: number): Promise<number> => {
    await page.size(width, height);
    await page.go("#/keys");
    await page.go("#/audit");
    await page.waitFor(`${ROWS} > 40`, "the record");
    return page.js<number>(ROWS);
  };

  test.each(SIZES)("%s: a new entry shows up while the record stays open, and the top of the list stays the top", async (_name, width, height) => {
    const before = await openRecord(width, height);
    await use();
    await page.waitFor(`${ROWS} === ${before + 1}`, "the new entry");
    expect(await page.js<number>(TOP)).toBe(0);
  });

  test.each(SIZES)("%s: the row being read stays where it is when entries come in above it", async (_name, width, height) => {
    const before = await openRecord(width, height);
    await page.js(`document.getElementById("main").scrollTop = 700`);
    const row = await page.js<Place>(FIRST_IN_VIEW);
    for (let i = 0; i < 3; i++) await use();
    await page.waitFor(`${ROWS} === ${before + 3}`, "three new entries");
    samePlace(await page.js<Place>(FIRST_IN_VIEW), row);
  });

  test("1440: the chosen entry, its detail and the focus stay when entries come in", async () => {
    const before = await openRecord(1440, 700);
    await page.js(`document.getElementById("main").scrollTop = 700`);
    await page.press(`document.querySelectorAll('#main [role="option"]')[8]`);
    const chosen = await page.js<Place>(`({ id: ${CHOSEN}.id, y: ${CHOSEN}.getBoundingClientRect().top })`);
    await page.js(`document.querySelector("#detail h2").dataset.mark = "same"`);
    await use();
    await page.waitFor(`${ROWS} === ${before + 1}`, "the new entry");
    samePlace(await page.js<Place>(`({ id: ${CHOSEN}.id, y: ${CHOSEN}.getBoundingClientRect().top })`), chosen);
    expect(await page.js<string>(`document.activeElement.closest('[role="option"]')?.id ?? document.activeElement.tagName`)).toBe(chosen.id);
    expect(await page.js<string | null>(`document.querySelector("#detail h2").dataset.mark ?? null`)).toBe("same"); // not drawn again under the reader
  });

  test("390: back from an open entry, the list is where it was although entries came in meanwhile", async () => {
    const before = await openRecord(390, 700);
    await page.js(`document.getElementById("main").scrollTop = 700`);
    await Bun.sleep(100);
    const row = await page.js<Place>(FIRST_IN_VIEW);
    await page.press(`document.querySelectorAll('#main [role="option"]')[8]`);
    expect(await page.js<string[]>(SHOWN)).toEqual(["detail"]);
    for (let i = 0; i < 2; i++) await use();
    await Bun.sleep(5500); // one round of the list's own reading
    await page.press(`document.querySelector("#detail a.back")`);
    await page.waitFor(`${ROWS} === ${before + 2}`, "the new entries");
    samePlace(await page.js<Place>(FIRST_IN_VIEW), row);
  });

  test("390: help opens on its topics, and the back button of a topic goes there", async () => {
    await page.size(390, 700);
    await page.go("#/keys");
    await page.go("#/help");
    expect(await page.js<string[]>(SHOWN)).toEqual(["main"]);
    await page.press(`document.querySelector("#main #help-connect a")`);
    expect(await page.js<string[]>(SHOWN)).toEqual(["detail"]);
    await page.press(`document.querySelector("#detail a.back")`);
    expect(await page.js<string[]>(SHOWN)).toEqual(["main"]);
  });

  test("1440: help without a topic still shows the list and, beside it, what to pick", async () => {
    await page.size(1440, 700);
    await page.go("#/keys");
    await page.go("#/help");
    expect(await page.js<string[]>(SHOWN)).toEqual(["tabs", "main", "detail"]);
    expect(await page.js<string>(`document.querySelector("#detail .pick-note").textContent`)).toContain(ko("help.pick"));
    await page.press(`document.querySelector("#main #help-list a")`);
    expect(await page.js<boolean>(OPEN_TOPIC("list"))).toBe(true);
  });

  test.each(SIZES)("%s: an address and a search result still open their help topic", async (_name, width, height) => {
    await page.size(width, height);
    await page.go("#/keys");
    await page.go("#/help/sync");
    expect(await page.js<string[]>(SHOWN)).toContain("detail");
    expect(await page.js<boolean>(OPEN_TOPIC("sync"))).toBe(true);
    await page.go("#/keys");
    const title = ko.list("help.topic.forgot")[0]!;
    await page.js(`(() => { const box = document.getElementById("search-input"); box.value = ${JSON.stringify(title)}; box.dispatchEvent(new Event("input")); })()`);
    await page.waitFor(`[...document.querySelectorAll("#search-list .search-label")].some((l) => l.textContent === ${JSON.stringify(title)})`, "the result");
    await page.js(`[...document.querySelectorAll("#search-list li")].find((l) => l.querySelector(".search-label").textContent === ${JSON.stringify(title)}).click()`);
    await Bun.sleep(200);
    expect(await page.js<string>("location.hash")).toBe("#/help/forgot");
    expect(await page.js<string[]>(SHOWN)).toContain("detail");
    expect(await page.js<boolean>(OPEN_TOPIC("forgot"))).toBe(true);
  });

  describe("approvals", () => {
    beforeAll(async () => {
      for (const n of [1, 2, 3, 4]) {
        const { project } = await registerProject(page.core, `app-${n}`, `/tmp/kr-app-${n}`);
        for (const k of [1, 2, 3, 4]) await page.core.requestInput(project, { service: `made-up-${n}`, name: `key-${k}`, description: "made up", envName: null });
      }
    });
    const EDGE = `[...document.querySelectorAll('#main [role="option"]')]`;
    const PANE = `document.getElementById("main").getBoundingClientRect()`;
    const openList = async (width: number, height: number): Promise<void> => {
      await page.size(width, height);
      await page.go("#/keys");
      await page.go("#/approvals");
      await page.waitFor(`${ROWS} === 16`, "the requests");
      await page.js(`document.getElementById("main").scrollTop = 430`);
      await Bun.sleep(100);
    };

    test.each([["top", `${EDGE}.find((r) => r.getBoundingClientRect().bottom > ${PANE}.top + 20)`], ["bottom", `${EDGE}.findLast((r) => r.getBoundingClientRect().top < ${PANE}.bottom - 20)`]] as const)(
      "1440: a press on the row at the %s edge does not move the list", async (_edge, row) => {
        await openList(1440, 700);
        const id = await page.js<string>(`(${row}).id`);
        await page.press(row);
        expect(await page.js<string>(`${CHOSEN}.id`)).toBe(id);
        expect(await page.js<number>(TOP)).toBe(430);
      });

    test("390: back from a request at the edge, the list is where it was", async () => {
      await openList(390, 700);
      await page.press(`${EDGE}.find((r) => r.getBoundingClientRect().bottom > ${PANE}.top + 20)`); // the bottom edge is under the notice line
      expect(await page.js<string[]>(SHOWN)).toEqual(["detail"]);
      await page.press(`document.querySelector("#detail a.back")`);
      expect(await page.js<number>(TOP)).toBe(430);
    });

    test("1440: a link to a request below the edge still brings its row into view", async () => {
      await openList(1440, 700);
      const id = await page.js<string>(`${EDGE}.at(-1).id`);
      await page.go("#/keys");
      await page.go(`#/approvals/${id.replace("approval-", "")}`);
      expect(await page.js<boolean>(`(() => { const r = ${CHOSEN}.getBoundingClientRect(), p = ${PANE}; return r.top >= p.top && r.bottom <= p.bottom; })()`)).toBe(true);
    });
  });
});
