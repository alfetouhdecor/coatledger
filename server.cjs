const http = require('node:http');
const crypto = require('node:crypto');
// Release interlock: keep false until account/domain approval, entitlement cutover and live QA.
const LIVE_RELEASE_APPROVED = false;
const mode = LIVE_RELEASE_APPROVED && process.env.PADDLE_ENV==='live' && process.env.PADDLE_LIVE_ENABLED==='true' ? 'live' : 'sandbox';
const live = mode==='live';
const paddleBase = live?'https://api.paddle.com/':'https://sandbox-api.paddle.com/';
const portalHost = live?'customer-portal.paddle.com':'sandbox-customer-portal.paddle.com';
const secret = live?process.env.PADDLE_LIVE_WEBHOOK_SECRET:process.env.PADDLE_WEBHOOK_SECRET;
const db = process.env.SUPABASE_URL;
const key = process.env.SUPABASE_SECRET_KEY;
const price = live?process.env.PADDLE_LIVE_PRICE_ID:process.env.PADDLE_PRICE_ID;
async function dbRequest(path, options={}) {
 const response = await fetch(db.replace(/\/$/,'')+'/rest/v1/'+path,{...options,headers:{apikey:key,'Content-Type':'application/json',...options.headers}});
 if(!response.ok) throw new Error('Database request failed: '+response.status);
 return response;
}
const send = (res, status, data) => {res.writeHead(status, {'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(data));};

const paddleKey=live?process.env.PADDLE_LIVE_API_KEY:process.env.PADDLE_API_KEY;
const publishable=process.env.SUPABASE_PUBLISHABLE_KEY;
const origin='https://coatledger.onrender.com';
const checkoutConfigured=()=>!!((live||process.env.PADDLE_ENV==='sandbox')&&paddleKey&&publishable&&db&&key&&price&&secret&&(!live||liveReadiness.priceVerified===true));
const liveReadiness={credentialsPresent:false,priceVerified:false,check:'pending'};
async function inspectLivePrice(){
 const e=process.env;
 liveReadiness.credentialsPresent=!!(e.PADDLE_LIVE_API_KEY&&/^live_[a-z0-9]+$/i.test(e.PADDLE_LIVE_CLIENT_TOKEN||'')&&/^pri_[a-z0-9]{26}$/.test(e.PADDLE_LIVE_PRICE_ID||'')&&e.PADDLE_LIVE_WEBHOOK_SECRET);
 if(!liveReadiness.credentialsPresent){liveReadiness.check='missing_or_invalid_configuration';return;}
 try{
  const response=await fetch('https://api.paddle.com/prices/'+encodeURIComponent(e.PADDLE_LIVE_PRICE_ID),{headers:{Authorization:'Bearer '+e.PADDLE_LIVE_API_KEY},signal:AbortSignal.timeout(10000)});
  if(!response.ok){liveReadiness.check='price_api_http_'+response.status;return;}
  const {data:p}=await response.json();
  liveReadiness.priceVerified=!!(p&&p.id===e.PADDLE_LIVE_PRICE_ID&&p.status==='active'&&p.unit_price?.amount==='1999'&&p.unit_price?.currency_code==='USD'&&p.billing_cycle?.interval==='month'&&p.billing_cycle?.frequency===1&&p.trial_period===null&&p.quantity?.minimum===1&&p.quantity?.maximum===1&&p.tax_mode==='internal');
  liveReadiness.check=liveReadiness.priceVerified?'verified':'price_settings_mismatch';
 }catch{liveReadiness.check='price_api_unreachable';}
}
inspectLivePrice().finally(()=>console.log(JSON.stringify({event:'live_billing_readiness',...liveReadiness,livePaymentsEnabled:live})));

const isTxn=id=>typeof id==='string'&&/^txn_[a-z0-9]+$/.test(id);
const isSub=id=>typeof id==='string'&&/^sub_[a-z0-9]+$/.test(id);
async function rows(path){return (await dbRequest(path)).json();}
async function paddleGet(path){
 const res=await fetch(paddleBase+path,{headers:{Authorization:'Bearer '+paddleKey},signal:AbortSignal.timeout(10000)});
 if(!res.ok)throw Error('Paddle lookup status '+res.status);
 return (await res.json()).data;
}
function hasPrice(entity){return Array.isArray(entity.items)&&entity.items.some(i=>(i.price?.id||i.price_id)===price&&i.quantity===1);}
async function refreshSubscription(id,owner){
 if(!isSub(id)||!owner)return false;
 const sub=await paddleGet('subscriptions/'+id);
 if(sub.id!==id||!['active','trialing','past_due','paused','canceled'].includes(sub.status)||!Number.isFinite(Date.parse(sub.updated_at)))throw Error('Invalid subscription response');
 const record={paddle_subscription_id:id,user_id:owner,status:hasPrice(sub)?sub.status:'ineligible',price_id:price,environment:mode,updated_at:sub.updated_at};
 await dbRequest('subscriptions?on_conflict=paddle_subscription_id',{method:'POST',headers:{Prefer:'resolution=ignore-duplicates,return=minimal'},body:JSON.stringify(record)});
 await dbRequest('subscriptions?paddle_subscription_id=eq.'+encodeURIComponent(id)+'&user_id=eq.'+encodeURIComponent(owner)+'&environment=eq.'+mode+'&updated_at=lt.'+encodeURIComponent(sub.updated_at),{method:'PATCH',headers:{Prefer:'return=minimal'},body:JSON.stringify({status:record.status,price_id:price,updated_at:sub.updated_at})});
 return true;
}
async function reconcileTransaction(id,owner){
 if(!isTxn(id)||!owner)return false;
 const txn=await paddleGet('transactions/'+id);
 if(txn.id!==id||txn.status!=='completed'||!hasPrice(txn)||!isSub(txn.subscription_id))return false;
 return refreshSubscription(txn.subscription_id,owner);
}
async function syncAccount(owner){
 const bindings=await rows('checkout_bindings?select=transaction_id&user_id=eq.'+encodeURIComponent(owner)+'&environment=eq.'+mode+'&order=created_at.desc&limit=20');
 const existing=await rows('subscriptions?select=paddle_subscription_id&user_id=eq.'+encodeURIComponent(owner)+'&environment=eq.'+mode+'&limit=50');
 for(const b of bindings)await reconcileTransaction(b.transaction_id,owner);
 for(const s of existing)await refreshSubscription(s.paddle_subscription_id,owner);
 const states=await rows('subscriptions?select=status&user_id=eq.'+encodeURIComponent(owner)+'&environment=eq.'+mode+'&price_id=eq.'+encodeURIComponent(price));
 return {mode,pro:states.some(s=>s.status==='active'||s.status==='trialing'),statuses:states.map(s=>s.status)};
}
async function processSubscriptionEvent(event){
 const data=event.data||{};
 if(event.event_type==='transaction.completed'&&isTxn(data.id)){
  const bindings=await rows('checkout_bindings?select=user_id&transaction_id=eq.'+encodeURIComponent(data.id)+'&environment=eq.'+mode);
  if(bindings.length)await reconcileTransaction(data.id,bindings[0].user_id);
  else if(data.origin==='subscription_recurring'&&isSub(data.subscription_id)){
   // Renewals create new transactions, not new checkout bindings.
   const owned=await rows('subscriptions?select=user_id&paddle_subscription_id=eq.'+encodeURIComponent(data.subscription_id)+'&environment=eq.'+mode+'&price_id=eq.'+encodeURIComponent(price));
   if(owned.length===1){
    const txn=await paddleGet('transactions/'+data.id);
    if(txn.id===data.id&&txn.origin==='subscription_recurring'&&txn.status==='completed'&&txn.subscription_id===data.subscription_id&&hasPrice(txn)){
     await refreshSubscription(data.subscription_id,owned[0].user_id);
    }
   }
  }
 }else if(event.event_type.startsWith('subscription.')&&isSub(data.id)){
  const existing=await rows('subscriptions?select=user_id&paddle_subscription_id=eq.'+encodeURIComponent(data.id)+'&environment=eq.'+mode);
  if(existing.length)await refreshSubscription(data.id,existing[0].user_id);
  else if(isTxn(data.transaction_id)){
   const bindings=await rows('checkout_bindings?select=user_id&transaction_id=eq.'+encodeURIComponent(data.transaction_id)+'&environment=eq.'+mode);
   if(bindings.length)await reconcileTransaction(data.transaction_id,bindings[0].user_id);
  }
 }
}

async function openBillingPortal(user,res){
 const email=String(user.email||'').trim().toLowerCase();
 if(!email)return send(res,403,{error:'Confirmed billing email required'});
 const owned=await rows('subscriptions?select=paddle_subscription_id,status&user_id=eq.'+encodeURIComponent(user.id)+'&environment=eq.'+mode+'&price_id=eq.'+encodeURIComponent(price)+'&order=updated_at.desc&limit=50');
 if(!owned.length)return send(res,404,{error:'No billing history yet. Complete a checkout first.'});
 const ordered=owned.slice().sort((a,b)=>Number(['active','trialing','past_due','paused'].includes(b.status))-Number(['active','trialing','past_due','paused'].includes(a.status)));
 let selected=null;const checked=new Map();
 for(const row of ordered){
  if(!isSub(row.paddle_subscription_id))continue;
  const sub=await paddleGet('subscriptions/'+row.paddle_subscription_id);
  if(sub.id!==row.paddle_subscription_id||!hasPrice(sub)||!/^ctm_[a-z0-9]{26}$/.test(sub.customer_id||''))continue;
  if(!checked.has(sub.customer_id)){
   const customer=await paddleGet('customers/'+sub.customer_id);
   checked.set(sub.customer_id,customer.id===sub.customer_id&&String(customer.email||'').trim().toLowerCase()===email);
  }
  // A user-editable checkout email alone cannot authorize a customer-wide portal.
  if(checked.get(sub.customer_id)){selected=sub.customer_id;break;}
 }
 if(!selected)return send(res,403,{error:'Your billing email does not match your verified CoatLedger email. Use the subscription management link in your Paddle receipt instead.'});
 const response=await fetch(paddleBase+'customers/'+selected+'/portal-sessions',{method:'POST',headers:{Authorization:'Bearer '+paddleKey,'Content-Type':'application/json'},body:'{}',signal:AbortSignal.timeout(15000)});
 if(response.status===403||response.status===401)return send(res,503,{error:'Billing portal permission is not enabled yet. Please use your Paddle receipt or contact support.'});
 if(!response.ok)return send(res,502,{error:'Billing portal temporarily unavailable'});
 const {data}=await response.json();
 let url;try{url=new URL(data?.urls?.general?.overview);}catch{return send(res,502,{error:'Invalid billing portal response'});}
 if(data.customer_id!==selected||url.protocol!=='https:'||url.hostname!==portalHost||url.username||url.password||url.port||!url.searchParams.get('token'))return send(res,502,{error:'Invalid billing portal response'});
 return send(res,200,{url:url.href,mode});
}

const checkoutLocks=new Set();
const blockingStatus=s=>['active','trialing','past_due','paused'].includes(s);
async function listPaddle(path){
 const result=await fetch(paddleBase+path,{headers:{Authorization:'Bearer '+paddleKey},signal:AbortSignal.timeout(10000)});
 if(!result.ok)throw Error('Paddle list status '+result.status);
 const page=await result.json();
 if(!Array.isArray(page.data)||page.meta?.pagination?.has_more!==false)throw Error('Unable to verify all billing records');
 return page.data;
}
async function guardedCheckout(user,res){
 const email=String(user.email||'').trim().toLowerCase();
 if(!email)return send(res,403,{error:'Confirmed email required'});
 const locks=['owner:'+user.id,'email:'+email];
 if(locks.some(k=>checkoutLocks.has(k)))return send(res,409,{error:'Checkout already being prepared. Please retry shortly.'});
 locks.forEach(k=>checkoutLocks.add(k));
 try{
  const synced=await syncAccount(user.id);
  const existingMessage={error:'An existing Pro subscription needs your attention. Use Manage subscription or your Paddle receipt instead of purchasing again.'};
  if(synced.pro||synced.statuses.some(blockingStatus))return send(res,409,existingMessage);
  const customers=await listPaddle('customers?email='+encodeURIComponent(email)+'&status=active,archived&per_page=200');
  for(const customer of customers){
   if(!/^ctm_[a-z0-9]{26}$/.test(customer.id)||String(customer.email||'').trim().toLowerCase()!==email)throw Error('Invalid customer lookup');
   const subscriptions=await listPaddle('subscriptions?customer_id='+encodeURIComponent(customer.id)+'&status=active,trialing,past_due,paused&per_page=200');
   if(subscriptions.some(s=>blockingStatus(s.status)&&hasPrice(s)))return send(res,409,existingMessage);
  }
  const bindings=await rows('checkout_bindings?select=transaction_id&user_id=eq.'+encodeURIComponent(user.id)+'&environment=eq.'+mode+'&order=created_at.desc&limit=100');
  if(bindings.length>=100)throw Error('Too many checkout records to verify');
  const pending=[];
  for(const b of bindings){
   if(!isTxn(b.transaction_id))throw Error('Invalid checkout binding');
   const txn=await paddleGet('transactions/'+b.transaction_id);
   if(txn.id!==b.transaction_id)throw Error('Invalid transaction lookup');
   if(!hasPrice(txn))continue;
   if(['paid','billed','past_due'].includes(txn.status)||(txn.status==='completed'&&!isSub(txn.subscription_id)))return send(res,409,{error:'A payment is being processed. Refresh subscription status before retrying.'});
   if(['draft','ready'].includes(txn.status)){
    if(txn.customer_id){
     const customer=await paddleGet('customers/'+txn.customer_id);
     if(customer.id!==txn.customer_id||String(customer.email||'').trim().toLowerCase()!==email)return send(res,409,{error:'An earlier checkout uses a different billing email. Contact support before starting another.'});
    }
    pending.push(txn.id);
   }
  }
  if(pending.length>1)return send(res,409,{error:'Multiple unfinished checkouts exist. Contact support before starting another.'});
  if(pending.length===1)return send(res,200,{transactionId:pending[0],mode});
  const customer=customers.find(c=>c.status==='active');
  const result=await fetch(paddleBase+'transactions',{method:'POST',headers:{Authorization:'Bearer '+paddleKey,'Content-Type':'application/json'},body:JSON.stringify({items:[{price_id:price,quantity:1}],collection_mode:'automatic',...(customer?{customer_id:customer.id}:{})}),signal:AbortSignal.timeout(15000)});
  if(!result.ok)return send(res,502,{error:'Could not create checkout'});
  const {data}=await result.json();
  if(!isTxn(data?.id))return send(res,502,{error:'Invalid checkout response'});
  await dbRequest('checkout_bindings',{method:'POST',headers:{Prefer:'return=minimal'},body:JSON.stringify({transaction_id:data.id,user_id:user.id,environment:mode})});
  return send(res,200,{transactionId:data.id,mode});
 }finally{locks.forEach(k=>checkoutLocks.delete(k));}
}

async function createCheckout(req,res,syncOnly=false){
 if(req.headers.origin!==origin)return send(res,403,{error:'Origin not allowed'});
 res.setHeader('Access-Control-Allow-Origin',origin);
 res.setHeader('Vary','Origin');
 res.setHeader('Access-Control-Allow-Methods','POST, OPTIONS');
 res.setHeader('Access-Control-Allow-Headers','Authorization, Content-Type');
 if(req.method==='OPTIONS'){res.writeHead(204);return res.end();}
 if(req.method!=='POST')return send(res,405,{error:'Method not allowed'});
 if(!checkoutConfigured())return send(res,503,{error:'Checkout not configured'});
 const authorization=req.headers.authorization;
 if(typeof authorization!=='string'||!/^Bearer [A-Za-z0-9_.-]+$/.test(authorization))return send(res,401,{error:'Sign in required'});
 try{
  const auth=await fetch(db.replace(/\/$/,'')+'/auth/v1/user',{headers:{apikey:publishable,Authorization:authorization},signal:AbortSignal.timeout(10000)});
  if(!auth.ok)return send(res,401,{error:'Sign in again'});
  const user=await auth.json();
  if(!user.id||!user.email_confirmed_at)return send(res,403,{error:'Confirmed account required'});
  if(syncOnly==='portal')return await openBillingPortal(user,res);
  if(syncOnly)return send(res,200,await syncAccount(user.id));
  return await guardedCheckout(user,res);
 }catch(e){console.error('Checkout request failed',e.message);return send(res,503,{error:'Checkout temporarily unavailable'});}
}


// Ziina test checkout is separate from production entitlements and Paddle.
const ziinaTestKey=process.env.ZIINA_API_KEY;
const ziinaTestEmail=String(process.env.ZIINA_TEST_EMAIL||'').trim().toLowerCase();
const ziinaTestReady=()=>!!(ziinaTestKey&&ziinaTestEmail&&process.env.ZIINA_TEST_MODE==='true'&&db&&key&&publishable);
const ziinaTestLimit=new Map();
function ziinaTestSignature(payload){
 return crypto.createHmac('sha256',ziinaTestKey).update('coatledger-ziina-test-v1:'+payload).digest('base64url');
}
function ziinaRedirect(value){
 const u=new URL(value);
 if(u.protocol!=='https:'||u.username||u.password||u.port||!(u.hostname==='ziina.com'||u.hostname.endsWith('.ziina.com')))throw Error('Invalid Ziina checkout URL');
 return u.href;
}
async function ziinaTest(req,res,verify){
 if(req.headers.origin!==origin)return send(res,403,{error:'Origin not allowed'});
 res.setHeader('Access-Control-Allow-Origin',origin);res.setHeader('Vary','Origin');
 res.setHeader('Access-Control-Allow-Methods','POST, OPTIONS');res.setHeader('Access-Control-Allow-Headers','Authorization, Content-Type');
 if(req.method==='OPTIONS'){res.writeHead(204);return res.end();}
 if(req.method!=='POST')return send(res,405,{error:'Method not allowed'});
 if(!ziinaTestReady())return send(res,503,{error:'Ziina test mode or test email is not configured'});
 const authorization=req.headers.authorization;
 if(typeof authorization!=='string'||!/^Bearer [A-Za-z0-9_.-]+$/.test(authorization))return send(res,401,{error:'Sign in required'});
 try{
  const auth=await fetch(db.replace(/\/$/,'')+'/auth/v1/user',{headers:{apikey:publishable,Authorization:authorization},signal:AbortSignal.timeout(10000)});
  if(!auth.ok)return send(res,401,{error:'Sign in again'});
  const user=await auth.json();
  if(!user.id||!user.email_confirmed_at||String(user.email||'').trim().toLowerCase()!==ziinaTestEmail)return send(res,403,{error:'Use the configured confirmed test account'});
  const headers={Authorization:'Bearer '+ziinaTestKey,'Content-Type':'application/json'};
  if(verify){
   let binding;
   if(verify==='refund'){
    // Only previously server-verified TEST records owned by the authenticated test account.
    const verified=await rows('ziina_access_ledger?select=payment_intent_id&user_id=eq.'+encodeURIComponent(user.id)+'&environment=eq.test&order=verified_at.desc&limit=1');
    if(verified.length!==1||!ziinaUuid(verified[0].payment_intent_id))return send(res,409,{error:'No completed verified test payment found'});
    binding={id:verified[0].payment_intent_id,owner:user.id};
   }else{
   let raw='';for await(const chunk of req){raw+=chunk.toString();if(raw.length>4096)return send(res,413,{error:'Request too large'});}
   let token;try{token=JSON.parse(raw).token;}catch{return send(res,400,{error:'Invalid request'});}
   if(typeof token!=='string'||! /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(token))return send(res,400,{error:'Invalid test receipt'});
   const [payload,signature]=token.split('.');
   if(!crypto.timingSafeEqual(Buffer.from(signature),Buffer.from(ziinaTestSignature(payload))))return send(res,403,{error:'Invalid test receipt'});
   binding=JSON.parse(Buffer.from(payload,'base64url').toString());
   if(binding.owner!==user.id||binding.exp<Date.now()||typeof binding.id!=='string'||binding.id.length>200)return send(res,403,{error:'Test receipt expired or not owned'});
   }
   const response=await fetch('https://api-v2.ziina.com/api/payment_intent/'+encodeURIComponent(binding.id),{headers,signal:AbortSignal.timeout(15000)});
   if(!response.ok)return send(res,502,{error:'Ziina status lookup failed (HTTP '+response.status+')'});
   const p=await response.json();
   if(p.id!==binding.id||p.amount!==1999||p.currency_code!=='USD')return send(res,502,{error:'Unexpected payment details'});
   if(verify==='refund'){
    if(p.status!=='completed'||!ziinaUuid(binding.id))return send(res,409,{error:'A verified completed test payment is required'});
    const filter='payment_intent_id=eq.'+encodeURIComponent(binding.id)+'&user_id=eq.'+encodeURIComponent(user.id)+'&environment=eq.test';
    const grants=await rows('ziina_access_ledger?select=payment_intent_id&'+filter);
    if(grants.length!==1)return send(res,403,{error:'Verify this test payment first'});
    const h=crypto.createHash('sha256').update('coatledger-test-refund:'+binding.id).digest('hex');
    const refundId=h.slice(0,8)+'-'+h.slice(8,12)+'-4'+h.slice(13,16)+'-8'+h.slice(17,20)+'-'+h.slice(20,32);
    const refundBase='https://api-v2.ziina.com/api/refund';
    let response=await fetch(refundBase+'/'+refundId,{headers,signal:AbortSignal.timeout(15000)});
    let stage='lookup';
    // Ziina may respond with 400 rather than 404 for a refund ID not yet created.
    // Reuse the same client-generated UUID on every request; never issue a real refund here.
    if([400,404].includes(response.status)){
     stage='create';
     response=await fetch(refundBase,{method:'POST',headers,body:JSON.stringify({id:refundId,payment_intent_id:binding.id,amount:1999,currency_code:'USD',test:true}),signal:AbortSignal.timeout(15000)});
     if(response.status===409){stage='retry lookup';response=await fetch(refundBase+'/'+refundId,{headers,signal:AbortSignal.timeout(15000)});}
    }
    if(!response.ok){
     let body={};try{body=await response.json();}catch{}
     const rawCode=body?.error?.code||body?.code;
     const code=typeof rawCode==='string'&&/^[A-Za-z0-9_.-]{1,80}$/.test(rawCode)?rawCode:'unknown';
     const rawMessage=body?.error?.message||body?.message;
     const detail=typeof rawMessage==='string'?rawMessage.replace(/[^a-zA-Z0-9 .,:;_()-]/g,' ').replace(/[a-zA-Z0-9_-]{24,}/g,'[redacted]').slice(0,180):'';
     console.log(JSON.stringify({event:'ziina_test_refund_error',stage,status:response.status,code}));
     return send(res,502,{error:'Ziina test refund '+stage+' failed (HTTP '+response.status+', '+code+')'+(detail?' — '+detail:'')});
    }
    const refund=await response.json();
    if(refund.id!==refundId||refund.payment_intent_id!==binding.id||refund.amount!==1999||refund.currency_code!=='USD'||!['pending','completed','failed'].includes(refund.status))throw Error('Unexpected refund details');
    if(refund.status==='completed')await dbRequest('ziina_access_ledger?'+filter+'&revoked_at=is.null',{method:'PATCH',headers:{Prefer:'return=minimal'},body:JSON.stringify({revoked_at:new Date().toISOString()})});
    return send(res,200,{test:true,refundStatus:refund.status,accessRevoked:refund.status==='completed'});
   }
   let testAccessUntil=null;
   if(p.status==='completed'){
    if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(binding.id))return send(res,502,{error:'Invalid Ziina payment identifier'});
    await dbRequest('ziina_access_ledger?on_conflict=payment_intent_id',{method:'POST',headers:{Prefer:'resolution=ignore-duplicates,return=minimal'},body:JSON.stringify({payment_intent_id:binding.id,user_id:user.id,environment:'test',amount:1999,currency:'USD'})});
    const grants=await rows('ziina_access_ledger?select=expires_at,revoked_at&payment_intent_id=eq.'+encodeURIComponent(binding.id)+'&user_id=eq.'+encodeURIComponent(user.id)+'&environment=eq.test');
    if(grants.length!==1)return send(res,409,{error:'Test receipt already bound elsewhere'});
    if(!grants[0].revoked_at)testAccessUntil=grants[0].expires_at;
   }
   return send(res,200,{test:true,status:p.status,verified:p.status==='completed',amount:1999,currency:'USD',proGranted:false,testAccessUntil});
  }
  const now=Date.now();const last=ziinaTestLimit.get(user.id)||0;
  if(now-last<10000)return send(res,429,{error:'Wait a moment before creating another test'});
  ziinaTestLimit.set(user.id,now);
  const back=origin+'/?ziina-test=1';
  const response=await fetch('https://api-v2.ziina.com/api/payment_intent',{method:'POST',headers,body:JSON.stringify({amount:1999,currency_code:'USD',message:'CoatLedger Pro - TEST ONLY',success_url:back+'&result=success',cancel_url:back+'&result=cancel',failure_url:back+'&result=failed',test:true,allow_tips:false,expiry:String(now+30*60*1000)}),signal:AbortSignal.timeout(15000)});
  if(!response.ok)return send(res,502,{error:'Ziina test checkout failed (HTTP '+response.status+')'});
  const p=await response.json();
  if(typeof p.id!=='string'||!p.id||p.id.length>200||p.amount!==1999||p.currency_code!=='USD')return send(res,502,{error:'Unexpected payment details'});
  const url=ziinaRedirect(p.redirect_url);
  const payload=Buffer.from(JSON.stringify({owner:user.id,id:p.id,exp:now+2*60*60*1000})).toString('base64url');
  return send(res,200,{url,token:payload+'.'+ziinaTestSignature(payload),test:true});
 }catch{return send(res,503,{error:'Ziina test service temporarily unavailable'});}
}


// Keep production locked until merchant authorization, refunds and live QA are verified.
const ZIINA_RELEASE_APPROVED=false;
const ziinaLiveReady=()=>!!(ZIINA_RELEASE_APPROVED&&process.env.ZIINA_LIVE_ENABLED==='true'&&process.env.ZIINA_TEST_MODE==='false'&&ziinaTestKey&&db&&key&&publishable&&!live);
const ziinaUuid=id=>typeof id==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
async function ziinaApi(path,options={}){
 const response=await fetch('https://api-v2.ziina.com/api/payment_intent'+path,{...options,headers:{Authorization:'Bearer '+ziinaTestKey,'Content-Type':'application/json'},signal:AbortSignal.timeout(15000)});
 if(!response.ok)throw Error('Ziina API HTTP '+response.status);
 return response.json();
}
async function ziinaLiveGrant(owner){
 const g=await rows('ziina_access_ledger?select=expires_at&user_id=eq.'+encodeURIComponent(owner)+'&environment=eq.live&revoked_at=is.null&expires_at=gt.'+encodeURIComponent(new Date().toISOString())+'&order=expires_at.desc&limit=1');
 return g[0]?.expires_at||null;
}
async function ziinaUpdateOrder(order,state,extra={}){
 await dbRequest('ziina_checkout_orders?id=eq.'+order.id+'&user_id=eq.'+order.user_id+'&state=in.(creating,open)',{method:'PATCH',headers:{Prefer:'return=minimal'},body:JSON.stringify({state,...extra})});
}
async function ziinaReconcile(order){
 if(order.state==='creating'||!ziinaUuid(order.payment_intent_id))return {blocked:true};
 const p=await ziinaApi('/'+order.payment_intent_id);
 if(p.id!==order.payment_intent_id||p.amount!==1999||p.currency_code!=='USD')throw Error('Unexpected payment details');
 if(p.status==='completed'){
  await dbRequest('ziina_access_ledger?on_conflict=payment_intent_id',{method:'POST',headers:{Prefer:'resolution=ignore-duplicates,return=minimal'},body:JSON.stringify({payment_intent_id:p.id,user_id:order.user_id,environment:'live',amount:1999,currency:'USD'})});
  const g=await rows('ziina_access_ledger?select=payment_intent_id&payment_intent_id=eq.'+p.id+'&user_id=eq.'+order.user_id+'&environment=eq.live');
  if(g.length!==1)throw Error('Payment binding conflict');
  await ziinaUpdateOrder(order,'completed');
  return {completed:true};
 }
 if(['failed','canceled'].includes(p.status)){await ziinaUpdateOrder(order,p.status);return {closed:true};}
 if(p.status==='requires_payment_instrument'||p.status==='requires_user_action')return {url:ziinaRedirect(p.redirect_url)};
 return {blocked:true};
}
async function ziinaLiveRequest(req,res,action){
 if(req.headers.origin!==origin)return send(res,403,{error:'Origin not allowed'});
 res.setHeader('Access-Control-Allow-Origin',origin);res.setHeader('Vary','Origin');
 res.setHeader('Access-Control-Allow-Methods','POST, OPTIONS');res.setHeader('Access-Control-Allow-Headers','Authorization, Content-Type');
 if(req.method==='OPTIONS'){res.writeHead(204);return res.end();}
 if(req.method!=='POST')return send(res,405,{error:'Method not allowed'});
 if(!ziinaLiveReady())return send(res,503,{error:'Live Ziina billing not enabled'});
 const authorization=req.headers.authorization;
 if(typeof authorization!=='string'||!/^Bearer [A-Za-z0-9_.-]+$/.test(authorization))return send(res,401,{error:'Sign in required'});
 try{
  const auth=await fetch(db.replace(/\/$/,'')+'/auth/v1/user',{headers:{apikey:publishable,Authorization:authorization},signal:AbortSignal.timeout(10000)});
  if(!auth.ok)return send(res,401,{error:'Sign in again'});
  const user=await auth.json();
  if(!ziinaUuid(user.id)||!user.email_confirmed_at)return send(res,403,{error:'Confirmed account required'});
  const owner=user.id;
  const pending=await rows('ziina_checkout_orders?select=*&user_id=eq.'+owner+'&state=in.(creating,open)&limit=2');
  if(pending.length>1)throw Error('Conflicting checkout orders');
  const existing=pending.length?await ziinaReconcile(pending[0]):{};
  const until=await ziinaLiveGrant(owner);
  if(action==='sync')return send(res,200,{provider:'ziina',mode:'live',pro:!!until,expiresAt:until,pending:!!(existing.url||existing.blocked)});
  const paddleEntitlements=await rows('subscriptions?select=status&user_id=eq.'+owner+'&environment=eq.live&status=in.(active,trialing,past_due,paused)&limit=1');
  if(until||paddleEntitlements.length)return send(res,409,{error:'You already have paid access or an existing subscription. Do not pay again.'});
  if(existing.url)return send(res,200,{provider:'ziina',mode:'live',url:existing.url});
  if(existing.blocked)return send(res,409,{error:'An earlier payment is still being checked. Contact support before paying again.'});
  const order={id:crypto.randomUUID(),user_id:owner,state:'creating'};
  // Unique pending-order index prevents concurrent duplicate creation, including across restarts.
  try{await dbRequest('ziina_checkout_orders',{method:'POST',headers:{Prefer:'return=minimal'},body:JSON.stringify(order)});}
  catch{return send(res,409,{error:'Another checkout is being prepared. Refresh payment status.'});}
  const back=origin+'/?ziina-payment=1';
  // A failed/ambiguous upstream call leaves a reservation for review, not an untracked second charge.
  const p=await ziinaApi('',{method:'POST',body:JSON.stringify({amount:1999,currency_code:'USD',message:'CoatLedger Pro - 30 days',success_url:back+'&result=success',cancel_url:back+'&result=cancel',failure_url:back+'&result=failed',test:false,allow_tips:false,expiry:String(Date.now()+30*60*1000)})});
  if(!ziinaUuid(p.id)||p.amount!==1999||p.currency_code!=='USD')throw Error('Unexpected checkout details');
  await ziinaUpdateOrder(order,'open',{payment_intent_id:p.id});
  return send(res,200,{provider:'ziina',mode:'live',url:ziinaRedirect(p.redirect_url)});
 }catch(e){console.error('Ziina live request failed:',e.message);return send(res,503,{error:'Billing temporarily unavailable. Do not pay twice; contact support if a payment was made.'});}
}


// Dodo sandbox only. Never writes Paddle/Ziina tables or grants production Pro.
const dodoKey=process.env.DODO_PAYMENTS_API_KEY||'';
const dodoProduct=process.env.DODO_PAYMENTS_PRODUCT_ID||'';
const dodoEmail=String(process.env.DODO_TEST_EMAIL||'').trim().toLowerCase();
const dodoReady=()=>process.env.DODO_PAYMENTS_ENVIRONMENT==='test_mode'&&dodoKey.startsWith('dodo_test_')&&/^pdt_[A-Za-z0-9]+$/.test(dodoProduct)&&!!dodoEmail&&!!db&&!!publishable&&!!key;
const dodoId=(id,prefix)=>typeof id==='string'&&id.startsWith(prefix)&&/^[A-Za-z0-9_]{5,150}$/.test(id);
const dodoSign=payload=>crypto.createHmac('sha256',dodoKey).update('coatledger-dodo-test-v1:'+payload).digest('base64url');
const dodoEmailOf=value=>String(value||'').trim().toLowerCase();
const dodoLimits=new Map();
async function dodoApi(path,options={},allowMissing=false){
 const response=await fetch('https://test.dodopayments.com'+path,{...options,headers:{Authorization:'Bearer '+dodoKey,'Content-Type':'application/json'},signal:AbortSignal.timeout(15000)});
 if(allowMissing&&response.status===404)return null;
 if(!response.ok){console.warn(JSON.stringify({event:'dodo_test_api_error',status:response.status}));throw Error('Dodo test API HTTP '+response.status);}
 return response.json();
}
async function dodoBody(req,max=8192){
 const chunks=[];let size=0;
 for await(const chunk of req){size+=chunk.length;if(size>max)throw Error('Payload too large');chunks.push(chunk);}
 return Buffer.concat(chunks);
}
function dodoCheckoutURL(value){
 const u=new URL(value);
 if(u.origin!=='https://test.checkout.dodopayments.com'||u.username||u.password||u.port||!u.pathname.startsWith('/session/'))throw Error('Unexpected test checkout URL');
 return u.href;
}

async function dodoBind(id,owner){
 await dbRequest('dodo_test_checkouts?on_conflict=checkout_id',{method:'POST',headers:{Prefer:'resolution=ignore-duplicates,return=minimal'},body:JSON.stringify({checkout_id:id,user_id:owner})});
 const matches=await rows('dodo_test_checkouts?select=*&checkout_id=eq.'+encodeURIComponent(id));
 if(matches.length!==1||matches[0].user_id!==owner)throw Error('Checkout ownership conflict');
 return matches[0];
}


// The hosted checkout prices the server-selected fixed product. Do not compare
// local minor units to USD cents or use settlement proceeds as the sale price.
const dodoCurrency=v=>typeof v==='string'&&/^[A-Z]{3}$/.test(v);
const dodoPositiveMinor=v=>Number.isSafeInteger(v)&&v>0;
const dodoEmptyList=v=>v==null||(Array.isArray(v)&&v.length===0);
const dodoNoDiscount=v=>v.discount_id==null&&dodoEmptyList(v.discounts)&&dodoEmptyList(v.discount_ids);
function dodoFixedCatalog(product){
 const q=product?.price;
 return product?.product_id===dodoProduct&&product.is_recurring===true&&q?.type==='recurring_price'&&q.currency==='USD'&&q.price===1999&&q.payment_frequency_count===1&&q.payment_frequency_interval==='Month'&&q.tax_inclusive===true&&(q.trial_period_days??0)===0&&(q.discount??0)===0&&(q.discount_bps??0)===0&&q.purchasing_power_parity!==true&&product.pricing_mode==null&&dodoEmptyList(product.addons);
}
async function dodoAssertFixedCatalog(){
 const product=await dodoApi('/products/'+encodeURIComponent(dodoProduct));
 if(!dodoFixedCatalog(product))throw Error('Unexpected Dodo catalog configuration');
}
function dodoPaidAmount(payment,subscription){
 if(!dodoCurrency(payment.currency)||!dodoPositiveMinor(payment.total_amount)||!dodoNoDiscount(payment))return false;
 if(payment.currency==='USD')return payment.total_amount===1999;
 // Dodo's subscription can be denominated in its base currency or in the
 // actual billing currency. Trust its converted hosted price, not client FX.
 if(!dodoCurrency(subscription.currency)||!dodoPositiveMinor(subscription.recurring_pre_tax_amount)||!dodoNoDiscount(subscription)||!dodoEmptyList(subscription.addons)||!dodoEmptyList(subscription.meters)||subscription.on_demand===true)return false;
 if(!dodoCurrency(payment.settlement_currency)||!dodoPositiveMinor(payment.settlement_amount))return false;
 if(subscription.currency===payment.currency)return payment.total_amount+1>=subscription.recurring_pre_tax_amount;
 if(subscription.currency==='USD')return subscription.recurring_pre_tax_amount<=1999;
 return false;
}

async function dodoLatestPaidPeriod(initial,subscription){
 const list=await dodoApi('/payments?subscription_id='+encodeURIComponent(subscription.subscription_id)+'&status=succeeded&sort_by=created_at&sort_order=desc&page_size=1');
 if(!Array.isArray(list.items)||list.items.length!==1||!dodoId(list.items[0].payment_id,'pay_'))throw Error('Missing latest subscription payment');
 const latest=list.items[0].payment_id===initial.payment_id?initial:await dodoApi('/payments/'+encodeURIComponent(list.items[0].payment_id));
 if(latest.payment_id!==list.items[0].payment_id||latest.subscription_id!==subscription.subscription_id||latest.status!=='succeeded'||!dodoPaidAmount(latest,subscription)||latest.customer?.customer_id!==initial.customer?.customer_id||dodoEmailOf(latest.customer?.email)!==dodoEmail||!Number.isFinite(Date.parse(latest.created_at))||!Number.isFinite(Date.parse(initial.created_at))||Date.parse(latest.created_at)<Date.parse(initial.created_at))throw Error('Unexpected latest subscription payment');
 if(latest.currency!=='USD'&&initial.currency==='USD')await dodoAssertFixedCatalog();
 if(![null,'partial','full'].includes(latest.refund_status))throw Error('Unrecognized refund status');
 return latest;
}
function dodoEntitlementStatus(subscriptionStatus,refundStatus){
 if(subscriptionStatus!=='active')return subscriptionStatus;
 return refundStatus==='full'?'refunded':'active';
}

async function dodoReconcile(binding){
 const observed=new Date().toISOString();
 const id=binding.checkout_id;
 const session=await dodoApi('/checkouts/'+encodeURIComponent(id));
 if(session.id!==id)throw Error('Unexpected session');
 if(session.payment_status!=='succeeded')return {test:true,paymentStatus:session.payment_status||'pending',testPro:false,proGranted:false};
 if(!dodoId(session.payment_id,'pay_')||dodoEmailOf(session.customer_email)!==dodoEmail)throw Error('Unexpected payment ownership');
 const p=await dodoApi('/payments/'+encodeURIComponent(session.payment_id));
 if(p.payment_id!==session.payment_id||p.checkout_session_id!==id||p.status!=='succeeded'||!dodoId(p.subscription_id,'sub_')||dodoEmailOf(p.customer?.email)!==dodoEmail)throw Error('Unexpected payment details');
 if((binding.payment_id&&binding.payment_id!==p.payment_id)||(binding.subscription_id&&binding.subscription_id!==p.subscription_id))throw Error('Billing binding conflict');
 const s=await dodoApi('/subscriptions/'+encodeURIComponent(p.subscription_id));
 if(s.subscription_id!==p.subscription_id||s.product_id!==dodoProduct||s.customer?.customer_id!==p.customer?.customer_id||!dodoId(s.customer?.customer_id,'cus_')||s.quantity!==1||!dodoCurrency(s.currency)||s.payment_frequency_count!==1||s.payment_frequency_interval!=='Month'||s.tax_inclusive!==true||s.trial_period_days!==0)throw Error('Unexpected subscription details');
 if(!dodoPaidAmount(p,s))throw Error('Unexpected payment amount or currency');
 if(p.currency!=='USD')await dodoAssertFixedCatalog();
 const until=Number.isFinite(Date.parse(s.next_billing_date))?new Date(s.next_billing_date).toISOString():null;
 // Never grant test access for unrecognized, expired, failed or cancelled states.
 const rawStatus=typeof s.status==='string'&&/^[a-z_]{1,40}$/.test(s.status)?s.status:'unknown';
 const latest=await dodoLatestPaidPeriod(p,s);
 const status=dodoEntitlementStatus(rawStatus,latest.refund_status);
 await dbRequest('dodo_test_checkouts?checkout_id=eq.'+encodeURIComponent(id)+'&user_id=eq.'+encodeURIComponent(binding.user_id)+'&observed_at=lt.'+encodeURIComponent(observed),{method:'PATCH',headers:{Prefer:'return=minimal'},body:JSON.stringify({payment_id:p.payment_id,subscription_id:s.subscription_id,status,next_billing_at:until,cancel_at_period_end:s.cancel_at_next_billing_date===true,observed_at:observed})});
 const saved=await rows('dodo_test_checkouts?select=*&checkout_id=eq.'+encodeURIComponent(id)+'&user_id=eq.'+encodeURIComponent(binding.user_id));
 if(saved.length!==1||saved[0].payment_id!==p.payment_id||saved[0].subscription_id!==s.subscription_id)throw Error('Test subscription persistence failed');
 const row=saved[0];
 return {test:true,paymentStatus:p.status,subscriptionStatus:row.status,testPro:row.status==='active'&&Date.parse(row.next_billing_at)>Date.now(),proGranted:false,nextBillingDate:row.next_billing_at,cancelAtPeriodEnd:row.cancel_at_period_end};
}
async function dodoAccountStatus(owner){
 const owned=await rows('dodo_test_checkouts?select=*&user_id=eq.'+encodeURIComponent(owner)+'&order=created_at.desc&limit=50');
 const active=owned.find(r=>r.status==='active'&&Date.parse(r.next_billing_at)>Date.now());
 const row=active||owned[0];
 return {test:true,paymentStatus:row?.payment_id?'succeeded':'pending',subscriptionStatus:row?.status||'not yet active',testPro:!!active,proGranted:false,nextBillingDate:row?.next_billing_at||null,cancelAtPeriodEnd:row?.cancel_at_period_end===true,persisted:!!row};
}
async function dodoApplyTestEvent(event){
 const data=event.data||{};
 let matches=[];
 if(event.type==='refund.succeeded'&&dodoId(data.payment_id,'pay_')){
  matches=await rows('dodo_test_checkouts?select=*&payment_id=eq.'+encodeURIComponent(data.payment_id));
  if(!matches.length){
   const refunded=await dodoApi('/payments/'+encodeURIComponent(data.payment_id),{},true);
   if(refunded&&refunded.payment_id===data.payment_id&&dodoId(refunded.subscription_id,'sub_'))matches=await rows('dodo_test_checkouts?select=*&subscription_id=eq.'+encodeURIComponent(refunded.subscription_id));
  }
 }
 // Only previously authenticated, server-created checkout bindings may be updated.
 if(event.type==='payment.succeeded'&&dodoId(data.checkout_session_id,'cks_')){
  matches=await rows('dodo_test_checkouts?select=*&checkout_id=eq.'+encodeURIComponent(data.checkout_session_id));
 }
 if(!matches.length&&(event.type.startsWith('subscription.')||event.type==='payment.succeeded')&&dodoId(data.subscription_id,'sub_')){
  matches=await rows('dodo_test_checkouts?select=*&subscription_id=eq.'+encodeURIComponent(data.subscription_id));
 }
 if(!matches.length)return false;
 if(matches.length!==1)throw Error('Conflicting sandbox binding');
 const result=await dodoReconcile(matches[0]);
 console.log(JSON.stringify({event:'dodo_test_entitlement_reconciled',type:event.type,testPro:result.testPro,subscriptionStatus:result.subscriptionStatus||'pending'}));
 return true;
}

function dodoDiagnostic(e){
 const safe=['Unexpected Dodo catalog configuration','Unexpected payment amount or currency','Unexpected payment details','Unexpected subscription details','Unexpected latest subscription payment','Missing latest subscription payment','Unrecognized refund status','Unexpected session','Unexpected payment ownership','Billing binding conflict','Test subscription persistence failed','Conflicting sandbox binding'];
 return safe.includes(e?.message)?e.message:'upstream_or_persistence_error';
}
async function dodoTest(req,res,verify){
 if(req.headers.origin!==origin)return send(res,403,{error:'Origin not allowed'});
 res.setHeader('Access-Control-Allow-Origin',origin);res.setHeader('Vary','Origin');
 res.setHeader('Access-Control-Allow-Methods','POST, OPTIONS');res.setHeader('Access-Control-Allow-Headers','Authorization, Content-Type');
 if(req.method==='OPTIONS'){res.writeHead(204);return res.end();}
 if(req.method!=='POST')return send(res,405,{error:'Method not allowed'});
 if(!dodoReady())return send(res,503,{error:'Dodo test account is not configured'});
 const authorization=req.headers.authorization;
 if(typeof authorization!=='string'||!/^Bearer [A-Za-z0-9_.-]+$/.test(authorization))return send(res,401,{error:'Sign in required'});
 try{
  const auth=await fetch(db.replace(/\/$/,'')+'/auth/v1/user',{headers:{apikey:publishable,Authorization:authorization},signal:AbortSignal.timeout(10000)});
  if(!auth.ok)return send(res,401,{error:'Sign in again'});
  const user=await auth.json();
  if(!ziinaUuid(user.id)||!user.email_confirmed_at||dodoEmailOf(user.email)!==dodoEmail)return send(res,403,{error:'Use the configured confirmed test account'});
  if(verify==='status')return send(res,200,await dodoAccountStatus(user.id));
  if(verify){
   let token;try{token=JSON.parse((await dodoBody(req)).toString()).token;}catch{return send(res,400,{error:'Invalid test receipt'});}
   if(typeof token!=='string'||!/^[A-Za-z0-9_-]{1,2048}\.[A-Za-z0-9_-]{43}$/.test(token))return send(res,400,{error:'Invalid test receipt'});
   const [payload,signature]=token.split('.');
   if(!crypto.timingSafeEqual(Buffer.from(signature),Buffer.from(dodoSign(payload))))return send(res,403,{error:'Invalid test receipt'});
   const b=JSON.parse(Buffer.from(payload,'base64url').toString());
   if(b.owner!==user.id||!Number.isFinite(b.exp)||b.exp<Date.now()||!dodoId(b.id,'cks_'))return send(res,403,{error:'Test receipt expired or not owned'});
   const binding=await dodoBind(b.id,user.id);
   return send(res,200,await dodoReconcile(binding));
  }
  const now=Date.now();if(now-(dodoLimits.get(user.id)||0)<15000)return send(res,429,{error:'Wait before creating another test checkout'});
  dodoLimits.set(user.id,now);
  await dodoAssertFixedCatalog();
  const session=await dodoApi('/checkouts',{method:'POST',body:JSON.stringify({product_cart:[{product_id:dodoProduct,quantity:1}],customer:{email:dodoEmail,name:'CoatLedger Test'},return_url:origin+'/?dodo-test=1',metadata:{coatledger_test:'true'}})});
  if(!dodoId(session.session_id,'cks_'))throw Error('Unexpected checkout session');
  const url=dodoCheckoutURL(session.checkout_url);
  await dodoBind(session.session_id,user.id);
  const payload=Buffer.from(JSON.stringify({owner:user.id,id:session.session_id,exp:now+30*86400000})).toString('base64url');
  return send(res,200,{test:true,url,token:payload+'.'+dodoSign(payload)});
 }catch(e){console.warn(JSON.stringify({event:'dodo_test_request_failed',reason:dodoDiagnostic(e)}));return send(res,503,{error:'Dodo test service temporarily unavailable; check backend logs and test settings'});}
}
// Signature validation follows Standard Webhooks. Only sandbox entitlements may change.
function dodoVerifyWebhook(raw,headers,secretValue,now=Date.now()){
 const id=headers['webhook-id'],ts=headers['webhook-timestamp'],sig=headers['webhook-signature'];
 if(typeof id!=='string'||!id||typeof ts!=='string'||!/^\d{1,12}$/.test(ts)||Math.abs(now/1000-Number(ts))>300||typeof sig!=='string'||!secretValue.startsWith('whsec_'))return false;
 const encoded=secretValue.slice(6);if(!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded))return false;
 const key=Buffer.from(encoded,'base64');if(key.length<16)return false;
 const mac=crypto.createHmac('sha256',key).update(id+'.'+ts+'.').update(raw).digest();
 return sig.split(' ').some(part=>{const [v,b64]=part.split(',');if(v!=='v1'||!b64||! /^[A-Za-z0-9+/]+={0,2}$/.test(b64))return false;const actual=Buffer.from(b64,'base64');return actual.length===mac.length&&crypto.timingSafeEqual(actual,mac);});
}
async function dodoTestWebhook(req,res){
 if(req.method!=='POST')return send(res,405,{error:'Method not allowed'});
 const webhookKey=process.env.DODO_PAYMENTS_WEBHOOK_KEY||'';
 if(!dodoReady()||!webhookKey)return send(res,503,{error:'Test webhook not configured'});
 try{
  const raw=await dodoBody(req,1048576);
  if(!dodoVerifyWebhook(raw,req.headers,webhookKey))return send(res,401,{error:'Invalid webhook signature'});
  const e=JSON.parse(raw.toString('utf8'));
  if(typeof e.type!=='string'||! /^[a-z_.]{1,80}$/.test(e.type))return send(res,400,{error:'Invalid event'});
  console.log(JSON.stringify({event:'dodo_test_webhook_verified',type:e.type}));
  try{const reconciled=await dodoApplyTestEvent(e);return send(res,200,{received:true,test:true,proGranted:false,reconciled});}catch(e){console.warn(JSON.stringify({event:'dodo_test_reconciliation_failed',reason:dodoDiagnostic(e)}));return send(res,503,{error:'Test reconciliation failed; retry delivery'});}
 }catch{return send(res,400,{error:'Invalid webhook request'});}
}


// Production Dodo is isolated from all test and other-provider records.
// This interlock must be changed in a reviewed release after domain approval.
const DODO_RELEASE_APPROVED=true;
// Private controlled release: no public checkout until a separate reviewed launch.
const dodoLiveQAEmail=String(process.env.DODO_LIVE_QA_EMAIL||'').trim().toLowerCase();
const dodoLivePublicEnabled=()=>process.env.DODO_LIVE_PUBLIC_ENABLED==='true';
const dodoLiveCheckoutAllowed=email=>!!email&&(dodoLivePublicEnabled()||!!dodoLiveQAEmail&&email===dodoLiveQAEmail);
const dodoEarlyAccessAccepted=headers=>headers['x-coatledger-early-access']==='accepted-v1';
const dodoLiveKey=process.env.DODO_LIVE_API_KEY||'';
const dodoLiveProduct=process.env.DODO_LIVE_PRODUCT_ID||'';
const dodoLiveSecret=process.env.DODO_LIVE_WEBHOOK_KEY||'';
const dodoLiveConfigValid=()=>!!(dodoLiveKey.startsWith('dodo_live_')&&dodoId(dodoLiveProduct,'pdt_')&&/^whsec_[A-Za-z0-9+/]+={0,2}$/.test(dodoLiveSecret)&&Buffer.from(dodoLiveSecret.slice(6),'base64').length>=16&&db&&key&&publishable&&dodoLiveProduct!==dodoProduct&&dodoLiveSecret!==process.env.DODO_PAYMENTS_WEBHOOK_KEY&&dodoLiveKey!==dodoKey);
const dodoLiveReadiness={credentialsVerified:false,productVerified:false,signingSecretFormatValid:false,check:'pending'};
const dodoLiveReady=()=>!!(DODO_RELEASE_APPROVED&&!!dodoLiveQAEmail&&process.env.DODO_LIVE_ENABLED==='true'&&dodoLiveConfigValid()&&dodoLiveReadiness.credentialsVerified&&dodoLiveReadiness.productVerified&&!live&&!ziinaLiveReady());
// This read-only probe is deliberately independent of checkout enablement.
// Fixed routes only; never expose credentials, identities or provider response bodies.
async function inspectDodoLive(){
 dodoLiveReadiness.signingSecretFormatValid=/^whsec_[A-Za-z0-9+/]+={0,2}$/.test(dodoLiveSecret)&&Buffer.from(dodoLiveSecret.slice(6),'base64').length>=16&&dodoLiveSecret!==process.env.DODO_PAYMENTS_WEBHOOK_KEY;
 if(!dodoLiveConfigValid()){dodoLiveReadiness.check='invalid_configuration';return;}
 try{
  const headers={Authorization:'Bearer '+dodoLiveKey};
  const me=await fetch('https://live.dodopayments.com/me',{headers,signal:AbortSignal.timeout(10000)});
  if(!me.ok){dodoLiveReadiness.check='credential_http_'+me.status;return;}
  const info=await me.json();
  dodoLiveReadiness.credentialsVerified=info.live_mode===true&&dodoId(info.business_id,'bus_');
  if(!dodoLiveReadiness.credentialsVerified){dodoLiveReadiness.check='wrong_mode';return;}
  const p=await fetch('https://live.dodopayments.com/products/'+encodeURIComponent(dodoLiveProduct),{headers,signal:AbortSignal.timeout(10000)});
  if(!p.ok){dodoLiveReadiness.check='product_http_'+p.status;return;}
  dodoLiveReadiness.productVerified=dodoLiveCatalog(await p.json());
  dodoLiveReadiness.check=dodoLiveReadiness.productVerified?'verified':'product_settings_mismatch';
 }catch{dodoLiveReadiness.check='provider_unreachable';}
}
async function dodoLiveApi(path,options={}){
 if(!dodoLiveReady())throw Error('Production disabled');
 const response=await fetch('https://live.dodopayments.com'+path,{...options,headers:{Authorization:'Bearer '+dodoLiveKey,'Content-Type':'application/json'},signal:AbortSignal.timeout(15000)});
 if(!response.ok){
  const operation=path.startsWith('/checkouts/')?(path.endsWith('/expire')?'checkout_expire':'checkout_read'):path.startsWith('/payments?')?'payment_list':path.startsWith('/payments/')?'payment_read':path.startsWith('/subscriptions/')?'subscription_read':path.startsWith('/products/')?'product_read':path==='/checkouts'?'checkout_create':path==='/me'?'credential_read':'other';
  let code='unknown';
  try{const body=await response.json();const candidate=body.code||body.error_code;if(typeof candidate==='string'&&/^[A-Z0-9_]{1,64}$/.test(candidate))code=candidate;}catch{}
  console.warn(JSON.stringify({event:'dodo_live_api_failure',operation,httpStatus:response.status,code}));
  throw Object.assign(Error('Live Dodo API failed'),{providerStatus:response.status,providerCode:code});
 }
 return response.json();
}
function dodoLiveCatalog(product){
 const q=product?.price;
 return product?.product_id===dodoLiveProduct&&product.is_recurring===true&&q?.type==='recurring_price'&&q.currency==='USD'&&q.price===1999&&q.payment_frequency_count===1&&q.payment_frequency_interval==='Month'&&q.tax_inclusive===true&&(q.trial_period_days??0)===0&&(q.discount??0)===0&&(q.discount_bps??0)===0&&q.purchasing_power_parity!==true&&product.pricing_mode==null&&dodoEmptyList(product.addons);
}
function dodoLiveURL(value){
 const u=new URL(value);
 if(u.origin!=='https://checkout.dodopayments.com'||u.username||u.password||u.port||!u.pathname.startsWith('/session/'))throw Error('Invalid live checkout URL');
 return u.href;
}
// Dodo settlement is the balance credit, not gross checkout price. Validate
// the fixed hosted catalog, bound subscription and provider's charged amount.
// Foreign-currency renewals still require controlled live verification.
function dodoLivePaid(p,s){
 return dodoPaidAmount(p,s)&&p.is_update_payment_method!==true&&p.is_multi_subscription!==true&&dodoNoDiscount(s)&&dodoEmptyList(s.addons)&&dodoEmptyList(s.meters)&&s.on_demand!==true;
}
const dodoLivePro=(r,now=Date.now())=>r?.status==='active'&&!!r.payment_id&&!!r.subscription_id&&Date.parse(r.next_billing_at)>now;
function dodoLivePaidUntil(payment,subscription){
 const periods=payment.service_periods;
 if(!Array.isArray(periods)||periods.length!==1||periods[0].subscription_id!==subscription.subscription_id)return null;
 const start=Date.parse(periods[0].starts_at),end=Date.parse(periods[0].ends_at),next=Date.parse(subscription.next_billing_date);
 if(!Number.isFinite(start)||!Number.isFinite(end)||!Number.isFinite(next)||end<=start)return null;
 return new Date(Math.min(end,next)).toISOString();
}
function dodoLiveStatus(subscription,payment,until){
 const raw=typeof subscription.status==='string'&&/^[a-z_]{1,40}$/.test(subscription.status)?subscription.status:'unknown';
 if(raw!=='active')return raw;
 if(payment.refund_status==='full')return 'refunded';
 // Conservative: any dispute on the latest charge requires manual review.
 if(!Array.isArray(payment.disputes)||payment.disputes.length)return 'review_required';
 return until?'active':'review_required';
}
// Hosted checkout sessions expire after 24h. Only release an unpaid
// reservation after an extra hour and an authoritative no-payment lookup.
function dodoLiveAbandoned(b,session,now=Date.now()){
 const created=Date.parse(session.created_at);
 return b.status==='pending'&&!b.payment_id&&!b.subscription_id&&!b.customer_id&&session.id===b.checkout_id&&session.payment_id===null&&session.payment_status===null&&dodoEmailOf(session.customer_email)===b.billing_email&&Number.isFinite(created)&&now-created>=25*60*60*1000;
}
function dodoLiveRecoveryMatch(b,p,session){
 return b.status==='creating'&&!b.checkout_id&&!b.payment_id&&!b.subscription_id&&p.metadata?.coatledger_order===b.id&&p.status==='succeeded'&&dodoId(p.payment_id,'pay_')&&dodoId(p.checkout_session_id,'cks_')&&dodoId(p.subscription_id,'sub_')&&dodoEmailOf(p.customer?.email)===b.billing_email&&session.id===p.checkout_session_id&&session.payment_id===p.payment_id&&session.payment_status==='succeeded'&&dodoEmailOf(session.customer_email)===b.billing_email;
}
// Release only a provider-confirmed, unpaid initial subscription failure.
async function dodoLiveFailedInitial(b,session,observed){
 if(b.status!=='pending'||b.payment_id||b.subscription_id||b.customer_id||session.id!==b.checkout_id||session.payment_status!=='failed'||!dodoId(session.payment_id,'pay_')||dodoEmailOf(session.customer_email)!==b.billing_email)return null;
 const paymentPath='/payments/'+encodeURIComponent(session.payment_id);
 const validPayment=p=>p.payment_id===session.payment_id&&p.checkout_session_id===b.checkout_id&&p.status==='failed'&&p.retry_attempt===0&&p.metadata?.coatledger_order===b.id&&dodoId(p.subscription_id,'sub_')&&dodoId(p.customer?.customer_id,'cus_')&&dodoEmailOf(p.customer?.email)===b.billing_email;
 const p=await dodoLiveApi(paymentPath);
 if(!validPayment(p))return null;
 const subPath='/subscriptions/'+encodeURIComponent(p.subscription_id);
 const validSub=x=>x.subscription_id===p.subscription_id&&x.status==='failed'&&x.product_id===dodoLiveProduct&&x.customer?.customer_id===p.customer.customer_id&&dodoEmailOf(x.customer?.email)===b.billing_email&&x.metadata?.coatledger_order===b.id;
 if(!validSub(await dodoLiveApi(subPath)))return null;
 const path='/checkouts/'+encodeURIComponent(b.checkout_id);
 let consumed=false;
 if(!(Number.isFinite(Date.parse(session.expires_at))&&Date.parse(session.expires_at)<=Date.now())){
  try{await dodoLiveApi(path+'/expire',{method:'POST'});}
  catch(e){if(e.providerStatus!==409||e.providerCode!=='CHECKOUT_SESSION_NOT_OPEN')throw e;consumed=true;}
 }
 const closed=await dodoLiveApi(path);
 if(closed.id!==b.checkout_id||closed.payment_id!==p.payment_id||closed.payment_status!=='failed'||dodoEmailOf(closed.customer_email)!==b.billing_email||(!consumed&&(!Number.isFinite(Date.parse(closed.expires_at))||Date.parse(closed.expires_at)>Date.now())))return null;
 if(!validPayment(await dodoLiveApi(paymentPath))||!validSub(await dodoLiveApi(subPath)))return null;
 const list=await dodoLiveApi('/payments?subscription_id='+encodeURIComponent(p.subscription_id)+'&page_size=2&page_number=0');
 if(!Array.isArray(list.items)||list.items.length!==1||list.items[0].payment_id!==p.payment_id||list.items[0].status!=='failed')return null;
 await dbRequest('dodo_live_orders?id=eq.'+b.id+'&user_id=eq.'+b.user_id+'&status=eq.pending&payment_id=is.null&subscription_id=is.null&customer_id=is.null&observed_at=lt.'+encodeURIComponent(observed),{method:'PATCH',headers:{Prefer:'return=minimal'},body:JSON.stringify({status:'failed',observed_at:observed})});
 const saved=await rows('dodo_live_orders?select=*&id=eq.'+b.id+'&user_id=eq.'+b.user_id);
 if(saved.length!==1)throw Error('Missing failed order');
 if(saved[0].status==='failed')console.log(JSON.stringify({event:'dodo_live_failed_checkout_released'}));
 return saved[0];
}
async function dodoLiveReconcile(b){
 if(!dodoId(b.checkout_id,'cks_'))return b;
 const observed=new Date().toISOString(),id=b.checkout_id;
 const session=await dodoLiveApi('/checkouts/'+encodeURIComponent(id));
 if(session.id!==id)throw Error('Invalid checkout');
 if(session.payment_status!=='succeeded'){
  const failed=await dodoLiveFailedInitial(b,session,observed);
  if(failed)return failed;
  if(dodoLiveAbandoned(b,session)){
   await dbRequest('dodo_live_orders?id=eq.'+b.id+'&user_id=eq.'+b.user_id+'&status=eq.pending&payment_id=is.null&subscription_id=is.null&observed_at=lt.'+encodeURIComponent(observed),{method:'PATCH',headers:{Prefer:'return=minimal'},body:JSON.stringify({status:'expired',observed_at:observed})});
   const saved=await rows('dodo_live_orders?select=*&id=eq.'+b.id+'&user_id=eq.'+b.user_id);
   if(saved.length!==1)throw Error('Missing order');
   return saved[0];
  }
  return b;
 }
 if(!dodoId(session.payment_id,'pay_')||dodoEmailOf(session.customer_email)!==b.billing_email)throw Error('Checkout email mismatch');
 const p=await dodoLiveApi('/payments/'+encodeURIComponent(session.payment_id));
 if(p.payment_id!==session.payment_id||p.checkout_session_id!==id||p.status!=='succeeded'||!dodoId(p.subscription_id,'sub_')||!dodoId(p.customer?.customer_id,'cus_')||dodoEmailOf(p.customer?.email)!==b.billing_email)throw Error('Payment binding mismatch');
 if((b.payment_id&&b.payment_id!==p.payment_id)||(b.subscription_id&&b.subscription_id!==p.subscription_id)||(b.customer_id&&b.customer_id!==p.customer.customer_id))throw Error('Ownership conflict');
 const s=await dodoLiveApi('/subscriptions/'+encodeURIComponent(p.subscription_id));
 if(s.subscription_id!==p.subscription_id||s.product_id!==dodoLiveProduct||s.customer?.customer_id!==p.customer.customer_id||dodoEmailOf(s.customer?.email)!==b.billing_email||s.quantity!==1||s.payment_frequency_count!==1||s.payment_frequency_interval!=='Month'||s.tax_inclusive!==true||s.trial_period_days!==0||!dodoLivePaid(p,s))throw Error('Invalid subscription');
 if(!dodoLiveCatalog(await dodoLiveApi('/products/'+encodeURIComponent(dodoLiveProduct))))throw Error('Invalid catalog');
 const list=await dodoLiveApi('/payments?subscription_id='+encodeURIComponent(s.subscription_id)+'&status=succeeded&sort_by=created_at&sort_order=desc&page_size=1');
 if(!Array.isArray(list.items)||list.items.length!==1||!dodoId(list.items[0].payment_id,'pay_'))throw Error('No paid period');
 const latest=list.items[0].payment_id===p.payment_id?p:await dodoLiveApi('/payments/'+encodeURIComponent(list.items[0].payment_id));
 if(latest.payment_id!==list.items[0].payment_id||latest.status!=='succeeded'||latest.subscription_id!==s.subscription_id||latest.customer?.customer_id!==p.customer.customer_id||dodoEmailOf(latest.customer?.email)!==b.billing_email||!dodoLivePaid(latest,s)||!Number.isFinite(Date.parse(latest.created_at))||!Number.isFinite(Date.parse(p.created_at))||Date.parse(latest.created_at)<Date.parse(p.created_at)||![null,'partial','full'].includes(latest.refund_status))throw Error('Invalid latest payment');
 const until=dodoLivePaidUntil(latest,s);
 const status=b.status==='dispute_review'||(Array.isArray(p.disputes)&&p.disputes.length)||(Array.isArray(latest.disputes)&&latest.disputes.length)?'dispute_review':dodoLiveStatus(s,latest,until);
 await dbRequest('dodo_live_orders?id=eq.'+b.id+'&user_id=eq.'+b.user_id+'&status=neq.dispute_review&observed_at=lt.'+encodeURIComponent(observed),{method:'PATCH',headers:{Prefer:'return=minimal'},body:JSON.stringify({payment_id:p.payment_id,subscription_id:s.subscription_id,customer_id:p.customer.customer_id,status,next_billing_at:until,cancel_at_period_end:s.cancel_at_next_billing_date===true,observed_at:observed})});
 const saved=await rows('dodo_live_orders?select=*&id=eq.'+b.id+'&user_id=eq.'+b.user_id);
 if(saved.length!==1||saved[0].subscription_id!==s.subscription_id||saved[0].payment_id!==p.payment_id)throw Error('Entitlement persistence conflict');
 return saved[0];
}
async function dodoLiveRequest(req,res,action){
 if(req.headers.origin!==origin)return send(res,403,{error:'Origin not allowed'});
 res.setHeader('Access-Control-Allow-Origin',origin);res.setHeader('Vary','Origin');
 res.setHeader('Access-Control-Allow-Methods','POST, OPTIONS');res.setHeader('Access-Control-Allow-Headers','Authorization, Content-Type, X-CoatLedger-Early-Access');
 if(req.method==='OPTIONS'){res.writeHead(204);return res.end();}
 if(req.method!=='POST')return send(res,405,{error:'Method not allowed'});
 if(!dodoLiveReady())return send(res,503,{error:'Dodo live billing disabled'});
 const authorization=req.headers.authorization;
 if(typeof authorization!=='string'||!/^Bearer [A-Za-z0-9_.-]+$/.test(authorization))return send(res,401,{error:'Sign in required'});
 try{
  const auth=await fetch(db.replace(/\/$/,'')+'/auth/v1/user',{headers:{apikey:publishable,Authorization:authorization},signal:AbortSignal.timeout(10000)});
  if(!auth.ok)return send(res,401,{error:'Sign in again'});
  const user=await auth.json(),email=dodoEmailOf(user.email);
  if(!ziinaUuid(user.id)||!user.email_confirmed_at||!email)return send(res,403,{error:'Confirmed account required'});
  if(action==='checkout'&&!dodoLiveCheckoutAllowed(email))return send(res,403,{error:'Public paid checkout is not open yet.'});
  if(action==='checkout'&&dodoLivePublicEnabled()&&!dodoEarlyAccessAccepted(req.headers))return send(res,428,{error:'Please refresh the page and acknowledge the early-access billing notice before continuing.'});
  if(action==='portal'){
   // Static portal requires the customer's purchase-email verification at Dodo.
   // No customer ID or bearer portal token is accepted from the browser.
   const info=await dodoLiveApi('/me');
   if(info.live_mode!==true||!dodoId(info.business_id,'bus_'))throw Error('Invalid live business');
   return send(res,200,{provider:'dodo',mode:'live',url:'https://customer.dodopayments.com/login/'+encodeURIComponent(info.business_id)});
  }
  const owned=await rows('dodo_live_orders?select=*&user_id=eq.'+user.id+'&order=created_at.desc&limit=51');
  if(owned.length>50)throw Error('Billing review required');
  const states=[];
  for(const b of owned)states.push(b.checkout_id?await dodoLiveReconcile(b):b);
  const current=states.find(r=>dodoLivePro(r));
  const pending=states.some(r=>!['cancelled','expired','failed'].includes(r.status));
  if(action==='sync')return send(res,200,{provider:'dodo',mode:'live',pro:!!current,expiresAt:current?.next_billing_at||null,cancelAtPeriodEnd:current?.cancel_at_period_end===true,pending,statuses:states.map(r=>r.status)});
  const paddle=await rows('subscriptions?select=status&user_id=eq.'+user.id+'&environment=eq.live&status=in.(active,trialing,past_due,paused)&limit=1');
  if(current||pending||paddle.length||await ziinaLiveGrant(user.id))return send(res,409,{error:'Existing subscription or pending checkout. Contact support before paying again.'});
  if(!dodoLiveCatalog(await dodoLiveApi('/products/'+encodeURIComponent(dodoLiveProduct))))throw Error('Invalid catalog');
  const order={id:crypto.randomUUID(),user_id:user.id,billing_email:email,status:'creating'};
  // Reserve before upstream checkout. Ambiguous failures remain blocked for review.
  try{await dbRequest('dodo_live_orders',{method:'POST',headers:{Prefer:'return=minimal'},body:JSON.stringify(order)});}
  catch{return send(res,409,{error:'Another checkout exists. Contact support before paying again.'});}
  const session=await dodoLiveApi('/checkouts',{method:'POST',body:JSON.stringify({product_cart:[{product_id:dodoLiveProduct,quantity:1}],customer:{email,name:'CoatLedger Customer'},return_url:origin+'/?dodo-payment=1',cancel_url:origin+'/?dodo-payment=1',metadata:{coatledger_order:order.id}})});
  if(!dodoId(session.session_id,'cks_'))throw Error('Invalid checkout session');
  const url=dodoLiveURL(session.checkout_url);
  await dbRequest('dodo_live_orders?id=eq.'+order.id+'&user_id=eq.'+user.id+'&status=eq.creating',{method:'PATCH',headers:{Prefer:'return=minimal'},body:JSON.stringify({checkout_id:session.session_id,status:'pending'})});
  const saved=await rows('dodo_live_orders?select=checkout_id,status&id=eq.'+order.id+'&user_id=eq.'+user.id);
  if(saved.length!==1||saved[0].checkout_id!==session.session_id||saved[0].status!=='pending')throw Error('Checkout persistence failed');
  return send(res,200,{provider:'dodo',mode:'live',url});
 }catch{console.warn(JSON.stringify({event:'dodo_live_request_failed'}));return send(res,503,{error:'Billing temporarily unavailable. Do not pay twice; contact support if payment was made.'});}
}
async function dodoLiveWebhook(req,res){
 if(req.method!=='POST')return send(res,405,{error:'Method not allowed'});
 if(!dodoLiveReadiness.signingSecretFormatValid)return send(res,503,{error:'Production signing secret not configured'});
 let event;
 try{
  const raw=await dodoBody(req,1048576);
  if(!dodoVerifyWebhook(raw,req.headers,dodoLiveSecret))return send(res,401,{error:'Invalid webhook signature'});
  event=JSON.parse(raw.toString('utf8'));
  if(typeof event.type!=='string'||!/^[a-z_.]{1,80}$/.test(event.type))return send(res,400,{error:'Invalid event'});
 }catch{return send(res,400,{error:'Invalid webhook request'});}
 // Verify the actual Dodo signing secret even during prelaunch tests.
 // Never acknowledge delivery as processed or write to the database while locked.
 if(!dodoLiveReady()){
  console.log(JSON.stringify({event:'dodo_live_signature_verified',type:event.type,processed:false}));
  return send(res,503,{error:'Dodo live billing disabled',signatureVerified:true,processed:false});
 }
 try{
  const d=event.data||{};let matches=[];
  if(event.type.startsWith('payment.')&&dodoId(d.checkout_session_id,'cks_'))matches=await rows('dodo_live_orders?select=*&checkout_id=eq.'+encodeURIComponent(d.checkout_session_id));
  // Recover missing checkout binding after a crash only from verified
  // provider payment metadata and matching session, customer and product.
  if(!matches.length&&event.type==='payment.succeeded'&&dodoId(d.payment_id,'pay_')){
   const p=await dodoLiveApi('/payments/'+encodeURIComponent(d.payment_id));
   if(p.payment_id===d.payment_id&&ziinaUuid(p.metadata?.coatledger_order)&&dodoId(p.checkout_session_id,'cks_')){
    const candidates=await rows('dodo_live_orders?select=*&id=eq.'+p.metadata.coatledger_order);
    if(candidates.length===1){
     const b=candidates[0],session=await dodoLiveApi('/checkouts/'+encodeURIComponent(p.checkout_session_id));
     if(dodoLiveRecoveryMatch(b,p,session)){
      const s=await dodoLiveApi('/subscriptions/'+encodeURIComponent(p.subscription_id));
      if(s.subscription_id!==p.subscription_id||s.product_id!==dodoLiveProduct||s.customer?.customer_id!==p.customer?.customer_id||!dodoLivePaid(p,s))throw Error('Invalid recovery subscription');
      await dbRequest('dodo_live_orders?id=eq.'+b.id+'&status=eq.creating&checkout_id=is.null',{method:'PATCH',headers:{Prefer:'return=minimal'},body:JSON.stringify({checkout_id:p.checkout_session_id,status:'pending'})});
      matches=await rows('dodo_live_orders?select=*&id=eq.'+b.id+'&checkout_id=eq.'+encodeURIComponent(p.checkout_session_id));
     }
    }
   }
  }
  if(!matches.length&&(event.type==='refund.succeeded'||event.type.startsWith('dispute.'))&&dodoId(d.payment_id,'pay_')){
   const p=await dodoLiveApi('/payments/'+encodeURIComponent(d.payment_id));
   if(p.payment_id===d.payment_id&&dodoId(p.subscription_id,'sub_'))matches=await rows('dodo_live_orders?select=*&subscription_id=eq.'+encodeURIComponent(p.subscription_id));
  }
  if(!matches.length&&(event.type.startsWith('subscription.')||event.type.startsWith('payment.'))&&dodoId(d.subscription_id,'sub_'))matches=await rows('dodo_live_orders?select=*&subscription_id=eq.'+encodeURIComponent(d.subscription_id));
  if(matches.length>1)throw Error('Conflicting production binding');
  if(matches.length===1){
   const b=matches[0];
   if(event.type.startsWith('dispute.')&&dodoId(d.payment_id,'pay_')){
    const p=await dodoLiveApi('/payments/'+encodeURIComponent(d.payment_id));
    if(p.payment_id!==d.payment_id||p.subscription_id!==b.subscription_id||!Array.isArray(p.disputes)||!p.disputes.length)throw Error('Unconfirmed dispute');
    const observed=new Date().toISOString();
    await dbRequest('dodo_live_orders?id=eq.'+b.id+'&subscription_id=eq.'+encodeURIComponent(p.subscription_id),{method:'PATCH',headers:{Prefer:'return=minimal'},body:JSON.stringify({status:'dispute_review',observed_at:observed})});
    const saved=await rows('dodo_live_orders?select=status&id=eq.'+b.id);
    if(saved.length!==1||saved[0].status!=='dispute_review')throw Error('Dispute lock not persisted');
   }else await dodoLiveReconcile(b);
   return send(res,200,{received:true,reconciled:true});
  }
  if(event.type==='payment.succeeded'&&dodoId(d.checkout_session_id,'cks_'))return send(res,503,{error:'Unbound checkout; retry delivery'});
  if(event.type==='refund.succeeded'||event.type.startsWith('dispute.'))return send(res,503,{error:'Unbound refund or dispute; review delivery'});
  return send(res,200,{received:true,reconciled:false});
 }catch{console.warn(JSON.stringify({event:'dodo_live_reconciliation_failed'}));return send(res,503,{error:'Retry delivery'});}
}

inspectDodoLive().finally(async()=>{
 console.log(JSON.stringify({event:'dodo_live_readiness',...dodoLiveReadiness,livePaymentsEnabled:dodoLiveReady(),publicCheckoutEnabled:dodoLiveReady()&&dodoLivePublicEnabled()}));
 // One explicitly requested recovery of the QA account's known pending order.
 // No new checkout, no charge, no general scan. All original checks still apply.
 const target=String(process.env.DODO_LIVE_QA_RECOVERY_ORDER||'');
 if(!dodoLiveReady()||!ziinaUuid(target))return;
 try{
  const records=await rows('dodo_live_orders?select=*&id=eq.'+target+'&status=eq.pending');
  if(records.length!==1||records[0].billing_email!==dodoLiveQAEmail){console.log(JSON.stringify({event:'dodo_qa_recovery',result:'no_matching_pending_order'}));return;}
  const order=records[0],session=await dodoLiveApi('/checkouts/'+encodeURIComponent(order.checkout_id));
  if(session.payment_status!=='failed'){console.log(JSON.stringify({event:'dodo_qa_recovery',result:'provider_not_failed'}));return;}
  const result=await dodoLiveFailedInitial(order,session,new Date().toISOString());
  console.log(JSON.stringify({event:'dodo_qa_recovery',result:result?.status==='failed'?'released':'not_released'}));
 }catch{console.warn(JSON.stringify({event:'dodo_qa_recovery',result:'error'}));}
});

http.createServer(async (req,res)=>{
 const path = new URL(req.url,'http://localhost').pathname;
 if(path==='/api/dodo/checkout')return dodoLiveRequest(req,res,'checkout');
 if(path==='/api/dodo/sync')return dodoLiveRequest(req,res,'sync');
 if(path==='/api/dodo/portal')return dodoLiveRequest(req,res,'portal');
 if(path==='/api/dodo/live-webhook')return dodoLiveWebhook(req,res);
 if(path==='/api/dodo/test-checkout')return dodoTest(req,res,false);
 if(path==='/api/dodo/test-verify')return dodoTest(req,res,true);
 if(path==='/api/dodo/test-status')return dodoTest(req,res,'status');
 if(path==='/api/dodo/test-webhook')return dodoTestWebhook(req,res);
 if(path==='/api/ziina/checkout')return ziinaLiveRequest(req,res,'checkout');
 if(path==='/api/ziina/sync')return ziinaLiveRequest(req,res,'sync');
 if(path==='/api/ziina/test-checkout')return ziinaTest(req,res,false);
 if(path==='/api/ziina/test-verify')return ziinaTest(req,res,true);
 if(path==='/api/ziina/test-refund')return ziinaTest(req,res,'refund');
 if(path==='/api/checkout')return createCheckout(req,res);
 if(path==='/api/subscription/sync')return createCheckout(req,res,true);
 if(path==='/api/subscription/portal')return createCheckout(req,res,'portal');
 if(req.method==='GET' && (path==='/' || path==='/health')) return send(res,200,{service:'coatledger-api',mode,webhookConfigured:!!secret,checkoutConfigured:checkoutConfigured(),livePaymentsEnabled:live,liveReadiness:{...liveReadiness}});
 if(req.method==='GET'&&path==='/api/billing/config'){
  if(req.headers.origin!==origin)return send(res,403,{error:'Origin not allowed'});
  res.setHeader('Access-Control-Allow-Origin',origin);res.setHeader('Vary','Origin');
  if(dodoLiveReady())return send(res,200,{provider:'dodo',mode:'live',checkoutEnabled:true,qaOnly:!dodoLivePublicEnabled(),earlyAccess:dodoLivePublicEnabled(),clientToken:null});
  if(ziinaLiveReady())return send(res,200,{provider:'ziina',mode:'live',checkoutEnabled:true,clientToken:null});
  return send(res,200,{provider:'paddle',mode,checkoutEnabled:checkoutConfigured(),clientToken:live&&checkoutConfigured()?process.env.PADDLE_LIVE_CLIENT_TOKEN:null});
 }
 if(path==='/api/paddle/live-webhook'&&!live)return send(res,503,{error:'Live billing disabled'});
 if(path==='/api/paddle/webhook'&&live)return send(res,503,{error:'Sandbox billing disabled'});
 if(req.method!=='POST' || path!==(live?'/api/paddle/live-webhook':'/api/paddle/webhook')) return send(res,404,{error:'Not found'});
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
   if(checkoutConfigured())await processSubscriptionEvent(event);
   await dbRequest('payment_events?on_conflict=event_id',{method:'POST',headers:{Prefer:'resolution=ignore-duplicates,return=minimal'},body:JSON.stringify({event_id:event.event_id,event_type:event.event_type,occurred_at:event.occurred_at,environment:mode})});
  } catch(e) { console.error(e.message); return send(res,503,{error:'Event persistence failed'}); }
  return send(res,200,{received:true,mode:mode+'-persisted',subscriptionSync:checkoutConfigured()});
 }catch(e){return send(res,400,{error:'Invalid request'});}
}).listen(Number(process.env.PORT)||3000,'0.0.0.0');
