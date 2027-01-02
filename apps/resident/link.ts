import { createConnection } from "node:net";

export const socketPath = "/tmp/iris-control.sock";

// No command, token or repository data in the exec arguments or logs.
if (import.meta.main) {
  const socket = createConnection(socketPath);
  const end = () => socket.destroy();
  process.stdin.once("error", end);
  process.stdin.once("end", end);
  process.stdout.once("error", end);
  socket.once("error", () => { process.exitCode = 1; });
  socket.once("close", () => process.stdin.destroy());
  process.stdin.pipe(socket).pipe(process.stdout);
}
