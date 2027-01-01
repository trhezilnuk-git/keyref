// keyref: is one of the two backups really working (D180)? The one place that decides it. The settings list, the two backup pages,
// the band and the chip all ask here, so no two places can say different things.

// keyref could not ask GitHub: nobody has to do anything, but nothing is known either.
export const PASSING = ["offline", "bad-answer", "git-blocked"];
const UNKNOWN = ["unread", "offline"];

function githubState(remote, sync) {
  if (!remote) return "unread";
  if (remote.mode === "off") return "off";
  if (remote.mode === "stopped") return PASSING.includes(remote.reason) ? "offline" : "stopped";
  if (!sync) return "unread";
  if (sync.problem) return sync.problem === "offline" ? "offline" : "stopped";
  return sync.lastSeenRemote ? "done" : "waiting"; // not lastSyncedAt: that one stays when the repository is changed
}

function filesState(backup) {
  if (!backup) return "unread";
  const { folder } = backup;
  if (!folder) return "off";
  if (folder.lastError) return "failed";
  if (!folder.lastOkAt) return "waiting";
  return folder.sameDisk && !folder.cloud ? "same-disk" : "done"; // one disk breaks as a whole
}

/**
 * github: done, off, waiting (nothing sent yet), stopped, offline, unread. files: done, off, waiting, failed, same-disk, unread.
 * state: done (one is enough), needed, or unknown (none is known to work, and one could not be read).
 * @param {{ remote?: any, backup?: any, sync?: any }} model
 */
export function backupChoice({ remote, backup, sync }) {
  const github = githubState(remote, sync);
  const files = filesState(backup);
  const all = [github, files];
  return { github, files, state: all.includes("done") ? "done" : all.some((s) => UNKNOWN.includes(s)) ? "unknown" : "needed" };
}

const otherOf = (side) => (side === "github" ? "files" : "github");

/** The mark of a row: a text key, or null where the other backup works and this one could not be read. */
export function markOf(choice, side) {
  if (choice[side] === "done") return "mark.done";
  if (choice.state !== "done") return "mark.one";
  return UNKNOWN.includes(choice[side]) ? null : "mark.skip";
}

/** The line under the name of the backup group. */
export function groupLine(t, choice) {
  if (choice.state !== "done") return t(`settings.backup_${choice.state}`);
  if (choice.github === choice.files) return t("settings.backup_both");
  return t(UNKNOWN.includes(choice.github) || UNKNOWN.includes(choice.files) ? "settings.backup_some" : "settings.backup_done");
}

/** What a backup page says first. side: "github" or "files", the page it stands on. */
export function choiceNote({ el, t, choice, side }) {
  const other = otherOf(side);
  const why = t.has(`choice.why.${side}.${choice[side]}`) ? t(`choice.why.${side}.${choice[side]}`) : "";
  const box = (...kids) => el("div", { class: "notice backup-choice" }, ...kids);
  if (choice.state !== "done") {
    return box(el("strong", {}, t(`choice.${choice.state}`)), why ? el("p", {}, why) : null, el("ul", {}, el("li", {}, t("choice.github")), el("li", {}, t("choice.files"))));
  }
  const mark = markOf(choice, side);
  if (mark === "mark.skip") return box(el("p", {}, `${t(`choice.skip.${side}`)} ${choice[side] === "off" ? t("choice.turn_on") : why}`.trim()));
  if (mark === null) return box(el("p", {}, t(`choice.done.${other}`)));
  if (choice[other] === "done") return box(el("p", {}, t("choice.both")));
  return box(el("p", {}, `${t(`choice.done.${side}`)} ${markOf(choice, other) === "mark.skip" ? t(`choice.skip_short.${other}`) : ""}`.trim()));
}
