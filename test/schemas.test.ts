import { test } from "node:test";
import { compileProtocol } from "./stand-ins/connection-engine.ts";
import { compileInterface } from "./support/interface.ts";

test("every answer and event the tests check against the protocol and the interface has a schema that compiles", () => {
  compileProtocol();
  compileInterface();
});
