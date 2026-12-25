import { Ajv, type ValidateFunction } from "ajv";
import { CODES_SCHEMA, INTERFACE } from "../../src/command-socket.ts";
import { TASK_SCHEMA } from "@yourcanvas/protocol/widget/tasks";
import { WIDGET_SCHEMA } from "@yourcanvas/protocol/widget";
import { noVendorSecret } from "../stand-ins/vendor.ts";

const ajv = new Ajv({ strict: false, allErrors: true, code: { optimize: false } });
ajv.addSchema(TASK_SCHEMA);
ajv.addSchema(WIDGET_SCHEMA);
ajv.addSchema({ ...CODES_SCHEMA, $id: new URL("codes.json", INTERFACE.$id).href });
ajv.addSchema(INTERFACE);
const compiled = new Map<string, ValidateFunction>();
function at(pointer: string): ValidateFunction {
  let validate = compiled.get(pointer);
  if (!validate) compiled.set(pointer, (validate = ajv.compile({ $ref: `${INTERFACE.$id}#${pointer}` })));
  return validate;
}
const output = (name: string) => at(`/commands/${name}/output`);
const error = () => at("/$defs/error");
const event = () => at("/event");
const eventData = (type: string) => at(`/events/${type}/data`);

export function compileInterface(): void {
  error();
  event();
  Object.keys(INTERFACE.commands).forEach(output);
  Object.keys(INTERFACE.events).forEach(eventData);
}

function check(validate: ValidateFunction, value: unknown, what: string): void {
  if (!validate(value)) throw new Error(`${what} does not match the interface: ${ajv.errorsText(validate.errors)}\n${JSON.stringify(value, null, 2)}`);
}

export function checkAnswer<T>(name: string, answer: T): T {
  noVendorSecret(JSON.stringify(answer), name === "event" ? "an event" : `the answer of ${name}`);
  if (name === "event") {
    check(event(), answer, "an event");
    const { type, data } = answer as { type: string; data: unknown };
    check(eventData(type), data, `the data of the event ${JSON.stringify(type)}`);
    return answer;
  }
  const a = answer as { ok: boolean; data?: unknown; error?: unknown };
  if (a.ok) check(output(name), a.data, `the answer of ${name}`);
  else check(error(), a.error, `the refusal of ${name}`);
  return answer;
}
