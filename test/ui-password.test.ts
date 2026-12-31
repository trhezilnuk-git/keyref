// The password change form of the screen (D74), driven with a tiny fake of the DOM helpers app.js hands to it.
// The route behind it: test/web-password.test.ts.
import { beforeEach, expect, test } from "bun:test";
import { ko } from "./helpers/ui-text";
// A query keeps this import apart from web.ts, which loads the same file as text.
const { buildPasswordForm, MIN_PASSWORD_LENGTH } = (await import(`../ui/password.js?as-module`.toString())) as typeof import("../ui/password.js");

type Node = { tag: string; props: Record<string, any>; kids: any[]; value: string; hidden: boolean; disabled: boolean; textContent: string };
let focused: Node | null;
let fields: { label: string; input: Node; hint?: string }[];
let calls: { method: string; path: string; body: unknown }[];
let notices: string[];
let dropped: unknown[];
let reply: () => Promise<unknown>;

const fakeEl = (tag: string, props: Record<string, any> = {}, ...kids: any[]): Node => {
  const node: Node & { focus(): void } = {
    tag, props, kids: kids.flat().filter((k) => k !== null && k !== undefined && k !== false),
    value: "", hidden: props.hidden === true, disabled: false, textContent: "",
    focus() { focused = node; },
  };
  return node;
};
const fakeField = (label: string, input: Node, hint?: string) => {
  fields.push({ label, input, ...(hint ? { hint } : {}) });
  return fakeEl("div", { class: "field" }, input);
};

function build() {
  return buildPasswordForm({
    el: fakeEl,
    t: ko,
    field: fakeField,
    api: async (method: string, path: string, body: unknown) => {
      calls.push({ method, path, body });
      return reply();
    },
    messageOf: (err: { code?: string }) => `msg:${err.code}`,
    dropSessionOn: (err: unknown) => {
      dropped.push(err);
      return (err as { code?: string }).code === "unauthorized";
    },
    notify: (text: string) => void notices.push(text),
    webdriverNotice: () => [fakeEl("div", { class: "notice warn" })],
  });
}

const find = (root: any, tag: string): Node[] => [root, ...(root.kids ?? []).flatMap((k: any) => (typeof k === "object" ? find(k, tag) : []))].filter((n) => n.tag === tag);
const texts = (root: any): string => [root.textContent, ...(root.kids ?? []).map((k: any) => (typeof k === "string" ? k : texts(k)))].join(" ");

function open() {
  const view = build();
  const [current, first, second] = fields.map((f) => f.input);
  const form = find(view.node, "form")[0] as Node;
  const error = find(form, "p").find((p) => p.props.role === "alert") as Node;
  const submit = find(form, "button")[0] as Node;
  const send = async (): Promise<void> => {
    let prevented = false;
    await form.props.on.submit({ preventDefault: () => void (prevented = true) });
    expect(prevented).toBe(true);
  };
  return { view, current: current as Node, first: first as Node, second: second as Node, error, submit, send };
}

beforeEach(() => {
  focused = null;
  fields = [];
  calls = [];
  notices = [];
  dropped = [];
  reply = async () => ({});
});

test("asks for the current password, the new one and the new one again, with the rule and the scope written down", () => {
  const { view, current, first, second } = open();
  expect(fields.map((f) => f.label)).toEqual(["현재 비밀번호", "새 비밀번호", "새 비밀번호 확인"]);
  expect([current.props.type, first.props.type, second.props.type]).toEqual(["password", "password", "password"]);
  expect(current.props.autocomplete).toBe("current-password");
  expect([first.props.autocomplete, second.props.autocomplete]).toEqual(["new-password", "new-password"]);
  expect([current.props.required, first.props.required, second.props.required]).toEqual([true, true, true]);
  const text = texts(view.node) + fields.map((f) => f.hint ?? "").join(" ");
  expect(text).toContain("이 컴퓨터에만");
  expect(text).toContain("다른 브라우저에서 열린 화면은 다시 로그인해야 합니다");
  expect(text).toContain(`${MIN_PASSWORD_LENGTH}자 이상`);
  expect(text).toContain("현재 비밀번호를 잊었다면 여기서는 바꿀 수 없습니다"); // C2 (D135): the one case this form cannot serve, and where to look
  expect(view.node.kids.some((k: Node) => k.props?.class === "notice warn")).toBe(true); // the AI-browser warning, as on every password form
});

