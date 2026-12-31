import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { parseLiveSelection } from "../test/live/acceptance.ts";
import { runLiveAcceptance } from "../test/live/harnesses.live.ts";

const selection = parseLiveSelection(process.argv.slice(2));
const { status, serializedReport } = await runLiveAcceptance(selection);
const reportDir = path.resolve("test-results");
await mkdir(reportDir, { recursive: true });
await writeFile(path.join(reportDir, "live-report.json"), serializedReport, {
  mode: 0o600,
});
process.stdout.write(
  `=== LIVE HARNESS ACCEPTANCE REPORT ===\n${serializedReport}=== END LIVE REPORT ===\n`,
);
if (status !== "PASS") {
  process.exitCode = 1;
}
