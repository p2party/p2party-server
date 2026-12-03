import { createSocket } from "node:dgram";
import { once } from "node:events";

// A binding-only IPv4 endpoint for the browser fixture. Browsers send exactly
// their normal STUN request to an ephemeral port on this machine.
export async function loopbackStun() {
  const socket = createSocket("udp4"),
    cookie = 0x2112a442;
  socket.on("message", (packet, remote) => {
    if (
      packet.length < 20 ||
      packet.readUInt16BE() !== 1 ||
      packet.readUInt32BE(4) !== cookie
    )
      return;
    const response = Buffer.alloc(32);
    response.writeUInt16BE(0x101);
    response.writeUInt16BE(12, 2);
    packet.copy(response, 4, 4, 20);
    response.writeUInt16BE(0x20, 20);
    response.writeUInt16BE(8, 22);
    response[25] = 1;
    response.writeUInt16BE(remote.port ^ (cookie >>> 16), 26);
    const parts = remote.address.split(".").map(Number);
    for (let i = 0; i < 4; i++) response[28 + i] = parts[i] ^ packet[4 + i];
    socket.send(response, remote.port, remote.address);
  });
  socket.bind(0, "127.0.0.1");
  await once(socket, "listening");
  return {
    port: socket.address().port,
    close: () => new Promise<void>((resolve) => socket.close(() => resolve())),
  };
}