test("sends both passwords to POST /web/password, then empties every box, says so and returns focus to the first one", async () => {
  const { current, first, second, error, send, submit } = open();
  current.value = "current password!";
  first.value = "a brand new password";
  second.value = "a brand new password";
  await send();
  expect(calls).toEqual([{ method: "POST", path: "/web/password", body: { password: "current password!", newPassword: "a brand new password" } }]);
  expect([current.value, first.value, second.value]).toEqual(["", "", ""]);
  expect(notices).toEqual(["비밀번호를 바꿨습니다. 이 컴퓨터에만 적용됩니다."]);
  expect(focused).toBe(current);
  expect(error.hidden).toBe(true);
  expect(submit.disabled).toBe(false);
});

test("a new password under 12 characters is refused before anything is sent, with the focus on that box", async () => {
  const { current, first, second, error, send } = open();
  current.value = "current password!";
  first.value = "short";
  second.value = "short";
  await send();
  expect(calls).toEqual([]);
  expect(error.hidden).toBe(false);
  expect(error.textContent).toContain(`${MIN_PASSWORD_LENGTH}자`);
  expect(focused).toBe(first);
  expect(first.value).toBe("short"); // what was typed stays so it can be fixed
});

// D116: the page draws the line where the server does (12), not only somewhere below it.
test("11 characters are refused on the page and 12 are sent", async () => {
  const { current, first, second, send } = open();
  current.value = "current password!";
  first.value = second.value = "x".repeat(11);
  await send();
  expect(calls).toEqual([]);
  first.value = second.value = "x".repeat(12);
  await send();
  expect(calls).toEqual([{ method: "POST", path: "/web/password", body: { password: "current password!", newPassword: "x".repeat(12) } }]);
});

test("two different new passwords are refused before anything is sent, with the focus on the second", async () => {
  const { current, first, second, error, send } = open();
  current.value = "current password!";
  first.value = "a brand new password";
  second.value = "a brand new passwore";
  await send();
  expect(calls).toEqual([]);
  expect(error.textContent).toContain("같지 않습니다");
  expect(focused).toBe(second);
});

test("an empty current password is refused before anything is sent", async () => {
  const { first, second, error, send, current } = open();
  first.value = "a brand new password";
  second.value = "a brand new password";
  await send();
  expect(calls).toEqual([]);
  expect(error.hidden).toBe(false);
  expect(focused).toBe(current);
});

test("a wrong current password shows the server's words, empties only that box and keeps the rest", async () => {
  reply = () => Promise.reject({ code: "wrong_password" });
  const { current, first, second, error, send, submit } = open();
  current.value = "nope nope nope";
  first.value = "a brand new password";
  second.value = "a brand new password";
  await send();
  expect(error.hidden).toBe(false);
  expect(error.textContent).toBe("msg:wrong_password");
  expect([current.value, first.value, second.value]).toEqual(["", "a brand new password", "a brand new password"]);
  expect(focused).toBe(current);
  expect(notices).toEqual([]);
  expect(submit.disabled).toBe(false);
});

test("the server's bad_request is shown as the length rule", async () => {
  reply = () => Promise.reject({ code: "bad_request" });
  const { current, first, second, error, send } = open();
  current.value = "current password!";
  first.value = "a brand new password";
  second.value = "a brand new password";
  await send();
  expect(error.textContent).toContain(`${MIN_PASSWORD_LENGTH}자`);
});

test("an ended session is handed to the page and no error text is drawn", async () => {
  reply = () => Promise.reject({ code: "unauthorized" });
  const { current, first, second, error, send } = open();
  current.value = "current password!";
  first.value = "a brand new password";
  second.value = "a brand new password";
  await send();
  expect(dropped).toHaveLength(1);
  expect(error.hidden).toBe(true);
});

test("the button waits while the request runs and a second submit is ignored", async () => {
  let release: () => void = () => {};
  reply = () => new Promise((resolve) => (release = () => resolve({})));
  const { current, first, second, send, submit } = open();
  current.value = "current password!";
  first.value = "a brand new password";
  second.value = "a brand new password";
  const running = send();
  expect(submit.disabled).toBe(true);
  await send();
  expect(calls).toHaveLength(1);
  release();
  await running;
  expect(submit.disabled).toBe(false);
});
test("D150: the form carries a link to its guide place when the helper is given, and none when it is not", () => {
  const { view } = open();
  expect(find(view.node, "a")).toEqual([]);
  const withGuide = buildPasswordForm({
    el: fakeEl, t: ko, field: fakeField, api: async () => ({}), messageOf: () => "", dropSessionOn: () => false, notify: () => {}, webdriverNotice: () => [],
    guide: (place: string) => fakeEl("a", { href: `guide:${place}` }, "가이드에서 보기"),
  });
  expect(find(withGuide.node, "a").map((a) => a.props.href)).toEqual(["guide:password"]);
});
