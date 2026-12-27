// Local parent/child protocol only. There is no listening socket, inbound
// device access, arbitrary path to the installation, or user-provided URL.
import {readFile} from "node:fs/promises";
import {join,resolve} from "node:path";
import {DeskService} from "../service.mjs";
import {flowReader,only,query,reject,snapshot} from "./view.mjs";
import {prepare} from "./changes.mjs";

const names=new Set(["autoloop_query","autoloop_task","autoloop_workflow","autoloop_control"]);
const failures=new Set(["invalid","not_found","conflict","denied","offline","busy","unavailable"]);
export async function handle(desk,request) {
  let committing=false;
  try {
    if(!only(request,["name","args","root","stamp"]) || !names.has(request.name))reject();
    const {name,args,root,stamp}=request;
    const read=name==="autoloop_query";
    if(args?.before!==undefined && (!read || args.view!=="history" || !Number.isSafeInteger(args.before) || args.before<=0))reject();
    if(read && (root!==undefined || stamp!==undefined))reject();
    const data=await snapshot(desk,{before:args?.before});
    if(read)return query(data,args);
    const plan=await prepare(desk,data,name,args,root);
    if(stamp===undefined)return {status:"preview",stamp:plan.stamp,title:plan.title,detail:plan.detail};
    if(stamp!==plan.stamp)return {status:"conflict"};
    committing=true;
    return await plan.commit();
  }catch(error) {
    if(failures.has(error.status))return {status:error.status,...(error.reason && {reason:error.reason})};
    return {status:committing?"uncertain":"unavailable"};
  }
}

const outcomes=new Set(["done","failed","incomplete","waiting"]);
export function eventsSince(previous,data) {
  const current=new Map(),events=[];
  // Rows that re-enter a page after a deletion are not new completions.
  const watermark=previous?.get("lastRun")??0;
  let newest=watermark;
  for(const run of data.state.runs)newest=Math.max(newest,run.id);
  current.set("lastRun",newest);
  for(const e of data.entries) {
    for(const r of e.runs) {
      const key=e.task+"/"+r.run+"/"+r.created;
      const waiting=r.run===e.info.latest?.run && e.waiting.length>0;
      const state=waiting?"waiting":r.status;
      const version=state==="waiting"?state+"/"+(e.waiting[0]?.id??""):state;
      current.set(key,version);
      if(!previous || !outcomes.has(state) || previous.get(key)===version ||
          !previous.has(key) && r.run<=watermark ||
          state==="waiting" && previous.get(key)?.startsWith("waiting/"))continue;
      events.push({task:e.task,name:e.info.name,run:r.run,state});
    }
  }
  return {current,events};
}

// The scheduler is authoritative. Ignore heartbeats, tolerate fragmented
// frames and refetch the same read-only view after a relevant fact.
export async function* changes(body,after) {
  let buffer="";
  const utf8=new TextDecoder();
  for await(const bytes of body) {
    buffer+=utf8.decode(bytes,{stream:true});
    if(buffer.length>8*1024*1024)throw Error("stream");
    let end;
    while((end=buffer.indexOf("\n"))!==-1) {
      const line=buffer.slice(0,end).trimEnd();
      buffer=buffer.slice(end+1);
      if(!line.startsWith("data:"))continue;
      const fact=JSON.parse(line.slice(5));
      if(!Number.isSafeInteger(fact.seq) || fact.seq<=after)continue;
      after=fact.seq;
      if(fact.changes?.some(c=>["runs","cards"].includes(c.table)))yield after;
    }
  }
}
export async function watch(desk,signal,send) {
  const config=JSON.parse(await readFile(join(desk.home,"config.json"),"utf8"));
  const url=new URL(config.url);
  if(url.protocol!=="http:" || !["127.0.0.1","localhost","[::1]"].includes(url.hostname) ||
      url.username || url.password || !config.owner)reject("denied");
  const flows=flowReader(join(desk.platform.directory,"runs"));
  const first=await snapshot(desk,{flows});
  let after=first.state.seq,previous=eventsSince(null,first).current;
  // The local HTTP server flushes its headers with the first fact. Ask
  // for one prior fact to warm up an idle connection. changes() ignores it.
  if(!after)send({status:"ready"});
  const start=await desk.fetch(new URL("/v1/stream?after="+Math.max(0,after-1),url),{
    headers:{Authorization:"Bearer "+config.owner,Accept:"text/event-stream"},redirect:"error",signal
  });
  if(!start.ok || !start.headers.get("content-type")?.startsWith("text/event-stream"))throw Error("offline");
  if(after)send({status:"ready"});
  for await(const seq of changes(start.body,after)) {
    if(signal.aborted)return;
    if(seq<=after)continue;
    const data=await snapshot(desk,{flows});
    const {events,current}=eventsSince(previous,data);
    previous=current;
    after=data.state.seq;
    for(const event of events)if(!signal.aborted)send({status:"event",event});
  }
}

function installed() {
  const root=resolve(import.meta.dirname,"../../../..");
  return new DeskService({home:join(root,"Data"),root:join(root,"resources/core"),
    node:join(root,"resources/node/node.exe"),python:join(root,"resources/python/python.exe")});
}
if(import.meta.main) {
  const send=value=>process.stdout.write(JSON.stringify(value)+"\n");
  const input=process.stdin;
  let received=false,buffer="";
  const cancel=new AbortController();
  input.setEncoding("utf8");
  input.on("end",()=>cancel.abort());
  process.stdout.on("error",()=>cancel.abort());
  input.on("data",async chunk=>{
    try {
      if(received || (buffer+=chunk).length>16000)throw Error("input");
      if(!buffer.includes("\n"))return;
      received=true;
      const request=JSON.parse(buffer);
      const desk=installed();
      if(request?.watch===true && only(request,["watch"])) {
        await watch(desk,cancel.signal,send);
        cancel.abort();
      } else send(await handle(desk,request));
    } catch {if(!cancel.signal.aborted)send({status:"unavailable"});}
    finally {if(received)input.destroy();}
  });
}
