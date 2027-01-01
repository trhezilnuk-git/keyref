// D181: where the words depend on the computer's system, the person picks [Mac] or [Windows] beside them. It starts with this
// computer, one pick changes every such place and is kept in this browser, and only the explanations change.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { el, type FakeElement } from "./helpers/fake-dom";
import { reader, screenDeps, usePage } from "./helpers/screen-deps";

const load = (file: string) => import(`../ui/${file}?as-module`.toString());
const { makeOsGuide, pickOs } = (await load("os-guide.js")) as typeof import("../ui/os-guide.js");
const i18n = (await load("i18n.js")) as typeof import("../ui/i18n.js");
const KO = (await load("text-ko.js")) as typeof import("../ui/text-ko.js");
const EN = (await load("text-en.js")) as typeof import("../ui/text-en.js");
const { buildBackupSettings } = await load("backup-view.js");
const { buildRestoreSettings } = await load("restore-view.js");
const { reasonNodes } = (await load("remote.js")) as typeof import("../ui/remote.js");
const { buildHelpView, buildGettingStarted, HELP_TOPIC_IDS } = (await load("help.js")) as typeof import("../ui/help.js");
const { guideAddress } = (await load("guide-links.js")) as typeof import("../ui/guide-links.js");
const { buildProjectsView } = await load("projects-view.js");
const page = usePage();
const UI = join(import.meta.dir, "../ui");

const MAC_AGENT = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";
const WINDOWS_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";
const MAC_WORDS = /install\.sh|\bbash\b|Finder|[⌘⌥]|Library\/|\bTrash\b|터미널|[Tt]erminal|\/Volumes/;
const WINDOWS_WORDS = /install\.ps1|powershell|탐색기|Explorer|Recycle Bin|LOCALAPPDATA|[A-Z]:\\/i;
type Lang = "ko" | "en";
type Os = "mac" | "windows";
const DICTS = {
  mac: { ko: KO.TEXT, en: EN.TEXT },
  windows: { ko: i18n.windowsText(KO.TEXT, KO.WINDOWS_WORDS), en: i18n.windowsText(EN.TEXT, EN.WINDOWS_WORDS) },
};
const textOf = (os: Os, lang: Lang) => i18n.makeText(DICTS[os][lang] as any, lang);

function boot({ agent = MAC_AGENT, lang = "ko" as Lang, saved = null as string | null } = {}) {
  const kept: string[] = [];
  const own: Os = i18n.isWindows(agent) ? "windows" : "mac";
  const osGuide = makeOsGuide({ el, own, saved, textOf: (os: Os) => textOf(os, lang), onPick: (os: string) => void kept.push(os) } as any) as any;
  return { osGuide, kept, own, t: textOf(own, lang) };
}
const buttons = (node: FakeElement) => node.all().filter((n) => n.tag === "button" && n.props["data-os"]);
const pressed = (node: FakeElement) => buttons(node).filter((b) => b.props["aria-pressed"] === "true").map((b) => b.props["data-os"]);
const pick = (node: FakeElement, os: Os) => buttons(node).find((b) => b.props["data-os"] === os)!.fire("click");
// what the explanation says: without the buttons and the line that names both systems
const said = (node: FakeElement) => node.all().filter((n) => n.props.class === "os-text").map((n) => n.textContent).join("\n");
const hint = (boxed: ReturnType<typeof boot>) => boxed.osGuide((t: any) => [el("p", {}, t("backup.path_hint"))]) as FakeElement;

