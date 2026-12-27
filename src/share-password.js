// Password generation for hosted shares. A share password is read out of a chat message and typed
// into the host's viewer gate by hand, often on a phone, so it is six digits. That is short enough
// to guess by machine, so it relies on a gate that limits guesses and on a page address that cannot
// be guessed; pass a longer one with `--password` when a host offers neither.
import { randomBytes, randomInt } from "node:crypto";

// Starts at 100000: a leading zero is lost as soon as the password is handled as a number.
export function generateSharePassword() {
  return String(randomInt(100_000, 1_000_000));
}

// Locks an unpublished page. Nobody is given this password, so it has no reason to be short.
export function generateDiscardedPassword() {
  return randomBytes(32).toString("base64url");
}
