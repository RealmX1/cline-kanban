import { once } from "node:events";
import { connect, createServer, type Socket } from "node:net";
import { onTestFinished } from "vitest";

/** 模拟只透传字节的本地隧道。断开时连同已建立的长连接一起回收。 */
export async function startLoopbackTunnel(input: {
	upstreamPort: number;
	listenPort?: number;
	onBytes?: (chunk: Buffer) => void;
}) {
	const sockets = new Set<Socket>();
	const server = createServer((client) => {
		const upstream = connect({ host: "127.0.0.1", port: input.upstreamPort });
		for (const socket of [client, upstream]) {
			sockets.add(socket);
			socket.once("close", () => sockets.delete(socket));
			if (input.onBytes) socket.on("data", input.onBytes);
		}
		client.on("error", () => upstream.destroy());
		upstream.on("error", () => client.destroy());
		client.pipe(upstream);
		upstream.pipe(client);
	});
	server.listen(input.listenPort ?? 0, "127.0.0.1");
	await once(server, "listening");
	let closed: Promise<void> | undefined;
	function stop() {
		if (closed) return closed;
		// net.Server.close 只停监听，回调要等已接入的连接退出。
		closed = new Promise<void>((resolve, reject) => {
			server.close((error) => (error ? reject(error) : resolve()));
		});
		for (const socket of sockets) socket.destroy();
		return closed;
	}
	try {
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("模拟隧道未分配端口");
		onTestFinished(stop);
		return { port: address.port, stop };
	} catch (error) {
		await stop();
		throw error;
	}
}