describe("the pick", () => {
  test.each([["Mac", MAC_AGENT, "mac"], ["Windows", WINDOWS_AGENT, "windows"]] as const)("%s: starts with this computer and says which one that is", (name, agent, os) => {
    const node = hint(boot({ agent }));
    expect(pressed(node)).toEqual([os]);
    expect(buttons(node).map((b) => b.textContent)).toEqual(["Mac", "Windows"].map((n) => (n === name ? `${n} · 이 컴퓨터` : n)));
    expect(node.textContent).not.toContain("설명입니다");
    expect(node.all().find((n) => n.props.role === "group")!.props["aria-label"]).toBeTruthy();
    for (const b of buttons(node)) expect([b.props.type, b.disabled]).toEqual(["button", false]); // not a submit, and reached with Tab
  });
  test("one pick changes every place, is kept, and says that it is not this computer", async () => {
    const b = boot();
    const [one, two] = [hint(b), hint(b)];
    await pick(one, "windows");
    for (const node of [one, two]) {
      expect(pressed(node)).toEqual(["windows"]);
      expect(said(node)).toContain("파일 탐색기");
      expect(node.textContent).toContain("이 컴퓨터는 Mac입니다. 아래는 Windows 설명입니다.");
    }
    expect([b.kept, b.osGuide.os()]).toEqual([["windows"], "windows"]);
    await pick(two, "mac");
    expect([said(one).includes("Finder"), one.textContent.includes("설명입니다")]).toEqual([true, false]);
  });
  test("a kept pick is used after a reload; an odd one gives this computer", () => {
    expect(pressed(hint(boot({ saved: "windows" })))).toEqual(["windows"]);
    for (const saved of [null, "", "linux", "Windows", "__proto__"]) expect([saved, pickOs(saved, "mac"), pickOs(saved, "windows")]).toEqual([saved, "mac", "windows"]);
  });
  test("words that are the same on both get no buttons", () => {
    const node = boot().osGuide((t: any) => [el("p", {}, t("backup.lede"))]) as FakeElement;
    expect([buttons(node).length, node.textContent]).toEqual([0, textOf("mac", "ko")("backup.lede")]);
  });
  test("the guide opens with the pick; without one the address is as before", () => {
    expect(guideAddress("ko", "dark", "backup", "windows")).toStartWith("/guide?lang=ko&theme=dark&os=windows#");
    expect(guideAddress("ko", "dark", "backup")).toStartWith("/guide?lang=ko&theme=dark#");
    expect(() => guideAddress("ko", "dark", "backup", "linux")).toThrow();
  });
});

// Every place with words of one system. Each is built for one computer and read for both picks.
const BACKUP = { folder: null, places: [{ name: "KEYS", path: "/Volumes/KEYS", freeBytes: 14e9 }], restorePending: false, recovered: null };
const PLACES: Record<string, (b: ReturnType<typeof boot>) => FakeElement> = {
  "backup folder": (b) => buildBackupSettings({ ...screenDeps({}, { remote: { mode: "off" }, backup: BACKUP }, b.t).deps, osGuide: b.osGuide, form: "folder" }).node,
  "help: connect": (b) => topic(b, "connect"),
  "help: update": (b) => topic(b, "update"),
  "help: new computer": (b) => topic(b, "new-computer"),
  "help: forgot": (b) => topic(b, "forgot"),
  "first steps": (b) => buildGettingStarted({ el, t: b.t, secrets: [], projects: [], osGuide: b.osGuide } as any) as unknown as FakeElement,
  "GitHub could not be asked": (b) => el("div", {}, reasonNodes({ el, t: b.t, osGuide: b.osGuide, reason: "signed-out" } as any)),
  "the repository is public": (b) => el("div", {}, reasonNodes({ el, t: b.t, osGuide: b.osGuide, reason: "public", repo: "octo-fake/vault-fake" } as any)),
};
const topic = (b: ReturnType<typeof boot>, id: string): FakeElement => (buildHelpView({ el, t: b.t, osGuide: b.osGuide } as any).node as unknown as FakeElement).all().find((n) => n.props.id === `help-${id}`)!;

describe.each(["ko", "en"] as const)("%s: every place follows the pick, on both computers", (lang) => {
  test.each(Object.keys(PLACES))("%s", async (name) => {
    for (const agent of [MAC_AGENT, WINDOWS_AGENT]) {
      const b = boot({ agent, lang });
      const node = PLACES[name]!(b);
      expect([name, buttons(node).length]).toEqual([name, 2]);
      await pick(node, "windows");
      expect([name, agent, said(node).match(MAC_WORDS)]).toEqual([name, agent, null]);
      expect([name, said(node).length > 20]).toEqual([name, true]);
      await pick(node, "mac");
      expect([name, agent, said(node).match(WINDOWS_WORDS)]).toEqual([name, agent, null]);
    }
  });
  test("the other help topics have no words of one system", () => {
    for (const id of HELP_TOPIC_IDS.filter((i) => !["connect", "update", "new-computer", "forgot"].includes(i))) {
      const node = topic(boot({ lang }), id);
      expect([id, buttons(node).length, node.textContent.match(MAC_WORDS), node.textContent.match(WINDOWS_WORDS)]).toEqual([id, 0, null, null]);
    }
  });
  test("a path that is not complete is explained for this computer, whatever is picked", () => {
    for (const key of ["backup.folder.not-absolute", "restore.error.not-absolute"]) {
      expect([key, textOf("mac", lang)(key).includes("/"), textOf("windows", lang)(key).includes("C:\\")]).toEqual([key, true, true]);
    }
  });
});

