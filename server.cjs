const http = require('node:http');
const crypto = require('node:crypto');
const secret = process.env.PADDLE_WEBHOOK_SECRET;
const db = process.env.SUPABASE_URL;
const key = process.env.SUPABASE_SECRET_KEY;
const price = process.env.PADDLE_PRICE_ID;
async function dbRequest(path, options={}) {
 const response = await fetch(db.replace(/\/$/,'')+'/rest/v1/'+path,{...options,headers:{apikey:key,'Content-Type':'application/json',...options.headers}});
 if(!response.ok) throw new Error('Database request failed: '+response.status);
 return response;
}
const send = (res, status, data) => {res.writeHead(status, {'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(data));};
http.createServer(async (req,res)=>{
 const path = new URL(req.url,'http://localhost').pathname;
 if(req.method==='GET' && (path==='/' || path==='/health')) return send(res,200,{service:'coatledger-api',mode:'sandbox',webhookConfigured:!!secret});
 if(req.method!=='POST' || path!=='/api/paddle/webhook') return send(res,404,{error:'Not found'});
 if(!secret) return send(res,503,{error:'Webhook secret not configured'});
 try {
  const chunks=[];let size=0;
  for await(const chunk of req){size+=chunk.length;if(size>1048576){return send(res,413,{error:'Payload too large'});}chunks.push(chunk);}
  const raw=Buffer.concat(chunks);
  const parts=String(req.headers['paddle-signature']||'').split(';');
  const ts=parts.find(p=>p.startsWith('ts='))?.slice(3);
  const signatures=parts.filter(p=>p.startsWith('h1=')).map(p=>p.slice(3));
  if(!ts || !/^\d+$/.test(ts) || Math.abs(Date.now()/1000-Number(ts))>300) return send(res,401,{error:'Invalid timestamp'});
  const expected=crypto.createHmac('sha256',secret).update(ts+':').update(raw).digest();
  if(!signatures.some(s=>/^[a-f0-9]{64}$/i.test(s)&&crypto.timingSafeEqual(expected,Buffer.from(s,'hex')))) return send(res,401,{error:'Invalid signature'});
  const event=JSON.parse(raw.toString('utf8'));
  if(typeof event.event_id!=='string'||typeof event.event_type!=='string') return send(res,400,{error:'Invalid event'});
  // Record verified notifications without granting unbound customer access.
  console.log(JSON.stringify({eventId:event.event_id,eventType:event.event_type}));
  if(!db || !key || !price) return send(res,503,{error:'Database configuration missing'});
  if(!event.occurred_at || !Number.isFinite(Date.parse(event.occurred_at))) return send(res,400,{error:'Invalid event date'});
  try {
   await dbRequest('payment_events?on_conflict=event_id',{method:'POST',headers:{Prefer:'resolution=ignore-duplicates,return=minimal'},body:JSON.stringify({event_id:event.event_id,event_type:event.event_type,occurred_at:event.occurred_at})});
  } catch(e) { console.error(e.message); return send(res,503,{error:'Event persistence failed'}); }
  return send(res,200,{received:true,mode:'sandbox-persisted',activation:false});
 }catch(e){return send(res,400,{error:'Invalid request'});}
}).listen(Number(process.env.PORT)||3000,'0.0.0.0');
