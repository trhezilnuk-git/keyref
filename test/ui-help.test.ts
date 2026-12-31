// The help tab and the getting-started steps (ui/help.js, D135 C1 and C3) driven through the small fake DOM. The full
// guide behind the first link: test/web-guide.test.ts.
import { describe, expect, test } from "bun:test";
import { el, type FakeElement } from "./helpers/fake-dom";
import { en, ko } from "./helpers/ui-text";

// A query keeps this import apart from web.ts, which loads the same file as text.
const { guideSeeLink } = (await import("../ui/guide-links.js?as-module".toString())) as typeof import("../ui/guide-links.js");
const ui = (await import(`../ui/help.js?as-module`.toString())) as typeof import("../ui/help.js");

const byTag = (root: FakeElement, tag: string) => root.all().filter((n) => n.tag === tag);

describe("C3: the help tab", () => {
  test("the full guide link comes first and opens /guide in a new tab that cannot reach this one", () => {
    const { node } = ui.buildHelpView({ el, t: ko });
    const [heading, link] = node.children as FakeElement[];
    expect(heading?.tag).toBe("h1");
    expect(heading?.textContent).toBe("도움말");
    expect(link?.tag === "a" ? link : link?.querySelector("a")).toBeTruthy();
    const a = (link?.tag === "a" ? link : link?.querySelector("a")) as FakeElement;
    expect(a.textContent).toBe("가이드 열기");
    expect(a.props.href).toBe("/guide?lang=ko&theme=system"); // D141 C4: the guide is drawn in this screen's language and theme
    expect(a.props.target).toBe("_blank");
    expect(a.props.rel.split(" ").sort()).toEqual(["noopener", "noreferrer"]);
  });

  test("the topics people look for, in the order a new user needs them, each a short answer that can be opened", () => {
    const { node } = ui.buildHelpView({ el, t: ko });
    expect(byTag(node, "summary").map((s) => s.textContent)).toEqual([
      "이 목록은 무엇인가",
      "키를 손으로 넣기",
      "프로젝트 연결",
      ".env가 git에 올라가지 않게",
      "승인하고 거절하기",
      "내 앱 실행",
      "값 복사",
      "채팅에 넣은 값",
      "두 컴퓨터가 같은 키를 바꿈",
      "위쪽 표시가 뜻하는 것",
      "파일 백업",
      "잠금과 비밀번호",
      "최초 키 점검",
      "두 번째 프로젝트",
      "keyref를 새 버전으로 올리기",
      "새 컴퓨터",
      "비밀번호를 잊음",
      "키 삭제",
      "주의사항",
    ]);
    for (const d of byTag(node, "details")) {
      const answer = d.textContent.slice(d.querySelector("summary")?.textContent.length ?? 0);
      expect(answer.length).toBeGreaterThan(20);
      expect(answer.length).toBeLessThan(520); // short: the full guide has the rest
    }
    const text = node.textContent;
    expect(text).toContain("keyref run --");
    expect(text).toContain("keyref init");
    expect(text).toContain("채팅"); // the initial key and values never go into a chat
    expect(text).not.toContain("표식");
    // the forgotten password follows the order that was tried for real: the last backup first, quit, rename
    // (never delete), install again, then recover from the backup file, or from GitHub without one
    const forgot = byTag(node, "details").find((d) => d.props.id === "help-forgot")?.textContent ?? "";
    const order = ["마지막 백업", "synced", "종료", "이름만 바꿉니다", "bash install.sh", "백업 파일에서 복구", "내 GitHub의 금고 가져오기", "keyref setup"].map((w) => forgot.indexOf(w));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  // A topic whose steps live in the guide links to that item. The others stay as short answers.
  test.each([["ko", ko], ["en", en]] as const)("%s: topics with steps in the guide link to that item and name no section number", (lang, t) => {
    const { node } = ui.buildHelpView({ el, t, theme: "dark", guide: (place: string) => guideSeeLink(el, t, "dark", place) });
    const linked = [
      ["list", "top", "start-decide"],
      ["add", "keys.add", "use-add"],
      ["connect", "projects", "use-init"],
      ["gitignore", "projects.gitignore", "use-gitignore"],
      ["approve", "approvals", "use-approve"],
      ["run", "help.run", "use-run"],
      ["copy", "help.copy", "use-add"],
      ["exposed", "help.exposed", "use-add"],
      ["conflict", "keys.conflict", "trouble-28"],
      ["sync", "help.sync", "sync-problem"],
      ["backup", "backup", "backup-file"],
      ["lock", "help.lock", "use-lock"],
      ["keycheck", "keycheck", "key-check"],
      ["second", "help.second", "use-init"],
      ["update", "help.update", "install-update"],
      ["forgot", "help.forgot", "r-pw"],
      ["delete", "help.delete", "remove-steps"],
    ] as const;
    for (const [id, place, entry] of linked) {
      const topic = byTag(node, "details").find((d) => d.props.id === `help-${id}`)!;
      const link = byTag(topic, "a");
      expect(link.length).toBe(1);
      expect(link[0]!.props["data-guide"]).toBe(place);
      expect(link[0]!.props.href).toBe(`/guide?lang=${lang}&theme=dark#${entry}${lang === "en" ? "-en" : ""}`);
      // one guide window (S08-2 B): a plain link with an address; the click handler reuses the window "keyref-guide", so no target here (Safari keeps _blank, see guide-window.test.ts)
      expect(link[0]!.props.target).toBeUndefined();
      expect(topic.textContent).not.toMatch(/\d+\s?절|[Ss]ection \d/);
    }
    for (const id of ["new-computer", "caution"]) {
      const topic = byTag(node, "details").find((d) => d.props.id === `help-${id}`)!;
      expect(byTag(topic, "a")).toEqual([]);
    }
    expect(byTag(node, "a").filter((a) => a.props["data-guide"]).length).toBe(linked.length);
  });
  test("a way back is drawn only when there is somewhere to go back to (locked, or before setup)", async () => {
    expect(byTag(ui.buildHelpView({ el, t: ko }).node, "button")).toEqual([]);
    let back = 0;
    const view = ui.buildHelpView({ el, t: ko, onClose: () => void back++ });
    const buttons = byTag(view.node, "button");
    expect(buttons.map((b) => b.textContent)).toEqual(["돌아가기"]);
    await buttons[0]?.fire("click");
    expect(back).toBe(1);
  });
});

describe("C1: getting started above the keys", () => {
  const project = (grants: string[] = []) => ({ id: "p1", name: "app", root: "/w/app", grants });
  const secret = { id: "s1", ref: "keyref://github/ci?mcp=keyref" };

  test("three steps in order, nothing done yet", () => {
    const node = ui.buildGettingStarted({ el, t: ko, secrets: [], projects: [] }) as FakeElement;
    expect(node.querySelector("h2")?.textContent).toBe("시작하기");
    const steps = byTag(node, "li");
    expect(steps.length).toBe(3);
    expect(byTag(node, "ol").length).toBe(1);
    expect(steps.map((s) => s.props.class ?? "")).toEqual(["", "", ""]);
    expect(steps[0]?.querySelector("code")?.textContent).toBe("keyref init");
    expect(steps[1]?.textContent).toContain("키 추가");
    expect(steps[2]?.textContent).toContain("AI");
    expect(node.textContent).not.toContain("끝남");
  });

  test("a done step says so in words, not by colour alone", () => {
    const node = ui.buildGettingStarted({ el, t: ko, secrets: [secret], projects: [project()] }) as FakeElement;
    const steps = byTag(node, "li");
    expect(steps.map((s) => s.props.class ?? "")).toEqual(["done", "done", ""]);
    expect(steps.map((s) => s.textContent.includes("끝남"))).toEqual([true, true, false]);
  });

  test("gone once a project, a key and a key the AI may use are all there", () => {
    expect(ui.buildGettingStarted({ el, t: ko, secrets: [secret], projects: [project([secret.ref])] })).toBeNull();
    expect(ui.buildGettingStarted({ el, t: ko, secrets: [], projects: [project([secret.ref])] })).not.toBeNull();
  });
});

describe("D141 C5: the same help in English", () => {
  test("the same topics in the same order, the guide link in English, and the theme passed on", () => {
    const { node } = ui.buildHelpView({ el, t: en, theme: "dark" });
    expect(node.querySelector("h1")?.textContent).toBe("Help");
    const a = node.all().find((n: FakeElement) => n.tag === "a") as FakeElement;
    expect(a.textContent).toBe("Open the guide");
    expect(a.props.href).toBe("/guide?lang=en&theme=dark");
    const summaries = node.all().filter((n: FakeElement) => n.tag === "summary").map((s: FakeElement) => s.textContent);
    expect(summaries.length).toBe(19);
    expect(summaries[0]).toBe("What this list is");
    expect(summaries[16]).toBe("Forgot password");
    expect(node.textContent).toContain("keyref run --");
  });

  test("open: names the topic that starts open (search jumps there)", () => {
    const { node } = ui.buildHelpView({ el, t: ko, open: "sync" });
    const open = node.all().filter((n: FakeElement) => n.tag === "details" && n.props.open === true).map((d: FakeElement) => d.props.id);
    expect(open).toEqual(["help-sync"]);
  });
});
