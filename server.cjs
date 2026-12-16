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

const paddleKey=process.env.PADDLE_API_KEY;
const publishable=process.env.SUPABASE_PUBLISHABLE_KEY;
const origin='https://coatledger.onrender.com';
const sandbox=()=>process.env.PADDLE_ENV==='sandbox';
const checkoutConfigured=()=>!!(sandbox()&&paddleKey&&publishable&&db&&key&&price&&secret);
async function createCheckout(req,res){
 if(req.headers.origin!==origin)return send(res,403,{error:'Origin not allowed'});
 res.setHeader('Access-Control-Allow-Origin',origin);
 res.setHeader('Vary','Origin');
 res.setHeader('Access-Control-Allow-Methods','POST, OPTIONS');
 res.setHeader('Access-Control-Allow-Headers','Authorization, Content-Type');
 if(req.method==='OPTIONS'){res.writeHead(204);return res.end();}
 if(req.method!=='POST')return send(res,405,{error:'Method not allowed'});
 if(!checkoutConfigured())return send(res,503,{error:'Sandbox checkout not configured'});
 const authorization=req.headers.authorization;
 if(typeof authorization!=='string'||!/^Bearer [A-Za-z0-9_.-]+$/.test(authorization))return send(res,401,{error:'Sign in required'});
 try{
  const auth=await fetch(db.replace(/\/$/,'')+'/auth/v1/user',{headers:{apikey:publishable,Authorization:authorization},signal:AbortSignal.timeout(10000)});
  if(!auth.ok)return send(res,401,{error:'Sign in again'});
  const user=await auth.json();
  if(!user.id||!user.email_confirmed_at)return send(res,403,{error:'Confirmed account required'});
  const existing=await dbRequest('subscriptions?select=paddle_subscription_id&user_id=eq.'+encodeURIComponent(user.id)+'&environment=eq.sandbox&status=in.(active,trialing,past_due,paused)&limit=1');
  if((await existing.json()).length)return send(res,409,{error:'Account already has a test subscription'});
  const result=await fetch('https://sandbox-api.paddle.com/transactions',{method:'POST',headers:{Authorization:'Bearer '+paddleKey,'Content-Type':'application/json'},body:JSON.stringify({items:[{price_id:price,quantity:1}],collection_mode:'automatic'}),signal:AbortSignal.timeout(15000)});
  if(!result.ok){console.error('Paddle create transaction status',result.status);return send(res,502,{error:'Could not create sandbox checkout'});}
  const {data}=await result.json();
  if(!data?.id||!/^txn_[a-z0-9]+$/.test(data.id))return send(res,502,{error:'Invalid checkout response'});
  await dbRequest('checkout_bindings',{method:'POST',headers:{Prefer:'return=minimal'},body:JSON.stringify({transaction_id:data.id,user_id:user.id})});
  return send(res,200,{transactionId:data.id,mode:'sandbox'});
 }catch(e){console.error('Checkout request failed',e.message);return send(res,503,{error:'Checkout temporarily unavailable'});}
}

http.createServer(async (req,res)=>{
 const path = new URL(req.url,'http://localhost').pathname;
 if(path==='/api/checkout')return createCheckout(req,res);
 if(req.method==='GET' && (path==='/' || path==='/health')) return send(res,200,{service:'coatledger-api',mode:'sandbox',webhookConfigured:!!secret,checkoutConfigured:checkoutConfigured()});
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
