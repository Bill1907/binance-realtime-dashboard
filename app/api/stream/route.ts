import { openDatabase } from "@/src/db/open";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const encoder = new TextEncoder();

type Snapshot = { sequence: number; data: { collector: { phase: string; heartbeatAt: string | null; wsLastMessageAt: string | null }; symbols: Array<{ symbol: string; backfillCompletedAt: string | null; recovered: number }> } };
type Client = { controller: ReadableStreamDefaultController<Uint8Array>; phase: "bootstrapping"|"active"; closed: boolean; lastSequence: number; maxObservedSequence: number; pendingSequence: number|null; blockedAt: number|null };
const clients=new Set<Client>(); let poller:ReturnType<typeof setInterval>|undefined; let observedSequence=0; let lastHeartbeat=0;
const iso=(value:number|null)=>value==null?null:new Date(value).toISOString();
function logFailure(event:string,cause:unknown){ console.error(JSON.stringify({component:"next-sse",event,error:cause instanceof Error?cause.message.slice(0,160):"unknown"})); }
function openReader(){ return openDatabase({mode:"reader"}); }
function readSequence():number{ const database=openReader(); try { const row=database.sqlite.query("SELECT sequence FROM change_sequence WHERE id=1").get() as {sequence:number}|null; if(!row) throw new Error("missing change sequence singleton"); return row.sequence; } finally { database.close(); } }
function readSnapshot():Snapshot{ const database=openReader(); try { return database.sqlite.transaction(()=>{ const sequence=database.sqlite.query("SELECT sequence FROM change_sequence WHERE id=1").get() as {sequence:number}|null; const service=database.sqlite.query("SELECT phase,heartbeat_at,ws_last_message_at FROM collector_service_state WHERE id=1").get() as {phase:string;heartbeat_at:number|null;ws_last_message_at:number|null}|null; const symbols=database.sqlite.query("SELECT symbol,backfill_completed_at,recovered_count FROM collector_symbol_state ORDER BY symbol").all() as Array<{symbol:string;backfill_completed_at:number|null;recovered_count:number}>; if(!sequence||!service||symbols.length!==2) throw new Error("missing required singleton state"); return {sequence:sequence.sequence,data:{collector:{phase:service.phase,heartbeatAt:iso(service.heartbeat_at),wsLastMessageAt:iso(service.ws_last_message_at)},symbols:symbols.map(row=>({symbol:row.symbol,backfillCompletedAt:iso(row.backfill_completed_at),recovered:row.recovered_count}))}}; })(); } finally { database.close(); } }
function frame(type:string,data:Record<string,unknown>,id?:number){ return `${id===undefined?"":`id: ${id}\n`}event: ${type}\ndata: ${JSON.stringify({type,...data})}\n\n`; }
function remove(client:Client){ if(client.closed)return; client.closed=true; clients.delete(client); if(clients.size===0&&poller){clearInterval(poller);poller=undefined;} }
function bootstrapSend(client:Client,message:string):void{ if(client.closed)throw new Error("client closed"); client.controller.enqueue(encoder.encode(message)); }
function rawSend(client:Client,message:string):boolean{ if(client.closed)return false; try{ if((client.controller.desiredSize??1)<=0){client.blockedAt??=Date.now(); if(Date.now()-client.blockedAt>=5000){client.controller.close();remove(client);} return false;} client.blockedAt=null;client.controller.enqueue(encoder.encode(message));return true;}catch{remove(client);return false;} }
function queueUpdate(client:Client,sequence:number){ if(client.closed||sequence<=client.lastSequence)return; if(!rawSend(client,frame("update",{sequence},sequence))) client.pendingSequence=Math.max(client.pendingSequence??0,sequence); else {client.lastSequence=sequence;client.pendingSequence=null;} }
function publish(sequence:number){ observedSequence=Math.max(observedSequence,sequence); for(const client of clients){ if(client.phase==="bootstrapping"){client.maxObservedSequence=Math.max(client.maxObservedSequence,sequence);continue;} queueUpdate(client,sequence); } }
function tick(){ let sequence:number; try{sequence=readSequence();}catch(cause){logFailure("poll_failed",cause); for(const client of [...clients]){try{client.controller.error(new Error("stream unavailable"));}catch{} remove(client);} return;} if(sequence>observedSequence)publish(sequence); for(const client of clients) if(client.phase==="active"&&client.pendingSequence!==null) queueUpdate(client,client.pendingSequence); const now=Date.now(); if(now-lastHeartbeat>=15000){let delivered=true;for(const client of clients)if(!rawSend(client,`: heartbeat ${new Date(now).toISOString()}\n\n`))delivered=false;if(delivered)lastHeartbeat=now;} }
function startPoller(){if(poller)return;lastHeartbeat=Date.now();poller=setInterval(tick,500);}

export async function GET(request:Request){
  if(clients.size>=100)return Response.json({error:{code:"stream_capacity",message:"Too many stream clients"},asOf:new Date().toISOString()},{status:503,headers:{"cache-control":"no-store","content-type":"application/json; charset=utf-8","retry-after":"5"}});
  const suppliedId=request.headers.get("last-event-id"); let client:Client|undefined;
  const stream=new ReadableStream<Uint8Array>({
    start(controller){
      const joining:Client={controller,phase:"bootstrapping",closed:false,lastSequence:0,maxObservedSequence:observedSequence,pendingSequence:null,blockedAt:null}; client=joining;clients.add(joining);
      try{
        const snapshot=readSnapshot(); observedSequence=Math.max(observedSequence,snapshot.sequence); joining.maxObservedSequence=Math.max(joining.maxObservedSequence,snapshot.sequence);
        const validId=suppliedId===null||/^(0|[1-9][0-9]*)$/.test(suppliedId); const numericId=validId&&suppliedId!==null?Number(suppliedId):null;
        if(suppliedId!==null&&(!validId||numericId!==snapshot.sequence)) bootstrapSend(joining,frame("reset",{reason:!validId?"invalid_last_event_id":numericId!>snapshot.sequence?"ahead_of_current":"canonical_resnapshot"}));
        bootstrapSend(joining,frame("snapshot",{sequence:snapshot.sequence,...snapshot.data},snapshot.sequence));
        joining.lastSequence=snapshot.sequence;
        const maximum=Math.max(joining.maxObservedSequence,readSequence()); joining.phase="active"; if(maximum>snapshot.sequence)queueUpdate(joining,maximum);
        startPoller();
      }catch(cause){logFailure("bootstrap_failed",cause);try{controller.error(new Error("stream unavailable"));}catch{}remove(joining);}
    },
    cancel(){if(client)remove(client);},
  });
  const disconnect=()=>{if(client&&!client.closed){try{client.controller.close();}catch{}remove(client);}};
  request.signal.addEventListener("abort",disconnect,{once:true}); if(request.signal.aborted)disconnect();
  return new Response(stream,{headers:{"cache-control":"no-store","content-type":"text/event-stream; charset=utf-8",connection:"keep-alive","x-accel-buffering":"no"}});
}
