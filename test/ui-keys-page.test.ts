// The keys screen in Chrome (D182, D183): the three columns are 2:5:3 whatever they hold, the table never needs a sideways scroll, its
// head stays, and what the person narrowed, sorted and opened is kept. Then the right column of every menu at its narrowest (360px).
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { openAppPage, type AppPage } from "./helpers/app-page";
import { fakeValue, registerProject } from "./helpers/core-fixture";
import { en, ko } from "./helpers/ui-text";

setDefaultTimeout(180_000); // many screens in one test, and a Windows runner is slower

const MAIN = `document.getElementById("main")`;
const ROWS = `[...document.querySelectorAll("#main tbody tr")]`;
const SHOWN_COLUMNS = `[...document.querySelectorAll("#main tbody tr:first-child td")].filter((c) => c.getClientRects().length > 0).map((c) => c.className.split(" ")[0])`;
const FK = `document.activeElement?.dataset.fk ?? null`;
const LONG = "a-very-long-name-that-goes-on-and-on-without-any-space-in-it";
const LONG_ENV = LONG.toUpperCase().replaceAll("-", "_");
const COUNT = 60;
const USUAL = [["aws", "secret-access-key"], ["cloudflare", "dns-token-2"], ["supabase", "service-role"]] as const; // as long as names usually get
const WIDTHS = [1200, 1440] as const; // the right column is 360px and 432px wide
/** What sticks out of the column of the open screen, at both widths, for both systems where the screen has a pick, with every fold open. */
async function misfits(page: AppPage, column: string, name: string): Promise<[string, string[]][]> {
  const bad: [string, string[]][] = [];
  const picks = `[...document.querySelectorAll("#${column} .os-guide button[data-os]")]`;
  await page.js(`document.querySelectorAll("#${column} details").forEach((d) => { d.open = true; })`);
  for (const os of (await page.js<number>(`${picks}.length`)) > 0 ? ["windows", "mac"] : [""]) {
    if (os) await page.js(`${picks}.find((b) => b.dataset.os === "${os}").click()`);
    for (const width of WIDTHS) {
      await page.size(width, 800);
      const out = await page.js<string[]>(outOf(column));
      if (out.length > 0) bad.push([`${name} ${os} ${width}`, out.slice(0, 4)]);
    }
  }
  return bad;
}
/** How many lines a text takes. */
const LINES = `((n) => { const tops = new Set(), r = document.createRange(), texts = document.createTreeWalker(n, NodeFilter.SHOW_TEXT); while (texts.nextNode()) { r.selectNodeContents(texts.currentNode); for (const b of r.getClientRects()) tops.add(Math.round(b.bottom)); } return tops.size; })`;

/** What sticks out of a column: past its edge, or cut by its own box. A box that scrolls by itself (a code block) is fine. */
const outOf = (column: string): string => `(() => {
  const col = document.getElementById("${column}"), edge = col.getBoundingClientRect().left + col.clientWidth;
  const scrolls = (n) => { for (let p = n; p && p !== col; p = p.parentElement) if (["auto", "scroll"].includes(getComputedStyle(p).overflowX)) return true; return false; };
  const out = [...col.querySelectorAll("*")].filter((n) => n.getClientRects().length > 0 && !n.closest(".sr-only") && !scrolls(n)
    && (n.getBoundingClientRect().right > edge + 1 || (n.scrollWidth > n.clientWidth + 1 && getComputedStyle(n).overflowX !== "visible" && !["INPUT", "TEXTAREA", "SELECT"].includes(n.tagName))));
  return [...(col.scrollWidth > col.clientWidth ? ["the column scrolls sideways"] : []), ...out.map((n) => n.tagName + "." + n.className + ": " + n.textContent.slice(0, 40))];
})()`;

