import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { SubscriptionQuotaControlPlaneStorage, writeRestrictedFileAtomically } from "./quota-control-plane-storage";

// L2/L3 独立能力令牌：
// - 每次 Kanban 运行时启动生成随机 256-bit 十六进制令牌；
// - 仅驻留运行时内存并原子写入按端口隔离的 mode 0600 独立文件
//   （~/.cline/kanban-quota-control-plane/observer-capability-token-port-<port>）；
// - 严禁写入 process.env，因此 PTY/ACP 子进程（Working Agents）不可能经环境变量继承它；
// - 与 remote-mode 的 KANBAN_INTERNAL_AUTH_TOKEN 完全解耦，且仅授予门控只读配额投影权限；
// - 退出时先比对磁盘内容是否仍属于本进程令牌，绝不误删并行运行的其他实例令牌文件。

export class QuotaObserverCapabilityTokenManager {
	private activeToken: string | null = null;
	private readonly tokenFilePath: string;

	constructor(
		storage: SubscriptionQuotaControlPlaneStorage = new SubscriptionQuotaControlPlaneStorage(),
		port?: number,
	) {
		this.tokenFilePath = storage.observerTokenFilePath(port);
	}

	initializeForRuntimeBoot(): string {
		const token = randomBytes(32).toString("hex");
		this.activeToken = token;
		writeRestrictedFileAtomically(this.tokenFilePath, `${token}\n`);
		return token;
	}

	getTokenFilePath(): string {
		return this.tokenFilePath;
	}

	hasActiveToken(): boolean {
		return this.activeToken !== null;
	}

	validate(submitted: string | null | undefined): boolean {
		const expected = this.activeToken;
		if (!expected || typeof submitted !== "string") {
			return false;
		}
		const trimmed = submitted.trim();
		if (trimmed.length === 0) {
			return false;
		}
		const expectedBuf = Buffer.from(expected, "utf8");
		const submittedBuf = Buffer.from(trimmed, "utf8");
		if (expectedBuf.length !== submittedBuf.length) {
			return false;
		}
		return timingSafeEqual(expectedBuf, submittedBuf);
	}

	revokeAndRemoveFile(): void {
		const expectedToken = this.activeToken;
		this.activeToken = null;
		if (!expectedToken) {
			return;
		}
		try {
			if (!existsSync(this.tokenFilePath)) {
				return;
			}
			const onDisk = readFileSync(this.tokenFilePath, "utf8").trim();
			// 仅当磁盘文件仍由本进程写入时才删除，绝不破坏并行运行的另一实例令牌。
			if (onDisk === expectedToken) {
				unlinkSync(this.tokenFilePath);
			}
		} catch {
			// best-effort cleanup
		}
	}
}

export function readQuotaObserverTokenFromFile(tokenFilePath: string): string | null {
	if (!existsSync(tokenFilePath)) {
		return null;
	}
	try {
		const content = readFileSync(tokenFilePath, "utf8").trim();
		return content.length > 0 ? content : null;
	} catch {
		return null;
	}
}
