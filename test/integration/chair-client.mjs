// 隔离的旧宿主进程，凭证只经父进程管道传递，不写环境或命令行。
import {createInterface} from "node:readline";
const lines=createInterface({input:process.stdin});
let session;
for await (const line of lines){
 const request=JSON.parse(line);
 if(!session){session=request;continue;}
 const {procedure,input,workspace}=request;
 const headers={"content-type":"application/json",authorization:`Bearer ${session.token}`};
 if(session.grant)headers["x-kanban-chair-grant"]=session.grant;
 if(workspace)headers["x-kanban-workspace-id"]=workspace;
 const response=await fetch(`${session.origin}/api/trpc/${procedure}`,{method:"POST",headers,body:JSON.stringify(input),signal:AbortSignal.timeout(25000)});
 const reply=await response.json().catch(()=>null);
 process.stdout.write(JSON.stringify({status:response.status,data:reply?.result?.data,error:reply?.error?.message})+"\n");
}
