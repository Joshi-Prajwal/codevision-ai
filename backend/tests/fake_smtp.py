"""A fake SMTP server on 127.0.0.1 for the tests: it speaks just enough SMTP for smtplib (EHLO, AUTH PLAIN, MAIL, RCPT, DATA,
QUIT), keeps every message it accepts, and can refuse the next few sends (`fail_next`) to exercise retries. No email ever
leaves the machine."""

import email
import socketserver
import threading
from email.message import Message


class FakeSMTP:
    def __init__(self):
        self.messages: list[Message] = []
        self.recipients: list[list[str]] = []
        self.logins = 0
        self.fail_next = 0
        fake = self

        class Handler(socketserver.StreamRequestHandler):
            def reply(self, line: str) -> None:
                self.wfile.write(line.encode() + b"\r\n")

            def handle(self):
                self.reply("220 fake ESMTP")
                rcpts: list[str] = []
                while line := self.rfile.readline():
                    cmd = line.decode(errors="replace").strip()
                    verb = cmd.split(" ", 1)[0].upper()
                    if verb == "EHLO":
                        self.wfile.write(b"250-fake\r\n250-AUTH PLAIN LOGIN\r\n250 8BITMIME\r\n")
                    elif verb == "HELO":
                        self.reply("250 fake")
                    elif verb == "AUTH":
                        fake.logins += 1
                        self.reply("235 ok")
                    elif verb == "MAIL":
                        if fake.fail_next > 0:
                            fake.fail_next -= 1
                            self.reply("451 try again later")
                        else:
                            rcpts = []
                            self.reply("250 ok")
                    elif verb == "RCPT":
                        rcpts.append(cmd.split(":", 1)[1].strip().strip("<>"))
                        self.reply("250 ok")
                    elif verb == "DATA":
                        self.reply("354 go on")
                        data = b""
                        while (chunk := self.rfile.readline()) not in (b".\r\n", b""):
                            data += chunk[1:] if chunk.startswith(b"..") else chunk
                        fake.messages.append(email.message_from_bytes(data))
                        fake.recipients.append(rcpts)
                        self.reply("250 queued")
                    elif verb == "QUIT":
                        self.reply("221 bye")
                        return
                    else:  # RSET, NOOP, anything else
                        self.reply("250 ok")

        self.server = socketserver.ThreadingTCPServer(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = True
        self.port = self.server.server_address[1]
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def close(self) -> None:
        self.server.shutdown()
        self.server.server_close()
