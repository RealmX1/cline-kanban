// 直接运行检测命令时也要保护整个主进程，包括加载项目依赖的阶段。
import { reserveDependencies } from "./dependency-gate.mjs";

const release = await reserveDependencies("read");
process.once("exit", release);
