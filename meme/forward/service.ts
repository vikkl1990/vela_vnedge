import { realpathSync } from "node:fs";
import { ForwardObserver } from "./observer.ts";

const { MEME_VIEW, STATE_DIRECTORY, RUNTIME_DIRECTORY } = process.env;
if (
  !MEME_VIEW ||
  !STATE_DIRECTORY ||
  !RUNTIME_DIRECTORY ||
  new Set(
    [MEME_VIEW, STATE_DIRECTORY, RUNTIME_DIRECTORY].map((d) => realpathSync(d)),
  ).size !== 3
)
  throw Error("Separate observation paths required");

const observer = new ForwardObserver(STATE_DIRECTORY);
function poll() {
  try {
    observer.poll(MEME_VIEW!, RUNTIME_DIRECTORY!, Date.now());
  } catch {
    console.error("Meme forward observation unavailable");
  }
  setTimeout(poll, 3000);
}
poll();