/** The parts of the table that stay on one line, and how far each one goes past the padding of its cell. */
const SHORT = `[...document.querySelectorAll("#main th, #main td .copy-ref, #main td .badge, #main td time, #main td.k-projects")].filter((n) => n.getClientRects().length > 0).map((n) => {
  const cell = n.closest("th, td"), box = cell.getBoundingClientRect(), r = document.createRange();
  r.selectNodeContents(cell);
  const right = n === cell ? r.getBoundingClientRect().right : n.getBoundingClientRect().right;
  return { n, column: cell.tagName.toLowerCase() + "." + cell.className, text: n.textContent, cell: box.width, over: right - (box.right - parseFloat(getComputedStyle(cell).paddingRight)) };
})`;
const pastTheirCell = (page: AppPage): Promise<string[]> => page.js(`[...new Set(${SHORT}.filter((s) => s.over > 0.5).map((s) => s.column + " '" + s.text + "' is " + s.over.toFixed(1) + "px past the padding of its cell of " + s.cell.toFixed(1) + "px"))]`);
/** For a failure on a computer one cannot look at: how wide the cells are and which fonts were really used. */
async function measured(page: AppPage): Promise<string> {
  const lines: string[] = [];
  for (const part of ["th.k-ref", "td .word", "td .copy-ref", "td.k-env", "td.k-projects", "td time", "td .badge"]) {
    const node = `document.querySelector("#main ${part}")`;
    const size = await page.js<string>(`(() => { const n = ${node}, c = n.closest("th, td"); return "cell " + c.getBoundingClientRect().width.toFixed(1) + "px, it " + n.getBoundingClientRect().width.toFixed(1) + "px"; })()`);
    lines.push(`${part}: ${size}, ${(await page.fonts(node)).join(" + ") || "no text"}`);
  }
  return lines.join("\n");
}
/** Letters this much wider than those of this computer, as another system may have: by the space after each, so no font has to be there.
 * A Hangul letter is about 0.9em wide and a Latin one 0.55em. The sheet is made in script: the page's policy refuses a style element. */
const widen = (page: AppPage, percent: number, letters: "hangul" | "all"): Promise<void> => page.js(`(() => {
  const sheet = new CSSStyleSheet();
  sheet.replaceSync("${letters === "hangul" ? "#main :is(th, th button, .copy-ref, .badge, time)" : "#main :is(th, td, button, .badge, time):not(.k-env)"} { letter-spacing: ${((letters === "hangul" ? 0.9 : 0.55) * percent) / 100}em; }");
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
})()`);
const usualLetters = (page: AppPage): Promise<void> => page.js(`document.adoptedStyleSheets = document.adoptedStyleSheets.slice(0, 1)`); // the scroll bars stay

