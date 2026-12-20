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

// 混合用例默认禁止。审查绑定整个测试文件的内容和具体断言行，改写、加钩子或移动断言须重新审查。
// 同一行的参数化用例还要在固定基线上逐个匹配完整用例名、行列和错误摘要。
const reviewedAssertions: Record<string, { source: string; lines: number[] }> = {
	"web-ui/src/utils/format-compact-elapsed.test.ts": {
		source: "8be249b586590a98e5b1962fa80fbdab05299a0da58e73b5fa2635b641cfbaae",
		lines: [14, 15, 16, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29],
	},
	"web-ui/src/utils/format-line-change-count-with-thousands-suffix.test.ts": {
		source: "7fb0a40d6217b4466f4097edae74ae56361680aed21bb1a16d62b26c8b032516",
		lines: [23],
	},
	"test/runtime/notification-speech-technical-text-to-spoken-form.test.ts": {
		source: "3c87a1a84b87ea3ba3f793797c7c54ea648d462e128ec53e8b9afcf8174f1941",
		lines: [69, 81, 89, 90, 94, 99, 107, 113, 114, 115, 117],
	},
};

export function isReviewedPresentationAssertion(file: string, source: string, line: number) {
	const reviewed = reviewedAssertions[file];
	return isReviewedPresentationTest(file) && reviewed?.source === source && reviewed.lines.includes(line);
}
