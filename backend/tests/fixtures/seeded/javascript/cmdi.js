// Planted: command injection (CWE-78). Covered by the deterministic rules (js-exec-built).
const { exec } = require("child_process");

function listDir(dir) {
  exec("ls " + dir, (err, out) => out); // BUG: dir joined into a shell command
}
module.exports = { listDir };
