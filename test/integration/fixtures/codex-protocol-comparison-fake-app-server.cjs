#!/usr/bin/env node
// 只提供本测试的 Unix WebSocket 与确定性事件，不调用模型或 shell。
const http = require("node:http");
const { WebSocketServer } = require(process.env.KANBAN_COMPARISON_TEST_WS_MODULE_PATH);
const server = http.createServer();
const sockets = new WebSocketServer({ server });
const socketPath = process.argv[process.argv.indexOf("--listen") + 1].replace("unix://", "");
sockets.on("connection", (socket) => {
	let currentTurnId = null;
 let mode="plan";
	let nativeSessionId = "native-test-thread";
	let forkCreated = false;
	let failAfterClaim = 0;
	socket.on("message", (bytes) => {
		const request = JSON.parse(bytes.toString());
		if (request.id === "permission" && !request.method) {
 socket.send(JSON.stringify({method:"item/agentMessage/delta",params:{threadId:nativeSessionId,itemId:"approval-result",delta:request.result?.decision??"missing"}}));
 socket.send(JSON.stringify({method:"turn/completed",params:{threadId:nativeSessionId,turn:{id:currentTurnId,status:"completed"}}}));
 return;
}
if (request.id === "q1" && !request.method) {
 const answers=request.result?.answers;
 const ok=answers?.target?.answers?.[0]==="测试项目" && answers?.actions?.answers?.join(",")==="编译,测试";
 socket.send(JSON.stringify({method:"item/agentMessage/delta",params:{threadId:nativeSessionId,itemId:"question-result",delta:ok?"答案匹配":"不匹配"}}));
 socket.send(JSON.stringify({method:"turn/completed",params:{threadId:nativeSessionId,turn:{id:currentTurnId,status:"completed"}}}));
 return;
}
if (!request.method || request.id === undefined) return;
		const reply = (result) => socket.send(JSON.stringify({ id: request.id, result }));
		const notify = (method, params) => socket.send(JSON.stringify({ method, params: { threadId: nativeSessionId, ...params } }));
		if (request.method === "initialize") reply({});
		else if(request.method==="config/read")reply({config:{model_provider:"openai",chatgpt_base_url:"https://chatgpt.com/backend-api/"}});
		else if (request.method === "account/read") {
			if (failAfterClaim > 0 && --failAfterClaim === 0) reply({ account: null });
			else reply({account:{type:"chatgpt",planType:"plus"},userId:"user",workspaceRouting:{backendOrigin:"https://chatgpt.com",chatgptAccountId:"workspace"}});
		}
else if (request.method === "thread/list") reply({ data: [{ id: "native-test-thread", forkedFromId: null, cwd: process.cwd() }, ...(forkCreated ? [{ id: "forked-test-thread", forkedFromId: "native-test-thread", cwd: process.cwd(), path: `${process.cwd()}/forked.jsonl` }] : [])], nextCursor: null });
		else if (request.method === "thread/read") reply({ thread: { id: request.params.threadId, forkedFromId: request.params.threadId === "forked-test-thread" ? "native-test-thread" : null, cwd: process.cwd(), path: `${process.cwd()}/forked.jsonl` } });
		else if (request.method==="thread/settings/update") {
 if (process.env.KANBAN_TEST_MODE_MISMATCH!=="1")mode=request.params.collaborationMode.mode;
 reply({});
 }else if (["thread/start", "thread/resume"].includes(request.method)) {
			nativeSessionId = request.params.threadId ?? "native-test-thread";
			reply({ thread: { id: nativeSessionId, cwd: process.cwd(),status:{type:"idle"} },collaborationMode:{mode},reasoningEffort:null,model: "fixture-model",modelProvider:"openai",approvalPolicy:"on-request",approvalsReviewer:"user",sandbox:{type:process.env.KANBAN_COMPARISON_TEST_BAD_SANDBOX?"dangerFullAccess":"readOnly"} });
		}
		else if (request.method === "thread/turns/list") {
			const history = [{ id: process.env.KANBAN_COMPARISON_TEST_RECEIPT ? "new-test-turn":"historical-turn", status: "completed", items: [{ id: "historical-user", type: "userMessage",clientId:process.env.KANBAN_COMPARISON_TEST_RECEIPT, content: [{ type: "text", text: "历史输入" }] }, { id: "historical-assistant", type: "agentMessage", text: "历史输出" }] }];
			if (process.env.KANBAN_COMPARISON_TEST_QUESTION_PREFIX === "1") {
				history.unshift({ id: "first-turn", status: "completed", items: [{ id: "old-output", type: "agentMessage", text: "前一轮" }] });
			}
			if (process.env.KANBAN_COMPARISON_TEST_FORK_PREFIX_INVALID === "1") {
				if (request.params.threadId === "forked-test-thread") history[0].id = "unexpected-prefix";
				else history.push({ id: "removed-boundary-turn", status: "completed", items: [] });
			}
			if (process.env.KANBAN_TEST_PLAN_HISTORY) {
 history[0].id="new-test-turn";
 history[0].items.push({id:"plan-item",type:"plan",text:process.env.KANBAN_TEST_PLAN_HISTORY});
 }
 if (process.env.KANBAN_COMPARISON_TEST_FORK_PREFIX_VALID === "1" && request.params.threadId !== "forked-test-thread") history.push({ id: "removed-boundary-turn", status: "completed", items: [] });
			if (process.env.KANBAN_COMPARISON_TEST_FOREIGN_TURN === "1")
				history.push({ id: "foreign-turn", status: "completed", items: [] });
			reply({ data: history, nextCursor: null });
		} else if (request.method === "thread/loaded/list") reply({ data: [...new Set([nativeSessionId, ...((forkCreated && process.env.KANBAN_COMPARISON_TEST_FORK_RESULT_WITHHELD !== "1") || process.env.KANBAN_COMPARISON_TEST_DISCOVER_EXISTING_FORK === "1" ? ["forked-test-thread"] : [])])], nextCursor: null });
		else if (request.method === "thread/fork") {
			forkCreated = true;
			if (process.env.KANBAN_COMPARISON_TEST_FORK_RESPONSE_LOST === "1") socket.send(JSON.stringify({ id: request.id, error: { message: "模拟 fork 已创建但响应丢失" } }));
			else reply({ thread: { id: "forked-test-thread", cwd: process.cwd(), path: `${process.cwd()}/forked.jsonl` } });
		}
		else if (request.method === "turn/start") {
			currentTurnId = "new-test-turn";
if(request.params.input[0]?.text==="refuse"){socket.send(JSON.stringify({id:request.id,error:{message:"refused"}}));return;}
if(request.params.input[0]?.text==="early"){
 notify("turn/completed",{turn:{id:"prior",status:"failed"}});
 notify("turn/completed",{turn:{id:currentTurnId,status:"completed"}});
 reply({turn:{id:currentTurnId}});
 return;
}
			if (request.params.input[0]?.text?.endsWith("invalid_turn_start_response")) { reply({ turn: { id: 3 } }); return; }
			reply({ turn: { id: currentTurnId } });
			const text = request.params.input[0]?.text;
			if (text?.endsWith("native_unsupported") || text === "ambiguous_labels") {
				const question = text === "ambiguous_labels"
					? { id: "q", question: "选择", options: [{label: " A "}, {label: "A"}] }
					: { id: "q", question: "secret", isSecret: true };
				socket.send(JSON.stringify({
					id: "secret", method: "item/tool/requestUserInput",
					params: { threadId: nativeSessionId, turnId: currentTurnId, questions: [question] },
				}));
				return;
			}
			if (text === "native_files" || text === "unknown_files") {
				notify("item/completed", { item: { type: "reasoning", id: "r1", summary: ["完整摘要"] } });
				notify("item/reasoning/summaryTextDelta", { itemId: "r2", delta: "流式摘要" });
				notify("item/completed", { item: { type: "reasoning", id: "r2", summary: ["流式摘要"] } });
				notify("item/started", { item: { type: "fileChange", id: "edit1", changes: [
					{ path: "src/example.ts", kind: { type: "update" }, diff: "-old\n+new" },
				] } });
				socket.send(JSON.stringify({
					id: "permission",
					method: "item/fileChange/requestApproval",
					params: { threadId: nativeSessionId, turnId: currentTurnId, itemId: text === "native_files" ? "edit1" : "missing" },
				}));
				return;
			}
if(text?.endsWith("native_interrupt_test")) return;
if(text?.endsWith("native_failed_test")){
notify("turn/completed",{turn:{id:currentTurnId,status:"failed"}});
return;
}
if(text==="permission" || text?.endsWith("permission_success") || text?.endsWith("permission_failure")){
 if (text.endsWith("permission_failure")) failAfterClaim = 2;
 socket.send(JSON.stringify({id:"permission",method:"item/commandExecution/requestApproval",params:{threadId:nativeSessionId,turnId:currentTurnId,command:"pwd",availableDecisions:["accept","decline"]}}));
 return;
}
if(text?.endsWith("multi_plan")){
 for(const [itemId,text] of [["p1","第一段"],["p2","第二段"]]){
 notify("item/plan/delta",{turnId:currentTurnId,itemId,delta:text[0]});
 notify("item/completed",{turnId:currentTurnId,item:{id:itemId,type:"plan",text}});
 }
 notify("turn/completed",{turn:{id:currentTurnId,status:"completed"}});
 return;
}
if(text?.endsWith("plan") && text!=="not_a_plan"){
 notify("item/plan/delta",{turnId:currentTurnId,itemId:"plan-item",delta:"先"});
 notify("item/completed",{turnId:text==="foreign_plan"?"old-turn":currentTurnId,item:{id:"plan-item",type:"plan",text:"先检查"}});
 notify("turn/completed",{turn:{id:currentTurnId,status:"completed"}});
 return;
}
			notify("item/started", { item: { id: "native-user-item", type: "userMessage", content: [{ type: "text", text }] } });
			if (text?.endsWith("native_questions")){
 socket.send(JSON.stringify({id:"q1",method:"item/tool/requestUserInput",params:{threadId:nativeSessionId,turnId:currentTurnId,questions:[{id:"target",question:"目标",options:null},{id:"actions",question:"选择",multiSelect:true,options:[{label:" 编译 "},{label:"测试"}]}]}}));
 return;
}
if (text !== "wait_for_interrupt") {
				notify("item/agentMessage/delta", { itemId: "assistant-item", delta: "中文完整输出" });
				notify("turn/completed", { turn: { id: currentTurnId, status: "completed" } });
			}
		} else if (request.method === "turn/interrupt") {
			reply({}); notify("turn/completed", { turn: { id: currentTurnId, status: "interrupted" } });
		} else socket.send(JSON.stringify({ id: request.id, error: { message: "测试不支持该方法" } }));
	});
});
// 发布套接字路径时已经完成 listen，避免测试宿主在 bind 与 listen 间抢连。
server.listen(socketPath + ".tmp", () => require("node:fs").renameSync(socketPath + ".tmp",socketPath));
