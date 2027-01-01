// keyref: [Mac] [Windows] beside an explanation whose words depend on the computer's system (D181). One pick changes every such
// place at once and app.js keeps it in this browser. Only explanations follow the pick: the disks, the checks and the messages
// about this computer stay those of this computer, so they use the page's own t().
export const OSES = ["mac", "windows"];
const NAMES = { mac: "Mac", windows: "Windows" }; // product names: the same in every language

/** saved: what this browser kept, if anything; own: the system of this computer. */
export const pickOs = (saved, own) => (OSES.includes(saved) ? saved : own);

/**
 * textOf(os): t() with the words of that system, in the language of now. onPick(os): keeps it.
 * Gives osGuide(render): a node with what render(t) makes. The buttons are there only when the two systems read differently.
 * @param {{ el: Function, own: string, saved: string | null, textOf: (os: string) => any, onPick?: (os: string) => void }} deps
 */
export function makeOsGuide({ el, own, saved, textOf, onPick = () => {} }) {
  let os = pickOs(saved, own);
  let places = [];

  function pick(next) {
    os = next;
    onPick(os);
    places = places.filter(({ node }) => node.isConnected !== false); // a screen that is gone
    for (const { draw } of places) draw();
  }

  const osGuide = (render) => {
    const nodesOf = (name) => [render(textOf(name))].flat().filter(Boolean);
    const [mac, windows] = OSES.map((name) => el("div", {}, nodesOf(name)));
    if (mac.textContent === windows.textContent) return mac;
    const t = textOf(own);
    const buttons = OSES.map((name) => el("button", { type: "button", "data-os": name, on: { click: () => pick(name) } }, name === own ? t("os.own", { os: NAMES[name] }) : NAMES[name]));
    const other = el("p", { class: "hint", role: "status" });
    const body = el("div", { class: "os-text" });
    const node = el("div", { class: "os-guide" }, el("div", { class: "kr-seg", role: "group", "aria-label": t("os.label") }, buttons), other, body);
    const draw = () => {
      for (const [i, name] of OSES.entries()) buttons[i].setAttribute("aria-pressed", String(name === os));
      other.hidden = os === own;
      other.textContent = os === own ? "" : t("os.other", { own: NAMES[own], shown: NAMES[os] });
      body.replaceChildren(...nodesOf(os));
    };
    draw();
    places = [...places, { node, draw }];
    return node;
  };
  osGuide.os = () => os;
  return osGuide;
}
