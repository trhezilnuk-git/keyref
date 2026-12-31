// D119: a run killed at any step loses no value. The cases are in test/helpers/kill-points.ts; this file runs the run without a kill
// and the cases killed before each writing step.
import { registerKillPoints } from "./helpers/kill-points";

registerKillPoints(["before"]);