describe("the keys screen, in Chrome", () => {
  let page: AppPage;
  let long = "";

  beforeAll(async () => {
    page = await openAppPage({ wideBars: true });
    const { project } = await registerProject(page.core, "shop-web", "/tmp/kr-shop-web");
    for (let n = 1; n < COUNT - USUAL.length; n++) {
      await page.core.store(project, { service: `made-up-${n % 7}`, name: `key-${n}`, value: fakeValue(), description: `made up ${n}`, envName: n % 2 ? `MADE_UP_${n}` : null, source: n === 5 ? "chat" : "file" });
    }
    await page.core.store(project, { service: "long", name: LONG, value: fakeValue(), description: LONG.repeat(3), envName: LONG.toUpperCase().replaceAll("-", "_"), source: "file" });
    for (const [i, [service, name]] of USUAL.entries()) await page.core.store(project, { service, name, value: fakeValue(), description: `what it is for ${i}`, envName: `${service}_${name}`.toUpperCase().replaceAll("-", "_"), source: "file" });
    await page.go("#/help");
    await page.go("#/keys");
    await page.waitFor(`${ROWS}.length === ${COUNT}`, "the keys");
    long = await page.js<string>(`${ROWS}.find((r) => r.textContent.includes("${LONG}")).id.slice(4)`);
  });
  afterAll(() => page?.close());

  test("the bars of this page take room, as on Windows", async () => {
    await open(1440);
    expect(await page.js<number>(`${MAIN}.offsetWidth - ${MAIN}.clientWidth`)).toBeGreaterThanOrEqual(15);
  });

  const open = async (width: number, height = 800, hash = "#/keys"): Promise<void> => {
    await page.size(width, height);
    await page.go("#/help"); // leaving the screen forgets what it was narrowed to
    await page.go(hash);
    await page.waitFor(`${ROWS}.length === ${COUNT}`, "the keys");
  };

  test.each([[1200, [240, 600, 360]], [1440, [288, 720, 432]], [1920, [384, 960, 576]]] as const)("%i: the columns are 2:5:3, also with a long key open", async (width, want) => {
    for (const hash of ["#/keys", `#/keys/${long}`, `#/keys/${long}/edit`]) {
      await open(width, 800, hash);
      expect(await page.js<number[]>(`["tabs", "main", "detail"].map((id) => Math.round(document.getElementById(id).getBoundingClientRect().width))`)).toEqual([...want]);
    }
  });

  test.each([
    [1920, ["k-name", "k-ref", "k-env", "k-projects", "k-when", "k-status"]],
    [1440, ["k-name", "k-ref", "k-env", "k-projects", "k-when", "k-status"]],
    [1200, ["k-name", "k-ref", "k-projects", "k-when", "k-status"]],
    [1000, ["k-name", "k-ref", "k-env", "k-projects", "k-when", "k-status"]],
    [768, ["k-name", "k-ref", "k-when", "k-status"]],
  ] as const)("%i: nothing sticks out of the table, and the least needed columns go first", async (width, columns) => {
    await open(width);
    expect(await page.js<string[]>(SHOWN_COLUMNS)).toEqual([...columns]);
    expect(await page.js<string[]>(outOf("main"))).toEqual([]);
  });

  // D184: more keys at a glance. 56px: the name, one line about it, and the space around them.
  test.each([["ko", 1440, 57], ["en", 1440, 57], ["ko", 1200, 57], ["en", 1200, 79], ["ko", 768, 57], ["en", 768, 79], ["ko", 540, 57], ["en", 540, 79],
    // the same with wider letters: the widths of the table may not depend on the fonts of one system
    ["ko", 1440, 57, 20, "hangul"], ["ko", 1200, 57, 20, "hangul"], ["ko", 768, 57, 20, "hangul"], ["ko", 540, 57, 20, "hangul"], ["en", 1440, 79, 10, "all"], ["en", 1200, 79, 10, "all"],
  ] as [lang: "ko" | "en", width: number, most: number, wider?: number, letters?: "hangul" | "all"][])("%s %i: a usual key is at most %ipx high, the head one line, and no word is broken (wider letters: %p %p)", async (lang, width, most, wider = 0, letters = "all") => {
    await page.js(`document.querySelector('#lang button[data-value="${lang}"]').click()`);
    try {
      await open(width);
      if (wider > 0) {
        const button = `document.querySelector("#main .copy-ref").getBoundingClientRect().width`;
        const before = await page.js<number>(button);
        await widen(page, wider, letters);
        expect(await page.js<number>(button)).toBeGreaterThan(before * (1 + wider / 300)); // the letters did get wider (the space around them did not)
      }
      const seen = await page.js<{ rows: number[]; lines: number[]; words: number[] }>(`(() => {
        const usual = ${ROWS}.filter((r) => r.querySelectorAll(".badge").length === 1 && !r.textContent.includes("${LONG}"));
        return { rows: usual.map((r) => r.getBoundingClientRect().height), lines: [...document.querySelectorAll("#main th, #main .k-when time")].filter((n) => n.getClientRects().length > 0).map(${LINES}),
          words: usual.flatMap((r) => [...r.querySelectorAll(".word")]).map(${LINES}) };
      })()`);
      expect(await pastTheirCell(page)).toEqual([]); // no cell runs into the next
      expect(seen.rows.length).toBeGreaterThan(50);
      expect(Math.max(...seen.rows)).toBeLessThanOrEqual(most); // with its line; in English at 1200 a longer name turns once
      expect(Math.max(...seen.lines)).toBe(1);
      expect(seen.words.length).toBeGreaterThan(100);
      expect(Math.max(...seen.words)).toBe(1);
      // the name the app reads turns after an underscore: no line of it starts inside a word
      expect(await page.js<string[]>(`[...document.querySelectorAll("#main td.k-env:not(.none)")].filter((n) => n.getClientRects().length > 0 && !n.textContent.includes("${LONG_ENV}")).flatMap((n) => {
        const texts = document.createTreeWalker(n, NodeFilter.SHOW_TEXT), r = document.createRange(), out = []; let last = null, before = "";
        while (texts.nextNode()) for (const [i, letter] of [...texts.currentNode.data].entries()) { r.setStart(texts.currentNode, i); r.setEnd(texts.currentNode, i + 1); const top = r.getBoundingClientRect().top; if (last !== null && top > last + 5 && before !== "_") out.push(n.textContent + " at " + letter); last = top; before = letter; }
        return out; })`)).toEqual([]);
      expect(await page.js<string[]>(outOf("main"))).toEqual([]);
    } catch (err) {
      console.error(`${lang} ${width}, letters wider by ${wider}%:\n${await measured(page)}`);
      throw err;
    } finally {
      await usualLetters(page);
      await page.js(`document.querySelector('#lang button[data-value="ko"]').click()`);
    }
  });

  test("sorting moves no column", async () => {
    const lefts = `[...document.querySelectorAll("#main th")].map((h) => Math.round(h.getBoundingClientRect().left))`;
    for (const width of [768, 1200, 1440]) {
      await open(width);
      const before = await page.js<number[]>(lefts);
      for (const by of ["when", "when", "name"]) {
        await page.js(`document.querySelector('[data-fk="sort:${by}"]').click()`);
        expect(await page.js<string>(`document.querySelector("#main th.k-${by}").ariaSort`)).not.toBe("none");
        expect(await page.js<number[]>(lefts)).toEqual(before);
      }
    }
  });

  test("390: a key is a block with its name, last change and status, and no table head", async () => {
    await open(390, 844);
    expect(await page.js<boolean>(`document.querySelector("#main thead").getClientRects().length > 0`)).toBe(false);
    expect(await page.js<string[]>(outOf("main"))).toEqual([]);
    const tops = await page.js<number[]>(`["k-name", "k-when", "k-status"].map((c) => document.querySelector("#main tbody tr ." + c).getBoundingClientRect().top)`);
    expect(tops).toEqual([...tops].sort((a, b) => a - b));
  });

  test("the head stays at the top of the list, with nothing readable above it", async () => {
    await open(1440);
    await page.js(`${MAIN}.scrollTop = 1500`);
    const seen = await page.js<{ gap: number; covered: number }>(`(() => { const pane = ${MAIN}.getBoundingClientRect(), head = document.querySelector("#main th").getBoundingClientRect();
      return { gap: head.top - pane.top, covered: -Number(/ 0px (-?[0-9.]+)px 0px 0px$/.exec(getComputedStyle(document.querySelector("#main th")).boxShadow)[1]) }; })()`);
    expect(seen.gap).toBeGreaterThanOrEqual(0);
    expect(seen.covered).toBeGreaterThanOrEqual(seen.gap); // the shadow of the head covers the space above it
  });

  test("the arrow keys go from row to row and never stop under the head, and Enter opens", async () => {
    await open(1440);
    await page.js(`${ROWS}[30].querySelector("button").focus()`);
    for (let n = 0; n < 12; n++) await page.js(`document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true }))`);
    expect(await page.js<boolean>(`document.activeElement === ${ROWS}[18].querySelector("button")`)).toBe(true);
    expect(await page.js<boolean>(`document.activeElement.getBoundingClientRect().top >= document.querySelector("#main th").getBoundingClientRect().bottom`)).toBe(true);
    const id = await page.js<string>(`${ROWS}[18].id.slice(4)`);
    await page.js(`document.activeElement.click()`);
    await page.waitFor(`location.hash === "#/keys/${id}"`, "the open key");
  });

  test("a press on a row keeps the place, the chip and the words, and the row has the focus", async () => {
    await open(1440);
    await page.js(`document.querySelector('[data-fk="only:used"]').click()`);
    await page.js(`(() => { const box = document.querySelector('#main input[type="search"]'); box.value = "made-up"; box.dispatchEvent(new Event("input", { bubbles: true })); })()`);
    await page.js(`${MAIN}.scrollTop = 900`);
    await Bun.sleep(100);
    const row = `${ROWS}.find((r) => r.getBoundingClientRect().top > 300)`;
    const id = await page.js<string>(`${row}.id`);
    await page.press(`${row}.querySelector(".k-projects")`); // a part of the row that is no button
    await page.waitFor(`document.querySelector('#main tr[aria-selected="true"]')?.id === ${JSON.stringify(id)}`, "the open key");
    expect(await page.js<number>(`${MAIN}.scrollTop`)).toBe(900);
    expect(await page.js<string>(FK)).toBe(`key:${id.slice(4)}`);
    expect(await page.js<string>(`document.querySelector('#main input[type="search"]').value`)).toBe("made-up");
    expect(await page.js<string>(`document.querySelector('#main .only[aria-pressed="true"]').dataset.fk`)).toBe("only:used");
    expect(await page.js<number>(`${ROWS}.length`)).toBe(COUNT - 1 - USUAL.length);
  });

  test("a key picked in the top search is there though the list was narrowed to others", async () => {
    await open(1440);
    await page.js(`document.querySelector('[data-fk="only:todo"]').click()`);
    expect(await page.js<number>(`${ROWS}.length`)).toBe(1);
    await page.js(`(() => { const box = document.getElementById("search-input"); box.value = "${LONG}"; box.dispatchEvent(new Event("input")); })()`);
    await page.waitFor(`document.querySelector("#search-list li .search-label")?.textContent.includes("${LONG}")`, "the result");
    await page.js(`document.querySelector("#search-list li").click()`);
    await page.waitFor(`document.querySelector('#main tr[aria-selected="true"]')?.id === "key-${long}"`, "the key in the list");
  });

  describe("the right column at 360px", () => {
    beforeAll(async () => {
      const { project } = await registerProject(page.core, LONG, `/tmp/${LONG}/${LONG}/web`);
      await page.core.requestInput(project, { service: "asked", name: LONG, description: LONG, envName: null });
      await page.size(1200, 800);
    });

    test("every item of every menu, with its folds open, and every form fits", async () => {
      const ids = async (menu: string): Promise<string[]> => {
        await page.go(`#/${menu}`);
        await page.waitFor(`document.querySelector("#main [aria-selected]")`, menu);
        return page.js<string[]>(`[...document.querySelectorAll("#main [aria-selected]")].map((r) => r.id.replace(/^[a-z]+-/, ""))`);
      };
      const hashes = ["#/keys", "#/keys/new", `#/keys/${long}`, ...["copy", "edit", "delete"].map((form) => `#/keys/${long}/${form}`)];
      for (const menu of ["approvals", "projects", "audit", "settings", "help"]) {
        const found = await ids(menu);
        hashes.push(`#/${menu}`, ...(menu === "audit" ? found.slice(0, 3) : found).map((id) => `#/${menu}/${id}`));
      }
      const asked = (await ids("approvals"))[0];
      hashes.push(`#/approvals/${asked}/approve`, `#/approvals/${asked}/deny`);
      expect(hashes.length).toBeGreaterThan(30);
      const bad: [string, string[]][] = [];
      for (const hash of hashes) {
        await page.go(hash);
        expect([hash, await page.js<number>(`document.getElementById("detail").clientWidth > 300 && document.getElementById("detail").textContent.trim().length`)]).not.toEqual([hash, 0]);
        bad.push(...(await misfits(page, "detail", hash)));
      }
      expect(bad).toEqual([]);
    });
  });
});

