import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isolatedCards, previewStorage } from "./board-port";
import { createPreviewHandler } from "./browser";
import { ConversationService } from "./conversation";
import { lockHost, previewHosting, privateDirectory } from "./hosting";
import { launchAgent } from "./launch-agent";
import { previewDriver, previewModel } from "./native";
import { threadTransfer } from "./thread-transfer";

async function buildPage() {
	const web = resolve(import.meta.dirname, "../../web-ui");
	const out = await mkdtemp(join(tmpdir(), "chief-page-"));
	try {
		execFileSync(
			process.execPath,
			[
				join(web, "node_modules/vite/bin/vite.js"),
				"build",
				"src/chief-of-staff",
				"--config",
				"chief-preview.config.mjs",
				"--outDir",
				out,
				"--logLevel",
				"error",
			],
			{ cwd: web, env: { ...process.env, KANBAN_WEB_UI_BUILD_OUTPUT_DIRECTORY: out } },
		);
		const assets = new Map<string, string | Uint8Array>();
		assets.set("/index.html", await readFile(join(out, "index.html"), "utf8"));
		for (const name of await readdir(join(out, "assets")))
			assets.set(`/assets/${name}`, await readFile(join(out, "assets", name)));
		return assets;
	} finally {
		await rm(out, { force: true, recursive: true });
	}
}

const parent =
	process.env.KANBAN_TASK_SCRATCH_DIR?.trim() || join(homedir(), ".local", "share", "chief-preview", "default");

if (process.argv.includes("--print-launch-agent")) {
	process.stdout.write(launchAgent(process.execPath, resolve(import.meta.dirname, "../.."), resolve(parent)));
} else {
	await mkdir(parent, { mode: 0o700, recursive: true });
	const root = join(await realpath(parent), "chief-preview");
	const unlock = lockHost(privateDirectory(root));
	try {
		const hosting = previewHosting(root);
		const assets = await buildPage();
		const { board, state, save } = await previewStorage(root);
		const service = new ConversationService(
			board,
			previewDriver(root),
			state,
			save,
			isolatedCards(root, hosting, threadTransfer(root), previewModel),
		);
		await service.recover();
		const handler = createPreviewHandler(service, board, assets, hosting);
		const server = createServer((req, res) => {
			void handler(req, res).catch(() => res.destroy());
		});
		await new Promise<void>((ok, fail) => {
			server.once("error", fail);
			server.listen(0, "127.0.0.1", () => {
				const address = server.address();
				if (address && typeof address !== "string") process.stdout.write(`http://127.0.0.1:${address.port}/\n`);
			});
			const shutdown = () => {
				server.close();
				server.closeAllConnections();
			};
			process.once("SIGTERM", shutdown);
			process.once("SIGINT", shutdown);
			process.once("SIGHUP", shutdown);
			server.once("close", ok);
		});
		await service.close();
	} finally {
		unlock();
	}
}
