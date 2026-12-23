import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Hosting, lockHost, RoleAuthority } from "../../../src/chief-of-staff/hosting";
import { launchAgent } from "../../../src/chief-of-staff/launch-agent";

const admin = Symbol();
let root: string;
let first: RoleAuthority;
let second: RoleAuthority;
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "host-test-"));
	first = new RoleAuthority(join(root, "a"), "a", admin);
	second = new RoleAuthority(join(root, "b"), "b", admin);
});
afterEach(async () => {
	vi.restoreAllMocks();
	await rm(root, { recursive: true, force: true });
});
function host() {
	return new Hosting(join(root, "host"), [first, second], "one", admin, join(root, "keys"));
}

it("启动文件转义路径，同实例只有一个写者，退出后可接班", () => {
	const xml = launchAgent("/example/node", "/repo&test", root);
	expect(xml).toContain("/repo&amp;test");
	expect(xml).toContain(root);
	expect(() => launchAgent("node", "/repo", root)).toThrow();
	const release = lockHost(root);
	try {
		expect(() => lockHost(root)).toThrow("独占锁");
	} finally {
		release();
	}
	lockHost(root)();
});

it("拒绝普通任务、自报角色、异机和失效凭证，换任不可重放", () => {
	const issue = vi.fn();
	const change = randomUUID();
	expect(() => first.replace(Symbol(), "one", change, null, issue)).toThrow("管理权限");
	first.replace(admin, "one", change, null, issue);
	const proof = issue.mock.calls[0][0];
	const write = vi.fn(() => true);
	for (const candidate of [
		undefined,
		{},
		{ role: "chief_of_staff" },
		{ ...proof, role: "cli" },
		{ ...proof, v: 2 },
		{ ...proof, host: "two" },
		{ ...proof, secret: "0".repeat(64) },
	])
		expect(() => first.withGrant(candidate, write)).toThrow();
	expect(() => second.withGrant(proof, write)).toThrow();
	expect(write).not.toHaveBeenCalled();
	expect(() => first.withGrant(proof, write)).toThrow("未确认接管");
	first.accept(proof);
	const finish = first.beginDelivery(admin, proof.grant);
	try {
		expect(() => first.revoke(admin, proof.grant)).toThrow();
	} finally {
		finish();
	}
	expect(first.withGrant(proof, write)).toBe(true);
	first.replace(admin, "two", randomUUID(), proof.grant, issue);
	expect(() => first.beginDelivery(admin, proof.grant)).toThrow();
	expect(() => first.replace(admin, "one", change, null, issue)).toThrow();
	expect(() => first.withGrant(proof, write)).toThrow();
	expect(write).toHaveBeenCalledTimes(1);
});

it("写入与吊销互斥，换任重启保留待确认清单，旧宿主即使知道新任期也拒绝", () => {
	const control = host();
	const { change } = control.status();
	const old = control.writer("one", change);
	const operation = vi.fn(() => 42);
	const next = old("a", () => {
		expect(() => old("a", operation)).toThrow("正在写入");
		return control.switchHost(change, "two");
	});
	const current = control.writer("two", next.change);
	expect(next.targets).toEqual([
		{ board: "a", ready: false },
		{ board: "b", ready: true },
	]);
	expect(JSON.stringify(next)).not.toMatch(/secret|grant/);
	expect(() => old("b", operation)).toThrow();
	expect(() => control.writer("one", next.change)("b", operation)).toThrow();
	expect(() => current("a", operation)).toThrow();
	expect(() => control.switchHost(next.change, "three")).toThrow();
	expect(operation).not.toHaveBeenCalled();
	expect(current("b", operation)).toBe(42);
	const restarted = host();
	expect(restarted.status()).toEqual(next);
	expect(() => restarted.retry(change)).toThrow();
	expect(restarted.retry(next.change).targets.every((t) => t.ready)).toBe(true);
	expect(current("a", operation)).toBe(42);
	expect(() => new Hosting(join(root, "host"), [second], "one", admin, join(root, "keys")).status()).toThrow();
});

it("提交后回执丢失时按原换任号回读，断点不补签", () => {
	const control = host();
	const change = control.status().change;
	const replace = first.replace.bind(first);
	const spy = vi.spyOn(first, "replace").mockImplementationOnce((...args) => {
		replace(...args);
		throw new Error("lost reply");
	});
	const next = control.switchHost(change, "two");
	expect(next.targets[0].ready).toBe(false);
	expect(() => control.writer("two", next.change)("a", vi.fn())).toThrow();
	expect(host().retry(next.change).targets[0].ready).toBe(true);
	expect(spy).toHaveBeenCalledTimes(1);
});

it("已确认后外部吊销或换任，须重新核对再由本人逐台接管", () => {
	const control = host();
	const { change } = control.status();
	const active = first.current(admin);
	if (!active) throw new Error("未签发");
	first.revoke(admin, active);
	expect(() => control.writer("one", change)("a", vi.fn())).toThrow();
	expect(() => control.switchHost(change, "two")).toThrow();
	const stale = control.retry(change).targets[0].recovery;
	expect(stale).toBeTruthy();
	first.replace(admin, "other", randomUUID(), null, vi.fn());
	expect(() => control.reclaim(change, "a", stale ?? "")).toThrow();
	const recovery = control.retry(change).targets[0].recovery;
	expect(control.reclaim(change, "a", recovery ?? "").targets.every((t) => t.ready)).toBe(true);
	expect(() => control.reclaim(change, "a", recovery ?? "")).toThrow();
});
it("保管失败不吊销旧任，锁忙不开接管，写入方拿不到权限数据库", () => {
	const control = host();
	const { change } = control.status();
	const before = first.current(admin);
	expect(() =>
		first.replace(admin, "other", randomUUID(), before, () => {
			throw new Error("保管失败");
		}),
	).toThrow("保管失败");
	expect(first.current(admin)).toBe(before);
	vi.spyOn(first, "confirm").mockImplementationOnce(() => {
		throw Object.assign(new Error("busy"), { code: "SQLITE_BUSY" });
	});
	expect(control.status().targets[0]).toEqual({ board: "a", ready: false });
	const operation = vi.fn(() => 42);
	expect(control.writer("one", change)("a", operation)).toBe(42);
	expect(operation.mock.calls).toEqual([[]]);
});

it.each(["revoke", "replace"] as const)(
	"直接从目标授权库核验 %s 后的旧凭证，重开连接也不能同步或异步写入",
	async (mode) => {
		const issue = vi.fn();
		first.replace(admin, "first", randomUUID(), null, issue);
		const old = issue.mock.calls[0][0];
		first.accept(old);
		const reopened = new RoleAuthority(join(root, "a"), "a", admin);
		const write = vi.fn(() => "written");
		const save = vi.fn(async () => "saved");
		expect(reopened.withGrant(old, write)).toBe("written");
		if (mode === "revoke") first.revoke(admin, old.grant);
		else first.replace(admin, "next", randomUUID(), old.grant, issue);
		write.mockClear();
		for (const target of [reopened, new RoleAuthority(join(root, "a"), "a", admin)]) {
			expect(() => target.withGrant(old, write)).toThrow("吊销");
			await expect(target.register(old, save)).rejects.toThrow("吊销");
		}
		expect(write).not.toHaveBeenCalled();
		expect(save).not.toHaveBeenCalled();
		if (mode === "revoke") first.replace(admin, "next", randomUUID(), null, issue);
		const next = issue.mock.calls[1][0];
		first.accept(next);
		expect(reopened.withGrant(next, write)).toBe("written");
		expect(await reopened.register(next, save)).toBe("saved");
	},
);
