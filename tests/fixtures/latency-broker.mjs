import { createBroker } from '../../lib/broker.mjs';
const broker = await createBroker({ stateDir: process.argv[2], warmSessions: process.argv[3] === 'yes' });
process.send({ port: broker.port, token: broker.token, pid: process.pid });
let closing;
const close = () => closing ||= broker.close();
process.on('message', async ({ id, method }) => {
  if (method === 'stats') {
    global.gc?.();
    process.send({ id, result: { ...broker.stats(), ...process.memoryUsage() } });
  } else if (method === 'close') {
    await close();
    process.send({ id, result: true }, () => process.disconnect());
  }
});
process.on('disconnect', () => { void close(); });
