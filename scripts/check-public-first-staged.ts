import { inspectStagedPublication, PublicationCheckError } from "../src/cross-device-sync/publication-check";

async function main(): Promise<void> {
	try {
		await inspectStagedPublication(process.cwd());
	} catch (error) {
		if (error instanceof PublicationCheckError) {
			process.stderr.write(`${error.message}\n`);
			for (const item of error.diagnostics) {
				const loc = item.path ? `${item.path}${item.line ? `:${item.line}` : ""}` : item.field;
				const note = item.preexistingOnBase ? "（基线已有）" : "";
				process.stderr.write(`  - ${loc} [${item.ruleId}]${note}\n`);
			}
		} else {
			process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
		}
		process.exitCode = 1;
	}
}

void main();
