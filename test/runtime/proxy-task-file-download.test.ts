import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { expect, it, vi } from "vitest";
import { proxyTaskFileDownload } from "../../src/task-file-downloads/proxy-task-file-download";

const open = vi.hoisted(() => vi.fn());
vi.mock("../../src/peer-kanban-instance-access/peer-file-exchange-transport", () => ({
	resolvePeerFileExchangeEndpointByInstanceId: async () => ({ endpoint: {} }),
	openPeerTaskFileStream: open,
	PeerFileExchangeTransportError: class extends Error {},
}));

it.each([
	[302, 502],
	[204, 502],
	[403, 403],
	[409, 409],
])("异常响应 %i 关闭上游，错误头格式不影响状态码", async (status, expected) => {
	const abort = vi.fn();
	open.mockResolvedValueOnce({ status, headers: new Headers({ "x-kanban-download-error": "%zz" }), abort });
	const socket = new Socket();
	const request = new IncomingMessage(socket);
	request.method = "GET";
	const response = new ServerResponse(request);
	try {
		await proxyTaskFileDownload(
			request,
			response,
			new URL(
				"http://localhost/api/task-file-download?source=task_file&taskId=a&expectedTaskIncarnationCreatedAtEpochMs=1&path=doc.txt",
			),
			"abcdefghijkl~project",
		);
		expect(response.statusCode).toBe(expected);
		expect(abort).toHaveBeenCalledTimes(1);
	} finally {
		socket.destroy();
	}
});
