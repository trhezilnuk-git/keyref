// The line that names the computer which wrote a record or one side of a conflict (ui/device-label.js, S08-2 A).
// N1: "this computer" is a badge, an element apart from the name, so a name that says "(this computer)" cannot pass for it.
import { describe, expect, test } from "bun:test";
import { el, type FakeElement } from "./helpers/fake-dom";
import { en, ko } from "./helpers/ui-text";
const { deviceLine } = (await import("../ui/device-label.js?as-module".toString())) as typeof import("../ui/device-label.js");
const ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const item = (over: Partial<Parameters<typeof deviceLine>[2]> = {}) => ({ deviceId: ID, deviceName: "Office", thisDevice: false, deviceMark: null, ...over });
const line = (t: typeof en, over: Partial<Parameters<typeof deviceLine>[2]> = {}) => deviceLine(el, t, item(over)) as unknown as FakeElement;
const badges = (node: FakeElement) => node.all().filter((n) => n.props.class === "badge").map((n) => n.textContent);
const name = (node: FakeElement) => node.children.filter((c) => "text" in c).map((c) => ("text" in c ? c.text : "")).join("");
describe("deviceLine", () => {
  test("the name alone, or with the first 8 of the id when another computer reads the same", () => {
    expect(name(line(en))).toBe("Office");
    expect(badges(line(en))).toEqual([]);
    expect(name(line(en, { deviceMark: "aaaaaaaa" }))).toBe("Office · aaaaaaaa");
  });
  test("this computer is a badge apart from the name, in both languages", () => {
    const mine = line(en, { thisDevice: true });
    expect(name(mine)).toBe("Office");
    expect(badges(mine)).toEqual(["this computer"]);
    expect(badges(line(ko, { thisDevice: true }))).toEqual(["이 컴퓨터"]);
    expect(name(line(en, { deviceMark: "aaaaaaaa", thisDevice: true }))).toBe("Office · aaaaaaaa");
  });
  test("a name that says (this computer) stays text and gets no badge", () => {
    const fake = line(ko, { deviceName: "Office (이 컴퓨터)", deviceMark: "aaaaaaaa" });
    expect(badges(fake)).toEqual([]);
    expect(name(fake)).toBe("Office (이 컴퓨터) · aaaaaaaa");
  });
  test("an id with no name is an unknown computer with the first 8 characters of its id", () => {
    expect(name(line(en, { deviceName: null }))).toBe("Unknown computer · aaaaaaaa");
    expect(name(line(ko, { deviceName: null }))).toBe("알 수 없는 컴퓨터 · aaaaaaaa");
    const mine = line(en, { deviceName: null, thisDevice: true });
    expect(name(mine)).toBe("Unknown computer · aaaaaaaa");
    expect(badges(mine)).toEqual(["this computer"]);
  });
  test("a name that looks like markup stays text: nothing is added or removed around it", () => {
    expect(name(line(en, { deviceName: "<b>x</b>" }))).toBe("<b>x</b>");
  });
});
