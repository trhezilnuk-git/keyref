// t() for the screen tests: the same makeText() and language files the page uses. A query keeps these imports apart
// from web.ts, which loads the same files as text.
const i18n = (await import(`../../ui/i18n.js?as-module`.toString())) as typeof import("../../ui/i18n.js");
const { TEXT: KO } = (await import(`../../ui/text-ko.js?as-module`.toString())) as typeof import("../../ui/text-ko.js");
const { TEXT: EN } = (await import(`../../ui/text-en.js?as-module`.toString())) as typeof import("../../ui/text-en.js");

export const ko = i18n.makeText(KO, "ko");
export const en = i18n.makeText(EN, "en");
