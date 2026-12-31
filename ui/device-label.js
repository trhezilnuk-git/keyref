// keyref: the words that name the computer which wrote a record or one side of a conflict (S08-2 A). The data comes with the
// record: deviceName (null when no name is stored for the id), thisDevice (a flag, never part of the name), deviceMark (the
// first 8 characters of the id, set when another computer has a name that reads the same or says "this computer") and deviceId.
// The name goes to the screen through el() as text, never as markup. No imports: the views hand over el() and t().
/**
 * A span: "Office", "Office · a1b2c3d4", "Unknown computer · a1b2c3d4", then the "this computer" badge as its own element
 * (N1: a name that says "(this computer)" stays plain text beside no badge). An id with no name shows its first 8 characters,
 * so two unknown computers still differ.
 * @param {(tag: string, props?: Record<string, any>, ...kids: any[]) => any} el
 * @param {(key: string) => string} t
 * @param {{ deviceId: string, deviceName: string | null, thisDevice: boolean, deviceMark: string | null }} item
 */
export function deviceLine(el, t, item) {
  const named = typeof item.deviceName === "string"; // null: no name is stored for this id
  const mark = named ? item.deviceMark : item.deviceId.slice(0, 8);
  const name = (named ? item.deviceName : t("device.unknown")) + (mark ? ` · ${mark}` : "");
  return el("span", { class: "device" }, name, item.thisDevice ? el("span", { class: "badge" }, t("device.this")) : null);
}
