import {test} from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,mkdir,writeFile,rm,readFile} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {DeskService} from "../backend/service.mjs";
import {changes,eventsSince,handle,watch} from "../backend/studio/bridge.mjs";
import {ref,snapshot} from "../backend/studio/view.mjs";

async function fixture(t) {
  const home=await mkdtemp(join(tmpdir(),"loop-studio-"));
  t.after(()=>rm(home,{recursive:true,force:true}));
  const put=(file,value)=>writeFile(join(home,file),JSON.stringify(value));
  const rules={timezone:"Asia/Shanghai",sources:{local:{name:"本机"}},channels:{},
    agents:{local:{worker:"fake",name:"本机计划",use:"dsh",command:["preserve"]}},
    rules:[{name:"internal",displayName:"周报",to:"local",when:{cron:"0 9 * * *"},prompt:"不能显示完整任务原文",cwd:home}]};
  const state={seq:52,lines:[{name:"internal",paused:null,totals:{}}],runs:[],cards:[],recentCards:[]};
  const platform={workflows:[],agents:[{id:"garden",name:"模拟智能体",enabled:true,callable:true},
    {id:"other",name:"离线智能体",enabled:false,callable:true}]};
  await mkdir(join(home,"desk"));
  await put("config.json",{url:"http://127.0.0.1:1234",owner:"test-only-local",worker:{name:"fake"}});
  await put("rules.json",rules);
  await put("desk/platform.json",platform);
  const calls=[];
  const desk=new DeskService({home,root:join(import.meta.dirname,"..","core"),
    fetch:async (url,opts)=>{
      if(url.pathname==="/v1/state")return Response.json(state);
      assert.equal(opts.method,"POST");
      calls.push(url.pathname);
      return Response.json(url.pathname.endsWith("/run")?{run:17}:{changed:true});
    }});
  const task=ref("t","internal"),agent=ref("a","garden");
  const read=(view,args={})=>handle(desk,{name:"autoloop_query",args:{view,...args}});
  const apply=async(name,args,root)=>{
    const req={name,args,root};
    const preview=await handle(desk,req);
    assert.equal(preview.status,"preview",JSON.stringify(preview));
    return handle(desk,{...req,stamp:preview.stamp});
  };
  const run=(status="done",id=15)=>({id,rule:"internal",state:status,createdAt:"2025-05-09T12:30:00Z"});
  return {desk,home,put,rules,platform,state,calls,agent,task,run,apply,read};
}

test("query returns visible tasks and workflow outcomes, omitting tests, private fields and raw output",async t=>{
  const f=await fixture(t);
  f.rules.agents.hidden={use:"desk-flow",command:["--workflow","ignored","--test-id","testing"]};
  f.rules.rules.push({name:"test",to:"hidden",when:{}},{name:"remote",to:"local",when:{source:"feishu"}});
  await f.put("rules.json",f.rules);
  f.state.lines[0].totals={running:2,queued:1};
  f.state.runs=[{...f.run(),summary:"password hidden"},f.run("queued",13),f.run("done",14),
    {...f.run("claimed",10),rule:"test"}];
  f.state.cards=[{id:1,kind:"notice",rule:"internal"}];
  f.state.hasMore=true;f.state.nextBefore=10;
  const folder=join(f.home,"desk/runs/fifteen");
  await mkdir(folder,{recursive:true});
  const raw={id:"fifteen",status:"done",autoloopRun:15,summary:"完成部分项目",state:{workflow_outcome:"incomplete"}};
  await f.put("desk/runs/fifteen/run.json",raw);
  const current=await f.read("current");
  assert.equal(current.items.length,1);
  assert.equal(current.counts.running,2);
  assert.equal(current.counts.waiting,0);
  assert.equal(current.items[0].latest.status,"incomplete");
  assert.equal(current.items[0].schedule.time,"09:00");
  const history=await f.read("history");
  assert.deepEqual(history.items.map(r=>r.run),[15,14,13]);
  assert.equal(history.nextBefore,10);
  assert.doesNotMatch(JSON.stringify([current,history]),/password|hidden|完整任务原文|internal|studio-|preserve/);
  assert.deepEqual(JSON.parse(await readFile(join(folder,"run.json"))),raw);
  assert.equal((await f.read("options")).agents.length,1);
  assert.deepEqual(f.calls,[]);
});

