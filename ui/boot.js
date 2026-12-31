// keyref: runs before the first paint (a plain script in <head>, not a module, so it is not deferred). It sets the theme and
// language this browser chose, so the page never flashes in the wrong colours (D141 C4). Fixed words only: anything else
// kept under these names is ignored. app.js reads the same two names and draws the rest.
(function () {
  var root = document.documentElement;
  var saved = function (name) {
    try {
      return localStorage.getItem(name);
    } catch (e) {
      return null; // storage switched off: the device setting and the browser language
    }
  };
  var theme = saved("keyref.theme");
  if (theme === "light" || theme === "dark") root.setAttribute("data-theme", theme);
  var lang = saved("keyref.lang");
  if (lang !== "ko" && lang !== "en") {
    var first = (navigator.languages || [navigator.language || ""]).map(function (tag) { return String(tag).toLowerCase().split("-")[0]; })
      .filter(function (base) { return base === "ko" || base === "en"; })[0];
    lang = first || "en";
  }
  root.setAttribute("lang", lang);
})();
