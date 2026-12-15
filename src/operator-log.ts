import { appendFileSync, renameSync, statSync } from "node:fs";
import { homePaths } from "./home.ts";

const LOG_FILE_BYTES = 1 << 20;

export function operatorLog(home: string, now: () => number, also: (line: string) => void, maxBytes = LOG_FILE_BYTES): (line: string) => void {
  const file = homePaths(home).logFile;
  return (line) => {
    try {
      const text = `${new Date(now()).toISOString()} ${line.replace(/\n/g, "\n  ")}\n`;
      let size = 0;
      try {
        size = statSync(file).size;
      } catch {
      }
      if (size > 0 && size + Buffer.byteLength(text) > maxBytes) renameSync(file, `${file}.1`);
      appendFileSync(file, text, { mode: 0o600 });
    } catch {
    }
    also(line);
  };
}
