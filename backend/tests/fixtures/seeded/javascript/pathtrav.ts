// Planted: path traversal (CWE-22). NOT covered by the deterministic rules; left for the workers.
import { readFileSync } from "fs";

export function read(name: string): string {
  return readFileSync("/var/data/" + name, "utf8"); // BUG: ../ in name escapes the directory
}
