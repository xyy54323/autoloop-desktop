// Real local queue and workflow runner, isolated data and a synthetic
// no-network workflow. No actual device, personal agent or user rule.
import {execFile,spawn} from "node:child_process";
import {promisify} from "node:util";
import {once} from "node:events";
import {createServer} from "node:net";
import {tmpdir} from "node:os";
import {dirname,join,resolve} from "node:path";
import {mkdtemp,readFile,realpath,rm,writeFile} from "node:fs/promises";
import {setTimeout as delay} from "node:timers/promises";
import assert from "node:assert/strict";
import {DeskService} from "../backend/service.mjs";
import {handle,watch} from "../backend/studio/bridge.mjs";
import {createWorkflow} from "../shared/workflows.mjs";

const exec=promisify(execFile),parent=await realpath(tmpdir()),home=await mkdtemp(join(parent,"studio-loop-e2e-"));
const core=resolve(import.meta.dirname,"../core"),cli=join(core,"bin/agent-autoloop.ts");
const env={...process.env,AGENT_AUTOLOOP_HOME:home,NO_COLOR:"1"};
const desk=new DeskService({home,root:core,node:process.execPath});
const stream=new AbortController(),events=[];
let child,watcher;
const read=(view,options={})=>handle(desk,{name:"autoloop_query",args:{view,...options}});
async function send(name,args,root) {
  const plan={name,args,root};
  const draft=await handle(desk,plan);
  assert.equal(draft.status,"preview",JSON.stringify([name,draft.status,draft.reason]));
  return handle(desk,{...plan,stamp:draft.stamp});
}
async function until(fn,description) {
  const end=Date.now()+45000;
  do {
    const v=await fn();
    if(v)return v;
    await delay(180);
  }while(Date.now()<end);
  throw Error("Timeout: "+description);
}
try {
  const probe=createServer();
  probe.listen(0,"127.0.0.1");await once(probe,"listening");
  const {port}=probe.address();
  await new Promise(done=>probe.close(done));
  await exec(process.execPath,[cli,"init","--command","node --version","--no-service","--port",String(port)],
    {env,windowsHide:true,timeout:30000});
  for(const file of ["config","rules"]) {
    const path=join(home,file+".json"),data=JSON.parse(await readFile(path,"utf8"));
    data.channels={};
    if(file==="rules")data.rules=[];
    await writeFile(path,JSON.stringify(data));
  }
  const flow=createWorkflow("","code");
  flow.name="本机工具验收";
  flow.nodes[0].code='return {"output":"样例通过"}';
  await desk.saveWorkflow({workflow:flow,publish:true});
  child=spawn(process.execPath,[cli,"up"],{env,windowsHide:true,stdio:"ignore"});
  await until(async()=>(await read("tasks")).status==="ok","queue");
  const {workflows}=await read("options");
  const saved=await send("autoloop_task",{name:"临时样例",project:"示例项目",workflow:workflows[0].workflow,prompt:"检查一条样例"},home);
  assert.equal(saved.status,"saved");
  const task=saved.task;
  await until(async()=>(await read("tasks",{task})).items?.[0]?.loaded,"load");
  const control=(action,args={})=>send("autoloop_control",{task,action,...args});
  assert.equal((await control("pause")).paused,true);
  assert.equal((await read("tasks",{task})).items[0].paused,true);
  assert.equal((await handle(desk,{name:"autoloop_control",args:{task,action:"run"}})).status,"denied");
  assert.equal((await control("resume")).paused,false);
  watcher=watch(desk,stream.signal,m=>events.push(m)).catch(()=>{if(!stream.signal.aborted)events.push({status:"error"});});
  await until(()=>events.some(m=>m.status==="ready"),"watcher");
  let last;
  for(const action of ["run","rerun"]) {
    const result=await control(action,last?{run:last}:{});
    assert.equal(result.status,"accepted");
    assert.ok(result.run>0 && result.run!==last);
    last=result.run;
    await until(()=>events.some(m=>m.event?.run===last),"completion");
    const done=events.filter(m=>m.event?.run===last);
    assert.deepEqual(done.map(m=>m.event.state),["done"]);
    const latest=(await read("history",{task})).items[0];
    assert.equal(latest.run,last);
    assert.equal(latest.status,"done");
    assert.match(latest.summary,/样例通过/);
  }
  assert.equal(events.some(m=>m.status==="error"),false);
  assert.deepEqual((await read("current")).items,[]);
  console.log("PASS Studio local queue, validated manual task, pause, resume, run, rerun, two fresh results and exactly two notifications");
}finally {
  stream.abort();
  await watcher;
  if(child?.pid && child.exitCode===null) {
    const stopped=once(child,"exit");
    if(process.platform==="win32")await exec(join(process.env.SystemRoot,"System32/taskkill.exe"),["/PID",String(child.pid),"/T","/F"],{windowsHide:true}).catch(()=>{});
    else child.kill("SIGTERM");
    await stopped;
  }
  assert.equal(dirname(home),parent);
  assert.equal(await realpath(home),home);
  await rm(home,{recursive:true,force:true,maxRetries:10,retryDelay:300});
}
