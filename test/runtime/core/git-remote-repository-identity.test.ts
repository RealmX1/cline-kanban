import { describe, expect, it } from "vitest";

import {
	deriveCrossDeviceRepositoryIdentityKeyFromGitRemoteUrl,
	normalizeGitRemoteUrlForRepositoryMatching,
} from "../../../src/core/git-remote-repository-identity";

describe("git remote 的仓库身份", () => {
	it("各种写法的同一仓库规范成同一个键", () => {
		const forms = [
			"git@github.com:Example/cline-kanban.git",
			"GIT@github.com:example/cline-kanban.git",
			"github.com:example/cline-kanban",
			"git@github.com:/example/cline-kanban.git",
			"ssh://git@github.com/example/cline-kanban",
			"ssh://git@github.com:22/example/cline-kanban.git",
			"https://github.com/example/cline-kanban.git",
			"HTTPS://GitHub.com/example/cline-kanban.GIT",
			"https://github.com:443/example/cline-kanban",
			"https://user:token@github.com/example/cline-kanban/",
			"https://user:p@ss@github.com/example/cline-kanban",
			"https://github.com/example/cline-kanban.git/",
			"https://github.com/example/cline-kanban?ref=x",
			"git+ssh://git@github.com/example/cline-kanban.git",
		];
		const keys = new Set(forms.map((form) => deriveCrossDeviceRepositoryIdentityKeyFromGitRemoteUrl(form)));
		expect([...keys]).toEqual(["github.com/example/cline-kanban"]);
		expect(new Set(forms.map((form) => normalizeGitRemoteUrlForRepositoryMatching(form)))).toEqual(
			new Set(["github.com/example/cline-kanban"]),
		);
	});

	it("不同仓库、不同主机、非默认端口得到不同的键", () => {
		const keys = [
			"https://github.com/a/cline-kanban",
			"https://github.com/b/cline-kanban",
			"https://gitlab.com/a/cline-kanban",
			"ssh://git@git.corp.example:2222/a/cline-kanban",
		].map((value) => deriveCrossDeviceRepositoryIdentityKeyFromGitRemoteUrl(value));
		expect(new Set(keys).size).toBe(4);
	});

	it("非 git 账号的 scp 相对路径落在各自 home 下：与绝对路径、其他账号都不相同（托管服务的 git 账号不受影响）", () => {
		const keys = [
			"alice@git.example:repos/app.git",
			"alice@git.example:/repos/app.git",
			"bob@git.example:repos/app.git",
			"git@git.example:repos/app.git",
		].map((value) => deriveCrossDeviceRepositoryIdentityKeyFromGitRemoteUrl(value));
		// alice 的相对路径、绝对路径、bob 的相对路径三者两两不同；git 账号的相对路径等同于绝对路径。
		expect(new Set(keys.slice(0, 3)).size).toBe(3);
		expect(keys[0]).toBe("git.example/~alice/repos/app");
		// 绝对路径与 ssh:// 写法、git 账号的相对路径一致。
		expect(deriveCrossDeviceRepositoryIdentityKeyFromGitRemoteUrl("ssh://alice@git.example/repos/app")).toBe(keys[1]);
		expect(keys[3]).toBe(keys[1]);
		// 认领找本机副本的匹配口径与身份键一致。
		expect(normalizeGitRemoteUrlForRepositoryMatching("ALICE@git.example:repos/app")).toBe(
			"git.example/~alice/repos/app",
		);
		expect(normalizeGitRemoteUrlForRepositoryMatching("alice@git.example:repos/app")).not.toBe(
			normalizeGitRemoteUrlForRepositoryMatching("alice@git.example:/repos/app"),
		);
	});

	it("本地路径、file://、Windows 盘符与空值不作跨设备的同源证据", () => {
		for (const value of [
			"/Users/me/repos/x",
			"../x",
			"file:///Users/me/repos/x",
			"file:/Users/me/repos/x",
			"FILE:/Users/me/repos/x",
			"file:relative/x",
			"C:\\repos\\x",
			"C:/repos/x",
			"",
			"   ",
			null,
			undefined,
		]) {
			expect(deriveCrossDeviceRepositoryIdentityKeyFromGitRemoteUrl(value)).toBeNull();
		}
		expect(deriveCrossDeviceRepositoryIdentityKeyFromGitRemoteUrl("https://github.com/")).toBeNull();
	});

	it("本地路径的 remote 在同一台机器上仍可按路径比对（认领找本机副本用）", () => {
		expect(normalizeGitRemoteUrlForRepositoryMatching("/Users/me/repos/x.git/")).toBe(
			normalizeGitRemoteUrlForRepositoryMatching("/Users/me/repos/x"),
		);
		// 单斜杠的 file: 地址按本地路径比对，不当作主机为 file 的网络地址。
		expect(normalizeGitRemoteUrlForRepositoryMatching("file:/Users/me/repos/x")).toBe(
			normalizeGitRemoteUrlForRepositoryMatching("/Users/me/repos/x"),
		);
	});
});