describe("only the explanation changes", () => {
  test("the folder form keeps what was typed and chosen, and the disks stay those of this computer", async () => {
    const b = boot();
    const s = screenDeps({}, { remote: { mode: "off" }, backup: BACKUP }, b.t);
    const node = buildBackupSettings({ ...s.deps, osGuide: b.osGuide, form: "folder" }).node as FakeElement;
    const on = reader(node, s.fields);
    const [path, password] = [on.input(b.t("backup.path")), on.input(b.t("common.password_check"))];
    Object.assign(path, { value: "/Users/x/backup" });
    Object.assign(password, { value: "pw" });
    on.byId("place-other").checked = true;
    await pick(node, "windows");
    expect([node.all().includes(path), node.all().includes(password), path.value, password.value, on.byId("place-other").checked]).toEqual([true, true, "/Users/x/backup", "pw", true]);
    expect(on.byId("place-0").props.value).toBe("/Volumes/KEYS");
    expect(path.props["aria-describedby"]).toBe(String(node.all().find((n) => n.props.id === path.props["aria-describedby"])?.props.id)); // the hint still belongs to the box
  });
  test("a disk first: no path is needed, and the path part shows only for another folder", async () => {
    const b = boot();
    const s = screenDeps({}, { remote: { mode: "off" }, backup: BACKUP }, b.t);
    const node = buildBackupSettings({ ...s.deps, osGuide: b.osGuide, form: "folder" }).node as FakeElement;
    const on = reader(node, s.fields);
    const text = on.text();
    expect(text.indexOf(b.t("backup.pick_disk"))).toBeGreaterThan(-1);
    expect(text.indexOf(b.t("backup.pick_disk"))).toBeLessThan(text.indexOf("KEYS"));
    const part = node.all().find((n) => n.props.class === "other-folder")!;
    expect([part.hidden, buttons(part).length]).toEqual([true, 2]);
    Object.assign(on.byId("place-0"), { checked: false });
    Object.assign(on.byId("place-other"), { checked: true });
    await on.byId("place-other").fire("change");
    expect(part.hidden).toBe(false);
  });
  test("recovery: the path of another file is explained beside its box", async () => {
    const b = boot();
    const s = screenDeps({ "GET /web/restore/files": () => ({ items: [] }) }, { backup: BACKUP }, b.t);
    const node = buildRestoreSettings({ ...s.deps, osGuide: b.osGuide }).node as FakeElement;
    await Bun.sleep(1);
    await pick(node, "windows");
    expect([said(node).includes("파일 탐색기"), said(node).includes("E:\\")]).toEqual([true, true]);
  });
  test("the projects screen: how to connect one", async () => {
    const b = boot();
    page.hash = "#/projects";
    const node = buildProjectsView({ ...screenDeps({}, { projects: [], secrets: [], approvals: [] }, b.t).deps, osGuide: b.osGuide, bindListKeys: () => {}, badge: (x: string) => el("span", {}, x), when: () => "", redraw: (n: FakeElement, make: () => FakeElement[]) => n.replaceChildren(...make()) }).node as FakeElement;
    await pick(node, "windows");
    expect(said(node)).toContain("PowerShell");
  });
});

test("app.js: this computer's words by the browser it runs in, the pick kept beside language and theme, and no setting of its own", () => {
  const app = readFileSync(join(UI, "app.js"), "utf8");
  expect(app).toContain('const OWN_OS = isWindows(navigator.userAgent) ? "windows" : "mac";');
  expect(app).toContain('const OS_KEY = "keyref.os";');
  expect(app).toContain("localStorage.setItem(OS_KEY, os)");
  expect(app).toContain("saved: localStorage.getItem(OS_KEY)");
  expect(readFileSync(join(UI, "settings-view.js"), "utf8")).not.toContain("os.");
});
test("no screen file writes a command or a path of one system itself", () => {
  for (const file of readdirSync(UI).filter((f) => f.endsWith(".js") && !f.startsWith("text-"))) {
    const code = readFileSync(join(UI, file), "utf8").replace(/^\s*(\/\/|\*|\/\*).*$/gm, "");
    expect([file, code.match(/install\.(sh|ps1)|Finder|File Explorer|LOCALAPPDATA|Library\//)]).toEqual([file, null]);
  }
});
