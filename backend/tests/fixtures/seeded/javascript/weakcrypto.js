// Planted: weak password hashing (CWE-916). Covered by the deterministic rules (js-weak-password-hash).
const crypto = require("crypto");

function hashPassword(password) {
  return crypto.createHash("md5").update(password).digest("hex"); // BUG: fast, unsalted hash for a password
}
module.exports = { hashPassword };
