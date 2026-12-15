import { Ajv, type ValidateFunction } from "ajv";
import { CODES_SCHEMA, INTERFACE } from "../../src/command-socket.ts";
import { TASK_SCHEMA } from "@yourcanvas/protocol/widget/tasks";
import { WIDGET_SCHEMA } from "@yourcanvas/protocol/widget";
import { noVendorSecret } from "../stand-ins/vendor.ts";

const ajv = new Ajv({ strict: false, allErrors: true });
ajv.addSchema(TASK_SCHEMA);
ajv.addSchema(WIDGET_SCHEMA);
ajv.addSchema({ ...CODES_SCHEMA, $id: new URL("codes.json", INTERFACE.$id).href });
ajv.addSchema(INTERFACE);
const at = (pointer: string) => ajv.compile({ $ref: `${INTERFACE.$id}#${pointer}` });
const outputs = new Map<string, ValidateFunction>(Object.keys(INTERFACE.commands).map((name) => [name, at(`/commands/${name}/output`)]));
const error = at("/$defs/error");
const event = at("/event");
const eventData = new Map<string, ValidateFunction>(Object.keys(INTERFACE.events).map((type) => [type, at(`/events/${type}/data`)]));

function check(validate: ValidateFunction, value: unknown, what: string): void {
  if (!validate(value)) throw new Error(`${what} does not match the interface: ${ajv.errorsText(validate.errors)}\n${JSON.stringify(value, null, 2)}`);
}

export function checkAnswer<T>(name: string, answer: T): T {
  noVendorSecret(JSON.stringify(answer), name === "event" ? "an event" : `the answer of ${name}`);
  if (name === "event") {
    check(event, answer, "an event");
    const { type, data } = answer as { type: string; data: unknown };
    check(eventData.get(type)!, data, `the data of the event ${JSON.stringify(type)}`);
    return answer;
  }
  const a = answer as { ok: boolean; data?: unknown; error?: unknown };
  if (a.ok) check(outputs.get(name)!, a.data, `the answer of ${name}`);
  else check(error, a.error, `the refusal of ${name}`);
  return answer;
}
