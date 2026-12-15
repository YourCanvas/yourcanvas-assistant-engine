// A stand-in for agentvm/starter.c that keeps its contract without a VM: the options it is given, the run's
// command and environment read from <run>/argv and <run>/env (NUL-separated) and its stdin from <run>/stdin if any,
// the harness's stdout on fd 1 and stderr on fd 3, its own messages on fd 2, and a closed stdin ends it with 143.
// With --input the guest's input is fd 4; without it there is none.
// The command is a small script for the test: `lines <out>... -- <err>...`, `own <message>...`, `hang`, `fail` or
// `report`; with --input any other command talks over the guest's input (below).
import { closeSync, existsSync, readFileSync, writeSync } from "node:fs";
import { connect, Socket } from "node:net";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    disk: { type: "string" }, project: { type: "string" }, scratch: { type: "string" }, run: { type: "string" },
    filter: { type: "string" }, forwarder: { type: "string" }, cpus: { type: "string" }, memory: { type: "string" },
    input: { type: "boolean" }, harness: { type: "string" },
  },
});

const list = (file: string) => readFileSync(file, "utf8").split("\0").slice(0, -1);
const argv = list(`${values.run}/argv`);
const env = Object.fromEntries(list(`${values.run}/env`).map((kv) => [kv.slice(0, kv.indexOf("=")), kv.slice(kv.indexOf("=") + 1)]));
process.stdin.on("end", () => process.exit(143)).resume();

const [cmd, ...rest] = argv;
if (cmd === "fail") {
  writeSync(2, "yce-starter: add_disk failed: -2 (No such file or directory)\n");
  process.exit(1);
}
if (cmd === "own") {
  writeSync(2, rest.map((line) => `${line}\r\n`).join(""));
  process.exit(Number(env.EXIT_CODE ?? 0));
}
if (cmd === "report") {
  const disk = values.disk ?? "";
  writeSync(1, JSON.stringify({ options: values, argv, env, disk: existsSync(disk) ? readFileSync(disk, "utf8") : null, stdin: existsSync(`${values.run}/stdin`) ? readFileSync(`${values.run}/stdin`, "utf8") : null, inputMarker: existsSync(`${values.run}/input`), harnessMarker: existsSync(`${values.run}/harness`), dyld: Object.keys(process.env).filter((k) => k.startsWith("DYLD_")) }) + "\n");
  process.exit(0);
}
if (cmd === "lines") {
  const cut = rest.indexOf("--");
  const out = cut < 0 ? rest : rest.slice(0, cut);
  const err = cut < 0 ? [] : rest.slice(cut + 1);
  writeSync(1, out.join("\n"));
  writeSync(3, err.join("\n"));
  closeSync(1);
  closeSync(3);
  process.exit(Number(env.EXIT_CODE ?? 0));
}
if (values.input) {
  // Any other command with --input: its command line, then each line of the guest's input back, until it ends; the
  // line `exit <n>` ends it with n, `ask <host>:<port>` asks the run's filter for that address and says its answer.
  writeSync(1, `argv: ${JSON.stringify(argv)}\n`);
  const lines = createInterface({ input: new Socket({ fd: 4, readable: true }) });
  lines.on("line", (line) => {
    if (line.startsWith("exit ")) process.exit(Number(line.slice(5)));
    if (!line.startsWith("ask ")) return void writeSync(1, `got: ${line}\n`);
    const socket = connect(values.filter!, () => socket.write(`CONNECT ${line.slice(4)} HTTP/1.1\r\nhost: ${line.slice(4)}\r\n\r\n`));
    socket.once("data", (d) => (writeSync(1, `${line}: ${d.toString().split("\r\n")[0]}\n`), socket.destroy()));
    socket.on("error", (e) => writeSync(1, `${line}: ${e.message}\n`));
  });
  lines.on("close", () => process.exit(0));
}
// hang: until stdin closes
