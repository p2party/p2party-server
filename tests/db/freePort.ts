/** A free port from the operating system's ephemeral range (above 5000). */
export const freePort = (): number => {
  const probe = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(),
  });
  const port = probe.port!;
  probe.stop(true);
  return port;
};
