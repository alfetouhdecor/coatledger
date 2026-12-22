'use strict';
const fs=require('node:fs');
const path=require('node:path');
async function run(source,BufferImpl,URLImpl){
 const env={DODO_LIVE_ENABLED:'true',DODO_LIVE_API_KEY:'dodo_live_mock',DODO_LIVE_PRODUCT_ID:'pdt_live_mock',DODO_LIVE_WEBHOOK_KEY:'whsec_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'};
 const calls=[];
 const catalog={product_id:env.DODO_LIVE_PRODUCT_ID,is_recurring:true,price:{type:'recurring_price',currency:'USD',price:1999,payment_frequency_count:1,payment_frequency_interval:'Month',tax_inclusive:true}};
 const fetchMock=async (url,opts)=>{calls.push({url,method:opts.method||'GET'});return {ok:true,json:async()=>url.endsWith('/me')?{live_mode:true,business_id:'bus_mock'}:catalog}};
 const segment=source.slice(source.indexOf('const DODO_RELEASE_APPROVED='),source.indexOf('inspectDodoLive().finally('));
 const helpers=source.slice(source.indexOf('const dodoCurrency='),source.indexOf('async function dodoLatestPaidPeriod('));
 const load=new Function('process','Buffer','URL','fetch','AbortSignal','send',helpers+segment+"\nreturn {dodoLiveReady,dodoLiveReadiness,inspectDodoLive,dodoLiveApi,dodoLiveCatalog,dodoLivePaid,dodoLivePaidUntil,dodoLiveStatus,dodoLivePro,dodoLiveRequest,dodoLiveWebhook};");
 const prefix=""; // helpers share the actual server lexical dependencies through globals supplied below.
 const execute=new Function('process','Buffer','URL','fetch','AbortSignal','send','db','key','publishable','dodoProduct','dodoKey','dodoId','live','ziinaLiveReady','origin',helpers+segment+"\nreturn {dodoLiveReady,dodoLiveReadiness,inspectDodoLive,dodoLiveApi,dodoLiveCatalog,dodoLivePaid,dodoLivePaidUntil,dodoLiveStatus,dodoLivePro,dodoLiveRequest,dodoLiveWebhook};");
 const api=execute({env},BufferImpl,URLImpl,fetchMock,{timeout:()=>undefined},(_r,status,body)=>({status,body}),'db','key','pub','pdt_test','dodo_test_mock',(id,p)=>typeof id==='string'&&id.startsWith(p),false,()=>false,'https://coatledger.onrender.com');
 const out=[];const check=(name,value)=>{out.push({name,passed:!!value});if(!value)throw Error('Failed: '+name)};
 const s={subscription_id:'sub_mock',status:'active',next_billing_date:'2027-02-01T00:00:00Z',currency:'USD',recurring_pre_tax_amount:1904};
 const p={currency:'USD',total_amount:1999,refund_status:null,disputes:[],service_periods:[{subscription_id:'sub_mock',starts_at:'2027-01-01T00:00:00Z',ends_at:'2027-01-31T00:00:00Z'}]};
 check('release disabled even when environment requests activation',!api.dodoLiveReady());
 await api.inspectDodoLive();
 check('read-only credential and product verification',api.dodoLiveReadiness.credentialsVerified&&api.dodoLiveReadiness.productVerified);
 check('probe uses exactly two GET calls',calls.length===2&&calls.every(x=>x.method==='GET'&&x.url.startsWith('https://live.dodopayments.com/')));
 check('release remains disabled after verification',!api.dodoLiveReady());
 let blocked=false;try{await api.dodoLiveApi('/checkouts',{method:'POST'})}catch{blocked=true}
 check('provider write blocked',blocked&&calls.length===2);
 const req={method:'POST',headers:{origin:'https://coatledger.onrender.com'}};const res={setHeader(){}};
 for(const action of ['checkout','sync','portal'])check(action+' endpoint locked',(await api.dodoLiveRequest(req,res,action)).status===503);
 check('production webhook locked',(await api.dodoLiveWebhook(req,res)).status===503);
 check('valid catalog',api.dodoLiveCatalog(catalog));
 check('wrong price rejected',!api.dodoLiveCatalog({...catalog,price:{...catalog.price,price:1998}}));
 check('USD valid amount',api.dodoLivePaid(p,s));
 check('USD underpayment rejected',!api.dodoLivePaid({...p,total_amount:1},s));
 check('paid period caps access',api.dodoLivePaidUntil(p,s)==='2027-01-31T00:00:00.000Z');
 check('earlier cancellation caps access',api.dodoLivePaidUntil(p,{...s,next_billing_date:'2027-01-15T00:00:00Z'})==='2027-01-15T00:00:00.000Z');
 check('wrong subscription period rejected',api.dodoLivePaidUntil({...p,service_periods:[{...p.service_periods[0],subscription_id:'sub_other'}]},s)===null);
 check('missing paid period rejected',api.dodoLivePaidUntil({...p,service_periods:[]},s)===null);
 check('full refund revokes',api.dodoLiveStatus(s,{...p,refund_status:'full'},'2027-01-31')==='refunded');
 check('partial refund preserves status',api.dodoLiveStatus(s,{...p,refund_status:'partial'},'2027-01-31')==='active');
 check('dispute holds access',api.dodoLiveStatus(s,{...p,disputes:[{}]},'2027-01-31')==='review_required');
 check('missing evidence holds access',api.dodoLiveStatus(s,p,null)==='review_required');
 check('cancelled does not grant',api.dodoLiveStatus({...s,status:'cancelled'},p,'2027-01-31')==='cancelled');
 const row={status:'active',payment_id:'pay_mock',subscription_id:'sub_mock',next_billing_at:'2027-01-31T00:00:00Z'};
 check('active before expiration',api.dodoLivePro(row,Date.parse('2027-01-30T00:00:00Z')));
 check('inactive at expiration',!api.dodoLivePro(row,Date.parse(row.next_billing_at)));
 check('inactive without payment',!api.dodoLivePro({...row,payment_id:null},0));
 return out;
}
run(fs.readFileSync(path.join(__dirname,'server.cjs'),'utf8'),Buffer,URL).then(x=>{for(const t of x)console.log('PASS',t.name);console.log(x.length+' checks passed');}).catch(e=>{console.error(e.message);process.exitCode=1;});
