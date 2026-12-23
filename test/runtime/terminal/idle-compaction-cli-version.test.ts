import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { readCodexLaunchVersion } from "../../../src/codex-conversation-storage/resolve-preferred-codex-binary";
import { readAntigravityLaunchVersion } from "../../../src/terminal/antigravity-auto-compact-override-env";

it.skipIf(process.platform === "win32")("按启动二进制查版本，PATH 别名可用，更新后不复用旧版本", async () => {
	const dir = await mkdtemp(join(tmpdir(), "idle-version-"));
	const env = { PATH: dir };
	try {
		const agy = join(dir, "agy");
		const shim = join(dir, "dispatcher");
		await writeFile(shim, '#!/bin/sh\ncase "$0" in */agy) echo 1.5.32;; *) echo 0.0.1;; esac\n', { mode: 0o700 });
		await symlink(shim, agy);
		for (const PATH of [undefined, "", ":", ":/no/such/dir"])
			expect(await readAntigravityLaunchVersion("agy", { PATH }, dir)).toBeUndefined();
		expect(await readAntigravityLaunchVersion("agy", env, dir)).toBe("1.5.32");
		await writeFile(agy, '#!/bin/sh\necho "$ACTIVE_VERSION"\n');
		for (const ACTIVE_VERSION of ["1.5.32", "1.6.3"])
			expect(await readAntigravityLaunchVersion(agy, { ...env, ACTIVE_VERSION }, dir)).toBe(ACTIVE_VERSION);
		await writeFile(agy, "#!/bin/sh\necho 1.5.32-beta\n");
		expect(await readAntigravityLaunchVersion(agy, env, dir)).toBeUndefined();
		await writeFile(join(dir, "codex-wrapper"), "#!/bin/sh\necho codex-cli 0.172.0\n", { mode: 0o700 });
		expect(await readCodexLaunchVersion("codex-wrapper", env, dir)).toBe("0.172.0");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
