// Where the screen tests look for Chrome: never skipped, so a place that is missing here would fail every one of them.
import { describe, expect, test } from "bun:test";
import { chromePlaces, findChrome } from "./helpers/chrome";

const WINDOWS = { ProgramFiles: "C:\\Program Files", "ProgramFiles(x86)": "C:\\Program Files (x86)", LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" };

describe("the Chrome of the screen tests", () => {
  test("on Windows it is looked for in the three folders its installer uses", () => {
    expect(chromePlaces("win32", WINDOWS)).toEqual([
      "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Users\\u\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe",
    ]);
    expect(chromePlaces("win32", { LOCALAPPDATA: "D:\\L" })).toEqual(["D:\\L\\Google\\Chrome\\Application\\chrome.exe"]);
  });

  test("the first one that is there is used, and CHROME goes before all of them", () => {
    const places = chromePlaces("win32", WINDOWS);
    expect(findChrome(places, (path) => path.includes("(x86)") || path.includes("AppData"))).toBe(places[1]!);
    expect(chromePlaces("win32", { ...WINDOWS, CHROME: "E:\\chrome.exe" })).toEqual(["E:\\chrome.exe"]);
    expect(chromePlaces("darwin", {})).toEqual(["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"]);
  });

  test("with none the test fails and says every place it looked at", () => {
    const places = chromePlaces("win32", WINDOWS);
    expect(() => findChrome(places, () => false)).toThrow(places.join(", "));
    expect(() => findChrome(chromePlaces("win32", {}), () => false)).toThrow("LOCALAPPDATA");
  });
});