// The states a fresh app does not have: GitHub on and stopped, a backup folder, files to restore from, two values for one key.
describe("the right column at 360px and 432px, in the fuller states", () => {
  const at = "2026-12-30T05:00:00.000Z";
  const dir = `/Volumes/KEYS/${LONG}/keyref-backup`;
  const github = { mode: "on", repo: `octo-fake-account-name/${LONG}`, account: "octo-fake-account-name", reason: null, checkedAt: at, inherited: true };
  const file = { path: `${dir}/new.krbak`, name: `${LONG}.krbak`, at, bytes: 84_000, disk: "KEYS", thisComputer: false };
  const replies = {
    "GET /web/remote": github,
    "GET /web/backup": { folder: { dir, lastFile: `${LONG}.krbak`, lastBytes: 84_000, lastOkAt: at, lastError: null, pendingSince: null, kept: 5 }, places: [], restorePending: false, recovered: null },
    "GET /web/restore/files": { items: [file, { ...file, path: `${dir}/old.krbak` }] },
    "POST /web/restore/preview": { token: "tok-1", createdAt: at, relation: "diverged", add: [`stripe/${LONG}`, "aws/s3"], change: [`aws/${LONG}`], conflict: [`openai/${LONG}`], deletedHere: [{ ref: `github/${LONG}`, deletedAt: at }], remove: [`old/${LONG}`], same: 14 },
    "GET /web/secrets": { items: [{ id: "two", ref: `keyref://two/${LONG}?mcp=keyref`, service: "two", name: LONG, description: LONG, envName: LONG.toUpperCase(), exposed: true, conflicts: [{ updatedAt: at, deviceId: "other" }], updatedAt: at, deviceId: "here" }] },
  };
  const states = { on: github, stopped: { ...github, mode: "stopped", reason: "moved" } };

  test.each(["ko", "en"] as const)("%s: settings, restore, GitHub and the two values fit", async (lang) => {
    const page = await openAppPage({ lang, replies, wideBars: true });
    try {
      await page.size(1200, 800);
      const bad: [string, string[]][] = [];
      let seen = "";
      for (const [name, remote] of Object.entries(states)) {
        await page.answer({ "GET /web/remote": remote });
        await page.go("#/keys");
        await page.js(`location.reload()`);
        await Bun.sleep(300);
        await page.waitFor(`document.querySelector("#main [aria-selected], #main tbody tr")`, "the app again");
        await page.go("#/settings");
        const ids = await page.js<string[]>(`[...document.querySelectorAll("#main [aria-selected]")].map((r) => r.id.replace("settings-", ""))`);
        const hashes = [...ids.map((id) => `#/settings/${id}`), ...["github/change", "github/off", "backup/folder", "backup/off"].map((form) => `#/settings/${form}`), "#/keys/two", "#/keys/two/conflict"];
        for (const hash of hashes) {
          await page.go(hash);
          await Bun.sleep(150); // its own answers
          seen += await page.js<string>(`document.getElementById("detail").textContent`);
          bad.push(...(await misfits(page, "detail", `${name} ${hash}`)));
        }
        await page.go("#/keycheck"); // in the middle column
        bad.push(...(await misfits(page, "main", `${name} #/keycheck`)));
      }
      for (const width of [1440, 1200, 768]) { // both warnings at once, in the last column
        await page.size(width, 800);
        await page.go("#/keys");
        const badges = `[...document.querySelectorAll("#main td.k-status .badge")]`;
        expect([width, await page.js<number>(`${badges}.length`)]).toEqual([width, 3]);
        expect([width, await page.js<number>(`${LINES}(document.querySelector("#main .k-when time"))`)]).toEqual([width, 1]); // a date of another year too
        expect([width, await page.js<boolean>(`${badges}.every((b) => b.getBoundingClientRect().right <= b.parentElement.getBoundingClientRect().right)`)]).toEqual([width, true]);
      }
      for (const text of [github.repo, dir, `stripe/${LONG}`]) expect([text, seen.includes(text)]).toEqual([text, true]); // the fuller states were there
      expect(bad).toEqual([]);
    } finally {
      await page.close();
    }
  });

  test.each(["ko", "en"] as const)("%s: the screens of the first setup fit", async (lang) => {
    const page = await openAppPage({ state: "setup", lang, wideBars: true });
    try {
      const t = lang === "ko" ? ko : en;
      const press = async (key: string): Promise<void> => {
        await page.js(`[...document.querySelectorAll("#main button")].find((b) => b.textContent === ${JSON.stringify(t(key))}).click()`);
        await Bun.sleep(300);
      };
      const bad = await misfits(page, "main", "start");
      await press("setup.new_restore");
      expect(await page.js<number>(`document.querySelectorAll("#main .os-guide").length`)).toBeGreaterThan(0);
      bad.push(...(await misfits(page, "main", "restore")));
      await press("setup.back");
      await press("setup.new_button");
      await page.waitFor(`document.querySelector("#main").textContent.includes(${JSON.stringify(t("setup.key_once_title"))})`, "the first key");
      bad.push(...(await misfits(page, "main", "the first key")));
      expect(bad).toEqual([]);
    } finally {
      await page.close();
    }
  });
});
