import { parentPort, workerData } from "node:worker_threads";
import { encodedAgain, isRefusal } from "./walls.ts";

try {
  const { photo, width, height } = encodedAgain(workerData as string);
  parentPort!.postMessage({ photo, width, height });
} catch (error) {
  parentPort!.postMessage(isRefusal(error) ? { refused: error.message } : { failed: String(error) });
}
