import { openStream, request } from "./command-socket.ts";
import { Plain } from "@yourcanvas/protocol/widget/errors";
import { command, followEvents, spoken } from "./words.ts";

const [flag, home, ...rest] = process.argv.slice(2);
const json = rest[0] === "--json";
const args = json ? rest.slice(1) : rest;
if (flag !== "--home" || !home || args.length === 0) {
  console.error("Use: node src/cli.ts --home <folder> [--json] <command> [words...]");
  process.exit(2);
}

try {
  if (args[0] === "events" && json) {
    if (!(args.length === 1 || (args.length === 3 && args[1] === "after" && /^\d+$/.test(args[2])))) throw new Plain("Use: events [after <ms since 1970>]");
    const out = (value: unknown) => process.stdout.write(`${JSON.stringify(value)}\n`);
    const early: unknown[] = [];
    let answered = false;
    const { answer, ended } = await openStream(home, "events", args.length === 3 ? { after: Number(args[2]) } : {}, (event) => (answered ? out(event) : early.push(event)));
    out(answer);
    answered = true;
    early.forEach(out);
    if (answer.ok) await ended;
    process.exitCode = answer.ok ? 0 : 1;
  } else if (args[0] === "events") {
    const said = await followEvents(home, args.slice(1), (line) => process.stdout.write(`${line}\n`));
    (said.ok ? process.stdout : process.stderr).write(`${said.output}\n`);
    process.exitCode = said.ok ? 0 : 1;
  } else if (json) {
    const asked = spoken(args, process.cwd());
    const answer = await request(home, asked.command, asked.input);
    process.stdout.write(`${JSON.stringify(answer, null, 2)}\n`);
    process.exitCode = answer.ok ? 0 : 1;
  } else {
    const said = await command(home, args);
    (said.ok ? process.stdout : process.stderr).write(`${said.output}\n`);
    process.exitCode = said.ok ? 0 : 1;
  }
} catch (error) {
  console.error(error instanceof Plain ? error.message : error);
  process.exitCode = 1;
}
