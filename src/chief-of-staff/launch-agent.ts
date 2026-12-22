import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

const escapeXml = (text: string) => {
	if ([...text].some((c) => c.charCodeAt(0) < 32)) throw new Error("路径包含控制字符");
	return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
};

/** 只生成描述文件，由部署方安装。同一实例使用稳定目录，重启后仍竞争同一把锁。 */
export function launchAgent(node: string, repo: string, parent: string) {
	if (![node, repo, parent].every((v) => isAbsolute(v) && !/[\r\n:]/u.test(v))) throw new Error("需要绝对路径");
	const id = createHash("sha256").update(parent).digest("hex").slice(0, 16);
	const args = [node, "--import", "tsx", join(repo, "src/chief-of-staff/preview.ts")];
	return `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>Label</key><string>local.chief.preview.${id}</string>
<key>ProgramArguments</key><array>${args.map((v) => `<string>${escapeXml(v)}</string>`).join("")}</array>
<key>WorkingDirectory</key><string>${escapeXml(repo)}</string>
<key>EnvironmentVariables</key><dict><key>CHIEF_PREVIEW_VAULT_ROOT</key><string>${escapeXml(resolve(process.env.CHIEF_PREVIEW_VAULT_ROOT || tmpdir()))}</string><key>KANBAN_TASK_SCRATCH_DIR</key><string>${escapeXml(parent)}</string><key>PATH</key><string>${escapeXml([dirname(node), ...(process.env.PATH ?? "/usr/bin:/bin").split(":").filter(isAbsolute)].join(":"))}</string></dict>
<key>StandardOutPath</key><string>${escapeXml(join(parent, "preview-url.log"))}</string>
<key>StandardErrorPath</key><string>${escapeXml(join(parent, "preview-error.log"))}</string>
<key>RunAtLoad</key><true/><key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict><key>ThrottleInterval</key><integer>15</integer>
</dict></plist>`;
}
