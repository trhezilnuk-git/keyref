// keyref: the recovery card (D147). With the initial key on it, it is printed from a card in the page or drawn on a canvas and
// saved as a PNG. It is made in this page only: nothing here talks to the server, keeps the key in storage, the clipboard, the
// address bar or a log, and no other file or library is loaded. The card in the page, the canvas and the blob address are
// taken away as soon as they are used. The blank card (no key) is the one the key check and help screens print.
export const KEY_GROUPS = 11;
export const GROUP_SIZE = 5;
const BLOB_REVOKE_MS = 1000; // the browser needs a moment to start the download before the address is given back
const CARD_WIDTH = 1000;
const MONO = 'ui-monospace, "SF Mono", Menlo, Consolas, "Courier New", monospace';
const SANS = 'system-ui, -apple-system, "Segoe UI", "Apple SD Gothic Neo", "Malgun Gothic", sans-serif';
const GROUPS_PER_ROW = 4;

/** The key as groups of 5, in capitals, whatever dashes or blanks it was shown with. */
export function keyGroups(initialKey) {
  const plain = String(initialKey).replace(/[^A-Za-z0-9]/g, "").toUpperCase();
  const groups = [];
  for (let at = 0; at < plain.length; at += GROUP_SIZE) groups.push(plain.slice(at, at + GROUP_SIZE));
  return groups;
}
/** What the card says, in the screen's language. date: the day as YYYY-MM-DD (it is also in the file name). places: the kinds chosen so far (0, 1 or 2 names). */
export function keyCardModel({ t, initialKey, repo, date, places }) {
  const chosen = [0, 1].map((i) => places?.[i] ?? "");
  return {
    blank: false,
    title: t("card.title"),
    keyLabel: t("card.key_label"),
    groups: keyGroups(initialKey),
    details: [[t("card.repo"), repo ?? ""], [t("card.created"), date], [t("card.place", { n: 1 }), chosen[0]], [t("card.place", { n: 2 }), chosen[1]]],
    note: t("card.lost"),
  };
}
/** The card with empty boxes to write the key in by hand: no key in it, so it is safe for any printer. */
export function blankCardModel({ t }) {
  return { blank: true, title: t("card.blank_title"), keyLabel: t("card.key"), groups: null, details: [[t("card.date"), ""]], note: t("card.warn") };
}
/** keyref-recovery-card-<day>.png: no key, no account, no repository in the name. */
export const cardFileName = (isoDay) => `keyref-recovery-card-${isoDay}.png`;

/** The card as page elements, for the printer. el(tag, props, ...kids) is the screen's own. */
export function cardNode(el, model) {
  const boxes = Array.from({ length: KEY_GROUPS }, (_, i) => el("span", { class: model.groups ? "card-box filled" : "card-box" }, model.groups?.[i] ?? ""));
  return el("div", { class: "print-card" },
    el("h2", {}, model.title),
    el("p", {}, model.keyLabel),
    el("div", { class: "card-boxes" }, boxes),
    ...model.details.map(([label, value]) => el("p", { class: "card-line" }, value === "" ? `${label} ` : `${label} ${value}`)),
    el("p", { class: "card-note" }, model.note));
}
// The card in the page now, if any. A card with a key in it must not outlive its print: afterprint does not always come, so a
// change of address, leaving the page, another press and every change of screen (clearPrintCard) take it out as well.
let live = null;
/** Takes the printed card out of the page now. Harmless when there is none. */
export function clearPrintCard() {
  live?.();
}
/** Prints the card. It is in the page only while the printer is asked; a printer call that fails takes it out too. */
export function printCard({ el, document, window, model }) {
  clearPrintCard();
  const node = cardNode(el, model);
  const ends = ["afterprint", "pagehide", "hashchange"];
  const done = () => {
    node.remove();
    document.body.classList.remove("printing-card");
    for (const name of ends) window.removeEventListener(name, done);
    if (live === done) live = null;
  };
  live = done;
  document.body.append(node);
  document.body.classList.add("printing-card");
  for (const name of ends) window.addEventListener(name, done);
  try {
    window.print();
  } catch (err) {
    done();
    throw err;
  }
}

// ---- the image ----
const lineBreaks = (ctx, text, width) => {
  const lines = [];
  let line = "";
  for (const word of String(text).split(/(\s+)/)) {
    if (line !== "" && ctx.measureText(line + word).width > width) {
      lines.push(line.trimEnd());
      line = word.trimStart();
    } else line += word;
  }
  return line === "" ? lines : [...lines, line.trimEnd()];
};
/** Draws the card (the one with a key) on a canvas context and returns the height it needs. */
export function paintCard(ctx, model, height) {
  const margin = 56;
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, CARD_WIDTH, height);
  ctx.fillStyle = "#000000";
  ctx.strokeStyle = "#000000";
  ctx.textBaseline = "top";
  ctx.textAlign = "left";
  let y = margin;
  ctx.font = `bold 40px ${SANS}`;
  ctx.fillText(model.title, margin, y);
  y += 72;
  ctx.font = `24px ${SANS}`;
  ctx.fillText(model.keyLabel, margin, y);
  y += 44;
  const boxWidth = (CARD_WIDTH - margin * 2 - (GROUPS_PER_ROW - 1) * 20) / GROUPS_PER_ROW;
  ctx.lineWidth = 2;
  model.groups.forEach((group, i) => {
    const x = margin + (i % GROUPS_PER_ROW) * (boxWidth + 20);
    const top = y + Math.floor(i / GROUPS_PER_ROW) * 104;
    ctx.strokeRect(x, top, boxWidth, 84);
    ctx.font = `bold 40px ${MONO}`;
    ctx.fillText(group, x + 24, top + 20);
    ctx.font = `16px ${SANS}`;
    ctx.fillText(String(i + 1), x + 6, top + 4);
  });
  y += Math.ceil(model.groups.length / GROUPS_PER_ROW) * 104 + 16;
  ctx.font = `26px ${SANS}`;
  for (const [label, value] of model.details) {
    ctx.fillText(`${label} ${value}`.trimEnd(), margin, y);
    y += 44;
  }
  y += 16;
  ctx.font = `bold 26px ${SANS}`;
  for (const line of lineBreaks(ctx, model.note, CARD_WIDTH - margin * 2)) {
    ctx.fillText(line, margin, y);
    y += 38;
  }
  return y + margin;
}
const heightFor = (model) => 56 + 72 + 44 + Math.ceil(model.groups.length / GROUPS_PER_ROW) * 104 + 16 + model.details.length * 44 + 16 + 4 * 38 + 56;
/**
 * Draws the card on a canvas, hands the PNG to the browser as a download, and takes everything away: the link, the canvas
 * contents and (a moment later, when the download has started) the blob address. Returns the file name.
 */
export async function saveCardImage({ document, URL, setTimeout, model }) {
  if (model.groups === null) throw new Error("the blank card is printed, not saved as an image");
  const canvas = document.createElement("canvas");
  const height = heightFor(model);
  canvas.width = CARD_WIDTH;
  canvas.height = height;
  try {
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("this browser cannot draw the card");
    paintCard(ctx, model, height);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
    if (!blob) throw new Error("this browser could not make the image");
    const name = cardFileName(model.details[1][1]);
    const address = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = address;
    link.download = name;
    link.style.display = "none";
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(address), BLOB_REVOKE_MS);
    return name;
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}
