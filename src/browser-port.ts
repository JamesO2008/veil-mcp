import net from "node:net";

/**
 * Allocates an ephemeral loopback TCP port for Chrome's remote debugging socket,
 * preventing port-collision failures across relaunches or multiple MCP clients.
 */
export function getFreeDebugPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("Failed to allocate local debugging port")));
        return;
      }
      const { port } = address;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}
