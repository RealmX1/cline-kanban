// 「两个 git remote 地址指向同一个仓库」的匹配口径：去掉协议（不分大小写）、登录名与凭据、查询串、默认端口、
// 末尾斜杠与 `.git` 后缀；scp 写法（git@host:path、host:path）与 ssh:// 写法视为同一个；整体不分大小写。
// 跨实例认领找本机副本与项目列表合并同源项目共用这一份口径。
//
// 不分大小写是有意的取舍：GitHub、GitLab 等主流托管不区分仓库路径的大小写，同一仓库在两台机器上按不同大小写克隆
// 很常见；只差大小写的两个不同仓库只可能出现在区分大小写的自建服务上，几乎见不到。合并只改变界面摆法，任务仍按各自
// 归属读写，误合并的代价是可见的。
//
// scp 写法的相对路径（冒号后不以 `/` 开头）：托管服务惯例是固定的 `git` 用户，相对路径与绝对路径指向同一个仓库，
// 所以 `git@host:a/b`、`host:a/b`、`git@host:/a/b` 与 `https://host/a/b` 等价。别的用户名（`alice@host:repos/app`）
// 多半是自建服务器上的真实账号，相对路径落在那个账号的 home 下：身份键带上用户名（`host/~alice/repos/app`），与绝对
// 路径、其他账号的同名相对路径都不相同（9256f 审核）。宁可漏合并（项目各占一项，摆法不变），不误合并到别的仓库。
//
// `file:` 开头的地址（含单斜杠的 `file:/path`）一律是本地路径，不当作主机为 file 的 scp 地址。凭据里的密码可能含
// `@`，去用户信息时剥到 authority 里最后一个 `@`。

const DEFAULT_PORT_BY_SCHEME: Record<string, string> = {
	ssh: "22",
	"git+ssh": "22",
	https: "443",
	http: "80",
	git: "9418",
};

interface ParsedGitRemoteUrl {
	host: string;
	path: string;
	isNetworkRemote: boolean;
}

function parseGitRemoteUrl(url: string): ParsedGitRemoteUrl | null {
	const trimmed = url.trim();
	if (!trimmed) return null;
	const withScheme = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)([^?#]*)/iu.exec(trimmed);
	if (withScheme) {
		const scheme = (withScheme[1] ?? "").toLowerCase();
		// authority 里不含 `/`：贪婪匹配剥到最后一个 `@`，密码含 `@` 也不残留。
		const authority = (withScheme[2] ?? "").replace(/^.*@/u, "");
		const path = withScheme[3] ?? "";
		if (scheme === "file" || !authority) return { host: "", path: `${authority}${path}`, isNetworkRemote: false };
		const portMatch = /:(\d+)$/u.exec(authority);
		const host =
			portMatch && DEFAULT_PORT_BY_SCHEME[scheme] === portMatch[1]
				? authority.slice(0, -portMatch[0].length)
				: authority;
		return { host, path, isNetworkRemote: true };
	}
	// `file:/path`、`file:path` 等不带 `//` 的 file 地址同样是本地路径。
	if (/^file:/iu.test(trimmed)) return { host: "", path: trimmed.replace(/^file:/iu, ""), isNetworkRemote: false };
	// scp 写法：[user@]host:path。host 里不能有斜杠；冒号前只有一个字母的是 Windows 盘符，不当主机。
	const scpLike = /^(?:([^@/\s]+)@)?([^/\s:]+):(.+)$/u.exec(trimmed);
	const scpUser = scpLike?.[1] ?? "";
	const scpHost = scpLike?.[2] ?? "";
	const scpPath = scpLike?.[3] ?? "";
	if (scpLike && scpHost.length > 1 && !scpPath.startsWith("//")) {
		// 非 git 账号的相对路径落在那个账号的 home 下：带上用户名区分（见文件头）。
		const isRelativePathUnderNonGitAccountHome =
			scpUser !== "" && scpUser.toLowerCase() !== "git" && !scpPath.startsWith("/");
		return {
			host: scpHost,
			path: isRelativePathUnderNonGitAccountHome ? `/~${scpUser}/${scpPath}` : `/${scpPath.replace(/^\/+/u, "")}`,
			isNetworkRemote: true,
		};
	}
	return { host: "", path: trimmed, isNetworkRemote: false };
}

function normalizeRepositoryPath(path: string): string {
	return path
		.replace(/\/+$/u, "")
		.replace(/\.git$/iu, "")
		.replace(/\/+$/u, "")
		.replace(/^\/+/u, "")
		.replace(/\/{2,}/gu, "/");
}

export function normalizeGitRemoteUrlForRepositoryMatching(url: string): string {
	const parsed = parseGitRemoteUrl(url);
	if (!parsed) return "";
	const path = normalizeRepositoryPath(parsed.path);
	return (parsed.host ? `${parsed.host}/${path}` : path).toLowerCase();
}

// 能跨设备证明「同一个仓库」的身份键：只认带主机的网络地址（https、ssh、scp 写法等）。本地路径与 file:// 的 remote
// 在不同机器上指向不同的东西，同名也不能当同源证据，返回 null（调用方据此把项目留作独立条目）。
export function deriveCrossDeviceRepositoryIdentityKeyFromGitRemoteUrl(url: string | null | undefined): string | null {
	const parsed = url ? parseGitRemoteUrl(url) : null;
	if (!parsed?.isNetworkRemote || !parsed.host) return null;
	const path = normalizeRepositoryPath(parsed.path);
	// 至少要有一段仓库路径：只有主机名的地址不足以指认仓库。
	if (!path) return null;
	return `${parsed.host}/${path}`.toLowerCase();
}
