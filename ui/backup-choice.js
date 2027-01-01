// keyref: is one of the two backups really working, now (D180, D185)? The one place that decides it. The settings list, the two backup pages,
// the band and the chip all ask here, so no two places can say different things.

// keyref could not ask GitHub: nobody has to do anything, but nothing is known either.
export const PASSING = ["offline", "bad-answer", "git-blocked"];
const UNKNOWN = ["unread", "offline", "old", "unseen", "checking"];
const FRESH_MS = 15 * 60_000; // keyref asks GitHub every minute, or at the latest after some minutes when that failed

function githubState(remote, sync, now) {
  if (!remote) return "unread";
  if (remote.mode === "off") return "off";
  if (remote.mode === "stopped") return PASSING.includes(remote.reason) ? "offline" : "stopped";
  if (!sync) return "unread";
  if (sync.problem) return sync.problem === "offline" ? "offline" : "stopped";
  if (!sync.lastSeenRemote) return "waiting"; // not lastSyncedAt: that one stays when the repository is changed
  return Math.abs(now - Date.parse(sync.lastSyncedAt ?? "")) <= FRESH_MS ? "done" : "old"; // what worked once may have stopped without a word
}

function filesState(backup) {
  if (!backup) return "unread";
  const { folder } = backup;
  if (!folder) return "off";
  const { there, changed } = folder;
  if (there === "no-folder" || (there === "no-file" && folder.lastOkAt)) return there;
  // "folder not found" is about the last try. The disk is away on purpose, or it is back: what counts is whether a key waits.
  const missed = folder.lastError === "folder-missing" && (there === "away" || (there === "file" && !changed));
  if (folder.lastError && !missed) return "failed";
  if (!folder.lastOkAt) return "waiting";
  if (there === "away" && changed) return "away";
  if (there !== "file" && there !== "away") return "unseen";
  if (folder.sameDisk && !folder.cloudPlace) return "same-disk"; // one disk breaks as a whole; a name like a cloud proves nothing
  if (!folder.sameDisk && !folder.cloudPlace && !folder.diskChecked) return folder.diskUncheckable ? "uncheckable" : "checking"; // not asked yet, just after the update
  return folder.late && there === "file" ? "late" : "done";
}

/**
 * github: done, off, waiting (nothing sent yet), stopped, offline, old (nothing heard for a while), unread. files: done, off,
 * waiting, failed, no-folder, no-file, away (unplugged, and a key changed since), late, same-disk,
 * checking (is it another disk than the computer's?), uncheckable (no system can tell, so another disk has to be used), unseen (no answer), unread.
 * state: done (one is enough), needed, or unknown (none is known to work, and one could not be read).
 * @param {{ remote?: any, backup?: any, sync?: any }} model
 * @param {number} now
 */
export function backupChoice({ remote, backup, sync }, now = Date.now()) {
  const github = githubState(remote, sync, now);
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
  if (mark === null) return box(el("p", {}, `${t(`choice.done.${other}`)} ${why}`.trim()));
  if (choice[other] === "done") return box(el("p", {}, t("choice.both")));
  return box(el("p", {}, `${t(`choice.done.${side}`)} ${markOf(choice, other) === "mark.skip" ? t(`choice.skip_short.${other}`) : ""}`.trim()));
}
