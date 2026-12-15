export interface Clock {
  now(): number;
  at(time: number, fn: () => void): () => void;
}

// A timer counts only awake time, so after a sleep it fires late; looking every minute bounds that.
const LOOK_EVERY_MS = 60_000;

export const systemClock: Clock = {
  now: () => Date.now(),
  at(time, fn) {
    let timer: NodeJS.Timeout;
    const look = () => {
      const left = time - Date.now();
      if (left <= 0) return fn();
      timer = setTimeout(look, Math.min(left, LOOK_EVERY_MS));
    };
    timer = setTimeout(look, 0);
    return () => clearTimeout(timer);
  },
};
