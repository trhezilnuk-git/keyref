// D119: a run killed at any step loses no value. The cases are in test/helpers/kill-points.ts; this file runs the run without a kill
// and the cases where a git still runs after its process died, with no action between the runs.
import { registerKillPoints } from "./helpers/kill-points";

registerKillPoints(["orphan"], ["none"]);
