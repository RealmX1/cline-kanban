// 登记契约结构指纹：
//   node --import tsx test/versioned-contracts/record-versioned-contract-shapes.ts
//   node --import tsx test/versioned-contracts/record-versioned-contract-shapes.ts \
//     --compatible <契约标识> --reason "<为什么旧版本仍能读写新结构>"
// 契约标识是 `<文件>#<版本常量名>`，守卫报错时会给出。
// 升过版本或新登记的契约直接写入；结构变了而版本没升的，逐个用 --compatible 写明理由，没写理由的保留旧记录并以非零退出。

import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
	getVersionedContractId,
	VERSIONED_CONTRACT_SHAPES_FILE,
	VERSIONED_CONTRACTS,
} from "./versioned-contract-registry";
import {
	computeContractShape,
	readRecordedContractShapes,
	updateRecordedContractShapes,
} from "./versioned-contract-shape";

const repositoryRoot = resolve(import.meta.dirname, "../..");
const { values } = parseArgs({ options: { compatible: { type: "string" }, reason: { type: "string" } } });
const reason = values.reason?.trim();
if (Boolean(values.compatible) !== Boolean(reason)) throw new Error("--compatible 与 --reason 必须同时给出。");

const result = updateRecordedContractShapes({
	current: Object.fromEntries(
		VERSIONED_CONTRACTS.map((contract) => [
			getVersionedContractId(contract),
			computeContractShape(contract, (file) => readFileSync(join(repositoryRoot, file), "utf8")),
		]),
	),
	recorded: readRecordedContractShapes(repositoryRoot),
	compatibleChange: values.compatible && reason ? { contractId: values.compatible, reason } : null,
});
writeFileSync(join(repositoryRoot, VERSIONED_CONTRACT_SHAPES_FILE), `${JSON.stringify(result.next, null, "\t")}\n`);
process.stdout.write(`已登记 ${Object.keys(result.next).length} 个契约的结构指纹。\n`);
if (result.refused.length > 0) {
	process.stderr.write(
		`以下契约未更新：结构变了但版本没升，或版本被调低。\n${result.refused.map((id) => `- ${id}`).join("\n")}\n请升版本常量；确认旧版本仍能读写时，用 --compatible <契约标识> --reason "<理由>" 逐个登记。\n`,
	);
	process.exitCode = 1;
}