test("fresh requests never cancel a running, paused or approval-blocked turn",async t=>{
  const f=await fixture(t),args={task:f.task,action:"run"},req={name:"autoloop_control",args};
  f.state.runs=[f.run("claimed")];
  assert.equal((await handle(f.desk,req)).status,"busy");
  f.state.runs=[f.run()];
  f.state.cards=[{id:1,rule:"internal",kind:"ask"}];
  assert.equal((await handle(f.desk,req)).status,"busy");
  f.state.cards=[];
  f.state.lines[0].paused={since:"2026"};
  assert.equal((await handle(f.desk,req)).reason,"paused");
  assert.equal((await f.apply(req.name,{...args,action:"resume"})).status,"ok");
  f.state.lines[0].paused=null;
  assert.equal((await f.apply(req.name,{...args,action:"pause"})).paused,true);
  const p=await handle(f.desk,req);
  f.state.runs=[f.run("done",16)];
  assert.equal((await handle(f.desk,{...req,stamp:p.stamp})).status,"conflict");
  const rerun={...args,action:"rerun",run:15};
  assert.equal((await handle(f.desk,{name:req.name,args:rerun})).reason,"newer_run");
  assert.equal((await f.apply(req.name,{...rerun,run:16})).run,17);
  assert.deepEqual(f.calls,["/v1/rules/internal/resume","/v1/rules/internal/pause","/v1/rules/internal/run"]);
});

test("changing a schedule preserves every unrelated rule and agent field, an outdated confirmation fails",async t=>{
  const f=await fixture(t),args={task:f.task,schedule:"daily",time:"08:00"};
  const req={name:"autoloop_task",args};
  const p=await handle(f.desk,req);
  assert.match(p.detail,/每天 08:00/);
  assert.equal((await handle(f.desk,{...req,args:{...args,time:"09:31"},stamp:p.stamp})).status,"conflict");
  f.rules.rules[0].prompt="临时变更";
  await f.put("rules.json",f.rules);
  assert.equal((await handle(f.desk,{...req,stamp:p.stamp})).status,"conflict");
  assert.equal((await f.apply(req.name,args)).status,"saved");
  f.rules.rules[0].when={cron:"0 8 * * *"};
  assert.deepEqual((await f.desk.configuration()).rules,f.rules);
  assert.equal((await handle(f.desk,{...req,args:{...args,time:"32:45"}})).status,"invalid");
  assert.deepEqual(f.calls,[]);
});

test("the existing workflow publisher accepts a reviewed template and an edit to one specific agent step",async t=>{
  const f=await fixture(t);
  const action="autoloop_workflow";
  const template={name:"样例检查",agent:f.agent,preset:"review",instruction:"检查输入中的错误",reviewInstruction:"独立复查遗漏"};
  const created=await f.apply(action,template);
  assert.equal(created.status,"saved");
  const {steps}=await f.read("workflow",{workflow:created.workflow});
  assert.equal(steps.length,2);
  const before=(await f.desk.platform.read()).workflows[0].draft;
  const edited=await f.apply(action,{workflow:created.workflow,step:steps[1].step,instruction:"仅复查单位和日期"});
  assert.equal(edited.status,"saved");
  const after=(await f.desk.platform.read()).workflows[0].published;
  assert.deepEqual(after.nodes[0],before.nodes[0]);
  assert.match(after.nodes[1].prompt,/复查单位/);
  assert.ok(after.nodes[1].prompt.includes("{{output}}"));
  const task=await f.apply("autoloop_task",{workflow:created.workflow,name:"样例检查任务",project:"示例工程",prompt:"检查当前文本"},f.home);
  assert.equal(task.status,"saved");
  assert.equal((await f.read("tasks")).items.length,2);
  assert.deepEqual(f.calls,[]);
});

test("arbitrary commands, unknown targets, test inputs, credential strings and unsupported fields are rejected",async t=>{
  const f=await fixture(t);
  for(const [name,args] of [
    ["autoloop_query",{view:"history",before:-1}],["autoloop_control",{action:"stop",task:f.task}],
    ["autoloop_task",{task:f.task,cwd:"X"}],["autoloop_task",{name:"注入",project:"测试",workflow:"auto",prompt:"password abc"}],
    ["autoloop_workflow",{name:"危险样例",agent:f.agent,instruction:"写文档",code:"print()"}],
    ["autoloop_workflow",{workflow:"missing",name:"名称"}],["autoloop_control",{task:"test",action:"resume"}]
  ])assert.ok(["invalid","denied","not_found"].includes((await handle(f.desk,{name,args})).status),name);
  assert.deepEqual(f.calls,[]);
});

test("stream frames tolerate split UTF-8, ignore heartbeats and do not replay older facts",async()=>{
  const line=(seq,table)=>"id: "+seq+"\nevent: fact\ndata: "+JSON.stringify({seq,changes:[{table,key:"运行"}]})+"\n\n";
  const bytes=Buffer.from(line(1,"cards")+line(2,"seen")+line(3,"runs")+line(3,"runs")+line(4,"cards"));
  const values=[];
  for await(const seq of changes([...bytes].map(b=>Uint8Array.of(b)),1))values.push(seq);
  assert.deepEqual(values,[3,4]);
});

