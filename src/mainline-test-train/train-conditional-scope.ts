// 经审查的纯展示测试。未知范围默认拒绝，新增条目须先确认不承载安全、权限、持久化或发布契约。
// 同时用于本机签发和远端建议预览，避免旧设备按文件名猜测安全性后在本机取得资格。
// 语音转换仅测试符号读法、措辞与断句，两个 Web 工具仅把时间差和行数渲染成短文本。
// 这些断言不控制通知投递、时间门禁或 Git 操作。职责一旦发生变化，应先移出本表再复核。
const presentationTests = new Set([
	"test/runtime/notification-speech-technical-text-to-spoken-form.test.ts",
	"web-ui/src/utils/format-compact-elapsed.test.ts",
	"web-ui/src/utils/format-line-change-count-with-thousands-suffix.test.ts",
]);

export function isReviewedPresentationTest(path: string): boolean {
	return presentationTests.has(path);
}
