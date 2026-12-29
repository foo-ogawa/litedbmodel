/**
 * Between a client and a database: it holds what the database sends back for `<micros>`, as a network of that round trip does,
 * and counts the bytes. Its parent forks it, and asks for the count by a message.
 *
 *   fork('proxy.mjs', [host, port, micros]) → { port }, then send('take') → { bytes }
 */
// @implements BENCH-3, BENCH-4
import { connect, createServer } from 'node:net';

const [host, port, micros] = process.argv.slice(2);
const hold = BigInt(Math.round(Number(micros) * 1000));
let bytes = 0;
/** What is held, in the order it came. A timer of Node.js has no part of a millisecond, so this looks at the clock while there is any. */
const held = [];
const release = () => {
  while (held.length > 0 && process.hrtime.bigint() >= held[0].at) {
    const { to, data } = held.shift();
    to.write(data);
  }
  if (held.length > 0) setImmediate(release);
};
const server = createServer((client) => {
  const database = connect(Number(port), host);
  client.setNoDelay(true);
  database.setNoDelay(true);
  client.on('data', (data) => database.write(data));
  database.on('data', (data) => {
    bytes += data.length;
    if (hold === 0n) return client.write(data);
    held.push({ to: client, data, at: process.hrtime.bigint() + hold });
    if (held.length === 1) setImmediate(release);
  });
  for (const [one, other] of [[client, database], [database, client]]) one.on('close', () => other.destroy()).on('error', () => other.destroy());
});
server.listen(0, '127.0.0.1', () => process.send({ port: server.address().port }));
process.on('message', () => {
  process.send({ bytes });
  bytes = 0;
});
process.on('disconnect', () => process.exit());