test("watch starts from current position, distinguishes waiting from success and emits once",async t=>{
  const f=await fixture(t);
  f.state.runs=[f.run()];
  const old=f.desk.fetch,events=[];
  const signal=new AbortController();
  const flow=async function*(){
    for(const [id,status] of [[16,"claimed"],[16,"done"],[16,"done"],[17,"failed"],[18,"done"]]){
      f.state.seq++;
      f.state.runs=[{...f.run(status,id),error:status==="failed"?"internal details":undefined}];
      f.state.cards=id===16 && status==="done"?[{kind:"ask",id:202,rule:"internal"}]:[];
      yield Buffer.from("data: "+JSON.stringify({seq:f.state.seq,changes:[{table:"runs"}]})+"\n\n");
    }
  };
  f.desk.fetch=async(url,init)=>{
    if(url.pathname!=="/v1/stream")return old(url,init);
    assert.equal(url.search,"?after=51");
    return {ok:true,headers:new Headers({"content-type":"text/event-stream"}),body:flow()};
  };
  await watch(f.desk,signal.signal,msg=>events.push(msg));
  assert.equal(events.shift().status,"ready");
  assert.deepEqual(events.map(m=>[m.event.run,m.event.state]),[[16,"waiting"],[17,"failed"],[18,"done"]]);
  assert.doesNotMatch(JSON.stringify(events),/internal|prompt|test-only-local|summary/);
});

test("a hidden result stays hidden, and a partially completed workflow sends one distinct notice",async t=>{
  const f=await fixture(t);
  const a=f.run("done",71);
  f.state.runs=[a];
  const first=eventsSince(null,await snapshot(f.desk));
  const b=f.run("done",72);
  f.state.runs=[b,a];
  await f.put("desk/history.json",{version:1,workflow:[],native:[a.id+":"+a.createdAt]});
  await mkdir(join(f.home,"desk/runs/partial"),{recursive:true});
  await f.put("desk/runs/partial/run.json",{id:"partial",autoloopRun:72,status:"done",state:{workflow_outcome:"incomplete"}});
  const next=eventsSince(first.current,await snapshot(f.desk));
  assert.deepEqual(next.events.map(x=>x.state),["incomplete"]);
  assert.deepEqual((await f.read("history")).items.map(x=>x.run),[72]);
});

test("retry backoff is counted once and an exhausted run exposes the sanitized cause",async t=>{
  const f=await fixture(t);
  f.state.lines[0].totals={running:1,queued:3,retrying:2};
  f.state.runs=[{...f.run("queued",91),attempts:1,error:"上次超时"},{...f.run("cancelled",90),attempts:10,error:"缺少输入"},
    {...f.run("cancelled",89),attempts:0}];
  const current=await f.read("current");
  assert.deepEqual(current.counts,{running:1,queued:1,retrying:2,waiting:0,unknown:0});
  const rows=(await f.read("history")).items;
  assert.deepEqual(rows.map(r=>r.status),["retrying","failed","cancelled"]);
  assert.equal(rows[1].reason,"缺少输入");
});

test("when a workflow has an unpublished draft no automatic edit can publish it",async t=>{
  const f=await fixture(t);
  const created=await f.apply("autoloop_workflow",{agent:f.agent,name:"审核示例",instruction:"整理输入",preset:"approval"});
  const data=JSON.parse(await readFile(join(f.home,"desk/platform.json"),"utf8"));
  data.workflows[0].draft.nodes[0].prompt="尚未发布的新文本";
  await f.put("desk/platform.json",data);
  const result=await handle(f.desk,{name:"autoloop_workflow",args:{workflow:created.workflow,name:"改名"}});
  assert.equal(result.status,"denied");
  assert.equal(result.reason,"draft");
  assert.deepEqual(JSON.parse(await readFile(join(f.home,"desk/platform.json"),"utf8")),data);
});

test("deleted workflow details cannot leak and older completions entering the page are not announced",async t=>{
  const f=await fixture(t);
  f.state.runs=[f.run("done",52)];
  await mkdir(join(f.home,"desk/runs/item"),{recursive:true});
  const r={id:"item",createdAt:"2026-04-03T12:00:00Z",autoloopRun:52,status:"done",summary:"旧结果"};
  await f.put("desk/runs/item/run.json",r);
  await f.put("desk/history.json",{version:1,workflow:[r.id+":"+r.createdAt],native:[]});
  const start=eventsSince(null,await snapshot(f.desk));
  assert.doesNotMatch(JSON.stringify(await f.read("history")),/旧结果/);
  f.state.runs.unshift(f.run("done",49));
  assert.deepEqual(eventsSince(start.current,await snapshot(f.desk)).events,[]);
});
