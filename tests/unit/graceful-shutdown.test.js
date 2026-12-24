/**
 * Shutdown with connected clients.
 *
 * The HTTP server's close callback waits for its connections, upgraded
 * websockets included. Awaiting it before io.close() meant that one connected
 * player kept shutdown waiting until the force timer exited with code 1.
 *
 * Real HTTP server, Socket.IO server and websocket client on an ephemeral port.
 */

const http = require('http');
const net = require('net');
const { Server } = require('socket.io');
const { io: connectClient } = require('socket.io-client');
const { GracefulShutdown } = require('../../utils/graceful-shutdown');
const { createFakeLogger } = require('./helpers/socket-fakes');

const FORCE_TIMEOUT_MS = 1500;
const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms));

describe('GracefulShutdown.shutdown', () => {
    let server, io, handler, service, exit, exitCodes, port, cleanups, finished;

    beforeEach(async () => {
        server = http.createServer((req, res) => {
            if (req.url === '/hang') return; // a request that never completes
            res.end('ok');
        });
        io = new Server(server);
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        port = server.address().port;

        cleanups = [];
        exitCodes = [];
        exit = jest.spyOn(process, 'exit').mockImplementation(code => { exitCodes.push(code); });
        service = { shutdown: jest.fn() };
        handler = new GracefulShutdown(createFakeLogger(), { forceTimeout: FORCE_TIMEOUT_MS, drainTimeout: 300 });
        handler.setServer(server);
        handler.setSocketIO(io);
        handler.registerService(service, 'svc');
    });

    afterEach(async () => {
        cleanups.forEach(fn => fn());
        io.close();
        server.closeAllConnections();
        await finished; // or its process.exit lands in the next test's exitCodes
        exit.mockRestore();
    });

    // First exit code only: the mocked process.exit does not stop the code after it.
    const firstExit = async () => {
        finished = handler.shutdown('SIGTERM');
        const start = Date.now();
        while (exitCodes.length === 0 && Date.now() - start < FORCE_TIMEOUT_MS + 1000) await wait(20);
        return exitCodes[0];
    };

    it('exits with code 0 while a websocket client is connected', async () => {
        const client = connectClient(`http://127.0.0.1:${port}`, { transports: ['websocket'], reconnection: false });
        cleanups.push(() => client.close());
        await new Promise(resolve => client.on('connect', resolve));
        const dropped = new Promise(resolve => client.on('disconnect', resolve));

        expect(await firstExit()).toBe(0);
        expect(service.shutdown).toHaveBeenCalledTimes(1);
        await dropped;
    });

    it('exits with code 0 with an idle keep-alive connection open', async () => {
        const agent = new http.Agent({ keepAlive: true });
        cleanups.push(() => agent.destroy());
        await new Promise(resolve => http.get({ port, host: '127.0.0.1', agent }, res => res.resume().on('end', resolve)));

        expect(await firstExit()).toBe(0);
    });

    // Browsers open spare connections that never send a request; Node does not
    // count those as idle.
    it.each([
        ['a connection that never sent a request', ''],
        ['a request that never completes', 'GET /hang HTTP/1.1\r\nHost: x\r\n\r\n']
    ])('exits with code 0 with %s', async (_label, data) => {
        const socket = net.connect(port, '127.0.0.1');
        cleanups.push(() => socket.destroy());
        socket.on('error', () => {});
        await new Promise(resolve => socket.on('connect', resolve));
        socket.write(data);
        await wait(50);

        expect(await firstExit()).toBe(0);
    });

    it('closes a plain HTTP server when no Socket.IO server is registered', async () => {
        handler.setSocketIO(null);
        expect(await firstExit()).toBe(0);
        expect(server.listening).toBe(false);
    });
});
